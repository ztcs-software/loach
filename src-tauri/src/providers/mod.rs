pub mod anthropic;
pub mod builtin;
pub mod ollama;
pub mod openai;
pub mod registry;

use std::time::Duration;

use futures_util::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::select;
use tokio::sync::Notify;

use crate::db::Database;
use crate::mcp::McpToolDef;
use crate::stream::{ApprovalDecision, ApprovalRegistry, StreamEvent};

/// Map a model-supplied qualified tool name (`slug__tool`) back to its
/// definition and the bare name the server expects.
///
/// Pure lookup with no transport flavour, so both providers share it rather
/// than keeping byte-identical copies that could drift apart.
pub(crate) fn resolve_qualified<'a>(
    tools: &'a [McpToolDef],
    qualified: &str,
) -> Option<(&'a McpToolDef, String)> {
    let def = tools.iter().find(|t| t.qualified_name == qualified)?;
    Some((def, def.name.clone()))
}

/// Tool rounds one reply may take when the chat's agent doesn't set its own
/// (`ChatRequest::max_tool_rounds`). The first round is the user's prompt →
/// model reply; each later one is a "model called tools → we executed →
/// model continues" round trip. 10 is enough for any plausible chain
/// (browse-then-summarise, multi-step repo investigation) and short enough
/// that a confused model can't loop forever calling the same tool.
pub const DEFAULT_TOOL_ROUNDS: u32 = 10;

fn default_tool_rounds() -> u32 {
    DEFAULT_TOOL_ROUNDS
}

/// Per-tool-result ceiling fed back into the next chat turn. MCP responses
/// can legitimately be tens of kilobytes (a `list_issues` page, a file
/// read, …) but the client-side cap on the raw HTTP body is 4 MiB. Push
/// a 4 MiB blob into `messages` and the next round-trip blows the model's
/// context window — across 10 turns the conversation could carry 40 MiB
/// of in-flight strings before anyone sees the bill. Truncate per call,
/// tell the model it was truncated so it can decide whether to ask for
/// a different slice. The UI still receives the full text.
pub(crate) const MAX_TOOL_RESULT_BYTES: usize = 32 * 1024;

/// How long a per-call approval prompt stays open before it counts as a
/// refusal. The stream is parked between provider turns while it waits, so
/// nothing upstream times out — this only stops a walked-away-from prompt
/// from pinning the chat (and the queue behind it) forever.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// What the model is told when the user refuses a call. Phrased as an
/// instruction so it doesn't immediately retry the same tool.
const DENIED_NOTE: &str =
    "The user declined to run this tool. Do not call it again; continue without \
     its result, or ask the user how they would like to proceed.";

/// What the model is told when nobody answered the prompt in time. Not a
/// refusal — the user may just have been away — so it isn't told to give
/// the tool up for good, only not to retry it unasked.
const UNANSWERED_NOTE: &str =
    "The user didn't answer the approval prompt in time, so this tool was not run. \
     Don't retry it on your own; continue without its result, or ask the user \
     whether to try again.";

/// What the model is told when an unattended routine run refuses a call that
/// needs approval: nobody could be asked. It's to carry on, and say what it
/// would have done, so the user sees it when they read the run.
pub(crate) const UNATTENDED_NOTE: &str =
    "This is an unattended routine run, so nobody could approve this action and it was not run. \
     Don't try it again; carry on without it, and say in your answer what you would have done.";

/// Everything the per-call helper needs from the provider loop, bundled so
/// both providers pass one struct instead of six references.
pub(crate) struct ToolCallCtx<'a> {
    pub app: &'a AppHandle,
    pub channel: &'a str,
    pub db: &'a Database,
    pub cancel: &'a Notify,
    pub approvals: &'a ApprovalRegistry,
    pub stream_id: &'a str,
    /// The chat this stream belongs to, when there is one. Private Chat,
    /// compaction and memory extraction run without one — none of them is
    /// offered workspace tools — so `None` simply means "no standing grants
    /// and no workspace" rather than a missing case.
    pub session_id: Option<&'a str>,
    /// Directory the workspace filesystem tools are scoped to. Resolved in
    /// `commands::chat_stream` from the session row — never from anything
    /// the renderer or the model sent — so neither can point the tools at
    /// a tree the user didn't pick.
    pub workspace_root: Option<&'a std::path::Path>,
    /// Milliseconds this stream has spent parked on approval prompts. The
    /// tokens-per-second figure leaves them out: minutes of the user reading
    /// a card aren't generation time.
    pub approval_wait_ms: std::sync::atomic::AtomicU64,
    /// The sub-agent making these calls (`agent::delegate`), by name, for
    /// their cards. `None` for the reply's own.
    pub via: Option<&'a str>,
    /// The `delegate` call that sub-agent works under, whose card holds
    /// theirs. `None` for the reply's own.
    pub parent: Option<&'a str>,
    /// The skills that sub-agent may use (`skills::Task::scope`): its skill
    /// tool calls reach only these, and record nothing in the chat. `None`
    /// for the reply's own, which reach the chat's.
    pub skills: Option<&'a [String]>,
    /// An unattended routine run, and how a call that needs approval is
    /// treated in it: refused at once rather than shown as a card nobody
    /// will answer, or left waiting on the card with a system notification.
    /// A sub-agent's calls inherit it.
    pub unattended: Option<crate::routines::Unattended>,
}

impl ToolCallCtx<'_> {
    /// Total time spent waiting for approval answers so far.
    pub fn approval_wait(&self) -> Duration {
        Duration::from_millis(self.approval_wait_ms.load(std::sync::atomic::Ordering::Relaxed))
    }
}

/// Result of one tool call, ready to append as the `tool` turn.
pub(crate) struct ToolOutcome {
    /// The (possibly capped) text the model gets back.
    pub for_model: String,
    /// The call failed, or was refused: `update_plan` only shows a plan it
    /// accepted.
    pub is_error: bool,
}

