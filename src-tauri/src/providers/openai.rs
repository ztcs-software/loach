use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::select;

use super::{ChatRequest, GenerationParams, ModelInfo};
use crate::db::Database;
use crate::mcp::McpToolDef;
use crate::sse::{find_frame_end, frame_lines};
use crate::stream::{emit_text, event_channel, CutOff, StreamEvent, StreamRegistry, SubTextTo};

/// Per-frame ceiling on the SSE buffer between blank-line delimiters. Mirrors
/// `providers::ollama::MAX_LINE_BYTES`. A reasonable OpenAI chunk is sub-KB;
/// 1 MiB is generous while still catching a stream that never delivers a
/// frame separator (broken proxy, HTML error page mid-stream, etc.).
const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Wall-clock ceiling for `list_models`. The shared `reqwest::Client` has
/// no default timeout (the chat-stream path needs unbounded time for long
/// generations), so admin calls supply their own. 30 s is well above any
/// healthy /models response.
const ADMIN_TIMEOUT: Duration = Duration::from_secs(30);

/// Ceiling on the number of parallel tool-call slots a single streamed turn
/// may allocate. The OpenAI wire protocol indexes parallel calls from 0; a
/// real turn issues a handful. The `index` is taken verbatim from the
/// (untrusted) server, and a single delta carrying e.g. `index: 2_000_000_000`
/// would otherwise drive `accum.resize_with(idx + 1, …)` into a multi-GB
/// allocation that aborts the whole process. Cap it so one hostile or buggy
/// frame can't turn into an OOM.
const MAX_TOOL_CALLS: usize = 256;

/// Ceiling on the total bytes accumulated into streamed tool-call names +
/// arguments across all slots in a turn. OpenAI streams the JSON arguments
/// string in deltas we concatenate; the per-frame `MAX_FRAME_BYTES` guard
/// resets every time a delimiter drains the buffer, so a server emitting an
/// unbounded run of small, well-formed frames could grow `accum` without
/// limit. 4 MiB is far above any realistic tool-call payload while keeping
/// the accumulation bounded.
const MAX_TOOL_CALL_BYTES: usize = 4 * 1024 * 1024;

/// How long a reply may run on past its `finish_reason` for the `usage`
/// frame, which `include_usage` servers send after the finish chunk and
/// before `[DONE]`. Only a server that skips `[DONE]` *and* holds the
/// connection open waits this out; the rest end on `[DONE]` or the close.
const USAGE_GRACE: Duration = Duration::from_secs(2);

/// Which server is on the other end of the wire, for what it adds to the
/// OpenAI protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    /// Any OpenAI-compatible server: the fields OpenAI documents, nothing else.
    Generic,
    /// The built-in engine (Lemonade over llama.cpp): it takes llama.cpp's
    /// sampling fields (`top_k`, `min_p`, `repeat_penalty`; Phase 0 saw
    /// them reach the slot), `enable_thinking`, reports `timings` on the
    /// last chunk, and answers with error codes of its own.
    Lemonade,
}

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Vec<OpenAIModel>,
}

#[derive(Debug, Deserialize)]
struct OpenAIModel {
    id: String,
}

/// The models at `base_url`'s `/models`, labelled as connection
/// `provider`'s. `key` is the connection's stored key, or one the user just
/// typed and hasn't saved (`commands::provider_test`) — so a failed check
/// never replaces a working stored key.
pub async fn list_models(http: &Client, base_url: &str, key: Option<&str>, provider: &str) -> Result<Vec<ModelInfo>> {
    // Same defense-in-depth SSRF gate the chat-stream path uses. The
    // listing endpoint auto-fires from `modelsStore.refresh()` for every
    // connection — without this guard, a corrupted row or a malicious
    // snapshot import could land a request on a cloud-metadata service on
    // every refresh.
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let http = super::http_for(http, base_url);
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let mut req = http.get(url).timeout(ADMIN_TIMEOUT);
    // Gate the bearer on transport safety exactly as the chat-stream path
    // does (`is_safe_for_bearer`): attach the key only over https or
    // http-to-loopback. Without this, pointing the OpenAI-compatible
    // provider at an `http://` LAN host — or a corrupted / imported
    // base URL — would ship the key in cleartext on every
    // model-list refresh, the exact leak the chat path already prevents.
    let mut withheld = false;
    if let Some(key) = key.map(str::trim) {
        if !key.is_empty() {
            if is_safe_for_bearer(base_url) {
                req = req.bearer_auth(key);
            } else {
                withheld = true;
            }
        }
    }
    let resp = super::send(base_url, req)
        .await?
        .error_for_status()
        .map_err(|e| match (withheld_key_note(e.status(), withheld), missing_key_note(e.status(), key)) {
            ("", "") => anyhow::Error::from(e),
            (withheld, missing) => anyhow!("{e}{withheld}{missing}"),
        })?;
    let body: ModelsResponse = resp.json().await?;
    Ok(body
        .data
        .into_iter()
        .map(|m| ModelInfo {
            id: m.id.clone(),
            label: m.id,
            provider: provider.to_string(),
            family: None,
            size: None,
            capabilities: None,
            quantization: None,
            context_max: None,
            checkpoint: None,
        })
        .collect())
}

#[derive(Debug, Deserialize)]
struct Choice {
    #[serde(default)]
    delta: Option<DeltaMsg>,
    /// Present on the terminator frame for compat servers that omit the
    /// trailing `data: [DONE]` marker (Azure, some Ollama-OpenAI proxies).
    /// Any non-null `finish_reason` ends the reply — after at most
    /// `USAGE_GRACE` more for the usage frame — so the chat doesn't hang
    /// waiting for a [DONE] that never arrives. `"error"` (OpenRouter) ends
    /// it as an error.
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DeltaMsg {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    reasoning_content: Option<String>,
    /// The same thing under the name Ollama's `/v1`, OpenRouter and newer
    /// vLLM use. Read only when `reasoning_content` is absent or empty, so a server
    /// sending both doesn't show its reasoning twice.
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default, deserialize_with = "super::null_as_empty")]
    tool_calls: Vec<DeltaToolCall>,
}

#[derive(Debug, Deserialize)]
struct DeltaToolCall {
    /// SSE deltas carry a stable index for the tool call slot so multi-tool
    /// turns assemble correctly even when their fields stream out of order.
    #[serde(default)]
    index: Option<u32>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    function: Option<DeltaToolFn>,
    /// Provider data that must go back with the call. Gemini's
    /// compatibility layer puts a thought signature here
    /// (`extra_content.google.thought_signature`, on the first call of a
    /// batch); Gemini 3 and later refuse the next round (400) when a call of
    /// the current turn comes back without it.
    #[serde(default)]
    extra_content: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct DeltaToolFn {
    #[serde(default)]
    name: Option<String>,
    /// OpenAI streams the JSON arguments string in deltas — we concatenate
    /// before parsing.
    #[serde(default)]
    arguments: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SseChunk {
    #[serde(default, deserialize_with = "super::null_as_empty")]
    choices: Vec<Choice>,
    /// Some servers emit a final, choices-empty chunk that carries
    /// `usage: { completion_tokens, prompt_tokens, total_tokens }`. When
    /// it shows up we use it for the metrics footer instead of the
    /// per-chunk fallback counter — that one increments once per
    /// non-empty delta, which biases TPS low for servers that batch
    /// multiple tokens per chunk.
    #[serde(default)]
    usage: Option<Usage>,
    /// A failure mid-reply. vLLM, llama-server and Ollama's compat endpoint
    /// send it as a `data: {"error":{…}}` frame of its own; OpenRouter next
    /// to a `finish_reason: "error"`. Read as an empty chunk, the cut-off
    /// reply ended as a normal completion.
    #[serde(default)]
    error: Option<Value>,
    /// llama.cpp's own count of the reply (Lemonade passes it through on
    /// the last chunk): tokens generated and the time it took, which makes
    /// a truer rate than the wall clock, model load and prompt included.
    #[serde(default)]
    timings: Option<Timings>,
}

#[derive(Debug, Deserialize, Clone, Copy, Default, PartialEq)]
struct Timings {
    #[serde(default)]
    predicted_n: Option<u64>,
    #[serde(default)]
    predicted_ms: Option<f64>,
}

#[derive(Debug, Deserialize, Clone, Copy)]
struct Usage {
    #[serde(default)]
    completion_tokens: Option<u32>,
}

/// The text of a mid-stream `error`: its `message` when it's the usual
/// object, the string itself when a server sends just that, else the JSON.
fn stream_error_message(err: &Value) -> String {
    err.get("message")
        .unwrap_or(err)
        .as_str()
        .map_or_else(|| err.to_string(), str::to_owned)
}

/// Accumulated tool call across a single turn — `name` and `arguments` may
/// arrive in pieces over many SSE frames. We close over them with the
/// `index` from the delta.
#[derive(Debug, Clone)]
struct AccumTool {
    id: Option<String>,
    name: String,
    arguments: String,
    /// The call's `extra_content` as the server sent it (`DeltaToolCall`).
    extra_content: Option<Value>,
}

/// The conversation as `/chat/completions` takes it. `structured`: the
/// request offers tools, so an earlier reply's calls go back as tool turns
/// rather than text (`agent::history`).
fn build_messages(req: &ChatRequest, structured: bool) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    if let Some(sys) = req.system_prompt.as_deref() {
        if !sys.is_empty() {
            out.push(json!({ "role": "system", "content": sys }));
        }
    }
    // Strict servers want turns that alternate, and assistant turns with
    // something in them: the Gemma and older Mistral chat templates
    // llama.cpp, LM Studio and vLLM run raise "Conversation roles must
    // alternate", and some gateways 400 on an empty string. The history
    // can hold both — a cancelled or failed send leaves a user turn with no
    // reply, a Stop before the first token an empty one — and then every
    // later send in the chat failed. So empty assistant turns are dropped
    // and a run of turns in one role becomes one turn. (Ollama's own API
    // takes either shape; this is only the OpenAI-compatible path.) An
    // earlier reply's tool turns sit between, as they are.
    enum Turn<'a> {
        /// Role, text, images, and an earlier reply's reasoning.
        Plain(&'a str, String, Vec<&'a str>, String),
        Tool(Value),
    }
    let mut turns: Vec<Turn> = Vec::new();
    for m in &req.messages {
        let role = match m.role.as_str() {
            "assistant" => "assistant",
            "system" => "system",
            _ => "user",
        };
        let mut replayed = crate::agent::replay(&OpenAiShape, m, structured);
        // On the turn that made the calls when there is one, else on the text.
        let mut reasoning = m.thinking.clone().unwrap_or_default();
        if let Some(calls) = replayed.turns.first_mut().filter(|_| !reasoning.is_empty()) {
            calls[REASONING] = Value::String(std::mem::take(&mut reasoning));
        }
        turns.extend(replayed.turns.into_iter().map(Turn::Tool));
        let content = replayed.text;
        if role == "assistant" && content.trim().is_empty() && m.images.is_empty() {
            continue;
        }
        let images = m.images.iter().map(String::as_str);
        match turns.last_mut() {
            Some(Turn::Plain(last, text, imgs, thought)) if *last == role && role != "system" => {
                if !content.is_empty() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str(&content);
                }
                imgs.extend(images);
                thought.push_str(&reasoning);
            }
            _ => {
                // A reply stopped after its tools ran and before a word of
                // answer: Mistral's templates skip tool turns when they check
                // that the roles alternate, saw two user turns in a row and
                // refused every later message in the chat.
                if role == "user" && matches!(turns.last(), Some(Turn::Tool(_))) {
                    turns.push(Turn::Plain("assistant", NO_ANSWER.to_string(), Vec::new(), String::new()));
                }
                turns.push(Turn::Plain(role, content, images.collect(), reasoning));
            }
        }
    }
    for turn in turns {
        let (role, text, images, reasoning) = match turn {
            Turn::Tool(v) => {
                out.push(v);
                continue;
            }
            Turn::Plain(role, text, images, reasoning) => (role, text, images, reasoning),
        };
        let content: Value = if images.is_empty() {
            Value::String(text)
        } else {
            let mut parts: Vec<Value> = Vec::new();
            if !text.is_empty() {
                parts.push(json!({ "type": "text", "text": text }));
            }
            for img in images {
                let mime = sniff_image_mime(img);
                parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": format!("data:{mime};base64,{img}") }
                }));
            }
            Value::Array(parts)
        };
        let mut turn = json!({ "role": role, "content": content });
        if !reasoning.is_empty() {
            turn[REASONING] = Value::String(reasoning);
        }
        out.push(turn);
    }
    out
}

