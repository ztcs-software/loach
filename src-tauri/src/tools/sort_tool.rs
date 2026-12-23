//! Built-in `sort` tool — lexical, natural, or numeric line sort.
//!
//! Models often produce `file1, file10, file2` order when the user
//! clearly wanted `file1, file2, file10`. `natural` exists for exactly
//! this case. The other modes are just for completeness so the model
//! has one tool to reach for instead of three.

use std::cmp::Ordering;

use super::{err, Exact};
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "sort";

/// 1 MiB cap on the joined input. Sorting beyond that lives in `sort(1)`,
/// not in a chat tool.
const MAX_INPUT_BYTES: usize = 1024 * 1024;

pub fn tool_description() -> &'static str {
    "Sort lines of text. Use this rather than reordering by hand — natural \
     sort especially is easy to get wrong (`file1, file2, file10` not \
     `file1, file10, file2`). Modes: \
     `lexical` (default — byte-wise comparison, fastest, Unicode-aware in \
     Rust), \
     `natural` (treats runs of digits as numbers — `file2` before `file10`), \
     `numeric` (parses each line as a number and sorts numerically — lines \
     that don't parse sort after the numbers in their original order). \
     Flags: `reverse` (descending order), `unique` (collapse adjacent \
     duplicates after sort, like `sort -u`; ignoring case when \
     `case_sensitive` is false, like `sort -fu`; in `numeric` mode, one line \
     per number — `1` and `1.0` count as the same — like `sort -nu`), `case_sensitive` (default \
     true; when false, lexical and natural compare case-insensitively)."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "input": { "type": "string", "description": "Newline-separated lines to sort." },
            "mode": {
                "type": "string",
                "enum": ["lexical", "natural", "numeric"],
                "description": "Sort mode. Defaults to lexical."
            },
            "reverse": { "type": "boolean", "description": "Descending order. Default false." },
            "unique": { "type": "boolean", "description": "Drop adjacent duplicates after sort. Default false." },
            "case_sensitive": { "type": "boolean", "description": "Default true. Ignored in numeric mode." }
        },
        "required": ["input"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    let input = match args.get("input").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `input` argument (string)"),
    };
    if input.len() > MAX_INPUT_BYTES {
        return err(format!("input is {} bytes; max is {MAX_INPUT_BYTES}", input.len()));
    }
    let flags = (|| {
        Ok::<_, String>((
            crate::tools::str_arg(args, "mode")?.unwrap_or("lexical"),
            crate::tools::bool_arg(args, "reverse", false)?,
            crate::tools::bool_arg(args, "unique", false)?,
            crate::tools::bool_arg(args, "case_sensitive", true)?,
        ))
    })();
    let (mode, reverse, unique, case_sensitive) = match flags {
        Ok(f) => f,
        Err(e) => return err(e),
    };

    let mut lines: Vec<String> = input.lines().map(|s| s.to_string()).collect();
    match mode {
        "lexical" => {
            if case_sensitive {
                lines.sort();
            } else {
                // `sort_by_cached_key` lowercases each line once and caches
                // the key — `sort_by_key` and `sort_by` would re-lowercase
                // both sides on every comparison (O(n log n) extra
                // allocations). Same observable ordering either way.
                lines.sort_by_cached_key(|a| a.to_lowercase());
            }
        }
        "natural" => {
            if case_sensitive {
                lines.sort_by(|a, b| natural(a, b));
            } else {
                // Lowercased once each, as above.
                let mut lowered: Vec<(String, String)> = lines.into_iter().map(|l| (l.to_lowercase(), l)).collect();
                lowered.sort_by(|a, b| natural(&a.0, &b.0));
                lines = lowered.into_iter().map(|(_, l)| l).collect();
            }
        }
        "numeric" => {
            // Pair each line with its parsed value (if any) and sort. Lines
            // that don't parse are pushed to the back in their original
            // order so the model still gets every line back.
            //
            // NaN is treated as unparseable even though `parse` accepts it:
            // it compares unequal to everything, so admitting it makes the
            // comparator non-transitive — which left the whole list unsorted
            // (and could trip the standard sort's order-violation panic).
            // "NaN" shows up in real data columns, so this is reachable.
            let mut decorated: Vec<(usize, Option<Exact>, String)> = lines
                .iter()
                .enumerate()
                .map(|(i, l)| {
                    let n = l.trim().parse::<f64>().ok().filter(|v| !v.is_nan());
                    (i, n.map(|v| Exact::new(v, l.trim().parse().ok())), l.clone())
                })
                .collect();
            decorated.sort_by(|a, b| match (a.1, b.1) {
                // `reverse` flips the numbers alone: reversing the whole list
                // put the unparseable lines first, against the description.
                (Some(x), Some(y)) if reverse => y.cmp(&x),
                (Some(x), Some(y)) => x.cmp(&y),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => a.0.cmp(&b.0),
            });
            // `unique` keeps one line per number, as `sort -nu` does: `1`,
            // `1.0` and `1 ` are equal here, and comparing text left them
            // all — and an exact repeat split off by one of them (B6-06).
            // The first spelling wins; lines that aren't numbers still
            // compare as text.
            if unique {
                decorated.dedup_by(|later, kept| match (later.1, kept.1) {
                    (Some(x), Some(y)) => x == y,
                    (None, None) => later.2 == kept.2,
                    _ => false,
                });
            }
            lines = decorated.into_iter().map(|(_, _, s)| s).collect();
        }
        other => return err(format!("unknown mode `{other}`")),
    }
    if reverse && mode != "numeric" {
        lines.reverse();
    }
    // Numeric mode has deduplicated by value already.
    if unique && mode != "numeric" {
        // Case-insensitive sorts put `Apple` next to `apple`; collapse
        // those too, as `sort -fu` does, rather than keep both.
        if !case_sensitive {
            lines.dedup_by(|a, b| a.to_lowercase() == b.to_lowercase());
        } else {
            lines.dedup();
        }
    }
    McpCallResult {
        content_text: lines.join("\n"),
        is_error: false,
        ..Default::default()
    }
}

