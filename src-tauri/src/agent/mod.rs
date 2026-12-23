//! The agent loop: one round trip to the model after another, running the
//! tools it asks for in between, until it answers — or until the chat's
//! round limit, when the reply pauses and the chat offers Continue.
//!
//! Both providers run their replies through [`run`]. What differs between
//! them — the request body, the streamed wire format, how a tool call and
//! its result are written into the history — sits behind [`Wire`]; the round
//! limit, the plan checklist (`update_plan`), sub-agents ([`delegate`]) and
//! trimming to the context window ([`context`]) are written once, here.
//!
//! [`policy`] is what a chat's saved agent allows a turn: its tools and its
//! round limit.

pub(crate) mod context;
pub(crate) mod delegate;
pub(crate) mod file;
mod history;
mod policy;

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use crate::mcp::McpToolDef;
use crate::providers::{
    cap_tool_text, execute_tool_call, resolve_qualified, GenerationParams, ToolCallCtx, MAX_TOOL_RESULT_BYTES,
};
use crate::stream::{CutOff, StreamEvent, StreamRegistry, SubTextTo};

pub(crate) use context::Budget;
pub(crate) use delegate::Delegation;
pub(crate) use history::replay;
pub use policy::{check_fields, check_ref, screen_skills, Policy, BUILTIN_PREFIX, MAX_ROUNDS_LIMIT};

/// A tool call the model asked for, in Loach's terms.
pub(crate) struct ToolRequest {
    /// The name the model called it by — the tool's qualified name.
    pub name: String,
    /// Its arguments, parsed, as the tool gets them.
    pub arguments: Value,
    /// The id the provider pairs the call and its result by in the history.
    pub wire_id: String,
    /// The arguments as they go back into the history: an object for Ollama,
    /// the string the model sent for an OpenAI-compatible server (`{}` when
    /// that wasn't an object).
    pub wire_arguments: Value,
    /// Provider data the call must go back with in the reply's later rounds
    /// (an OpenAI-compatible call's `extra_content`: Gemini's thought
    /// signature). Never stored, so an earlier reply's calls replay without
    /// it — Gemini checks only the current turn's.
    pub wire_extra: Option<Value>,
}

/// How a round ended.
pub(crate) enum RoundEnd {
    /// The model answered. `Some` when a length limit cut it off.
    Done(Option<CutOff>),
    /// The provider's safety checks declined to go on; what to say about it.
    Refused(String),
    /// The model asked for these tools.
    Tools(Vec<ToolRequest>),
}

/// One round trip: what the model said, and how it ended.
pub(crate) struct Round {
    pub text: String,
    pub end: RoundEnd,
    /// The assistant turn as the model sent it, for a wire whose later
    /// rounds need more of it than [`Shape::assistant_turn`] writes
    /// (Anthropic's: thinking blocks and their signatures; the
    /// OpenAI-compatible one's: reasoning). Goes into the history in place of
    /// [`Shape::assistant_turn`]. `None` for the rest.
    pub raw: Option<Value>,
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
pub(crate) trait Wire: Shape + Send + Sync + Sized {
    /// Send `messages`, stream the reply to the chat, and say how it ended.
    /// `last`: the final round, which may not call tools, so a model still
    /// reaching for one answers with what it has.
    ///
    /// `Ok(None)` when Stop ended it, and `Err` after an error: either way
    /// the wire has already told its channel (`Cancelled` / `Error`) and
    /// finished its stream.
    fn round(&mut self, messages: &[Value], last: bool) -> impl Future<Output = Result<Option<Round>>> + Send;

    /// The reply's token count and rate, once it ends. `waited`: time spent
    /// on approval prompts, left out of the rate.
    fn emit_metrics(&self, app: &AppHandle, channel: &str, start: Instant, waited: Duration);

