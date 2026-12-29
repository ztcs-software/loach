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

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use super::registry::ProviderKind;
use super::{ChatRequest, ModelInfo};
use crate::db::Database;
use crate::engine::client::{model_job_id, ApiError, Client, HfSource, Job, ModelEntry, Variants, NO_PROJECTOR, USER_PREFIX};
use crate::engine::install::Throttle;
use crate::engine::{engine_path, fetch, gguf, Engine, InstallProgress, Need, CANCELLED};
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

/// What a download that doesn't fit on the disk says.
const DISK_FULL: &str =
    "Not enough disk space for the built-in engine's download. Free up space on the drive Loach keeps its models on, then try again.";

/// Where the engine's message says the disk is full, if it does. `lemond`
/// refuses a download that won't fit ("Insufficient disk space: download
/// requires 0.4 GB but only 0.2 GB is available on …") and stops one that
/// fills the disk ("Disk full: not enough space to complete download"
/// after the file's URL), both as a bare HTTP 500 with no code.
fn disk_full_at(message: &str) -> Option<usize> {
    // ASCII lowercasing keeps every byte offset.
    let lower = message.to_ascii_lowercase();
    ["insufficient disk space", "disk full", "no space left on device", "not enough space on the disk"]
        .iter()
        .filter_map(|p| lower.find(p))
        .min()
}

/// A refusal from the engine in words the user can act on. Every message
/// says "built-in engine", which the frontend's `formatProviderError` passes
/// through as it is.
pub fn describe_error(e: &ApiError) -> String {
    // From what the engine said about the disk on: not "HTTP 500", nor the
    // URL of the file it was fetching.
    if let Some(at) = disk_full_at(&e.message) {
        let said: String = e.message[at..].trim().chars().take(200).collect();
        return format!("{DISK_FULL} ({said})");
    }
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
    if !hand_over_unless_stopped(&http, &db, &engine, ProviderKind::Builtin, &cancel).await {
        end(StreamEvent::Cancelled);
        return Ok(());
    }

    // Loaded with the chat's context size, raced against Stop. A load Stop
    // gives up on still finishes in the engine; the next send finds it.
    // Background tasks take the model at whatever size it's loaded; Private
    // Chat and Arena, without tools too, are chats with a size of their own.
    let entry = tokio::select! {
        biased;
        _ = cancel.notified() => {
            end(StreamEvent::Cancelled);
            return Ok(());
        }
        m = model_entry(&client, &req.model) => m,
    };
    let images = req.messages.iter().any(|m| !m.images.is_empty());
    let args = server_args(entry.as_ref(), images);
    let max = entry.and_then(|m| m.max_context_window).and_then(|n| u32::try_from(n).ok());
    let ctx = context_size(req.params.num_ctx, max);
    let _in_use = engine.in_use(&req.model);
    let loaded = tokio::select! {
        biased;
        _ = cancel.notified() => None,
        r = engine.ensure_loaded(&client, &req.model, Some(ctx), req.no_tools && !req.private, &args, images) => Some(r),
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

/// What a chat model's `llama-server` starts with, beside the arguments the
/// engine's config gives every model (`install::config`):
///
/// - `ngram-simple` speculation: words already in the prompt are guessed
///   ahead and checked in one go, so text the model copies (a proofread, an
///   edited file) comes several times faster. The model still picks every
///   word, and it guesses nothing where there's nothing to copy. A model
///   with drafting of its own (`mtp`, `dflash`) keeps that, which Lemonade
///   switches on only while no `--spec-type` is given.
/// - No vision projector until there's an image to send: it takes a gigabyte
///   of VRAM and a third of the load. Only for a model known to have one.
fn server_args(entry: Option<&ModelEntry>, images: bool) -> String {
    let has = |label: &str| entry.is_some_and(|m| m.labels.iter().any(|l| l == label));
    let mut args = Vec::new();
    if !has("mtp") && !has("dflash") {
        args.push("--spec-type ngram-simple");
    }
    if has("vision") && !images {
        args.push(NO_PROJECTOR);
    }
    args.join(" ")
}

/// The prompt being read ahead, if one is: its stream's cancel handle.
static PRIMING: parking_lot::Mutex<Option<Arc<Notify>>> = parking_lot::Mutex::new(None);

/// A request has come in: a prompt still being read ahead makes way for it —
/// for another one to read ahead, when `cancel` is that one's handle. What
/// was read of it stays in the engine's cache.
pub fn make_way(cancel: Option<&Arc<Notify>>) {
    if let Some(earlier) = std::mem::replace(&mut *PRIMING.lock(), cancel.cloned()) {
        earlier.notify_one();
    }
}

/// Get ready for a chat's next send: load its model, sized as the send will
/// have it, and have it read the prompt (`req`, built as the send's is, with
/// a stand-in for the message still being typed). The engine keeps what it
/// has read, so the send only waits for its own message to be. Stops for any
/// other request (`make_way`), once the model is loaded.
pub async fn prime(http: reqwest::Client, db: Arc<Database>, cancel: &Notify, mut req: ChatRequest, engine: Arc<Engine>) -> Result<()> {
    let images = req.prime.is_some_and(|p| p.images);
    let (client, ctx) =
        preload(&http, &db, &engine, &req.model, req.params.num_ctx, images).await.map_err(anyhow::Error::msg)?;
    let _in_use = engine.in_use(&req.model);
    req.params.num_ctx = Some(ctx);
    let (base_url, key) = client.openai_base();
    req.base_url = base_url;
    req.api_key = Some(key);
    tokio::select! {
        biased;
        _ = cancel.notified() => Ok(()),
        r = super::openai::prime(&http, &req, super::openai::Dialect::Lemonade) => r,
    }
}

// ---------- models ----------

/// The engine's entry for `model`, if it lists it.
async fn model_entry(client: &Client, model: &str) -> Option<crate::engine::client::ModelEntry> {
    client.models(false).await.ok()?.into_iter().find(|m| m.id == model)
}

/// A model's capabilities: its labels', and `thinking` when no `reasoning`
/// label says so but its chat template takes `enable_thinking` (`gguf`).
/// Reads the model's file, so it runs off the async runtime.
fn capabilities(models_dir: &Path, m: &ModelEntry) -> Vec<String> {
    let mut caps = m.capabilities();
    if !caps.iter().any(|c| c == "thinking")
        && m.downloaded
        && m.is_chat()
        && m.checkpoint.as_deref().is_some_and(|c| gguf::takes_thinking(models_dir, c))
    {
        caps.push("thinking".into());
    }
    caps
}

/// The downloaded models, as the pickers list them.
pub async fn list_models(engine: &Arc<Engine>) -> Result<Vec<ModelInfo>, String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let models = client.models(false).await.map_err(|e| describe(&e))?;
    let dir = engine.models_dir();
    tokio::task::spawn_blocking(move || {
        models
            .into_iter()
            .filter(|m| m.downloaded)
            .map(|m| ModelInfo {
                label: m.id.clone(),
                provider: super::registry::BUILTIN_ID.into(),
                family: None,
                size: m.bytes(),
                capabilities: Some(capabilities(&dir, &m)),
                quantization: None,
                context_max: m.max_context_window.and_then(|n| u32::try_from(n).ok()),
                checkpoint: m.checkpoint.map(shown_checkpoint),
                id: m.id,
            })
            .collect()
    })
    .await
    .map_err(|e| format!("model list task panicked: {e}"))
}

/// A model of Lemonade's catalog, for "Import from Lemonade catalog".
#[derive(Debug, serde::Serialize, PartialEq)]
pub struct CatalogModel {
    pub id: String,
    /// `owner/repo:variant`.
    pub checkpoint: String,
    pub size: Option<u64>,
    /// `huggingface` or `modelscope`.
    pub source: Option<String>,
}

/// What Loach can use of Lemonade's catalog: its llama.cpp models that chat,
/// or embed for the Library. The catalog comes with the engine, so this
/// reaches no server.
pub async fn catalog(engine: &Arc<Engine>) -> Result<Vec<CatalogModel>, String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let models = client.models(true).await.map_err(|e| describe(&e))?;
    Ok(models.into_iter().filter_map(catalog_model).collect())
}

