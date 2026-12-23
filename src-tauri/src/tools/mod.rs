//! Backend "tools" that augment a chat with out-of-band capabilities.
//!
//! Four flavours live here:
//! * [`fetch_url`] — user-driven URL prefetcher. The frontend scans the
//!   user message, calls `fetch_url` for each link, and inlines the
//!   returned text into the outgoing prompt before streaming starts.
//!   The model doesn't get to *decide* to fetch.
//! * Model-driven built-ins (`calculate`, `datetime`, `count`, …) —
//!   exposed to the model alongside MCP tools when their per-tool toggle
//!   in Settings → Tools is on. The model calls them via `tools/call`
//!   and the answer flows back through the standard tool-result path.
//!   [`builtin`] is the registry every built-in is registered in; it's
//!   the only thing `commands::chat_stream` and `mcp::dispatch_tool_call`
//!   need to talk to.
//! * Workspace filesystem tools ([`fs`]) — the same model-driven shape,
//!   but scoped to the directory the user picked for the current chat.
//!   They are the only built-ins that touch the disk, the only ones that
//!   need context beyond their arguments, and the only ones whose
//!   mutating half goes through the per-call approval prompt.
//! * [`run_script`] — runs code the model wrote, or a script in the
//!   workspace, asking every time. Outside the registry: a run is a
//!   process, not an in-process call.

pub mod ask_user;
pub mod builtin;
pub mod calculate;
pub mod count;
pub mod datetime;
pub mod diff_text;
pub mod encode_tool;
pub mod fetch_url;
pub mod fs;
pub mod hash;
pub mod ip_tool;
pub mod json_tool;
pub mod pdf;
pub mod plan;
pub mod random;
pub mod regex_tool;
pub mod run_script;
pub mod search_chats;
pub mod search_sources;
pub mod sort_tool;
pub mod table;
pub mod unit_convert;
pub mod uuid_gen;
pub mod web_search;

/// Read an integer argument a model may have written in float shape.
///
/// Local models routinely emit `5.0` where the schema says `integer`, and
/// `as_i64`/`as_u64` reject that outright — which in the callers that fall
/// back to a default meant the argument was silently ignored (`count: 5.0`
/// generating one UUID) or reported missing when it was plainly there.
/// A float is accepted only when it is exactly integral.
pub fn lenient_i64(args: &serde_json::Value, key: &str) -> Option<i64> {
    lenient_i64_value(args.get(key)?)
}

/// [`lenient_i64`] for a value already in hand — a field inside a nested
/// spec rather than a top-level argument.
///
/// A string holding one counts too (`"5"`, `"5.0"`): local models write
/// those as well, and they were reported missing or silently ignored.
pub fn lenient_i64_value(v: &serde_json::Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    if let Some(s) = v.as_str() {
        let s = s.trim();
        return s.parse::<i64>().ok().or_else(|| integral(s.parse::<f64>().ok()?));
    }
    integral(v.as_f64()?)
}

/// `f` as an i64 when it is exactly a whole number i64 can hold.
fn integral(f: f64) -> Option<i64> {
    if f.fract() != 0.0 {
        return None;
    }
    // Float→int casts saturate rather than wrap, so round-trip to reject
    // magnitudes i64 can't actually hold.
    let n = f as i64;
    (n as f64 == f).then_some(n)
}

/// A number argument, also when written as a string (`"12.5"`).
pub fn lenient_f64(args: &serde_json::Value, key: &str) -> Option<f64> {
    let v = args.get(key)?;
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())
}

/// A boolean argument, also when written as the string `"true"` or `"false"`.
pub fn lenient_bool(args: &serde_json::Value, key: &str) -> Option<bool> {
    let v = args.get(key)?;
    v.as_bool().or_else(|| match v.as_str()?.trim().to_ascii_lowercase().as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    })
}

/// An optional integer argument: `default` when it's absent, an error when
/// it's there but no integer. Falling back to the default for a value the
/// model plainly sent hid its mistake (`count: "five"` made one UUID).
pub fn int_arg(args: &serde_json::Value, key: &str, default: i64) -> Result<i64, String> {
    match args.get(key) {
        None | Some(serde_json::Value::Null) => Ok(default),
        Some(v) => lenient_i64_value(v).ok_or_else(|| format!("`{key}` must be an integer")),
    }
}

/// [`int_arg`] for a boolean.
pub fn bool_arg(args: &serde_json::Value, key: &str, default: bool) -> Result<bool, String> {
    match args.get(key) {
        None | Some(serde_json::Value::Null) => Ok(default),
        Some(_) => lenient_bool(args, key).ok_or_else(|| format!("`{key}` must be true or false")),
    }
}