/// Run one model-requested tool call end to end: emit `ToolCall`, ask the
/// user first when the server requires it, dispatch, emit `ToolResult`.
/// Shared by both providers so the consent gate, the Stop handling and
/// the result capping can't drift apart between them.
///
/// Returns `None` when the stream was cancelled while waiting — on the
/// disk reads for its card, for an answer or for the tool — in which case
/// nothing has been emitted for this call beyond `ToolCall` (if even that),
/// and the caller emits `Cancelled` and returns exactly as it did before.
/// The one exception is a workspace tool that changes files: once
/// dispatched it runs to the end whatever Stop does, so its `ToolResult`
/// goes out first and the change is on record.
pub(crate) async fn execute_tool_call(
    ctx: &ToolCallCtx<'_>,
    call_id: &str,
    tool_def: &McpToolDef,
    tool_name: &str,
    args: &Value,
) -> Option<ToolOutcome> {
    // What a workspace tool that changes files is about to touch, read off
    // the disk once: for a write, whether it replaces a file and how big
    // that is (so the card can't pass an overwrite off as a new file), and
    // for any of them whether it reaches into a `.git` directory or a file
    // read in as instructions (`touches_instructions`).
    //
    // Raced against Stop, like the call itself: on a network share these
    // reads can stall for as long as the share takes to fail.
    let builtin = tool_def.server_id == crate::tools::builtin::BUILTIN_SERVER_ID;
    // A question waits for an answer rather than a yes or no.
    if builtin && tool_name == crate::tools::ask_user::TOOL_NAME {
        return ask_user(ctx, call_id, tool_def, args).await;
    }
    let (existing_bytes, link_target, in_git_dir) = match ctx.workspace_root {
        Some(root) if builtin && crate::tools::fs::requires_approval(tool_name) => {
            let (root, args) = (root.to_path_buf(), args.clone());
            let is_write = tool_name == crate::tools::fs::WRITE_FILE;
            let is_edit = tool_name == crate::tools::fs::EDIT_FILE;
            let skill_dirs: Vec<std::path::PathBuf> = tauri::Manager::try_state::<crate::AppState>(ctx.app)
                .map(|s| s.skill_roots.dirs().map(|d| d.to_path_buf()).collect())
                .unwrap_or_default();
            let probe = tokio::task::spawn_blocking(move || {
                let size = is_write
                    .then(|| crate::tools::fs::write_target_size(&root, &args))
                    .flatten();
                let link_target = (is_write || is_edit)
                    .then(|| crate::tools::fs::link_target(&root, &args))
                    .flatten();
                let always_ask = crate::tools::fs::touches_git_dir(&root, &args)
                    || crate::tools::fs::touches_instructions(&root, &args, &skill_dirs);
                (size, link_target, always_ask)
            });
            select! {
                biased;
                _ = ctx.cancel.notified() => return None,
                r = probe => r.unwrap_or((None, None, false)),
            }
        }
        _ => (None, None, false),
    };
    // A script's card shows the command Loach will actually run, and where,
    // worked out by the same code that will run it.
    let is_script = builtin
        && matches!(tool_name, crate::skills::RUN_SKILL_SCRIPT | crate::tools::run_script::TOOL_NAME);
    // Asked about every time: a standing yes would cover any script with any
    // arguments, or any link a page got the model to make up.
    let every_time = is_script || (builtin && tool_name == crate::tools::web_search::FETCH_TOOL);
    // One that can't run at all has no card: it fails at once, with why.
    let script_run = if is_script {
        let (app, root, args) = (ctx.app.clone(), ctx.workspace_root.map(|p| p.to_path_buf()), args.clone());
        let (tool, sid) = (tool_name.to_string(), ctx.session_id.map(str::to_owned));
        let scope = ctx.skills.map(<[String]>::to_vec);
        let probe = tokio::task::spawn_blocking(move || {
            if tool == crate::skills::RUN_SKILL_SCRIPT {
                crate::skills::script_preview(&app, sid.as_deref(), root.as_deref(), scope.as_deref(), &args)
            } else {
                crate::tools::run_script::preview(root.as_deref(), &args)
            }
        });
        select! {
            biased;
            _ = ctx.cancel.notified() => return None,
            r = probe => Some(r.unwrap_or_else(|e| Err(format!("`{tool_name}` failed before it started: {e}")))),
        }
    } else {
        None
    };
    let (script_run, cant_run) = match script_run {
        Some(Ok(preview)) => (Some(preview), None),
        Some(Err(why)) => (None, Some(why)),
        None => (None, None),
    };
    // A standing "Always allow" from earlier in this chat satisfies the
    // gate without re-prompting. Only built-ins are ever recorded in the
    // registry — an MCP tool's equivalent answer is already folded into
    // `needs_approval` via the server's allow-list — and the lookup carries
    // the server id, so an MCP tool named like a built-in (`write_file`)
    // can't match a built-in's grant. It carries the folder too, so an
    // answer given to a turn still working in the chat's previous folder
    // can't cover the next one; and it never covers `.git` or the files read
    // in as instructions.
    let scope = ctx.workspace_root.map(|p| p.to_string_lossy()).unwrap_or_default();
    let already_granted = !in_git_dir
        && ctx.session_id.is_some_and(|sid| {
            ctx.approvals
                .granted(sid, &scope, &tool_def.server_id, tool_name)
        });
    // `fetch_page` asks only about a link that hasn't appeared in the chat.
    let chat = ctx.session_id.unwrap_or(ctx.stream_id);
    let approval_required = cant_run.is_none()
        && !already_granted
        && (crate::mcp::needs_approval(ctx.db, &tool_def.server_id, tool_name)
            || (builtin
                && tool_name == crate::tools::web_search::FETCH_TOOL
                && crate::tools::web_search::fetch_needs_approval(chat, args)));
    // An unattended routine run that skips approvals refuses the call at
    // once: a card would wait on nobody.
    let skipped = approval_required && ctx.unattended == Some(crate::routines::Unattended::Skip);
    let approval_required = approval_required && !skipped;
    // Parked before the card is announced, so an answer can never arrive
    // ahead of the entry it resolves.
    let rx = approval_required.then(|| ctx.approvals.register(ctx.stream_id, call_id));
    let _ = ctx.app.emit(
        ctx.channel,
        StreamEvent::ToolCall {
            id: call_id.to_string(),
            server_id: tool_def.server_id.clone(),
            server_name: tool_def.server_name.clone(),
            tool: tool_def.qualified_name.clone(),
            tool_name: tool_def.name.clone(),
            arguments: args.clone(),
            approval_required,
            existing_bytes,
            link_target: link_target.map(|p| Box::new(p.into())),
            script_run: script_run.clone().map(Box::new),
            via: ctx.via.map(str::to_owned),
            parent: ctx.parent.map(str::to_owned),
        },
    );
    if let Some(why) = cant_run {
        let _ = ctx.app.emit(
            ctx.channel,
            StreamEvent::ToolResult {
                id: call_id.to_string(),
                content: why.clone(),
                is_error: true,
                attachments: Vec::new(),
                denied: false,
                timed_out: false,
                unattended: false,
            },
        );
        return Some(ToolOutcome { for_model: why, is_error: true });
    }
    if skipped {
        let _ = ctx.app.emit(
            ctx.channel,
            StreamEvent::ToolResult {
                id: call_id.to_string(),
                content: UNATTENDED_NOTE.to_string(),
                is_error: true,
                attachments: Vec::new(),
                denied: true,
                timed_out: false,
                unattended: true,
            },
        );
        return Some(ToolOutcome {
            for_model: UNATTENDED_NOTE.to_string(),
            is_error: true,
        });
    }

    if let Some(rx) = rx {
        // Nobody is looking at a routine's run: tell them it waits.
        if ctx.unattended.is_some() {
            let routine = ctx.session_id.and_then(|sid| ctx.db.get_session(sid).ok().flatten()).and_then(|s| s.routine_id);
            if let Some(routine) = routine {
                crate::routines::notify::announce(
                    ctx.app,
                    routine,
                    ctx.session_id.map(str::to_owned),
                    crate::routines::notify::News::Waiting,
                );
            }
        }
        let waiting_since = std::time::Instant::now();
        let (decision, timed_out) = select! {
            biased;
            _ = ctx.cancel.notified() => {
                ctx.approvals.forget(ctx.stream_id, call_id);
                return None;
            }
            // A dropped sender can only mean the registry was cleared out
            // from under us — treat it as a refusal.
            d = rx => (d.unwrap_or(ApprovalDecision::Deny), false),
            _ = tokio::time::sleep(APPROVAL_TIMEOUT) => {
                ctx.approvals.forget(ctx.stream_id, call_id);
                (ApprovalDecision::Deny, true)
            }
        };
        ctx.approval_wait_ms.fetch_add(
            waiting_since.elapsed().as_millis() as u64,
            std::sync::atomic::Ordering::Relaxed,
        );
        match decision {
            ApprovalDecision::Deny => {
                let note = if timed_out { UNANSWERED_NOTE } else { DENIED_NOTE };
                let _ = ctx.app.emit(
                    ctx.channel,
                    StreamEvent::ToolResult {
                        id: call_id.to_string(),
                        content: note.to_string(),
                        is_error: true,
                        attachments: Vec::new(),
                        denied: true,
                        timed_out,
                        unattended: false,
                    },
                );
                return Some(ToolOutcome {
                    for_model: note.to_string(),
                    is_error: true,
                });
            }
            ApprovalDecision::AllowAlways if builtin => {
                // Built-ins have no server row to hang an allow-list on, so
                // the grant is remembered in memory against this chat and
                // folder. It covers the rest of the conversation and dies
                // with the app. Never for a script or a link (`every_time`):
                // the card offers no such answer.
                if let Some(sid) = ctx.session_id.filter(|_| !every_time) {
                    ctx.approvals.grant(sid, &scope, &tool_def.server_id, tool_name);
                }
            }
            ApprovalDecision::AllowAlways => {
                // Best effort: a failed write just means the prompt comes
                // back next time, which is the safe direction.
                match ctx.db.add_mcp_allowed_tool(&tool_def.server_id, tool_name) {
                    Ok(true) => {}
                    Ok(false) => tracing::debug!(
                        "MCP: `{}` vanished before its allow-list could record `{tool_name}`",
                        tool_def.server_name
                    ),
                    Err(e) => tracing::warn!(
                        "MCP: couldn't remember allow-always for `{tool_name}` on `{}`: {e:#}",
                        tool_def.server_name
                    ),
                }
            }
            ApprovalDecision::AllowOnce => {}
        }
    }

    // Honour cancellation while the tool runs — a slow MCP server (GitHub
    // at peak hours, a tool that does its own long fetch) shouldn't lock
    // the user into waiting once they hit Stop.
    // The skill tools need the chat and Loach's skill folders, and
    // `run_script` an async run, neither of which the MCP dispatcher
    // carries. A script is raced against Stop like any other call: dropping
    // it kills the process.
    let dispatch = async {
        if builtin && crate::skills::is_skill_tool(tool_name) {
            Ok(crate::skills::dispatch(ctx.app, ctx.session_id, ctx.workspace_root, ctx.skills, tool_name, args, script_run.as_ref()).await)
        } else if builtin && tool_name == crate::tools::run_script::TOOL_NAME {
            Ok(crate::tools::run_script::dispatch(ctx.db, ctx.workspace_root, args, script_run.as_ref()).await)
        } else if builtin && tool_name == crate::tools::plan::TOOL_NAME {
            Ok(crate::tools::plan::dispatch(args))
        } else if builtin && tool_name == crate::tools::search_sources::TOOL_NAME {
            Ok(crate::tools::search_sources::dispatch(ctx.app, ctx.session_id, args).await)
        } else if builtin && tool_name == crate::tools::search_chats::TOOL_NAME {
            Ok(crate::tools::search_chats::dispatch(ctx.app, ctx.session_id, args).await)
        } else if builtin && tool_name == crate::tools::web_search::SEARCH_TOOL {
            Ok(crate::tools::web_search::search(ctx.app, ctx.db, chat, args).await)
        } else if builtin && tool_name == crate::tools::web_search::FETCH_TOOL {
            Ok(crate::tools::web_search::fetch(ctx.db, chat, args).await)
        } else {
            crate::mcp::dispatch_tool_call(
                ctx.db,
                &tool_def.server_id,
                tool_name,
                args,
                ctx.workspace_root.filter(|_| !crate::tools::table::kept_from_files(ctx.db, tool_def)),
            )
            .await
        }
    };
    // A write, edit, move or delete isn't raced against Stop: its blocking
    // task can't be stopped once started (see `dispatch_builtin_guarded`),
    // so dropping it here only lost the record of a change that still
    // landed on disk. It finishes, its result goes out like any other, and
    // a Stop pressed meanwhile — a stored permit — is honoured right after.
    let mutates = builtin && crate::tools::fs::requires_approval(tool_name);
    let outcome = if mutates {
        // But a Stop pressed before it starts still counts — while the
        // model's turn was ending, or with no card to wait on (a standing
        // grant): nothing has touched the disk yet.
        if ctx.cancel.notified().now_or_never().is_some() {
            return None;
        }
        // Its card said "New file".
        let appeared = match (existing_bytes, ctx.workspace_root) {
            (Some(None), Some(root)) => {
                let (root, args) = (root.to_path_buf(), args.clone());
                tokio::task::spawn_blocking(move || crate::tools::fs::created_meanwhile(&root, &args))
                    .await
                    .ok()
                    .flatten()
            }
            _ => None,
        };
        match appeared {
            Some(refused) => Ok(refused),
            None => dispatch.await,
        }
    } else {
        select! {
            biased;
            _ = ctx.cancel.notified() => return None,
            r = dispatch => r,
        }
    };
    let (content, is_error, attachments) = match outcome {
        Ok(r) => (r.content_text, r.is_error, r.attachments),
        Err(e) => {
            // The whole error, a stdio server's stderr tail included,
            // goes to the log. The model — and the transcript, and so
            // exports — get it cut before the stderr, which can quote
            // anything the server printed, a key in a URL included.
            // Settings → MCP → Test connection shows it in full.
            let full = format!("{e:#}");
            tracing::warn!("tool `{}` failed: {full}", tool_def.qualified_name);
            (
                format!("tool call failed: {}", crate::mcp::stdio::without_stderr(&full)),
                true,
                Vec::new(),
            )
        }
    };

    // Cap what we feed back to the model. The UI gets the original
    // (cap-free) string so users can still inspect the full result; only
    // the message turn that re-enters the model is truncated.
    let for_model = cap_tool_text(&content, MAX_TOOL_RESULT_BYTES);
    let _ = ctx.app.emit(
        ctx.channel,
        StreamEvent::ToolResult {
            id: call_id.to_string(),
            content,
            is_error,
            attachments,
            denied: false,
            timed_out: false,
            unattended: false,
        },
    );
    if mutates && ctx.cancel.notified().now_or_never().is_some() {
        return None;
    }
    Some(ToolOutcome { for_model, is_error })
}

