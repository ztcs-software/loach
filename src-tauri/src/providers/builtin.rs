//! The built-in provider: chats, model listing, downloads and loads on the
//! built-in engine (`engine`), Lemonade's `lemond` running llama.cpp.
//!
//! Chat goes over the OpenAI wire in its Lemonade dialect
//! (`openai::Dialect::Lemonade`); what this module adds around it is the
//! engine's side: the engine started (and its llama.cpp backend in place)
//! before a send, the model loaded with the chat's context size — a request
//! naming a model that isn't loaded would load it at the engine's default
//! size (Phase 0) — and the engine's port and key, which change with every
//! launch, asked of it per request.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use super::registry::ProviderKind;
use super::{ChatRequest, ModelInfo};
use crate::db::Database;
use crate::engine::client::{model_job_id, ApiError, Client, Job};
use crate::engine::{Engine, InstallProgress, Need, CANCELLED};
use crate::stream::{admin_channel, event_channel, AdminEvent, StreamEvent, StreamRegistry};

/// How often a download's job is read back for its progress. Two frames a
/// second, where `lemond`'s own stream sends ~140,000 per GB (Phase 0).
const POLL_EVERY: Duration = Duration::from_millis(500);
/// How long a paused or cancelled job gets to stop its worker.
const STOP_WAIT: Duration = Duration::from_secs(10);

/// The context size a built-in model is loaded with: the chat's (Settings'
/// default when it sets none), never over what the model takes.
pub fn context_size(requested: Option<u32>, model_max: Option<u32>) -> u32 {
    let want = requested.filter(|&n| n > 0).unwrap_or(super::ollama::DEFAULT_NUM_CTX);
    match model_max {
        Some(max) if max > 0 && max < want => max,
        _ => want,
    }
}

/// A refusal from the engine in words the user can act on. Every message
/// says "built-in engine", which the frontend's `formatProviderError` passes
/// through as it is.
pub fn describe_error(e: &ApiError) -> String {
    let hint = match (e.code.as_deref(), e.status) {
        (Some("model_not_found" | "unknown_model" | "model_not_supported"), _) => {
            "The built-in engine doesn't have this model. Download it on the Models page, or pick another model."
        }
        (Some("model_load_error" | "model_load_refused"), _) => {
            "The built-in engine couldn't load the model; it may not fit in memory. Try a shorter context length or a smaller model."
        }
        (Some("lemond_offline"), _) => "The built-in engine is offline, so it can't download anything right now.",
        (Some("registry_unavailable"), _) => "Hugging Face isn't answering the built-in engine right now. Try again in a minute.",
        (Some("router_residency_conflict" | "slots_pinned_error"), _) => {
            "The built-in engine is busy with another model. Try again in a moment."
        }
        (_, 501) => "This model can't make embeddings in the built-in engine. Pick an embedding model in Settings → Library.",
        (_, 404) => "The built-in engine doesn't have this model. Download it on the Models page, or pick another model.",
        _ => "The built-in engine refused the request.",
    };
    // Its first sentence: `model_not_found` goes on to list catalog models
    // and CLI commands the user has no use for.
    let said = match e.message.find(". ") {
        Some(end) => &e.message[..=end],
        None => e.message.as_str(),
    };
    let detail: String = match &e.code {
        Some(code) => format!("{code}: {}", said.trim()),
        None => format!("HTTP {}: {}", e.status, said.trim()),
    };
    format!("{hint} ({})", detail.chars().take(200).collect::<String>())
}

/// Any engine call's error, for the user: a refusal through
/// [`describe_error`], anything else as it is, both naming the engine.
pub fn describe(e: &anyhow::Error) -> String {
    match e.downcast_ref::<ApiError>() {
        Some(api) => describe_error(api),
        None => format!("The built-in engine couldn't do that: {e:#}"),
    }
}

fn is_status(e: &anyhow::Error, status: u16) -> bool {
    e.downcast_ref::<ApiError>().is_some_and(|a| a.status == status)
}

