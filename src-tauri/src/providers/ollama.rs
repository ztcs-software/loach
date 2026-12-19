use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::select;

use super::{ChatRequest, GenerationParams, ModelInfo};
use crate::db::Database;
use crate::mcp::McpToolDef;
use crate::stream::{
    admin_channel, emit_text, event_channel, AdminEvent, CutOff, StreamEvent, StreamRegistry, SubTextTo,
};

/// Per-line ceiling for the NDJSON / SSE pump. A well-behaved provider sends
/// frames in the low-kilobytes range; this cap is generous enough to fit any
/// realistic Ollama progress / chat chunk while still catching a stream that
/// never delivers a newline (broken proxy, ratelimit page, etc.) before it
/// fills memory.
const MAX_LINE_BYTES: usize = 1024 * 1024; // 1 MiB

/// Per-request ceiling for admin calls (show / delete / copy / probe /
/// list_models / unload / preload). The shared `reqwest::Client` in
/// `AppState` is built without a default timeout because the chat-stream
/// path needs unbounded wall-clock for long generations — so admin calls
/// have to apply their own. 30 s is well above any healthy local Ollama
/// response and short enough that the UI doesn't appear hung if the
/// server is wedged. Pull / create are streamed and skip this cap; their
/// progress events keep the user informed.
const ADMIN_TIMEOUT: Duration = Duration::from_secs(30);
/// Shorter wall-clock for the "is Ollama up?" health check. A real Ollama
/// answers `/api/tags` in single-digit ms; if we have to wait 5 s the
/// answer for UX purposes is "no, treat it as down".
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Hard ceiling on tool calls accumulated in a single turn. Mirrors the
/// OpenAI path's cap, for the same reason: the model server is untrusted.
const MAX_TOOL_CALLS: usize = 256;

// ---------------------------------------------------------------------------
// Model admin: show / delete / copy / pull / create
// ---------------------------------------------------------------------------
//
// These wrap the `/api/show`, `/api/delete`, `/api/copy`, `/api/pull` and
// `/api/create` endpoints. The long-running ones (pull / create) stream
// NDJSON progress frames which we re-emit as `AdminEvent::Progress` events
// on the `admin://{stream_id}` channel. Everything that mutates local state
// is gated by the user — the Models panel invokes these explicitly.

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct OllamaShowResponse {
    /// Current `Modelfile` (the plain-text recipe the model was built from).
    /// Useful for both display and as a starting point when deriving a new
    /// model — we prefill the editor with these values.
    #[serde(default)]
    pub modelfile: Option<String>,
    #[serde(default)]
    pub parameters: Option<String>,
    #[serde(default)]
    pub template: Option<String>,
    #[serde(default)]
    pub system: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
    /// Detail sub-object — families, parameter_size, quantization_level, etc.
    #[serde(default)]
    pub details: Option<serde_json::Value>,
    /// `model_info` is a k/v map with things like
    /// `general.parameter_count`, `llama.context_length`, etc.
    #[serde(default)]
    pub model_info: Option<serde_json::Value>,
    /// Capability tags reported by newer Ollama versions:
    /// `["completion", "tools", "thinking", "vision", …]`. Older Ollama
    /// builds omit the field — `default` makes us tolerant of that. The
    /// frontend uses this to gate features like the "Thinking" toggle.
    #[serde(default)]
    pub capabilities: Option<Vec<String>>,
    /// The longest context the model takes, in tokens: filled in by
    /// `model_details` (from `model_info` here, from the listing for the
    /// built-in engine). Ollama doesn't send it.
    #[serde(default)]
    pub context_max: Option<u32>,
}

pub async fn show_model(
    http: &Client,
    base_url: &str,
    name: &str,
) -> Result<OllamaShowResponse> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/show", base_url.trim_end_matches('/'));
    let body = serde_json::json!({ "name": name });
    let resp = http
        .post(url)
        .json(&body)
        .timeout(ADMIN_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let parsed: OllamaShowResponse = resp.json().await?;
    Ok(parsed)
}

pub async fn delete_model(http: &Client, base_url: &str, name: &str) -> Result<()> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/delete", base_url.trim_end_matches('/'));
    let body = serde_json::json!({ "name": name });
    let resp = http
        .delete(url)
        .json(&body)
        .timeout(ADMIN_TIMEOUT)
        .send()
        .await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        return Err(anyhow!("ollama delete failed ({status}): {text}"));
    }
    Ok(())
}

pub async fn copy_model(
    http: &Client,
    base_url: &str,
    source: &str,
    destination: &str,
) -> Result<()> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/copy", base_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "source": source,
        "destination": destination,
    });
    let resp = http
        .post(url)
        .json(&body)
        .timeout(ADMIN_TIMEOUT)
        .send()
        .await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        return Err(anyhow!("ollama copy failed ({status}): {text}"));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct ProgressChunk {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    total: Option<u64>,
    #[serde(default)]
    completed: Option<u64>,
    #[serde(default)]
    error: Option<String>,
}

