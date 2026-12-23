//! Built-in `regex` tool — run a regular expression instead of guessing
//! what it matches.
//!
//! Models write plausible patterns and then misjudge what they match. The
//! `regex` crate never backtracks, so a single search is linear in the
//! input — but finding *every* match can still be quadratic, so the walk
//! over them carries a deadline (the caller's timeout wouldn't stop the
//! thread; see `builtin::BUILTIN_TIMEOUT`).

use std::time::{Duration, Instant};

use super::{err, ok, str_arg};
use regex::{Captures, Regex, RegexBuilder};
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "regex";

const MAX_INPUT_BYTES: usize = 256 * 1024;
const MAX_PATTERN_CHARS: usize = 2_000;
/// Matches `find` lists, and pieces `split` returns. The rest are counted.
const MAX_LISTED: usize = 200;
/// Characters of one match or group `find` shows.
const MAX_SHOWN_CHARS: usize = 10_000;
/// `replace` can grow its input without limit (`$0$0$0…`), and so can `find`
/// when groups hold one another.
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(5);

pub fn tool_description() -> &'static str {
    "Run a regular expression on text. Use this to test a pattern or pull \
     out matches rather than working out by eye what it matches. Operations: \
     `find` (default — every match with its line, column and groups), \
     `replace` (with `replacement`; `$1` or `${name}` insert groups, `$$` is \
     a dollar sign), `split`. `flags`: `i` ignore case, `m` `^`/`$` match at \
     each line (needed to check a list of lines), `s` `.` matches line breaks, `x` ignore pattern whitespace. \
     Look-around and backreferences aren't supported."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "pattern": { "type": "string", "description": "The pattern, without surrounding slashes." },
            "input": { "type": "string", "description": "The text to run it on." },
            "op": {
                "type": "string",
                "enum": ["find", "replace", "split"],
                "description": "Defaults to find."
            },
            "replacement": { "type": "string", "description": "For `replace`." },
            "flags": { "type": "string", "description": "Any of `i`, `m`, `s`, `x`." }
        },
        "required": ["pattern", "input"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    match run(args, DEADLINE) {
        Ok(text) => ok(text),
        Err(e) => err(e),
    }
}

fn run(args: &Value, limit: Duration) -> Result<String, String> {
    let text = |key: &str| args.get(key).and_then(Value::as_str);
    let pattern = text("pattern").ok_or("missing required `pattern` argument (string)")?;
    let input = text("input").ok_or("missing required `input` argument (string)")?;
    if input.len() > MAX_INPUT_BYTES {
        return Err(format!("input is {} bytes; max is {MAX_INPUT_BYTES}", input.len()));
    }
    if pattern.chars().count() > MAX_PATTERN_CHARS {
        return Err(format!("the pattern is longer than {MAX_PATTERN_CHARS} characters"));
    }
    let flags = str_arg(args, "flags")?.unwrap_or_default();
    let re = compile(pattern, flags)?;
    let op = str_arg(args, "op")?.unwrap_or("find");
    if matches!(op, "find" | "replace") && !re.is_match(input) {
        // Checking a list of lines against `^…$` takes `m`, which models
        // forget; "no match" alone would read as every line failing.
        let per_line = input.contains('\n')
            && !flags.contains('m')
            && compile(pattern, &format!("{flags}m")).is_ok_and(|re| re.is_match(input));
        let hint = if per_line {
            " It does match with flag `m`, which lets `^` and `$` match at each line: call again with it."
        } else {
            ""
        };
        let left = if op == "replace" { " The text is unchanged." } else { "" };
        return Ok(format!("No match.{left}{hint}"));
    }
    match op {
        "find" => find(&re, input, limit),
        "replace" => {
            let with = text("replacement").ok_or("`replace` needs a `replacement` (may be empty)")?;
            replace(&re, input, with, limit)
        }
        "split" => split(&re, input, limit),
        other => Err(format!("unknown op `{other}` — use find, replace or split")),
    }
}