// ---------- chat ----------

#[allow(clippy::too_many_arguments)]
pub async fn chat_stream(
    app: AppHandle,
    http: reqwest::Client,
    registry: StreamRegistry,
    db: Arc<Database>,
    cancel: Arc<Notify>,
    approvals: crate::stream::ApprovalRegistry,
    mut req: ChatRequest,
    engine: Arc<Engine>,
) -> Result<()> {
    let channel = event_channel(&req.stream_id);
    let end = |event: StreamEvent| {
        let _ = app.emit(&channel, event);
        registry.finish_own(&req.stream_id, &cancel);
    };

    // The engine running, with llama.cpp in place: a backend step that was
    // cancelled or failed during the install runs now, and says so beside
    // the reply rather than leave a long silent wait.
    let told = AtomicBool::new(false);
    let progress = |p: InstallProgress| {
        if p.total.is_some() && !told.swap(true, Ordering::Relaxed) {
            let mb = p.total.unwrap_or(0) / 1_000_000;
            let _ = app.emit(
                &channel,
                StreamEvent::Notice {
                    text: format!(
                        "The built-in engine is setting up llama.cpp before this reply: a one-time download of about {mb} MB from GitHub."
                    ),
                },
            );
        }
    };
    let ready = tokio::select! {
        biased;
        _ = cancel.notified() => Err(CANCELLED.to_string()),
        r = engine.ensure_ready(Need::Backend, &cancel, &progress) => r,
    };
    let client = match ready {
        Ok(client) => client,
        Err(e) if e == CANCELLED => {
            end(StreamEvent::Cancelled);
            return Ok(());
        }
        Err(message) => {
            end(StreamEvent::Error { message });
            return Ok(());
        }
    };

    // Ollama's models out of the VRAM when the last local reply was there.
    hand_over(&http, &db, &engine, ProviderKind::Builtin).await;

    // Loaded with the chat's context size, raced against Stop. A load Stop
    // gives up on still finishes in the engine; the next send finds it.
    let max = model_entry(&client, &req.model).await.and_then(|m| m.max_context_window).and_then(|n| u32::try_from(n).ok());
    let ctx = context_size(req.params.num_ctx, max);
    let _in_use = engine.in_use(&req.model);
    let loaded = tokio::select! {
        biased;
        _ = cancel.notified() => None,
        r = engine.ensure_loaded(&client, &req.model, Some(ctx), req.no_tools) => Some(r),
    };
    match loaded {
        None => {
            end(StreamEvent::Cancelled);
            return Ok(());
        }
        Some(Err(e)) => {
            end(StreamEvent::Error { message: describe(&e) });
            return Ok(());
        }
        Some(Ok(())) => {}
    }

    // The context the model really has, for trimming earlier tool results
    // (`agent::context`): what the engine loaded, not an assumed window.
    req.params.num_ctx = Some(ctx);
    let (base_url, key) = client.openai_base();
    req.base_url = base_url;
    req.api_key = Some(key);
    super::openai::chat_stream(app.clone(), http, registry.clone(), db, cancel.clone(), approvals, req, super::openai::Dialect::Lemonade)
        .await
}

// ---------- models ----------

/// The engine's entry for `model`, if it lists it.
async fn model_entry(client: &Client, model: &str) -> Option<crate::engine::client::ModelEntry> {
    client.models(false).await.ok()?.into_iter().find(|m| m.id == model)
}

/// The downloaded models, as the pickers list them.
pub async fn list_models(engine: &Arc<Engine>) -> Result<Vec<ModelInfo>, String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let models = client.models(false).await.map_err(|e| describe(&e))?;
    Ok(models
        .into_iter()
        .filter(|m| m.downloaded)
        .map(|m| ModelInfo {
            label: m.id.clone(),
            provider: super::registry::BUILTIN_ID.into(),
            family: None,
            // GiB, as `lemond` reports it (1.87 for a 2,007,979,968-byte
            // download).
            size: m.size.filter(|s| *s > 0.0).map(|s| (s * 1_073_741_824.0) as u64),
            capabilities: Some(m.capabilities()),
            context_max: m.max_context_window.and_then(|n| u32::try_from(n).ok()),
            id: m.id,
        })
        .collect())
}

