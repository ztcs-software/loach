use std::sync::Arc;

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, Notify};

/// Tracks in-flight streaming generations so we can cancel them from the frontend.
#[derive(Clone, Default)]
pub struct StreamRegistry {
    inner: Arc<DashMap<String, Arc<Notify>>>,
    /// Which of `inner` are chat streams, as opposed to model pulls and
    /// creates — the ones [`cancel_chats`](Self::cancel_chats) stops.
    chats: Arc<dashmap::DashSet<String>>,
}

impl StreamRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// [`register`](Self::register) for a chat stream.
    pub fn register_chat(&self, id: String) -> Arc<Notify> {
        self.chats.insert(id.clone());
        self.register(id)
    }

    /// Cancel every chat stream. The renderer reloaded: nothing listens to
    /// them any more, and one left running would go on generating — and
    /// calling tools, on a standing "allow" — with nobody watching and no
    /// Stop button to press. Returns how many there were.
    pub fn cancel_chats(&self) -> usize {
        let ids: Vec<String> = self.chats.iter().map(|id| id.key().clone()).collect();
        for id in &ids {
            self.cancel(id);
        }
        ids.len()
    }

    /// Stop everything under way, for Internet cutoff. A download that can be
    /// paused is, which keeps what it fetched.
    pub fn stop_all(&self) {
        let ids: Vec<String> = self.inner.iter().map(|e| e.key().clone()).collect();
        for id in &ids {
            if !ids.contains(&pause_id(id)) {
                self.cancel(id);
            }
        }
    }

    /// Insert a Notify for `id` and return a handle. If `id` is already
    /// registered (which would mean a stream-id collision — astronomically
    /// unlikely with UUIDs but possible if the frontend ever recycles a
    /// known id), the old waiter is cancelled before being replaced so it
    /// can't keep running orphaned without a cancel handle.
    pub fn register(&self, id: String) -> Arc<Notify> {
        let n = Arc::new(Notify::new());
        if let Some(old) = self.inner.insert(id.clone(), n.clone()) {
            tracing::warn!(
                "stream registry: overwriting existing handle for `{id}` — cancelling the previous waiter"
            );
            // `notify_one` (stores a permit), NOT `notify_waiters` (wakes only
            // currently-parked waiters), for the same reason as `cancel()`: if
            // the collision lands while the old task is still in its connect
            // window — registered but not yet awaiting `notified()` — the
            // stored permit is consumed by its first poll instead of the wake
            // being lost, which would leave the old task running unstoppable.
            old.notify_one();
        }
        n
    }

    pub fn cancel(&self, id: &str) {
        self.chats.remove(id);
        if let Some((_, n)) = self.inner.remove(id) {
            // `notify_one` stores a permit if no waiter is registered yet,
            // so a cancel issued in the tiny window between `register()`
            // returning the Arc and the provider task awaiting
            // `cancel.notified()` is consumed by the first poll instead
            // of being lost (which is what `notify_waiters` would do).
            n.notify_one();
        }
    }

    /// Retire `id` — but only while it is still `own`'s. After a collision
    /// (see [`register`](Self::register)) the old stream winds down and
    /// finishes too; removing by id alone took the newer stream's handle with
    /// it, and that stream could no longer be stopped.
    pub fn finish_own(&self, id: &str, own: &Arc<Notify>) {
        if self.inner.remove_if(id, |_, n| Arc::ptr_eq(n, own)).is_some() {
            self.chats.remove(id);
        }
    }
}

/// The registry id a download's pause goes through, beside its own.
pub fn pause_id(stream_id: &str) -> String {
    format!("{stream_id}#pause")
}

