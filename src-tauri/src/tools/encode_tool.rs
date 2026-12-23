//! Built-in `encode` tool — text to and from base64, URL and HTML escapes,
//! hex bytes and Unicode code points. Models garble padding, miss
//! characters that need escaping, and can't see the invisible ones; each
//! format is a few lines, so we just do it ourselves.
//!
//! It was `base64` up to 1.8, which its settings key still says. Agents'
//! tool lists that name it so are read as this tool (`db::agent_from_row`).

use super::fs::unreviewable_char;
use super::{decode_hex, err, hex, ok, str_arg};
use base64::Engine;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "encode";

/// Bigger blobs aren't realistic for in-chat operations, and escaping can
/// make text six times longer.
const MAX_INPUT_BYTES: usize = 1024 * 1024;
/// Characters `codepoints` lists, one a line. The rest are counted.
const MAX_CODEPOINTS: usize = 1_000;

/// What RFC 3986 lets stand in any part of a URL; everything else is
/// escaped, as JavaScript's `encodeURIComponent` does (bar `!'()*`).
const URL_ESCAPED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

pub fn tool_description() -> &'static str {
    "Encode or decode text exactly, or reveal hidden characters in it. Formats: \
     `base64`; `base64url` (the `-` and `_` alphabet); `url` \
     (percent-encoding for one part of a URL such as a query value — `/`, \
     `?` and `&` are escaped too; `+` is left alone on decode); `html` \
     (entities); `hex` (the UTF-8 bytes); `codepoints` (each character as \
     `U+00E9`, invisible ones marked — use it to look for them). Decoded \
     bytes that aren't UTF-8 text come back as hex."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "input": { "type": "string", "description": "The string to encode or decode." },
            "format": {
                "type": "string",
                "enum": ["base64", "base64url", "url", "html", "hex", "codepoints"]
            },
            "op": {
                "type": "string",
                "enum": ["encode", "decode"],
                "description": "Defaults to encode."
            }
        },
        "required": ["input", "format"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    let Some(input) = args.get("input").and_then(Value::as_str) else {
        return err("missing required `input` argument (string)");
    };
    if input.len() > MAX_INPUT_BYTES {
        return err(format!("input is {} bytes; max is {MAX_INPUT_BYTES}", input.len()));
    }
    let format = args.get("format").and_then(Value::as_str).unwrap_or_default();
    let done = match str_arg(args, "op") {
        Ok(None | Some("encode")) => encode(input, format),
        Ok(Some("decode")) => decode(input, format),
        Ok(Some(other)) => Err(format!("unknown op `{other}` — use encode or decode")),
        Err(e) => Err(e),
    };
    match done {
        Ok(text) => ok(text),
        Err(e) => err(e),
    }
}

fn unknown(format: &str) -> String {
    format!("unknown format `{format}` — use base64, base64url, url, html, hex or codepoints")
}

fn encode(input: &str, format: &str) -> Result<String, String> {
    use base64::engine::general_purpose::{STANDARD, URL_SAFE};
    Ok(match format {
        "base64" => STANDARD.encode(input),
        "base64url" => URL_SAFE.encode(input),
        "url" => utf8_percent_encode(input, URL_ESCAPED).to_string(),
        "html" => {
            let mut out = String::with_capacity(input.len());
            for c in input.chars() {
                match c {
                    '&' => out.push_str("&amp;"),
                    '<' => out.push_str("&lt;"),
                    '>' => out.push_str("&gt;"),
                    '"' => out.push_str("&quot;"),
                    '\'' => out.push_str("&#39;"),
                    _ => out.push(c),
                }
            }
            out
        }
        "hex" => hex(input.as_bytes()),
        "codepoints" => list_codepoints(input),
        other => return Err(unknown(other)),
    })
}

fn decode(input: &str, format: &str) -> Result<String, String> {
    let bytes = match format {
        "base64" | "base64url" => {
            decode_lenient(input, format == "base64url").map_err(|e| format!("invalid base64 input: {e}"))?
        }
        "url" => percent_decode_str(input).collect(),
        "html" => return Ok(super::fetch_url::decode_entities(input, '\u{A0}')),
        "hex" => decode_hex(input)?,
        "codepoints" => return read_codepoints(input),
        other => return Err(unknown(other)),
    };
    // The bytes come back from the error: no copy kept for it.
    Ok(String::from_utf8(bytes).unwrap_or_else(|e| format!("(non-UTF-8 bytes, hex) {}", hex(e.as_bytes()))))
}

/// Each character of `input` on a line: its code point, then itself, or
/// what it is when it wouldn't show.
fn list_codepoints(input: &str) -> String {
    let mut lines: Vec<String> = input
        .chars()
        .take(MAX_CODEPOINTS)
        .map(|c| {
            let shown = match c {
                _ if c.is_control() => "(control character)".to_string(),
                _ if unreviewable_char(c) => "(invisible)".to_string(),
                _ if c.is_whitespace() => "(space)".to_string(),
                _ => c.to_string(),
            };
            format!("U+{:04X} {shown}", u32::from(c))
        })
        .collect();
    let left = input.chars().count().saturating_sub(MAX_CODEPOINTS);
    if left > 0 {
        lines.push(format!("… and {left} more"));
    }
    lines.join("\n")
}