/// What `model_details` says of a built-in model: its capabilities and
/// context maximum, in the shape Ollama's `/api/show` answer has.
pub async fn model_details(engine: &Arc<Engine>, model: &str) -> Result<super::ollama::OllamaShowResponse, String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let entry = model_entry(&client, model)
        .await
        .ok_or_else(|| format!("The built-in engine doesn't have {model}."))?;
    Ok(super::ollama::OllamaShowResponse {
        capabilities: Some(entry.capabilities()),
        context_max: entry.max_context_window.and_then(|n| u32::try_from(n).ok()),
        ..Default::default()
    })
}

/// Load `model` ahead of a send (startup preload, typing warm-up), sized
/// like the send will be. Never downloads llama.cpp: a backend that isn't
/// there is the send's to install, where the user sees it.
pub async fn preload(http: &reqwest::Client, db: &Database, engine: &Arc<Engine>, model: &str, num_ctx: Option<u32>) -> Result<(), String> {
    let client = engine.ensure_ready(Need::BackendIfThere, &Notify::new(), &|_| {}).await?;
    hand_over(http, db, engine, ProviderKind::Builtin).await;
    let max = model_entry(&client, model).await.and_then(|m| m.max_context_window).and_then(|n| u32::try_from(n).ok());
    engine
        .ensure_loaded(&client, model, Some(context_size(num_ctx, max)), false)
        .await
        .map_err(|e| describe(&e))
}

/// Unload `model` (one that isn't loaded is fine).
pub async fn unload(engine: &Arc<Engine>, model: &str) -> Result<(), String> {
    let Some(client) = engine.client().await else {
        // Not running: nothing is loaded.
        return Ok(());
    };
    match client.unload(Some(model)).await {
        Ok(()) => {}
        Err(e) if is_status(&e, 404) => {}
        Err(e) => return Err(describe(&e)),
    }
    engine.forget_loaded(Some(model));
    Ok(())
}

/// Delete a downloaded model's files.
pub async fn delete(engine: &Arc<Engine>, model: &str) -> Result<(), String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    client.delete(model).await.map_err(|e| describe(&e))?;
    engine.forget_loaded(Some(model));
    Ok(())
}

// ---------- downloads ----------

/// A download job's state as a progress frame: bytes over every file of the
/// model (an mmproj or a second shard included), the current file named.
pub fn job_progress(job: &Job) -> AdminEvent {
    let status = if job.total_files > 1 {
        format!("downloading file {} of {}", job.file_index.max(1), job.total_files)
    } else {
        "downloading".to_string()
    };
    AdminEvent::Progress {
        status,
        digest: (!job.file.is_empty()).then(|| job.file.clone()),
        total: (job.total_download_size > 0).then_some(job.total_download_size),
        completed: (job.total_download_size > 0).then_some(job.overall_bytes_downloaded.min(job.total_download_size)),
    }
}

/// Where a job read back leaves the download.
#[derive(Debug, PartialEq)]
pub enum JobEnd {
    Running,
    Done,
    Paused,
    Cancelled,
    Failed(String),
}

pub fn job_end(job: &Job) -> JobEnd {
    match job.status.as_str() {
        "completed" | "ok" => JobEnd::Done,
        "paused" => JobEnd::Paused,
        "cancelled" => JobEnd::Cancelled,
        "error" => JobEnd::Failed(describe_error(&ApiError {
            status: 500,
            code: job.code.clone(),
            message: job.error.clone().unwrap_or_else(|| "the download failed".into()),
        })),
        _ => JobEnd::Running,
    }
}