#[derive(Debug, Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamEvent {
    Token { delta: String },
    /// Something the user should know about this reply that isn't part of
    /// it — today, MCP servers that couldn't be reached. Shown beside the
    /// reply as a chip, never added to its text: sent as a `Token` it was
    /// rendered as Markdown (a server's error text could add a link styled
    /// as Loach's own), saved as the reply, replayed to the model as its own
    /// words, and read by the memory extractor.
    Notice { text: String },
    Thinking { delta: String },
    /// What a sub-agent writes — or thinks (`thinking`) — as it works, for
    /// the card of the `delegate` call `id` it works under. Never part of
    /// the reply: only its final answer reaches the model, as that call's
    /// result.
    SubText { id: String, delta: String, thinking: bool },
    /// Stream ended normally (provider emitted EOF / `[DONE]`). Carries
    /// the same closing semantics as the prior version of this enum.
    ///
    /// `cut_off`: the model stopped at a length limit (Ollama's
    /// `done_reason: "length"`, OpenAI's `finish_reason: "length"`), not
    /// because it was done — the UI says so, and which limit, where the cut
    /// used to pass for a finished reply — or paused at the chat's round
    /// limit (`Rounds`), when the UI offers Continue. Left out of the event
    /// when `None`.
    ///
    /// `tools`: the request carried tool definitions — for the note on a
    /// full window, which suggests switching unused ones off only then. Left
    /// out when false.
    Done {
        #[serde(skip_serializing_if = "Option::is_none")]
        cut_off: Option<CutOff>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        tools: bool,
    },
    /// The model's plan for the task (`update_plan`), the whole list, each
    /// time it changes. The chat pins it above the message box.
    Plan { steps: Vec<crate::tools::plan::PlanStep> },
    /// Stream was cancelled by the user (or by another command stopping
    /// the runner). Distinct from `Done` so the frontend can avoid
    /// pretending an interrupted generation finished naturally — useful
    /// for skipping the "Saved to memory" pulse and for the unread-dot
    /// gate, which both only make sense on real completions.
    Cancelled,
    Error { message: String },
    Metrics {
        tokens: u32,
        elapsed_ms: u64,
        tokens_per_second: f64,
    },
    /// The model asked to invoke an MCP tool. Emitted once per call, BEFORE
    /// the dispatcher actually runs the tool, so the UI can render a "calling
    /// `<tool>`…" placeholder before the result lands. `id` is Loach's own
    /// `call_<turn>_<index>`, unique within the stream, which the frontend
    /// pairs the call with its `ToolResult` and the approval answer by —
    /// never the provider's id, which some servers leave empty or repeat.
    ///
    /// `approval_required` tells the UI to render the consent prompt: the
    /// backend is parked waiting for `tool_approval_respond` (or a Stop, or
    /// the approval timeout) before it will dispatch this call. For the
    /// built-in `ask_user` it's the question card instead, answered through
    /// `tool_question_respond`.
    ///
    /// `existing_bytes` is set for the built-in `write_file` only: the size
    /// of the file the write would replace, or `null` when it would create
    /// one, so the approval card can say which.
    ///
    /// `link_target` is set for the built-in `write_file` and `edit_file`
    /// only: the file that changes, when `path` goes through a link.
    ///
    /// `script_run` is set for `run_skill_script` and `run_script` only: the
    /// command as it will run and the folder it runs in, so the card shows
    /// the real command rather than the model's arguments.
    ToolCall {
        id: String,
        server_id: String,
        server_name: String,
        tool: String,
        /// The tool's own name, as its server lists it — for the card and
        /// chips. `tool` is the qualified name, which can't be taken apart
        /// (`qualify`): slugged, cut and hashed, it showed as another name.
        tool_name: String,
        arguments: serde_json::Value,
        approval_required: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        existing_bytes: Option<Option<u64>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        link_target: Option<Box<std::path::PathBuf>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        // Boxed, as is the path above: a preview is most of this variant's
        // size, and every event was as big as the largest one.
        script_run: Option<Box<crate::skills::script::Preview>>,
        /// The sub-agent that made the call (`delegate`), by name — its
        /// card says so, and the call stays out of what later messages
        /// send back. `None` for the reply's own calls.
        #[serde(skip_serializing_if = "Option::is_none")]
        via: Option<String>,
        /// The `delegate` call a sub-agent's call was made under — its card
        /// sits inside that one's. `None` for the reply's own calls.
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// Outcome of a `ToolCall`. `is_error` mirrors the MCP `isError` flag;
    /// `content` is the concatenated text content (or a stringified
    /// resource for non-text content). On a transport failure we still
    /// emit ToolResult with `is_error: true` and the error message in
    /// `content` so the model can see the failure and react.
    ///
    /// `attachments` carries any files the tool produced (today only the
    /// built-in `pdf` tool fills this — MCP servers leave it empty). The
    /// frontend appends them to the running assistant message so they
    /// render as file cards in the chat; they're **not** fed back to the
    /// model as part of the next turn's context.
    ///
    /// `denied` marks a call the user refused at the consent prompt (or
    /// that timed out waiting for one — then `timed_out` is set too, since
    /// nobody actually said no). It never ran; `content` carries the note
    /// the model was given so it can continue without the result.
    ToolResult {
        id: String,
        content: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<crate::mcp::Attachment>,
        denied: bool,
        timed_out: bool,
        /// Refused unasked: an unattended routine run that skips approvals
        /// (`routines::Unattended::Skip`). `denied` is set too.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        unattended: bool,
    },
}

