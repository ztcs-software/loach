//! Keeping a reply's running history inside the model's context window.
//!
//! Every round re-sends the whole conversation, tool results included, so it
//! grows with each one. Before a round goes out, [`fit`] measures the
//! messages in estimated tokens against a [`Budget`] — the model's context
//! length, less room for the reply and for the tool definitions — and, when
//! they don't fit, shortens the oldest tool results, then drops them. It
//! never touches what the user, the system prompt or the model said, nor the
//! results the model is about to read.
//!
//! Tokens are estimated, not counted: Loach has no tokenizer for the model.
//! The rates match the frontend's context bar (`src/lib/contextUsage.ts`).

use serde_json::{json, Value};

/// Context length assumed when the request names none. The frontend always
/// sends one (the model's, or 32k for an OpenAI-compatible server).
const DEFAULT_NUM_CTX: usize = crate::providers::ollama::DEFAULT_NUM_CTX as usize;

/// Characters a token for tool definitions and arguments: JSON, denser than
/// prose (`TOOL_CHARS_PER_TOKEN`).
const JSON_CHARS_PER_TOKEN: f64 = 3.75;

/// What an image costs, whatever its base64 size: vision models encode one
/// into a few hundred to a thousand tokens.
const IMAGE_TOKENS: usize = 768;

/// Role markers and separators the chat template adds to every message.
const MESSAGE_OVERHEAD: usize = 4;

/// Least the messages are given, however small the window: below it, the
/// latest turn alone wouldn't fit, and trimming tool results can't help.
const MIN_BUDGET: usize = 1024;

/// How much of an older tool result the first pass keeps.
const SHORTENED_CHARS: usize = 1500;

/// Tokens a request may spend on its messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Budget {
    pub tokens: usize,
}

impl Budget {
    /// The context window less room for the reply (Max Tokens, at most half
    /// the window; a quarter of it when unset) and for the tool definitions,
    /// which go out with every round.
    pub(crate) fn new(num_ctx: Option<u32>, max_tokens: Option<u32>, tools_chars: usize) -> Self {
        let window = num_ctx.map_or(DEFAULT_NUM_CTX, |n| n as usize);
        let reply = max_tokens.map_or(window / 4, |n| n as usize).min(window / 2);
        let tools = (tools_chars as f64 / JSON_CHARS_PER_TOKEN).ceil() as usize;
        Self { tokens: window.saturating_sub(reply + tools).max(MIN_BUDGET) }
    }
}

/// Characters a token for `text`: ~4 for Latin-script text, ~1 for Chinese,
/// Japanese and Korean, blended by their share of the first 2000 characters.
fn chars_per_token(text: &str) -> f64 {
    let (mut total, mut cjk) = (0usize, 0usize);
    for c in text.chars().take(2000) {
        total += 1;
        if is_cjk(c) {
            cjk += 1;
        }
    }
    if total == 0 {
        4.0
    } else {
        4.0 - 3.0 * cjk as f64 / total as f64
    }
}

pub(crate) fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x1100..=0x11FF   // Hangul Jamo
        | 0x3040..=0x30FF // Hiragana, Katakana
        | 0x3400..=0x4DBF // CJK Extension A
        | 0x4E00..=0x9FFF // CJK Unified Ideographs
        | 0xAC00..=0xD7AF // Hangul syllables
        | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        | 0x20000..=0x2FFFF)
}

pub(crate) fn text_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    (text.chars().count() as f64 / chars_per_token(text)).ceil() as usize
}

fn json_tokens(v: &Value) -> usize {
    (v.to_string().chars().count() as f64 / JSON_CHARS_PER_TOKEN).ceil() as usize
}

/// Estimated tokens for a message's content: text, or content blocks in
/// any provider's shape — Anthropic's thinking, tool calls and tool results
/// among them.
fn content_tokens(content: Option<&Value>) -> usize {
    match content {
        Some(Value::String(s)) => text_tokens(s),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|part| match part.get("type").and_then(Value::as_str) {
                Some("text") => part.get("text").and_then(Value::as_str).map_or(0, text_tokens),
                Some("thinking") => part.get("thinking").and_then(Value::as_str).map_or(0, text_tokens),
                Some("image_url" | "image") => IMAGE_TOKENS,
                Some("tool_use") => part.get("input").map_or(0, json_tokens),
                Some("tool_result") => content_tokens(part.get("content")),
                _ => json_tokens(part),
            })
            .sum(),
        _ => 0,
    }
}