/// Download `model` into the engine, as a job `lemond` runs (pausable,
/// unlike its streamed pull, which a closed connection cancels), read back
/// every [`POLL_EVERY`] for progress on `admin://{stream_id}`. `offline` is
/// off for the length of it (an [`crate::engine::Online`] held). `cancel`
/// stops it; `pause` pauses it, keeping what it fetched for a later pull of
/// the same model to resume from. Ends with `done`, `paused`, `cancelled`
/// or `error`, and both registry slots finished.
#[allow(clippy::too_many_arguments)]
pub async fn pull(
    app: AppHandle,
    registry: StreamRegistry,
    engine: Arc<Engine>,
    model: String,
    stream_id: String,
    cancel: Arc<Notify>,
    pause_id: String,
    pause: Arc<Notify>,
) {
    let channel = admin_channel(&stream_id);
    let end = |event: AdminEvent| {
        let _ = app.emit(&channel, event);
        registry.finish_own(&stream_id, &cancel);
        registry.finish_own(&pause_id, &pause);
    };
    let _ = app.emit(&channel, AdminEvent::Progress { status: "starting".into(), digest: None, total: None, completed: None });
    let no_backend_step = Notify::new();
    let ready = tokio::select! {
        biased;
        _ = cancel.notified() => return end(AdminEvent::Cancelled),
        r = engine.ensure_ready(Need::Process, &no_backend_step, &|_| {}) => r,
    };
    let client = match ready {
        Ok(c) => c,
        Err(message) => return end(AdminEvent::Error { message }),
    };
    let online = match engine.go_online(&client).await {
        Ok(o) => o,
        Err(e) => return end(AdminEvent::Error { message: describe(&e) }),
    };
    let id = model_job_id(&model);
    match client.start_pull(&model).await {
        Ok(job) if job_end(&job) == JobEnd::Done => {
            online.release().await;
            return end(AdminEvent::Done);
        }
        Ok(job) => {
            let _ = app.emit(&channel, job_progress(&job));
        }
        Err(e) => {
            online.release().await;
            return end(AdminEvent::Error { message: describe(&e) });
        }
    }
    let mut misses = 0u32;
    let last = loop {
        tokio::select! {
            biased;
            _ = cancel.notified() => {
                let _ = client.download_control(&id, "cancel").await;
                wait_stopped(&client, &id).await;
                let _ = client.download_control(&id, "remove").await;
                break AdminEvent::Cancelled;
            }
            _ = pause.notified() => {
                if let Err(e) = client.download_control(&id, "pause").await {
                    // Finished meanwhile: the next read says so.
                    tracing::debug!("pausing {model}: {e:#}");
                }
                wait_stopped(&client, &id).await;
            }
            _ = tokio::time::sleep(POLL_EVERY) => {}
        }
        let job = match client.downloads().await {
            Ok(jobs) => jobs.into_iter().find(|j| j.id == id),
            Err(e) => {
                misses += 1;
                if misses >= 6 {
                    break AdminEvent::Error { message: describe(&e) };
                }
                continue;
            }
        };
        let Some(job) = job else {
            // A completed job stays listed for 30 s; gone means it ended
            // some other way. The model list says which.
            let have = client.models(false).await.ok().and_then(|m| m.into_iter().find(|m| m.id == model)).is_some_and(|m| m.downloaded);
            break if have { AdminEvent::Done } else { AdminEvent::Error { message: "The built-in engine lost track of the download. Try again.".into() } };
        };
        misses = 0;
        match job_end(&job) {
            JobEnd::Running => {
                let _ = app.emit(&channel, job_progress(&job));
            }
            JobEnd::Done => {
                // All of it, whatever the last snapshot counted.
                let total = (job.total_download_size > 0).then_some(job.total_download_size);
                let _ = app.emit(&channel, AdminEvent::Progress { status: "downloaded".into(), digest: None, total, completed: total });
                break AdminEvent::Done;
            }
            JobEnd::Paused => break AdminEvent::Paused,
            JobEnd::Cancelled => {
                let _ = client.download_control(&id, "remove").await;
                break AdminEvent::Cancelled;
            }
            JobEnd::Failed(message) => {
                let _ = client.download_control(&id, "remove").await;
                break AdminEvent::Error { message };
            }
        }
    };
    online.release().await;
    end(last);
}