/// Which limit cut a reply off ([`StreamEvent::Done`]). Ollama and
/// llama.cpp-based servers report both as the same `length` stop, but the
/// fix differs — and a full context window was blamed on Max Tokens, which
/// raising did nothing for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CutOff {
    /// The reply reached the Max Tokens setting.
    MaxTokens,
    /// The prompt and the reply together filled the context window first.
    Context,
    /// The reply used up the chat's tool rounds: the last one went out
    /// without tools, so the model may have stopped short of the task. Its
    /// work is kept, and the chat offers Continue.
    Rounds,
}

impl CutOff {
    /// Why a `length` stop happened, from how many tokens the request
    /// generated against the cap it was sent with: short of the cap, it was
    /// the window. Without both counts, the cap — as it was always read.
    pub fn of_length_stop(generated: Option<u32>, cap: Option<u64>) -> Self {
        match (generated, cap) {
            (Some(n), Some(cap)) if u64::from(n) < cap => Self::Context,
            _ => Self::MaxTokens,
        }
    }
}

/// The user's answer to a per-call tool approval prompt. Wire form is the
/// snake_case string the frontend sends (`allow_once` / `allow_always` /
/// `deny`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    /// Run it now and remember the tool on the server's allow-list so it
    /// never asks again.
    AllowAlways,
    Deny,
}

/// Everything the app knows about tool consent for the current run.
///
/// Two halves:
///
/// * `inner` — pending per-call approvals, keyed by `(stream_id, call_id)`.
///   The provider loop parks a `oneshot` here before it emits `ToolCall {
///   approval_required: true }`; the `tool_approval_respond` command
///   delivers the user's answer. Entries are removed on delivery and must
///   be [`forget`](Self::forget)ed on every other exit path (cancel,
///   timeout) so a stale sender can't linger.
/// * `grants` — standing "Always allow" answers for built-in tools, keyed
///   by `(session_id, scope, server_id, tool_name)`, `scope` being the
///   workspace folder the answer was about. MCP tools record that answer
///   on the server's `allowed_tools` row instead; a built-in has no server
///   row to write to, so the grant lives here. The server id is part of the
///   key so an MCP tool that shares a bare name with a built-in — the
///   filesystem MCP server has its own `write_file` — never rides on the
///   built-in's grant; the folder, so an answer a turn gives while still
///   working in the chat's previous folder can't carry over to the next.
///   Being in memory means it lasts for the rest of this chat but not past
///   a restart, which is the right lifetime for blanket permission to write
///   to someone's files; changing the chat's folder or deleting the chat
///   ends it sooner ([`revoke_session`](Self::revoke_session)).
///
/// Beside them, `questions`: pending `ask_user` calls, keyed like `inner`.
/// The provider loop parks a `oneshot` there the same way, and
/// `tool_question_respond` delivers the user's answer — `""` for a skipped
/// question.
#[derive(Clone, Default)]
pub struct ApprovalRegistry {
    inner: Arc<DashMap<String, oneshot::Sender<ApprovalDecision>>>,
    grants: Arc<DashMap<String, ()>>,
    questions: Arc<DashMap<String, oneshot::Sender<String>>>,
}