fn compile(pattern: &str, flags: &str) -> Result<Regex, String> {
    let mut builder = RegexBuilder::new(pattern);
    // A small pattern can still compile to a huge program.
    builder.size_limit(1 << 20);
    for flag in flags.chars() {
        match flag {
            'i' => builder.case_insensitive(true),
            'm' => builder.multi_line(true),
            's' => builder.dot_matches_new_line(true),
            'x' => builder.ignore_whitespace(true),
            // JavaScript's "every match" and "Unicode", which always apply.
            'g' | 'u' => &mut builder,
            other => return Err(format!("unknown flag `{other}` — use i, m, s or x")),
        };
    }
    builder.build().map_err(|e| format!("invalid pattern: {e}"))
}

/// Call `each` with every match, stopping with an error once `limit` is up.
fn walk<'t>(
    re: &Regex,
    input: &'t str,
    limit: Duration,
    mut each: impl FnMut(Captures<'t>) -> Result<(), String>,
) -> Result<(), String> {
    let started = Instant::now();
    for caps in re.captures_iter(input) {
        if started.elapsed() > limit {
            return Err("this pattern takes too long on this input — make it more specific, or use less text".into());
        }
        each(caps)?;
    }
    Ok(())
}

/// `text` quoted on one line, so its spaces and line breaks can be seen.
fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

/// [`quoted`], or the start of a long `text`.
fn shown(text: &str) -> String {
    match text.char_indices().nth(MAX_SHOWN_CHARS) {
        Some((at, _)) => format!("{} (its first {MAX_SHOWN_CHARS} characters of {})", quoted(&text[..at]), text.chars().count()),
        None => quoted(text),
    }
}

fn find(re: &Regex, input: &str, limit: Duration) -> Result<String, String> {
    let mut listed = Vec::new();
    let (mut total, mut bytes) = (0usize, 0usize);
    // Line and column are counted on from the last match, not from the top.
    let (mut at, mut line, mut column) = (0, 1, 1);
    walk(re, input, limit, |caps| {
        total += 1;
        if listed.len() >= MAX_LISTED || bytes > MAX_OUTPUT_BYTES {
            return Ok(());
        }
        let whole = caps.get_match();
        for c in input[at..whole.start()].chars() {
            (line, column) = if c == '\n' { (line + 1, 1) } else { (line, column + 1) };
        }
        at = whole.start();
        let mut entry = format!("{total}. {} (line {line}, column {column})", shown(whole.as_str()));
        for (i, name) in re.capture_names().enumerate().skip(1) {
            if bytes + entry.len() > MAX_OUTPUT_BYTES {
                entry.push_str("\n   the other groups are left out: the result is too long");
                break;
            }
            let label = name.map_or_else(|| i.to_string(), |n| format!("{i} `{n}`"));
            let value = caps.get(i).map_or_else(|| "no match".to_string(), |m| shown(m.as_str()));
            entry.push_str(&format!("\n   group {label}: {value}"));
        }
        bytes += entry.len();
        listed.push(entry);
        Ok(())
    })?;
    let more = if total > listed.len() { format!(", the first {} listed", listed.len()) } else { String::new() };
    let plural = if total == 1 { "match" } else { "matches" };
    Ok(format!("{total} {plural}{more}:\n{}", listed.join("\n")))
}

/// `with` with each group's name in braces. The crate takes every letter,
/// digit and `_` after a `$` for the name, and drops a group the pattern
/// lacks: `$2_$1` lost its first group, and `$1st` was nothing at all. A
/// name can't start with a digit, so there the number ends where the digits
/// do, as in other engines. A group that isn't there is an error.
fn braced(re: &Regex, with: &str) -> Result<String, String> {
    let mut out = String::with_capacity(with.len());
    let mut rest = with;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        let end = |s: &str, part: fn(char) -> bool| s.find(|c| !part(c)).unwrap_or(s.len());
        let (name, after) = if let Some(more) = rest.strip_prefix('$') {
            out.push_str("$$");
            rest = more;
            continue;
        } else if let Some((name, after)) = rest.strip_prefix('{').and_then(|r| r.split_once('}')) {
            (name, after)
        } else if rest.starts_with(|c: char| c.is_ascii_digit()) {
            rest.split_at(end(rest, |c| c.is_ascii_digit()))
        } else {
            rest.split_at(end(rest, |c| c.is_ascii_alphanumeric() || c == '_'))
        };
        if name.is_empty() {
            // A `$` by itself.
            out.push_str("$$");
            continue;
        }
        let known = match name.parse::<usize>() {
            Ok(n) => n < re.captures_len(),
            Err(_) => re.capture_names().flatten().any(|n| n == name),
        };
        if !known {
            return Err(format!(
                "the replacement inserts group `{name}`, which the pattern doesn't have — write `${{name}}` to end a name before a letter, digit or `_`, and `$$` for a dollar sign"
            ));
        }
        out.push_str(&format!("${{{name}}}"));
        rest = after;
    }
    out.push_str(rest);
    Ok(out)
}