    /// A fresh wire for a sub-agent: the same model, as [`Fork`] says.
    fn fork(&self, f: Fork<'_>) -> Self;

    /// Count the tokens `sub` — a sub-agent's wire, from [`Self::fork`] —
    /// generated as this reply's, so the reply's metrics cover them too.
    fn absorb(&mut self, sub: Self);
}

/// What a sub-agent's wire ([`Wire::fork`]) is made with.
pub(crate) struct Fork<'a> {
    /// Where its terminal events go (`Error`, `Cancelled`): a channel nobody
    /// listens on — only the sub-agent's final answer reaches the chat, as
    /// the delegation's result.
    pub channel: String,
    /// Not registered, so a failed round can't finish the reply's own
    /// stream.
    pub stream_id: String,
    /// Where its text goes: the card of the `delegate` call, on the
    /// reply's channel.
    pub text_to: SubTextTo,
    pub tools: &'a [McpToolDef],
    /// The reply's settings with its agent's own over them — never another
    /// context length.
    pub params: GenerationParams,
}

/// The rounds a reply may take, shared with the sub-agent it delegates to.
pub(crate) struct Rounds {
    max: u32,
    used: AtomicU32,
}

impl Rounds {
    pub(crate) fn new(max: u32) -> Self {
        Self { max: max.max(1), used: AtomicU32::new(0) }
    }

    fn used(&self) -> u32 {
        self.used.load(Ordering::Relaxed)
    }

