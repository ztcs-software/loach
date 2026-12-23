//! Built-in `json` tool — format, validate, or extract from JSON.
//!
//! Models routinely produce JSON that is *almost* valid (trailing commas,
//! unescaped quotes, smart quotes from a Word paste). They also try to
//! eyeball a deep path and miss. `serde_json` is already a dependency, so
//! this is essentially free.
//!
//! `extract` uses JSON Pointer (RFC 6901), not JSONPath, to avoid pulling
//! another crate. Syntax: `/foo/bar/0` — leading slash, slash-separated,
//! integer indices for arrays. Documented in the description.

use std::collections::HashSet;

use super::{err, ok};
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "json";

/// 4 MiB cap. Same rationale as the other text tools.
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;

/// Most pretty-printed output `format` and `extract` return. Each value is
/// written after `indent × depth` spaces, so deep nesting grows the input
/// hundreds of times — 4 MiB in, gigabytes out — all of it built in memory,
/// then carried by the `ToolResult` event into the transcript (only the
/// model's copy is capped).
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// A buffer that refuses to grow past [`MAX_OUTPUT_BYTES`], so serializing
/// stops there instead of building the rest.
struct Capped(Vec<u8>);

impl std::io::Write for Capped {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.0.len() + buf.len() > MAX_OUTPUT_BYTES {
            return Err(std::io::Error::other("output budget spent"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// `value` pretty-printed with `indent` spaces, within [`MAX_OUTPUT_BYTES`].
fn pretty(value: &Value, indent: usize) -> Result<String, String> {
    let mut out = Capped(Vec::new());
    let indent = " ".repeat(indent);
    let formatter = serde_json::ser::PrettyFormatter::with_indent(indent.as_bytes());
    let mut ser = serde_json::Serializer::with_formatter(&mut out, formatter);
    match serde::Serialize::serialize(value, &mut ser) {
        Ok(()) => Ok(String::from_utf8(out.0).unwrap_or_else(|_| "non-UTF-8 output".to_string())),
        Err(e) if e.is_io() => Err(format!(
            "formatted output would exceed {MAX_OUTPUT_BYTES} bytes — use `extract` for a \
             sub-tree, or a smaller `indent`"
        )),
        Err(e) => Err(format!("formatting failed: {e}")),
    }
}

/// `input` parsed, or why it can't be. Values nested past serde_json's 128
/// levels, and numbers past an f64's range, are still valid JSON: that's this
/// tool's limit, and it said the JSON was invalid.
fn parse(input: &str) -> Result<Value, String> {
    serde_json::from_str(input).map_err(|e| match validate(input) {
        Ok(()) => format!("this is valid JSON, but past what this tool can read: {e}"),
        Err(invalid) => invalid,
    })
}

fn validate(input: &str) -> Result<(), String> {
    serde_json::from_str::<IgnoredAny>(input)
        .map(|_| ())
        .map_err(|e| format!("invalid JSON at line {} column {}: {e}", e.line(), e.column()))
}

/// Repeated keys a note names. The rest are counted.
const MAX_NAMED_KEYS: usize = 5;

/// What to say about keys an object in `input` has more than once, whose
/// earlier values were dropped without a word. `None` when there are none.
fn repeated_keys(input: &str) -> Option<String> {
    let mut keys = Vec::new();
    // Stops at what `parse` can't read either; what it saw by then counts.
    let _ = Repeats(&mut keys).deserialize(&mut serde_json::Deserializer::from_str(input));
    let named = keys.iter().take(MAX_NAMED_KEYS).map(|k| Value::from(k.as_str()).to_string()).collect::<Vec<_>>();
    let more = keys.len().saturating_sub(MAX_NAMED_KEYS);
    let more = if more > 0 { format!(" and {more} more") } else { String::new() };
    (!named.is_empty()).then(|| {
        format!("the same object has a key more than once ({}{more}), and only the last value counts", named.join(", "))
    })
}

/// Collects the keys that repeat within one object, each once.
struct Repeats<'a>(&'a mut Vec<String>);

impl<'de> DeserializeSeed<'de> for Repeats<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Repeats<'_> {
    type Value = ();

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element_seed(Repeats(self.0))?.is_some() {}
        Ok(())
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut seen = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            map.next_value_seed(Repeats(self.0))?;
            if let Some(key) = seen.replace(key) {
                if !self.0.contains(&key) {
                    self.0.push(key);
                }
            }
        }
        Ok(())
    }
}