/// Run an `ask_user` call: show the question — a `ToolCall` with
/// `approval_required`, which the frontend reads as "waiting for you" and
/// draws as a question card for this tool — and park until the answer comes
/// back through `tool_question_respond`, Stop, or the approval timeout.
/// Returns `None` on Stop, as [`execute_tool_call`] does.
async fn ask_user(
    ctx: &ToolCallCtx<'_>,
    call_id: &str,
    tool_def: &McpToolDef,
    args: &Value,
) -> Option<ToolOutcome> {
    // Parked before the card is announced, so an answer can never arrive
    // ahead of the entry it resolves.
    let parked = crate::tools::ask_user::parse(args)
        .map(|q| (q.to_value(), ctx.approvals.ask(ctx.stream_id, call_id)));
    let _ = ctx.app.emit(
        ctx.channel,
        StreamEvent::ToolCall {
            id: call_id.to_string(),
            server_id: tool_def.server_id.clone(),
            server_name: tool_def.server_name.clone(),
            tool: tool_def.qualified_name.clone(),
            tool_name: tool_def.name.clone(),
            arguments: parked.as_ref().map_or_else(|_| args.clone(), |(shown, _)| shown.clone()),
            approval_required: parked.is_ok(),
            existing_bytes: None,
            link_target: None,
            script_run: None,
            via: ctx.via.map(str::to_owned),
            parent: ctx.parent.map(str::to_owned),
        },
    );
    let (content, is_error, timed_out) = match parked {
        Err(e) => (e, true, false),
        Ok((_, rx)) => {
            let waiting_since = std::time::Instant::now();
            let answer = select! {
                biased;
                _ = ctx.cancel.notified() => {
                    ctx.approvals.forget_question(ctx.stream_id, call_id);
                    return None;
                }
                // A dropped sender can only mean the entry was cleared out
                // from under us: as good as skipped.
                a = rx => Some(a.unwrap_or_default()),
                _ = tokio::time::sleep(APPROVAL_TIMEOUT) => {
                    ctx.approvals.forget_question(ctx.stream_id, call_id);
                    None
                }
            };
            ctx.approval_wait_ms.fetch_add(
                waiting_since.elapsed().as_millis() as u64,
                std::sync::atomic::Ordering::Relaxed,
            );
            match answer {
                Some(answer) => (
                    crate::tools::ask_user::answered(&answer)
                        .unwrap_or_else(|| crate::tools::ask_user::SKIPPED.to_string()),
                    false,
                    false,
                ),
                None => (crate::tools::ask_user::UNANSWERED.to_string(), true, true),
            }
        }
    };
    let _ = ctx.app.emit(
        ctx.channel,
        StreamEvent::ToolResult {
            id: call_id.to_string(),
            content: content.clone(),
            is_error,
            attachments: Vec::new(),
            // Unanswered, it reads as an approval nobody answered.
            denied: timed_out,
            timed_out,
            unattended: false,
        },
    );
    Some(ToolOutcome { for_model: content, is_error })
}