fn replace(re: &Regex, input: &str, with: &str, limit: Duration) -> Result<String, String> {
    let with = &braced(re, with)?;
    let mut out = String::with_capacity(input.len());
    let mut at = 0;
    walk(re, input, limit, |caps| {
        let whole = caps.get_match();
        out.push_str(&input[at..whole.start()]);
        caps.expand(with, &mut out);
        at = whole.end();
        if out.len() > MAX_OUTPUT_BYTES {
            return Err(format!("the result would be over {MAX_OUTPUT_BYTES} bytes"));
        }
        Ok(())
    })?;
    out.push_str(&input[at..]);
    Ok(out)
}

fn split(re: &Regex, input: &str, limit: Duration) -> Result<String, String> {
    let mut pieces = Vec::new();
    let mut total = 1usize;
    let mut at = 0;
    walk(re, input, limit, |caps| {
        let whole = caps.get_match();
        total += 1;
        if pieces.len() < MAX_LISTED {
            pieces.push(quoted(&input[at..whole.start()]));
        }
        at = whole.end();
        Ok(())
    })?;
    if pieces.len() < MAX_LISTED {
        pieces.push(quoted(&input[at..]));
    }
    let more = if total > MAX_LISTED { format!(", the first {MAX_LISTED} listed") } else { String::new() };
    let plural = if total == 1 { "piece" } else { "pieces" };
    Ok(format!("{total} {plural}{more}:\n{}", pieces.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(args: Value) -> String {
        let r = dispatch(&args);
        assert!(!r.is_error, "{}", r.content_text);
        r.content_text
    }

    #[test]
    fn find_lists_matches_with_their_place_and_groups() {
        assert_eq!(
            call(json!({"pattern": r"(?P<user>\w+)@(\w+)(\.pl)?", "input": "żółw ola@home\n  jan@work.pl"})),
            "2 matches:\n\
             1. \"ola@home\" (line 1, column 6)\n   group 1 `user`: \"ola\"\n   group 2: \"home\"\n   group 3: no match\n\
             2. \"jan@work.pl\" (line 2, column 3)\n   group 1 `user`: \"jan\"\n   group 2: \"work\"\n   group 3: \".pl\""
        );
        assert_eq!(call(json!({"pattern": "z", "input": "abc"})), "No match.");
    }

    /// Asked whether each line fits a pattern, gemma4 left `m` out and would
    /// have reported that none did.
    #[test]
    fn a_forgotten_m_flag_is_pointed_out() {
        let lines = json!({"pattern": "^\\d+$", "input": "12\nx"});
        assert!(call(lines).contains("with flag `m`"));
        assert_eq!(call(json!({"pattern": "^y$", "input": "12\nx"})), "No match.");
        assert_eq!(
            call(json!({"pattern": "y", "input": "x", "op": "replace", "replacement": "z"})),
            "No match. The text is unchanged."
        );
    }

    #[test]
    fn a_long_list_is_cut_but_counted() {
        let text = call(json!({"pattern": "a", "input": "a".repeat(500)}));
        assert!(text.starts_with("500 matches, the first 200 listed:"), "{text}");
        assert_eq!(text.lines().count(), 201);
        let text = call(json!({"pattern": ",", "input": ",".repeat(500), "op": "split"}));
        assert!(text.starts_with("501 pieces, the first 200 listed:"), "{text}");
        assert_eq!(text.lines().count(), 201);
    }

    #[test]
    fn flags_work_and_javascripts_are_accepted() {
        let args = json!({"pattern": "^b", "input": "a\nB", "flags": "gim"});
        assert!(call(args).starts_with("1 match:\n1. \"B\" (line 2, column 1)"));
        let r = dispatch(&json!({"pattern": "a", "input": "a", "flags": "q"}));
        assert!(r.is_error && r.content_text.contains("unknown flag `q`"));
    }

    #[test]
    fn replace_inserts_groups() {
        assert_eq!(
            call(json!({"pattern": r"(\d+)-(\d+)", "input": "10-20, 3-4!", "op": "replace", "replacement": "$2:${1}$$"})),
            "20:10$, 4:3$!"
        );
        assert_eq!(call(json!({"pattern": "x", "input": "axb", "op": "replace", "replacement": ""})), "ab");
        assert!(dispatch(&json!({"pattern": "x", "input": "x", "op": "replace"})).is_error);
    }

    /// The crate reads `$2_` as a group called `2_`, and inserted nothing.
    #[test]
    fn a_groups_number_ends_with_its_digits() {
        let replace = |pattern: &str, input: &str, with: &str| {
            dispatch(&json!({"pattern": pattern, "input": input, "op": "replace", "replacement": with}))
        };
        assert_eq!(replace(r"(\w+) (\w+)", "john smith", "$2_$1").content_text, "smith_john");
        assert_eq!(replace(r"(\d+)", "on May 1", "$1st").content_text, "on May 1st");
        assert_eq!(replace(r"(?<day>\d+)", "May 1", "${day}st, $day, $0").content_text, "May 1st, 1, 1");
        assert_eq!(replace("a", "a", "$ 5, ${, $$1, zł$").content_text, "$ 5, ${, $1, zł$");
        for missing in ["$2", "${2}", "$name", "$1$5"] {
            let r = replace("(a)", "a", missing);
            assert!(r.is_error && r.content_text.contains("doesn't have"), "{missing}: {}", r.content_text);
        }
    }

    #[test]
    fn split_keeps_empty_pieces() {
        assert_eq!(
            call(json!({"pattern": r"\s*,\s*", "input": "a , b,,c", "op": "split"})),
            "4 pieces:\n\"a\"\n\"b\"\n\"\"\n\"c\""
        );
        assert_eq!(call(json!({"pattern": ",", "input": "a", "op": "split"})), "1 piece:\n\"a\"");
    }

    #[test]
    fn an_unsupported_pattern_says_why() {
        let r = dispatch(&json!({"pattern": "a(?=b)", "input": "ab"}));
        assert!(r.is_error && r.content_text.contains("look-around"), "{}", r.content_text);
    }

    /// Runaway work stops: an output that multiplies its input, a pattern
    /// that compiles to a huge program, and a walk over its time.
    #[test]
    fn work_is_bounded() {
        let grow = json!({"pattern": "(?s).+", "input": "a".repeat(100_000), "op": "replace", "replacement": "$0".repeat(50)});
        assert!(dispatch(&grow).content_text.contains("would be over"));
        assert!(dispatch(&json!({"pattern": r"(\w{200}){200}", "input": "a"})).is_error);
        // 200 groups that each hold the whole line, of control characters
        // that take six bytes each: hundreds of megabytes.
        let line = "\u{1}".repeat(60_000);
        let nested = format!("{}.+{}", "(".repeat(200), ")".repeat(200));
        let found = call(json!({"pattern": nested, "input": format!("{line}\n{line}\n{line}")}));
        assert!(found.len() < 3 * 1024 * 1024 && found.starts_with("3 matches, the first 1 listed:"), "{}", found.len());
        assert!(found.contains("the other groups are left out"));
        let long = call(json!({"pattern": "(?s).+", "input": "ż".repeat(10_001)}));
        assert!(long.contains("(its first 10000 characters of 10001)"));
        let slow = run(&json!({"pattern": "a", "input": "aaa"}), Duration::ZERO);
        assert!(slow.unwrap_err().contains("too long"));
    }
}