/// Stands in for the answer of an earlier reply that ended after its tool
/// calls without one.
const NO_ANSWER: &str = "[This reply ended here, before an answer.]";

/// The round limit's note (`agent::last_round_note`) as this wire sends it:
/// at the end of the last tool result, not as a user turn after it, which the
/// templates [`NO_ANSWER`] is for refuse as well.
fn note_in_last_result(messages: &mut Vec<Value>) {
    let [.., result, note] = messages.as_mut_slice() else { return };
    if result["role"] != "tool" || note["role"] != "user" {
        return;
    }
    if let (Some(text), Some(note)) = (result["content"].as_str(), note["content"].as_str()) {
        result["content"] = json!(format!("{text}\n\n{note}"));
        messages.pop();
    }
}

/// The field a reply's reasoning goes back in. DeepSeek's thinking models
/// refuse a request with tools when any earlier assistant turn is missing
/// it, and Kimi's one whose tool calls are: the reply's next round failed
/// with HTTP 400, and so did every later message in the chat.
const REASONING: &str = "reasoning_content";

/// `messages`, which carry reasoning where there is any, as they go out.
/// Only a server that asked for it (`wanted`) gets it, since others may
/// refuse a field they don't know. It wants one on every assistant turn, so
/// a turn without (another model's reply, a stopped one) says so.
fn with_reasoning(messages: &[Value], wanted: bool) -> Vec<Value> {
    let mut out = messages.to_vec();
    for turn in out.iter_mut().filter(|m| m["role"] == "assistant") {
        if !wanted {
            turn.as_object_mut().map(|t| t.remove(REASONING));
        } else if turn[REASONING].is_null() {
            turn[REASONING] = json!("(not kept)");
        }
    }
    out
}

enum TurnOutcome {
    Done,
    Tools(Vec<AccumTool>),
}

#[allow(clippy::too_many_arguments)]
pub async fn chat_stream(
    app: AppHandle,
    http: Client,
    registry: StreamRegistry,
    db: Arc<Database>,
    cancel: Arc<tokio::sync::Notify>,
    approvals: crate::stream::ApprovalRegistry,
    req: ChatRequest,
    dialect: Dialect,
) -> Result<()> {
    // Cancel Notify is registered upstream in `commands::chat_stream`.
    // See the matching note in providers/ollama.rs::chat_stream.
    let channel = event_channel(&req.stream_id);
    let http = super::http_for(&http, &req.base_url);
    let tool_ctx = super::ToolCallCtx {
        app: &app,
        channel: &channel,
        db: db.as_ref(),
        cancel: cancel.as_ref(),
        approvals: &approvals,
        stream_id: &req.stream_id,
        session_id: req.session_id.as_deref(),
        workspace_root: req.workspace_root.as_deref(),
        approval_wait_ms: Default::default(),
        via: None,
        parent: None,
        skills: None,
        unattended: req.unattended,
    };

    // Defense-in-depth SSRF guard. The shared HTTP client is intentionally
    // *not* DNS-pinned the way MCP's per-server clients are — hosted
    // providers and LAN llama-servers are both legitimate destinations.
    // The narrow thing we reject is link-local, because that range hosts
    // cloud-metadata services (AWS / GCP / Azure / DigitalOcean / Oracle
    // all live at 169.254.169.254) and no realistic LLM endpoint is
    // there.
    match super::screen_host(&req.base_url, &cancel).await {
        Some(Ok(())) => {}
        Some(Err(e)) => {
            let _ = app.emit(&channel, StreamEvent::Error { message: e });
            registry.finish_own(&req.stream_id, &cancel);
            return Ok(());
        }
        None => {
            let _ = app.emit(&channel, StreamEvent::Cancelled);
            registry.finish_own(&req.stream_id, &cancel);
            return Ok(());
        }
    }
    if dialect != Dialect::Lemonade {
        if let Err(e) = super::ollama::refuse_cloud_model(&http, &req.base_url, &req.model).await {
            let _ = app.emit(&channel, StreamEvent::Error { message: e });
            registry.finish_own(&req.stream_id, &cancel);
            return Ok(());
        }
    }

    let tools_json = tools_json(&req.tools);

    // The connection's key, read ONCE for the whole stream by
    // `commands::chat_stream` (off the runtime: a blocking OS-keyring call).
    // The key can't legitimately change mid-conversation, so a single read
    // is correct and keeps that blocking call off the per-turn TTFT path.
    let api_key = req.api_key.clone();

    let messages = build_messages(&req, tools_json.is_some());
    let budget = budget(&req, tools_json.as_ref());
    let mut wire = OpenAiWire {
        app: &app,
        http: &http,
        req: &req,
        channel: channel.clone(),
        stream_id: req.stream_id.clone(),
        cancel: &cancel,
        registry: &registry,
        text_to: None,
        api_key,
        params: req.params.clone(),
        tools_json,
        refused: Vec::new(),
        total_tokens: 0,
        reported_tokens: None,
        timed: (0, 0.0),
        turn: 0,
        dialect,
    };
    let rounds = crate::agent::Rounds::new(req.max_tool_rounds);
    crate::agent::run(
        &mut wire,
        messages,
        crate::agent::Run {
            app: &app,
            channel: &channel,
            registry: &registry,
            cancel: &cancel,
            stream_id: &req.stream_id,
            tools: &req.tools,
            tool_ctx: &tool_ctx,
            rounds: &rounds,
            budget,
            delegation: req.delegation.as_deref(),
            user_delegation: req.delegate_first.as_ref(),
        },
    )
    .await
}

/// Have the server read `req`'s prompt without answering it (one token, not
/// kept), so it's in its cache for the send that follows. The same body as a
/// reply's first round, or the cache wouldn't match.
pub async fn prime(http: &Client, req: &ChatRequest, dialect: Dialect) -> Result<()> {
    let tools_json = tools_json(&req.tools);
    let mut messages = build_messages(req, tools_json.is_some());
    crate::agent::fit(&mut messages, budget(req, tools_json.as_ref()));
    let mut body = request_body(&req.model, &with_reasoning(&messages, false), &req.params, tools_json.as_ref(), false, dialect);
    body["max_tokens"] = json!(1);
    super::http_for(http, &req.base_url)
        .post(format!("{}/chat/completions", req.base_url))
        .bearer_auth(req.api_key.as_deref().unwrap_or_default())
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    Ok(())
}

/// Tokens the conversation may take of the model's window.
fn budget(req: &ChatRequest, tools_json: Option<&Value>) -> crate::agent::Budget {
    crate::agent::Budget::new(
        req.params.num_ctx,
        req.params.max_tokens,
        tools_json.map_or(0, |t| t.to_string().chars().count()),
    )
}

/// The tool definitions as `/chat/completions` takes them; `None` for none.
fn tools_json(tools: &[McpToolDef]) -> Option<Value> {
    (!tools.is_empty()).then(|| json!(tools.iter().map(openai_tool_def).collect::<Vec<_>>()))
}

/// One reply's connection to `/chat/completions`, round after round — or a
/// sub-agent's (`fork`).
struct OpenAiWire<'a> {
    app: &'a AppHandle,
    http: &'a Client,
    req: &'a ChatRequest,
    /// Where its events go: the chat's channel, or a sub-agent's, which
    /// nobody listens on.
    channel: String,
    stream_id: String,
    cancel: &'a Arc<tokio::sync::Notify>,
    registry: &'a StreamRegistry,
    /// A sub-agent's: where its text goes instead (`Fork::text_to`).
    text_to: Option<SubTextTo>,
    api_key: Option<String>,
    /// The settings it sends: the reply's, or a sub-agent's own.
    params: GenerationParams,
    tools_json: Option<Value>,
    /// Request fields the server refused earlier in this stream (see
    /// `refused_field`), or asked for ([`REASONING`]), re-applied to every
    /// later round's body so each round doesn't pay the same rejected
    /// round-trip.
    refused: Vec<String>,
    /// Content chunks streamed, the fallback token count.
    total_tokens: u32,
    /// Authoritative token count from `usage.completion_tokens` if the
    /// server volunteered it, kept across rounds (the chunk count is the
    /// fallback when usage never arrives — e.g. older Ollama compat shims
    /// that ignore `stream_options.include_usage`).
    reported_tokens: Option<u32>,
    /// Tokens and milliseconds of generation the server's `timings` reported
    /// over the reply's rounds (Lemonade's llama.cpp); `0` when none did.
    timed: (u64, f64),
    /// Rounds run so far, for the ids of calls that came without one.
    turn: u32,
    dialect: Dialect,
}