/// Truncate a tool result to `max_bytes` on a UTF-8 boundary and append a
/// trailing note so the model knows it was clipped. Naive byte-index
/// truncation would panic on multi-byte sequences (a single emoji at the
/// boundary trips it). We walk char_indices to land on a valid edge.
///
/// Shared between providers so a tweak to truncation phrasing (or the
/// "Ask the tool again with narrower arguments" hint, which the model
/// reads as guidance) lands in both transports at once.
pub(crate) fn cap_tool_text(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let cut = s
        .char_indices()
        .take_while(|(i, _)| *i <= max_bytes)
        .last()
        .map(|(i, _)| i)
        .unwrap_or(0);
    format!(
        "{}\n\n[... result truncated by Loach at {} bytes; original was {} bytes. \
         Ask the tool again with narrower arguments if you need more.]",
        &s[..cut],
        max_bytes,
        s.len()
    )
}

/// Most of a failed response's body that goes into an error message. The
/// message lands in a `StreamEvent::Error`, which the transcript keeps, and a
/// base URL pointed at the wrong thing answers with a whole HTML page. A
/// provider's own error JSON is far shorter.
const MAX_ERROR_BODY_BYTES: usize = 4 * 1024;

/// How long reading that body may take. The shared client carries no
/// timeout (generations run long), so a server that sent its status and then
/// trickled the body held the turn open with it.
const ERROR_BODY_TIMEOUT: Duration = Duration::from_secs(5);

