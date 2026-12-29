//! Anthropic's Messages API, through Anthropic's official SDK (the `anthropic`
//! crate's beta API) over Loach's own reqwest client.
//!
//! What sets it apart from the OpenAI-compatible wire:
//!
//! - **Thinking.** Adaptive, with summaries shown in the Thinking panel; there
//!   is no switch (current models always think). Within one reply the model's
//!   turns go back exactly as it sent them, thinking blocks and their
//!   signatures included (`agent::Round::raw`), and the history before them
//!   is never edited: those blocks are valid only after the prefix they were
//!   made with. Earlier replies replay their text and tool calls only. As a
//!   net, every request asks the API to drop a block that fails that check
//!   rather than refuse the request (`prefix_mismatch_behavior: drop_block`).
//! - **No sampling parameters.** Current models refuse them. `max_tokens` is
//!   the chat's Max Tokens (64,000 unless set), capped at the model's own.
//! - **Refusals.** Server-side fallbacks, on unless the connection turns them
//!   off; a refusal of the whole chain ends the reply with a notice.
//! - **Prompt caching** on every request (top-level `cache_control`).
//! - **Models** come with their real context window and output cap, so this
//!   kind doesn't take the assumed 32k window.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anthropic::transport::{client_fn, http as ahttp, Body, HttpClient, TransportError};
use anthropic::types::beta::messages::{
    BetaContentBlock, BetaContentBlockDelta, BetaMessage, BetaMessageParam, BetaMessageStreamEvent, MessageCreateParams,
};
use anthropic::types::beta::models::{ModelListParams, ModelRetrieveParams};
use anthropic::{CallError, Client, ClientBuilder, StreamError};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::select;
use tokio::sync::Notify;

use super::{ChatRequest, GenerationParams, ModelInfo};
use crate::db::Database;
use crate::mcp::McpToolDef;
use crate::stream::{emit_text, event_channel, CutOff, StreamEvent, StreamRegistry, SubTextTo};

/// `max_tokens` when the chat sets none, before the model's own cap: room for
/// the thinking as well as the reply. Thinking counts toward it.
const DEFAULT_MAX_TOKENS: u32 = 64_000;

/// Lets a request set `thinking.block_binding`, and reports dropped blocks.
const BETA_BLOCK_BINDING: &str = "thinking-binding-controls-2026-08-01";
/// Server-side refusal fallbacks, `fallbacks: "default"` included.
const BETA_FALLBACKS: &str = "server-side-fallback-2026-07-01";

/// How long a model listing or lookup may take, retries included: what the
/// other providers' listings get.
const LIST_TIMEOUT: Duration = Duration::from_secs(30);

/// The longest wait Anthropic can ask for that the SDK sits out by itself,
/// without a word (`hold_long_waits`).
const SILENT_WAIT_SECS: f64 = 5.0;
/// The longest one a reply sits out, saying so, and how many per request.
const MAX_WAIT: Duration = Duration::from_secs(60);
const MAX_WAITS: u32 = 2;
/// Marks an error response `hold_long_waits` kept from the SDK's retries.
const HELD: &str = "x-loach-held";

/// What a reply says when there's no way to authenticate.
const NO_CREDENTIALS: &str = "Add an Anthropic API key in Settings → Providers → Anthropic, \
                              or switch on \"Use this computer's Anthropic sign-in\" there.";

/// The Anthropic connection's options (`provider_connections.options_json`).
/// A row without them gets the defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Options {
    /// Retry a request the model declines on the model Anthropic recommends
    /// for that kind of refusal, in the same call. On unless switched off.
    pub fallbacks: bool,
    /// Use this computer's Anthropic sign-in (`ant auth login`, or
    /// `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` in the environment)
    /// instead of the stored key.
    pub machine_auth: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self { fallbacks: true, machine_auth: false }
    }
}

impl Options {
    /// The options a row stores; the defaults for none, or for any that
    /// don't parse.
    pub fn parse(json: Option<&str>) -> Self {
        json.and_then(|j| serde_json::from_str(j).ok()).unwrap_or_default()
    }

    /// The options of connection `id`.
    pub fn load(db: &Database, id: &str) -> Self {
        let row = db.get_provider_connection(id).ok().flatten();
        Self::parse(row.as_ref().and_then(|r| r.options_json.as_deref()))
    }
}

/// The SDK's transport over Loach's reqwest client, so there's one TLS stack
/// and one connection pool. The SDK follows redirects itself and sends each
/// hop through here, so this adds no credentials of its own.
fn transport(http: reqwest::Client) -> impl HttpClient {
    client_fn(move |req: ahttp::Request<Body>, _opts| {
        let http = http.clone();
        async move {
            let (parts, body) = req.into_parts();
            let bytes = body.bytes().await.map_err(TransportError::io)?;
            let url = parts.uri.to_string();
            // Each time: the SDK retries, turns pages and renews a sign-in on
            // its own, past the check in `client`.
            let resp = super::send(&url, super::http_for(&http, &url).request(parts.method, &url).headers(parts.headers).body(bytes))
                .await
                .map_err(TransportError::io)?;
            let (status, mut headers) = (resp.status(), resp.headers().clone());
            if status == ahttp::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                hold_long_waits(&mut headers);
            }
            let mut out = ahttp::Response::new(Body::from_stream(resp.bytes_stream()));
            *out.status_mut() = status;
            *out.headers_mut() = headers;
            Ok::<_, TransportError>(out)
        }
    })
}

/// The SDK sits out whatever wait an error asks for (`retry-after`), however
/// long and without a word. One over a few seconds comes back as the error
/// instead, marked, so a reply can say it and wait (`stream_round`) or end.
fn hold_long_waits(headers: &mut ahttp::HeaderMap) {
    let secs = |name: &str, per_sec: f64| {
        let value = headers.get(name)?.to_str().ok()?;
        // A date counts as long.
        Some(value.trim().parse::<f64>().map_or(f64::INFINITY, |n| n / per_sec))
    };
    let wait = secs("retry-after-ms", 1000.0).or_else(|| secs("retry-after", 1.0));
    let final_already = headers.get("x-should-retry").is_some_and(|v| v == "false");
    if !final_already && wait.is_some_and(|s| s > SILENT_WAIT_SECS) {
        headers.insert("x-should-retry", ahttp::HeaderValue::from_static("false"));
        headers.insert(HELD, ahttp::HeaderValue::from_static("1"));
    }
}

/// A client for the connection: the stored key, or this computer's sign-in.
pub(crate) async fn client(http: &reqwest::Client, options: Options, key: Option<&str>) -> Result<Client, String> {
    crate::cutoff::refuse()?;
    if options.machine_auth {
        let http = http.clone();
        // `from_env` reads `ant`'s profiles from disk, with blocking I/O.
        return tokio::task::spawn_blocking(move || ClientBuilder::from_env().http_client(transport(http)).build())
            .await
            .map_err(|e| format!("Couldn't read this computer's Anthropic sign-in: {e}"))?
            .map_err(|e| format!("Couldn't use this computer's Anthropic sign-in: {e}"));
    }
    let key = key.map(str::trim).filter(|k| !k.is_empty()).ok_or(NO_CREDENTIALS)?;
    Client::builder()
        .api_key(key)
        .http_client(transport(http.clone()))
        .build()
        .map_err(|e| format!("Couldn't set up the Anthropic client: {e}"))
}