/// [`int_arg`] for a string, `None` when it's absent. For an option: without
/// it, `version: 7` made v4 UUIDs.
pub fn str_arg<'a>(args: &'a serde_json::Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => v.as_str().map(Some).ok_or_else(|| format!("`{key}` must be a string")),
    }
}

/// A number to compare and sort by. An f64 holds some 16 digits, so longer
/// ids that differ in the last ones came out equal; `whole`, a whole number
/// read as one, tells those apart.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Exact {
    pub value: f64,
    pub whole: Option<i128>,
}

impl Exact {
    /// `value` mustn't be NaN.
    pub fn new(value: f64, whole: Option<i128>) -> Self {
        // `-0` is 0.
        Self { value: value + 0.0, whole }
    }
}

impl Ord for Exact {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // By value first: with some of them whole and some not, only that
        // puts all of them in one order.
        let whole = |n: &Self| n.whole.unwrap_or(n.value as i128);
        self.value.total_cmp(&other.value).then_with(|| whole(self).cmp(&whole(other)))
    }
}

impl PartialOrd for Exact {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Exact {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Exact {}

/// A tool's error result.
pub(crate) fn err(msg: impl Into<String>) -> crate::mcp::types::McpCallResult {
    crate::mcp::types::McpCallResult {
        content_text: msg.into(),
        is_error: true,
        ..Default::default()
    }
}

/// A tool's plain-text result.
pub(crate) fn ok(text: impl Into<String>) -> crate::mcp::types::McpCallResult {
    crate::mcp::types::McpCallResult {
        content_text: text.into(),
        is_error: false,
        ..Default::default()
    }
}

/// The bytes `input` spells in hex, whitespace ignored.
pub(crate) fn decode_hex(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = input.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    // Reject anything but hex digits before the byte-index slicing
    // below. `cleaned` is built by filtering `chars()`, so a retained
    // multi-byte char (e.g. `中`) would otherwise make
    // `&cleaned[i..i + 2]` slice mid-character and panic ("byte index
    // N is not a char boundary"). And `from_str_radix` takes a sign:
    // `+a+b` hashed as the bytes 0a 0b.
    if !cleaned.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("hex input must contain only ASCII hex digits".to_string());
    }
    if !cleaned.len().is_multiple_of(2) {
        return Err("hex input has an odd number of characters".to_string());
    }
    (0..cleaned.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&cleaned[i..i + 2], 16))
        .collect::<Result<Vec<u8>, _>>()
        .map_err(|e| format!("invalid hex input: {e}"))
}

/// `bytes` as lowercase hex, into one buffer (it was a `format!` a byte).
pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(DIGITS[usize::from(b >> 4)] as char);
        s.push(DIGITS[usize::from(b & 0xf)] as char);
    }
    s
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    /// Each of these ran with the option's default instead, and said nothing:
    /// `algorithm: 512` gave a SHA-256 digest.
    #[test]
    fn an_option_of_the_wrong_type_is_refused() {
        for (key, r) in [
            ("version", super::uuid_gen::dispatch(&json!({"version": 7}))),
            ("algorithm", super::hash::dispatch(&json!({"input": "abc", "algorithm": 512}))),
            ("input_format", super::hash::dispatch(&json!({"input": "abc", "input_format": ["hex"]}))),
            ("mode", super::diff_text::dispatch(&json!({"a": "a", "b": "b", "mode": 1}))),
            ("mode", super::sort_tool::dispatch(&json!({"input": "b\na", "mode": ["natural"]}))),
            ("op", super::encode_tool::dispatch(&json!({"input": "YQ==", "format": "base64", "op": ["decode"]}))),
            ("op", super::random::dispatch(&json!({"op": ["dice"], "dice": "2d6"}))),
            ("op", super::regex_tool::dispatch(&json!({"pattern": "a", "input": "a", "op": ["split"]}))),
            ("flags", super::regex_tool::dispatch(&json!({"pattern": "a", "input": "A", "flags": ["i"]}))),
            ("sort_by", super::table::dispatch(None, &json!({"input": "a\n1", "sort_by": ["a"]}))),
        ] {
            assert!(r.is_error, "{key}: {}", r.content_text);
            assert_eq!(r.content_text, format!("`{key}` must be a string"));
        }
        assert!(!super::uuid_gen::dispatch(&json!({"version": null})).is_error, "null is left out");
    }
}
