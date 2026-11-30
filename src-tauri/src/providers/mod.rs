pub mod ollama;
pub mod openai;

use std::time::Duration;

use futures_util::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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
pub(super) fn resolve_qualified<'a>(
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

/// Everything the per-call helper needs from the provider loop, bundled so
/// both providers pass one struct instead of six references.
pub(super) struct ToolCallCtx<'a> {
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
}

impl ToolCallCtx<'_> {
    /// Total time spent waiting for approval answers so far.
    pub fn approval_wait(&self) -> Duration {
        Duration::from_millis(self.approval_wait_ms.load(std::sync::atomic::Ordering::Relaxed))
    }
}

/// Result of one tool call, ready to append as the `tool` turn.
pub(super) struct ToolOutcome {
    /// The (possibly capped) text the model gets back.
    pub for_model: String,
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
pub(super) async fn execute_tool_call(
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
    let (existing_bytes, in_git_dir) = match ctx.workspace_root {
        Some(root) if builtin && crate::tools::fs::requires_approval(tool_name) => {
            let (root, args) = (root.to_path_buf(), args.clone());
            let is_write = tool_name == crate::tools::fs::WRITE_FILE;
            let skill_dirs: Vec<std::path::PathBuf> = tauri::Manager::try_state::<crate::AppState>(ctx.app)
                .map(|s| s.skill_roots.dirs().map(|d| d.to_path_buf()).collect())
                .unwrap_or_default();
            let probe = tokio::task::spawn_blocking(move || {
                let size = is_write
                    .then(|| crate::tools::fs::write_target_size(&root, &args))
                    .flatten();
                let always_ask = crate::tools::fs::touches_git_dir(&root, &args)
                    || crate::tools::fs::touches_instructions(&root, &args, &skill_dirs);
                (size, always_ask)
            });
            select! {
                biased;
                _ = ctx.cancel.notified() => return None,
                r = probe => r.unwrap_or((None, false)),
            }
        }
        _ => (None, false),
    };
    // A script's card shows the command Loach will actually run, and where,
    // worked out by the same code that will run it. Scripts are asked about
    // every time: a standing yes for either tool would cover any script with
    // any arguments.
    let every_time = builtin
        && matches!(tool_name, crate::skills::RUN_SKILL_SCRIPT | crate::tools::run_script::TOOL_NAME);
    let script_run = if every_time {
        let (app, root, args) = (ctx.app.clone(), ctx.workspace_root.map(|p| p.to_path_buf()), args.clone());
        let (tool, sid) = (tool_name.to_string(), ctx.session_id.map(str::to_owned));
        let probe = tokio::task::spawn_blocking(move || {
            if tool == crate::skills::RUN_SKILL_SCRIPT {
                crate::skills::script_preview(&app, sid.as_deref(), root.as_deref(), &args)
            } else {
                crate::tools::run_script::preview(root.as_deref(), &args)
            }
        });
        select! {
            biased;
            _ = ctx.cancel.notified() => return None,
            r = probe => r.ok().flatten(),
        }
    } else {
        None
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
    let approval_required = !already_granted
        && crate::mcp::needs_approval(ctx.db, &tool_def.server_id, tool_name);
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
            script_run: script_run.map(Box::new),
        },
    );

    if let Some(rx) = rx {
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
                    },
                );
                return Some(ToolOutcome {
                    for_model: note.to_string(),
                });
            }
            ApprovalDecision::AllowAlways if builtin => {
                // Built-ins have no server row to hang an allow-list on, so
                // the grant is remembered in memory against this chat and
                // folder. It covers the rest of the conversation and dies
                // with the app. Never for a script (`every_time`): the card
                // offers no such answer.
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
            Ok(crate::skills::dispatch(ctx.app, ctx.session_id, ctx.workspace_root, tool_name, args).await)
        } else if builtin && tool_name == crate::tools::run_script::TOOL_NAME {
            Ok(crate::tools::run_script::dispatch(ctx.db, ctx.workspace_root, args).await)
        } else {
            crate::mcp::dispatch_tool_call(
                ctx.db,
                &tool_def.server_id,
                tool_name,
                args,
                ctx.workspace_root,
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
        dispatch.await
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
        },
    );
    if mutates && ctx.cancel.notified().now_or_never().is_some() {
        return None;
    }
    Some(ToolOutcome { for_model })
}