fn catalog_model(m: ModelEntry) -> Option<CatalogModel> {
    let usable = m.recipe.as_deref() == Some("llamacpp") && m.labels.iter().any(|l| l == "chat" || l == "embeddings");
    if !usable || m.user_registered {
        return None;
    }
    Some(CatalogModel {
        size: m.bytes(),
        checkpoint: m.checkpoint?,
        source: m.source,
        id: m.id,
    })
}

/// An imported file's checkpoint is its path, which the engine may have by a
/// short name (`engine_path`): the user is told the one they know.
fn shown_checkpoint(checkpoint: String) -> String {
    if !checkpoint.contains('~') {
        return checkpoint;
    }
    dunce::canonicalize(&checkpoint).map_or(checkpoint, |p| p.to_string_lossy().into_owned())
}

/// What `model_details` says of a built-in model: its capabilities, context
/// maximum and checkpoint.
pub async fn model_details(engine: &Arc<Engine>, model: &str) -> Result<super::ModelDetails, String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let entry = model_entry(&client, model)
        .await
        .ok_or_else(|| format!("The built-in engine doesn't have {model}."))?;
    let dir = engine.models_dir();
    let (caps, entry) = tokio::task::spawn_blocking(move || (capabilities(&dir, &entry), entry))
        .await
        .map_err(|e| format!("model details task panicked: {e}"))?;
    Ok(super::ModelDetails {
        parameters: None,
        capabilities: Some(caps),
        context_max: entry.max_context_window.and_then(|n| u32::try_from(n).ok()),
        facts: entry.checkpoint.map(shown_checkpoint).into_iter().collect(),
    })
}