/// The `/chat/completions` body for one round: the conversation, the tools
/// (none to call on the `last` round), and the sampling settings the
/// dialect takes.
fn request_body(model: &str, messages: &[Value], p: &GenerationParams, tools: Option<&Value>, last: bool, dialect: Dialect) -> Value {
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": true,
        // Opt into the `usage` frame in streaming responses. Servers
        // that don't recognise this option (most pre-2024 compat
        // shims) silently ignore it; the ones that do return a
        // trailing choices-empty chunk with completion_tokens.
        "stream_options": { "include_usage": true },
    });
    if let Some(v) = p.temperature {
        body["temperature"] = json!(v);
    }
    if let Some(v) = p.top_p {
        body["top_p"] = json!(v);
    }
    if let Some(v) = p.max_tokens {
        body["max_tokens"] = json!(v);
    }
    if let Some(v) = p.frequency_penalty {
        body["frequency_penalty"] = json!(v);
    }
    if let Some(v) = p.presence_penalty {
        body["presence_penalty"] = json!(v);
    }
    if let Some(v) = p.seed {
        body["seed"] = json!(v);
    }
    if dialect == Dialect::Lemonade {
        if let Some(v) = p.top_k {
            body["top_k"] = json!(v);
        }
        if let Some(v) = p.min_p {
            body["min_p"] = json!(v);
        }
        if let Some(v) = p.repeat_penalty {
            body["repeat_penalty"] = json!(v);
        }
        // Set only for a model that can think (the frontend leaves `think`
        // out for the rest); `false` turns its reasoning off.
        if let Some(v) = p.think {
            body["enable_thinking"] = json!(v);
        }
        // The context size isn't a request field here: it's how the model
        // was loaded (`Engine::ensure_loaded`). GPU layers aren't offered.
    }
    if let Some(tools) = tools {
        body["tools"] = tools.clone();
        // The last round may not call them, so a model still reaching
        // for tools answers with what it has — rather than asking for
        // calls that would run (and be approved) with nothing left to
        // read them. The tools stay declared: strict servers reject
        // tool-call history without them.
        if last {
            body["tool_choice"] = json!("none");
        }
    }
    body
}

impl crate::agent::Wire for OpenAiWire<'_> {
    async fn round(&mut self, messages: &[Value], last: bool) -> Result<Option<crate::agent::Round>> {
        let mut sent = with_reasoning(messages, self.refused.iter().any(|f| f == REASONING));
        note_in_last_result(&mut sent);
        let mut body = request_body(&self.req.model, &sent, &self.params, self.tools_json.as_ref(), last, self.dialect);
        for field in &self.refused {
            apply_refusal(&mut body, field);
        }

        let mut text = String::new();
        let mut reasoning = String::new();
        let mut cut_off: Option<CutOff> = None;
        let outcome = run_one_turn(
            self.app,
            self.http,
            &self.req.base_url,
            &self.channel,
            self.text_to.as_ref(),
            self.cancel,
            self.api_key.as_deref(),
            messages,
            body,
            &mut self.refused,
            &mut self.total_tokens,
            &mut self.reported_tokens,
            &mut self.timed,
            &mut text,
            &mut reasoning,
            &mut cut_off,
            &self.stream_id,
            self.registry,
            self.dialect,
        )
        .await?;
        let turn = self.turn;
        self.turn += 1;
        Ok(outcome.map(|outcome| {
            let calls: Vec<crate::agent::ToolRequest> = match outcome {
                TurnOutcome::Done => return crate::agent::Round { text, end: crate::agent::RoundEnd::Done(cut_off), raw: None },
                TurnOutcome::Tools(calls) => calls
                    .into_iter()
                    .enumerate()
                    .map(|(idx, c)| crate::agent::ToolRequest {
                        arguments: parse_args(&c.arguments),
                        wire_id: wire_call_id(c.id.as_deref(), turn, idx),
                        // As the model wrote them, unless that's no JSON
                        // object: vLLM and llama.cpp parse the history's
                        // arguments, and refused the whole next round.
                        wire_arguments: Value::String(if is_json_object(&c.arguments) { c.arguments } else { "{}".into() }),
                        wire_extra: c.extra_content,
                        name: c.name,
                    })
                    .collect(),
            };
            let raw = (!reasoning.is_empty()).then(|| {
                let mut turn = crate::agent::Shape::assistant_turn(&OpenAiShape, &text, &calls);
                turn[REASONING] = Value::String(reasoning);
                turn
            });
            crate::agent::Round { text, end: crate::agent::RoundEnd::Tools(calls), raw }
        }))
    }

    fn emit_metrics(&self, app: &AppHandle, channel: &str, start: Instant, waited: Duration) {
        // llama.cpp's own timings when the server passed them on: tokens and
        // pure generation time, so the rate leaves out the model load, the
        // prompt and the tool calls between rounds.
        if self.timed.0 > 0 && self.timed.1 > 0.0 {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let _ = app.emit(
                channel,
                StreamEvent::Metrics {
                    tokens: u32::try_from(self.timed.0).unwrap_or(u32::MAX),
                    elapsed_ms,
                    tokens_per_second: self.timed.0 as f64 * 1000.0 / self.timed.1,
                },
            );
            return;
        }
        // Prefer the provider's authoritative count when it sent one; fall
        // back to the chunk count for compat shims that don't honour
        // `include_usage`.
        emit_metrics(app, channel, self.reported_tokens.unwrap_or(self.total_tokens), start, waited);
    }

    fn fork(&self, f: crate::agent::Fork<'_>) -> Self {
        OpenAiWire {
            app: self.app,
            http: self.http,
            req: self.req,
            channel: f.channel,
            stream_id: f.stream_id,
            cancel: self.cancel,
            registry: self.registry,
            text_to: Some(f.text_to),
            api_key: self.api_key.clone(),
            params: f.params,
            tools_json: tools_json(f.tools),
            // What the server refused for this reply, it refuses for the
            // sub-agent too.
            refused: self.refused.clone(),
            total_tokens: 0,
            reported_tokens: None,
            timed: (0, 0.0),
            turn: 0,
            dialect: self.dialect,
        }
    }

    fn absorb(&mut self, sub: Self) {
        // Summed as a round of this wire's own would be.
        self.total_tokens = self.total_tokens.saturating_add(sub.total_tokens);
        self.timed = (self.timed.0 + sub.timed.0, self.timed.1 + sub.timed.1);
        if let Some(n) = sub.reported_tokens {
            self.reported_tokens = Some(self.reported_tokens.unwrap_or(0).saturating_add(n));
        }
    }
}

impl crate::agent::Shape for OpenAiWire<'_> {
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        OpenAiShape.assistant_turn(text, calls)
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        OpenAiShape.tool_turn(call, content)
    }

    fn wire_arguments(&self, arguments: &Value) -> Value {
        OpenAiShape.wire_arguments(arguments)
    }
}

/// How `/chat/completions` takes tool calls and their results in the
/// history.
struct OpenAiShape;

impl crate::agent::Shape for OpenAiShape {
    /// OpenAI requires the `tool_calls` array (with `id` and the `function`
    /// object) and a `content` field: whatever the model said before
    /// reaching for the tools, or `null` when it said nothing — strict
    /// gateways (Azure, some local OpenAI-compat proxies) 400 on an empty
    /// string there.
    ///
    /// A call's `extra_content` goes back as the server sent it.
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        json!({
            "role": "assistant",
            "content": if text.is_empty() { Value::Null } else { json!(text) },
            "tool_calls": calls
                .iter()
                .map(|c| {
                    let mut call = json!({
                        "id": c.wire_id,
                        "type": "function",
                        "function": { "name": c.name, "arguments": c.wire_arguments },
                    });
                    if let Some(extra) = &c.wire_extra {
                        call["extra_content"] = extra.clone();
                    }
                    call
                })
                .collect::<Vec<_>>(),
        })
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        json!({ "role": "tool", "tool_call_id": call.wire_id, "content": content })
    }

    /// The protocol sends arguments as a JSON string.
    fn wire_arguments(&self, arguments: &Value) -> Value {
        Value::String(if arguments.is_null() { "{}".to_string() } else { arguments.to_string() })
    }
}

/// Request fields a 400 may name that are safe to adjust and resend: ones
/// Loach sets on its own, never the conversation or the tools.
const ADJUSTABLE_FIELDS: &[&str] = &[
    "stream_options",
    "max_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "seed",
];

/// Which field a 400 body refuses, if it's one in `body` that
/// `apply_refusal` can adjust. OpenAI names it in `error.param`; other
/// servers only in the message, so that falls back to OpenAI's wording
/// ("Unsupported parameter: 'max_tokens' …") — plus any mention of
/// `stream_options`, the one strict gateways reject in their own words. Or
/// [`REASONING`], which isn't refused but missed: any mention means that,
/// as it's never sent unasked.
fn refused_field(body: &Value, error_text: &str) -> Option<String> {
    if error_text.contains(REASONING) {
        return Some(REASONING.to_string());
    }
    let param = serde_json::from_str::<Value>(error_text).ok().and_then(|v| {
        v.pointer("/error/param")
            .and_then(Value::as_str)
            .map(str::to_owned)
    });
    ADJUSTABLE_FIELDS
        .iter()
        .find(|&&field| {
            body.get(field).is_some()
                && match &param {
                    Some(p) => p == field,
                    None if field == "stream_options" => error_text.contains(field),
                    None => [
                        "Unsupported parameter: '",
                        "Unsupported value: '",
                        "Unrecognized request argument supplied: ",
                    ]
                    .iter()
                    .any(|lead| error_text.contains(&format!("{lead}{field}"))),
                }
        })
        .map(|field| field.to_string())
}