/// Estimated tokens for one message in any provider's shape: text or
/// multi-part content, Ollama's `images`, and any tool calls.
pub(crate) fn message_tokens(m: &Value) -> usize {
    let mut tokens = MESSAGE_OVERHEAD + content_tokens(m.get("content"));
    if let Some(Value::Array(images)) = m.get("images") {
        tokens += images.len() * IMAGE_TOKENS;
    }
    if let Some(calls) = m.get("tool_calls").filter(|c| !c.is_null()) {
        tokens += json_tokens(calls);
    }
    tokens
}

fn is_tool(m: &Value) -> bool {
    m.get("role").and_then(Value::as_str) == Some("tool")
}

fn tool_text(m: &Value) -> Option<&str> {
    m.get("content").and_then(Value::as_str)
}

const DROPPED: &str =
    "[earlier tool result dropped to keep the conversation inside the model's context window]";

fn shortened(text: &str) -> Option<String> {
    let total = text.chars().count();
    if total <= SHORTENED_CHARS + 200 {
        return None;
    }
    let head: String = text.chars().take(SHORTENED_CHARS).collect();
    Some(format!(
        "{head}\n\n[… shortened by Loach to fit the context window: {} more characters not shown. \
         Call the tool again if you need the rest.]",
        total - SHORTENED_CHARS
    ))
}