/// The text `U+0063 U+0061 …` spells, separated by spaces or commas.
fn read_codepoints(input: &str) -> Result<String, String> {
    input
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|t| !t.is_empty())
        .map(|token| {
            let digits = token.strip_prefix("U+").or_else(|| token.strip_prefix("u+")).unwrap_or(token);
            u32::from_str_radix(digits, 16)
                .ok()
                .and_then(char::from_u32)
                .ok_or_else(|| format!("`{token}` isn't a code point — write them like `U+00E9 U+200B`"))
        })
        .collect()
}

/// Decode base64 the way it gets pasted. Padding is optional — the
/// convention most user-facing base64 tools (incl. `python -m base64`)
/// use — and whitespace anywhere is dropped first: PEM bodies wrap every 64
/// columns and MIME parts every 76, and trimming only the ends refused them.
/// Shared with `hash`'s base64 input.
pub fn decode_lenient(input: &str, url_safe: bool) -> Result<Vec<u8>, base64::DecodeError> {
    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    let cleaned: String = input.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let (padded, unpadded) = if url_safe {
        (&URL_SAFE, &URL_SAFE_NO_PAD)
    } else {
        (&STANDARD, &STANDARD_NO_PAD)
    };
    padded.decode(&cleaned).or_else(|_| unpadded.decode(&cleaned))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(format: &str, op: &str, input: &str) -> String {
        let r = dispatch(&json!({"input": input, "format": format, "op": op}));
        assert!(!r.is_error, "{format} {op}: {}", r.content_text);
        r.content_text
    }

    #[test]
    fn every_format_encodes_as_expected_and_back() {
        let text = "a+b/c?d=<é> & \"ż\"\u{200B}";
        for (format, want) in [
            ("base64", "YStiL2M/ZD08w6k+ICYgIsW8IuKAiw=="),
            ("base64url", "YStiL2M_ZD08w6k-ICYgIsW8IuKAiw=="),
            ("url", "a%2Bb%2Fc%3Fd%3D%3C%C3%A9%3E%20%26%20%22%C5%BC%22%E2%80%8B"),
            ("html", "a+b/c?d=&lt;é&gt; &amp; &quot;ż&quot;\u{200B}"),
            ("hex", "612b622f633f643d3cc3a93e20262022c5bc22e2808b"),
        ] {
            assert_eq!(call(format, "encode", text), want, "{format}");
            assert_eq!(call(format, "decode", want), text, "{format}");
        }
        assert_eq!(call("url", "encode", "A-z_0.9~"), "A-z_0.9~");
    }

    #[test]
    fn codepoints_show_what_cant_be_seen() {
        let listed = call("codepoints", "encode", "é\u{200B}\u{A0}\n😀");
        assert_eq!(listed, "U+00E9 é\nU+200B (invisible)\nU+00A0 (space)\nU+000A (control character)\nU+1F600 😀");
        assert_eq!(call("codepoints", "decode", "U+00E9, u+200b 1F600"), "é\u{200B}😀");
        for bad in ["U+D800", "U+110000", "hello"] {
            assert!(dispatch(&json!({"input": bad, "format": "codepoints", "op": "decode"})).is_error, "{bad}");
        }
        let long = call("codepoints", "encode", &"x".repeat(MAX_CODEPOINTS + 5));
        assert!(long.ends_with("… and 5 more"));
    }

    /// PEM and MIME wrap base64 into fixed-width lines, and plenty of it
    /// comes without padding.
    #[test]
    fn base64_decodes_as_it_gets_pasted() {
        assert_eq!(call("base64", "decode", "aGVsbG8"), "hello");
        assert_eq!(call("base64", "decode", "aGVs\r\nbG8g\n d29y bGQ=\n"), "hello world");
    }

    #[test]
    fn bytes_that_arent_text_come_back_as_hex() {
        assert_eq!(call("base64", "decode", "//79"), "(non-UTF-8 bytes, hex) fffefd");
        assert_eq!(call("url", "decode", "%FF"), "(non-UTF-8 bytes, hex) ff");
    }

    #[test]
    fn bad_input_and_formats_are_refused() {
        for args in [
            json!({"input": "@@@@", "format": "base64", "op": "decode"}),
            json!({"input": "abc", "format": "hex", "op": "decode"}),
            json!({"input": "+a+b", "format": "hex", "op": "decode"}),
            json!({"input": "a", "format": "rot13"}),
            json!({"input": "a"}),
            json!({"format": "hex"}),
        ] {
            assert!(dispatch(&args).is_error, "{args}");
        }
        assert!(dispatch(&json!({"input": "a"})).content_text.contains("base64url"));
    }
}