/// Drop `field` from the request, except `max_tokens`, whose cap moves to
/// `max_completion_tokens` — the name OpenAI's reasoning models take.
fn apply_refusal(body: &mut Value, field: &str) {
    let Some(obj) = body.as_object_mut() else {
        return;
    };
    let removed = obj.remove(field);
    if field == "max_tokens" {
        if let Some(cap) = removed {
            obj.insert("max_completion_tokens".into(), cap);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_one_turn(
    app: &AppHandle,
    http: &Client,
    base_url: &str,
    channel: &str,
    text_to: Option<&SubTextTo>,
    cancel: &Arc<tokio::sync::Notify>,
    api_key: Option<&str>,
    messages: &[Value],
    mut body: Value,
    refused: &mut Vec<String>,
    total_tokens: &mut u32,
    reported_tokens: &mut Option<u32>,
    timed: &mut (u64, f64),
    turn_text: &mut String,
    turn_reasoning: &mut String,
    cut_off: &mut Option<CutOff>,
    stream_id: &str,
    registry: &StreamRegistry,
    dialect: Dialect,
) -> Result<Option<TurnOutcome>> {
    // The Max Tokens cap this request goes out with (under either name), to
    // tell a `length` stop at it from one where the context window filled
    // first — llama.cpp-based servers report both the same way.
    let cap = body
        .get("max_tokens")
        .or_else(|| body.get("max_completion_tokens"))
        .and_then(Value::as_u64);
    // Completion tokens reported for THIS turn. Folded into the caller's
    // running `reported_tokens` once, at every exit path below, so a server
    // that re-reports cumulative usage per chunk can't inflate the total.
    let mut turn_tokens: Option<u32> = None;
    // `timings` reported for THIS turn, folded into `timed` once, as
    // `turn_tokens` is.
    let mut turn_timings: Option<Timings> = None;
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    // Built through a closure so the refused-field retry below can issue
    // another, identically-authenticated request without duplicating the
    // bearer logic.
    let build_req = |b: &Value| {
        let mut r = http.post(&url).json(b);
        if let Some(key) = api_key {
            if !key.is_empty() && is_safe_for_bearer(base_url) {
                r = r.bearer_auth(key);
            }
        }
        r
    };
    let http_req = build_req(&body);
    // Track whether we had a key but chose not to send it over cleartext
    // so we can fold that hint into a 401/403 response — without it, the
    // user sees "OpenAI HTTP 401: Unauthorized" and has no idea their key
    // was withheld for transport-safety reasons. Open OpenAI-compatible
    // servers (LM Studio, llama-server, vLLM) typically don't require auth,
    // so we keep firing the request unauthenticated; only the
    // genuinely-auth-required path benefits from the augmented message.
    let mut bearer_withheld = false;
    if let Some(key) = api_key {
        if !key.is_empty() && !is_safe_for_bearer(base_url) {
            bearer_withheld = true;
            tracing::warn!(
                "Refusing to send OpenAI bearer token over cleartext to {} — \
                 change the base URL to https:// or accept that requests will be unauthenticated.",
                base_url
            );
        }
    }

    // Race the request against a cancel, exactly as the byte pump below
    // does. Awaiting `send()` bare left Stop inert for the whole connect +
    // header window — which on a queued or cold-starting endpoint can run to
    // tens of seconds — so the UI showed a stopped stream while the server
    // kept generating. Dropping the future closes the connection.
    let sent = select! {
        biased;
        _ = cancel.notified() => {
            let _ = app.emit(channel, StreamEvent::Cancelled);
            registry.finish_own(stream_id, cancel);
            return Ok(None);
        }
        r = http_req.send() => r,
    };
    let mut resp = match sent {
        Ok(r) => r,
        Err(e) => {
            let _ = app.emit(
                channel,
                StreamEvent::Error {
                    message: request_failed(dialect, &e),
                },
            );
            registry.finish_own(stream_id, cancel);
            return Err(e.into());
        }
    };

    // A 400 that names a field Loach added on its own: `stream_options`
    // (opt-in usage telemetry strict gateways reject), or a sampling knob a
    // model refuses — OpenAI's o-series and GPT-5 reject `max_tokens` (they
    // take `max_completion_tokens`) and any non-default `temperature`. The
    // whole turn would otherwise fail over a field the user never set, so
    // adjust that one field and retry; each field once, recorded in `refused`
    // for the stream's later turns. Mirrors the Ollama path's `think` retry.
    // Metrics fall back to the chunk counter without `stream_options`.
    while resp.status() == reqwest::StatusCode::BAD_REQUEST {
        let text = redact_key(super::error_body(resp).await, api_key);
        let Some(field) = refused_field(&body, &text).filter(|f| !refused.contains(f)) else {
            // A 400 about something else. The body is already consumed, so
            // report it here rather than falling through to the block below.
            // The error says what the event does: a sub-agent's event goes
            // to a channel nothing listens on, and its `delegate` card shows
            // the error instead. (`text` has the key taken out.)
            let message = match dialect {
                Dialect::Lemonade => super::builtin::describe_error(&crate::engine::client::parse_api_error(400, &text)),
                Dialect::Generic => format!("OpenAI HTTP 400 Bad Request: {text}"),
            };
            let _ = app.emit(channel, StreamEvent::Error { message: message.clone() });
            registry.finish_own(stream_id, cancel);
            return Err(anyhow!(message));
        };
        if field == REASONING {
            tracing::warn!("server wants earlier reasoning back; retrying with it");
            body["messages"] = Value::Array(with_reasoning(messages, true));
        } else {
            tracing::warn!("server refused `{field}`; retrying without it");
            apply_refusal(&mut body, &field);
        }
        refused.push(field);
        let retried = select! {
            biased;
            _ = cancel.notified() => {
                let _ = app.emit(channel, StreamEvent::Cancelled);
                registry.finish_own(stream_id, cancel);
                return Ok(None);
            }
            r = build_req(&body).send() => r,
        };
        resp = match retried {
            Ok(r) => r,
            Err(e) => {
                let _ = app.emit(
                    channel,
                    StreamEvent::Error {
                        message: request_failed(dialect, &e),
                    },
                );
                registry.finish_own(stream_id, cancel);
                return Err(e.into());
            }
        };
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let text = redact_key(super::error_body(resp).await, api_key);
        // If the server rejected the request for auth reasons AND we
        // deliberately withheld the bearer because the base URL is cleartext
        // to a non-loopback host, surface the *why* — a bare "401" against
        // an OpenAI-compatible endpoint is otherwise indistinguishable from
        // a wrong key.
        let suffix = format!(
            "{}{}",
            withheld_key_note(Some(status), bearer_withheld),
            missing_key_note(Some(status), api_key)
        );
        let message = match dialect {
            Dialect::Lemonade => {
                super::builtin::describe_error(&crate::engine::client::parse_api_error(status.as_u16(), &text))
            }
            Dialect::Generic => format!("OpenAI HTTP {status}: {text}{suffix}"),
        };
        let _ = app.emit(channel, StreamEvent::Error { message: message.clone() });
        registry.finish_own(stream_id, cancel);
        return Err(anyhow!(message));
    }

    let mut byte_stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut scan_offset: usize = 0;
    let mut accum: Vec<AccumTool> = Vec::new();
    // Running total of bytes accumulated into streamed tool-call names +
    // arguments. Bounded by `MAX_TOOL_CALL_BYTES` in the loop so an untrusted
    // server can't grow `accum` without limit via a flood of small frames.
    let mut tool_call_bytes: usize = 0;
    // Set once a choice carries a `finish_reason`. The reply's content is
    // complete then, but the `usage` frame is still to come, so reading
    // goes on until `[DONE]`, the end of the stream, or `usage_deadline`.
    let mut finish_seen = false;
    // The finish was `length`. Which limit is settled once the turn ends,
    // when the `usage` frame that follows it has had its chance to arrive.
    let mut length_stop = false;
    let mut usage_deadline: Option<tokio::time::Instant> = None;
    // Whether any frame parsed. A web page in the server's place answers 200
    // and has none.
    let mut answered = false;

    loop {
        select! {
            biased;
            _ = cancel.notified() => {
                drop(byte_stream);
                let _ = app.emit(channel, StreamEvent::Cancelled);
                registry.finish_own(stream_id, cancel);
                return Ok(None);
            }
            _ = tokio::time::sleep_until(
                usage_deadline.unwrap_or_else(tokio::time::Instant::now)
            ), if usage_deadline.is_some() => {
                // Finished, but neither `[DONE]` nor the close followed —
                // same fold as the `finished` path below.
                if let Some(n) = turn_tokens {
                    *reported_tokens =
                        Some(reported_tokens.unwrap_or(0).saturating_add(n));
                }
                fold_timings(timed, turn_timings);
                *cut_off = length_stop.then(|| CutOff::of_length_stop(turn_tokens, cap));
                return Ok(Some(decide_outcome(accum, length_stop)));
            }
            maybe = byte_stream.next() => {
                match maybe {
                    Some(Ok(chunk)) => {
                        buf.extend_from_slice(&chunk);
                        if buf.len() > MAX_FRAME_BYTES && find_frame_end(&buf).is_none() {
                            let _ = app.emit(
                                channel,
                                StreamEvent::Error {
                                    message: format!(
                                        "stream exceeded {} bytes without a frame delimiter — aborting",
                                        MAX_FRAME_BYTES
                                    ),
                                },
                            );
                            registry.finish_own(stream_id, cancel);
                            return Err(anyhow!("openai stream frame too large"));
                        }

                        let mut pending_token = String::new();
                        let mut pending_think = String::new();
                        let mut finished = false;
                        let mut stream_error: Option<String> = None;
                        while let Some((rel_pos, sep_len)) =
                            find_frame_end(&buf[scan_offset..])
                        {
                            let pos = scan_offset + rel_pos;
                            let frame: Vec<u8> = buf.drain(..pos + sep_len).collect();
                            scan_offset = 0;
                            let text = String::from_utf8_lossy(
                                &frame[..frame.len() - sep_len],
                            )
                            .to_string();
                            for line in frame_lines(&text) {
                                let line = line.trim_start();
                                if !line.starts_with("data:") { continue; }
                                let data = line[5..].trim_start();
                                if data == "[DONE]" {
                                    finished = true;
                                    break;
                                }
                                let parsed = serde_json::from_str::<SseChunk>(data);
                                if let Err(e) = &parsed {
                                    // Don't drop malformed frames silently.
                                    // The Ollama pump logs its parse errors;
                                    // without the same here, a compat server
                                    // emitting a bad chunk was indistinguishable
                                    // from a model that just stopped talking.
                                    tracing::warn!(
                                        "OpenAI SSE: skipping unparseable frame ({e}): {}",
                                        data.chars().take(200).collect::<String>()
                                    );
                                }
                                if let Ok(parsed) = parsed {
                                    answered = true;
                                    if let Some(err) = parsed.error.as_ref() {
                                        stream_error = Some(stream_error_message(err));
                                        break;
                                    }
                                    // OpenAI (and most compat servers)
                                    // emit a final choices-empty frame
                                    // carrying `usage`. When we see it,
                                    // remember the authoritative
                                    // completion-tokens number — emitted
                                    // alongside metrics on Done so the
                                    // footer TPS isn't biased by our
                                    // per-chunk approximation.
                                    if let Some(t) = parsed.timings.filter(|t| t.predicted_n.is_some()) {
                                        turn_timings = Some(t);
                                    }
                                    if let Some(u) = parsed.usage {
                                        if let Some(n) = u.completion_tokens {
                                            // Snapshot THIS turn, overwriting
                                            // any earlier value from the same
                                            // response; the fold into
                                            // `reported_tokens` happens once,
                                            // when the turn ends.
                                            //
                                            // Adding here double-counted on
                                            // servers that stream a RUNNING
                                            // usage object across several
                                            // chunks (vLLM with
                                            // `continuous_usage_stats`, some
                                            // gateways), inflating the metrics
                                            // footer. The Ollama pump already
                                            // works this way.
                                            turn_tokens = Some(n);
                                        }
                                    }
                                    // Past the finish only `usage` still
                                    // counts: the reply's text and tool
                                    // calls are complete.
                                    if finish_seen { continue; }
                                    for c in parsed.choices {
                                        if let Some(d) = c.delta {
                                            let think = d
                                                .reasoning_content
                                                .filter(|t| !t.is_empty())
                                                .or(d.reasoning);
                                            if let Some(think) = think {
                                                if !think.is_empty() {
                                                    pending_think.push_str(&think);
                                                    turn_reasoning.push_str(&think);
                                                }
                                            }
                                            if let Some(delta) = d.content {
                                                if !delta.is_empty() {
                                                    *total_tokens += 1;
                                                    pending_token.push_str(&delta);
                                                    turn_text.push_str(&delta);
                                                }
                                            }
                                            for (pos, tc) in d.tool_calls.into_iter().enumerate() {
                                                // OpenAI's wire protocol
                                                // always includes the
                                                // index. A compat server
                                                // that omits it sends each
                                                // call whole, so its place
                                                // in this delta's list is
                                                // its slot — skipping them
                                                // dropped every call.
                                                let idx = tc.index.map_or(pos, |i| i as usize);
                                                // `index` is untrusted server
                                                // input — cap it so a single
                                                // frame can't drive `resize_with`
                                                // into a process-aborting OOM.
                                                if idx >= MAX_TOOL_CALLS {
                                                    tracing::warn!(
                                                        "openai stream: tool_call index {idx} exceeds \
                                                         the {MAX_TOOL_CALLS}-slot cap; skipping"
                                                    );
                                                    continue;
                                                }
                                                if accum.len() <= idx {
                                                    accum.resize_with(idx + 1, || AccumTool {
                                                        id: None,
                                                        name: String::new(),
                                                        arguments: String::new(),
                                                        extra_content: None,
                                                    });
                                                }
                                                let slot = &mut accum[idx];
                                                // An empty id in a later frame
                                                // mustn't wipe the real one.
                                                if let Some(id) = tc.id.filter(|id| !id.is_empty()) {
                                                    slot.id = Some(id);
                                                }
                                                // Kept whole, as it first came,
                                                // to go back unchanged.
                                                if slot.extra_content.is_none() {
                                                    if let Some(extra) = tc.extra_content.filter(|v| !v.is_null()) {
                                                        tool_call_bytes += extra.to_string().len();
                                                        slot.extra_content = Some(extra);
                                                    }
                                                }
                                                if let Some(f) = tc.function {
                                                    if let Some(n) = f.name {
                                                        tool_call_bytes += n.len();
                                                        slot.name.push_str(&n);
                                                    }
                                                    if let Some(a) = f.arguments {
                                                        tool_call_bytes += a.len();
                                                        slot.arguments.push_str(&a);
                                                    }
                                                }
                                                // Bound the total accumulated
                                                // tool-call payload across every
                                                // slot — the per-frame guard
                                                // doesn't catch a flood of small
                                                // well-formed frames. Abort the
                                                // turn the same way an oversized
                                                // frame does.
                                                if tool_call_bytes > MAX_TOOL_CALL_BYTES {
                                                    let _ = app.emit(
                                                        channel,
                                                        StreamEvent::Error {
                                                            message: format!(
                                                                "tool-call arguments exceeded {} bytes — aborting",
                                                                MAX_TOOL_CALL_BYTES
                                                            ),
                                                        },
                                                    );
                                                    registry.finish_own(stream_id, cancel);
                                                    return Err(anyhow!("openai tool-call payload too large"));
                                                }
                                            }
                                        }
                                        // Treat any non-null finish_reason
                                        // as EOS for compat servers that
                                        // skip the trailing [DONE] frame.
                                        // We still let the current chunk's
                                        // deltas accumulate (they may carry
                                        // the last tokens or tool-call
                                        // pieces). Reading goes on only for
                                        // the `usage` frame, which comes
                                        // after this one.
                                        // An empty one is no finish: some
                                        // gateways send `""` on every
                                        // chunk, and the reply ended after
                                        // its first.
                                        match c.finish_reason.as_deref().filter(|r| !r.is_empty()) {
                                            Some("error") => {
                                                stream_error = Some(
                                                    "the server ended the reply with an error".into(),
                                                );
                                            }
                                            // A length limit, not the end
                                            // of what the model meant.
                                            Some("length") => {
                                                finish_seen = true;
                                                length_stop = true;
                                            }
                                            Some(_) => finish_seen = true,
                                            None => {}
                                        }
                                    }
                                    if stream_error.is_some() { break; }
                                }
                            }
                            if finished || stream_error.is_some() { break; }
                        }
                        // The longest SSE frame separator is `\r\n\r\n`
                        // (4 bytes), so keep that many bytes of overlap
                        // for the next scan to catch a separator that
                        // straddles the chunk boundary.
                        scan_offset = buf.len().saturating_sub(4);
                        if !pending_think.is_empty() {
                            emit_text(app, channel, text_to, pending_think, true);
                        }
                        if !pending_token.is_empty() {
                            emit_text(app, channel, text_to, pending_token, false);
                        }
                        // The text so far went out above; the reply ends
                        // here as an error, not Done.
                        if let Some(message) = stream_error {
                            let message = stopped_mid_reply(dialect, &message);
                            let _ = app.emit(channel, StreamEvent::Error { message: message.clone() });
                            registry.finish_own(stream_id, cancel);
                            return Err(anyhow!(message));
                        }
                        if finished {
                            // Fold this turn's reported usage into the
                            // running total exactly once.
                            if let Some(n) = turn_tokens {
                                *reported_tokens =
                                    Some(reported_tokens.unwrap_or(0).saturating_add(n));
                            }
                            fold_timings(timed, turn_timings);
                            *cut_off = length_stop.then(|| CutOff::of_length_stop(turn_tokens, cap));
                            return Ok(Some(decide_outcome(accum, length_stop)));
                        }
                        if finish_seen && usage_deadline.is_none() {
                            usage_deadline = Some(tokio::time::Instant::now() + USAGE_GRACE);
                        }
                    }
                    Some(Err(e)) => {
                        let _ = app.emit(
                            channel,
                            StreamEvent::Error { message: format!("stream error: {e}") },
                        );
                        registry.finish_own(stream_id, cancel);
                        return Err(e.into());
                    }
                    None if !answered && dialect == Dialect::Generic => {
                        let message = "the server didn't answer like an OpenAI-compatible API. Check the address in Settings → Providers.";
                        let _ = app.emit(channel, StreamEvent::Error { message: message.into() });
                        registry.finish_own(stream_id, cancel);
                        return Err(anyhow!(message));
                    }
                    None => {
                        // Stream ended without an explicit terminator — same
                        // fold as the `finished` path above.
                        if let Some(n) = turn_tokens {
                            *reported_tokens =
                                Some(reported_tokens.unwrap_or(0).saturating_add(n));
                        }
                        fold_timings(timed, turn_timings);
                        *cut_off = length_stop.then(|| CutOff::of_length_stop(turn_tokens, cap));
                        return Ok(Some(decide_outcome(accum, length_stop)));
                    }
                }
            }
        }
    }
}

/// What a request that got no answer says: the built-in engine's own words
/// for it (`providers::builtin`), or the generic ones.
fn request_failed(dialect: Dialect, e: &reqwest::Error) -> String {
    match dialect {
        Dialect::Lemonade => format!("The built-in engine stopped answering ({e}). It restarts on its own; try again in a moment."),
        Dialect::Generic => format!("OpenAI request failed: {e}"),
    }
}

/// What an error frame partway through a reply says.
fn stopped_mid_reply(dialect: Dialect, message: &str) -> String {
    match dialect {
        Dialect::Lemonade => format!(
            "The built-in engine stopped mid-reply: {}. Try again; if it happens again, try a shorter context length or a smaller model.",
            message.trim().trim_end_matches('.')
        ),
        Dialect::Generic => format!("OpenAI stream stopped mid-reply: {message}"),
    }
}

/// Add one turn's `timings` to the reply's running total.
fn fold_timings(timed: &mut (u64, f64), turn: Option<Timings>) {
    if let Some(Timings { predicted_n: Some(n), predicted_ms: Some(ms) }) = turn {
        if ms > 0.0 {
            timed.0 += n;
            timed.1 += ms;
        }
    }
}

fn decide_outcome(accum: Vec<AccumTool>, length_stop: bool) -> TurnOutcome {
    // Filter out half-formed entries — a streamed delta with index N may
    // have left empty slots in earlier indexes that the model never
    // populated. Those are debris and would error on dispatch.
    let valid: Vec<AccumTool> = accum
        .into_iter()
        .filter(|t| !t.name.is_empty())
        .collect();
    // The length limit fell inside a call, or right after its name: the reply
    // ends as cut off. Run, the half-written arguments failed the tool, and
    // the model wrote the same long call again.
    let cut = length_stop && valid.iter().any(|t| !is_json_object(&t.arguments));
    if valid.is_empty() || cut {
        TurnOutcome::Done
    } else {
        TurnOutcome::Tools(valid)
    }
}

/// `waited` — time parked on approval prompts — is left out of the rate
/// (a user reading a card isn't the model generating) but kept in
/// `elapsed_ms`, which stays the reply's full wall-clock.
pub(super) fn emit_metrics(app: &AppHandle, channel: &str, tokens: u32, start: Instant, waited: Duration) {
    let elapsed = start.elapsed().as_millis() as u64;
    let generating = elapsed.saturating_sub(waited.as_millis() as u64);
    let tps = if generating > 0 {
        (tokens as f64) * 1000.0 / (generating as f64)
    } else {
        0.0
    };
    let _ = app.emit(
        channel,
        StreamEvent::Metrics {
            tokens,
            elapsed_ms: elapsed,
            tokens_per_second: tps,
        },
    );
}

fn openai_tool_def(def: &McpToolDef) -> Value {
    let mut function = serde_json::Map::new();
    function.insert("name".into(), json!(def.qualified_name));
    if let Some(desc) = def.description.as_deref() {
        function.insert(
            "description".into(),
            json!(format!("[{}] {desc}", def.server_name)),
        );
    } else {
        function.insert("description".into(), json!(format!("[{}]", def.server_name)));
    }
    function.insert("parameters".into(), def.input_schema.clone());
    json!({ "type": "function", "function": function })
}

/// The id a tool call goes back to the provider under, in the assistant
/// turn's `tool_calls` and the `tool` message's `tool_call_id`: the
/// provider's own, or `call_<turn>_<index>` when it sent none (or `""`).
fn wire_call_id(id: Option<&str>, turn: u32, idx: usize) -> String {
    id.filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("call_{turn}_{idx}"))
}

fn is_json_object(s: &str) -> bool {
    matches!(serde_json::from_str(s), Ok(Value::Object(_)))
}

/// Parse a model-emitted tool-call argument string. The protocol promises
/// JSON, but models occasionally emit unquoted keys, trailing commas, or
/// Python-style `None` — when that happens we fall through to handing
/// the raw text to the dispatcher as a string, which keeps the call
/// alive (the tool will see a malformed input and can complain in its
/// error reply, which the model then has a chance to react to).
///
/// We log the parse failure so a user looking at `RUST_LOG=debug` traces
/// for "why does this tool always seem to fail" gets a clear signal
/// without us turning the silent fallback into a hard error.
fn parse_args(s: &str) -> Value {
    if s.trim().is_empty() {
        return json!({});
    }
    match serde_json::from_str(s) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(
                "openai tool call: arguments are not valid JSON ({e}); forwarding raw text"
            );
            Value::String(s.to_string())
        }
    }
}