/// Load `model` ahead of a send (startup preload, typing warm-up), sized
/// like the send will be, and for one with `images` when it will have some.
/// Never downloads llama.cpp: a backend that isn't there is the send's to
/// install, where the user sees it. Returns the engine's client and the
/// context size asked for.
pub async fn preload(
    http: &reqwest::Client,
    db: &Database,
    engine: &Arc<Engine>,
    model: &str,
    num_ctx: Option<u32>,
    images: bool,
) -> Result<(Client, u32), String> {
    let client = engine.ensure_ready(Need::BackendIfThere, &Notify::new(), &|_| {}).await?;
    hand_over(http, db, engine, ProviderKind::Builtin).await;
    let entry = model_entry(&client, model).await;
    let args = server_args(entry.as_ref(), images);
    let max = entry.and_then(|m| m.max_context_window).and_then(|n| u32::try_from(n).ok());
    let ctx = context_size(num_ctx, max);
    engine.ensure_loaded(&client, model, Some(ctx), false, &args, images).await.map_err(|e| describe(&e))?;
    Ok((client, ctx))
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

/// Delete a downloaded model's files, or take an imported one off the list.
pub async fn delete(engine: &Arc<Engine>, model: &str) -> Result<(), String> {
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    client.delete(model).await.map_err(|e| describe(&e))?;
    engine.forget_loaded(Some(model));
    Ok(())
}

// ---------- downloads ----------

/// A download job's state as a progress frame: bytes over every file of the
/// model (an mmproj or a second shard included), the current file named.
/// Never less than `on_disk`, what Loach fetched for it included: the job
/// counts from nothing again while `lemond` checks those files.
pub fn job_progress(job: &Job, on_disk: u64) -> AdminEvent {
    let status = if job.total_files > 1 {
        format!("downloading file {} of {}", job.file_index.max(1), job.total_files)
    } else {
        "downloading".to_string()
    };
    AdminEvent::Progress {
        status,
        digest: (!job.file.is_empty()).then(|| job.file.clone()),
        total: (job.total_download_size > 0).then_some(job.total_download_size),
        completed: (job.total_download_size > 0).then_some(job.overall_bytes_downloaded.max(on_disk).min(job.total_download_size)),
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

/// A pull running now, by the model's listed name in [`PULLS`].
#[derive(Clone)]
struct Pull {
    total: u64,
    completed: u64,
    pause: Arc<Notify>,
}

/// The pulls running now. `lemond` calls a job paused while Loach fetches
/// its files ([`fetch`]), so its own list doesn't tell.
static PULLS: parking_lot::Mutex<BTreeMap<String, Pull>> = parking_lot::Mutex::new(BTreeMap::new());

/// One pull at a time per Hugging Face repo: two models of it can share
/// files (a vision projector). `lemond` keeps to that too, but not while it
/// thinks the first one is paused.
static REPOS: parking_lot::Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>> = parking_lot::Mutex::new(BTreeMap::new());

/// A pull's place in [`PULLS`], given up when it's dropped.
struct Listed(String);

impl Listed {
    fn new(model: &str, pause: &Arc<Notify>) -> Self {
        PULLS.lock().insert(model.to_string(), Pull { total: 0, completed: 0, pause: pause.clone() });
        Self(model.to_string())
    }

    fn update(&self, event: &AdminEvent) {
        if let AdminEvent::Progress { total: Some(total), completed: Some(completed), .. } = event {
            if let Some(p) = PULLS.lock().get_mut(&self.0) {
                (p.total, p.completed) = (*total, *completed);
            }
        }
    }
}

impl Drop for Listed {
    fn drop(&mut self) {
        PULLS.lock().remove(&self.0);
    }
}

/// Download `model` into the engine ([`run_pull`]), with its progress on
/// `admin://{stream_id}`. Ends with `done`, `paused`, `cancelled` or
/// `error`, and both registry slots finished.
#[allow(clippy::too_many_arguments)]
pub async fn pull(
    app: AppHandle,
    registry: StreamRegistry,
    engine: Arc<Engine>,
    model: String,
    source: Option<HfSource>,
    stream_id: String,
    cancel: Arc<Notify>,
    pause_id: String,
    pause: Arc<Notify>,
) {
    let channel = admin_channel(&stream_id);
    let emit = |event: AdminEvent| {
        let _ = app.emit(&channel, event);
    };
    emit(run_pull(&engine, &model, source.as_ref(), &cancel, &pause, &emit).await);
    registry.finish_own(&stream_id, &cancel);
    registry.finish_own(&pause_id, &pause);
}

/// Download `model` into the engine, as a job `lemond` runs (pausable,
/// unlike its streamed pull, which a closed connection cancels), read back
/// every [`POLL_EVERY`] for progress. Its big files Loach fetches itself,
/// over many connections ([`fetch_files`]). With `source`, a Hugging Face
/// model is registered first, under `user.<model>` (listed as `model`);
/// without one, a stopped download of it carries on under the name it has.
/// `offline` is off for the length of it (an [`crate::engine::Online`]
/// held). `cancel` stops it; `pause` pauses it, keeping what it fetched for
/// a later pull of the same model to resume from. Returns how it ended.
pub(crate) async fn run_pull(
    engine: &Arc<Engine>,
    model: &str,
    source: Option<&HfSource>,
    cancel: &Notify,
    pause: &Arc<Notify>,
    emit: &(dyn Fn(AdminEvent) + Send + Sync),
) -> AdminEvent {
    let failed = |message: String| AdminEvent::Error { message };
    emit(AdminEvent::Progress { status: "starting".into(), digest: None, total: None, completed: None });
    let no_backend_step = Notify::new();
    let ready = tokio::select! {
        biased;
        _ = cancel.notified() => return AdminEvent::Cancelled,
        r = engine.ensure_ready(Need::Process, &no_backend_step, &|_| {}) => r,
    };
    let client = match ready {
        Ok(c) => c,
        Err(message) => return failed(message),
    };
    if let Some(src) = source {
        if let Err(message) = check_hf_pull(&client, model, src).await {
            return failed(message);
        }
    }
    let checkpoint = match source {
        Some(src) => Some(src.checkpoint.clone()),
        None => match client.models(true).await {
            Ok(all) => all.into_iter().find(|m| m.id == model).and_then(|m| m.checkpoint),
            Err(e) => return failed(describe(&e)),
        },
    };
    let repo = checkpoint.as_deref().and_then(|c| c.split(':').next()).unwrap_or(model).to_string();
    // A run of the same model that a reload of the window lost hands over
    // to this one, which the user can pause and cancel.
    if let Some(lost) = PULLS.lock().get(model) {
        lost.pause.notify_one();
    }
    let turn = REPOS.lock().entry(repo).or_default().clone();
    let _turn = tokio::select! {
        biased;
        _ = cancel.notified() => return AdminEvent::Cancelled,
        _ = pause.notified() => return AdminEvent::Paused,
        t = turn.lock() => t,
    };
    let listed = Listed::new(model, pause);
    // The Models page resumes a Hugging Face download by its listed name alone:
    // pulled as that, it ran as a second job, and the first stayed paused with
    // a Remove that deleted the finished model.
    let named = match &source {
        Some(_) => format!("{USER_PREFIX}{model}"),
        None => match client.downloads().await {
            Ok(jobs) => job_of(&jobs, model).map_or(model.to_string(), |j| job_model(j).to_string()),
            Err(e) => return failed(describe(&e)),
        },
    };
    let online = match engine.go_online(&client).await {
        Ok(o) => o,
        Err(e) => return failed(describe(&e)),
    };
    let id = model_job_id(&named);
    match client.start_pull(if source.is_some() { model } else { &named }, source).await {
        Ok(job) if job_end(&job) == JobEnd::Done => {
            online.release().await;
            return AdminEvent::Done;
        }
        Ok(job) => emit(job_progress(&job, 0)),
        Err(e) => {
            online.release().await;
            return failed(describe(&e));
        }
    }
    let mut misses = 0u32;
    // Whether the big files are still Loach's to fetch, and what it fetched.
    let mut fetching = true;
    let mut fetched: Option<fetch::Plan> = None;
    let last = loop {
        tokio::select! {
            biased;
            _ = cancel.notified() => {
                cancel_job(&client, &id).await;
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
                    break failed(describe(&e));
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
                let progress = job_progress(&job, fetched.as_ref().map_or(0, fetch::Plan::on_disk));
                listed.update(&progress);
                emit(progress);
                if !fetching {
                    continue;
                }
                let plan = match fetch::plan(&engine.models_dir(), model) {
                    // Once `lemond` is on a big file: before that it may be
                    // checking one, which a pause waits for.
                    Ok(Some(plan)) if plan.wants(&job.file) => plan,
                    Ok(_) => continue,
                    Err(e) => {
                        tracing::warn!("leaving {model}'s download to the engine: {e:#}");
                        fetching = false;
                        continue;
                    }
                };
                let had = plan.on_disk();
                let progress = |event: AdminEvent| {
                    listed.update(&event);
                    emit(event);
                };
                let end = fetch_files(engine, &client, &id, &plan, cancel, pause, &progress).await;
                let got_on = plan.on_disk() > had;
                fetched = Some(plan);
                match end {
                    Ok(None) => fetching = false,
                    // Back to `lemond`, from where it got to; and here again
                    // if it got anywhere (the network went for a while).
                    Err(e) => {
                        tracing::warn!("fetching {model} over many connections stopped: {e:#}");
                        fetching = got_on;
                    }
                    Ok(Some(Stop::Cancel)) => {
                        cancel_job(&client, &id).await;
                        break AdminEvent::Cancelled;
                    }
                    Ok(Some(Stop::Pause)) => {
                        wait_stopped(&client, &id).await;
                        break AdminEvent::Paused;
                    }
                    Ok(Some(Stop::EngineGone)) => {
                        break failed("The built-in engine stopped, and the download with it. Download the model again to carry on from where it was.".into());
                    }
                }
                if let Err(e) = client.start_pull(&named, None).await {
                    break failed(describe(&e));
                }
            }
            JobEnd::Done => {
                // All of it, whatever the last snapshot counted.
                let total = (job.total_download_size > 0).then_some(job.total_download_size);
                emit(AdminEvent::Progress { status: "downloaded".into(), digest: None, total, completed: total });
                break AdminEvent::Done;
            }
            JobEnd::Paused => break AdminEvent::Paused,
            JobEnd::Cancelled => {
                let _ = client.download_control(&id, "remove").await;
                break AdminEvent::Cancelled;
            }
            JobEnd::Failed(message) => {
                let _ = client.download_control(&id, "remove").await;
                break failed(message);
            }
        }
    };
    online.release().await;
    last
}

/// Why [`fetch_files`] ended early.
enum Stop {
    Cancel,
    Pause,
    /// It stopped, or crashed and came back without the job.
    EngineGone,
}

/// Pause `lemond`'s job `id` and fetch the big files it was after, `plan`'s,
/// over many connections. `None` when they're all there; the job is the
/// caller's to start again, and `lemond` then checks them.
async fn fetch_files(
    engine: &Arc<Engine>,
    client: &Client,
    id: &str,
    plan: &fetch::Plan,
    cancel: &Notify,
    pause: &Notify,
    emit: &(dyn Fn(AdminEvent) + Send + Sync),
) -> Result<Option<Stop>> {
    let mut stop = std::pin::pin!(async {
        tokio::select! {
            biased;
            _ = cancel.notified() => Stop::Cancel,
            _ = pause.notified() => Stop::Pause,
            _ = engine_gone(engine, client) => Stop::EngineGone,
        }
    });
    let http = fetch::client()?;
    client.download_control(id, "pause").await?;
    // Until its worker is done with the file: two writers would spoil it.
    while client.downloads().await?.iter().any(|j| j.id == id && j.running) {
        tokio::select! {
            biased;
            s = &mut stop => return Ok(Some(s)),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
        }
    }
    let total = plan.total();
    let mut throttle = Throttle::new(POLL_EVERY);
    fetch::fetch(&http, plan, stop, |file, _| {
        if throttle.ready(Instant::now()) {
            emit(AdminEvent::Progress {
                status: "downloading".into(),
                digest: Some(file.name.clone()),
                total: Some(total),
                completed: Some(plan.on_disk()),
            });
        }
    })
    .await
}

/// Until the `lemond` that `client` talks to has stopped.
async fn engine_gone(engine: &Arc<Engine>, client: &Client) {
    let ours = client.openai_base().0;
    while engine.client().await.is_some_and(|c| c.openai_base().0 == ours) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Cancel job `id` and have `lemond` forget it. Its partial files stay.
async fn cancel_job(client: &Client, id: &str) {
    let _ = client.download_control(id, "cancel").await;
    wait_stopped(client, id).await;
    let _ = client.download_control(id, "remove").await;
}

// ---------- Hugging Face ----------

/// The longest name Loach gives a Hugging Face model.
const MAX_HF_NAME: usize = 128;

/// Whether `name` will do for a Hugging Face model's registration: letters,
/// digits, `.`, `_` and `-`, starting with a letter or digit, and none of
/// `lemond`'s namespaces (`user.`, `builtin.`, `extra.`) in front.
pub fn hf_name_ok(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && name.len() <= MAX_HF_NAME
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !["user.", "builtin.", "extra."].iter().any(|p| lower.starts_with(p))
}

/// Whether `checkpoint` reads as `owner/repo`, or with `with_variant` as
/// `owner/repo:VARIANT`: no spaces, no URL, one `/`.
pub fn hf_checkpoint_ok(checkpoint: &str, with_variant: bool) -> bool {
    let (repo, variant) = match checkpoint.split_once(':') {
        Some((r, v)) => (r, Some(v)),
        None => (checkpoint, None),
    };
    let part = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    let repo_ok = repo.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name));
    let variant_ok = match variant {
        Some(v) => with_variant && !v.is_empty() && !v.chars().any(char::is_whitespace),
        None => !with_variant,
    };
    repo_ok && variant_ok
}

/// A Hugging Face pull Loach will start: a well-formed name and checkpoint,
/// and a name no catalog model has — registering it would push that model
/// aside as `builtin.<name>` (what Lemonade does with a clash).
async fn check_hf_pull(client: &Client, model: &str, src: &HfSource) -> Result<(), String> {
    if !hf_name_ok(model) {
        return Err(format!("“{model}” can't be a model name in the built-in engine."));
    }
    if !hf_checkpoint_ok(&src.checkpoint, true) {
        return Err(format!("“{}” isn't a Hugging Face repo and variant.", src.checkpoint));
    }
    let catalog = client.models(true).await.map_err(|e| describe(&e))?;
    if catalog.iter().any(|m| m.id == model && !m.user_registered) {
        return Err(format!("The built-in engine's catalog already has a model named {model}. Add that one with Import from Lemonade catalog."));
    }
    Ok(())
}

/// The variants a Hugging Face repo (`owner/repo`) offers, GGUF repos only.
/// `lemond` asks Hugging Face, so `offline` is off for the length of it.
pub async fn variants(engine: &Arc<Engine>, repo: &str) -> Result<Variants, String> {
    let repo = repo.trim();
    if !hf_checkpoint_ok(repo, false) {
        return Err("Enter a Hugging Face repo as owner/name, e.g. unsloth/Qwen3-8B-GGUF.".into());
    }
    crate::cutoff::refuse()?;
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let online = engine.go_online(&client).await.map_err(|e| describe(&e))?;
    let found = crate::cutoff::online(client.pull_variants(repo)).await;
    online.release().await;
    let found = found?.map_err(|e| match e.downcast_ref::<ApiError>() {
        Some(api) if api.status == 404 => format!("Hugging Face has no repo named {repo}."),
        Some(api) if api.status == 400 => format!("The built-in engine can't run {repo}: {}", api.message.chars().take(200).collect::<String>()),
        _ => describe(&e),
    })?;
    if found.repo_kind != "gguf" || found.recipe != "llamacpp" {
        return Err(format!("{repo} isn't a GGUF repo; the built-in engine runs GGUF models."));
    }
    Ok(found)
}

// ---------- a GGUF file on this computer ----------

/// A picked GGUF file, ready to register.
#[derive(Debug, PartialEq)]
struct GgufFile {
    /// Its name, without the extension and a split model's part number.
    stem: String,
    /// The file, or a split model's first part, which the others follow, as
    /// the engine can open it.
    main: PathBuf,
    /// The vision projector beside it.
    mmproj: Option<PathBuf>,
    embedding: bool,
}

/// A split model's file name in its parts: `X-00002-of-00003` is `X`, of 3.
fn split_stem(stem: &str) -> Option<(&str, u32)> {
    let (rest, total) = stem.rsplit_once("-of-")?;
    let (name, part) = rest.rsplit_once('-')?;
    let number = |s: &str| s.len() == 5 && s.bytes().all(|b| b.is_ascii_digit());
    if !number(part) || !number(total) {
        return None;
    }
    Some((name, total.parse().ok()?))
}

/// What importing `picked` takes, or why it can't be. Reads its metadata.
fn read_gguf_file(picked: &Path) -> Result<GgufFile, String> {
    let file_name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut stem = picked.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut parts = vec![picked.to_path_buf()];
    if let Some((name, total)) = split_stem(&stem) {
        parts = (1..=total).map(|n| picked.with_file_name(format!("{name}-{n:05}-of-{total:05}.gguf"))).collect();
        if let Some(missing) = parts.iter().find(|p| !p.is_file()) {
            return Err(format!("This model is split into {total} files, and {} isn't in the folder.", file_name(missing)));
        }
        stem = name.to_string();
    }
    let main = parts[0].clone();
    let Some(architecture) = gguf::architecture(&main) else {
        return Err(format!("{} isn't a GGUF model the built-in engine can read.", file_name(&main)));
    };
    if architecture == "clip" {
        return Err("That's a vision projector, not a model. Pick the model's own file: a projector in the same folder is added with it.".into());
    }
    let Some(main) = engine_path(&main) else {
        return Err(format!(
            "The built-in engine can't open this file, as its path has accented or non-Latin letters and its drive keeps no short names for them: {}. Move it to a folder such as C:\\Models, then import it from there.",
            main.display()
        ));
    };
    if parts.len() > 1 && main.file_name() != parts[0].file_name() {
        // llama.cpp finds the other parts by the first one's name.
        return Err("The built-in engine can't open a split model whose file names have accented or non-Latin letters. Rename its files without them, then import it again.".into());
    }
    // A projector is this model's when the folder holds no other model.
    let mut beside = Vec::new();
    if let Some(folder) = main.parent() {
        gguf::gguf_files(folder, 0, &mut beside);
    }
    beside.sort();
    let (projectors, models): (Vec<_>, Vec<_>) =
        beside.into_iter().partition(|p| file_name(p).to_ascii_lowercase().contains("mmproj"));
    let mmproj = projectors.iter().find_map(|p| engine_path(p)).filter(|_| models.iter().all(|m| parts.contains(m)));
    let embedding =
        architecture.contains("bert") || architecture.contains("embedding") || stem.to_ascii_lowercase().contains("embed");
    Ok(GgufFile { stem, main, mmproj, embedding })
}

/// The name to register an imported file under: the one it has when it's
/// imported again, else its own in the characters the engine takes, numbered
/// while one of `known` has it. An import whose file is gone gives its name
/// up, so a model that was moved keeps its settings in Loach.
fn import_name(stem: &str, main: &Path, known: &[ModelEntry]) -> String {
    let file = |m: &ModelEntry| m.checkpoint.as_ref().map(PathBuf::from).filter(|p| m.user_registered && p.is_absolute());
    if let Some(same) = known.iter().find(|m| file(m).is_some_and(|p| p == main)) {
        return same.id.clone();
    }
    let clean: String =
        stem.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' }).collect();
    // Room for a number.
    let mut name: String = clean.trim_matches(|c: char| !c.is_ascii_alphanumeric()).chars().take(MAX_HF_NAME - 10).collect();
    if !hf_name_ok(&name) {
        // Nothing left of it, or one of `lemond`'s namespaces in front.
        name = format!("model-{name}").trim_end_matches('-').to_string();
    }
    let taken = |name: &str| known.iter().any(|m| m.id == name && file(m).is_none_or(|p| p.exists()));
    if !taken(&name) {
        return name;
    }
    (2..).map(|n| format!("{name}-{n}")).find(|n| !taken(n)).unwrap_or(name)
}

/// Have the engine run the GGUF file at `picked` from where it is: nothing
/// is copied, and deleting the model leaves the file. Returns the name it's
/// listed by.
pub async fn import_gguf(engine: &Arc<Engine>, picked: PathBuf) -> Result<String, String> {
    let file = tokio::task::spawn_blocking(move || read_gguf_file(&picked))
        .await
        .map_err(|e| format!("reading the model file panicked: {e}"))??;
    let client = engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await?;
    let known = client.models(true).await.map_err(|e| describe(&e))?;
    let name = import_name(&file.stem, &file.main, &known);
    client.register_file(&name, &file.main, file.mmproj.as_deref(), file.embedding).await.map_err(|e| describe(&e))?;
    Ok(name)
}

// ---------- unfinished downloads ----------

/// A download `lemond` holds that the Models page lists: a paused one, or
/// one a reload of the window lost track of.
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
pub struct Download {
    /// The model as the pickers list it (`user.` dropped).
    pub model: String,
    pub status: String,
    pub running: bool,
    pub total: u64,
    pub completed: u64,
}

/// The engine's model downloads, the finished ones left out. Nothing when
/// it isn't running: it keeps them in memory only, so a restart forgets
/// them, while their partial files stay for a later pull to resume from.
pub async fn downloads(engine: &Arc<Engine>) -> Result<Vec<Download>, String> {
    let Some(client) = engine.client().await else {
        return Ok(Vec::new());
    };
    let jobs = client.downloads().await.map_err(|e| describe(&e))?;
    let pulls = PULLS.lock().clone();
    Ok(jobs
        .into_iter()
        .filter(|j| j.kind == "model" || j.id.starts_with("model:"))
        .filter(|j| job_end(j) != JobEnd::Done)
        .map(|j| {
            let model = listed_name(job_model(&j)).to_string();
            match pulls.get(&model) {
                Some(p) => Download { model, status: "downloading".into(), running: true, total: p.total, completed: p.completed },
                None => {
                    // The job doesn't count what Loach fetched for it.
                    let on_disk = fetch::plan(&engine.models_dir(), &model).ok().flatten().map_or(0, |p| p.on_disk());
                    Download {
                        model,
                        status: j.status.clone(),
                        running: j.running,
                        total: j.total_download_size,
                        completed: j.overall_bytes_downloaded.max(on_disk).min(j.total_download_size),
                    }
                }
            }
        })
        .collect())
}

/// The name the pickers list a model by: a Hugging Face model's without
/// `user.`.
pub fn listed_name(model: &str) -> &str {
    model.strip_prefix(USER_PREFIX).unwrap_or(model)
}

/// The model `job` downloads, as the engine names it.
fn job_model(job: &Job) -> &str {
    if job.model_name.is_empty() {
        job.id.trim_start_matches("model:")
    } else {
        &job.model_name
    }
}

/// The job of `jobs` that downloads `model`, by the name the pickers list.
fn job_of<'a>(jobs: &'a [Job], model: &str) -> Option<&'a Job> {
    jobs.iter().find(|j| listed_name(job_model(j)) == model)
}