/// What Loach needs to know of a model to talk to it, from the Models API.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ModelFacts {
    /// Its context window, in tokens.
    pub context_max: Option<u32>,
    /// The most `max_tokens` it takes.
    pub max_output: Option<u32>,
    /// It takes `thinking: {type: "adaptive"}` (every current model does;
    /// Claude Haiku 4.5 doesn't).
    pub adaptive_thinking: bool,
    pub vision: bool,
}

impl ModelFacts {
    /// What a model the Models API couldn't describe is taken to be: a
    /// current one.
    fn assumed() -> Self {
        Self { context_max: None, max_output: None, adaptive_thinking: true, vision: true }
    }

    /// A model's facts from its Models API entry, read as JSON. A
    /// capability the entry doesn't mention counts as missing.
    fn of(info: &Value) -> Self {
        let supported = |path: &str| info.pointer(path).and_then(Value::as_bool).unwrap_or(false);
        let tokens = |key: &str| info.get(key).and_then(Value::as_u64).map(|n| u32::try_from(n).unwrap_or(u32::MAX));
        Self {
            context_max: tokens("max_input_tokens"),
            max_output: tokens("max_tokens"),
            adaptive_thinking: supported("/capabilities/thinking/types/adaptive/supported"),
            vision: supported("/capabilities/image_input/supported"),
        }
    }
}

/// Models described so far, by id: filled by each listing, and by a lookup
/// at the first send to a model a listing hasn't covered.
fn facts_cache() -> &'static Mutex<HashMap<String, ModelFacts>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ModelFacts>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn remember(model: &str, facts: &ModelFacts) {
    if let Ok(mut cache) = facts_cache().lock() {
        cache.insert(model.to_string(), facts.clone());
    }
}

/// `model`'s facts: remembered, or asked of the Models API. `None` when
/// `cancel` fired first.
async fn facts_for(client: &Client, model: &str, cancel: &Notify) -> Option<ModelFacts> {
    if let Some(known) = facts_cache().lock().ok().and_then(|c| c.get(model).cloned()) {
        return Some(known);
    }
    let lookup = client.beta().models().retrieve(ModelRetrieveParams::new(model)).total_timeout(LIST_TIMEOUT);
    let info = select! {
        biased;
        _ = cancel.notified() => return None,
        r = lookup => r,
    };
    Some(match info.ok().and_then(|i| serde_json::to_value(&i).ok()) {
        Some(info) => {
            let facts = ModelFacts::of(&info);
            remember(model, &facts);
            facts
        }
        // The send itself will say what's wrong, if anything is.
        None => ModelFacts::assumed(),
    })
}

/// The models the connection serves, newest first, as the API lists them.
pub async fn list_models(
    http: &reqwest::Client,
    options: Options,
    key: Option<&str>,
    provider: &str,
) -> Result<Vec<ModelInfo>, String> {
    let client = client(http, options, key).await?;
    let params = ModelListParams::new().limit(1000);
    let mut pages = client.beta().models().list(params).total_timeout(LIST_TIMEOUT).auto_pager();
    let mut out = Vec::new();
    while let Some(info) = pages.try_next().await.map_err(|e| describe_call_error(&e))? {
        let Ok(json) = serde_json::to_value(&info) else { continue };
        let facts = ModelFacts::of(&json);
        remember(&info.id, &facts);
        let mut capabilities = vec!["tools".to_string()];
        if facts.vision {
            capabilities.push("vision".into());
        }
        out.push(ModelInfo {
            id: info.id.clone(),
            label: info.display_name.clone(),
            provider: provider.to_string(),
            family: json.get("line").and_then(Value::as_str).map(str::to_owned),
            size: None,
            capabilities: Some(capabilities),
            quantization: None,
            context_max: facts.context_max,
            checkpoint: None,
        });
    }
    Ok(out)
}

/// `wait`, as the user is told it.
fn wait_text(wait: Duration) -> String {
    match wait.as_secs_f64().ceil() as u64 {
        ..=1 => "a second".into(),
        s @ ..=90 => format!("{s} seconds"),
        s @ ..=5400 => format!("{} minutes", s.div_ceil(60)),
        s => format!("{} hours", s.div_ceil(3600)),
    }
}

/// What an API error says to the user; `wait`, how long it asks to wait.
fn describe_api_error(status: u16, message: Option<&str>, wait: Option<Duration>) -> String {
    let detail = message.map(str::trim).filter(|m| !m.is_empty());
    let with = |lead: &str| match detail {
        Some(d) => format!("{lead} ({d})"),
        None => lead.to_string(),
    };
    let again = wait.map_or("in a moment".to_string(), |w| format!("in {}", wait_text(w)));
    match status {
        401 => with(
            "Anthropic didn't accept the credentials. Check the API key in Settings → Providers → \
             Anthropic, or sign in again with `ant auth login`",
        ),
        403 => with("Anthropic refused this request for these credentials"),
        429 => with(&format!("Anthropic's rate limit was reached. Try again {again}")),
        529 => with(&format!("Anthropic is overloaded right now. Try again {again}")),
        _ => format!("Anthropic HTTP {status}: {}", detail.unwrap_or("no details")),
    }
}

fn describe_call_error(e: &CallError) -> String {
    match e {
        CallError::Api(api) => describe_api_error(api.status().as_u16(), api.message(), api.retry_after()),
        CallError::Timeout(_) => "Anthropic didn't answer in time. Try again.".into(),
        CallError::Connection(e) => format!("Couldn't reach Anthropic: {e}"),
        other => format!("Anthropic request failed: {other}"),
    }
}

/// The wait to sit out before asking again, of an error that names one short
/// enough, and what the reply says meanwhile.
fn wait_asked(e: &CallError) -> Option<(Duration, String)> {
    let CallError::Api(api) = e else { return None };
    api.header(HELD)?;
    let wait = api.retry_after().filter(|w| *w <= MAX_WAIT)?;
    let why = match api.status().as_u16() {
        429 => "Anthropic's rate limit was reached",
        _ => "Anthropic is overloaded right now",
    };
    Some((wait, format!("{why}. Loach waits {}, then tries again.", wait_text(wait))))
}

fn describe_stream_error(e: &StreamError) -> String {
    format!("Anthropic stopped mid-reply: {e}")
}

/// The tool definitions as the Messages API takes them; `None` for none.
fn tools_json(tools: &[McpToolDef]) -> Option<Value> {
    (!tools.is_empty()).then(|| {
        json!(tools
            .iter()
            .map(|def| {
                let description = match def.description.as_deref() {
                    Some(d) => format!("[{}] {d}", def.server_name),
                    None => format!("[{}]", def.server_name),
                };
                json!({ "name": def.qualified_name, "description": description, "input_schema": def.input_schema })
            })
            .collect::<Vec<_>>())
    })
}