/// Shared NDJSON pump used by pull / create. Re-emits every line as an
/// `AdminEvent::Progress` over the `admin://{stream_id}` channel.
///
/// Cancellation goes through the shared `StreamRegistry`: the frontend can
/// call `chat_cancel` (wrong name, same registry) — or a dedicated
/// `admin_cancel` command — to stop mid-download.
#[allow(clippy::too_many_arguments)]
async fn drive_progress_stream(
    app: AppHandle,
    registry: StreamRegistry,
    stream_id: String,
    url: String,
    body: serde_json::Value,
    http: Client,
    cancel: Arc<tokio::sync::Notify>,
    pause: Option<Arc<tokio::sync::Notify>>,
) -> Result<()> {
    // `cancel` is registered by the command BEFORE it spawns us — see
    // `ollama_pull_model`. Registering here (as this function used to) left
    // a window covering task scheduling plus `refuse_link_local_host`'s DNS
    // resolution during which `admin_cancel` found an empty registry and was
    // silently dropped, so the download ran on regardless.
    let channel = admin_channel(&stream_id);

    // Race the request against a cancel the same way the byte pump below
    // does. Without this, a Stop pressed while Ollama is still deciding to
    // answer does nothing until headers arrive.
    let resp = tokio::select! {
        biased;
        _ = cancel.notified() => {
            let _ = app.emit(&channel, AdminEvent::Cancelled);
            registry.finish_own(&stream_id, &cancel);
            return Ok(());
        }
        r = http.post(&url).json(&body).send() => r,
    };
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            let _ = app.emit(
                &channel,
                AdminEvent::Error {
                    message: format!("Ollama request failed: {e}"),
                },
            );
            registry.finish_own(&stream_id, &cancel);
            return Err(e.into());
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        let _ = app.emit(
            &channel,
            AdminEvent::Error {
                message: format!("Ollama HTTP {status}: {text}"),
            },
        );
        registry.finish_own(&stream_id, &cancel);
        return Err(anyhow!("ollama http error"));
    }

    let mut byte_stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();

    loop {
        select! {
            biased;
            // A pause is a stop that says so: Ollama keeps the layers it
            // fetched, and pulling the same tag again resumes from them.
            _ = async { pause.as_ref().unwrap().notified().await }, if pause.is_some() => {
                drop(byte_stream);
                let _ = app.emit(&channel, AdminEvent::Paused);
                registry.finish_own(&stream_id, &cancel);
                return Ok(());
            }
            _ = cancel.notified() => {
                // Explicitly drop the response stream BEFORE returning so
                // reqwest closes the underlying TCP connection right away.
                // If we just `return Ok(())`, the stream is still dropped
                // by stack unwind, but doing it here makes the intent
                // obvious and guarantees the connection close happens
                // before any further work on the calling task — which
                // gives the server-side pull the earliest possible chance
                // to notice the client gave up and abort the download.
                drop(byte_stream);
                let _ = app.emit(&channel, AdminEvent::Cancelled);
                registry.finish_own(&stream_id, &cancel);
                return Ok(());
            }
            maybe = byte_stream.next() => {
                match maybe {
                    Some(Ok(chunk)) => {
                        buf.extend_from_slice(&chunk);
                        // Guard against a stream that never delivers a newline
                        // (broken proxy, HTML 5xx page, etc.). Cap the buffer
                        // between newlines so it can't grow without bound.
                        if buf.len() > MAX_LINE_BYTES && !buf.contains(&b'\n') {
                            let _ = app.emit(
                                &channel,
                                AdminEvent::Error {
                                    message: format!(
                                        "stream exceeded {} bytes without a frame delimiter — aborting",
                                        MAX_LINE_BYTES
                                    ),
                                },
                            );
                            registry.finish_own(&stream_id, &cancel);
                            return Err(anyhow!("ollama admin stream frame too large"));
                        }
                        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                            let line: Vec<u8> = buf.drain(..=pos).collect();
                            let line = &line[..line.len() - 1];
                            if line.is_empty() { continue; }
                            match serde_json::from_slice::<ProgressChunk>(line) {
                                Ok(parsed) => {
                                    if let Some(err) = parsed.error {
                                        let _ = app.emit(
                                            &channel,
                                            AdminEvent::Error { message: err },
                                        );
                                        registry.finish_own(&stream_id, &cancel);
                                        return Ok(());
                                    }
                                    let status = parsed.status.unwrap_or_else(|| "working".into());
                                    let done_now = status == "success";
                                    let _ = app.emit(
                                        &channel,
                                        AdminEvent::Progress {
                                            status,
                                            digest: parsed.digest,
                                            total: parsed.total,
                                            completed: parsed.completed,
                                        },
                                    );
                                    if done_now {
                                        let _ = app.emit(&channel, AdminEvent::Done);
                                        registry.finish_own(&stream_id, &cancel);
                                        return Ok(());
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!("ollama admin parse error: {e}");
                                }
                            }
                        }
                    }
                    Some(Err(e)) => {
                        let _ = app.emit(
                            &channel,
                            AdminEvent::Error { message: format!("stream error: {e}") },
                        );
                        registry.finish_own(&stream_id, &cancel);
                        return Err(e.into());
                    }
                    None => {
                        // Body ended without an explicit `{"status":"success"}` —
                        // treat EOF as a successful completion so callers don't
                        // hang forever on a silently-closed connection.
                        let _ = app.emit(&channel, AdminEvent::Done);
                        registry.finish_own(&stream_id, &cancel);
                        return Ok(());
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn pull_model(
    app: AppHandle,
    http: Client,
    registry: StreamRegistry,
    base_url: &str,
    name: &str,
    stream_id: String,
    cancel: Arc<tokio::sync::Notify>,
    pause: Arc<tokio::sync::Notify>,
) -> Result<()> {
    if !admin_host_ok(&app, &registry, base_url, &stream_id, &cancel).await {
        return Ok(());
    }
    let url = format!("{}/api/pull", base_url.trim_end_matches('/'));
    let body = serde_json::json!({ "name": name, "stream": true });
    drive_progress_stream(app, registry, stream_id, url, body, http, cancel, Some(pause)).await
}

/// The link-local screen before a pull or create, raced against Stop.
/// False when the run ends here — refused (an Error, as an in-flight admin
/// failure is shown) or stopped (Cancelled) — with the registry slot
/// finished.
async fn admin_host_ok(
    app: &AppHandle,
    registry: &StreamRegistry,
    base_url: &str,
    stream_id: &str,
    cancel: &Arc<tokio::sync::Notify>,
) -> bool {
    let event = match super::screen_host(base_url, cancel).await {
        Some(Ok(())) => return true,
        Some(Err(message)) => AdminEvent::Error { message },
        None => AdminEvent::Cancelled,
    };
    let _ = app.emit(&admin_channel(stream_id), event);
    registry.finish_own(stream_id, cancel);
    false
}

#[allow(clippy::too_many_arguments)]
pub async fn create_model(
    app: AppHandle,
    http: Client,
    registry: StreamRegistry,
    base_url: &str,
    name: &str,
    modelfile: &str,
    stream_id: String,
    cancel: Arc<tokio::sync::Notify>,
) -> Result<()> {
    if !admin_host_ok(&app, &registry, base_url, &stream_id, &cancel).await {
        return Ok(());
    }
    let url = format!("{}/api/create", base_url.trim_end_matches('/'));
    // Ollama 0.5.5 replaced `/api/create`'s raw `modelfile` field with
    // structured ones (`from`, `system`, `template`, `parameters`) and
    // rejects a request without `from`. Send both: current servers read the
    // structured fields, older ones ignore them and read `modelfile`.
    // `stream: true` keeps the NDJSON progress frames flowing.
    let mut body = match create_fields(modelfile) {
        Ok(fields) => Value::Object(fields),
        Err(e) => {
            let _ = app.emit(
                &admin_channel(&stream_id),
                AdminEvent::Error {
                    message: format!("Couldn't read the Modelfile: {e}"),
                },
            );
            registry.finish_own(&stream_id, &cancel);
            return Ok(());
        }
    };
    body["model"] = json!(name);
    body["name"] = json!(name);
    body["modelfile"] = json!(modelfile);
    body["stream"] = json!(true);
    drive_progress_stream(app, registry, stream_id, url, body, http, cancel, None).await
}

/// Split the Models editor's Modelfile into `/api/create`'s structured
/// fields. Covers the directives `buildModelfile` (src/lib/modelfile.ts)
/// emits: FROM; SYSTEM and TEMPLATE, `"""`-quoted and possibly multi-line;
/// and PARAMETER, numeric except `stop`, whose quoted values collect into a
/// list.
fn create_fields(modelfile: &str) -> std::result::Result<serde_json::Map<String, Value>, String> {
    let mut out = serde_json::Map::new();
    let mut params = serde_json::Map::new();
    let mut stops: Vec<Value> = Vec::new();
    let mut rest = modelfile;
    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        let split = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let (directive, after) = rest.split_at(split);
        match directive.to_ascii_uppercase().as_str() {
            "FROM" => {
                let (line, next) = take_line(after);
                out.insert("from".into(), json!(line.trim()));
                rest = next;
            }
            d @ ("SYSTEM" | "TEMPLATE") => {
                let after = after.trim_start_matches([' ', '\t']);
                let (value, next) = match after.strip_prefix("\"\"\"") {
                    Some(block) => {
                        let first = block
                            .find("\"\"\"")
                            .ok_or_else(|| format!("{d} block has no closing \"\"\""))?;
                        // The close is the last `"""` of a run of quotes: a
                        // body ending in `"` (`Answer with "OK"`) makes
                        // `""""`, and closing at the first one cut the body's
                        // quote off and read it as a directive.
                        let run = block[first..].bytes().take_while(|&b| b == b'"').count();
                        let end = first + run - 3;
                        (&block[..end], &block[end + 3..])
                    }
                    None => {
                        let (line, next) = take_line(after);
                        (line.trim(), next)
                    }
                };
                out.insert(d.to_ascii_lowercase(), json!(value));
                rest = next;
            }
            "PARAMETER" => {
                let (line, next) = take_line(after);
                rest = next;
                let line = line.trim();
                let (key, value) = line
                    .split_once(char::is_whitespace)
                    .ok_or_else(|| format!("PARAMETER `{line}` has no value"))?;
                let value = value.trim();
                if key == "stop" {
                    stops.push(json!(unquote(value)));
                } else if let Ok(n) = value.parse::<i64>() {
                    params.insert(key.into(), json!(n));
                } else if let Ok(f) = value.parse::<f64>() {
                    params.insert(key.into(), json!(f));
                } else {
                    return Err(format!("PARAMETER {key} isn't a number: {value}"));
                }
            }
            other => return Err(format!("unsupported directive `{other}`")),
        }
    }
    if !out.contains_key("from") {
        return Err("no FROM line".into());
    }
    if !stops.is_empty() {
        params.insert("stop".into(), Value::Array(stops));
    }
    if !params.is_empty() {
        out.insert("parameters".into(), Value::Object(params));
    }
    Ok(out)
}

fn take_line(s: &str) -> (&str, &str) {
    match s.find('\n') {
        Some(i) => (&s[..i], &s[i + 1..]),
        None => (s, ""),
    }
}

/// `"a\"b"` → `a"b`: reverses the quoting `buildModelfile` applies to `stop`
/// — a JSON string, so `"\n\nUser:"` is two newlines and `User:`, as the
/// model's own Modelfile meant it. Taking `\n` for a plain `n` turned a
/// re-saved model's turn-boundary stop into text it never meets.
fn unquote(v: &str) -> String {
    if v.starts_with('"') {
        if let Ok(s) = serde_json::from_str::<String>(v) {
            return s;
        }
    }
    let inner = v
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(v);
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(escaped) = chars.next() {
                out.push(escaped);
                continue;
            }
        }
        out.push(c);
    }
    out
}

#[derive(Debug, Deserialize)]
struct TagsResponse {
    models: Vec<TagModel>,
}

#[derive(Debug, Deserialize)]
struct TagModel {
    name: String,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    details: Option<TagDetails>,
}

#[derive(Debug, Deserialize)]
struct TagDetails {
    #[serde(default)]
    family: Option<String>,
}

pub async fn probe(http: &Client, base_url: &str) -> bool {
    // SSRF guard: refuse to probe link-local even though `probe` returns
    // a bool. Without this the renderer could call `ollama_probe` against
    // 169.254.169.254 (or fe80::/10) and use the boolean response as a
    // cheap detector for a reachable cloud-metadata service.
    if super::refuse_link_local_host(base_url).await.is_err() {
        return false;
    }
    http.get(format!("{}/api/tags", base_url.trim_end_matches('/')))
        .timeout(PROBE_TIMEOUT)
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

pub async fn list_models(http: &Client, base_url: &str) -> Result<Vec<ModelInfo>> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/tags", base_url.trim_end_matches('/'));
    let resp = http
        .get(url)
        .timeout(ADMIN_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let body: TagsResponse = resp.json().await?;
    Ok(body
        .models
        .into_iter()
        .map(|m| ModelInfo {
            id: m.name.clone(),
            label: m.name,
            provider: "ollama".into(),
            family: m.details.and_then(|d| d.family),
            size: m.size,
            capabilities: None,
            context_max: None,
        })
        .collect())
}

/// Unload a model from VRAM by sending an empty chat with keep_alive=0.
pub async fn unload_model(http: &Client, base_url: &str, model: &str) -> Result<()> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/chat", base_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "model": model,
        "messages": [],
        "stream": false,
        "keep_alive": 0,
    });
    // Unlike `preload_model`, this is an explicit user action from the
    // Models panel — swallowing the outcome reported success no matter what
    // happened (connection refused, unknown model, HTTP 500), so the UI
    // cheerfully said "unloaded" while the model stayed resident.
    let resp = http
        .post(url)
        .json(&body)
        .timeout(ADMIN_TIMEOUT)
        .send()
        .await
        .map_err(|e| anyhow!("couldn't reach Ollama to unload `{model}`: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        return Err(anyhow!("Ollama refused to unload `{model}` (HTTP {status}): {text}"));
    }
    Ok(())
}

/// The models Ollama has loaded now (`/api/ps`), by name.
pub async fn running_models(http: &Client, base_url: &str) -> Result<Vec<String>> {
    #[derive(Deserialize)]
    struct Ps {
        #[serde(default, deserialize_with = "super::null_as_empty")]
        models: Vec<PsModel>,
    }
    #[derive(Deserialize)]
    struct PsModel {
        #[serde(default)]
        name: String,
    }
    super::refuse_link_local_host(base_url).await.map_err(|e| anyhow!(e))?;
    let ps: Ps = http
        .get(format!("{}/api/ps", base_url.trim_end_matches('/')))
        .timeout(PROBE_TIMEOUT)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(ps.models.into_iter().map(|m| m.name).filter(|n| !n.is_empty()).collect())
}

/// Preload a model into VRAM by sending an empty chat. `keep_alive` controls
/// how long Ollama keeps it resident after the warm completes — pass the
/// user's configured value so the model survives until their first real
/// request even if that's more than Ollama's built-in 5-minute default away
/// (`None` falls back to that default). Errors are swallowed — preload is
/// best-effort and must never block app startup if Ollama is unreachable or
/// the model is missing.
pub async fn preload_model(
    http: &Client,
    base_url: &str,
    model: &str,
    keep_alive: Option<Value>,
    options: Option<Value>,
) -> Result<()> {
    super::refuse_link_local_host(base_url)
        .await
        .map_err(|e| anyhow!(e))?;
    let url = format!("{}/api/chat", base_url.trim_end_matches('/'));
    let mut body = serde_json::json!({
        "model": model,
        "messages": [],
        "stream": false,
    });
    if let Some(ka) = keep_alive {
        body["keep_alive"] = ka;
    }
    // Warm the runner with the same options the first real request will send
    // (num_ctx above all) so Ollama doesn't have to reallocate the KV cache —
    // i.e. reload the model — on that first message.
    if let Some(opts) = options {
        body["options"] = opts;
    }
    // Preload can legitimately take longer than ADMIN_TIMEOUT for large
    // models (a 70 B model cold-loading from disk easily exceeds 30 s),
    // so give it a more generous ceiling. Still bounded so a wedged
    // Ollama can't hang the loader forever.
    let _ = http
        .post(url)
        .json(&body)
        .timeout(Duration::from_secs(120))
        .send()
        .await;
    Ok(())
}

#[derive(Debug, Deserialize)]
struct OllamaChunk {
    #[serde(default)]
    message: Option<OllamaChunkMsg>,
    #[serde(default)]
    done: bool,
    /// Authoritative token count from the trailing `done: true` chunk.
    /// Ollama only populates this on the final frame; intermediate
    /// chunks leave it None. Preferred over our per-chunk approximation
    /// (`total_tokens += 1` per non-empty content delta) because the
    /// chunk counter undercounts when a single chunk carries multiple
    /// tokens — which happens routinely on faster local models.
    #[serde(default)]
    eval_count: Option<u32>,
    /// Pure decode time in nanoseconds from the final `done: true` chunk
    /// (`eval_duration`). Paired with `eval_count` it gives the true generation
    /// rate — unlike wall-clock, which also folds in model load, prompt
    /// evaluation, and tool round-trips. `None` on intermediate chunks and on
    /// builds that don't report it.
    #[serde(default)]
    eval_duration: Option<u64>,
    /// What went wrong when Ollama fails mid-reply (the runner crashed or
    /// ran out of memory): it writes one last `{"error":"…"}` line and
    /// closes the stream without a `done: true`. Read as an empty chunk,
    /// that cut-off reply ended as a normal completion.
    #[serde(default)]
    error: Option<String>,
    /// Why the final `done: true` chunk ended the reply: `stop`, or `length`
    /// when it reached `num_predict` (the Max tokens setting) — or filled
    /// the context window, which Ollama reports the same way.
    #[serde(default)]
    done_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OllamaChunkMsg {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    thinking: Option<String>,
    /// Tool calls a tool-capable model emits. Ollama places them on the
    /// final chunk (where `done: true`), not interleaved with content
    /// tokens, so we only need to inspect them once per turn. An explicit
    /// `null` (a proxy re-serialising the chunks) is no calls: failing it
    /// dropped the whole line, content and all.
    #[serde(default, deserialize_with = "super::null_as_empty")]
    tool_calls: Vec<OllamaToolCall>,
}

#[derive(Debug, Deserialize, Clone)]
struct OllamaToolCall {
    #[serde(default)]
    function: Option<OllamaToolFn>,
}

#[derive(Debug, Deserialize, Clone)]
struct OllamaToolFn {
    #[serde(default, deserialize_with = "super::null_as_empty")]
    name: String,
    /// Ollama returns this as a parsed JSON object; some forks return a
    /// stringified JSON. `Value` covers both shapes — we re-stringify if
    /// needed before forwarding to the MCP server.
    #[serde(default)]
    arguments: Value,
}

/// Outcome of one provider round-trip. `Done` means the model returned a
/// terminal reply (no more tool calls); `Tools` means the model wants us
/// to run tools and call back with the results.
enum TurnOutcome {
    Done,
    Tools(Vec<OllamaToolCall>),
}

pub async fn chat_stream(
    app: AppHandle,
    http: Client,
    registry: StreamRegistry,
    db: Arc<Database>,
    cancel: Arc<tokio::sync::Notify>,
    approvals: crate::stream::ApprovalRegistry,
    req: ChatRequest,
) -> Result<()> {
    // The cancel Notify is already registered upstream in
    // `commands::chat_stream` — we receive the handle directly rather
    // than re-registering, so cancels arriving during the pre-stream
    // MCP aggregation phase aren't lost.
    let channel = event_channel(&req.stream_id);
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
    };

    // Defense-in-depth SSRF guard. Identical rationale to the OpenAI
    // path — reject link-local addresses (cloud-metadata services live
    // there) while allowing loopback, RFC 1918, CGNAT, and public IPs.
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

    let tools_json = tools_json(&req.tools);

    // How long Ollama should keep this model resident after the request.
    // Read once per stream from the global setting and sent on every round
    // so each round-trip resets the idle timer. Unset → omit the field and
    // let Ollama apply its 5-minute default (Loach's pre-setting behaviour).
    let keep_alive: Option<Value> = db
        .get_setting("ollama_keep_alive")
        .ok()
        .flatten()
        .as_deref()
        .and_then(keep_alive_value);

    let budget = crate::agent::Budget::new(
        req.params.num_ctx,
        req.params.max_tokens,
        tools_json.as_ref().map_or(0, |t| t.to_string().chars().count()),
    );
    let mut wire = OllamaWire {
        app: &app,
        http: &http,
        req: &req,
        channel: channel.clone(),
        stream_id: req.stream_id.clone(),
        cancel: &cancel,
        registry: &registry,
        text_to: None,
        options: build_options(&req.params),
        think: req.params.think,
        tools_json,
        keep_alive,
        think_dropped: false,
        total_tokens: 0,
        reported_tokens: None,
        reported_eval_ns: None,
    };
    let messages = build_messages(&req, wire.tools_json.is_some());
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

/// The tool definitions as `/api/chat` takes them; `None` for none.
fn tools_json(tools: &[McpToolDef]) -> Option<Value> {
    (!tools.is_empty()).then(|| json!(tools.iter().map(ollama_tool_def).collect::<Vec<_>>()))
}

/// The conversation as `/api/chat` takes it: the system prompt, then each
/// turn — an earlier reply after the tool calls it made, when it made any
/// (`agent::history`). The agent loop appends to it as a reply's rounds go.
/// `structured`: the request offers tools, so earlier calls go back as tool
/// turns rather than text.
fn build_messages(req: &ChatRequest, structured: bool) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    if let Some(sys) = req.system_prompt.as_deref() {
        if !sys.is_empty() {
            messages.push(json!({ "role": "system", "content": sys }));
        }
    }
    for m in &req.messages {
        let replayed = crate::agent::replay(&OllamaShape, m, structured);
        let called = !replayed.turns.is_empty();
        messages.extend(replayed.turns);
        // A reply that only called tools has nothing more to say.
        if called && replayed.text.is_empty() {
            continue;
        }
        let mut msg = json!({ "role": m.role, "content": replayed.text });
        if !m.images.is_empty() {
            msg["images"] = json!(m.images);
        }
        messages.push(msg);
    }
    messages
}

/// One reply's connection to `/api/chat`, round after round — or a
/// sub-agent's (`fork`).
struct OllamaWire<'a> {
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
    options: Value,
    /// The Thinking setting: the reply's, or a sub-agent's own.
    think: Option<bool>,
    tools_json: Option<Value>,
    keep_alive: Option<Value>,
    /// The server refused `think` for this model once: it isn't sent again.
    think_dropped: bool,
    /// Content chunks streamed, the fallback token count.
    total_tokens: u32,
    /// Authoritative token count from each round's final `done: true`
    /// chunk (`eval_count`), summed. Preferred over the chunk count —
    /// faster local models routinely batch several tokens per chunk.
    reported_tokens: Option<u32>,
    /// Decode time (`eval_duration`, ns) across rounds, paired with
    /// `reported_tokens` for an accurate generation rate.
    reported_eval_ns: Option<u64>,
}

