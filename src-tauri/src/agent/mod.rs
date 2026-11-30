//! The agent loop: one round trip to the model after another, running the
//! tools it asks for in between, until it answers — or until the chat's
//! round limit, when the reply pauses and the chat offers Continue.
//!
//! Both providers run their replies through [`run`]. What differs between
//! them — the request body, the streamed wire format, how a tool call and
//! its result are written into the history — sits behind [`Wire`]; the round
//! limit, the plan checklist (`update_plan`) and trimming to the context
//! window ([`context`]) are written once, here.
//!
//! [`policy`] is what a chat's saved agent allows a turn: its tools and its
//! round limit.

mod context;
mod history;
mod policy;

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use crate::mcp::McpToolDef;
use crate::providers::{execute_tool_call, resolve_qualified, ToolCallCtx};
use crate::stream::{CutOff, StreamEvent, StreamRegistry};

pub(crate) use context::Budget;
pub(crate) use history::replay;
pub use policy::{check_fields, check_ref, Policy, MAX_ROUNDS_LIMIT};

/// A tool call the model asked for, in Loach's terms.
pub(crate) struct ToolRequest {
    /// The name the model called it by — the tool's qualified name.
    pub name: String,
    /// Its arguments, parsed, as the tool gets them.
    pub arguments: Value,
    /// The id the provider pairs the call and its result by in the history.
    pub wire_id: String,
    /// The arguments as they go back into the history: an object for Ollama,
    /// the string the model sent for an OpenAI-compatible server.
    pub wire_arguments: Value,
}

/// How a round ended.
pub(crate) enum RoundEnd {
    /// The model answered. `Some` when a length limit cut it off.
    Done(Option<CutOff>),
    /// The model asked for these tools.
    Tools(Vec<ToolRequest>),
}

/// One round trip: what the model said, and how it ended.
pub(crate) struct Round {
    pub text: String,
    pub end: RoundEnd,
}

/// How a provider writes tool calls and their results into the history —
/// for a reply's own rounds, and for earlier replies' calls sent back with
/// them ([`replay`]).
pub(crate) trait Shape {
    /// The assistant turn that asked for `calls`, after saying `text`.
    fn assistant_turn(&self, text: &str, calls: &[ToolRequest]) -> Value;

    /// The turn carrying `call`'s result.
    fn tool_turn(&self, call: &ToolRequest, content: &str) -> Value;

    /// `arguments` as [`ToolRequest::wire_arguments`] carries them.
    fn wire_arguments(&self, arguments: &Value) -> Value;
}

/// A provider's side of the loop.
pub(crate) trait Wire: Shape {
    /// Send `messages`, stream the reply to the chat, and say how it ended.
    /// `last`: the final round, which may not call tools, so a model still
    /// reaching for one answers with what it has.
    ///
    /// `Ok(None)` when Stop ended it, and `Err` after an error: either way
    /// the wire has already told the chat (`Cancelled` / `Error`) and
    /// finished the stream.
    fn round(&mut self, messages: &[Value], last: bool) -> impl Future<Output = Result<Option<Round>>> + Send;

    /// The reply's token count and rate, once it ends. `waited`: time spent
    /// on approval prompts, left out of the rate.
    fn emit_metrics(&self, app: &AppHandle, channel: &str, start: Instant, waited: Duration);
}

/// The stream a reply runs in.
pub(crate) struct Run<'a> {
    pub app: &'a AppHandle,
    pub channel: &'a str,
    pub registry: &'a StreamRegistry,
    pub cancel: &'a Arc<Notify>,
    pub stream_id: &'a str,
    /// The tools this turn offers; a call is only run if it names one.
    pub tools: &'a [McpToolDef],
    pub tool_ctx: &'a ToolCallCtx<'a>,
    /// The chat's agent's round limit, else the default.
    pub max_rounds: u32,
    pub budget: Budget,
}

/// Whether a reply that answered in round `turn` (0-based) paused at the
/// round limit rather than finishing: it ran the last round, the one sent
/// without tools, while it had tools to use — so it may have stopped short
/// of the task. A limit of one round never offers tools, so it never pauses.
fn paused_at(turn: u32, max_rounds: u32, has_tools: bool) -> bool {
    has_tools && max_rounds > 1 && turn + 1 == max_rounds
}