/// Shorten, then drop, the oldest tool results until the messages fit
/// `budget`. Two passes, oldest first: first older results keep only their
/// start, then — when that wasn't enough — they go altogether. Each goes on
/// to 80% of the budget: stopping the moment they fit, the next round's
/// results went over again, and every round changed an early message, so a
/// local server read the conversation again from there.
///
/// Never the results of the round that just ran — the tool messages after
/// the last other one, which the model is about to read: dropping them had
/// it ask for the same thing again until it ran out of rounds. Nor any
/// system, user or assistant message. When those alone don't fit, the
/// request goes as it is and the provider's own context limit shows.
pub(crate) fn fit(messages: &mut [Value], budget: Budget) {
    let mut total: usize = messages.iter().map(message_tokens).sum();
    if total <= budget.tokens {
        return;
    }
    let mark = budget.tokens / 5 * 4;
    let current_round = messages.iter().rposition(|m| !is_tool(m)).map_or(0, |i| i + 1);
    for pass in [shortened as fn(&str) -> Option<String>, |text: &str| {
        (text.chars().count() > DROPPED.len()).then(|| DROPPED.to_string())
    }] {
        if total <= budget.tokens {
            return;
        }
        for m in messages[..current_round].iter_mut().filter(|m| is_tool(m)) {
            if total <= mark {
                return;
            }
            let Some(replacement) = tool_text(m).and_then(pass) else {
                continue;
            };
            let before = message_tokens(m);
            m["content"] = json!(replacement);
            total = total - before + message_tokens(m);
        }
    }
    if total > budget.tokens {
        tracing::warn!(
            "messages need ~{total} tokens, over the budget of {} after trimming every earlier \
             tool result — sending as they are",
            budget.tokens
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(content: &str) -> Value {
        json!({ "role": "tool", "content": content })
    }

    fn total(messages: &[Value]) -> usize {
        messages.iter().map(message_tokens).sum()
    }

    #[test]
    fn the_budget_is_the_window_less_the_reply_and_the_tools() {
        assert_eq!(Budget::new(Some(16384), Some(4096), 3750).tokens, 16384 - 4096 - 1000);
        // Max Tokens past half the window only reserves half of it.
        assert_eq!(Budget::new(Some(8192), Some(100_000), 0).tokens, 4096);
        // Unset: a quarter for the reply, and the default window.
        assert_eq!(Budget::new(None, None, 0).tokens, DEFAULT_NUM_CTX - DEFAULT_NUM_CTX / 4);
        // Never below the floor.
        assert_eq!(Budget::new(Some(2048), Some(1024), 1_000_000).tokens, MIN_BUDGET);
    }

    #[test]
    fn estimates_count_text_images_and_tool_calls() {
        assert_eq!(text_tokens(&"a".repeat(400)), 100);
        // Chinese costs about a token a character.
        assert_eq!(text_tokens(&"字".repeat(100)), 100);
        let with_image = json!({ "role": "user", "content": "hi", "images": ["AAAA"] });
        assert_eq!(message_tokens(&with_image), MESSAGE_OVERHEAD + 1 + IMAGE_TOKENS);
        let parts = json!({ "role": "user", "content": [
            { "type": "text", "text": "abcd" },
            { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
        ]});
        assert_eq!(message_tokens(&parts), MESSAGE_OVERHEAD + 1 + IMAGE_TOKENS);
        let calls = json!({ "role": "assistant", "content": null, "tool_calls": [{ "function": { "name": "x" } }] });
        assert!(message_tokens(&calls) > MESSAGE_OVERHEAD);
        // Anthropic's blocks: the thinking's text, not its signature; an
        // image at its flat rate; a tool result by its text.
        let anthropic = json!({ "role": "assistant", "content": [
            { "type": "thinking", "thinking": "abcd", "signature": "s".repeat(4000) },
            { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "A".repeat(9000) } },
            { "type": "tool_result", "tool_use_id": "t", "content": "a".repeat(400) },
        ]});
        assert_eq!(message_tokens(&anthropic), MESSAGE_OVERHEAD + 1 + IMAGE_TOKENS + 100);
    }

    #[test]
    fn fitting_messages_are_left_alone() {
        let mut msgs = vec![json!({ "role": "user", "content": "hello" }), tool(&"x".repeat(5000))];
        let before = msgs.clone();
        fit(&mut msgs, Budget { tokens: 100_000 });
        assert_eq!(msgs, before);
    }

    #[test]
    fn older_results_are_shortened_before_any_is_dropped() {
        let big = "x".repeat(20_000);
        let mut msgs = vec![
            json!({ "role": "user", "content": "go" }),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            tool(&big),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            tool(&big),
            json!({ "role": "assistant", "content": "next" }),
            tool("latest"),
        ];
        // Room for both shortened, not for either whole.
        fit(&mut msgs, Budget { tokens: 3000 });
        for i in [2, 4] {
            let text = msgs[i]["content"].as_str().unwrap();
            assert!(text.contains("shortened by Loach"), "{i}: {}", &text[text.len() - 80..]);
        }
        assert!(total(&msgs) <= 3000);
        assert_eq!(msgs[6]["content"], "latest");
    }

    #[test]
    fn the_oldest_go_first_and_only_as_far_as_needed() {
        let big = "y".repeat(40_000);
        let mut msgs = vec![
            json!({ "role": "user", "content": "go" }),
            tool(&big),
            json!({ "role": "assistant", "content": "next" }),
            tool(&big),
            json!({ "role": "assistant", "content": "another" }),
            tool(&big),
            json!({ "role": "user", "content": "now" }),
        ];
        // Room for one whole result and a little more, at 80%.
        fit(&mut msgs, Budget { tokens: 14_000 });
        assert!(total(&msgs) <= 11_200, "{}", total(&msgs));
        assert!(msgs[1]["content"].as_str().unwrap().len() < 2000, "the oldest went first");
        assert_eq!(msgs[5]["content"].as_str().unwrap().len(), 40_000, "the newest stayed whole");
        // Only tool results change.
        assert_eq!(msgs[0]["content"], "go");
        assert_eq!(msgs[2]["content"], "next");
        assert_eq!(msgs[6]["content"], "now");
    }

    /// It stopped the moment the messages fit, so each round's result went
    /// over again and another early one was rewritten.
    #[test]
    fn trimming_leaves_room_for_the_next_rounds() {
        let mut msgs = vec![json!({ "role": "user", "content": "go" })];
        let mut changed = 0;
        for _ in 0..12 {
            msgs.push(json!({ "role": "assistant", "content": "next" }));
            msgs.push(tool(&"z".repeat(8000)));
            let before = msgs.clone();
            fit(&mut msgs, Budget { tokens: 20_000 });
            assert!(total(&msgs) <= 20_000);
            changed += usize::from(msgs != before);
        }
        assert_eq!(changed, 1);
    }

    #[test]
    fn the_results_about_to_be_read_are_never_trimmed() {
        // An image alone overflows the window: earlier results go, this
        // round's stay, and the request goes anyway.
        let result = "r".repeat(8000);
        let mut msgs = vec![
            json!({ "role": "user", "content": "look", "images": vec!["i"; 20] }),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            tool(&result),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            tool(&result),
            tool(&result),
        ];
        fit(&mut msgs, Budget { tokens: 2000 });
        assert_eq!(msgs[2]["content"], DROPPED);
        assert_eq!(msgs[4]["content"], result.as_str());
        assert_eq!(msgs[5]["content"], result.as_str());
    }

    #[test]
    fn short_results_are_kept_even_when_nothing_fits() {
        let mut msgs = vec![json!({ "role": "user", "content": "x".repeat(100_000) }), tool("ok"), json!({ "role": "user", "content": "?" })];
        fit(&mut msgs, Budget { tokens: 1000 });
        assert_eq!(msgs[1]["content"], "ok");
    }
}