impl crate::agent::Wire for OllamaWire<'_> {
    async fn round(&mut self, messages: &[Value], last: bool) -> Result<Option<crate::agent::Round>> {
        let mut body = json!({
            "model": self.req.model,
            "messages": messages,
            "stream": true,
            "options": self.options,
        });
        if let Some(ka) = self.keep_alive.as_ref() {
            body["keep_alive"] = ka.clone();
        }
        if let Some(t) = self.think {
            if !self.think_dropped {
                body["think"] = json!(t);
            }
        }
        // The last round goes out without tools, so a model still reaching
        // for them answers with what it has — rather than asking for calls
        // that would run (and be approved) with nothing left to read them.
        if let Some(tools) = self.tools_json.as_ref().filter(|_| !last) {
            body["tools"] = tools.clone();
        }

        let mut text = String::new();
        let mut cut_off: Option<CutOff> = None;
        let outcome = run_one_turn(
            self.app,
            self.http,
            &self.req.base_url,
            &self.channel,
            self.text_to.as_ref(),
            self.cancel,
            &mut body,
            &mut self.total_tokens,
            &mut self.reported_tokens,
            &mut self.reported_eval_ns,
            &mut self.think_dropped,
            &mut text,
            &mut cut_off,
            &self.stream_id,
            self.registry,
        )
        .await?;
        Ok(outcome.map(|outcome| {
            let calls: Vec<crate::agent::ToolRequest> = match outcome {
                TurnOutcome::Done => Vec::new(),
                TurnOutcome::Tools(calls) => calls.iter().filter_map(tool_request).collect(),
            };
            let end = if calls.is_empty() {
                crate::agent::RoundEnd::Done(cut_off)
            } else {
                crate::agent::RoundEnd::Tools(calls)
            };
            crate::agent::Round { text, end }
        }))
    }

    fn emit_metrics(&self, app: &AppHandle, channel: &str, start: Instant, waited: Duration) {
        emit_metrics(
            app,
            channel,
            self.reported_tokens.unwrap_or(self.total_tokens),
            self.reported_eval_ns,
            start,
            waited,
        );
    }

    fn fork(&self, f: crate::agent::Fork<'_>) -> Self {
        OllamaWire {
            app: self.app,
            http: self.http,
            req: self.req,
            channel: f.channel,
            stream_id: f.stream_id,
            cancel: self.cancel,
            registry: self.registry,
            text_to: Some(f.text_to),
            // `params` keeps the reply's `num_ctx`: another context length
            // has Ollama reload the model.
            options: build_options(&f.params),
            think: f.params.think,
            tools_json: tools_json(f.tools),
            keep_alive: self.keep_alive.clone(),
            think_dropped: self.think_dropped,
            total_tokens: 0,
            reported_tokens: None,
            reported_eval_ns: None,
        }
    }

    fn absorb(&mut self, sub: Self) {
        // Summed as a round of this wire's own would be.
        self.total_tokens = self.total_tokens.saturating_add(sub.total_tokens);
        if let Some(n) = sub.reported_tokens {
            self.reported_tokens = Some(self.reported_tokens.unwrap_or(0).saturating_add(n));
        }
        if let Some(d) = sub.reported_eval_ns {
            self.reported_eval_ns = Some(self.reported_eval_ns.unwrap_or(0).saturating_add(d));
        }
    }
}