/// Runs of digits compare as numbers, whatever zeros they start with, and
/// the rest character by character. Lines that come out equal (`img1` and
/// `img01`) go by their text.
fn natural(a: &str, b: &str) -> Ordering {
    // The run of digits `s` starts with, and what follows it.
    let run = |s: &'_ str| s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let (mut x, mut y) = (a, b);
    while let (Some(c), Some(d)) = (x.chars().next(), y.chars().next()) {
        let (m, n) = (run(x), run(y));
        let order = if m > 0 && n > 0 {
            let (p, q) = (x[..m].trim_start_matches('0'), y[..n].trim_start_matches('0'));
            p.len().cmp(&q.len()).then_with(|| p.cmp(q))
        } else {
            c.cmp(&d)
        };
        if order.is_ne() {
            return order;
        }
        (x, y) = if m > 0 { (&x[m..], &y[n..]) } else { (&x[c.len_utf8()..], &y[d.len_utf8()..]) };
    }
    x.len().cmp(&y.len()).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn natural_sort_orders_numbers_correctly() {
        let r = dispatch(&json!({
            "input": "file10\nfile1\nfile2",
            "mode": "natural",
        }));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "file1\nfile2\nfile10");
    }

    /// A zero in front made a number sort digit by digit.
    #[test]
    fn natural_sort_reads_past_leading_zeros() {
        let sorted = |input: &str, more: Value| {
            let mut args = json!({"input": input, "mode": "natural"});
            args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            dispatch(&args).content_text
        };
        assert_eq!(sorted("Chapter 08\nChapter 7\nChapter 10\nChapter 9", json!({})), "Chapter 7\nChapter 08\nChapter 9\nChapter 10");
        assert_eq!(sorted("img2\nimg010\nimg1\nimg10\nimg01", json!({})), "img01\nimg1\nimg2\nimg010\nimg10");
        assert_eq!(sorted("b2\nB010\na\nb", json!({"case_sensitive": false})), "a\nb\nb2\nB010");
        assert_eq!(sorted("v1.10\nv1.9\nv1\n0", json!({"reverse": true})), "v1.10\nv1.9\nv1\n0");
    }

    /// Lines that differ only in spaces tied, and one could sit between two
    /// identical ones.
    #[test]
    fn natural_sort_puts_identical_lines_together() {
        let r = dispatch(&json!({"input": "file1\nfile1 \nfile1\nfile01\nfile1", "mode": "natural", "unique": true}));
        assert_eq!(r.content_text, "file01\nfile1\nfile1 ");
    }

    /// As f64s these three are one number, and `unique` kept one of them.
    #[test]
    fn numeric_sort_tells_long_whole_numbers_apart() {
        let ids = "1234567890123456789\n1234567890123456788\n1234567890123456787";
        let r = dispatch(&json!({"input": ids, "mode": "numeric", "unique": true}));
        assert_eq!(r.content_text, "1234567890123456787\n1234567890123456788\n1234567890123456789");
        // Beside ones that aren't whole, or are written otherwise.
        let mixed = "9007199254740993\n1e16\n9007199254740992\n0.5\n007\n7.0\n-0\n0";
        let r = dispatch(&json!({"input": mixed, "mode": "numeric", "unique": true}));
        assert_eq!(r.content_text, "-0\n0.5\n007\n9007199254740992\n9007199254740993\n1e16");
    }

    #[test]
    fn lexical_sort_is_byte_order() {
        let r = dispatch(&json!({"input": "file10\nfile1\nfile2"}));
        assert!(!r.is_error);
        // Byte order: '1' < '2', so file10 sorts before file2.
        assert_eq!(r.content_text, "file1\nfile10\nfile2");
    }

    #[test]
    fn numeric_sort_orders_by_value() {
        let r = dispatch(&json!({"input": "10\n2\n1.5", "mode": "numeric"}));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "1.5\n2\n10");
    }

    #[test]
    fn numeric_sort_treats_nan_as_unparseable() {
        // `"nan".parse::<f64>()` succeeds, and NaN compares unequal to
        // everything — admitting it made the comparator non-transitive and
        // left the whole list in input order.
        let r = dispatch(&json!({"input": "200\nnan\n199\nnan\n198", "mode": "numeric"}));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "198\n199\n200\nnan\nnan");
    }

    #[test]
    fn reverse_flips_order() {
        let r = dispatch(&json!({
            "input": "a\nb\nc",
            "reverse": true,
        }));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "c\nb\na");
    }

    #[test]
    fn unique_drops_adjacent_duplicates() {
        let r = dispatch(&json!({
            "input": "a\nb\na\nb",
            "unique": true,
        }));
        assert!(!r.is_error);
        // After sort: a a b b → dedup → a b.
        assert_eq!(r.content_text, "a\nb");
    }

    #[test]
    fn case_insensitive_lexical() {
        let r = dispatch(&json!({
            "input": "Banana\napple\ncherry",
            "case_sensitive": false,
        }));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "apple\nBanana\ncherry");
    }

    #[test]
    fn rejects_unknown_mode() {
        let r = dispatch(&json!({"input": "a\nb", "mode": "alphabet"}));
        assert!(r.is_error);
    }

    #[test]
    fn case_insensitive_unique_collapses_case_variants() {
        for mode in ["lexical", "natural"] {
            let r = dispatch(&json!({
                "input": "banana\nApple\napple\nAPPLE",
                "mode": mode,
                "unique": true,
                "case_sensitive": false,
            }));
            assert!(!r.is_error);
            assert_eq!(r.content_text, "Apple\nbanana", "{mode}");
        }
    }

    /// Numeric `unique` keeps one line per number, whatever its spelling,
    /// as `sort -nu` does — the first one given (B6-06).
    #[test]
    fn numeric_unique_collapses_equal_numbers() {
        for (input, want) in [
            ("1\n1 \n1", "1"),
            ("1\n1.0\n1", "1"),
            ("2\n01\n1.0\n-0\n0\nx\nx\ny", "-0\n01\n2\nx\ny"),
        ] {
            let r = dispatch(&json!({"input": input, "mode": "numeric", "unique": true}));
            assert!(!r.is_error);
            assert_eq!(r.content_text, want, "{input:?}");
        }
    }

    /// Lines that don't parse stay after the numbers, in input order, when
    /// the numbers are reversed too.
    #[test]
    fn reverse_numeric_keeps_unparseable_lines_last() {
        let r = dispatch(&json!({"input": "x\n2\ny\n10\n1", "mode": "numeric", "reverse": true}));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "10\n2\n1\nx\ny");
    }
}