impl ApprovalRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record "Always allow this tool" for one chat, in one `scope` — the
    /// workspace folder the answer was given about.
    pub fn grant(&self, session_id: &str, scope: &str, server_id: &str, tool_name: &str) {
        self.grants
            .insert(Self::grant_key(session_id, scope, server_id, tool_name), ());
    }

    /// Whether this chat already answered "Always allow" for this server's
    /// `tool_name` in this `scope`.
    pub fn granted(&self, session_id: &str, scope: &str, server_id: &str, tool_name: &str) -> bool {
        self.grants
            .contains_key(&Self::grant_key(session_id, scope, server_id, tool_name))
    }

    /// Drop every standing grant — the workspace tools were switched off.
    pub fn revoke_all(&self) {
        self.grants.clear();
    }

    /// Drop every standing grant one chat holds. Called when the chat's
    /// workspace folder is changed or removed: "allow `write_file` for this
    /// chat" was an answer about the folder on screen at the time, not
    /// about whichever one is picked next.
    pub fn revoke_session(&self, session_id: &str) {
        let prefix = format!("{session_id}\u{1f}");
        self.grants.retain(|k, _| !k.starts_with(&prefix));
    }

    fn grant_key(session_id: &str, scope: &str, server_id: &str, tool_name: &str) -> String {
        format!("{session_id}\u{1f}{scope}\u{1f}{server_id}\u{1f}{tool_name}")
    }

    fn key(stream_id: &str, call_id: &str) -> String {
        // Unit separator — never appears in a UUID or a provider call id.
        format!("{stream_id}\u{1f}{call_id}")
    }

    /// Park a pending approval and hand back the receiving end.
    pub fn register(&self, stream_id: &str, call_id: &str) -> oneshot::Receiver<ApprovalDecision> {
        let (tx, rx) = oneshot::channel();
        self.inner.insert(Self::key(stream_id, call_id), tx);
        rx
    }

    /// Deliver an answer. `false` when nothing was waiting — the call was
    /// already cancelled, timed out, or answered.
    pub fn resolve(&self, stream_id: &str, call_id: &str, decision: ApprovalDecision) -> bool {
        match self.inner.remove(&Self::key(stream_id, call_id)) {
            Some((_, tx)) => tx.send(decision).is_ok(),
            None => false,
        }
    }

    pub fn forget(&self, stream_id: &str, call_id: &str) {
        self.inner.remove(&Self::key(stream_id, call_id));
    }

    /// Park a pending `ask_user` question and hand back the receiving end.
    pub fn ask(&self, stream_id: &str, call_id: &str) -> oneshot::Receiver<String> {
        let (tx, rx) = oneshot::channel();
        self.questions.insert(Self::key(stream_id, call_id), tx);
        rx
    }

    /// Deliver the user's answer to a question. `false` when nothing was
    /// waiting — the call was already cancelled, timed out, or answered.
    pub fn answer(&self, stream_id: &str, call_id: &str, answer: String) -> bool {
        match self.questions.remove(&Self::key(stream_id, call_id)) {
            Some((_, tx)) => tx.send(answer).is_ok(),
            None => false,
        }
    }

    /// Drop a question nobody will answer now (Stop, the timeout).
    pub fn forget_question(&self, stream_id: &str, call_id: &str) {
        self.questions.remove(&Self::key(stream_id, call_id));
    }
}

pub fn event_channel(stream_id: &str) -> String {
    format!("chat://{stream_id}")
}

/// Where a sub-agent's streamed text goes: the reply's channel, as
/// [`StreamEvent::SubText`] for the `delegate` call it works under.
#[derive(Debug, Clone)]
pub struct SubTextTo {
    pub channel: String,
    pub call_id: String,
}

/// A round's streamed text: the reply's own — `Token`, or `Thinking` — on
/// `channel`, or a sub-agent's, where `sub` says.
pub fn emit_text(app: &tauri::AppHandle, channel: &str, sub: Option<&SubTextTo>, delta: String, thinking: bool) {
    use tauri::Emitter;
    let _ = match sub {
        Some(to) => app.emit(&to.channel, StreamEvent::SubText { id: to.call_id.clone(), delta, thinking }),
        None if thinking => app.emit(channel, StreamEvent::Thinking { delta }),
        None => app.emit(channel, StreamEvent::Token { delta }),
    };
}

/// Event channel used by long-running model-admin operations (pull / create).
/// Kept separate from the chat channel so the UI can listen for progress
/// updates without colliding with a concurrent chat stream that happens to
/// share the same id space.
pub fn admin_channel(stream_id: &str) -> String {
    format!("admin://{stream_id}")
}