impl crate::agent::Shape for OllamaWire<'_> {
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        OllamaShape.assistant_turn(text, calls)
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        OllamaShape.tool_turn(call, content)
    }

    fn wire_arguments(&self, arguments: &Value) -> Value {
        OllamaShape.wire_arguments(arguments)
    }
}

/// How `/api/chat` takes tool calls and their results in the history.
struct OllamaShape;

impl crate::agent::Shape for OllamaShape {
    fn assistant_turn(&self, text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
        history_assistant(text, calls)
    }

    fn tool_turn(&self, call: &crate::agent::ToolRequest, content: &str) -> Value {
        history_tool(call, content)
    }

    fn wire_arguments(&self, arguments: &Value) -> Value {
        normalise_args(arguments)
    }
}

/// A streamed call as the agent loop runs it. `None` for an entry without a
/// `function` (seen from forks mid-stream), which has nothing to run.
fn tool_request(call: &OllamaToolCall) -> Option<crate::agent::ToolRequest> {
    let f = call.function.as_ref()?;
    let arguments = normalise_args(&f.arguments);
    Some(crate::agent::ToolRequest {
        name: f.name.clone(),
        wire_arguments: arguments.clone(),
        arguments,
        // Ollama pairs a result with its call by order and name, not id.
        wire_id: String::new(),
    })
}