/// Truncate a tool result to `max_bytes` on a UTF-8 boundary and append a
/// trailing note so the model knows it was clipped. Naive byte-index
/// truncation would panic on multi-byte sequences (a single emoji at the
/// boundary trips it). We walk char_indices to land on a valid edge.
///
/// Shared between providers so a tweak to truncation phrasing (or the
/// "Ask the tool again with narrower arguments" hint, which the model
/// reads as guidance) lands in both transports at once.
pub(super) fn cap_tool_text(s: &str, max_bytes: usize) -> String {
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
pub(super) fn null_as_empty<'de, D, T>(d: D) -> std::result::Result<T, D::Error>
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
pub(super) fn emit_unknown_tool_call(app: &AppHandle, channel: &str, id: &str, name: &str, arguments: Value) {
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
            script_run: None,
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

/// Soft ceiling on the serialized `messages` array we'll ship to the
/// provider. After a few tool turns with multi-KB results, the running
/// history grows fast — every subsequent call has to re-send the whole
/// transcript, so the payload scales quadratically with turn count.
///
/// Two MiB is generous (most chat sessions stay sub-100 KiB) but small
/// enough that we don't burn token budgets, hit per-request payload
/// limits, or stall on slow uploads when the user is stuck behind a thin
/// link. When we cross it we replace the oldest tool result with a stub —
/// the model still sees the assistant turn that requested the tool, just
/// not the (now redundant, possibly huge) reply.
pub(super) const SOFT_MESSAGES_CAP_BYTES: usize = 2 * 1024 * 1024;

/// Crude byte-size estimate for a JSON-encoded `messages` array. Uses
/// `serde_json::to_vec` so the number matches what reqwest will actually
/// upload — anything more clever risks drifting from the wire shape.
fn messages_payload_size(messages: &[Value]) -> usize {
    serde_json::to_vec(messages).map(|v| v.len()).unwrap_or(0)
}

/// Replace the oldest substantive tool-role messages with a short stub
/// until the payload fits under `SOFT_MESSAGES_CAP_BYTES`, or until no
/// substantive tool messages remain (at which point the model context is
/// unrescuable from our side — let the provider decide whether to accept
/// it). Idempotent across calls so providers can invoke it between every
/// turn.
///
/// We deliberately *don't* drop user / assistant / system messages — that
/// would break the chat semantics and confuse the model about what it
/// had said. The stub keeps the tool call's place in the transcript so
/// the model still sees the call→reply rhythm.
///
/// Nor the results of the turn that just ran — the tool messages after the
/// last other one, which the model is about to read. Images and inlined
/// files count toward the cap too, and once they alone filled it, every
/// result was stubbed, the newest included: the model never saw what it
/// asked for, asked again, and ran into the turn cap.
///
/// One pass, oldest first, each slot visited once: the stub text itself
/// is >64 bytes and still satisfies `is_substantive_tool_msg`, so
/// re-searching from the start would find the same slot forever when one
/// stub alone isn't enough (e.g. three multi-MB tool results in a row). The
/// size is serialised once and then adjusted per stub, not re-serialised
/// each time.
pub(super) fn bound_messages_payload(messages: &mut [Value]) {
    let mut size = messages_payload_size(messages);
    if size <= SOFT_MESSAGES_CAP_BYTES {
        return;
    }
    let current_turn = messages
        .iter()
        .rposition(|m| m.get("role").and_then(Value::as_str) != Some("tool"))
        .map_or(0, |i| i + 1);
    for m in &mut messages[..current_turn] {
        if size <= SOFT_MESSAGES_CAP_BYTES {
            return;
        }
        if is_substantive_tool_msg(m) {
            let before = content_size(m);
            stub_tool_message(m);
            size = size - before + content_size(m);
        }
    }
    if size > SOFT_MESSAGES_CAP_BYTES {
        // Nothing left to drop — the system / user / assistant turns and
        // this turn's results alone exceed the cap, or every earlier tool
        // message is already either short or stubbed. Let the provider's
        // own context-length error surface to the user if it doesn't fit.
        tracing::warn!(
            "messages payload {size} bytes exceeds cap of {} bytes after \
             dropping every earlier tool result — sending as-is",
            SOFT_MESSAGES_CAP_BYTES
        );
    }
}

/// Serialised size of a message's `content`, the only part a stub changes.
/// Compact JSON writes a value the same way wherever it sits, so the
/// difference before and after is exactly what the whole array changes by.
fn content_size(m: &Value) -> usize {
    m.get("content")
        .and_then(|c| serde_json::to_vec(c).ok())
        .map_or(0, |v| v.len())
}

fn is_substantive_tool_msg(m: &Value) -> bool {
    if m.get("role").and_then(|r| r.as_str()) != Some("tool") {
        return false;
    }
    let content = m.get("content");
    // Skip messages whose content is already short (already stubbed, or
    // genuinely empty) so we don't pointlessly re-stub on every loop.
    match content {
        Some(Value::String(s)) => s.len() > 64,
        Some(Value::Array(parts)) => {
            serde_json::to_vec(parts).map(|v| v.len()).unwrap_or(0) > 64
        }
        _ => false,
    }
}

fn stub_tool_message(m: &mut Value) {
    if let Some(obj) = m.as_object_mut() {
        obj.insert(
            "content".into(),
            json!("[earlier tool result dropped to keep the conversation within the size budget]"),
        );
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
pub(crate) async fn refuse_link_local_host(base_url: &str) -> Result<(), String> {
    use std::net::IpAddr;
    let url = reqwest::Url::parse(base_url)
        .map_err(|e| format!("could not parse base URL: {e}"))?;
    let Some(host) = url.host_str() else {
        return Ok(());
    };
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
        Ok(())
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

    #[test]
    fn bound_messages_payload_is_noop_under_cap() {
        let mut msgs = vec![
            json!({ "role": "user", "content": "hello" }),
            json!({ "role": "assistant", "content": "hi" }),
        ];
        let before = msgs.clone();
        bound_messages_payload(&mut msgs);
        assert_eq!(msgs, before);
    }

    #[test]
    fn bound_messages_payload_stubs_oldest_tool_result_first() {
        // Build a transcript where the first tool message is large enough
        // to push us over the cap and the second is small. The trimmer
        // should replace the first and leave the second intact.
        let big = "x".repeat(SOFT_MESSAGES_CAP_BYTES + 1024);
        let mut msgs = vec![
            json!({ "role": "system", "content": "you are a helper" }),
            json!({ "role": "user", "content": "go" }),
            json!({ "role": "assistant", "content": "calling tool" }),
            json!({ "role": "tool", "tool_call_id": "1", "content": big.clone() }),
            json!({ "role": "assistant", "content": "calling again" }),
            json!({ "role": "tool", "tool_call_id": "2", "content": "small result" }),
        ];
        bound_messages_payload(&mut msgs);
        // First tool message stubbed.
        assert!(
            msgs[3]["content"]
                .as_str()
                .unwrap()
                .contains("dropped to keep the conversation"),
            "first tool message should be stubbed, got: {:?}",
            msgs[3]
        );
        // Second tool message untouched.
        assert_eq!(msgs[5]["content"], "small result");
        // System / user / assistant messages must be left alone.
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(msgs[1]["content"], "go");
        assert_eq!(msgs[2]["content"], "calling tool");
    }

    #[test]
    fn bound_messages_payload_handles_multiple_huge_tool_messages() {
        // Three tool messages each large enough that stubbing one isn't
        // enough to clear the cap. Regression for an earlier impl that
        // used `iter_mut().find(...)` and re-found the same just-stubbed
        // slot on every iteration — spinning forever because the stub
        // text itself is >64 bytes and `is_substantive_tool_msg` still
        // matched it. With a single forward pass, each slot is visited at
        // most once and the loop terminates.
        let big = "y".repeat(SOFT_MESSAGES_CAP_BYTES / 2);
        let mut msgs = vec![
            json!({ "role": "user", "content": "go" }),
            json!({ "role": "tool", "tool_call_id": "1", "content": big.clone() }),
            json!({ "role": "assistant", "content": "next" }),
            json!({ "role": "tool", "tool_call_id": "2", "content": big.clone() }),
            json!({ "role": "assistant", "content": "another" }),
            json!({ "role": "tool", "tool_call_id": "3", "content": big.clone() }),
        ];
        // Must terminate, not hang. The test runner enforces a timeout
        // implicitly via the cargo test harness, so a hang fails the
        // suite even without an explicit panic.
        bound_messages_payload(&mut msgs);
        // After: payload must be under cap.
        assert!(
            messages_payload_size(&msgs) <= SOFT_MESSAGES_CAP_BYTES,
            "size {} still over cap {}",
            messages_payload_size(&msgs),
            SOFT_MESSAGES_CAP_BYTES
        );
        // At least one tool message stubbed; non-tool messages untouched.
        assert_eq!(msgs[0]["content"], "go");
        assert_eq!(msgs[2]["content"], "next");
        assert_eq!(msgs[4]["content"], "another");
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

    #[test]
    fn bound_messages_payload_leaves_short_tool_messages_alone() {
        // Even when the array is over the cap, short tool messages stay —
        // dropping a 30-byte content for a 30-byte stub buys nothing and
        // would loop forever otherwise.
        let short_tool = json!({ "role": "tool", "content": "ok" });
        let mut msgs = vec![
            json!({ "role": "user", "content": "x".repeat(SOFT_MESSAGES_CAP_BYTES) }),
            short_tool.clone(),
        ];
        bound_messages_payload(&mut msgs);
        assert_eq!(msgs[1], short_tool);
    }

    #[test]
    fn bound_messages_payload_never_stubs_the_results_the_model_is_about_to_read() {
        // An attached image alone fills the cap. Earlier results go, but the
        // ones this turn produced stay: stubbing them too had the model ask
        // for the same thing again until it hit the turn cap.
        let image = "i".repeat(SOFT_MESSAGES_CAP_BYTES);
        let result = "r".repeat(1024);
        let mut msgs = vec![
            json!({ "role": "user", "content": image }),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            json!({ "role": "tool", "tool_call_id": "1", "content": result.clone() }),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            json!({ "role": "tool", "tool_call_id": "2", "content": result.clone() }),
            json!({ "role": "tool", "tool_call_id": "3", "content": result.clone() }),
        ];
        bound_messages_payload(&mut msgs);
        assert!(
            msgs[2]["content"].as_str().unwrap().contains("dropped to keep the conversation"),
            "an earlier turn's result is stubbed: {:?}",
            msgs[2]
        );
        assert_eq!(msgs[4]["content"], result.as_str());
        assert_eq!(msgs[5]["content"], result.as_str());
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
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatMessageIn {
    pub role: String, // user | assistant | system
    pub content: String,
    /// Base64 image data (no data-URI prefix) for multimodal models.
    #[serde(default)]
    pub images: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatRequest {
    pub stream_id: String,
    pub provider: String, // "ollama" | "openai"
    pub model: String,
    pub base_url: String,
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
}