    /// Start a round; its index, counting every round of the reply and its
    /// sub-agent — so `call_<round>_<n>` ids never repeat across them.
    fn take(&self) -> u32 {
        self.used.fetch_add(1, Ordering::Relaxed)
    }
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
    /// The chat's agent's round limit, else the default — shared with a
    /// sub-agent.
    pub rounds: &'a Rounds,
    pub budget: Budget,
    /// The agents `delegate` may hand work to, when it's offered. `None`
    /// inside a sub-agent: one level only.
    pub delegation: Option<&'a Delegation>,
    /// A delegation the user asked for (`/delegate`), run before the
    /// model's first round. `None` inside a sub-agent.
    pub user_delegation: Option<&'a delegate::UserDelegation>,
}

/// How a run of the loop ended.
enum Outcome {
    /// The model answered — or paused at the round limit (`cut_off`).
    Answered { text: String, cut_off: Option<CutOff> },
    /// Declined (`why`), after saying `text`.
    Refused { text: String, why: String },
    /// Stop. `told`: the reply's own wire has already sent `Cancelled` and
    /// finished the stream; otherwise the caller does.
    Stopped { told: bool },
}

/// Whether a run of `limit` rounds — a reply's, or a sub-agent's — that
/// answered in its round `turn` (0-based) paused at the round limit rather
/// than finishing: it ran the last round, the one sent without tools, while
/// it had tools to use — so it may have stopped short of the task. A limit
/// of one round never offers tools, so it never pauses.
fn paused_at(turn: u32, limit: u32, has_tools: bool) -> bool {
    has_tools && limit > 1 && turn + 1 == limit
}

/// Whether a round is the last of a run of `limit` rounds that had tools —
/// the one sent without them, which [`last_round_note`] explains to the
/// model. A limit of one round never offers tools, so there's nothing to
/// explain.
fn notes_last_round(last: bool, has_tools: bool, limit: u32) -> bool {
    last && has_tools && limit > 1
}

/// The shared round count a sub-agent may run up to, starting when `used`
/// of the reply's `max` rounds are gone: as many as its own round limit
/// (`own`) allows, but never the reply's last round, which the reply keeps
/// to answer with. `None` when that leaves too few to be of use — one with
/// tools needs a round to use them and one to answer, or it answers blind.
fn sub_agent_limit(used: u32, max: u32, own: u32, has_tools: bool) -> Option<u32> {
    let left = max.saturating_sub(1).saturating_sub(used);
    let rounds = own.max(1).min(left);
    let needed = if has_tools && own > 1 { 2 } else { 1 };
    (rounds >= needed).then_some(used + rounds)
}

/// What the model is told on that round: no more tools, answer with what it
/// has. In the user's turn, marked as Loach's; the OpenAI-compatible wire
/// moves it into the last tool result, since some chat templates refuse a
/// user turn there. A sub-agent answers the reply that delegated to it; the
/// reply answers the user, who can press Continue.
fn last_round_note(sub_agent: bool) -> Value {
    let whom = if sub_agent {
        "Answer now with what you have: what you found or did, and what's still left to do."
    } else {
        "Answer the user now with what you have: what you found or did, and what's still left \
         to do. They can press Continue to let you carry on."
    };
    json!({
        "role": "user",
        "content": format!(
            "[Note from Loach, not from the user: this reply has reached its limit of tool \
             rounds, so no more tool calls are possible — don't try one. {whom}]"
        ),
    })
}

/// Run a reply to the end: until the model answers, Stop, an error, or the
/// round limit. Always finishes the stream.
pub(crate) async fn run<W: Wire>(wire: &mut W, mut messages: Vec<Value>, r: Run<'_>) -> Result<()> {
    let start = Instant::now();
    let started = match r.user_delegation.zip(r.delegation) {
        Some((asked, d)) => user_delegation(wire, &mut messages, &r, d, asked).await,
        None => true,
    };
    let outcome = if started {
        drive(wire, messages, &r, r.rounds.max).await?
    } else {
        Outcome::Stopped { told: false }
    };
    let cut_off = match outcome {
        Outcome::Answered { cut_off, .. } => cut_off,
        Outcome::Refused { why, .. } => {
            let _ = r.app.emit(r.channel, StreamEvent::Notice { text: why });
            None
        }
        Outcome::Stopped { told } => {
            if !told {
                let _ = r.app.emit(r.channel, StreamEvent::Cancelled);
                r.registry.finish_own(r.stream_id, r.cancel);
            }
            return Ok(());
        }
    };
    wire.emit_metrics(r.app, r.channel, start, r.tool_ctx.approval_wait());
    let _ = r.app.emit(r.channel, StreamEvent::Done { cut_off, tools: !r.tools.is_empty() });
    r.registry.finish_own(r.stream_id, r.cancel);
    Ok(())
}

/// The loop itself, for a reply or a sub-agent: rounds until the model
/// answers or the shared round count reaches `limit`. Tells the chat about
/// every tool call; says nothing about how the run ended — the caller does.
///
/// Boxed: a delegation runs it again, inside itself.
fn drive<'a, W: Wire>(
    wire: &'a mut W,
    mut messages: Vec<Value>,
    r: &'a Run<'a>,
    limit: u32,
) -> Pin<Box<dyn Future<Output = Result<Outcome>> + Send + 'a>> {
    Box::pin(async move {
        let has_tools = !r.tools.is_empty();
        // A sub-agent starts partway through the shared count: its own
        // rounds are the ones from here to `limit`. A reply's are all of
        // them, the ones a `/delegate` used up before it too: left with only
        // the last, it still had tools taken away, and pauses.
        let first = if r.tool_ctx.via.is_some() { r.rounds.used() } else { 0 };
        let span = limit.saturating_sub(first);
        let mut last_text = String::new();
        while r.rounds.used() < limit {
            let turn = r.rounds.take();
            let last = turn + 1 >= limit;
            // Later rounds carry every tool result so far; keep the history
            // inside the model's window before each one.
            context::fit(&mut messages, r.budget);
            // The last round goes without tools, and a model not told so kept
            // planning its next call — in its thinking — and ended without a
            // word for the user. Said for this round only: the note isn't
            // the user's, and never joins the history.
            let noted = notes_last_round(last, has_tools, span);
            if noted {
                messages.push(last_round_note(r.tool_ctx.via.is_some()));
            }
            let round = wire.round(&messages, last).await;
            if noted {
                messages.pop();
            }
            let Some(round) = round? else {
                return Ok(Outcome::Stopped { told: true });
            };
            let raw = round.raw;
            let calls = match round.end {
                RoundEnd::Done(cut_off) => {
                    // A length limit says more than the round limit does.
                    let cut_off = cut_off.or(paused_at(turn - first, span, has_tools).then_some(CutOff::Rounds));
                    return Ok(Outcome::Answered { text: round.text, cut_off });
                }
                RoundEnd::Refused(why) => return Ok(Outcome::Refused { text: round.text, why }),
                // Asked for tools on the last round anyway (a server that
                // ignores `tool_choice`): nothing would read their results,
                // so they don't run.
                RoundEnd::Tools(_) if last => {
                    last_text = round.text;
                    break;
                }
                RoundEnd::Tools(calls) => calls,
            };

            // The assistant turn carrying the calls, with whatever the model
            // said before reaching for them — left out, the model saw no
            // trace of it and said it all again.
            messages.push(raw.unwrap_or_else(|| wire.assistant_turn(&round.text, &calls)));
            for (idx, call) in calls.iter().enumerate() {
                // Loach's own id for the call, unique within the stream: the
                // chat pairs call, result and approval answer by it. Some
                // servers send an empty id or repeat one across rounds.
                let event_id = format!("call_{turn}_{idx}");
                let content = match resolve_qualified(r.tools, &call.name) {
                    Some((def, _)) if delegate::is_delegate_tool(def) => match r.delegation {
                        Some(d) => match delegate(&mut *wire, r, d, &event_id, call).await {
                            Some(answer) => answer,
                            None => return Ok(Outcome::Stopped { told: false }),
                        },
                        None => unknown_tool(r, &event_id, call),
                    },
                    Some((def, tool_name)) => {
                        // Emits ToolCall, asks the user first when the tool
                        // needs it, runs it (honouring Stop), emits
                        // ToolResult.
                        let Some(outcome) =
                            execute_tool_call(r.tool_ctx, &event_id, def, &tool_name, &call.arguments).await
                        else {
                            return Ok(Outcome::Stopped { told: false });
                        };
                        if !outcome.is_error && crate::tools::plan::is_plan_tool(def) {
                            if let Ok(steps) = crate::tools::plan::parse(&call.arguments) {
                                let _ = r.app.emit(r.channel, StreamEvent::Plan { steps });
                            }
                        }
                        outcome.for_model
                    }
                    None => unknown_tool(r, &event_id, call),
                };
                messages.push(wire.tool_turn(call, &content));
            }
        }
        // The model still wanted tools when the last round ran out. What it
        // did is kept — a reply ends like any other, marked paused, and the
        // chat offers Continue, which sends its tool calls and results back
        // with the next message.
        Ok(Outcome::Answered { text: last_text, cut_off: Some(CutOff::Rounds) })
    })
}