/// `#[serde(default)]` that also takes an explicit `null` as the default —
/// an empty list, an empty name. Some compat servers send
/// `"tool_calls": null` on every frame; failing those frames dropped every
/// token of the reply.
pub(crate) fn null_as_empty<'de, D, T>(d: D) -> std::result::Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// [`refuse_link_local_host`], raced against Stop. Its DNS lookup takes as
/// long as an unreachable resolver makes it — 10 s or more on Windows — and
/// a Stop pressed meanwhile did nothing until it returned. `None` when
/// stopped.
pub(super) async fn screen_host(base_url: &str, cancel: &Notify) -> Option<Result<(), String>> {
    select! {
        biased;
        _ = cancel.notified() => None,
        r = refuse_link_local_host(base_url) => Some(r),
    }
}

/// The `ToolCall` that goes before the error result for a tool the model
/// named but the catalogue lacks (its server switched off since, say), so
/// the card shows the name and arguments it sent — the frontend otherwise
/// drew a placeholder "(unknown)" with no arguments.
pub(crate) fn emit_unknown_tool_call(
    app: &AppHandle,
    channel: &str,
    id: &str,
    name: &str,
    arguments: Value,
    via: Option<&str>,
    parent: Option<&str>,
) {
    let _ = app.emit(
        channel,
        StreamEvent::ToolCall {
            id: id.to_string(),
            server_id: String::new(),
            server_name: String::new(),
            tool: name.to_string(),
            tool_name: name.to_string(),
            arguments,
            approval_required: false,
            existing_bytes: None,
            link_target: None,
            script_run: None,
            via: via.map(str::to_owned),
            parent: parent.map(str::to_owned),
        },
    );
}

/// The start of a failed response's body, for an error message: at most
/// [`MAX_ERROR_BODY_BYTES`] of it, read for at most [`ERROR_BODY_TIMEOUT`].
pub(crate) async fn error_body(resp: reqwest::Response) -> String {
    let mut stream = resp.bytes_stream();
    let mut raw: Vec<u8> = Vec::new();
    let _ = tokio::time::timeout(ERROR_BODY_TIMEOUT, async {
        while raw.len() <= MAX_ERROR_BODY_BYTES {
            match stream.next().await {
                Some(Ok(chunk)) => raw.extend_from_slice(&chunk),
                _ => break,
            }
        }
    })
    .await;
    clip_error_body(&raw)
}

/// `raw` as trimmed text, cut at [`MAX_ERROR_BODY_BYTES`] with a `…` to say so.
fn clip_error_body(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(&raw[..raw.len().min(MAX_ERROR_BODY_BYTES)]);
    if raw.len() > MAX_ERROR_BODY_BYTES {
        // The cut can split a multi-byte character; drop what's left of it.
        format!("{}…", text.trim_end_matches('\u{FFFD}').trim())
    } else {
        text.trim().to_string()
    }
}

/// The two shared clients, set once at startup (`lib.rs`).
struct SharedHttp {
    /// For servers elsewhere, through the user's proxy if there is one.
    online: parking_lot::RwLock<reqwest::Client>,
    build_online: fn() -> reqwest::Result<reqwest::Client>,
    /// For servers on this computer: never through a proxy.
    local: reqwest::Client,
}

static SHARED_HTTP: std::sync::OnceLock<SharedHttp> = std::sync::OnceLock::new();

/// Set the shared clients up. The one returned is the local one, for
/// `AppState`: the other is only handed out by [`http_for`].
pub fn init_http(
    local: reqwest::Client,
    build_online: fn() -> reqwest::Result<reqwest::Client>,
) -> reqwest::Result<reqwest::Client> {
    let online = parking_lot::RwLock::new(build_online()?);
    let _ = SHARED_HTTP.set(SharedHttp { online, build_online, local: local.clone() });
    Ok(local)
}

/// Close the connections kept open to servers elsewhere, by letting go of the
/// client that keeps them: idle ones stay for a minute and a half otherwise.
pub fn close_online_connections() {
    let Some(http) = SHARED_HTTP.get() else { return };
    let fresh = (http.build_online)().unwrap_or_else(|e| {
        tracing::warn!("couldn't set up a new HTTP client: {e}");
        http.local.clone()
    });
    *http.online.write() = fresh;
}

/// Send `req` to the server at `base_url`, unless Internet cutoff keeps Loach
/// from it or is switched on before it answers.
pub(crate) async fn send(base_url: &str, req: reqwest::RequestBuilder) -> anyhow::Result<reqwest::Response> {
    let sent = crate::cutoff::reach(base_url, req.send()).await.map_err(anyhow::Error::msg)?;
    Ok(sent?)
}

/// The client to reach `base_url` with: the one for servers elsewhere, or for
/// a server on this computer the one that never uses a proxy (`http`, where
/// neither is set up). reqwest exempts no address by
/// itself, so with a proxy set (`HTTP_PROXY`, `ALL_PROXY` or the system's)
/// requests to the built-in engine or a local Ollama went to the proxy,
/// prompts included, and usually failed there. With Internet cutoff on, no
/// server is reached through one: a proxy may be outside the local network.
pub(crate) fn http_for(http: &reqwest::Client, base_url: &str) -> reqwest::Client {
    let Some(shared) = SHARED_HTTP.get() else { return http.clone() };
    if crate::cutoff::on() || crate::ollama_launch::is_loopback_host(base_url) {
        shared.local.clone()
    } else {
        shared.online.read().clone()
    }
}

