//! Built-in `diff_text` tool — unified diff between two strings.
//!
//! Models try to eyeball diffs and miss small changes in longer inputs
//! (e.g. a single character flip in a hundred-line config). `similar`
//! is the de facto Rust line/word-diff implementation; this just wraps it.

use super::{err};
use std::time::Duration;

use serde_json::{json, Value};
use similar::{ChangeTag, TextDiff};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "diff_text";

/// Per-side input cap. 512 KiB is well over what fits in a chat turn. The
/// cap alone does NOT bound `word`/`char` diffs — `similar`'s Myers diff is
/// ~O(n²) on small-alphabet input, so a 512 KiB char diff could otherwise
/// run for minutes and pin a worker. `DIFF_TIMEOUT` is what actually bounds
/// the wall-clock cost; the byte cap just keeps memory reasonable.
const MAX_INPUT_BYTES: usize = 512 * 1024;

/// Wall-clock ceiling for every diff mode. When the Myers algorithm can't
/// finish in time, `similar` returns a best-effort (still valid, just
/// possibly less minimal) diff instead of running to completion.
///
/// Line mode needs this as much as word/char does. "Line diffs are cheap"
/// holds for ordinary input, but two 512 KiB bodies of entirely distinct
/// lines are ~260 K lines each, which drives Myers into the same O(N·D)
/// wall — and `spawn_blocking` tasks cannot be aborted, so the 20 s
/// `dispatch_builtin_guarded` timeout only frees the *caller*: the diff
/// itself keeps burning a blocking-pool thread, and repeated calls stack
/// those threads up with nothing to stop them.
const DIFF_TIMEOUT: Duration = Duration::from_secs(2);

pub fn tool_description() -> &'static str {
    "Compute a unified diff between two strings. Use this rather than \
     eyeballing — even small changes in long inputs are easy to miss. \
     Modes: `line` (default — diff by line, suitable for code and config), \
     `word` (diff by whitespace-separated word, suitable for prose), \
     `char` (diff by Unicode character, suitable for short strings). \
     `line` gives unified-diff text with `-` for `a`-only, `+` for \
     `b`-only, ` ` for shared; its `context` controls the number of \
     surrounding context lines (default 3, set to a large number to \
     show the whole file). `word` and `char` give the whole text with the \
     changes marked in place: `[-only in a-]`, `[+only in b+]`."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "a": { "type": "string", "description": "Old / left-hand text." },
            "b": { "type": "string", "description": "New / right-hand text." },
            "mode": {
                "type": "string",
                "enum": ["line", "word", "char"],
                "description": "Diff granularity. Defaults to line."
            },
            "context": {
                "type": "integer",
                "minimum": 0,
                "maximum": 1000,
                "description": "Context lines around each hunk (line mode). Default 3."
            }
        },
        "required": ["a", "b"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    let a = match args.get("a").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `a` argument (string)"),
    };
    let b = match args.get("b").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `b` argument (string)"),
    };
    if a.len() > MAX_INPUT_BYTES || b.len() > MAX_INPUT_BYTES {
        return err(format!(
            "input too long (max {MAX_INPUT_BYTES} bytes per side)"
        ));
    }
    let mode = match crate::tools::str_arg(args, "mode") {
        Ok(m) => m.unwrap_or("line"),
        Err(e) => return err(e),
    };
    let context = match crate::tools::int_arg(args, "context", 3) {
        Ok(n) => n.clamp(0, 1000) as usize,
        Err(e) => return err(e),
    };
    let out = match mode {
        "line" => unified_lines(a, b, context),
        "word" => inline_diff(TextDiff::configure().timeout(DIFF_TIMEOUT).diff_words(a, b)),
        "char" => inline_diff(TextDiff::configure().timeout(DIFF_TIMEOUT).diff_chars(a, b)),
        other => return err(format!("unknown mode `{other}`")),
    };
    // Word and char modes render shared text too, so identical inputs came
    // back whole rather than as line mode's `(no differences)`.
    if a == b || out.trim().is_empty() {
        return McpCallResult {
            content_text: "(no differences)".to_string(),
            is_error: false,
            ..Default::default()
        };
    }
    McpCallResult {
        content_text: out,
        is_error: false,
        ..Default::default()
    }
}

fn unified_lines(a: &str, b: &str, context: usize) -> String {
    let diff = TextDiff::configure()
        .timeout(DIFF_TIMEOUT)
        .diff_lines(a, b);
    diff.unified_diff()
        .context_radius(context)
        .header("a", "b")
        .to_string()
}

/// For word/char diffs, `similar`'s `unified_diff` is awkward — the
/// concept of "lines" doesn't translate cleanly. Render an inline,
/// `[+added+][-removed-]` style that's still copy-pasteable. (The
/// brackets prevent ambiguity when the change itself contains spaces.)
fn inline_diff<'a>(diff: TextDiff<'a, 'a, str>) -> String {
    let mut out = String::new();
    for change in diff.iter_all_changes() {
        let s = change.value();
        match change.tag() {
            ChangeTag::Equal => out.push_str(s),
            ChangeTag::Insert => {
                out.push_str("[+");
                out.push_str(s);
                out.push_str("+]");
            }
            ChangeTag::Delete => {
                out.push_str("[-");
                out.push_str(s);
                out.push_str("-]");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn line_diff_shows_changed_line() {
        let r = dispatch(&json!({
            "a": "alpha\nbeta\ngamma\n",
            "b": "alpha\nBETA\ngamma\n",
        }));
        assert!(!r.is_error);
        assert!(r.content_text.contains("-beta"));
        assert!(r.content_text.contains("+BETA"));
    }

    #[test]
    fn identical_inputs_report_no_differences() {
        for mode in ["line", "word", "char"] {
            let r = dispatch(&json!({"a": "same\nstuff\n", "b": "same\nstuff\n", "mode": mode}));
            assert!(!r.is_error);
            assert_eq!(r.content_text, "(no differences)", "{mode}");
        }
    }

    #[test]
    fn word_diff_inline() {
        let r = dispatch(&json!({
            "a": "the quick brown fox",
            "b": "the slow brown fox",
            "mode": "word",
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("[-quick-]"));
        assert!(r.content_text.contains("[+slow+]"));
    }

    #[test]
    fn char_diff_inline() {
        let r = dispatch(&json!({"a": "cat", "b": "cot", "mode": "char"}));
        assert!(!r.is_error);
        assert!(r.content_text.contains("[-a-]"));
        assert!(r.content_text.contains("[+o+]"));
    }

    #[test]
    fn rejects_unknown_mode() {
        let r = dispatch(&json!({"a": "x", "b": "y", "mode": "patch"}));
        assert!(r.is_error);
    }
}