/// Progress frame for model-admin streams. Emitted by Ollama pull / create
/// endpoints. Fields mirror Ollama's NDJSON keys (`status`, `digest`,
/// `total`, `completed`). Any of them may be absent depending on which
/// phase the daemon is reporting.
#[derive(Debug, Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AdminEvent {
    Progress {
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        digest: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        completed: Option<u64>,
    },
    Done,
    /// User cancelled the admin operation mid-flight. The frontend
    /// surfaces this as "Cancelled" instead of a green check so the user
    /// doesn't think a partial pull finished successfully.
    Cancelled,
    /// The user paused a download (`model_pull_control`). What it fetched
    /// so far is kept, and pulling the same model again resumes from it.
    Paused,
    Error {
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::timeout;

    /// A sub-agent's text and calls reach the frontend in the shape
    /// `src/types.ts` reads: `sub_text`, and `parent` only on its calls.
    #[test]
    fn a_sub_agents_events_carry_the_delegate_call_they_belong_to() {
        let text = StreamEvent::SubText { id: "call_0_0".into(), delta: "hi".into(), thinking: false };
        assert_eq!(
            serde_json::to_value(text).unwrap(),
            serde_json::json!({ "kind": "sub_text", "id": "call_0_0", "delta": "hi", "thinking": false })
        );
        let call = |parent: Option<&str>| StreamEvent::ToolCall {
            id: "call_1_0".into(),
            server_id: "builtin".into(),
            server_name: "Built-in".into(),
            tool: "read_file".into(),
            tool_name: "read_file".into(),
            arguments: serde_json::json!({}),
            approval_required: false,
            existing_bytes: None,
            link_target: None,
            script_run: None,
            via: parent.map(|_| "Reader".to_string()),
            parent: parent.map(str::to_owned),
        };
        assert_eq!(serde_json::to_value(call(Some("call_0_0"))).unwrap()["parent"], "call_0_0");
        assert!(serde_json::to_value(call(None)).unwrap().get("parent").is_none());
    }

    /// A `length` stop short of the cap ran out of window (an 8K window, a
    /// 7.8K prompt and Max Tokens at 32K stopped at 401 tokens); one at the
    /// cap, or with a count missing, is the Max Tokens limit.
    #[test]
    fn a_length_stop_short_of_the_cap_is_the_context_window() {
        assert_eq!(CutOff::of_length_stop(Some(401), Some(32768)), CutOff::Context);
        assert_eq!(CutOff::of_length_stop(Some(4096), Some(4096)), CutOff::MaxTokens);
        assert_eq!(CutOff::of_length_stop(None, Some(4096)), CutOff::MaxTokens);
        assert_eq!(CutOff::of_length_stop(Some(401), None), CutOff::MaxTokens);
    }

    /// The backend twin of the frontend's connect-window race: a cancel
    /// issued between `register()` returning and the provider task first
    /// awaiting `notified()` must be observed by that first poll. `cancel`
    /// uses `notify_one` (stores a permit) rather than `notify_waiters`
    /// (wakes only current waiters) for exactly this reason.
    #[tokio::test]
    async fn cancel_in_the_register_window_is_not_lost() {
        let reg = StreamRegistry::new();
        let cancel = reg.register("s1".into());
        reg.cancel("s1"); // lands before anyone awaits
        timeout(Duration::from_secs(1), cancel.notified())
            .await
            .expect("the stored permit must wake the first poll");
    }

    /// A stream-id collision overwrites the old handle — the old waiter
    /// must be cancelled at that moment, or it keeps running orphaned with
    /// no cancel handle pointing at it.
    #[tokio::test]
    async fn register_collision_cancels_the_previous_waiter() {
        let reg = StreamRegistry::new();
        let old = reg.register("dup".into());
        // Park interest the way a mid-stream provider task would — already
        // awaiting when the overwrite lands.
        let notified = old.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let _new = reg.register("dup".into());
        timeout(Duration::from_secs(1), notified)
            .await
            .expect("the overwritten waiter must be woken");
    }

    /// Collision variant of the register-window race above: the overwrite
    /// lands BEFORE the old task first awaits `notified()`. `notify_one`
    /// stores a permit the first poll consumes; with `notify_waiters` the
    /// wake would be lost and the orphaned task would run to completion
    /// with no cancel handle pointing at it.
    #[tokio::test]
    async fn register_collision_in_the_register_window_is_not_lost() {
        let reg = StreamRegistry::new();
        let old = reg.register("dup2".into());
        let _new = reg.register("dup2".into()); // collide before any await
        timeout(Duration::from_secs(1), old.notified())
            .await
            .expect("the stored permit must wake the first poll");
    }

    /// `finish_own()` retires the id. A cancel arriving after that (e.g. a Stop
    /// click racing the final Done) must find nothing — in particular it
    /// must not park a permit that a future stream reusing the id would
    /// consume as a phantom cancel.
    #[tokio::test]
    async fn cancel_after_finish_is_a_noop() {
        let reg = StreamRegistry::new();
        let n = reg.register("s2".into());
        reg.finish_own("s2", &n);
        reg.cancel("s2");
        let woke = timeout(Duration::from_millis(50), n.notified()).await;
        assert!(woke.is_err(), "no permit should exist after finish()");
    }

    /// The stream a collision replaced finishes after the newcomer has
    /// registered. Its `finish_own` must leave the newcomer's handle in
    /// place — Stop and the reload sweep still have to reach it — while the
    /// newcomer's own finish retires the id.
    #[tokio::test]
    async fn a_replaced_streams_finish_leaves_the_new_handle_alone() {
        let reg = StreamRegistry::new();
        let old = reg.register_chat("dup3".into());
        let new = reg.register_chat("dup3".into());
        reg.finish_own("dup3", &old);
        reg.cancel("dup3");
        timeout(Duration::from_secs(1), new.notified())
            .await
            .expect("the newer stream must still be cancellable");

        let newer = reg.register_chat("dup4".into());
        reg.finish_own("dup4", &old);
        assert_eq!(reg.cancel_chats(), 1, "still in the reload sweep");
        assert!(timeout(Duration::from_millis(50), newer.notified()).await.is_ok());

        let own = reg.register_chat("dup5".into());
        reg.finish_own("dup5", &own);
        reg.cancel("dup5");
        let woke = timeout(Duration::from_millis(50), own.notified()).await;
        assert!(woke.is_err(), "its own finish retires the id");
        assert_eq!(reg.cancel_chats(), 0);
    }

    /// After a reload the chat streams are stopped; a model pull running
    /// through the same registry is not a chat and carries on.
    #[tokio::test]
    async fn cancel_chats_stops_chat_streams_only() {
        use std::time::Duration;
        use tokio::time::timeout;
        let reg = StreamRegistry::new();
        let chat = reg.register_chat("chat-stream".into());
        let pull = reg.register("model-pull".into());
        assert_eq!(reg.cancel_chats(), 1);
        assert!(timeout(Duration::from_millis(50), chat.notified()).await.is_ok());
        assert!(timeout(Duration::from_millis(50), pull.notified()).await.is_err());
        assert_eq!(reg.cancel_chats(), 0, "a cancelled stream is forgotten");
    }

    /// Internet cutoff stops the rest too, but pauses a download that can be:
    /// cancelled, it lost what it had fetched.
    #[tokio::test]
    async fn stop_all_pauses_a_download_and_cancels_the_rest() {
        use std::time::Duration;
        use tokio::time::timeout;
        let reg = StreamRegistry::new();
        let chat = reg.register_chat("chat-stream".into());
        let install = reg.register("engine-install".into());
        let pull = reg.register("model-pull".into());
        let pause = reg.register(pause_id("model-pull"));
        reg.stop_all();
        for stopped in [chat, install, pause] {
            assert!(timeout(Duration::from_millis(50), stopped.notified()).await.is_ok());
        }
        assert!(timeout(Duration::from_millis(50), pull.notified()).await.is_err());
    }

    /// A registered approval receives exactly the decision delivered to
    /// its (stream, call) pair, and a second delivery finds nothing.
    #[tokio::test]
    async fn approval_resolves_once_by_stream_and_call() {
        let reg = ApprovalRegistry::new();
        let rx = reg.register("s1", "call_0");
        assert!(!reg.resolve("s1", "call_9", ApprovalDecision::Deny), "wrong call id");
        assert!(!reg.resolve("s2", "call_0", ApprovalDecision::Deny), "wrong stream id");
        assert!(reg.resolve("s1", "call_0", ApprovalDecision::AllowAlways));
        assert_eq!(rx.await.unwrap(), ApprovalDecision::AllowAlways);
        assert!(!reg.resolve("s1", "call_0", ApprovalDecision::AllowOnce), "already delivered");
    }

    /// `forget` (the cancel / timeout path) drops the sender so a late
    /// answer from the UI is a no-op rather than a leak.
    #[tokio::test]
    async fn forgotten_approval_rejects_late_answers() {
        let reg = ApprovalRegistry::new();
        let rx = reg.register("s1", "c");
        reg.forget("s1", "c");
        assert!(!reg.resolve("s1", "c", ApprovalDecision::AllowOnce));
        assert!(rx.await.is_err(), "receiver sees the sender gone");
    }

    /// Grants are per chat, per folder, per server and per tool — one chat
    /// saying "always" must not speak for another, an answer about one
    /// folder must not cover the next, allowing `edit_file` must not allow
    /// `write_file`, and allowing the built-in `write_file` must not allow
    /// an MCP server's tool of the same name.
    #[test]
    fn grants_are_scoped_to_one_session_folder_server_and_tool() {
        let reg = ApprovalRegistry::new();
        let (builtin, ws) = ("__builtin__", r"C:\code\app");
        assert!(!reg.granted("chat-1", ws, builtin, "write_file"));
        reg.grant("chat-1", ws, builtin, "write_file");
        assert!(reg.granted("chat-1", ws, builtin, "write_file"));
        assert!(!reg.granted("chat-2", ws, builtin, "write_file"), "leaked across chats");
        assert!(
            !reg.granted("chat-1", r"C:\code\other", builtin, "write_file"),
            "leaked across folders"
        );
        assert!(!reg.granted("chat-1", ws, builtin, "edit_file"), "leaked across tools");
        assert!(
            !reg.granted("chat-1", ws, "filesystem-mcp", "write_file"),
            "leaked to an MCP tool with the same name"
        );
    }

    #[test]
    fn revoking_a_session_drops_only_its_grants() {
        let reg = ApprovalRegistry::new();
        reg.grant("chat-1", "ws", "__builtin__", "write_file");
        reg.grant("chat-1", "ws", "__builtin__", "delete_file");
        reg.grant("chat-10", "ws", "__builtin__", "write_file");
        reg.revoke_session("chat-1");
        assert!(!reg.granted("chat-1", "ws", "__builtin__", "write_file"));
        assert!(!reg.granted("chat-1", "ws", "__builtin__", "delete_file"));
        // A chat whose id merely starts with the revoked one keeps its own.
        assert!(reg.granted("chat-10", "ws", "__builtin__", "write_file"));
        reg.revoke_all();
        assert!(!reg.granted("chat-10", "ws", "__builtin__", "write_file"));
    }

    /// A question gets exactly the answer sent for its (stream, call) pair,
    /// once, and an approval answer can't reach it — nor the other way round.
    #[tokio::test]
    async fn a_question_is_answered_once_by_stream_and_call() {
        let reg = ApprovalRegistry::new();
        let rx = reg.ask("s1", "call_0");
        assert!(!reg.resolve("s1", "call_0", ApprovalDecision::AllowOnce), "not an approval");
        assert!(!reg.answer("s2", "call_0", "x".into()), "wrong stream id");
        assert!(reg.answer("s1", "call_0", "Blue".into()));
        assert_eq!(rx.await.unwrap(), "Blue");
        assert!(!reg.answer("s1", "call_0", "Red".into()), "already answered");

        let rx = reg.ask("s1", "call_1");
        reg.forget_question("s1", "call_1");
        assert!(!reg.answer("s1", "call_1", "late".into()));
        assert!(rx.await.is_err(), "receiver sees the sender gone");
    }

    #[test]
    fn approval_decision_wire_form_is_snake_case() {
        let d: ApprovalDecision = serde_json::from_str("\"allow_always\"").unwrap();
        assert_eq!(d, ApprovalDecision::AllowAlways);
        assert!(serde_json::from_str::<ApprovalDecision>("\"maybe\"").is_err());
    }
}