/// Reject a base URL whose host is — or resolves to — a link-local
/// address. Designed to be a small, defense-in-depth SSRF guard layered
/// over the shared `AppState.http` client (which is intentionally *not*
/// DNS-pinned the way MCP is, because hosted providers like
/// `api.openai.com` and an arbitrary local LAN llama-server are equally
/// legitimate destinations). Link-local is what we want to block —
/// AWS / GCP / Azure / DO / Oracle metadata services all live at
/// 169.254.169.254 (and IPv6 metadata at fe80::a9fe:a9fe-style addresses),
/// and there is no realistic deployment that legitimately points an
/// LLM endpoint at those ranges. Public + RFC 1918 + CGNAT + loopback
/// all pass.
///
/// Hostnames that don't parse as IPs are resolved through the system
/// resolver and *every* returned address is checked; we refuse if any
/// one of them is link-local, since reqwest can fail over between them
/// during connect. If DNS resolution itself fails we let the request
/// proceed — `reqwest::send` will surface a more accurate error than we
/// could synthesize here.
///
/// With Internet cutoff on ([`crate::cutoff`]), also a host outside the local
/// network, before its name is looked up.
pub(crate) async fn refuse_link_local_host(base_url: &str) -> Result<(), String> {
    use std::net::IpAddr;
    let url = reqwest::Url::parse(base_url)
        .map_err(|e| format!("could not parse base URL: {e}"))?;
    let Some(host) = url.host_str() else {
        return Ok(());
    };
    crate::cutoff::screen_url(&url)?;
    // Strip the IPv6 `[ ]` brackets that `Url::host_str` leaves on the
    // address before we feed it to `IpAddr::from_str`.
    let host_for_ip = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let check = |ip: IpAddr| -> Result<(), String> {
        if crate::tools::fetch_url::is_link_local(&ip) {
            return Err(format!(
                "Refusing to connect to {ip}: link-local addresses host \
                 cloud-metadata services that should not receive LLM traffic."
            ));
        }
        crate::cutoff::screen_ip(host, ip)
    };
    if let Ok(ip) = host_for_ip.parse::<IpAddr>() {
        return check(ip);
    }
    // `localhost` is loopback by definition, and the guard explicitly allows
    // loopback — so skip the OS resolution reqwest is about to repeat anyway.
    // This guard runs on the TTFT path of every send (and every admin call).
    // Only the bare literal is short-circuited; every other hostname still flows
    // through the resolver + link-local screen below, so there's no DNS-rebind
    // window for arbitrary names.
    if host.eq_ignore_ascii_case("localhost") {
        return Ok(());
    }
    // Hostname: resolve through the OS. If resolution fails, leave the
    // request alone — the subsequent `reqwest::send` will produce a more
    // accurate error than we could synthesize here.
    let port = url.port_or_known_default().unwrap_or(80);
    if let Ok(mut iter) = tokio::net::lookup_host((host, port)).await {
        for addr in iter.by_ref() {
            check(addr.ip())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A routine run is named by id; whether the turn is unattended is the
    /// backend's to read from the run's row, never the renderer's to say.
    #[test]
    fn a_request_names_its_routine_run_but_cannot_declare_itself_unattended() {
        let req: ChatRequest = serde_json::from_value(serde_json::json!({
            "stream_id": "s", "provider": "ollama", "model": "m",
            "params": {}, "messages": [],
            "routine_run": "run-1", "unattended": "Skip", "skip_approvals": true,
        }))
        .unwrap();
        assert_eq!(req.routine_run.as_deref(), Some("run-1"));
        assert_eq!(req.unattended, None);
    }

    /// B4-06: a Stop pressed during the host screen ends it there.
    #[tokio::test]
    async fn the_host_screen_gives_way_to_stop() {
        let cancel = Notify::new();
        cancel.notify_one();
        assert!(screen_host("https://stop-wins.invalid/v1", &cancel).await.is_none());
        // Unstopped, it answers as before.
        assert_eq!(screen_host("http://127.0.0.1:11434", &Notify::new()).await, Some(Ok(())));
    }

    #[tokio::test]
    async fn refuse_link_local_rejects_aws_metadata_v4() {
        let err = refuse_link_local_host("http://169.254.169.254/latest/")
            .await
            .expect_err("AWS metadata IP must be refused");
        assert!(err.contains("169.254.169.254"), "{err}");
    }

    #[tokio::test]
    async fn refuse_link_local_rejects_link_local_v6() {
        let err = refuse_link_local_host("http://[fe80::1]:11434")
            .await
            .expect_err("fe80::/10 must be refused");
        assert!(err.contains("fe80::1"), "{err}");
    }

    #[tokio::test]
    async fn refuse_link_local_allows_loopback_and_lan() {
        assert!(refuse_link_local_host("http://127.0.0.1:11434").await.is_ok());
        assert!(refuse_link_local_host("http://[::1]:11434").await.is_ok());
        assert!(refuse_link_local_host("http://10.0.1.5:11434").await.is_ok());
        assert!(refuse_link_local_host("http://192.168.1.10:11434").await.is_ok());
        assert!(refuse_link_local_host("http://100.64.0.1:11434").await.is_ok());
    }

    #[tokio::test]
    async fn refuse_link_local_allows_public() {
        assert!(refuse_link_local_host("https://api.openai.com").await.is_ok());
        assert!(refuse_link_local_host("http://8.8.8.8/").await.is_ok());
    }

    #[tokio::test]
    async fn refuse_link_local_short_circuits_localhost() {
        // `localhost` is loopback by definition — the guard returns Ok without
        // an OS resolution (which reqwest repeats anyway), case-insensitively.
        assert!(refuse_link_local_host("http://localhost:11434").await.is_ok());
        assert!(refuse_link_local_host("http://localhost").await.is_ok());
        assert!(refuse_link_local_host("https://LocalHost:1234").await.is_ok());
    }

    #[tokio::test]
    async fn internet_cutoff_leaves_only_local_servers() {
        crate::cutoff::set(true);
        for url in ["https://api.openai.com/v1", "http://8.8.8.8/", "http://100.64.0.1:11434"] {
            let e = refuse_link_local_host(url).await.expect_err(url);
            assert!(crate::cutoff::is_refusal(&e), "{e}");
        }
        for url in ["http://localhost:11434", "http://127.0.0.1:11434", "http://192.168.1.10:11434"] {
            assert_eq!(refuse_link_local_host(url).await, Ok(()), "{url}");
        }
    }

    #[test]
    fn cap_tool_text_passes_short_results_through_untouched() {
        assert_eq!(cap_tool_text("short result", 1024), "short result");
        // Exactly at the cap is still untouched (the guard is `<=`).
        assert_eq!(cap_tool_text("12345678", 8), "12345678");
    }

    #[test]
    fn cap_tool_text_clips_and_appends_the_truncation_note() {
        let out = cap_tool_text(&"x".repeat(100), 10);
        assert!(out.starts_with("xxxxxxxxxx\n"), "clip lands at the cap: {out:?}");
        assert!(
            out.contains("truncated by Loach at 10 bytes; original was 100 bytes"),
            "note carries both byte counts: {out:?}"
        );
    }

    #[test]
    fn cap_tool_text_lands_on_utf8_boundaries() {
        // The reason this helper exists: naive `&s[..max_bytes]` panics when
        // the cap lands inside a multi-byte sequence. 5 × "é" is 10 bytes
        // with char starts at 0,2,4,…; a 3-byte cap must clip to "é", not
        // panic, and the output must stay valid UTF-8 (guaranteed by the
        // type, so merely returning is the assertion).
        let out = cap_tool_text(&"é".repeat(5), 3);
        assert!(out.starts_with("é\n"), "{out:?}");

        // 4-byte scalar (emoji): a cap of 5 keeps exactly one.
        let out = cap_tool_text(&"🦀".repeat(3), 5);
        assert!(out.starts_with("🦀\n"), "{out:?}");
    }

    #[test]
    fn clip_error_body_trims_and_cuts_on_a_char_boundary() {
        assert_eq!(clip_error_body(b"  {\"error\":\"model not found\"}\n"), r#"{"error":"model not found"}"#);
        // "é" is two bytes; one straddling the cut leaves no stray half.
        let mut raw = vec![b'x'; MAX_ERROR_BODY_BYTES - 1];
        raw.extend_from_slice("é tail".as_bytes());
        let out = clip_error_body(&raw);
        assert!(out.ends_with("x…"), "{}", &out[out.len() - 8..]);
        assert_eq!(out.len(), MAX_ERROR_BODY_BYTES - 1 + '…'.len_utf8());
    }

    /// A base URL aimed at a web server answers with a page, not an error
    /// object. Only its start reaches the message — and the transcript.
    #[tokio::test]
    async fn error_body_reads_only_the_start_of_a_large_page() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            let Ok((mut conn, _)) = listener.accept().await else { return };
            let mut request = [0u8; 4096];
            let _ = conn.read(&mut request).await;
            let page = format!("<html>{}</html>", "x".repeat(1024 * 1024));
            let head = format!(
                "HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/html\r\ncontent-length: {}\r\n\r\n",
                page.len()
            );
            let _ = conn.write_all(head.as_bytes()).await;
            let _ = conn.write_all(page.as_bytes()).await;
        });
        let resp = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .send()
            .await
            .expect("send");
        let body = error_body(resp).await;
        assert!(body.starts_with("<html>xxx"), "{}", &body[..20]);
        assert!(body.ends_with('…'));
        assert!(body.len() <= MAX_ERROR_BODY_BYTES + '…'.len_utf8());
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    pub provider: String,
    #[serde(default)]
    pub family: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    /// What the model can do (`thinking`, `tools`, `vision`, `embedding`),
    /// when the listing says: the built-in engine's does, from its labels.
    /// Ollama's comes from `model_details`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    /// How its weights are stored (`Q4_K_M`), as Ollama lists it. The
    /// built-in engine's is part of its `checkpoint`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    /// The longest context the model takes, in tokens, when the listing
    /// says (the built-in engine's `max_context_window`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_max: Option<u32>,
    /// Where the built-in engine got the model: `owner/repo:VARIANT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<String>,
}

/// What `model_details` says of a model: what the send layers under the
/// Model settings, and what the Model settings editor shows.
#[derive(Debug, Serialize, Clone, Default, PartialEq)]
pub struct ModelDetails {
    /// The provider's own defaults for the model, one `name value` per line
    /// (an Ollama model's PARAMETER lines); none for the built-in engine.
    pub parameters: Option<String>,
    /// What the model can do (`thinking`, `tools`, `vision`, …); `None` when
    /// the provider doesn't say.
    pub capabilities: Option<Vec<String>>,
    /// The longest context it takes, in tokens, when known.
    pub context_max: Option<u32>,
    /// Short facts for display: family, parameter size, quantization and
    /// format for Ollama; the checkpoint for the built-in engine.
    pub facts: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct GenerationParams {
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub top_p: Option<f32>,
    #[serde(default)]
    pub top_k: Option<u32>,
    #[serde(default)]
    pub min_p: Option<f32>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub num_ctx: Option<u32>,
    #[serde(default)]
    pub repeat_penalty: Option<f32>,
    #[serde(default)]
    pub frequency_penalty: Option<f32>,
    #[serde(default)]
    pub presence_penalty: Option<f32>,
    #[serde(default)]
    pub seed: Option<i64>,
    /// Reasoning toggle for thinking-capable models (Qwen3, DeepSeek-R1,
    /// GPT-OSS, …). `Some(true)` forces a chain-of-thought before the
    /// reply; `Some(false)` suppresses it; `None` lets Ollama use the
    /// model's own default. Ollama answers the flag with an error for a
    /// model that can't think, so it should only be set for models whose
    /// `capabilities` include `thinking` — and when one slips through (an
    /// older build that doesn't report capabilities), the Ollama provider
    /// drops it and retries.
    #[serde(default)]
    pub think: Option<bool>,
    /// Number of model layers to offload to the GPU (Ollama `num_gpu`).
    /// `Some(0)` forces CPU-only inference, `Some(n)` offloads `n` layers,
    /// `None` lets Ollama auto-detect based on available VRAM. Useful for
    /// users whose model OOMs the GPU and need to dial offload down.
    #[serde(default)]
    pub num_gpu: Option<u32>,
    /// CPU threads Ollama runs the model on (`num_thread`); `None` lets it
    /// choose. Ollama only, like `num_gpu`: set in Model settings.
    #[serde(default)]
    pub num_thread: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatMessageIn {
    pub role: String, // user | assistant | system
    pub content: String,
    /// Base64 image data (no data-URI prefix) for multimodal models.
    #[serde(default)]
    pub images: Vec<String>,
    /// On an earlier reply: the tool calls it made and what they returned,
    /// so the model remembers them on the next message instead of only its
    /// own words about them. The frontend picks and shortens them
    /// (`src/lib/toolReplay.ts`); `agent::history` sends them on.
    #[serde(default)]
    pub tool_calls: Vec<HistoryToolCall>,
    /// On an earlier reply: its reasoning, for the OpenAI-compatible servers
    /// that refuse a conversation without it (`openai::REASONING`).
    #[serde(default)]
    pub thinking: Option<String>,
}

/// A tool call an earlier reply made, as [`ChatMessageIn::tool_calls`]
/// carries it back.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HistoryToolCall {
    /// Unique within the request — the provider pairs call and result by it.
    pub id: String,
    /// The name the model called it by.
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
    #[serde(default)]
    pub result: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatRequest {
    pub stream_id: String,
    /// The connection the turn goes to (`registry`): what the chat stores as
    /// its provider.
    pub provider: String,
    pub model: String,
    /// That connection's server, read from its row by `chat_stream`.
    /// `skip_deserializing` like `tools`: the renderer names the connection,
    /// never the URL, so it can't send a stored key to a server of its
    /// choosing.
    #[serde(default, skip_deserializing)]
    pub base_url: String,
    /// That connection's API key, read from the keyring by `chat_stream`.
    /// Never sent by the renderer, never serialized.
    #[serde(skip)]
    pub api_key: Option<String>,
    pub system_prompt: Option<String>,
    pub messages: Vec<ChatMessageIn>,
    pub params: GenerationParams,
    /// MCP tools exposed to the model for this turn. Populated server-side
    /// by [`crate::commands::chat_stream`] from the enabled MCP servers;
    /// the frontend never has to construct this list. Empty when no MCP
    /// servers are configured or none are reachable.
    #[serde(default, skip_deserializing)]
    pub tools: Vec<McpToolDef>,
    /// Private Chat marker. When `true`, `chat_stream` skips MCP tool
    /// aggregation entirely so the model can't autonomously fan prompt
    /// content out to a user-configured MCP server. The flag is the sole
    /// gate — `tools` stays `skip_deserializing`, so a compromised renderer
    /// can't smuggle in a tool definition the backend would honour.
    #[serde(default)]
    pub private: bool,
    /// Background-task marker (compaction, memory extraction). When `true`,
    /// `chat_stream` offers no tools at all — no MCP, no built-ins. Nobody
    /// is watching these streams, so a call that needs approval would wait
    /// on a card no one can see, and an MCP error notice would land in the
    /// summary text.
    #[serde(default)]
    pub no_tools: bool,
    /// Chat this turn belongs to. The frontend sends it so the backend can
    /// look the session up; it is an id, not a capability, and every use of
    /// it re-reads the row from the database. `None` for the compaction
    /// stream, which isn't tied to a visible turn.
    #[serde(default)]
    pub session_id: Option<String>,
    /// Directory the workspace filesystem tools may touch, read out of
    /// `sessions.workspace_root` by `chat_stream`.
    ///
    /// `skip_deserializing` for the same reason `tools` is: this is a
    /// filesystem capability, and the renderer must not be able to name the
    /// directory. The only way a path lands here is the user picking it in
    /// the native folder dialog.
    #[serde(default, skip_deserializing)]
    pub workspace_root: Option<std::path::PathBuf>,
    /// Hard ceiling on tool rounds in this request: the chat's agent's
    /// round limit, set by `chat_stream` from the session row, else
    /// [`DEFAULT_TOOL_ROUNDS`]. The last round goes out without tools, so a
    /// model still reaching for them answers with what it has.
    ///
    /// `skip_deserializing` like `tools`: the renderer doesn't get to raise
    /// how long a reply may keep calling tools.
    #[serde(skip_deserializing, default = "default_tool_rounds")]
    pub max_tool_rounds: u32,
    /// The agents this reply may hand work to with `delegate`, when
    /// `chat_stream` offers it — read from the database, never sent by the
    /// renderer.
    #[serde(skip)]
    pub delegation: Option<std::sync::Arc<crate::agent::Delegation>>,
    /// What a sub-agent's instructions are filled in with, as the renderer
    /// fills the chat's own.
    #[serde(default)]
    pub prompt_template: PromptTemplate,
    /// A delegation the user asked for (`/delegate`): run as the reply's
    /// first tool call. It can only name an agent `delegate` offers this
    /// turn anyway — `chat_stream` refuses the request otherwise.
    #[serde(default)]
    pub delegate_first: Option<crate::agent::delegate::UserDelegation>,
    /// The routine run this turn is (`crate::routines`), when it is one: an
    /// id, not a capability. `chat_stream` reads the run's row for its
    /// approval rule, and only for a run still running in this chat.
    #[serde(default)]
    pub routine_run: Option<String>,
    /// Nobody is watching this turn, and how a tool call that needs approval
    /// is treated then: set by `chat_stream` from the routine run's row,
    /// never by the renderer.
    #[serde(skip)]
    pub unattended: Option<crate::routines::Unattended>,
    /// Not a turn but one ahead of time (`builtin::prime`): the chat as its
    /// next send will have it, for the built-in engine to load the model and
    /// read the prompt while the user is still typing. Nothing is answered,
    /// and no tool runs.
    #[serde(default)]
    pub prime: Option<Prime>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy)]
pub struct Prime {
    /// The send will carry images, which aren't sent ahead: the model needs
    /// its vision part loaded.
    #[serde(default)]
    pub images: bool,
}

/// Template values for a prompt the backend builds — a sub-agent's — from
/// the renderer, which keeps the clock and the user's name: each
/// placeholder's value (`USER_NAME`, `CURRENT_DATE`, …), and the date line
/// for a prompt that places none of the date ones itself (`None` with
/// temporal awareness off). Mirrors `src/lib/temporal.ts`.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct PromptTemplate {
    #[serde(default)]
    pub vars: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub date_line: Option<String>,
}