/// Wait (a few seconds at most) for a paused or cancelled job's worker to
/// stop, so `offline` doesn't go back on under it.
async fn wait_stopped(client: &Client, id: &str) {
    let deadline = tokio::time::Instant::now() + STOP_WAIT;
    while tokio::time::Instant::now() < deadline {
        match client.downloads().await {
            Ok(jobs) if jobs.iter().any(|j| j.id == id && j.running) => {}
            _ => return,
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

// ---------- the VRAM between the two local kinds ----------

/// Which local kind the last chat or load went to.
static LOCAL_SIDE: parking_lot::Mutex<Option<ProviderKind>> = parking_lot::Mutex::new(None);

/// A chat or load is about to run on local kind `to`: when the last one
/// ran on the other, unload that side's chat models so the two don't fight
/// over the VRAM. Ollama's embedding model for the Library stays, and so
/// does the engine's (only its chat models go). Only on a switch, so a send
/// pays for nothing while it stays on one side.
pub async fn hand_over(http: &reqwest::Client, db: &Database, engine: &Arc<Engine>, to: ProviderKind) {
    if !to.is_local() {
        return;
    }
    let from = LOCAL_SIDE.lock().replace(to);
    if from.is_none() || from == Some(to) {
        return;
    }
    let unload = async {
        match to {
            ProviderKind::Builtin => {
                let Ok(Some(row)) = db.get_provider_connection(super::registry::OLLAMA_ID) else {
                    return;
                };
                // `x` and `x:latest` are one Ollama model.
                let tag = |m: &str| m.trim_end_matches(":latest").to_string();
                let keep = crate::rag::embed::EmbedConfig::from_db(db)
                    .filter(|c| c.kind == ProviderKind::Ollama)
                    .map(|c| tag(&c.model));
                let running = super::ollama::running_models(http, &row.base_url).await.unwrap_or_default();
                for m in running.into_iter().filter(|m| Some(tag(m)) != keep) {
                    match super::ollama::unload_model(http, &row.base_url, &m).await {
                        Ok(()) => tracing::info!("unloaded {m} from Ollama for the built-in engine"),
                        Err(e) => tracing::warn!("couldn't unload {m} from Ollama: {e:#}"),
                    }
                }
            }
            ProviderKind::Ollama => engine.unload_chat_models().await,
            ProviderKind::OpenAi => {}
        }
    };
    if tokio::time::timeout(Duration::from_secs(15), unload).await.is_err() {
        tracing::warn!("unloading the other local provider's models took too long; going on");
    }
}

/// The JSON `model_details` returns for an Ollama model, with its context
/// maximum read out of `model_info` as the frontend's `modelContextLength`
/// reads it.
pub fn ollama_context_max(info: Option<&Value>) -> Option<u32> {
    let info = info?;
    let arch = info.get("general.architecture")?.as_str()?;
    let n = info.get(format!("{arch}.context_length"))?.as_u64()?;
    u32::try_from(n).ok().filter(|&n| n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_load_size_is_the_chats_capped_at_the_model() {
        assert_eq!(context_size(Some(8192), Some(32768)), 8192);
        assert_eq!(context_size(Some(65536), Some(32768)), 32768);
        assert_eq!(context_size(None, None), super::super::ollama::DEFAULT_NUM_CTX);
        assert_eq!(context_size(Some(0), Some(4096)), 4096);
        assert_eq!(context_size(Some(4096), Some(0)), 4096, "an unknown maximum caps nothing");
    }

    #[test]
    fn lemonade_codes_get_their_own_hints() {
        let err = |status, code: Option<&str>, message: &str| ApiError { status, code: code.map(str::to_string), message: message.into() };
        let missing = describe_error(&err(404, Some("model_not_found"), "Model Qwen3-8B-GGUF not found"));
        assert!(missing.starts_with("The built-in engine doesn't have this model."), "{missing}");
        assert!(missing.ends_with("(model_not_found: Model Qwen3-8B-GGUF not found)"), "{missing}");
        // Only the engine's first sentence: the rest is a catalog listing.
        let listed = describe_error(&err(
            404,
            Some("model_not_found"),
            "Model 'X-GGUF' was not found. Available models include: 'A', 'B', and 147 more. Use 'lemonade list' to see all.",
        ));
        assert!(listed.ends_with("(model_not_found: Model 'X-GGUF' was not found.)"), "{listed}");
        let load = describe_error(&err(500, Some("model_load_error"), "llama-server exited"));
        assert!(load.contains("may not fit in memory"), "{load}");
        assert!(describe_error(&err(400, Some("lemond_offline"), "offline")).contains("offline"));
        assert!(describe_error(&err(503, Some("registry_unavailable"), "rate limited")).contains("Hugging Face"));
        assert!(describe_error(&err(501, None, "not an embedding model")).contains("Settings → Library"));
        // An unknown code still names the engine (the frontend passes such
        // messages through) and keeps what the engine said.
        let other = describe_error(&err(400, Some("invalid_argument"), "ctx_size must be positive"));
        assert_eq!(other, "The built-in engine refused the request. (invalid_argument: ctx_size must be positive)");
        let plain = describe_error(&err(502, None, "bad gateway"));
        assert!(plain.ends_with("(HTTP 502: bad gateway)"), "{plain}");
        // Not a refusal: still names the engine.
        assert!(describe(&anyhow::anyhow!("connection refused")).contains("built-in engine"));
    }

    #[test]
    fn job_snapshots_map_onto_progress_frames() {
        let job = Job {
            id: "model:Qwen3.5-2B-GGUF".into(),
            status: "downloading".into(),
            running: true,
            file: "mmproj-F16.gguf".into(),
            file_index: 2,
            total_files: 2,
            total_download_size: 2_000_000_000,
            overall_bytes_downloaded: 1_500_000_000,
            ..Job::default()
        };
        match job_progress(&job) {
            AdminEvent::Progress { status, digest, total, completed } => {
                assert_eq!(status, "downloading file 2 of 2");
                assert_eq!(digest.as_deref(), Some("mmproj-F16.gguf"));
                assert_eq!((total, completed), (Some(2_000_000_000), Some(1_500_000_000)));
            }
            other => panic!("{other:?}"),
        }
        // No size yet: indeterminate, not 0 of 0.
        let starting = Job { id: "model:x".into(), status: "downloading".into(), ..Job::default() };
        match job_progress(&starting) {
            AdminEvent::Progress { status, total, completed, digest } => {
                assert_eq!((status.as_str(), total, completed, digest), ("downloading", None, None, None));
            }
            other => panic!("{other:?}"),
        }
        // Never past the total.
        let over = Job { total_download_size: 10, overall_bytes_downloaded: 12, ..starting.clone() };
        assert!(matches!(job_progress(&over), AdminEvent::Progress { completed: Some(10), .. }));

        assert_eq!(job_end(&starting), JobEnd::Running);
        for (status, end) in [("completed", JobEnd::Done), ("paused", JobEnd::Paused), ("cancelled", JobEnd::Cancelled)] {
            assert_eq!(job_end(&Job { status: status.into(), ..starting.clone() }), end);
        }
        let failed = Job { status: "error".into(), error: Some("hash mismatch".into()), ..starting };
        match job_end(&failed) {
            JobEnd::Failed(m) => assert!(m.contains("built-in engine") && m.contains("hash mismatch"), "{m}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn ollama_context_max_reads_the_architectures_length() {
        let info = serde_json::json!({ "general.architecture": "qwen3", "qwen3.context_length": 40960 });
        assert_eq!(ollama_context_max(Some(&info)), Some(40960));
        assert_eq!(ollama_context_max(Some(&serde_json::json!({ "llama.context_length": 8192 }))), None);
        assert_eq!(ollama_context_max(None), None);
    }
}