/// Remove a download that has stopped (paused, cancelled or failed): the
/// engine forgets the job, and its partial files go (`/v1/delete` cleans an
/// interrupted download up, and drops a Hugging Face model's registration).
/// Refused while it's still running: Lemonade's advice is to delete only
/// after its worker has stopped. Refused too for a model that is all there,
/// which `/v1/delete` would delete.
pub async fn remove_download(engine: &Arc<Engine>, model: &str) -> Result<(), String> {
    let client = engine.client().await.ok_or_else(|| "The built-in engine isn't running.".to_string())?;
    let jobs = client.downloads().await.map_err(|e| describe(&e))?;
    let job = job_of(&jobs, model);
    let installed = client.models(false).await.map_err(|e| describe(&e))?.iter().any(|m| m.id == model && m.downloaded);
    let named = match job {
        _ if PULLS.lock().contains_key(model) || job.is_some_and(|j| j.running) => {
            return Err("The download is still stopping. Try again in a moment.".into());
        }
        _ if installed || job.is_some_and(|j| job_end(j) == JobEnd::Done) => {
            return Err(format!("{model} has finished downloading; delete it from the list instead."));
        }
        Some(j) => {
            client.download_control(&j.id, "remove").await.map_err(|e| describe(&e))?;
            job_model(j).to_string()
        }
        None => model.to_string(),
    };
    match client.delete(&named).await {
        Ok(()) => {}
        // Not in the registry (nothing was ever registered or fetched).
        Err(e) if is_status(&e, 422) || is_status(&e, 404) => {}
        Err(e) => return Err(describe(&e)),
    }
    engine.forget_loaded(Some(model));
    Ok(())
}