/// Run a reply to the end: until the model answers, Stop, an error, or the
/// round limit. Always finishes the stream.
pub(crate) async fn run<W: Wire>(wire: &mut W, mut messages: Vec<Value>, r: Run<'_>) -> Result<()> {
    let start = Instant::now();
    let max_rounds = r.max_rounds.max(1);
    let has_tools = !r.tools.is_empty();
    for turn in 0..max_rounds {
        let last = turn + 1 == max_rounds;
        // Later rounds carry every tool result so far; keep the history
        // inside the model's window before each one.
        context::fit(&mut messages, r.budget);
        let Some(round) = wire.round(&messages, last).await? else {
            return Ok(());
        };
        let calls = match round.end {
            RoundEnd::Done(cut_off) => {
                // A length limit says more than the round limit does.
                let cut_off = cut_off.or(paused_at(turn, max_rounds, has_tools).then_some(CutOff::Rounds));
                finish(wire, &r, start, cut_off, has_tools);
                return Ok(());
            }
            // Asked for tools on the last round anyway (a server that
            // ignores `tool_choice`): nothing would read their results, so
            // they don't run.
            RoundEnd::Tools(_) if last => break,
            RoundEnd::Tools(calls) => calls,
        };

        // The assistant turn carrying the calls, with whatever the model
        // said before reaching for them — left out, the model saw no trace
        // of it and said it all again.
        messages.push(wire.assistant_turn(&round.text, &calls));
        for (idx, call) in calls.iter().enumerate() {
            // Loach's own id for the call, unique within the stream: the
            // chat pairs call, result and approval answer by it. Some
            // servers send an empty id or repeat one across rounds.
            let event_id = format!("call_{turn}_{idx}");
            let content = match resolve_qualified(r.tools, &call.name) {
                Some((def, tool_name)) => {
                    // Emits ToolCall, asks the user first when the tool
                    // needs it, runs it (honouring Stop), emits ToolResult.
                    let Some(outcome) =
                        execute_tool_call(r.tool_ctx, &event_id, def, &tool_name, &call.arguments).await
                    else {
                        let _ = r.app.emit(r.channel, StreamEvent::Cancelled);
                        r.registry.finish_own(r.stream_id, r.cancel);
                        return Ok(());
                    };
                    if !outcome.is_error && crate::tools::plan::is_plan_tool(def) {
                        if let Ok(steps) = crate::tools::plan::parse(&call.arguments) {
                            let _ = r.app.emit(r.channel, StreamEvent::Plan { steps });
                        }
                    }
                    outcome.for_model
                }
                None => unknown_tool(&r, &event_id, call),
            };
            messages.push(wire.tool_turn(call, &content));
        }
    }
    // The model still wanted tools when the last round ran out. What it did
    // is kept — the reply ends like any other, marked paused, and the chat
    // offers Continue, which sends its tool calls and results back with the
    // next message.
    finish(wire, &r, start, Some(CutOff::Rounds), has_tools);
    Ok(())
}

/// A call naming a tool this turn doesn't offer — its server switched off
/// since, say, or a name the model made up. The card still shows what it
/// asked for; the model is told it failed.
fn unknown_tool(r: &Run<'_>, event_id: &str, call: &ToolRequest) -> String {
    let msg = format!("unknown tool `{}` — server may have been disabled", call.name);
    crate::providers::emit_unknown_tool_call(r.app, r.channel, event_id, &call.name, call.arguments.clone());
    let _ = r.app.emit(
        r.channel,
        StreamEvent::ToolResult {
            id: event_id.to_string(),
            content: msg.clone(),
            is_error: true,
            attachments: Vec::new(),
            denied: false,
            timed_out: false,
        },
    );
    msg
}

fn finish<W: Wire>(wire: &W, r: &Run<'_>, start: Instant, cut_off: Option<CutOff>, tools: bool) {
    wire.emit_metrics(r.app, r.channel, start, r.tool_ctx.approval_wait());
    let _ = r.app.emit(r.channel, StreamEvent::Done { cut_off, tools });
    r.registry.finish_own(r.stream_id, r.cancel);
}

#[cfg(test)]
mod tests {
    use super::paused_at;

    #[test]
    fn a_reply_pauses_only_when_it_used_up_the_rounds_with_tools_to_use() {
        // Answered in the last of ten rounds, with tools: it had to stop.
        assert!(paused_at(9, 10, true));
        // Answered earlier: finished.
        assert!(!paused_at(3, 10, true));
        // No tools: the rounds don't matter.
        assert!(!paused_at(9, 10, false));
        // A one-round limit never offers tools, so it never pauses.
        assert!(!paused_at(0, 1, true));
    }
}