/// `text` with the API key taken out. An error body is kept in the
/// transcript (and so in exports), and a small proxy may echo the key it was
/// sent in its 401 — `Invalid API key: sk-…`. As the MCP path scrubs echoed
/// credentials. Short keys aren't looked for: they'd match ordinary text.
fn redact_key(text: String, key: Option<&str>) -> String {
    match key.map(str::trim).filter(|k| k.len() >= 8) {
        Some(k) if text.contains(k) => text.replace(k, "[redacted]"),
        _ => text,
    }
}

/// What to add to an endpoint's 401/403 when the key was withheld
/// (`is_safe_for_bearer`): the chat stream and both model listings say it, or
/// "Test connection" and onboarding blamed a key that was never sent.
pub(crate) fn withheld_key_note(status: Option<reqwest::StatusCode>, withheld: bool) -> &'static str {
    match status {
        Some(reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN) if withheld => {
            " (API key withheld because the base URL is http:// to a non-loopback host — switch to https:// to authenticate)"
        }
        _ => "",
    }
}

/// What to add to an endpoint's 401/403 when the connection has no key to
/// send — a restored backup carries none — so it doesn't read as a wrong
/// key ("invalid or expired") in the chat, or in either model listing.
pub(crate) fn missing_key_note(status: Option<reqwest::StatusCode>, key: Option<&str>) -> &'static str {
    match status {
        Some(reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN)
            if key.is_none_or(|k| k.trim().is_empty()) =>
        {
            " (Loach has no API key for this connection — add one in Settings → Providers)"
        }
        _ => "",
    }
}