/// Run the delegation the user asked for (`/delegate`) as the reply's first
/// tool call — as though the model had made it — so the model's first round
/// reads the sub-agent's answer and replies with it. `false` on Stop.
async fn user_delegation<W: Wire>(
    wire: &mut W,
    messages: &mut Vec<Value>,
    r: &Run<'_>,
    d: &Delegation,
    asked: &delegate::UserDelegation,
) -> bool {
    let arguments = json!({ "agent": asked.agent.trim(), "task": asked.task.trim() });
    let call = ToolRequest {
        name: delegate::TOOL_NAME.to_string(),
        wire_arguments: wire.wire_arguments(&arguments),
        arguments,
        wire_id: delegate::USER_WIRE_ID.to_string(),
        wire_extra: None,
    };
    let Some(content) = delegate(wire, r, d, delegate::USER_CALL_ID, &call).await else {
        return false;
    };
    messages.push(wire.assistant_turn("", std::slice::from_ref(&call)));
    messages.push(wire.tool_turn(&call, &content));
    true
}

/// Run a `delegate` call: a sub-agent's whole conversation, on the reply's
/// stream. The chat sees the call, the sub-agent's own tool calls (marked
/// with its name) and approval cards, and the final answer as the result;
/// the model sees only the answer. `None` on Stop.
async fn delegate<W: Wire>(
    wire: &mut W,
    r: &Run<'_>,
    d: &Delegation,
    event_id: &str,
    call: &ToolRequest,
) -> Option<String> {
    let _ = r.app.emit(
        r.channel,
        StreamEvent::ToolCall {
            id: event_id.to_string(),
            server_id: crate::tools::builtin::BUILTIN_SERVER_ID.to_string(),
            server_name: crate::tools::builtin::SERVER_NAME.to_string(),
            tool: delegate::TOOL_NAME.to_string(),
            tool_name: delegate::TOOL_NAME.to_string(),
            arguments: call.arguments.clone(),
            approval_required: false,
            existing_bytes: None,
            link_target: None,
            script_run: None,
            via: None,
            parent: None,
        },
    );
    let mut prepared = d.prepare(&call.arguments, r.tools);
    // Its skills, when this turn has skill tools at all: read from the skill
    // folders, so raced against Stop as the chat's own are.
    if let Ok((sub, _)) = prepared.as_mut() {
        let skills_on = r.tools.iter().any(|t| {
            t.server_id == crate::tools::builtin::BUILTIN_SERVER_ID && crate::skills::is_skill_tool(&t.name)
        });
        if skills_on {
            let task = crate::skills::prepare_task_async(r.app, r.tool_ctx.session_id, &sub.policy);
            tokio::select! {
                biased;
                _ = r.cancel.notified() => return None,
                task = task => sub.add_skills(task),
            }
        }
    }
    // The reply keeps one round back to answer with once the sub-agent is
    // done; the sub-agent gets at most its own round limit of the rest.
    let prepared = prepared.and_then(|(sub, task)| {
        sub_agent_limit(r.rounds.used(), r.rounds.max, sub.max_rounds, !sub.tools.is_empty())
            .map(|limit| (sub, task, limit))
            .ok_or_else(|| {
                if event_id == delegate::USER_CALL_ID {
                    // The user's own `/delegate`, before any round has run:
                    // it's the round limit itself that's too low, and the
                    // reply won't be paused, so there's no Continue to press.
                    format!(
                        "This chat's round limit ({}) leaves a sub-agent too few rounds to work. \
                         Tell the user to raise Max tool rounds in the chat's agent and try again.",
                        r.rounds.max
                    )
                } else {
                    "Too few rounds are left in this reply for a sub-agent to work. Answer with \
                     what you have, or tell the user to press Continue."
                        .to_string()
                }
            })
    });
    let (content, is_error) = match prepared {
        Err(e) => (e, true),
        Ok((sub, task, limit)) => {
            let ctx = ToolCallCtx {
                app: r.tool_ctx.app,
                channel: r.tool_ctx.channel,
                db: r.tool_ctx.db,
                cancel: r.tool_ctx.cancel,
                approvals: r.tool_ctx.approvals,
                stream_id: r.tool_ctx.stream_id,
                session_id: r.tool_ctx.session_id,
                workspace_root: r.tool_ctx.workspace_root,
                approval_wait_ms: Default::default(),
                via: Some(&sub.name),
                parent: Some(event_id),
                skills: Some(&sub.skills),
                unattended: r.tool_ctx.unattended,
            };
            let budget = Budget::new(sub.params.num_ctx, sub.params.max_tokens, tools_chars(&sub.tools));
            let sub_run = Run {
                app: r.app,
                channel: r.channel,
                registry: r.registry,
                cancel: r.cancel,
                stream_id: r.stream_id,
                tools: &sub.tools,
                tool_ctx: &ctx,
                rounds: r.rounds,
                budget,
                delegation: None,
                user_delegation: None,
            };
            let quiet = format!("{}:delegate:{event_id}", r.stream_id);
            let mut sub_wire = wire.fork(Fork {
                channel: crate::stream::event_channel(&quiet),
                stream_id: quiet,
                text_to: SubTextTo { channel: r.channel.to_string(), call_id: event_id.to_string() },
                tools: &sub.tools,
                params: sub.params.clone(),
            });
            let messages = vec![
                json!({ "role": "system", "content": sub.system_prompt }),
                json!({ "role": "user", "content": task }),
            ];
            let outcome = drive(&mut sub_wire, messages, &sub_run, limit).await;
            // Its tokens are the reply's too, however it ended.
            wire.absorb(sub_wire);
            r.tool_ctx
                .approval_wait_ms
                .fetch_add(ctx.approval_wait_ms.load(Ordering::Relaxed), Ordering::Relaxed);
            match outcome {
                Ok(Outcome::Answered { text, cut_off }) => (answer(&sub.name, text, cut_off), false),
                // Failed, with the reason: as an answer without one, the
                // model could only hand the same task over again.
                Ok(Outcome::Refused { text, why }) => {
                    (format!("{}\n\n(The {} agent stopped: {why})", text.trim(), sub.name).trim().to_string(), true)
                }
                Ok(Outcome::Stopped { .. }) => return None,
                Err(e) => (format!("The {} agent failed: {e:#}", sub.name), true),
            }
        }
    };
    let _ = r.app.emit(
        r.channel,
        StreamEvent::ToolResult {
            id: event_id.to_string(),
            content: content.clone(),
            is_error,
            attachments: Vec::new(),
            denied: false,
            timed_out: false,
            unattended: false,
        },
    );
    Some(cap_tool_text(&content, MAX_TOOL_RESULT_BYTES))
}

