//! Earlier replies' tool calls, sent back with them.
//!
//! Without them a model remembered only what it had *said* about its tools'
//! results, never the results themselves: asked a follow-up, it ran the same
//! tools again, or guessed. The frontend picks and shortens what goes back
//! (`src/lib/toolReplay.ts` — the latest reply's results nearly whole, older
//! ones cut short); this sends it in the provider's own shape.

use serde_json::Value;

use super::{Shape, ToolRequest};
use crate::providers::{cap_tool_text, ChatMessageIn, MAX_TOOL_RESULT_BYTES};

/// An earlier reply, ready for the history.
pub(crate) struct Replayed {
    /// The assistant turn that called the tools and one turn per result, in
    /// the provider's shape — empty when there were none, or when they go as
    /// text instead.
    pub turns: Vec<Value>,
    /// What the reply said, after the calls as text when they go that way.
    pub text: String,
}

/// `m` as the history sends it. `structured`: the request offers tools, so
/// the calls go back as real tool turns. Without tools on offer they go as
/// text ahead of the reply: strict servers refuse tool-call history in a
/// request that declares no tools.
pub(crate) fn replay<S: Shape>(shape: &S, m: &ChatMessageIn, structured: bool) -> Replayed {
    if m.role != "assistant" || m.tool_calls.is_empty() {
        return Replayed { turns: Vec::new(), text: m.content.clone() };
    }
    if !structured {
        let calls = as_text(m);
        let text = if m.content.is_empty() { calls } else { format!("{calls}\n\n{}", m.content) };
        return Replayed { turns: Vec::new(), text };
    }
    let requests: Vec<ToolRequest> = m
        .tool_calls
        .iter()
        .map(|c| {
            // Arguments the model wrote that weren't JSON are kept as the
            // text it sent. Sent back that way, a server that reads the
            // history's arguments (Ollama wants an object) refuses the whole
            // request — this one and every later one in the chat.
            let arguments = if c.arguments.is_object() { c.arguments.clone() } else { Value::Object(Default::default()) };
            ToolRequest {
                name: c.name.clone(),
                wire_id: c.id.clone(),
                wire_arguments: shape.wire_arguments(&arguments),
                arguments,
                wire_extra: None,
            }
        })
        .collect();
    let mut turns = vec![shape.assistant_turn("", &requests)];
    for (call, req) in m.tool_calls.iter().zip(&requests) {
        turns.push(shape.tool_turn(req, &cap_tool_text(&call.result, MAX_TOOL_RESULT_BYTES)));
    }
    Replayed { turns, text: m.content.clone() }
}

/// The calls as a block of text, for a request without tools.
fn as_text(m: &ChatMessageIn) -> String {
    let mut out = String::from("[Tools I used for this reply, and what they returned]");
    for c in &m.tool_calls {
        let args = match &c.arguments {
            Value::Object(o) if o.is_empty() => String::new(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        let result = cap_tool_text(&c.result, MAX_TOOL_RESULT_BYTES);
        out.push_str(&format!("\n\n{}({args}) returned:\n{result}", c.name));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::HistoryToolCall;
    use serde_json::json;

    /// The OpenAI shape, enough to write history with.
    struct OpenAiLike;

    impl Shape for OpenAiLike {
        fn assistant_turn(&self, text: &str, calls: &[ToolRequest]) -> Value {
            json!({ "role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) },
                    "tool_calls": calls.iter().map(|c| json!({ "id": c.wire_id, "function": { "name": c.name, "arguments": c.wire_arguments } })).collect::<Vec<_>>() })
        }
        fn tool_turn(&self, call: &ToolRequest, content: &str) -> Value {
            json!({ "role": "tool", "tool_call_id": call.wire_id, "content": content })
        }
        fn wire_arguments(&self, arguments: &Value) -> Value {
            json!(arguments.to_string())
        }
    }

    fn reply(calls: Vec<HistoryToolCall>) -> ChatMessageIn {
        ChatMessageIn { role: "assistant".into(), content: "It's 4.".into(), images: Vec::new(), tool_calls: calls, thinking: None }
    }

    fn call(id: &str, result: &str) -> HistoryToolCall {
        HistoryToolCall { id: id.into(), name: "calculate".into(), arguments: json!({ "expr": "2+2" }), result: result.into() }
    }

    #[test]
    fn with_tools_on_offer_the_calls_go_back_as_tool_turns() {
        let r = replay(&OpenAiLike, &reply(vec![call("h0_0", "4"), call("h0_1", "5")]), true);
        assert_eq!(r.turns.len(), 3);
        assert_eq!(r.turns[0]["content"], Value::Null);
        assert_eq!(r.turns[0]["tool_calls"][1]["id"], "h0_1");
        assert_eq!(r.turns[0]["tool_calls"][0]["function"]["arguments"], r#"{"expr":"2+2"}"#);
        assert_eq!(r.turns[2], json!({ "role": "tool", "tool_call_id": "h0_1", "content": "5" }));
        assert_eq!(r.text, "It's 4.");
    }

    #[test]
    fn arguments_that_werent_json_go_back_as_none() {
        let mut bad = call("h0_0", "error: arguments must be an object");
        bad.arguments = json!("{city: Oslo}");
        let r = replay(&OpenAiLike, &reply(vec![bad]), true);
        assert_eq!(r.turns[0]["tool_calls"][0]["function"]["arguments"], "{}");
    }

    #[test]
    fn without_tools_they_go_as_text_ahead_of_the_reply() {
        let r = replay(&OpenAiLike, &reply(vec![call("h0_0", "4")]), false);
        assert!(r.turns.is_empty());
        assert!(r.text.starts_with("[Tools I used"), "{}", r.text);
        assert!(r.text.contains("calculate({\"expr\":\"2+2\"}) returned:\n4"), "{}", r.text);
        assert!(r.text.ends_with("\n\nIt's 4."));
    }

    #[test]
    fn a_result_is_capped_whatever_the_renderer_sent() {
        let big = "z".repeat(MAX_TOOL_RESULT_BYTES * 2);
        let r = replay(&OpenAiLike, &reply(vec![call("h0_0", &big)]), true);
        assert!(r.turns[1]["content"].as_str().unwrap().len() < MAX_TOOL_RESULT_BYTES + 300);
    }

    #[test]
    fn other_messages_pass_through() {
        let user = ChatMessageIn { role: "user".into(), content: "hi".into(), images: Vec::new(), tool_calls: Vec::new(), thinking: None };
        let r = replay(&OpenAiLike, &user, true);
        assert!(r.turns.is_empty());
        assert_eq!(r.text, "hi");
    }
}