pub fn tool_description() -> &'static str {
    "Validate, pretty-print, or extract a value from JSON. Use this when \
     you're unsure whether a string is valid JSON, when you need a clean \
     indented copy, or when you want a specific nested value. Operations: \
     `validate` (returns `valid` or a parse error with line/column), \
     `format` (pretty-prints with `indent` spaces, default 2 — also \
     validates as a side effect), \
     `extract` (returns the value at a JSON Pointer path, RFC 6901, e.g. \
     `/users/0/name`; leading slash, slash-separated, integer indices for \
     arrays, `~1` escapes `/`, `~0` escapes `~`). `format` and `extract` \
     keep key order but re-write numbers as 64-bit values: an integer \
     beyond the 64-bit range, or a decimal with more than ~17 significant \
     digits, comes back rounded. A key repeated in one object is pointed \
     out: only its last value is kept."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "input": { "type": "string", "description": "The JSON text." },
            "op": {
                "type": "string",
                "enum": ["validate", "format", "extract"],
                "description": "Operation to perform."
            },
            "path": { "type": "string", "description": "JSON Pointer for `extract` (e.g. `/users/0/name`). Empty pointer (`\"\"`) returns the root." },
            "indent": { "type": "integer", "minimum": 0, "maximum": 8, "description": "Indent for `format`. Defaults to 2." }
        },
        "required": ["input", "op"],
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
    let op = match args.get("op").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `op` argument"),
    };
    // Ahead of the output: the model's copy of a long one is cut at the end.
    let noted = |out: String| match repeated_keys(input) {
        Some(note) => ok(format!("Note: {note}.\n\n{out}")),
        None => ok(out),
    };
    match op {
        "validate" => match validate(input) {
            Ok(()) => ok(repeated_keys(input).map_or_else(|| "valid".to_string(), |note| format!("valid, but {note}"))),
            Err(e) => err(e),
        },
        "format" => {
            let parsed = match parse(input) {
                Ok(v) => v,
                Err(e) => return err(e),
            };
            // Clamp at the schema's documented max of 8. The schema declares
            // `maximum: 8` but Tauri does not enforce JSON-Schema at the IPC
            // boundary, so a model that ignores the schema could otherwise
            // pass `indent: 1_000_000` and allocate a 1 MiB indent string.
            // `lenient_i64` so a float-shaped `4.0` counts rather than
            // falling back to the default unnoticed.
            let indent = match crate::tools::int_arg(args, "indent", 2) {
                Ok(n) => u64::try_from(n).unwrap_or(2).min(8),
                Err(e) => return err(e),
            };
            match pretty(&parsed, indent as usize) {
                Ok(out) => noted(out),
                Err(e) => err(e),
            }
        }
        "extract" => {
            let path = match args.get("path").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => return err("missing required `path` argument for extract"),
            };
            let parsed = match parse(input) {
                Ok(v) => v,
                Err(e) => return err(e),
            };
            // A pointer starts with `/`; `users/0/name` is one with the slash
            // forgotten, so read it as meant rather than report it missing.
            let pointer = if path.is_empty() || path.starts_with('/') {
                path.to_string()
            } else {
                format!("/{path}")
            };
            match parsed.pointer(&pointer) {
                Some(v) => match pretty(v, 2) {
                    Ok(out) => noted(out),
                    Err(e) => err(e),
                },
                // JSONPath (`$.users[0].name`) finds nothing as a pointer, and
                // "no value" would read as a missing key.
                None if path.starts_with('$') || path.contains('[') => err(format!(
                    "`{path}` looks like JSONPath; this tool takes a JSON Pointer \
                     instead — `$.users[0].name` is `/users/0/name`"
                )),
                None => err(format!("no value found at JSON Pointer `{pointer}`")),
            }
        }
        other => err(format!("unknown op `{other}`")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validate_accepts_valid_json() {
        let r = dispatch(&json!({"input": r#"{"a":1}"#, "op": "validate"}));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "valid");
    }

    /// All three are valid JSON, and were called invalid.
    #[test]
    fn json_past_the_parsers_limits_is_still_valid() {
        let deep = |levels: usize| format!("{}{}", "[".repeat(levels), "]".repeat(levels));
        for input in [deep(128), deep(100_000), r#"{"a":1e400}"#.to_string()] {
            assert_eq!(dispatch(&json!({"input": input, "op": "validate"})).content_text, "valid");
            let r = dispatch(&json!({"input": input, "op": "format"}));
            assert!(r.is_error && r.content_text.starts_with("this is valid JSON, but"), "{}", r.content_text);
        }
        let r = dispatch(&json!({"input": format!("{}x", deep(128)), "op": "extract", "path": ""}));
        assert!(r.content_text.starts_with("invalid JSON at line 1 column 257"), "{}", r.content_text);
    }

    /// `format` dropped all but the last without a word.
    #[test]
    fn repeated_keys_are_pointed_out() {
        let run = |input: &str, op: &str| dispatch(&json!({"input": input, "op": op, "path": "/a"})).content_text;
        let twice = r#"{"a":1,"b":[{"c":1,"c":2,"c":3}],"a":2}"#;
        let note = r#"the same object has a key more than once ("c", "a"), and only the last value counts"#;
        assert_eq!(run(twice, "validate"), format!("valid, but {note}"));
        assert!(run(twice, "format").starts_with(&format!("Note: {note}.\n\n{{\n  \"a\": 2,")));
        assert_eq!(run(twice, "extract"), format!("Note: {note}.\n\n2"));
        assert_eq!(run(r#"[{"a":1},{"a":{"a":2}}]"#, "validate"), "valid");
        let many = (0..7).map(|i| format!(r#""k{i}":0,"k{i}":0"#)).collect::<Vec<_>>().join(",");
        assert!(run(&format!("{{{many}}}"), "validate").contains(r#""k4" and 2 more)"#));
    }

    #[test]
    fn validate_rejects_trailing_comma() {
        let r = dispatch(&json!({"input": r#"{"a":1,}"#, "op": "validate"}));
        assert!(r.is_error);
        assert!(r.content_text.contains("line") && r.content_text.contains("column"));
    }

    #[test]
    fn format_pretty_prints() {
        let r = dispatch(&json!({"input": r#"{"a":1,"b":[2,3]}"#, "op": "format"}));
        assert!(!r.is_error);
        // 2-space indent, key on its own line.
        assert!(r.content_text.contains("\n  \"a\": 1"));
    }

    /// Deep nesting plus indent made 40 KB of input about 20 MB of output;
    /// past MAX_OUTPUT_BYTES it's refused, and the serializer stops there
    /// rather than building the rest (B6-03).
    #[test]
    fn format_output_is_bounded() {
        let depth = 120;
        let input = format!("{}{}{}", "[".repeat(depth), vec!["0"; 20_000].join(","), "]".repeat(depth));
        let r = dispatch(&json!({"input": input, "op": "format", "indent": 8}));
        assert!(r.is_error);
        assert!(r.content_text.contains("would exceed"), "{}", r.content_text);
        let r = dispatch(&json!({"input": input, "op": "extract", "path": ""}));
        assert!(r.is_error, "extract pretty-prints too");
        // Small enough, it formats as before.
        let r = dispatch(&json!({"input": "[[1,2]]", "op": "format", "indent": 8}));
        assert_eq!(r.content_text, "[\n        [\n                1,\n                2\n        ]\n]");
    }

    #[test]
    fn format_respects_indent() {
        let r = dispatch(&json!({"input": r#"{"a":1}"#, "op": "format", "indent": 4}));
        assert!(!r.is_error);
        assert!(r.content_text.contains("\n    \"a\""));
    }

    /// Keys come back in the order the model wrote them; without serde_json's
    /// `preserve_order` they were re-sorted alphabetically.
    #[test]
    fn format_and_extract_keep_key_order() {
        let input = r#"{"zeta":1,"alpha":{"y":2,"b":3},"mid":[{"k2":0,"k1":0}]}"#;
        let r = dispatch(&json!({"input": input, "op": "format", "indent": 0}));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text.replace('\n', ""), input.replace(':', ": "));
        let r = dispatch(&json!({"input": input, "op": "extract", "path": "/alpha"}));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "{\n  \"y\": 2,\n  \"b\": 3\n}");
    }

    #[test]
    fn extract_walks_path() {
        let r = dispatch(&json!({
            "input": r#"{"users":[{"name":"Ada"},{"name":"Linus"}]}"#,
            "op": "extract",
            "path": "/users/1/name",
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "\"Linus\"");
    }

    #[test]
    fn extract_empty_path_returns_root() {
        let r = dispatch(&json!({"input": "[1,2,3]", "op": "extract", "path": ""}));
        assert!(!r.is_error);
        assert!(r.content_text.contains("1"));
        assert!(r.content_text.contains("3"));
    }

    #[test]
    fn extract_missing_path_is_error() {
        let r = dispatch(&json!({"input": r#"{"a":1}"#, "op": "extract", "path": "/missing"}));
        assert!(r.is_error);
    }

    #[test]
    fn extract_reads_a_path_missing_its_leading_slash() {
        let input = r#"{"users":[{"name":"Ada"}]}"#;
        let r = dispatch(&json!({"input": input, "op": "extract", "path": "users/0/name"}));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "\"Ada\"");
        let r = dispatch(&json!({"input": input, "op": "extract", "path": "users/1"}));
        assert!(r.is_error);
        assert!(r.content_text.contains("`/users/1`"), "{}", r.content_text);
    }

    #[test]
    fn extract_points_jsonpath_at_pointer_syntax() {
        let input = r#"{"users":[{"name":"Ada"}]}"#;
        for path in ["$.users[0].name", "users[0]"] {
            let r = dispatch(&json!({"input": input, "op": "extract", "path": path}));
            assert!(r.is_error, "{path}");
            assert!(r.content_text.contains("JSONPath"), "{path}: {}", r.content_text);
        }
    }

    #[test]
    fn format_accepts_a_float_shaped_indent() {
        let r = dispatch(&json!({"input": r#"{"a":1}"#, "op": "format", "indent": 4.0}));
        assert!(!r.is_error);
        assert!(r.content_text.contains("\n    \"a\""), "{}", r.content_text);
    }
}