/// The assistant turn that asked for `calls`. The arguments go back
/// normalised — the stringified variant some builds send confused later
/// rounds. Content is `null` when the model said nothing first: strict
/// gateways reject an empty string there; recent Ollama accepts both.
fn history_assistant(text: &str, calls: &[crate::agent::ToolRequest]) -> Value {
    json!({
        "role": "assistant",
        "content": if text.is_empty() { Value::Null } else { json!(text) },
        "tool_calls": calls
            .iter()
            .map(|c| json!({ "function": { "name": c.name, "arguments": c.wire_arguments } }))
            .collect::<Vec<_>>(),
    })
}

/// A call's result. Ollama's documented field is `name`; `tool_name` is
/// accepted by recent builds but older deploys ignore it (and then
/// mis-thread the tool reply), so both go.
fn history_tool(call: &crate::agent::ToolRequest, content: &str) -> Value {
    json!({
        "role": "tool",
        "name": call.name,
        "tool_name": call.name,
        "content": content,
    })
}

/// Run a single /api/chat round-trip. Streams tokens + thinking deltas, and
/// returns whether the model wants more tool calls (`Tools`) or has reached
/// a terminal answer (`Done`). `None` means we exited via cancellation and
/// the caller should stop immediately.
#[allow(clippy::too_many_arguments)]
async fn run_one_turn(
    app: &AppHandle,
    http: &Client,
    base_url: &str,
    channel: &str,
    text_to: Option<&SubTextTo>,
    cancel: &Arc<tokio::sync::Notify>,
    body: &mut Value,
    total_tokens: &mut u32,
    reported_tokens: &mut Option<u32>,
    reported_eval_ns: &mut Option<u64>,
    think_already_drop: &mut bool,
    turn_text: &mut String,
    cut_off: &mut Option<CutOff>,
    stream_id: &str,
    registry: &StreamRegistry,
) -> Result<Option<TurnOutcome>> {
    let url = format!("{}/api/chat", base_url.trim_end_matches('/'));
    // The Max Tokens cap this request goes out with, to tell a `length`
    // stop at it from one where the context window filled first.
    let num_predict = body["options"]["num_predict"].as_u64();
    // Race the request against a cancel. Ollama withholds response headers
    // until the model is loaded — routinely 30–120 s for a large cold model —
    // and the chat client deliberately carries no request timeout, so
    // awaiting `send()` bare made Stop a no-op for that entire window: the
    // permit sat in the registry, the UI kept spinning, and the server
    // carried on loading and generating. Dropping the in-flight future
    // closes the connection immediately.
    let sent = select! {
        biased;
        _ = cancel.notified() => {
            let _ = app.emit(channel, StreamEvent::Cancelled);
            registry.finish_own(stream_id, cancel);
            return Ok(None);
        }
        r = http.post(&url).json(body).send() => r,
    };
    let mut resp = match sent {
        Ok(r) => r,
        Err(e) => {
            let _ = app.emit(
                channel,
                StreamEvent::Error {
                    message: format!("Ollama request failed: {e}"),
                },
            );
            registry.finish_own(stream_id, cancel);
            return Err(e.into());
        }
    };

    // Safety net: older Ollama builds don't advertise the "thinking"
    // capability in /api/show, so we can't always know up front whether
    // the model supports it. If the server rejects the request
    // specifically because the model doesn't support thinking, drop the
    // flag (and remember not to re-add it on the next turn) and retry
    // once before giving up.
    if !resp.status().is_success() && body.get("think").is_some() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        if text.contains("does not support thinking") {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("think");
            }
            *think_already_drop = true;
            // Race the retry against cancel too. This is *the* request most
            // likely to sit for a minute-plus — it's the one that triggers a
            // cold model load — so awaiting it bare made Stop inert for the
            // whole window, which is exactly what the select! above exists
            // to prevent.
            let retried = select! {
                biased;
                _ = cancel.notified() => {
                    let _ = app.emit(channel, StreamEvent::Cancelled);
                    registry.finish_own(stream_id, cancel);
                    return Ok(None);
                }
                r = http.post(&url).json(body).send() => r,
            };
            resp = match retried {
                Ok(r) => r,
                Err(e) => {
                    let _ = app.emit(
                        channel,
                        StreamEvent::Error {
                            message: format!("Ollama request failed: {e}"),
                        },
                    );
                    registry.finish_own(stream_id, cancel);
                    return Err(e.into());
                }
            };
        } else {
            // The error says what the event does: a sub-agent's event goes
            // to a channel nothing listens on, and its `delegate` card shows
            // the error instead.
            let message = format!("Ollama HTTP {status}: {text}");
            let _ = app.emit(channel, StreamEvent::Error { message: message.clone() });
            registry.finish_own(stream_id, cancel);
            return Err(anyhow!(message));
        }
    }

    if !resp.status().is_success() {
        let status = resp.status();
        let text = super::error_body(resp).await;
        let message = format!("Ollama HTTP {status}: {text}");
        let _ = app.emit(channel, StreamEvent::Error { message: message.clone() });
        registry.finish_own(stream_id, cancel);
        return Err(anyhow!(message));
    }

    let mut byte_stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut pending_tool_calls: Vec<OllamaToolCall> = Vec::new();
    // Per-turn eval_count snapshot, overwritten as chunks report it.
    // Ollama emits the canonical value on the final `done: true` chunk;
    // some older / forked builds emit running totals on intermediate
    // chunks too. Overwriting (not accumulating) is right within a turn —
    // we fold the final per-turn value into the session total only
    // when the turn ends, so multi-turn tool use doesn't double-count
    // and a forked build's intermediate emissions don't inflate the
    // count either.
    let mut turn_eval: Option<u32> = None;
    let mut turn_eval_duration: Option<u64> = None;

    loop {
        select! {
            biased;
            _ = cancel.notified() => {
                drop(byte_stream);
                let _ = app.emit(channel, StreamEvent::Cancelled);
                registry.finish_own(stream_id, cancel);
                return Ok(None);
            }
            maybe = byte_stream.next() => {
                match maybe {
                    Some(Ok(chunk)) => {
                        buf.extend_from_slice(&chunk);
                        if buf.len() > MAX_LINE_BYTES && !buf.contains(&b'\n') {
                            let _ = app.emit(
                                channel,
                                StreamEvent::Error {
                                    message: format!(
                                        "stream exceeded {} bytes without a frame delimiter — aborting",
                                        MAX_LINE_BYTES
                                    ),
                                },
                            );
                            registry.finish_own(stream_id, cancel);
                            return Err(anyhow!("ollama chat stream frame too large"));
                        }

                        let mut pending_token = String::new();
                        let mut pending_think = String::new();
                        let mut finished = false;
                        let mut stream_error: Option<String> = None;
                        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                            let line: Vec<u8> = buf.drain(..=pos).collect();
                            let line = &line[..line.len() - 1];
                            if line.is_empty() { continue; }
                            match serde_json::from_slice::<OllamaChunk>(line) {
                                Ok(parsed) => {
                                    if let Some(e) = parsed.error {
                                        stream_error = Some(e);
                                        break;
                                    }
                                    if let Some(n) = parsed.eval_count {
                                        turn_eval = Some(n);
                                    }
                                    if let Some(d) = parsed.eval_duration {
                                        turn_eval_duration = Some(d);
                                    }
                                    if let Some(msg) = parsed.message {
                                        if let Some(think) = msg.thinking {
                                            if !think.is_empty() {
                                                pending_think.push_str(&think);
                                            }
                                        }
                                        if let Some(delta) = msg.content {
                                            if !delta.is_empty() {
                                                *total_tokens += 1;
                                                pending_token.push_str(&delta);
                                                turn_text.push_str(&delta);
                                            }
                                        }
                                        if !msg.tool_calls.is_empty() {
                                            // Bounded like the OpenAI path's
                                            // MAX_TOOL_CALLS. The model server
                                            // is untrusted input, and every
                                            // entry here becomes a dispatched
                                            // call — a network round-trip plus
                                            // two events, run serially.
                                            let room = MAX_TOOL_CALLS
                                                .saturating_sub(pending_tool_calls.len());
                                            if room == 0 {
                                                tracing::warn!(
                                                    "ollama: tool-call flood — dropping {} past the {MAX_TOOL_CALLS} cap",
                                                    msg.tool_calls.len()
                                                );
                                            } else {
                                                pending_tool_calls.extend(
                                                    msg.tool_calls.into_iter().take(room),
                                                );
                                            }
                                        }
                                    }
                                    if parsed.done {
                                        // `length`: stopped at `num_predict`
                                        // or at the end of the context
                                        // window, not at the end of the
                                        // answer.
                                        *cut_off = (parsed.done_reason.as_deref() == Some("length"))
                                            .then(|| CutOff::of_length_stop(turn_eval, num_predict));
                                        finished = true;
                                        break;
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!("ollama parse error: {e}");
                                }
                            }
                        }
                        if !pending_think.is_empty() {
                            emit_text(app, channel, text_to, pending_think, true);
                        }
                        if !pending_token.is_empty() {
                            emit_text(app, channel, text_to, pending_token, false);
                        }
                        // The text so far went out above; the reply ends
                        // here as an error, not Done.
                        if let Some(e) = stream_error {
                            let _ = app.emit(
                                channel,
                                StreamEvent::Error { message: format!("Ollama stopped mid-reply: {e}") },
                            );
                            registry.finish_own(stream_id, cancel);
                            return Err(anyhow!("ollama stream error: {e}"));
                        }
                        if finished {
                            // Fold this turn's reported count (if any)
                            // into the session total. Done here, not
                            // inline with each chunk, so a build that
                            // emits intermediate running totals
                            // contributes its FINAL value once instead
                            // of being summed multiple times.
                            if let Some(n) = turn_eval {
                                *reported_tokens =
                                    Some(reported_tokens.unwrap_or(0).saturating_add(n));
                            }
                            if let Some(d) = turn_eval_duration {
                                *reported_eval_ns =
                                    Some(reported_eval_ns.unwrap_or(0).saturating_add(d));
                            }
                            return Ok(Some(decide_outcome(pending_tool_calls)));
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
                    None => {
                        // EOF without an explicit `done: true` — treat as a
                        // natural terminator and let the caller emit Done.
                        // Still fold any partial turn_eval / eval_duration.
                        if let Some(n) = turn_eval {
                            *reported_tokens =
                                Some(reported_tokens.unwrap_or(0).saturating_add(n));
                        }
                        if let Some(d) = turn_eval_duration {
                            *reported_eval_ns =
                                Some(reported_eval_ns.unwrap_or(0).saturating_add(d));
                        }
                        return Ok(Some(decide_outcome(pending_tool_calls)));
                    }
                }
            }
        }
    }
}

fn decide_outcome(calls: Vec<OllamaToolCall>) -> TurnOutcome {
    if calls.is_empty() {
        TurnOutcome::Done
    } else {
        TurnOutcome::Tools(calls)
    }
}

fn emit_metrics(
    app: &AppHandle,
    channel: &str,
    tokens: u32,
    eval_ns: Option<u64>,
    start: Instant,
    waited: Duration,
) {
    let elapsed = start.elapsed().as_millis() as u64;
    // The wall-clock fallback leaves out time parked on approval prompts.
    let generating = elapsed.saturating_sub(waited.as_millis() as u64);
    // Prefer Ollama's own `eval_duration` (pure decode time) so the rate
    // reflects generation speed, not the wall clock — which also folds in model
    // load, prompt evaluation, and any tool round-trips, understating tok/s
    // (badly so after a cold load). Fall back to wall-clock when the server
    // didn't report it (older builds) or nothing was generated. `elapsed_ms`
    // stays the full turn wall-clock — still useful, and unchanged on the wire.
    let tps = match eval_ns {
        Some(ns) if ns > 0 && tokens > 0 => {
            (tokens as f64) * 1_000_000_000.0 / (ns as f64)
        }
        _ if generating > 0 => (tokens as f64) * 1000.0 / (generating as f64),
        _ => 0.0,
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

/// App-default context window, mirrored from `DEFAULT_PARAMS.num_ctx` in
/// `src/types.ts`. The startup preload (in `preload.rs`) warms with this
/// value when the model's Modelfile sets no `num_ctx` and the
/// `default_num_ctx` setting is missing or unusable — the size a new chat
/// with that model then asks for. Keep in sync with the TS default.
pub const DEFAULT_NUM_CTX: u32 = 16384;

/// Build the Ollama `options` object for a preload so the warmed runner is
/// sized like the one the first real chat request will ask for. `num_ctx` is
/// the load-bearing one (a mismatch forces a KV-cache realloc, i.e. a reload);
/// `num_gpu` matters on memory-constrained setups. Returns `None`
/// when nothing is set so the request body omits `options` entirely.
pub fn preload_options(num_ctx: Option<u32>, num_gpu: Option<u32>) -> Option<Value> {
    let mut o = serde_json::Map::new();
    if let Some(v) = num_ctx {
        o.insert("num_ctx".into(), json!(v));
    }
    if let Some(v) = num_gpu {
        o.insert("num_gpu".into(), json!(v));
    }
    if o.is_empty() {
        None
    } else {
        Some(Value::Object(o))
    }
}

/// Translate the stored `ollama_keep_alive` setting string into the JSON
/// value Ollama's `keep_alive` field expects. Ollama accepts either a Go
/// duration string ("5m", "30m", "1h") or an integer number of seconds,
/// where a negative value means "keep the model resident until it is
/// explicitly unloaded". We send the until-unloaded sentinel as a JSON
/// number (`-1`) rather than the string `"-1"` because Go's
/// `time.ParseDuration` rejects a unit-less string. An empty / unset value
/// yields `None`, letting Ollama apply its built-in 5-minute idle default —
/// exactly the behaviour Loach had before this setting existed.
pub fn keep_alive_value(setting: &str) -> Option<Value> {
    let s = setting.trim();
    if s.is_empty() {
        return None;
    }
    match s.parse::<i64>() {
        Ok(n) => Some(json!(n)),
        Err(_) => Some(json!(s)),
    }
}

fn build_options(p: &GenerationParams) -> Value {
    let mut o = serde_json::Map::new();
    if let Some(v) = p.temperature {
        o.insert("temperature".into(), json!(v));
    }
    if let Some(v) = p.top_p {
        o.insert("top_p".into(), json!(v));
    }
    if let Some(v) = p.top_k {
        o.insert("top_k".into(), json!(v));
    }
    if let Some(v) = p.min_p {
        o.insert("min_p".into(), json!(v));
    }
    if let Some(v) = p.max_tokens {
        o.insert("num_predict".into(), json!(v));
    }
    if let Some(v) = p.num_ctx {
        o.insert("num_ctx".into(), json!(v));
    }
    if let Some(v) = p.repeat_penalty {
        o.insert("repeat_penalty".into(), json!(v));
    }
    if let Some(v) = p.frequency_penalty {
        o.insert("frequency_penalty".into(), json!(v));
    }
    if let Some(v) = p.presence_penalty {
        o.insert("presence_penalty".into(), json!(v));
    }
    if let Some(v) = p.seed {
        o.insert("seed".into(), json!(v));
    }
    if let Some(v) = p.num_gpu {
        o.insert("num_gpu".into(), json!(v));
    }
    Value::Object(o)
}

pub(crate) fn ollama_tool_def(def: &McpToolDef) -> Value {
    // Ollama follows the OpenAI tools schema:
    //   {"type":"function","function":{"name","description","parameters"}}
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

/// Some Ollama builds (and the OpenAI compat passes) hand `arguments` as a
/// stringified JSON instead of a parsed object. Normalise both shapes to a
/// JSON value so the dispatcher always gets the same input.
///
/// When a string can't be parsed back as JSON (malformed model output, an
/// edge-case escape, etc.) we forward it as a raw `Value::String` so the
/// tool call still happens — the tool sees a malformed input and replies
/// with an error the model can react to. We log the parse failure at
/// `warn` so users debugging "why does this tool always fail" don't have
/// to guess; the silent fallback would otherwise hide the cause.
fn normalise_args(v: &Value) -> Value {
    match v {
        Value::String(s) => match serde_json::from_str(s) {
            Ok(parsed) => parsed,
            Err(e) => {
                tracing::warn!(
                    "ollama tool call: arguments are not valid JSON ({e}); forwarding raw text"
                );
                Value::String(s.clone())
            }
        },
        Value::Null => json!({}),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B4-08: a proxy's `"tool_calls": null` (or a `null` name) is no calls,
    /// not a line to drop with its content.
    #[test]
    fn a_null_tool_call_list_keeps_the_line() {
        let chunk: OllamaChunk =
            serde_json::from_str(r#"{"message":{"content":"Hello","tool_calls":null},"done":false}"#).expect("parses");
        let msg = chunk.message.expect("message");
        assert_eq!(msg.content.as_deref(), Some("Hello"));
        assert!(msg.tool_calls.is_empty());
        let named: OllamaChunk = serde_json::from_str(
            r#"{"message":{"tool_calls":[{"function":{"name":null,"arguments":{}}}]},"done":true}"#,
        )
        .expect("parses");
        assert_eq!(named.message.unwrap().tool_calls[0].function.as_ref().unwrap().name, "");
    }

    // --- create_fields --------------------------------------------------------
    // Ollama 0.5.5+ rejects `/api/create` without the structured fields, so
    // the editor's Modelfile has to come apart cleanly.

    #[test]
    fn create_fields_splits_the_editors_modelfile() {
        let modelfile = "FROM llama3.1:8b\n\n\
            SYSTEM \"\"\"You are terse.\nAnswer in one line.\"\"\"\n\n\
            TEMPLATE \"\"\"{{ .Prompt }}\"\"\"\n\n\
            PARAMETER temperature 0.7\n\
            PARAMETER num_ctx 32768\n\
            PARAMETER stop \"<|end|>\"\n\
            PARAMETER stop \"say \\\"hi\\\" \\\\ bye\"\n";
        let fields = create_fields(modelfile).expect("parses");
        assert_eq!(fields["from"], "llama3.1:8b");
        assert_eq!(fields["system"], "You are terse.\nAnswer in one line.");
        assert_eq!(fields["template"], "{{ .Prompt }}");
        assert_eq!(
            fields["parameters"],
            json!({
                "temperature": 0.7,
                "num_ctx": 32768,
                "stop": ["<|end|>", "say \"hi\" \\ bye"],
            })
        );
    }

    /// F3-02: a body ending in `"` closed one quote early, and the stray `"`
    /// failed every save. F3-03: escapes in a stop came through as letters.
    #[test]
    fn create_fields_keeps_a_closing_quote_and_decodes_stop_escapes() {
        let modelfile = "FROM m\n\nSYSTEM \"\"\"Always answer with \"OK\"\"\"\"\n\n\
            PARAMETER stop \"\\n\\nUser:\"\n\
            PARAMETER stop \" Assistant:\\t\"\n";
        let fields = create_fields(modelfile).expect("parses");
        assert_eq!(fields["system"], "Always answer with \"OK\"");
        assert_eq!(fields["parameters"]["stop"], json!(["\n\nUser:", " Assistant:\t"]));
    }

    #[test]
    fn create_fields_omits_what_the_form_left_empty() {
        let fields = create_fields("FROM qwen3:8b\n").expect("parses");
        assert_eq!(Value::Object(fields), json!({ "from": "qwen3:8b" }));
    }

    #[test]
    fn create_fields_refuses_what_it_cant_send() {
        assert!(create_fields("PARAMETER temperature 0.7\n").is_err());
        assert!(create_fields("FROM m\nSYSTEM \"\"\"never closed\n").is_err());
        assert!(create_fields("FROM m\nADAPTER ./lora.gguf\n").is_err());
        assert!(create_fields("FROM m\nPARAMETER temperature warm\n").is_err());
    }

    // --- build_options --------------------------------------------------------
    // Ollama dropped its `low_vram` option (ollama/ollama#10574, May 2025)
    // and logs any unknown option as invalid. Loach no longer offers the
    // toggle, but chats and Spaces saved by older versions can still carry
    // `low_vram` in their parameters.

    #[test]
    fn build_options_leaves_out_a_stored_low_vram() {
        let req: ChatRequest = serde_json::from_value(json!({
            "stream_id": "s",
            "provider": "ollama",
            "model": "m",
            "base_url": "http://127.0.0.1:11434",
            "messages": [],
            "params": { "num_ctx": 4096, "num_gpu": 20, "low_vram": true },
        }))
        .expect("parameters saved by an older version still parse");
        assert_eq!(build_options(&req.params), json!({ "num_ctx": 4096, "num_gpu": 20 }));
    }

    // --- normalise_args -------------------------------------------------------
    // Ollama mainline hands `arguments` as a parsed object, but some builds
    // and the OpenAI-compat passes hand a stringified JSON. The dispatcher
    // must see one shape regardless of which fork the user runs.

    #[test]
    fn normalise_args_passes_objects_through() {
        let v = json!({"city": "Oslo"});
        assert_eq!(normalise_args(&v), v);
    }

    #[test]
    fn normalise_args_parses_stringified_json() {
        let v = Value::String(r#"{"city":"Oslo","n":2}"#.into());
        assert_eq!(normalise_args(&v), json!({"city": "Oslo", "n": 2}));
    }

    #[test]
    fn normalise_args_forwards_unparseable_strings_raw() {
        // Malformed model output still reaches the tool (which replies with
        // an error the model can react to) instead of killing the call.
        let v = Value::String("{city: Oslo}".into());
        assert_eq!(normalise_args(&v), v);
    }

    #[test]
    fn normalise_args_maps_null_to_empty_object() {
        assert_eq!(normalise_args(&Value::Null), json!({}));
    }

    // --- tool calls in the history ---------------------------------------------

    #[test]
    fn a_call_goes_back_into_the_history_with_normalised_arguments() {
        // The echo of the model's own call that we put back into the
        // transcript must carry normalised arguments — feeding the
        // stringified variant back verbatim confuses follow-up rounds.
        let call = OllamaToolCall {
            function: Some(OllamaToolFn {
                name: "get_weather".into(),
                arguments: Value::String(r#"{"city":"Oslo"}"#.into()),
            }),
        };
        let req = tool_request(&call).expect("a call with a function");
        assert_eq!(req.arguments, json!({ "city": "Oslo" }));
        assert_eq!(
            history_assistant("", std::slice::from_ref(&req)),
            json!({
                "role": "assistant",
                "content": null,
                "tool_calls": [{ "function": { "name": "get_weather", "arguments": { "city": "Oslo" } } }],
            })
        );
        assert_eq!(
            history_tool(&req, "sunny"),
            json!({ "role": "tool", "name": "get_weather", "tool_name": "get_weather", "content": "sunny" })
        );
    }

    #[test]
    fn a_call_without_a_function_has_nothing_to_run() {
        // A `tool_calls` entry with no `function` body (seen from forks
        // mid-stream) is passed over rather than run as a nameless tool.
        assert!(tool_request(&OllamaToolCall { function: None }).is_none());
    }

    // --- OllamaChunk ------------------------------------------------------------

    /// X4-04: a reply stopped at `num_predict` passed for a finished one.
    #[test]
    fn the_done_reason_is_read_and_a_cut_off_done_says_so() {
        let chunk: OllamaChunk =
            serde_json::from_str(r#"{"done":true,"done_reason":"length","eval_count":4096}"#).expect("parses");
        assert_eq!(chunk.done_reason.as_deref(), Some("length"));
        let plain: OllamaChunk = serde_json::from_str(r#"{"done":true}"#).expect("parses");
        assert_eq!(plain.done_reason, None);

        // An ordinary end is the same event as ever; a cut-off one says so.
        assert_eq!(
            serde_json::to_value(StreamEvent::Done { cut_off: None, tools: false }).unwrap(),
            json!({ "kind": "done" })
        );
        assert_eq!(
            serde_json::to_value(StreamEvent::Done { cut_off: Some(CutOff::MaxTokens), tools: false }).unwrap(),
            json!({ "kind": "done", "cut_off": "max_tokens" })
        );
        assert_eq!(
            serde_json::to_value(StreamEvent::Done { cut_off: Some(CutOff::Context), tools: true }).unwrap(),
            json!({ "kind": "done", "cut_off": "context", "tools": true })
        );
    }

    #[test]
    fn a_mid_stream_error_line_is_read_as_an_error() {
        // What Ollama writes when the runner dies mid-reply: no `done`, no
        // message — it used to parse as an empty chunk and end as Done.
        let chunk: OllamaChunk =
            serde_json::from_str(r#"{"error":"llama runner process has terminated"}"#)
                .expect("parses");
        assert_eq!(chunk.error.as_deref(), Some("llama runner process has terminated"));
        assert!(!chunk.done);
    }
}