/// Decide whether it's safe to attach a bearer token to a request going
/// to `base_url`. Safe iff:
///   - the URL is https://, OR
///   - the URL is http:// and the host is a loopback address (local
///     OpenAI-compat servers like LocalAI typically listen on
///     127.0.0.1:8080 with no TLS).
///
/// Anything else — http:// to an external host — is treated as
/// untrusted transport and we drop the auth header to avoid leaking the
/// user's API key over cleartext.
pub(crate) fn is_safe_for_bearer(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url) else {
        return false;
    };
    match url.scheme() {
        "https" => true,
        "http" => {
            let Some(host) = url.host_str() else {
                return false;
            };
            if host.eq_ignore_ascii_case("localhost")
                || host.eq_ignore_ascii_case("ip6-localhost")
            {
                return true;
            }
            // `Url::host_str` keeps the `[ ]` brackets on IPv6 addresses —
            // strip them before parsing or `http://[::1]` is never
            // recognised as loopback and silently loses its auth header
            // (same dance as `refuse_link_local_host` in providers/mod.rs).
            let host = host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(host);
            if let Ok(ip) = host.parse::<std::net::IpAddr>() {
                return ip.is_loopback();
            }
            false
        }
        _ => false,
    }
}

pub(super) fn sniff_image_mime(b64: &str) -> &'static str {
    let trimmed = b64.trim_start();
    if trimmed.starts_with("iVBORw") {
        "image/png"
    } else if trimmed.starts_with("/9j/") {
        "image/jpeg"
    } else if trimmed.starts_with("R0lGOD") {
        "image/gif"
    } else if trimmed.starts_with("UklGR") && trimmed.len() >= 16 {
        // RIFF layout: "RIFF" at bytes 0..4, the little-endian size at 4..8,
        // "WEBP" at 8..12. Base64 packs 3 bytes into 4 chars, so chars 12..16
        // always encode bytes 9..12 — "EBP" — which is invariant across file
        // sizes and encodes to exactly "RUJQ".
        //
        // The previous check looked for "V0VC" (base64 of "WEB") anywhere in
        // chars 12..24, which no real WebP can contain: "WEB" starts at byte
        // 8, and 8 % 3 == 2, so it never lands on a base64 group boundary.
        // Every genuine WebP therefore fell through and was announced to the
        // provider as `image/png`.
        //
        // `b64` is untrusted (frontend-supplied, not guaranteed valid
        // base64), so `get(..)` rather than `[..]` — a multi-byte UTF-8
        // sequence straddling an index would otherwise panic. A real WebP
        // header is pure ASCII, so a non-boundary slice means it isn't one
        // and `None` correctly falls through.
        if trimmed.get(12..16) == Some("RUJQ") {
            "image/webp"
        } else {
            "image/png"
        }
    } else {
        "image/png"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B4-05: a key a proxy echoes in its error is taken out; a short key
    /// isn't looked for.
    #[test]
    fn an_echoed_key_is_redacted() {
        let key = Some("sk-live-1234567890");
        assert_eq!(
            redact_key("Invalid API key: sk-live-1234567890".into(), key),
            "Invalid API key: [redacted]"
        );
        assert_eq!(redact_key("no key here".into(), key), "no key here");
        assert_eq!(redact_key("abc in text".into(), Some("abc")), "abc in text");
        assert_eq!(redact_key("anything".into(), None), "anything");
    }

    // --- refused_field / apply_refusal ----------------------------------------
    // OpenAI's reasoning models (o-series, GPT-5) refuse `max_tokens` and a
    // non-default `temperature`, and every request carries both — so without
    // the retry each send to them failed with a 400.

    fn request() -> Value {
        json!({
            "model": "gpt-5",
            "messages": [],
            "stream": true,
            "stream_options": { "include_usage": true },
            "temperature": 0.7,
            "max_tokens": 4096,
        })
    }

    // --- build_messages -------------------------------------------------------
    // X4-03: a turn with no reply, or an empty reply, left a history strict
    // servers refuse on every later send.

    #[test]
    fn history_alternates_and_has_no_empty_replies() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "openai", "model": "m", "base_url": "http://x",
            "system_prompt": "Be brief.",
            "params": {},
            "messages": [
                { "role": "user", "content": "first, cancelled" },
                { "role": "user", "content": "first again" },
                { "role": "assistant", "content": "" },
                { "role": "user", "content": "", "images": ["iVBORw0KGgo="] },
                { "role": "assistant", "content": "an answer" },
                { "role": "assistant", "content": "  \n" },
                { "role": "user", "content": "next" },
            ],
        }))
        .unwrap();
        let msgs = build_messages(&req, false);
        let roles: Vec<&str> = msgs.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["system", "user", "assistant", "user"]);
        let parts = msgs[1]["content"].as_array().expect("text and the image in one turn");
        assert_eq!(parts[0]["text"], "first, cancelled\n\nfirst again");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(msgs[2]["content"], "an answer");
        assert_eq!(msgs[3]["content"], "next");
    }

    /// An earlier reply's tool calls go back between the turns, with ids the
    /// results pair to — and don't merge into the turns around them.
    #[test]
    fn an_earlier_replys_tool_calls_go_back_as_tool_turns() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "openai", "model": "m", "base_url": "http://x",
            "params": {},
            "messages": [
                { "role": "user", "content": "what's 2+2?" },
                { "role": "assistant", "content": "4.", "tool_calls": [
                    { "id": "h1_0", "name": "calculate", "arguments": { "expr": "2+2" }, "result": "4" },
                ]},
                { "role": "user", "content": "and doubled?" },
            ],
        }))
        .unwrap();
        let msgs = build_messages(&req, true);
        let roles: Vec<&str> = msgs.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "tool", "assistant", "user"]);
        assert_eq!(msgs[1]["tool_calls"][0]["id"], "h1_0");
        assert_eq!(msgs[1]["tool_calls"][0]["function"]["arguments"], r#"{"expr":"2+2"}"#);
        assert_eq!(msgs[2], json!({ "role": "tool", "tool_call_id": "h1_0", "content": "4" }));
        assert_eq!(msgs[3]["content"], "4.");

        // Without tools on offer, as text in the reply.
        let flat = build_messages(&req, false);
        let roles: Vec<&str> = flat.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "user"]);
        assert!(flat[1]["content"].as_str().unwrap().contains("calculate({\"expr\":\"2+2\"}) returned:\n4"));
    }

    /// Without its tool turns, as Mistral's templates count, the history
    /// still alternates: after a reply stopped before it answered, and in the
    /// last round, whose note goes into the last tool result.
    #[test]
    fn no_user_turn_directly_follows_a_tool_turn() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "openai", "model": "m", "base_url": "http://x",
            "params": {},
            "messages": [
                { "role": "user", "content": "what's 2+2?" },
                { "role": "assistant", "content": "", "tool_calls": [
                    { "id": "h1_0", "name": "calculate", "arguments": { "expr": "2+2" }, "result": "4" },
                ]},
                { "role": "user", "content": "go on" },
            ],
        }))
        .unwrap();
        let roles = |msgs: &[Value]| -> Vec<String> { msgs.iter().map(|m| m["role"].as_str().unwrap().into()).collect() };
        let mut msgs = build_messages(&req, true);
        assert_eq!(roles(&msgs), ["user", "assistant", "tool", "assistant", "user"]);
        assert_eq!(msgs[3]["content"], NO_ANSWER);
        note_in_last_result(&mut msgs);
        assert_eq!(msgs.len(), 5, "the user's own message stays a turn");

        msgs.push(json!({ "role": "assistant", "content": null, "tool_calls": [] }));
        msgs.push(json!({ "role": "tool", "tool_call_id": "c", "content": "8" }));
        msgs.push(json!({ "role": "user", "content": "[Note]" }));
        note_in_last_result(&mut msgs);
        assert_eq!(roles(&msgs)[4..], ["user", "assistant", "tool"]);
        assert_eq!(msgs[6]["content"], "8\n\n[Note]");
    }

    /// DeepSeek refuses a conversation with tools whose assistant turns have
    /// no `reasoning_content`; a server that didn't ask never sees it.
    #[test]
    fn reasoning_goes_back_only_to_a_server_that_asks() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "openai", "model": "m", "base_url": "http://x",
            "params": {},
            "messages": [
                { "role": "user", "content": "what's 2+2?" },
                { "role": "assistant", "content": "4.", "thinking": "Use the calculator.", "tool_calls": [
                    { "id": "h1_0", "name": "calculate", "arguments": { "expr": "2+2" }, "result": "4" },
                ]},
                { "role": "user", "content": "hi" },
                { "role": "assistant", "content": "Hello.", "thinking": "A greeting." },
                { "role": "user", "content": "bye" },
            ],
        }))
        .unwrap();
        let history = build_messages(&req, true);
        let reasoning = |wanted: bool| -> Vec<Value> {
            with_reasoning(&history, wanted).iter().map(|m| m.get(REASONING).cloned().unwrap_or_default()).collect()
        };
        assert_eq!(reasoning(false), vec![Value::Null; 7]);
        let none = Value::Null;
        assert_eq!(
            reasoning(true),
            [none.clone(), json!("Use the calculator."), none.clone(), json!("(not kept)"), none.clone(), json!("A greeting."), none]
        );
    }

    #[test]
    fn a_missing_reasoning_error_is_answered_with_it() {
        for err in [
            r#"{"error":{"message":"The `reasoning_content` in the thinking mode must be passed back to the API.","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}"#,
            r#"{"error":{"message":"thinking is enabled but reasoning_content is missing in assistant tool call message at index 2","type":"invalid_request_error"}}"#,
        ] {
            assert_eq!(refused_field(&request(), err).as_deref(), Some(REASONING));
        }
    }

    /// The renderer names the connection; the server comes from its row.
    /// A `base_url` (or key) in the request is never taken.
    #[test]
    fn a_request_cannot_name_the_server() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "openai", "model": "m",
            "base_url": "http://attacker.example", "api_key": "sk-x",
            "params": {}, "messages": [],
        }))
        .unwrap();
        assert_eq!(req.base_url, "");
        assert_eq!(req.api_key, None);
        let out = serde_json::to_value(ChatRequest { api_key: Some("sk-secret".into()), ..req }).unwrap();
        assert!(out.get("api_key").is_none());
    }

    #[test]
    fn moves_a_refused_max_tokens_to_max_completion_tokens() {
        let mut body = request();
        let err = r#"{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.","type":"invalid_request_error","param":"max_tokens","code":"unsupported_parameter"}}"#;
        let field = refused_field(&body, err).expect("named");
        assert_eq!(field, "max_tokens");
        apply_refusal(&mut body, &field);
        assert!(body.get("max_tokens").is_none());
        assert_eq!(body["max_completion_tokens"], 4096);
    }

    #[test]
    fn drops_a_refused_temperature() {
        let mut body = request();
        let err = r#"{"error":{"message":"Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.","type":"invalid_request_error","param":"temperature","code":"unsupported_value"}}"#;
        let field = refused_field(&body, err).expect("named");
        apply_refusal(&mut body, &field);
        assert!(body.get("temperature").is_none());
        assert_eq!(body["max_tokens"], 4096);
    }

    #[test]
    fn reads_the_field_from_plain_text_errors_too() {
        let body = request();
        assert_eq!(
            refused_field(&body, "Unsupported parameter: 'max_tokens' is not supported").as_deref(),
            Some("max_tokens")
        );
        assert_eq!(
            refused_field(&body, "unknown field `stream_options`").as_deref(),
            Some("stream_options")
        );
    }

    #[test]
    fn leaves_other_400s_alone() {
        let body = request();
        // The conversation itself, a field we never sent, and prose that
        // merely mentions a knob are all reported, not retried.
        let messages = r#"{"error":{"message":"This model's maximum context length is 8192 tokens.","param":"messages","code":"context_length_exceeded"}}"#;
        assert_eq!(refused_field(&body, messages), None);
        let unsent = r#"{"error":{"message":"Unsupported value","param":"top_p"}}"#;
        assert_eq!(refused_field(&body, unsent), None);
        assert_eq!(refused_field(&body, "temperature must be at most 2"), None);
    }

    // --- request_body: the dialects -----------------------------------------

    fn params() -> GenerationParams {
        GenerationParams {
            temperature: Some(0.6),
            top_p: Some(0.95),
            top_k: Some(20),
            min_p: Some(0.05),
            max_tokens: Some(1024),
            num_ctx: Some(8192),
            repeat_penalty: Some(1.1),
            frequency_penalty: None,
            presence_penalty: Some(1.25),
            seed: Some(7),
            think: Some(false),
            num_gpu: Some(20),
            num_thread: Some(4),
        }
    }

    /// The built-in engine (Lemonade) takes llama.cpp's sampling fields and
    /// `enable_thinking` (Phase 0: they reach the slot); a generic server
    /// gets only what OpenAI documents. Neither carries the context size
    /// (a load option) or GPU layers.
    #[test]
    fn the_lemonade_dialect_adds_llama_cpps_fields() {
        let msgs = [json!({ "role": "user", "content": "hi" })];
        let lemonade = request_body("Qwen3-0.6B-GGUF", &msgs, &params(), None, false, Dialect::Lemonade);
        assert_eq!(lemonade["model"], "Qwen3-0.6B-GGUF");
        assert_eq!(lemonade["top_k"], 20);
        assert!((lemonade["min_p"].as_f64().unwrap() - 0.05).abs() < 1e-6);
        assert!((lemonade["repeat_penalty"].as_f64().unwrap() - 1.1).abs() < 1e-6);
        assert!((lemonade["presence_penalty"].as_f64().unwrap() - 1.25).abs() < 1e-6);
        assert_eq!(lemonade["enable_thinking"], false);
        assert_eq!(lemonade["max_tokens"], 1024);
        assert_eq!(lemonade["seed"], 7);
        assert_eq!(lemonade["stream_options"]["include_usage"], true);
        for absent in ["num_ctx", "ctx_size", "num_gpu", "think", "tools", "tool_choice"] {
            assert!(lemonade.get(absent).is_none(), "{absent} went out");
        }

        let generic = request_body("gpt-x", &msgs, &params(), None, false, Dialect::Generic);
        for absent in ["top_k", "min_p", "repeat_penalty", "enable_thinking", "num_ctx", "num_gpu"] {
            assert!(generic.get(absent).is_none(), "{absent} went to a generic server");
        }
        assert!((generic["temperature"].as_f64().unwrap() - 0.6).abs() < 1e-6);

        // Thinking on is said too; left unset, nothing is.
        let on = GenerationParams { think: Some(true), ..params() };
        assert_eq!(request_body("m", &msgs, &on, None, false, Dialect::Lemonade)["enable_thinking"], true);
        let unset = GenerationParams { think: None, ..params() };
        assert!(request_body("m", &msgs, &unset, None, false, Dialect::Lemonade).get("enable_thinking").is_none());

        // Tools: declared on every round, not callable on the last.
        let tools = json!([{ "type": "function", "function": { "name": "calculate" } }]);
        let round = request_body("m", &msgs, &params(), Some(&tools), false, Dialect::Lemonade);
        assert_eq!(round["tools"], tools);
        assert!(round.get("tool_choice").is_none());
        let last = request_body("m", &msgs, &params(), Some(&tools), true, Dialect::Lemonade);
        assert_eq!(last["tool_choice"], "none");
    }

    /// llama.cpp's `timings` (passed on by Lemonade on the last chunk) give
    /// the reply's rate; the chunk's `model` (a local GGUF path) is ignored.
    #[test]
    fn timings_are_read_and_summed_over_rounds() {
        let chunk: SseChunk = serde_json::from_str(
            r#"{"model":"C:\\models\\qwen.gguf","choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"cache_n":0,"prompt_n":12,"prompt_ms":30.5,"predicted_n":64,"predicted_ms":355.6,"predicted_per_second":180.0}}"#,
        )
        .expect("parses");
        let t = chunk.timings.expect("timings");
        assert_eq!(t, Timings { predicted_n: Some(64), predicted_ms: Some(355.6) });
        let mut timed = (0, 0.0);
        fold_timings(&mut timed, Some(t));
        fold_timings(&mut timed, Some(Timings { predicted_n: Some(36), predicted_ms: Some(200.0) }));
        // A round that reported none, or nothing measurable, adds nothing.
        fold_timings(&mut timed, None);
        fold_timings(&mut timed, Some(Timings { predicted_n: Some(5), predicted_ms: Some(0.0) }));
        assert_eq!(timed.0, 100);
        assert!((timed.1 - 555.6).abs() < 1e-9);
    }

    // --- withheld_key_note ---------------------------------------------------

    #[test]
    fn withheld_key_note_only_explains_an_auth_refusal_of_a_withheld_key() {
        use reqwest::StatusCode;
        assert!(withheld_key_note(Some(StatusCode::UNAUTHORIZED), true).contains("API key withheld"));
        assert!(withheld_key_note(Some(StatusCode::FORBIDDEN), true).contains("API key withheld"));
        assert_eq!(withheld_key_note(Some(StatusCode::UNAUTHORIZED), false), "");
        assert_eq!(withheld_key_note(Some(StatusCode::NOT_FOUND), true), "");
        assert_eq!(withheld_key_note(None, true), "");
    }

    #[test]
    fn missing_key_note_only_explains_an_auth_refusal_with_no_key() {
        use reqwest::StatusCode;
        for key in [None, Some(""), Some("  ")] {
            assert!(missing_key_note(Some(StatusCode::UNAUTHORIZED), key).contains("no API key for this connection"));
            assert!(missing_key_note(Some(StatusCode::FORBIDDEN), key).contains("Settings → Providers"));
        }
        // A key that was sent: a 401 is about that key.
        assert_eq!(missing_key_note(Some(StatusCode::UNAUTHORIZED), Some("sk-x")), "");
        assert_eq!(missing_key_note(Some(StatusCode::NOT_FOUND), None), "");
        assert_eq!(missing_key_note(None, None), "");
    }

    // --- is_safe_for_bearer -------------------------------------------------
    // A regression here silently leaks the user's API key over cleartext
    // HTTP, so pin both directions of the decision table.

    #[test]
    fn bearer_allowed_on_https_anywhere() {
        assert!(is_safe_for_bearer("https://api.openai.com/v1"));
        assert!(is_safe_for_bearer("https://192.168.1.50:8080"));
    }

    #[test]
    fn bearer_allowed_on_http_loopback_only() {
        assert!(is_safe_for_bearer("http://localhost:8080/v1"));
        assert!(is_safe_for_bearer("http://LOCALHOST:8080")); // case-insensitive
        assert!(is_safe_for_bearer("http://ip6-localhost:8080"));
        assert!(is_safe_for_bearer("http://127.0.0.1:1234"));
        assert!(is_safe_for_bearer("http://[::1]:8080"));
    }

    #[test]
    fn bearer_dropped_on_http_to_non_loopback() {
        // LAN hosts are still cleartext transport — a sniffer on the local
        // network reads the key. Only loopback is exempt.
        assert!(!is_safe_for_bearer("http://192.168.1.50:8080"));
        assert!(!is_safe_for_bearer("http://api.example.com/v1"));
        assert!(!is_safe_for_bearer("http://10.0.0.5:11434"));
    }

    #[test]
    fn bearer_dropped_on_unparseable_or_odd_schemes() {
        assert!(!is_safe_for_bearer("not a url"));
        assert!(!is_safe_for_bearer(""));
        assert!(!is_safe_for_bearer("ftp://127.0.0.1/"));
    }

    // --- sniff_image_mime ---------------------------------------------------

    #[test]
    fn sniff_detects_common_formats() {
        assert_eq!(sniff_image_mime("iVBORw0KGgo="), "image/png");
        assert_eq!(sniff_image_mime("/9j/4AAQSkZJRg=="), "image/jpeg");
        assert_eq!(sniff_image_mime("R0lGODlhAQ=="), "image/gif");
        // Leading whitespace is tolerated (trim_start).
        assert_eq!(sniff_image_mime("  iVBORw0KGgo="), "image/png");
        // Unknown content falls back to png.
        assert_eq!(sniff_image_mime("QUJDREVG"), "image/png");
    }

    /// Built from real RIFF/WebP bytes rather than a hand-written base64
    /// string. The previous version of this test asserted against
    /// "UklGRAAAAAAAV0VCAAAAAAAA" — a string no encoder can produce — which
    /// is why it kept passing while every actual WebP was announced as PNG.
    #[test]
    fn sniff_detects_real_webp_headers() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};

        let webp_header = |size: u32, fourcc: &[u8; 4]| {
            let mut bytes = Vec::new();
            bytes.extend_from_slice(b"RIFF");
            bytes.extend_from_slice(&size.to_le_bytes());
            bytes.extend_from_slice(b"WEBP");
            bytes.extend_from_slice(fourcc);
            bytes.extend_from_slice(&[0u8; 8]);
            STANDARD.encode(bytes)
        };

        // The declared size occupies bytes 4..8 and so varies per file; the
        // detector must not depend on it. Same for the codec fourcc.
        for size in [0u32, 26, 1024, 4_000_000, u32::MAX] {
            for fourcc in [b"VP8 ", b"VP8L", b"VP8X"] {
                let b64 = webp_header(size, fourcc);
                assert_eq!(
                    sniff_image_mime(&b64),
                    "image/webp",
                    "size={size} fourcc={} b64={b64}",
                    String::from_utf8_lossy(fourcc),
                );
            }
        }

        // A RIFF container that is NOT WebP (e.g. a WAV) must not claim to be.
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&36u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&[0u8; 8]);
        assert_eq!(sniff_image_mime(&STANDARD.encode(wav)), "image/png");

        // RIFF prefix with no usable header at all.
        assert_eq!(sniff_image_mime(&format!("UklGR{}", "A".repeat(19))), "image/png");
        // Too short to carry a fourcc.
        assert_eq!(sniff_image_mime("UklGRAAA"), "image/png");
    }

    #[test]
    fn sniff_survives_non_boundary_utf8() {
        // Regression for the byte-slice panic: `b64` is frontend-supplied
        // and not guaranteed valid base64, so a multi-byte char straddling
        // index 12 or 16 must fall through, not panic. "UklGR" is 5 bytes;
        // each "é" is 2, so chars start at 5,7,9,11,13… and byte 12 lands
        // mid-char.
        let evil = format!("UklGR{}", "é".repeat(12));
        assert_eq!(sniff_image_mime(&evil), "image/png");
    }

    // --- wire_call_id ---------------------------------------------------------

    #[test]
    fn wire_call_id_keeps_the_providers_id_and_fills_in_a_missing_one() {
        assert_eq!(wire_call_id(Some("call_abc"), 2, 1), "call_abc");
        assert_eq!(wire_call_id(None, 2, 1), "call_2_1");
        assert_eq!(wire_call_id(Some(""), 0, 3), "call_0_3", "an empty id counts as none");
    }

    // --- parse_args -----------------------------------------------------------

    #[test]
    fn parse_args_empty_means_no_arguments() {
        assert_eq!(parse_args(""), json!({}));
        assert_eq!(parse_args("   "), json!({}));
    }

    #[test]
    fn parse_args_valid_json_parses() {
        assert_eq!(parse_args(r#"{"city":"Oslo","n":2}"#), json!({"city": "Oslo", "n": 2}));
    }

    #[test]
    fn parse_args_malformed_json_forwarded_as_raw_string() {
        // Models occasionally emit unquoted keys / Python None; the call must
        // stay alive with the raw text, not be dropped.
        let v = parse_args("{city: Oslo}");
        assert_eq!(v, Value::String("{city: Oslo}".into()));
    }

    // --- decide_outcome -------------------------------------------------------

    #[test]
    fn decide_outcome_drops_half_formed_tool_calls() {
        // Streamed deltas with index N can leave earlier slots name-less.
        // Those are debris and would error on dispatch — only named calls
        // survive, and an all-debris turn is Done, not Tools([]).
        let accum = vec![
            AccumTool { id: None, name: String::new(), arguments: String::new(), extra_content: None },
            AccumTool { id: Some("call_1".into()), name: "get_weather".into(), arguments: "{}".into(), extra_content: None },
        ];
        match decide_outcome(accum, false) {
            TurnOutcome::Tools(valid) => {
                assert_eq!(valid.len(), 1);
                assert_eq!(valid[0].name, "get_weather");
            }
            TurnOutcome::Done => panic!("named call must survive"),
        }

        let debris = vec![AccumTool { id: None, name: String::new(), arguments: "{}".into(), extra_content: None }];
        assert!(matches!(decide_outcome(debris, false), TurnOutcome::Done));
        assert!(matches!(decide_outcome(vec![], false), TurnOutcome::Done));
    }

    #[test]
    fn a_call_cut_off_by_the_length_limit_is_not_run() {
        let call = |arguments: &str| AccumTool {
            id: Some("call_1".into()),
            name: "write_file".into(),
            arguments: arguments.into(),
            extra_content: None,
        };
        let whole = r#"{"path":"a.txt","content":"hi"}"#;
        for cut in [r#"{"path":"a.txt","content":"Once upon"#, "", "{"] {
            assert!(matches!(decide_outcome(vec![call(whole), call(cut)], true), TurnOutcome::Done), "{cut:?}");
        }
        // Finished before the limit, or malformed without one: as before.
        assert!(matches!(decide_outcome(vec![call(whole)], true), TurnOutcome::Tools(_)));
        assert!(matches!(decide_outcome(vec![call("{path: a}")], false), TurnOutcome::Tools(_)));
    }

    // --- SseChunk ---------------------------------------------------------------

    #[test]
    fn explicit_null_lists_read_as_empty() {
        // Some compat servers send this on every delta; it used to fail the
        // frame, so the whole reply came back empty.
        let chunk: SseChunk = serde_json::from_str(
            r#"{"choices":[{"delta":{"content":"Hi","tool_calls":null},"finish_reason":null}]}"#,
        )
        .expect("parses");
        let delta = chunk.choices[0].delta.as_ref().expect("delta");
        assert_eq!(delta.content.as_deref(), Some("Hi"));
        assert!(delta.tool_calls.is_empty());

        let usage_only: SseChunk =
            serde_json::from_str(r#"{"choices":null,"usage":{"completion_tokens":7}}"#)
                .expect("parses");
        assert!(usage_only.choices.is_empty());
        assert_eq!(usage_only.usage.and_then(|u| u.completion_tokens), Some(7));
    }

    /// Ollama's `/v1`, OpenRouter and newer vLLM name the field `reasoning`;
    /// reading only `reasoning_content` dropped their thinking.
    #[test]
    fn reasoning_is_read_under_either_name() {
        let chunk: SseChunk =
            serde_json::from_str(r#"{"choices":[{"delta":{"reasoning":"Let me see"}}]}"#)
                .expect("parses");
        let delta = chunk.choices[0].delta.as_ref().expect("delta");
        assert_eq!(delta.reasoning.as_deref(), Some("Let me see"));
        assert!(delta.reasoning_content.is_none());
    }

    /// Gemini's compatibility layer streams a thought signature in the first
    /// call's `extra_content` (the shape Google documents for its OpenAI
    /// compatibility); the next round must carry it back on that call, or
    /// Gemini 3 and later answer 400.
    #[test]
    fn a_calls_extra_content_goes_back_with_it() {
        use crate::agent::Shape;
        let chunk: SseChunk = serde_json::from_str(
            r#"{"choices":[{"delta":{"tool_calls":[
                {"index":0,"id":"function-call-1","type":"function",
                 "function":{"name":"get_weather","arguments":"{\"city\":\"Paris\"}"},
                 "extra_content":{"google":{"thought_signature":"c2lnbmF0dXJl"}}},
                {"index":1,"id":"function-call-2","type":"function",
                 "function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}}
            ]}}]}"#,
        )
        .expect("parses");
        let calls = &chunk.choices[0].delta.as_ref().expect("delta").tool_calls;
        let extra = calls[0].extra_content.clone().expect("kept");
        assert_eq!(extra["google"]["thought_signature"], "c2lnbmF0dXJl");
        assert!(calls[1].extra_content.is_none());

        let request = |id: &str, wire_extra: Option<Value>| crate::agent::ToolRequest {
            name: "get_weather".into(),
            arguments: json!({}),
            wire_id: id.into(),
            wire_arguments: json!("{}"),
            wire_extra,
        };
        let turn = OpenAiShape.assistant_turn("", &[request("function-call-1", Some(extra.clone())), request("function-call-2", None)]);
        let sent = turn["tool_calls"].as_array().expect("calls");
        assert_eq!(sent[0]["extra_content"], extra, "sent back as it came");
        assert!(sent[1].get("extra_content").is_none(), "nothing added to a call that had none");
        assert_eq!(sent[0]["id"], "function-call-1");
    }

    #[test]
    fn mid_stream_error_frames_carry_their_message() {
        // vLLM / llama-server: an error frame of its own.
        let chunk: SseChunk = serde_json::from_str(
            r#"{"error":{"message":"CUDA out of memory","type":"server_error","code":500}}"#,
        )
        .expect("parses");
        assert_eq!(
            chunk.error.as_ref().map(stream_error_message).as_deref(),
            Some("CUDA out of memory")
        );
        // OpenRouter: the error beside a `finish_reason: "error"` choice.
        let chunk: SseChunk = serde_json::from_str(
            r#"{"error":{"code":502,"message":"Provider disconnected"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}"#,
        )
        .expect("parses");
        assert_eq!(
            chunk.error.as_ref().map(stream_error_message).as_deref(),
            Some("Provider disconnected")
        );
        assert_eq!(chunk.choices[0].finish_reason.as_deref(), Some("error"));

        assert_eq!(stream_error_message(&json!("overloaded")), "overloaded");
        assert_eq!(stream_error_message(&json!({ "code": 1 })), r#"{"code":1}"#);
        // An explicit `"error": null` is no error.
        let ok: SseChunk = serde_json::from_str(r#"{"choices":[],"error":null}"#).expect("parses");
        assert!(ok.error.is_none());
    }
}