/// How the Messages API takes tool calls and their results in the history:
/// `tool_use` blocks in the assistant turn, `tool_result` blocks in the user
/// turn after it.
pub(crate) struct AnthropicShape;

impl crate::agent::Shape for AnthropicShape {
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        let mut content = Vec::new();
        if !text.is_empty() {
            content.push(json!({ "type": "text", "text": text }));
        }
        for c in calls {
            content.push(json!({ "type": "tool_use", "id": c.wire_id, "name": c.name, "input": c.wire_arguments }));
        }
        json!({ "role": "assistant", "content": content })
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        let mut result = json!({ "type": "tool_result", "tool_use_id": call.wire_id });
        if !content.is_empty() {
            result["content"] = json!(content);
        }
        json!({ "role": "user", "content": [result] })
    }

    /// A call's `input` is an object.
    fn wire_arguments(&self, arguments: &Value) -> Value {
        if arguments.is_object() {
            arguments.clone()
        } else {
            json!({})
        }
    }
}

/// The conversation as Loach keeps it for this wire: the system prompt as a
/// leading `system` message (as a sub-agent's starts, too), then user and
/// assistant turns in the Messages API's own shape. `structured`: the
/// request offers tools, so an earlier reply's calls go back as tool turns
/// rather than text (`agent::history`).
fn build_messages(req: &ChatRequest, structured: bool) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(sys) = req.system_prompt.as_deref().filter(|s| !s.trim().is_empty()) {
        out.push(json!({ "role": "system", "content": sys }));
    }
    for m in &req.messages {
        let replayed = crate::agent::replay(&AnthropicShape, m, structured);
        out.extend(replayed.turns);
        let text = replayed.text;
        match m.role.as_str() {
            "system" => {
                if !text.trim().is_empty() {
                    out.push(json!({ "role": "system", "content": text }));
                }
            }
            "assistant" => {
                // The API refuses an empty text block, and a cancelled or
                // failed send leaves an empty reply behind.
                if !text.trim().is_empty() {
                    out.push(json!({ "role": "assistant", "content": [{ "type": "text", "text": text }] }));
                }
            }
            _ => {
                let mut content: Vec<Value> = m
                    .images
                    .iter()
                    .map(|img| {
                        json!({ "type": "image", "source": {
                            "type": "base64", "media_type": super::openai::sniff_image_mime(img), "data": img,
                        }})
                    })
                    .collect();
                if !text.is_empty() {
                    content.push(json!({ "type": "text", "text": text }));
                }
                if !content.is_empty() {
                    out.push(json!({ "role": "user", "content": content }));
                }
            }
        }
    }
    out
}

/// `content` as a list of blocks: a string becomes one text block.
fn blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::Array(parts) => parts.clone(),
        Value::String(s) if s.is_empty() => Vec::new(),
        Value::String(s) => vec![json!({ "type": "text", "text": s })],
        _ => Vec::new(),
    }
}

/// The request's top-level system prompt and its messages. Every `system`
/// message goes into the system prompt, in order; a run of messages in one
/// role becomes one message, so a round's tool results go back together in
/// one user turn. The same input always gives the same output, so earlier
/// turns read the same to the API in every round.
fn split_system(messages: &[Value]) -> (Option<String>, Vec<Value>) {
    let mut system: Vec<&str> = Vec::new();
    let mut turns: Vec<Value> = Vec::new();
    for m in messages {
        let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
        let content = m.get("content").unwrap_or(&Value::Null);
        if role == "system" {
            if let Some(text) = content.as_str().filter(|t| !t.trim().is_empty()) {
                system.push(text);
            }
            continue;
        }
        let role = if role == "assistant" { "assistant" } else { "user" };
        let new_blocks = blocks(content);
        if new_blocks.is_empty() {
            continue;
        }
        match turns.last_mut() {
            Some(last) if last["role"] == role => {
                if let Some(existing) = last["content"].as_array_mut() {
                    existing.extend(new_blocks);
                }
            }
            _ => turns.push(json!({ "role": role, "content": new_blocks })),
        }
    }
    let system = (!system.is_empty()).then(|| system.join("\n\n"));
    (system, turns)
}

/// The Messages API body for one round, and the betas it needs. Fallbacks
/// go as `"default"`, which a model without them takes too: it then runs
/// alone.
#[allow(clippy::too_many_arguments)]
fn request_body(
    model: &str,
    system: Option<&str>,
    messages: Vec<Value>,
    max_tokens: u32,
    tools: Option<&Value>,
    last: bool,
    facts: &ModelFacts,
    fallbacks: bool,
) -> (Value, Vec<&'static str>) {
    let mut betas = Vec::new();
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages,
        // Caches up to the last cacheable block: every round re-sends the
        // conversation so far, and the next round reads it from the cache.
        "cache_control": { "type": "ephemeral" },
    });
    if let Some(system) = system {
        body["system"] = json!(system);
    }
    if let Some(tools) = tools {
        body["tools"] = tools.clone();
        // The last round may not call them, so a model still reaching for
        // one answers with what it has. They stay declared: the history
        // holds this reply's calls.
        if last {
            body["tool_choice"] = json!({ "type": "none" });
        }
    }
    if facts.adaptive_thinking {
        body["thinking"] = json!({
            "type": "adaptive",
            "display": "summarized",
            "block_binding": { "prefix_mismatch_behavior": "drop_block" },
        });
        betas.push(BETA_BLOCK_BINDING);
    }
    if fallbacks {
        body["fallbacks"] = json!("default");
        betas.push(BETA_FALLBACKS);
    }
    (body, betas)
}