/// The built-in engine's models folder and what it holds on disk, partial
/// downloads included.
#[derive(Debug, Clone, serde::Serialize, PartialEq)]
pub struct Storage {
    pub path: String,
    pub bytes: u64,
}

pub fn storage(engine: &Engine) -> Storage {
    let dir = engine.models_dir();
    Storage { bytes: dir_size(&dir), path: dir.to_string_lossy().into_owned() }
}

/// The bytes of every file under `dir`, links not followed (a Hugging Face
/// cache links snapshots to blobs: counted once). 0 when it isn't there.
pub fn dir_size(dir: &std::path::Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| match e.path().symlink_metadata() {
            Ok(m) if m.is_dir() => dir_size(&e.path()),
            Ok(m) if m.is_file() => m.len(),
            _ => 0,
        })
        .sum()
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
            ProviderKind::OpenAi | ProviderKind::Anthropic => {}
        }
    };
    if tokio::time::timeout(Duration::from_secs(15), unload).await.is_err() {
        tracing::warn!("unloading the other local provider's models took too long; going on");
    }
}

/// [`hand_over`] before a reply, raced against Stop: false when `cancel`
/// fired first. It still finishes then, as the next send won't do it again.
pub async fn hand_over_unless_stopped(
    http: &reqwest::Client,
    db: &Arc<Database>,
    engine: &Arc<Engine>,
    to: ProviderKind,
    cancel: &Notify,
) -> bool {
    let (http, db, engine) = (http.clone(), db.clone(), engine.clone());
    let work = tokio::spawn(async move { hand_over(&http, &db, &engine, to).await });
    tokio::select! {
        biased;
        _ = cancel.notified() => false,
        _ = work => true,
    }
}