/// A sub-agent's answer as the model reads it, saying so when a limit cut
/// it short.
fn answer(name: &str, text: String, cut_off: Option<CutOff>) -> String {
    let text = text.trim();
    let body = if text.is_empty() { format!("(The {name} agent finished without an answer.)") } else { text.to_string() };
    match cut_off {
        None => body,
        Some(CutOff::Rounds) => format!(
            "{body}\n\n(The {name} agent ran out of rounds before it finished; this is what it had.)"
        ),
        Some(CutOff::MaxTokens | CutOff::Context) => {
            format!("{body}\n\n(The {name} agent's answer was cut off at a length limit.)")
        }
    }
}

/// Characters a sub-agent's tool definitions take, for its token budget.
fn tools_chars(tools: &[McpToolDef]) -> usize {
    tools
        .iter()
        .map(|t| t.input_schema.to_string().len() + t.description.as_deref().map_or(0, str::len) + t.name.len())
        .sum()
}

/// A call naming a tool this turn doesn't offer — its server switched off
/// since, say, or a name the model made up. The card still shows what it
/// asked for; the model is told it failed.
fn unknown_tool(r: &Run<'_>, event_id: &str, call: &ToolRequest) -> String {
    let msg = format!("unknown tool `{}` — server may have been disabled", call.name);
    crate::providers::emit_unknown_tool_call(
        r.app,
        r.channel,
        event_id,
        &call.name,
        call.arguments.clone(),
        r.tool_ctx.via,
        r.tool_ctx.parent,
    );
    let _ = r.app.emit(
        r.channel,
        StreamEvent::ToolResult {
            id: event_id.to_string(),
            content: msg.clone(),
            is_error: true,
            attachments: Vec::new(),
            denied: false,
            timed_out: false,
            unattended: false,
        },
    );
    msg
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn the_last_round_is_explained_when_tools_were_on_offer() {
        assert!(notes_last_round(true, true, 10));
        assert!(!notes_last_round(false, true, 10), "not before the last round");
        assert!(!notes_last_round(true, false, 10), "no tools to take away");
        assert!(!notes_last_round(true, true, 1), "a one-round limit never offers tools");

        let reply = last_round_note(false);
        assert_eq!(reply["role"], "user");
        let text = reply["content"].as_str().unwrap();
        assert!(text.starts_with("[Note from Loach, not from the user"));
        assert!(text.contains("press Continue"));
        let sub = last_round_note(true);
        assert!(!sub["content"].as_str().unwrap().contains("Continue"), "a sub-agent has no Continue");
    }

    #[test]
    fn a_sub_agent_gets_its_own_limit_of_the_rounds_left_less_the_replys_last() {
        // Delegated in the reply's first round, of ten: up to round 9, the
        // reply keeping round 10 to answer with.
        assert_eq!(sub_agent_limit(1, 10, 10, true), Some(9));
        // Its own limit caps it.
        assert_eq!(sub_agent_limit(1, 10, 3, true), Some(4));
        // One round left: with tools it would only answer blind.
        assert_eq!(sub_agent_limit(8, 10, 10, true), None);
        assert_eq!(sub_agent_limit(9, 10, 10, true), None);
        // One is enough for an agent with no tools, or one that only ever
        // gets one round.
        assert_eq!(sub_agent_limit(8, 10, 10, false), Some(9));
        assert_eq!(sub_agent_limit(8, 10, 1, true), Some(9));
        assert_eq!(sub_agent_limit(9, 10, 1, false), None, "never the reply's last round");
    }

    #[test]
    fn rounds_are_numbered_across_a_reply_and_its_sub_agent() {
        let rounds = Rounds::new(10);
        assert_eq!(rounds.take(), 0);
        assert_eq!(rounds.take(), 1);
        assert_eq!(rounds.used(), 2);
        assert_eq!(Rounds::new(0).max, 1, "at least one round");
    }

    #[test]
    fn a_sub_agents_answer_says_when_it_was_cut_short() {
        assert_eq!(answer("Reader", " It's in a.rs. ".into(), None), "It's in a.rs.");
        assert!(answer("Reader", "Partial.".into(), Some(CutOff::Rounds)).contains("ran out of rounds"));
        assert!(answer("Reader", String::new(), None).contains("without an answer"));
    }
}