/// `body` as the SDK's typed parameters, with `betas` in its header.
fn to_params(body: Value, betas: &[&'static str]) -> Result<MessageCreateParams, String> {
    let params: MessageCreateParams =
        serde_json::from_value(body).map_err(|e| format!("Loach built a request Anthropic's SDK refused: {e}"))?;
    Ok(betas.iter().fold(params, |p, beta| p.add_beta(*beta)))
}

/// Streamed text, as it arrives, and what to say about a wait before it.
enum Delta<'a> {
    Text(&'a str),
    Thinking(&'a str),
    Notice(String),
}

/// Send one round and read it to the end, passing its text and thinking to
/// `on_delta` as they come. `Ok(None)` when `cancel` fired first; dropping
/// the stream closes the connection. A rate limit's wait is sat out when
/// it's short enough (`wait_asked`): an agent partway through its rounds
/// goes on after it.
async fn stream_round(
    client: &Client,
    params: MessageCreateParams,
    cancel: &Notify,
    mut on_delta: impl FnMut(Delta<'_>),
) -> Result<Option<BetaMessage>, String> {
    let mut waits = 0;
    let mut stream = loop {
        let call = client.beta().messages().create_stream(params.clone()).accumulate();
        let error = select! {
            biased;
            _ = cancel.notified() => return Ok(None),
            s = call => match s {
                Ok(stream) => break stream,
                Err(e) => e,
            },
        };
        let Some((wait, notice)) = wait_asked(&error).filter(|_| waits < MAX_WAITS) else {
            return Err(describe_call_error(&error));
        };
        waits += 1;
        on_delta(Delta::Notice(notice));
        select! {
            biased;
            _ = cancel.notified() => return Ok(None),
            _ = tokio::time::sleep(wait) => {}
        }
    };
    loop {
        let next = select! {
            biased;
            _ = cancel.notified() => return Ok(None),
            n = stream.try_next() => n.map_err(|e| describe_stream_error(&e))?,
        };
        let Some(event) = next else { break };
        if let BetaMessageStreamEvent::ContentBlockDelta(e) = &event {
            match &e.delta {
                BetaContentBlockDelta::Text(d) if !d.text.is_empty() => on_delta(Delta::Text(&d.text)),
                BetaContentBlockDelta::Thinking(d) if !d.thinking.is_empty() => on_delta(Delta::Thinking(&d.thinking)),
                _ => {}
            }
        }
    }
    stream.final_message().await.map(Some).map_err(|e| describe_stream_error(&e))
}

/// How a round ended, as the API said.
#[derive(Debug, PartialEq)]
enum Stop {
    Done,
    Tools,
    MaxTokens,
    ContextWindow,
    /// The model, and any fallback after it, declined: the explanation, when
    /// the API gave one.
    Refusal(Option<String>),
}

/// A finished round, read.
struct Read {
    /// What the reply said, in its text blocks.
    text: String,
    calls: Vec<crate::agent::ToolRequest>,
    stop: Stop,
    output_tokens: u64,
    /// The assistant turn as it goes back to the API in later rounds.
    raw: Value,
}

/// Read a finished message: its text, its tool calls, why it stopped, and
/// the assistant turn for the history — every block as the API sent it,
/// except what the API refuses back. Before the last `fallback` block, only
/// text: the thinking and tool calls there came from a model that declined.
/// And no empty text blocks.
fn read_message(mut message: BetaMessage) -> Read {
    let json = serde_json::to_value(&message).unwrap_or(Value::Null);
    let stop = match json.get("stop_reason").and_then(Value::as_str) {
        Some("tool_use") => Stop::Tools,
        Some("max_tokens") => Stop::MaxTokens,
        Some("model_context_window_exceeded") => Stop::ContextWindow,
        Some("refusal") => Stop::Refusal(
            json.pointer("/stop_details/explanation").and_then(Value::as_str).map(str::to_owned),
        ),
        _ => Stop::Done,
    };
    let output_tokens = json.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0);

    let boundary = message.content.iter().rposition(|b| b.kind() == "fallback");
    let content = std::mem::take(&mut message.content);
    message.content = content
        .into_iter()
        .enumerate()
        .filter(|(i, b)| match b {
            BetaContentBlock::Text(t) => !t.text.is_empty(),
            _ => boundary.is_none_or(|at| *i >= at),
        })
        .map(|(_, b)| b)
        .collect();

    let text: String = message
        .content
        .iter()
        .filter_map(|b| match b {
            BetaContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect();
    let calls = message
        .content
        .iter()
        .filter_map(|b| match b {
            BetaContentBlock::ToolUse(call) => Some(crate::agent::ToolRequest {
                name: call.name.clone(),
                arguments: call.input.clone(),
                wire_id: call.id.clone(),
                wire_arguments: call.input.clone(),
                wire_extra: None,
            }),
            _ => None,
        })
        .collect();
    let raw = serde_json::to_value(BetaMessageParam::from(message)).unwrap_or(Value::Null);
    Read { text, calls, stop, output_tokens, raw }
}

/// What's said when Claude declined to continue `what`.
fn refusal_notice(what: &str, explanation: Option<&str>) -> String {
    match explanation.map(str::trim).filter(|e| !e.is_empty()) {
        Some(why) => format!("Claude declined to continue {what}: {why}"),
        None => format!("Claude declined to continue {what}."),
    }
}

/// The `max_tokens` a round goes out with: the chat's, or the default,
/// within the model's cap.
fn max_tokens(params: &GenerationParams, facts: &ModelFacts) -> u32 {
    let want = params.max_tokens.filter(|n| *n > 0).unwrap_or(DEFAULT_MAX_TOKENS);
    facts.max_output.map_or(want, |cap| want.min(cap))
}

#[allow(clippy::too_many_arguments)]
pub async fn chat_stream(
    app: AppHandle,
    http: reqwest::Client,
    registry: StreamRegistry,
    db: Arc<Database>,
    cancel: Arc<Notify>,
    approvals: crate::stream::ApprovalRegistry,
    req: ChatRequest,
    options: Options,
) -> Result<()> {
    let channel = event_channel(&req.stream_id);
    let fail = |message: String| {
        let _ = app.emit(&channel, StreamEvent::Error { message: message.clone() });
        registry.finish_own(&req.stream_id, &cancel);
        Err(anyhow!(message))
    };
    let client = match client(&http, options, req.api_key.as_deref()).await {
        Ok(c) => c,
        Err(e) => return fail(e),
    };
    let Some(facts) = facts_for(&client, &req.model, &cancel).await else {
        let _ = app.emit(&channel, StreamEvent::Cancelled);
        registry.finish_own(&req.stream_id, &cancel);
        return Ok(());
    };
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
    let tools_json = tools_json(&req.tools);
    let messages = build_messages(&req, tools_json.is_some());
    // Trimming has nothing to trim here: tool results are blocks inside user
    // turns, and editing them mid-reply would cost the reply its thinking.
    let budget = crate::agent::Budget::new(
        req.params.num_ctx.or(facts.context_max),
        Some(max_tokens(&req.params, &facts)),
        tools_json.as_ref().map_or(0, |t| t.to_string().chars().count()),
    );
    let mut wire = AnthropicWire {
        app: &app,
        client,
        req: &req,
        channel: channel.clone(),
        stream_id: req.stream_id.clone(),
        cancel: &cancel,
        registry: &registry,
        text_to: None,
        params: req.params.clone(),
        tools_json,
        fallbacks: options.fallbacks,
        facts,
        output_tokens: 0,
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

/// One reply's rounds with the Messages API — or a sub-agent's (`fork`).
struct AnthropicWire<'a> {
    app: &'a AppHandle,
    client: Client,
    req: &'a ChatRequest,
    /// Where its events go: the chat's channel, or a sub-agent's, which
    /// nobody listens on.
    channel: String,
    stream_id: String,
    cancel: &'a Arc<Notify>,
    registry: &'a StreamRegistry,
    /// A sub-agent's: where its text goes instead (`Fork::text_to`).
    text_to: Option<SubTextTo>,
    /// The settings it sends: the reply's, or a sub-agent's own.
    params: GenerationParams,
    tools_json: Option<Value>,
    fallbacks: bool,
    facts: ModelFacts,
    /// Tokens generated over the reply's rounds, as the API counted them.
    output_tokens: u64,
}

impl crate::agent::Wire for AnthropicWire<'_> {
    async fn round(&mut self, messages: &[Value], last: bool) -> Result<Option<crate::agent::Round>> {
        let (system, turns) = split_system(messages);
        let (body, betas) = request_body(
            &self.req.model,
            system.as_deref(),
            turns,
            max_tokens(&self.params, &self.facts),
            self.tools_json.as_ref(),
            last,
            &self.facts,
            self.fallbacks,
        );
        let streamed = match to_params(body, &betas) {
            Ok(params) => {
                let (app, channel, text_to) = (self.app, self.channel.as_str(), self.text_to.as_ref());
                stream_round(&self.client, params, self.cancel, |delta| match delta {
                    Delta::Text(t) => emit_text(app, channel, text_to, t.to_string(), false),
                    Delta::Thinking(t) => emit_text(app, channel, text_to, t.to_string(), true),
                    // On the reply, for a sub-agent's too: nothing listens
                    // on its channel.
                    Delta::Notice(text) => {
                        let _ = app.emit(&event_channel(&self.req.stream_id), StreamEvent::Notice { text });
                    }
                })
                .await
            }
            Err(e) => Err(e),
        };
        let message = match streamed {
            Ok(Some(message)) => message,
            Ok(None) => {
                let _ = self.app.emit(&self.channel, StreamEvent::Cancelled);
                self.registry.finish_own(&self.stream_id, self.cancel);
                return Ok(None);
            }
            Err(message) => {
                let _ = self.app.emit(&self.channel, StreamEvent::Error { message: message.clone() });
                self.registry.finish_own(&self.stream_id, self.cancel);
                return Err(anyhow!(message));
            }
        };
        let read = read_message(message);
        self.output_tokens += read.output_tokens;
        let end = match read.stop {
            Stop::Tools if !read.calls.is_empty() => crate::agent::RoundEnd::Tools(read.calls),
            Stop::MaxTokens => crate::agent::RoundEnd::Done(Some(CutOff::MaxTokens)),
            Stop::ContextWindow => crate::agent::RoundEnd::Done(Some(CutOff::Context)),
            Stop::Refusal(why) => {
                let what = if self.text_to.is_some() { "this task" } else { "this reply" };
                crate::agent::RoundEnd::Refused(refusal_notice(what, why.as_deref()))
            }
            Stop::Tools | Stop::Done => crate::agent::RoundEnd::Done(None),
        };
        Ok(Some(crate::agent::Round { text: read.text, end, raw: Some(read.raw) }))
    }

    fn emit_metrics(&self, app: &AppHandle, channel: &str, start: Instant, waited: Duration) {
        let tokens = u32::try_from(self.output_tokens).unwrap_or(u32::MAX);
        super::openai::emit_metrics(app, channel, tokens, start, waited);
    }

    fn fork(&self, f: crate::agent::Fork<'_>) -> Self {
        AnthropicWire {
            app: self.app,
            client: self.client.clone(),
            req: self.req,
            channel: f.channel,
            stream_id: f.stream_id,
            cancel: self.cancel,
            registry: self.registry,
            text_to: Some(f.text_to),
            params: f.params,
            tools_json: tools_json(f.tools),
            fallbacks: self.fallbacks,
            facts: self.facts.clone(),
            output_tokens: 0,
        }
    }

    fn absorb(&mut self, sub: Self) {
        self.output_tokens += sub.output_tokens;
    }
}

impl crate::agent::Shape for AnthropicWire<'_> {
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        AnthropicShape.assistant_turn(text, calls)
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        AnthropicShape.tool_turn(call, content)
    }

    fn wire_arguments(&self, arguments: &Value) -> Value {
        AnthropicShape.wire_arguments(arguments)
    }
}

/// What the last listing said of `model`, for `model_details`: its context
/// window and what it can do. Nothing before a listing.
pub(crate) fn known_details(model: &str) -> super::ModelDetails {
    let Some(facts) = facts_cache().lock().ok().and_then(|c| c.get(model).cloned()) else {
        return Default::default();
    };
    let mut capabilities = vec!["tools".to_string()];
    if facts.vision {
        capabilities.push("vision".into());
    }
    super::ModelDetails { context_max: facts.context_max, capabilities: Some(capabilities), ..Default::default() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::Shape;
    use crate::providers::{ChatMessageIn, HistoryToolCall};
    use anthropic::transport::mock::MockHttpClient;

    const MODEL: &str = "claude-opus-5-5";

    fn mock_client(api: &MockHttpClient) -> Client {
        Client::builder().api_key("test-key").http_client(api.clone()).max_retries(0).build().expect("client")
    }

    fn current() -> ModelFacts {
        ModelFacts {
            context_max: Some(1_000_000),
            max_output: Some(128_000),
            adaptive_thinking: true,
            vision: true,
        }
    }

    fn start() -> (&'static str, Value) {
        ("message_start", json!({ "type": "message_start", "message": {
            "id": "msg_1", "type": "message", "role": "assistant", "model": MODEL, "content": [],
            "stop_reason": null, "stop_sequence": null, "usage": { "input_tokens": 10, "output_tokens": 1 },
        }}))
    }

    fn block_start(index: u32, block: Value) -> (&'static str, Value) {
        ("content_block_start", json!({ "type": "content_block_start", "index": index, "content_block": block }))
    }

    fn delta(index: u32, delta: Value) -> (&'static str, Value) {
        ("content_block_delta", json!({ "type": "content_block_delta", "index": index, "delta": delta }))
    }

    fn block_stop(index: u32) -> (&'static str, Value) {
        ("content_block_stop", json!({ "type": "content_block_stop", "index": index }))
    }

    fn finish(stop: Value, output_tokens: u64) -> [(&'static str, Value); 2] {
        [
            ("message_delta", json!({ "type": "message_delta", "delta": stop, "usage": { "output_tokens": output_tokens } })),
            ("message_stop", json!({ "type": "message_stop" })),
        ]
    }

    /// Thinking (with its signature), a sentence, then a tool call whose
    /// input arrives in two pieces.
    fn tool_round_events() -> Vec<(&'static str, Value)> {
        let mut events = vec![
            start(),
            block_start(0, json!({ "type": "thinking", "thinking": "", "signature": "" })),
            delta(0, json!({ "type": "thinking_delta", "thinking": "Need the sum." })),
            delta(0, json!({ "type": "signature_delta", "signature": "c2lnLTE=" })),
            block_stop(0),
            block_start(1, json!({ "type": "text", "text": "" })),
            delta(1, json!({ "type": "text_delta", "text": "Let me add them." })),
            block_stop(1),
            block_start(2, json!({ "type": "tool_use", "id": "toolu_01", "name": "calculate", "input": {} })),
            delta(2, json!({ "type": "input_json_delta", "partial_json": "{\"expr\":" })),
            delta(2, json!({ "type": "input_json_delta", "partial_json": "\"2+2\"}" })),
            block_stop(2),
        ];
        events.extend(finish(json!({ "stop_reason": "tool_use", "stop_sequence": null }), 42));
        events
    }

    async fn run(api: &MockHttpClient, body: Value, betas: &[&'static str]) -> (Option<BetaMessage>, Vec<(bool, String)>) {
        let notify = Notify::new();
        let mut seen = Vec::new();
        let params = to_params(body, betas).expect("params");
        let message = stream_round(&mock_client(api), params, &notify, |d| match d {
            Delta::Text(t) => seen.push((false, t.to_string())),
            Delta::Thinking(t) => seen.push((true, t.to_string())),
            Delta::Notice(n) => panic!("no wait here: {n}"),
        })
        .await
        .expect("streamed");
        (message, seen)
    }

    fn user(text: &str) -> Value {
        json!({ "role": "user", "content": text })
    }

    #[test]
    fn options_default_to_fallbacks_on_and_the_stored_key() {
        assert_eq!(Options::parse(None), Options { fallbacks: true, machine_auth: false });
        assert_eq!(Options::parse(Some("{\"machine_auth\":true}")), Options { fallbacks: true, machine_auth: true });
        assert!(!Options::parse(Some("{\"fallbacks\":false}")).fallbacks);
        assert_eq!(Options::parse(Some("not json")), Options::default());
    }

    #[test]
    fn model_facts_come_from_the_models_api_entry() {
        let entry = json!({
            "id": MODEL, "max_input_tokens": 1_000_000, "max_tokens": 128_000,
            "capabilities": {
                "thinking": { "supported": true, "types": { "enabled": { "supported": false }, "adaptive": { "supported": true } } },
                "image_input": { "supported": true },
            },
        });
        assert_eq!(ModelFacts::of(&entry), current());
        // Claude Haiku 4.5: no adaptive thinking.
        let old = json!({ "id": "claude-haiku-4-5", "max_input_tokens": 200_000, "max_tokens": 64_000,
            "capabilities": { "thinking": { "types": { "adaptive": { "supported": false } } } } });
        let facts = ModelFacts::of(&old);
        assert!(!facts.adaptive_thinking && !facts.vision);
        assert_eq!((facts.context_max, facts.max_output), (Some(200_000), Some(64_000)));
    }

    #[test]
    fn max_tokens_is_the_chats_or_64k_within_the_models_cap() {
        let mut p = GenerationParams::default();
        assert_eq!(max_tokens(&p, &current()), 64_000);
        p.max_tokens = Some(8_000);
        assert_eq!(max_tokens(&p, &current()), 8_000);
        p.max_tokens = Some(500_000);
        assert_eq!(max_tokens(&p, &current()), 128_000);
        p.max_tokens = None;
        assert_eq!(max_tokens(&p, &ModelFacts { max_output: Some(32_000), ..current() }), 32_000);
    }

    #[test]
    fn the_request_carries_thinking_caching_and_fallbacks_but_no_sampling() {
        let tools = json!([{ "name": "calculate", "description": "[Built-in]", "input_schema": { "type": "object" } }]);
        let (body, betas) = request_body(MODEL, Some("Be brief."), vec![user("hi")], 64_000, Some(&tools), false, &current(), true);
        assert_eq!(body["thinking"]["type"], "adaptive");
        assert_eq!(body["thinking"]["display"], "summarized");
        assert_eq!(body["thinking"]["block_binding"]["prefix_mismatch_behavior"], "drop_block");
        assert_eq!(body["fallbacks"], "default");
        assert_eq!(body["cache_control"]["type"], "ephemeral");
        assert_eq!(body["system"], "Be brief.");
        assert_eq!(body["max_tokens"], 64_000);
        assert!(body.get("tool_choice").is_none());
        for field in ["temperature", "top_p", "top_k"] {
            assert!(body.get(field).is_none(), "{field}");
        }
        assert_eq!(betas, vec![BETA_BLOCK_BINDING, BETA_FALLBACKS]);

        // The last round: no tool calls. A model without adaptive thinking:
        // no thinking at all. Fallbacks switched off: none sent.
        let old = ModelFacts { adaptive_thinking: false, ..current() };
        let (body, betas) = request_body(MODEL, None, vec![user("hi")], 1024, Some(&tools), true, &old, true);
        assert_eq!(body["tool_choice"], json!({ "type": "none" }));
        assert!(body.get("thinking").is_none() && body.get("system").is_none());
        assert_eq!(betas, vec![BETA_FALLBACKS]);
        let (body, betas) = request_body(MODEL, None, vec![user("hi")], 1024, None, false, &current(), false);
        assert!(body.get("fallbacks").is_none() && body.get("tools").is_none());
        assert_eq!(betas, vec![BETA_BLOCK_BINDING]);
    }

    #[test]
    fn system_messages_go_on_top_and_runs_of_one_role_become_one_turn() {
        let call = crate::agent::ToolRequest {
            name: "calculate".into(),
            arguments: json!({}),
            wire_id: "toolu_1".into(),
            wire_arguments: json!({}),
            wire_extra: None,
        };
        let messages = vec![
            json!({ "role": "system", "content": "Workspace note." }),
            user("What's 2+2 and 3+3?"),
            AnthropicShape.assistant_turn("", &[call]),
            AnthropicShape.tool_turn(&crate::agent::ToolRequest { wire_id: "toolu_1".into(), ..clone_call() }, "4"),
            AnthropicShape.tool_turn(&crate::agent::ToolRequest { wire_id: "toolu_2".into(), ..clone_call() }, "6"),
            json!({ "role": "system", "content": "Later instruction." }),
            user("[Note from Loach]"),
            json!({ "role": "assistant", "content": "" }),
        ];
        let (system, turns) = split_system(&messages);
        assert_eq!(system.as_deref(), Some("Workspace note.\n\nLater instruction."));
        assert_eq!(turns.len(), 3, "{turns:#?}");
        assert_eq!(turns[0]["content"], json!([{ "type": "text", "text": "What's 2+2 and 3+3?" }]));
        let results = turns[2]["content"].as_array().expect("blocks");
        assert_eq!(results.len(), 3, "both results and the note in one user turn");
        assert_eq!(results[0]["tool_use_id"], "toolu_1");
        assert_eq!(results[1]["tool_use_id"], "toolu_2");
        assert_eq!(results[2]["text"], "[Note from Loach]");
        // The same history reads the same every round.
        assert_eq!(split_system(&messages), (system, turns));
    }

    fn clone_call() -> crate::agent::ToolRequest {
        crate::agent::ToolRequest {
            name: "calculate".into(),
            arguments: json!({}),
            wire_id: String::new(),
            wire_arguments: json!({}),
            wire_extra: None,
        }
    }

    #[test]
    fn tool_turns_take_the_messages_api_shape() {
        let call = crate::agent::ToolRequest { wire_id: "h0_0".into(), ..clone_call() };
        let turn = AnthropicShape.assistant_turn("Checking.", std::slice::from_ref(&call));
        assert_eq!(turn["content"][0], json!({ "type": "text", "text": "Checking." }));
        assert_eq!(turn["content"][1], json!({ "type": "tool_use", "id": "h0_0", "name": "calculate", "input": {} }));
        let result = AnthropicShape.tool_turn(&call, "");
        assert!(result["content"][0].get("content").is_none(), "an empty result sends no content");
        assert_eq!(AnthropicShape.wire_arguments(&json!("not an object")), json!({}));
    }

    #[test]
    fn the_history_sends_images_as_blocks_and_skips_empty_replies() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s", "provider": "anthropic", "model": MODEL, "system_prompt": "Sys.",
            "params": {},
            "messages": [
                { "role": "user", "content": "What's this?", "images": ["iVBORw0KGgo="] },
                { "role": "assistant", "content": "" },
                { "role": "user", "content": "Hello?" },
            ],
        }))
        .expect("request");
        let messages = build_messages(&req, false);
        assert_eq!(messages[0], json!({ "role": "system", "content": "Sys." }));
        assert_eq!(messages[1]["content"][0]["source"]["media_type"], "image/png");
        assert_eq!(messages[1]["content"][1]["text"], "What's this?");
        assert_eq!(messages.len(), 3, "the empty reply is left out");
        let (_, turns) = split_system(&messages);
        assert_eq!(turns.len(), 1, "two user turns in a row become one");
    }

    #[test]
    fn an_earlier_replys_calls_replay_as_tool_use_and_tool_result() {
        let m = ChatMessageIn {
            role: "assistant".into(),
            content: "It's 4.".into(),
            images: Vec::new(),
            tool_calls: vec![HistoryToolCall {
                id: "h0_0".into(),
                name: "calculate".into(),
                arguments: json!({ "expr": "2+2" }),
                result: "4".into(),
            }],
            thinking: None,
        };
        let r = crate::agent::replay(&AnthropicShape, &m, true);
        assert_eq!(r.turns[0]["content"][0]["input"], json!({ "expr": "2+2" }));
        assert_eq!(r.turns[1]["content"][0], json!({ "type": "tool_result", "tool_use_id": "h0_0", "content": "4" }));
    }

    #[tokio::test]
    async fn text_and_thinking_stream_and_the_turn_keeps_its_signature() {
        let api = MockHttpClient::new();
        let mut events = vec![
            start(),
            block_start(0, json!({ "type": "thinking", "thinking": "", "signature": "" })),
            delta(0, json!({ "type": "thinking_delta", "thinking": "The user said hi." })),
            delta(0, json!({ "type": "signature_delta", "signature": "c2ln" })),
            block_stop(0),
            block_start(1, json!({ "type": "text", "text": "" })),
            delta(1, json!({ "type": "text_delta", "text": "Hello" })),
            delta(1, json!({ "type": "text_delta", "text": " there." })),
            block_stop(1),
        ];
        events.extend(finish(json!({ "stop_reason": "end_turn", "stop_sequence": null }), 12));
        api.push_events(events);
        let (body, betas) = request_body(MODEL, Some("Sys."), vec![user("hi")], 64_000, None, false, &current(), true);
        let (message, seen) = run(&api, body, &betas).await;
        assert_eq!(
            seen,
            vec![(true, "The user said hi.".into()), (false, "Hello".into()), (false, " there.".into())]
        );
        let read = read_message(message.expect("message"));
        assert_eq!(read.text, "Hello there.");
        assert_eq!(read.stop, Stop::Done);
        assert_eq!(read.output_tokens, 12);
        assert_eq!(read.raw["role"], "assistant");
        assert_eq!(read.raw["content"][0]["signature"], "c2ln");

        let sent = api.last_request();
        let beta = sent.header("anthropic-beta").unwrap_or_default().to_string();
        assert!(beta.contains(BETA_BLOCK_BINDING) && beta.contains(BETA_FALLBACKS), "{beta}");
        let json = sent.json();
        assert_eq!(json["stream"], true);
        assert_eq!(json["thinking"]["block_binding"]["prefix_mismatch_behavior"], "drop_block");
        assert_eq!(json["fallbacks"], "default");
        assert!(json.get("temperature").is_none());
    }

    #[tokio::test]
    async fn a_tool_round_goes_back_exactly_as_it_came() {
        let api = MockHttpClient::new();
        api.push_events(tool_round_events());
        let first = vec![user("What's 2+2?")];
        let (body, betas) = request_body(MODEL, None, first.clone(), 64_000, None, false, &current(), false);
        let (message, _) = run(&api, body, &betas).await;
        let read = read_message(message.expect("message"));
        assert_eq!(read.stop, Stop::Tools);
        assert_eq!(read.calls.len(), 1);
        assert_eq!(read.calls[0].wire_id, "toolu_01");
        assert_eq!(read.calls[0].arguments, json!({ "expr": "2+2" }));
        let blocks = read.raw["content"].as_array().expect("blocks");
        assert_eq!(blocks.iter().map(|b| b["type"].as_str().unwrap_or("")).collect::<Vec<_>>(), ["thinking", "text", "tool_use"]);
        assert_eq!(blocks[0]["thinking"], "Need the sum.");
        assert_eq!(blocks[0]["signature"], "c2lnLTE=");

        // The next round sends the turn as it is, and the result after it.
        let mut history = first;
        history.push(read.raw.clone());
        history.push(AnthropicShape.tool_turn(&read.calls[0], "4"));
        api.push_events({
            let mut e = vec![start(), block_start(0, json!({ "type": "text", "text": "" })), delta(0, json!({ "type": "text_delta", "text": "4." })), block_stop(0)];
            e.extend(finish(json!({ "stop_reason": "end_turn" }), 3));
            e
        });
        let (_, turns) = split_system(&history);
        let (body, betas) = request_body(MODEL, None, turns, 64_000, None, false, &current(), false);
        let (message, _) = run(&api, body, &betas).await;
        assert_eq!(read_message(message.expect("message")).text, "4.");
        let sent = api.last_request().json();
        assert_eq!(sent["messages"][1], read.raw, "byte for byte");
        assert_eq!(sent["messages"][2]["content"][0]["tool_use_id"], "toolu_01");
    }

    #[tokio::test]
    async fn a_refusal_ends_the_round_with_its_explanation() {
        let api = MockHttpClient::new();
        let mut events = vec![start()];
        events.extend(finish(
            json!({ "stop_reason": "refusal", "stop_details": { "type": "refusal", "category": "cyber", "explanation": "Not this one." } }),
            0,
        ));
        api.push_events(events);
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), true);
        let (message, seen) = run(&api, body, &betas).await;
        assert!(seen.is_empty());
        let read = read_message(message.expect("message"));
        assert_eq!(read.stop, Stop::Refusal(Some("Not this one.".into())));
        assert_eq!(refusal_notice("this reply", Some("Not this one.")), "Claude declined to continue this reply: Not this one.");
        assert_eq!(refusal_notice("this task", None), "Claude declined to continue this task.");
    }

    #[tokio::test]
    async fn a_cut_off_round_runs_no_tools() {
        let api = MockHttpClient::new();
        let mut events = tool_round_events();
        let len = events.len();
        events[len - 2] = ("message_delta", json!({ "type": "message_delta", "delta": { "stop_reason": "max_tokens" }, "usage": { "output_tokens": 1024 } }));
        api.push_events(events);
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), false);
        let (message, _) = run(&api, body, &betas).await;
        let read = read_message(message.expect("message"));
        assert_eq!(read.stop, Stop::MaxTokens);
    }

    #[tokio::test]
    async fn after_a_fallback_only_the_serving_models_thinking_and_calls_go_back() {
        let api = MockHttpClient::new();
        let mut events = vec![
            start(),
            block_start(0, json!({ "type": "thinking", "thinking": "", "signature": "" })),
            delta(0, json!({ "type": "thinking_delta", "thinking": "first model" })),
            delta(0, json!({ "type": "signature_delta", "signature": "QQ==" })),
            block_stop(0),
            block_start(1, json!({ "type": "text", "text": "" })),
            delta(1, json!({ "type": "text_delta", "text": "Part one, " })),
            block_stop(1),
            block_start(2, json!({ "type": "fallback", "from": { "model": MODEL }, "to": { "model": "claude-opus-5" },
                "trigger": { "category": "cyber" } })),
            block_stop(2),
            block_start(3, json!({ "type": "thinking", "thinking": "", "signature": "" })),
            delta(3, json!({ "type": "thinking_delta", "thinking": "second model" })),
            delta(3, json!({ "type": "signature_delta", "signature": "Qg==" })),
            block_stop(3),
            block_start(4, json!({ "type": "text", "text": "" })),
            delta(4, json!({ "type": "text_delta", "text": "part two." })),
            block_stop(4),
            block_start(5, json!({ "type": "tool_use", "id": "toolu_b", "name": "calculate", "input": {} })),
            delta(5, json!({ "type": "input_json_delta", "partial_json": "{}" })),
            block_stop(5),
        ];
        events.extend(finish(json!({ "stop_reason": "tool_use" }), 20));
        api.push_events(events);
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), true);
        let (message, _) = run(&api, body, &betas).await;
        let read = read_message(message.expect("message"));
        let kinds: Vec<&str> =
            read.raw["content"].as_array().expect("blocks").iter().map(|b| b["type"].as_str().unwrap_or("")).collect();
        assert_eq!(kinds, ["text", "fallback", "thinking", "text", "tool_use"]);
        assert_eq!(read.raw["content"][2]["thinking"], "second model");
        assert_eq!(read.text, "Part one, part two.");
        assert_eq!(read.calls.len(), 1);
        assert_eq!(read.calls[0].wire_id, "toolu_b");
    }

    #[tokio::test]
    async fn stop_closes_a_round_that_hasnt_answered() {
        let api = MockHttpClient::new();
        api.push_stall();
        let notify = Arc::new(Notify::new());
        let stopper = notify.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            stopper.notify_waiters();
        });
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), false);
        let out = stream_round(&mock_client(&api), to_params(body, &betas).expect("params"), &notify, |_| {}).await;
        assert!(matches!(out, Ok(None)));
    }

    #[tokio::test]
    async fn an_api_error_says_what_to_do() {
        let api = MockHttpClient::new();
        api.push_json(401, json!({ "type": "error", "error": { "type": "authentication_error", "message": "invalid x-api-key" } }));
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), false);
        let out = stream_round(&mock_client(&api), to_params(body, &betas).expect("params"), &Notify::new(), |_| {}).await;
        let message = out.expect_err("refused");
        assert!(message.contains("didn't accept the credentials"), "{message}");
        assert!(message.contains("invalid x-api-key"), "{message}");
        assert!(!message.contains("test-key"));
    }

    /// The SDK waited out whatever a rate limit asked for, unsaid. Only a
    /// wait of a few seconds is still its own.
    #[test]
    fn a_long_wait_comes_back_instead_of_being_sat_out() {
        let held = |pairs: &[(&'static str, &'static str)]| {
            let mut h = ahttp::HeaderMap::new();
            for (k, v) in pairs {
                h.insert(*k, ahttp::HeaderValue::from_static(v));
            }
            hold_long_waits(&mut h);
            (h.contains_key(HELD), h.get("x-should-retry").map(|v| v.to_str().unwrap().to_string()))
        };
        let off = Some("false".to_string());
        assert_eq!(held(&[("retry-after", "3")]), (false, None));
        assert_eq!(held(&[]), (false, None));
        assert_eq!(held(&[("retry-after", "40"), ("x-should-retry", "true")]), (true, off.clone()));
        assert_eq!(held(&[("retry-after-ms", "40000"), ("retry-after", "1")]), (true, off.clone()));
        assert_eq!(held(&[("retry-after", "Wed, 21 Oct 2099 07:28:00 GMT")]), (true, off.clone()));
        // Anthropic's own "don't" is never waited out.
        assert_eq!(held(&[("retry-after", "40"), ("x-should-retry", "false")]), (false, off));
    }

    fn limited(api: &MockHttpClient, wait: (&'static str, &'static str)) {
        let body = json!({ "type": "error", "error": { "type": "rate_limit_error", "message": "too many tokens" } });
        let response = ahttp::Response::builder()
            .status(429)
            .header("content-type", "application/json")
            .header("x-should-retry", "false")
            .header(HELD, "1")
            .header(wait.0, wait.1)
            .body(body.to_string())
            .unwrap();
        api.push_response(response);
    }

    async fn limited_round(api: &MockHttpClient, cancel: &Notify) -> (Result<Option<BetaMessage>, String>, Vec<String>) {
        let (body, betas) = request_body(MODEL, None, vec![user("x")], 1024, None, false, &current(), false);
        let mut notices = Vec::new();
        let out = stream_round(&mock_client(api), to_params(body, &betas).expect("params"), cancel, |d| {
            if let Delta::Notice(n) = d {
                notices.push(n);
            }
        })
        .await;
        (out, notices)
    }

    #[tokio::test]
    async fn a_short_enough_rate_limit_is_said_and_waited_out() {
        let api = MockHttpClient::new();
        limited(&api, ("retry-after-ms", "20"));
        api.push_events(tool_round_events());
        let (out, notices) = limited_round(&api, &Notify::new()).await;
        assert!(matches!(out, Ok(Some(_))), "{out:?}");
        assert_eq!(notices, ["Anthropic's rate limit was reached. Loach waits a second, then tries again."]);

        // Twice at most, then it's the reply's error.
        for _ in 0..3 {
            limited(&api, ("retry-after-ms", "20"));
        }
        let (out, notices) = limited_round(&api, &Notify::new()).await;
        assert!(out.unwrap_err().contains("rate limit was reached"));
        assert_eq!(notices.len(), 2);

        // Too long to wait: the error says how long.
        limited(&api, ("retry-after", "600"));
        let (out, notices) = limited_round(&api, &Notify::new()).await;
        assert_eq!(out.unwrap_err(), "Anthropic's rate limit was reached. Try again in 10 minutes (too many tokens)");
        assert_eq!(notices, Vec::<String>::new());
    }

    #[tokio::test]
    async fn stop_ends_a_rate_limits_wait() {
        let api = MockHttpClient::new();
        limited(&api, ("retry-after", "50"));
        let notify = Arc::new(Notify::new());
        let stopper = notify.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            stopper.notify_one();
        });
        let (out, notices) = limited_round(&api, &notify).await;
        assert!(matches!(out, Ok(None)));
        assert_eq!(notices, ["Anthropic's rate limit was reached. Loach waits 50 seconds, then tries again."]);
    }

    #[test]
    fn no_key_and_no_sign_in_is_refused_before_any_request() {
        let rt = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
        let out = rt.block_on(client(&reqwest::Client::new(), Options::default(), Some("  ")));
        assert_eq!(out.err().as_deref(), Some(NO_CREDENTIALS));
    }
}