/// An Ollama model's context maximum, read out of `/api/show`'s
/// `model_info` (`<general.architecture>.context_length`).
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
    fn the_catalog_leaves_out_what_loach_cant_use() {
        let model = |recipe: &str, label: &str, user: bool| {
            let entry = serde_json::json!({
                "id": "M-GGUF", "recipe": recipe, "labels": [label, "vision"], "user_registered": user,
                "checkpoint": "o/M-GGUF:Q4_K_M", "size": 2.5, "source": "modelscope",
            });
            catalog_model(serde_json::from_value(entry).unwrap())
        };
        assert_eq!(
            model("llamacpp", "chat", false),
            Some(CatalogModel {
                id: "M-GGUF".into(),
                checkpoint: "o/M-GGUF:Q4_K_M".into(),
                size: Some(2_500_000_000),
                source: Some("modelscope".into()),
            })
        );
        assert!(model("llamacpp", "embeddings", false).is_some());
        assert_eq!(model("llamacpp", "reranking", false), None);
        assert_eq!(model("llamacpp", "classification", false), None);
        assert_eq!(model("whispercpp", "chat", false), None, "another engine's");
        assert_eq!(model("llamacpp", "chat", true), None, "the user's own");
    }

    /// Stop did nothing while the other side's models were unloaded.
    #[tokio::test]
    async fn stop_ends_the_wait_for_a_hand_over() {
        // An Ollama that takes the connection and never answers.
        let ollama = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("loach.db")).unwrap());
        db.migrate().unwrap();
        let url = format!("http://{}", ollama.local_addr().unwrap());
        db.update_provider_connection(super::super::registry::OLLAMA_ID, "Ollama", &url, true).unwrap();
        let engine = Engine::new(dir.path().join("engine"), |_| {}).unwrap();
        *LOCAL_SIDE.lock() = Some(ProviderKind::Ollama);

        let cancel = Notify::new();
        cancel.notify_one();
        let http = reqwest::Client::new();
        let went_on = hand_over_unless_stopped(&http, &db, &engine, ProviderKind::Builtin, &cancel);
        assert!(!tokio::time::timeout(Duration::from_secs(2), went_on).await.expect("Stop was ignored"));
        // It's done all the same: the next send finds it so.
        tokio::time::timeout(Duration::from_secs(5), ollama.accept()).await.expect("dropped with the reply").unwrap();
    }

    #[test]
    fn the_load_size_is_the_chats_capped_at_the_model() {
        assert_eq!(context_size(Some(8192), Some(32768)), 8192);
        assert_eq!(context_size(Some(65536), Some(32768)), 32768);
        assert_eq!(context_size(None, None), super::super::ollama::DEFAULT_NUM_CTX);
        assert_eq!(context_size(Some(0), Some(4096)), 4096);
        assert_eq!(context_size(Some(4096), Some(0)), 4096, "an unknown maximum caps nothing");
    }

    /// The start of a GGUF file that names its architecture.
    fn gguf_of(architecture: &str) -> Vec<u8> {
        let mut out = b"GGUF".to_vec();
        out.extend(3u32.to_le_bytes());
        out.extend(0u64.to_le_bytes());
        out.extend(1u64.to_le_bytes());
        for (i, s) in ["general.architecture", architecture].iter().enumerate() {
            if i == 1 {
                out.extend(8u32.to_le_bytes());
            }
            out.extend((s.len() as u64).to_le_bytes());
            out.extend(s.as_bytes());
        }
        out
    }

    #[test]
    fn an_imported_file_brings_its_parts_and_its_projector() {
        let dir = tempfile::tempdir().unwrap();
        let put = |name: &str, architecture: &str| {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, gguf_of(architecture)).unwrap();
            path
        };

        // Alone with a projector, which is its own.
        let model = put("a/Qwen3.5-4B-Q4_K_M.gguf", "qwen35");
        let projector = put("a/mmproj-F16.gguf", "clip");
        let read = read_gguf_file(&model).unwrap();
        assert_eq!(read, GgufFile { stem: "Qwen3.5-4B-Q4_K_M".into(), main: model.clone(), mmproj: Some(projector.clone()), embedding: false });
        assert!(read_gguf_file(&projector).unwrap_err().contains("vision projector"));
        // Beside another model, whose it may be.
        put("a/gemma-4-E4B.gguf", "gemma4");
        assert_eq!(read_gguf_file(&model).unwrap().mmproj, None);

        // Any part of a split model stands for all of them.
        let first = put("b/Big-Q4-00001-of-00002.gguf", "qwen35");
        let second = put("b/Big-Q4-00002-of-00002.gguf", "qwen35");
        put("b/mmproj.gguf", "clip");
        let read = read_gguf_file(&second).unwrap();
        assert_eq!((read.stem.as_str(), &read.main), ("Big-Q4", &first));
        assert!(read.mmproj.is_some());
        std::fs::remove_file(&second).unwrap();
        let e = read_gguf_file(&first).unwrap_err();
        assert!(e.contains("split into 2 files") && e.contains("Big-Q4-00002-of-00002.gguf"), "{e}");

        assert!(read_gguf_file(&put("c/nomic.gguf", "nomic-bert")).unwrap().embedding);
        let not_a_model = dir.path().join("c/notes.gguf");
        std::fs::write(&not_a_model, "hello").unwrap();
        assert!(read_gguf_file(&not_a_model).unwrap_err().contains("isn't a GGUF model"));
    }

    /// Lemonade garbles accented letters on Windows, so it gets the file by a
    /// short path there, and the user sees the one they know.
    #[test]
    fn an_imported_file_can_have_accented_letters_in_its_path() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("zażółć 日");
        std::fs::create_dir(&folder).unwrap();
        let put = |name: &str| {
            std::fs::write(folder.join(name), gguf_of("qwen35")).unwrap();
            folder.join(name)
        };
        let split = put("głos-00001-of-00002.gguf");
        put("głos-00002-of-00002.gguf");
        let model = put("łoś.gguf");
        if crate::engine::engine_path(&model).is_none() {
            // The temporary folder's drive keeps no short names.
            assert!(read_gguf_file(&model).unwrap_err().contains("short names"));
            return;
        }
        let read = read_gguf_file(&model).unwrap();
        assert_eq!(read.stem, "łoś");
        assert_eq!(read.main.to_str().unwrap().is_ascii(), cfg!(windows));
        assert_eq!(dunce::canonicalize(&read.main).unwrap(), dunce::canonicalize(&model).unwrap());
        assert!(shown_checkpoint(read.main.to_string_lossy().into_owned()).ends_with("łoś.gguf"));
        // llama.cpp finds a split model's parts by the first one's name.
        assert_eq!(read_gguf_file(&split).is_err(), cfg!(windows));
    }

    #[test]
    fn an_imported_file_gets_a_name_nothing_else_has() {
        let dir = tempfile::tempdir().unwrap();
        let (here, there) = (dir.path().join("here.gguf"), dir.path().join("there.gguf"));
        std::fs::write(&here, "").unwrap();
        std::fs::write(&there, "").unwrap();
        let entry = |id: &str, checkpoint: &str, user: bool| -> ModelEntry {
            serde_json::from_value(serde_json::json!({ "id": id, "checkpoint": checkpoint, "user_registered": user })).unwrap()
        };
        let gone = dir.path().join("gone.gguf");
        let known = [
            entry("Qwen3.5-9B-GGUF", "unsloth/Qwen3.5-9B-GGUF:Q4", false),
            entry("mine", here.to_str().unwrap(), true),
            entry("moved", gone.to_str().unwrap(), true),
        ];
        let name = |stem: &str, main: &Path| import_name(stem, main, &known);
        assert_eq!(name("gemma 4 (E4B)", &there), "gemma-4--E4B");
        assert_eq!(name("Qwen3.5-9B-GGUF", &there), "Qwen3.5-9B-GGUF-2");
        assert_eq!(name("mine", &there), "mine-2");
        assert_eq!(name("renamed", &here), "mine", "imported again");
        assert_eq!(name("moved", &there), "moved", "its old file is gone");
        for stem in ["模型", "user.x", &"y".repeat(300)] {
            assert!(hf_name_ok(&name(stem, &there)), "{}", name(stem, &there));
        }
    }

    #[test]
    fn a_model_starts_without_its_projector_until_theres_an_image() {
        let model = |labels: &[&str]| -> ModelEntry { serde_json::from_value(serde_json::json!({ "id": "m", "labels": labels })).unwrap() };
        let vision = model(&["vision", "tool-calling"]);
        assert_eq!(server_args(Some(&vision), false), "--spec-type ngram-simple --no-mmproj");
        assert_eq!(server_args(Some(&vision), true), "--spec-type ngram-simple");
        assert_eq!(server_args(Some(&model(&[])), false), "--spec-type ngram-simple");
        // A model Lemonade gives drafting of its own keeps it.
        assert_eq!(server_args(Some(&model(&["mtp"])), false), "");
        assert_eq!(server_args(Some(&model(&["vision", "mtp"])), false), "--no-mmproj");
        // Not listed: whether it has a projector isn't known.
        assert_eq!(server_args(None, false), "--spec-type ngram-simple");

        let loaded = |args: &str| -> crate::engine::client::Loaded {
            serde_json::from_value(serde_json::json!({ "model_name": "m", "recipe_options": { "llamacpp_args": args } })).unwrap()
        };
        assert!(loaded("--cors-origins localhost --no-mmproj --parallel 1").without_projector());
        assert!(!loaded("--cors-origins localhost --parallel 1").without_projector());
        assert!(!loaded("--no-mmproj-offload").without_projector());
    }

    #[test]
    fn a_prompt_read_ahead_makes_way_for_the_next_request() {
        use futures_util::FutureExt as _;
        let (first, second) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        make_way(Some(&first));
        make_way(Some(&second));
        assert!(first.notified().now_or_never().is_some(), "another chat's prompt replaces it");
        assert!(second.notified().now_or_never().is_none());
        make_way(None);
        assert!(second.notified().now_or_never().is_some(), "a send stops it");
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
    fn a_full_disk_is_named_without_the_status_or_url() {
        // Refused up front, before anything downloads.
        let refused = describe_error(&ApiError {
            status: 500,
            code: None,
            message: "Insufficient disk space: download requires 0.4 GB but only 0.2 GB is available on /data/models".into(),
        });
        assert_eq!(
            refused,
            format!("{DISK_FULL} (Insufficient disk space: download requires 0.4 GB but only 0.2 GB is available on /data/models)")
        );
        assert!(refused.contains("built-in engine"), "the frontend passes it through: {refused}");
        // Stopped partway, read back from the job.
        let stopped = Job {
            status: "error".into(),
            error: Some(
                "Failed to download file https://huggingface.co/a/b/resolve/main/m.gguf: Disk full: not enough space to complete download"
                    .into(),
            ),
            ..Job::default()
        };
        assert_eq!(
            job_end(&stopped),
            JobEnd::Failed(format!("{DISK_FULL} (Disk full: not enough space to complete download)"))
        );
        // The OS's own words, as a write fails.
        let os = describe_error(&ApiError { status: 500, code: None, message: "write failed: No space left on device (os error 28)".into() });
        assert!(os.starts_with(DISK_FULL), "{os}");
        // Anything else is as it was.
        let other = describe_error(&ApiError { status: 500, code: None, message: "Disk read error".into() });
        assert!(other.starts_with("The built-in engine refused the request."), "{other}");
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
        match job_progress(&job, 0) {
            AdminEvent::Progress { status, digest, total, completed } => {
                assert_eq!(status, "downloading file 2 of 2");
                assert_eq!(digest.as_deref(), Some("mmproj-F16.gguf"));
                assert_eq!((total, completed), (Some(2_000_000_000), Some(1_500_000_000)));
            }
            other => panic!("{other:?}"),
        }
        // No size yet: indeterminate, not 0 of 0.
        let starting = Job { id: "model:x".into(), status: "downloading".into(), ..Job::default() };
        match job_progress(&starting, 0) {
            AdminEvent::Progress { status, total, completed, digest } => {
                assert_eq!((status.as_str(), total, completed, digest), ("downloading", None, None, None));
            }
            other => panic!("{other:?}"),
        }
        // Never past the total.
        let over = Job { total_download_size: 10, overall_bytes_downloaded: 12, ..starting.clone() };
        assert!(matches!(job_progress(&over, 0), AdminEvent::Progress { completed: Some(10), .. }));
        // Nor back to nothing while `lemond` checks what Loach fetched.
        let checking = Job { total_download_size: 10, overall_bytes_downloaded: 0, ..starting.clone() };
        assert!(matches!(job_progress(&checking, 9), AdminEvent::Progress { completed: Some(9), .. }));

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
    fn hugging_face_names_and_checkpoints() {
        assert!(hf_name_ok("Qwen3-8B-GGUF-Q4_K_M"));
        assert!(hf_name_ok("Qwen2.5-7B-Instruct-GGUF-UD-Q4_K_XL"));
        for bad in ["", "-x", "user.X", "Builtin.X", "extra.x", "a b", "a/b", "a:b", &"x".repeat(129)] {
            assert!(!hf_name_ok(bad), "{bad}");
        }
        assert!(hf_checkpoint_ok("unsloth/Qwen3-8B-GGUF", false));
        assert!(hf_checkpoint_ok("unsloth/Qwen3-8B-GGUF:Q4_K_M", true));
        assert!(!hf_checkpoint_ok("unsloth/Qwen3-8B-GGUF", true), "a pull names its variant");
        assert!(!hf_checkpoint_ok("unsloth/Qwen3-8B-GGUF:Q4_K_M", false), "a repo is looked up without one");
        for bad in ["Qwen3-8B-GGUF", "https://huggingface.co/a/b", "a/b/c", "a /b", "/b", "a/", "a/b: Q4"] {
            assert!(!hf_checkpoint_ok(bad, false) && !hf_checkpoint_ok(bad, true), "{bad}");
        }
        assert_eq!(listed_name("user.Qwen3-8B-GGUF-Q4_K_M"), "Qwen3-8B-GGUF-Q4_K_M");
        assert_eq!(listed_name("Qwen3-0.6B-GGUF"), "Qwen3-0.6B-GGUF");
        // A paused Hugging Face download is found by its listed name, and
        // resumed under its own.
        let job = |id: &str, model_name: &str| Job { id: id.into(), model_name: model_name.into(), ..Job::default() };
        let jobs = [job("model:Qwen3-0.6B-GGUF", ""), job("model:user.My-GGUF-Q4", "user.My-GGUF-Q4")];
        assert_eq!(job_of(&jobs, "My-GGUF-Q4").map(job_model), Some("user.My-GGUF-Q4"));
        assert_eq!(job_of(&jobs, "Qwen3-0.6B-GGUF").map(job_model), Some("Qwen3-0.6B-GGUF"));
        assert!(job_of(&jobs, "Other").is_none());
    }

    #[test]
    fn the_models_folder_is_sized_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(dir_size(&dir.path().join("missing")), 0);
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        std::fs::write(dir.path().join("a/one.gguf"), [0u8; 100]).unwrap();
        std::fs::write(dir.path().join("a/b/two.gguf.partial"), [0u8; 23]).unwrap();
        assert_eq!(dir_size(dir.path()), 123);
    }

    #[test]
    fn ollama_context_max_reads_the_architectures_length() {
        let info = serde_json::json!({ "general.architecture": "qwen3", "qwen3.context_length": 40960 });
        assert_eq!(ollama_context_max(Some(&info)), Some(40960));
        assert_eq!(ollama_context_max(Some(&serde_json::json!({ "llama.context_length": 8192 }))), None);
        assert_eq!(ollama_context_max(None), None);
    }
}
