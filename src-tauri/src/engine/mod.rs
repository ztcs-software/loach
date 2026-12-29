//! The built-in engine: Lemonade's embeddable `lemond`, which installs and
//! runs llama.cpp, downloaded on demand (A1), kept under
//! `app_local_data_dir` (A5), pinned per Loach release (A7), and supervised
//! here. The status goes out as `engine://status` on every change.
//!
//! On disk, under `app_local_data_dir`:
//!
//! ```text
//! engine/
//!   lemonade-<version>/   the unpacked archive, its backend_versions.json pinned
//!   cache/                lemond's cache_dir: bin/<recipe>/<backend>/ (llama.cpp)
//!   config/               lemond's config_dir: config.json, written before each start
//!   logs/lemond.log       lemond's own log, size-capped
//!   downloads/            the archive while it downloads
//!   current.json          { version, backend, installed_at }
//! models/                 lemond's models_dir
//! ```

pub mod client;
pub mod fetch;
pub mod gguf;
pub mod install;
pub mod manifest;
pub mod process;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use futures_util::FutureExt;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use tokio::sync::{oneshot, watch, Notify};

use client::{Client, Loaded};
use install::{Cancelled, Current, Throttle};
use manifest::{manifest, Target};
use process::{Keys, OutputTail, RestartPolicy, Spawned};

/// The event every status change goes out on.
pub const STATUS_EVENT: &str = "engine://status";

/// How long a fresh `lemond` gets to answer its first health check.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(45);
/// How long `lemond` gets to exit after `/internal/shutdown` before it is
/// killed. It takes about a second (Phase 0).
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
/// How long quitting Loach waits for the engine at most.
const EXIT_DEADLINE: Duration = Duration::from_secs(4);
/// One progress report per this, at most, on the admin channel.
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

/// Where the engine's files live, under `app_local_data_dir`.
#[derive(Debug, Clone)]
pub struct Dirs {
    root: PathBuf,
}

impl Dirs {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
    pub fn engine(&self) -> PathBuf {
        self.root.join("engine")
    }
    pub fn version_dir(&self, version: &str) -> PathBuf {
        self.engine().join(format!("lemonade-{version}"))
    }
    pub fn cache(&self) -> PathBuf {
        self.engine().join("cache")
    }
    pub fn config(&self) -> PathBuf {
        self.engine().join("config")
    }
    pub fn logs(&self) -> PathBuf {
        self.engine().join("logs")
    }
    pub fn downloads(&self) -> PathBuf {
        self.engine().join("downloads")
    }
    pub fn current_file(&self) -> PathBuf {
        self.engine().join("current.json")
    }
    pub fn models(&self) -> PathBuf {
        self.root.join("models")
    }
}

/// `path` as the engine can open it. On Windows Lemonade starts
/// `llama-server` through an ANSI call, which garbles every letter outside
/// ASCII in the program's path and in the model's, so the part of `path` up
/// to the last such letter goes by its short (8.3) name. `None` where the
/// drive keeps no short names (exFAT, or a drive formatted without them).
#[cfg(windows)]
pub fn engine_path(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let ascii = |s: &std::ffi::OsStr| s.to_str().is_some_and(str::is_ascii);
    let parts: Vec<_> = path.components().collect();
    let Some(last) = parts.iter().rposition(|c| !ascii(c.as_os_str())) else {
        return Some(path.into());
    };
    let long: PathBuf = parts[..=last].iter().collect();
    let wide: Vec<u16> = long.as_os_str().encode_wide().chain([0]).collect();
    let mut short = vec![0u16; 32_768];
    // SAFETY: `wide` ends in a NUL and outlives the call, which writes no
    // further than `short`'s length.
    let len = unsafe {
        windows::Win32::Storage::FileSystem::GetShortPathNameW(windows::core::PCWSTR(wide.as_ptr()), Some(&mut short))
    } as usize;
    // A drive without short names gives the long one back.
    let short = PathBuf::from(std::ffi::OsString::from_wide(short.get(..len)?));
    if len > 0 && ascii(short.as_os_str()) {
        return Some(parts[last + 1..].iter().fold(short, |path, part| path.join(part)));
    }
    // With Windows' UTF-8 option on, the call garbles nothing.
    // SAFETY: takes nothing and only reads a setting.
    (unsafe { windows::Win32::Globalization::GetACP() } == 65001).then(|| path.into())
}

#[cfg(not(windows))]
pub fn engine_path(path: &Path) -> Option<PathBuf> {
    Some(path.into())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum EngineState {
    /// This system can't run the engine: no build for the platform, or the
    /// Linux gate (D9). `reason` says why, for the "Connect a provider" offer.
    Unsupported { reason: String },
    NotInstalled,
    Installing { step: InstallStep },
    Stopped,
    /// Launching, or waiting out the backoff before a restart.
    Starting,
    Ready { port: u16 },
    Failed { error: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallStep {
    Download,
    Verify,
    Extract,
    Start,
    Backend,
}

/// What `engine_status` returns and `engine://status` carries.
#[derive(Debug, Clone, Serialize)]
pub struct EngineStatus {
    #[serde(flatten)]
    pub state: EngineState,
    /// The installed engine version, if any.
    pub version: Option<String>,
    /// The version this Loach build pins.
    pub pinned_version: String,
    /// An older engine is installed than this build pins; `engine_install`
    /// updates it. (The plan's `UpdateAvailable`, kept beside the state:
    /// an engine with an update waiting can still be stopped or running.)
    pub update_available: bool,
    /// The llama.cpp backend installed for it (`cuda`, `vulkan`, `cpu`, `metal`).
    pub backend: Option<String>,
}

/// What an install would download, and where it would go, for the setup
/// screen to say before anything downloads (plan 5, step 2).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct EnginePlan {
    /// The Lemonade version this build pins.
    pub version: String,
    /// The engine archive's size, from `github.com/<engine_repo>`.
    pub engine_bytes: u64,
    pub engine_repo: String,
    /// The llama.cpp builds the engine may pick for this machine, also from
    /// GitHub: per backend, its smallest and largest archive.
    pub backends: Vec<BackendSize>,
    /// Where the engine and its llama.cpp go.
    pub folder: String,
    /// Where models go.
    pub models_folder: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BackendSize {
    pub backend: String,
    pub min_bytes: u64,
    pub max_bytes: u64,
}

/// `target`'s backends as [`BackendSize`]s: the GPU ones first, CPU last.
fn backend_sizes(target: &Target) -> Vec<BackendSize> {
    let rank = |b: &str| ["cuda", "rocm-stable", "metal", "vulkan", "cpu"].iter().position(|x| *x == b).unwrap_or(9);
    let mut out: Vec<BackendSize> = Vec::new();
    for a in &target.backends {
        match out.iter_mut().find(|b| b.backend == a.backend) {
            Some(b) => {
                b.min_bytes = b.min_bytes.min(a.size);
                b.max_bytes = b.max_bytes.max(a.size);
            }
            None => out.push(BackendSize { backend: a.backend.clone(), min_bytes: a.size, max_bytes: a.size }),
        }
    }
    out.sort_by_key(|b| (rank(&b.backend), b.backend.clone()));
    out
}

/// What moves the state machine. Every change goes through [`next`], so its
/// tests cover the rules the engine runs by.
#[derive(Debug, Clone)]
pub(crate) enum Event {
    BeginInstall,
    InstallStep(InstallStep),
    /// The install ended, done or not: where it leaves the engine.
    InstallEnded { installed: bool, running: Option<u16> },
    Start,
    Ready(u16),
    /// The process exited without being asked to.
    Crashed { retrying: bool, error: String },
    Stopped,
    Uninstalled,
    Unsupported(String),
}

/// The state after `event`, or why it isn't allowed now.
pub(crate) fn next(state: &EngineState, event: Event) -> Result<EngineState, String> {
    use EngineState as S;
    let installing = || "The engine is being installed. Cancel the install first.".to_string();
    match (state, event) {
        (_, Event::Unsupported(reason)) => Ok(S::Unsupported { reason }),
        (S::Unsupported { reason }, Event::Uninstalled) => Ok(S::Unsupported { reason: reason.clone() }),
        (S::Unsupported { reason }, _) => Err(reason.clone()),

        (S::Installing { .. }, Event::BeginInstall) => Err("The engine is already being installed.".into()),
        (S::Starting, Event::BeginInstall) => Err("The engine is starting. Try again in a moment.".into()),
        (_, Event::BeginInstall) => Ok(S::Installing { step: InstallStep::Download }),
        (S::Installing { .. }, Event::InstallStep(step)) => Ok(S::Installing { step }),
        (S::Installing { .. }, Event::InstallEnded { installed, running }) => Ok(match (running, installed) {
            (Some(port), _) => S::Ready { port },
            (None, true) => S::Stopped,
            (None, false) => S::NotInstalled,
        }),
        (S::Installing { .. }, _) => Err(installing()),
        (_, Event::InstallStep(_) | Event::InstallEnded { .. }) => Err("No install is running.".into()),

        (S::NotInstalled, Event::Start) => Err("The engine isn't installed.".into()),
        (S::Starting | S::Ready { .. }, Event::Start) => Ok(state.clone()),
        (_, Event::Start) => Ok(S::Starting),
        (S::Starting, Event::Ready(port)) => Ok(S::Ready { port }),
        (_, Event::Ready(_)) => Err("The engine isn't starting.".into()),
        (S::Starting | S::Ready { .. }, Event::Crashed { retrying: true, .. }) => Ok(S::Starting),
        (S::Starting | S::Ready { .. }, Event::Crashed { retrying: false, error }) => Ok(S::Failed { error }),
        (_, Event::Crashed { .. }) => Err("The engine isn't running.".into()),

        (S::NotInstalled, Event::Stopped) => Ok(S::NotInstalled),
        (_, Event::Stopped) => Ok(S::Stopped),
        (_, Event::Uninstalled) => Ok(S::NotInstalled),
    }
}

/// How a launch was asked for, which decides what its failure does.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Launch {
    /// `engine_start`: a failure is reported, not retried.
    User,
    /// After a crash: a failure counts as another crash.
    Restart,
    /// Inside an install, which handles its own failures.
    Install,
}

/// A step of the install, for the admin channel's progress frames.
#[derive(Debug, Clone)]
pub struct InstallProgress {
    pub status: String,
    pub file: Option<String>,
    pub completed: Option<u64>,
    pub total: Option<u64>,
}

impl InstallProgress {
    fn step(status: &str) -> Self {
        Self { status: status.into(), file: None, completed: None, total: None }
    }
    fn bytes(status: &str, file: &str, completed: u64, total: u64) -> Self {
        Self { status: status.into(), file: Some(file.into()), completed: Some(completed), total: Some(total) }
    }
}

const UNINSTALLING: &str = "The engine is being uninstalled.";

struct Inner {
    state: EngineState,
    current: Option<Current>,
    /// Whether a crash should bring the engine back: set by a start, cleared
    /// by a stop (and by giving up).
    want_running: bool,
    /// Stopped with Stop, and not started since — a stopped engine otherwise
    /// just hasn't been needed yet. See [`Need::Library`].
    stopped_by_user: bool,
    /// Its files are being deleted: nothing may start or install it.
    uninstalling: bool,
    restarts: RestartPolicy,
}

/// What a caller of [`Engine::ensure_ready`] needs the engine for, which
/// decides what a missing llama.cpp backend does (a cancelled or failed
/// backend step leaves the engine running without one, Phase 2).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Need {
    /// Only `lemond` itself: listing, downloading, deleting models.
    Process,
    /// A model load the user asked for (a send, Load on the Models page):
    /// a missing backend is installed first, which downloads it.
    Backend,
    /// A model load nobody is watching (the startup preload, the typing
    /// warm-up): a missing backend is reported, not downloaded behind the
    /// user's back.
    BackendIfThere,
    /// The Library's embeddings, the same but for an engine the user stopped
    /// or that gave up after an error: it stays that way, and searches go by
    /// keyword meanwhile. The indexer started it again within a second of
    /// Stop, and once a minute after it gave up.
    Library,
}

/// How a model is being used, for the keep-alive timer.
#[derive(Debug, Clone, Copy)]
struct Usage {
    /// Replies (or embedding batches) running on it now.
    busy: u32,
    last: Instant,
}

/// The models' side of the engine: what's in use, the effective context
/// sizes loads came back with, and how many downloads need it online.
#[derive(Default)]
struct Models {
    usage: std::collections::HashMap<String, Usage>,
    /// `(model, ctx_size asked for)` → the size `lemond` reported after
    /// loading it, so a load it adjusts isn't repeated on every send.
    effective_ctx: std::collections::HashMap<(String, u32), u32>,
}

/// The `lemond` this Loach started, while it runs.
struct Running {
    id: u64,
    port: u16,
    pid: Option<u32>,
    client: Client,
    exited: watch::Receiver<bool>,
    /// It has answered. Until then its exit is a failed start, which its
    /// launch reports; after that, a crash.
    ready: bool,
    /// Sending kills it; so does dropping it.
    kill: Option<oneshot::Sender<()>>,
}

pub struct Engine {
    /// As the engine can open them (`engine_path`).
    dirs: Dirs,
    /// As the user knows them.
    shown: Dirs,
    target: Option<&'static Target>,
    download: reqwest::Client,
    emit: Box<dyn Fn(&EngineStatus) + Send + Sync>,
    inner: Mutex<Inner>,
    run: tokio::sync::Mutex<Option<Running>>,
    next_id: AtomicU64,
    models: Mutex<Models>,
    /// One load at a time: two at once would evict each other.
    load_lock: tokio::sync::Mutex<()>,
    /// One backend install at a time, whether the install or a send runs it.
    backend_lock: tokio::sync::Mutex<()>,
    /// Downloads that need `offline` off now (see [`Online`]).
    online: tokio::sync::Mutex<usize>,
}

/// While held, `lemond` may reach GitHub and Hugging Face: `offline` is off
/// for as long as any download the user started holds one (Phase 0: with it
/// off, every model load contacts github.com). Dropping the last one turns
/// it back on, on every exit path.
pub struct Online {
    engine: Arc<Engine>,
    released: bool,
}

impl Online {
    /// Give it back now, and wait until `offline` is on again if this was
    /// the last one. Dropping it does the same in the background.
    pub async fn release(mut self) {
        self.released = true;
        self.engine.release_online().await;
    }
}

impl Drop for Online {
    fn drop(&mut self) {
        if !self.released {
            let engine = self.engine.clone();
            tauri::async_runtime::spawn(async move { engine.release_online().await });
        }
    }
}

/// While held, `model` counts as in use: the keep-alive timer leaves it
/// loaded, and starts counting when the last one goes.
pub struct InUse {
    engine: Arc<Engine>,
    model: String,
}

impl Drop for InUse {
    fn drop(&mut self) {
        let mut models = self.engine.models.lock();
        let usage = models.usage.entry(self.model.clone()).or_insert(Usage { busy: 0, last: Instant::now() });
        usage.busy = usage.busy.saturating_sub(1);
        usage.last = Instant::now();
    }
}

impl Engine {
    /// The engine under `root` (`app_local_data_dir`). Nothing is created on
    /// disk and nothing starts until a command asks.
    pub fn new(root: PathBuf, emit: impl Fn(&EngineStatus) + Send + Sync + 'static) -> Result<Arc<Self>> {
        // The Windows account's name is in `root`.
        let opens = engine_path(&root);
        let unopenable = opens.is_none().then(|| {
            format!(
                "The built-in engine can't run from {}: the path has accented or non-Latin letters, and its drive keeps no short names for them. Connect a provider instead.",
                root.display()
            )
        });
        let dirs = Dirs::new(opens.unwrap_or_else(|| root.clone()));
        let target = manifest::current_target().and_then(|key| manifest().target(key));
        let current = Current::read(&dirs);
        let state = match unsupported_reason(target).or(unopenable) {
            Some(reason) => EngineState::Unsupported { reason },
            None if current.is_some() => EngineState::Stopped,
            None => EngineState::NotInstalled,
        };
        Ok(Arc::new(Self {
            dirs,
            shown: Dirs::new(root),
            target,
            download: install::download_client()?,
            emit: Box::new(emit),
            inner: Mutex::new(Inner { state, current, want_running: false, stopped_by_user: false, uninstalling: false, restarts: RestartPolicy::default() }),
            run: tokio::sync::Mutex::new(None),
            next_id: AtomicU64::new(1),
            models: Mutex::default(),
            load_lock: tokio::sync::Mutex::new(()),
            backend_lock: tokio::sync::Mutex::new(()),
            online: tokio::sync::Mutex::new(0),
        }))
    }

    /// Whether an engine is on disk (whatever it's doing).
    pub fn is_installed(&self) -> bool {
        self.inner.lock().current.is_some()
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.shown.logs()
    }

    pub fn status(&self) -> EngineStatus {
        self.status_of(&self.inner.lock())
    }

    fn status_of(&self, inner: &Inner) -> EngineStatus {
        let pinned = manifest().lemonade.version.clone();
        let current = inner.current.as_ref();
        EngineStatus {
            state: inner.state.clone(),
            version: current.map(|c| c.version.clone()),
            update_available: current.is_some_and(|c| c.version != pinned),
            backend: current.and_then(|c| c.backend.clone()),
            pinned_version: pinned,
        }
    }

    /// Apply `event`, and tell the frontend when the state changed.
    fn apply(&self, event: Event) -> Result<EngineState, String> {
        let status = {
            let mut inner = self.inner.lock();
            let state = next(&inner.state, event)?;
            if state == inner.state {
                return Ok(state);
            }
            inner.state = state;
            self.status_of(&inner)
        };
        (self.emit)(&status);
        Ok(status.state)
    }

    fn emit_now(&self) {
        let status = self.status();
        (self.emit)(&status);
    }

    // ---------- start / stop ----------

    /// Start the installed engine and wait until it answers. Already running
    /// or starting: returns the status as it is.
    pub async fn start(self: &Arc<Self>) -> Result<EngineStatus, String> {
        // Checked and set under one lock, so of two starts at once only one
        // launches.
        let starting = {
            let mut inner = self.inner.lock();
            if inner.uninstalling {
                return Err(UNINSTALLING.into());
            }
            let state = next(&inner.state, Event::Start)?;
            if state == inner.state {
                None
            } else {
                inner.state = state;
                inner.want_running = true;
                inner.stopped_by_user = false;
                inner.restarts.reset();
                Some(self.status_of(&inner))
            }
        };
        if let Some(status) = starting {
            (self.emit)(&status);
            if let Err(e) = self.launch(Launch::User).await {
                let error = format!("{e:#}");
                let _ = self.apply(Event::Crashed { retrying: false, error: error.clone() });
                return Err(error);
            }
        }
        Ok(self.status())
    }

    async fn launch(self: &Arc<Self>, mode: Launch) -> Result<u16> {
        let current = self.inner.lock().current.clone().ok_or_else(|| anyhow!("The engine isn't installed."))?;
        let version_dir = self.dirs.version_dir(&current.version);
        self.spawn_and_wait(&version_dir, current.backend.as_deref(), mode).await
    }

    /// Write the config, start `lemond` on a fresh port with fresh keys, and
    /// wait for its health check. A failed launch is killed before this
    /// returns.
    async fn spawn_and_wait(self: &Arc<Self>, version_dir: &Path, backend: Option<&str>, mode: Launch) -> Result<u16> {
        install::write_config(&self.dirs, backend)?;
        let port = process::free_port()?;
        let keys = Keys::generate();
        let client = Client::new(port, &keys)?;
        let spawned = process::spawn(&self.dirs, &install::lemond_path(version_dir), port, &keys)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let pid = spawned.child.id();
        let output = spawned.output.clone();
        let (exited_tx, mut exited) = watch::channel(false);
        let (kill_tx, kill_rx) = oneshot::channel();
        *self.run.lock().await =
            Some(Running { id, port, pid, client: client.clone(), exited: exited.clone(), ready: false, kill: Some(kill_tx) });
        tokio::spawn(watch_process(self.clone(), id, spawned, exited_tx, kill_rx));

        // A stop that came in while this launched found nothing to stop yet,
        // or took this one: either way, it isn't wanted.
        let wanted = || mode == Launch::Install || self.inner.lock().want_running;
        if !wanted() {
            self.kill_launch(id).await;
            bail!("The engine was stopped while it was starting.");
        }
        let result = process::wait_healthy(&client, &mut exited, &output, HEALTH_TIMEOUT).await;
        // Still this launch's, or taken by a stop. One that exited right
        // after answering failed to start too.
        let (current, exited) = {
            let mut run = self.run.lock().await;
            let exited = *exited.borrow();
            let own = run.as_mut().filter(|r| r.id == id);
            let current = own.is_some();
            if let Some(r) = own {
                r.ready = result.is_ok() && !exited;
            }
            (current, exited)
        };
        if !current || !wanted() {
            self.kill_launch(id).await;
            bail!("The engine was stopped while it was starting.");
        }
        match result {
            Ok(health) if !exited => {
                if let Some(v) = health.version.filter(|v| !version_dir.ends_with(format!("lemonade-{v}"))) {
                    tracing::warn!("the engine in {} reports version {v}", version_dir.display());
                }
                self.inner.lock().restarts.healthy(Instant::now());
                if mode != Launch::Install {
                    let _ = self.apply(Event::Ready(port));
                }
                Ok(port)
            }
            failed => {
                if mode != Launch::Restart {
                    // Reported to the caller, not retried.
                    self.inner.lock().want_running = false;
                }
                self.kill_launch(id).await;
                Err(failed.err().unwrap_or_else(|| anyhow!(process::explain_start_failure(&output.text()))))
            }
        }
    }

    /// Take launch `id` if it's still the running one, kill it, and wait
    /// until it has exited.
    async fn kill_launch(&self, id: u64) {
        let Some(mut running) = self.run.lock().await.take_if(|r| r.id == id) else {
            return;
        };
        if let Some(kill) = running.kill.take() {
            let _ = kill.send(());
        }
        let _ = running.exited.wait_for(|e| *e).await;
    }

    /// A launch's process ended, by itself or killed. Nothing to do for one
    /// that never answered: its launch is waiting for it, and reports it.
    async fn on_exit(self: &Arc<Self>, id: u64, error: String) {
        let pid = {
            let mut run = self.run.lock().await;
            // Not there: a stop took it, or a newer launch replaced it.
            let Some(running) = run.take_if(|r| r.id == id && r.ready) else {
                return;
            };
            running.pid
        };
        if self.inner.lock().want_running {
            tracing::warn!("the engine (pid {pid:?}) stopped unexpectedly: {error}");
            self.after_crash(error);
        }
    }

    /// Restart after a crash, with backoff, or give up after three tries.
    fn after_crash(self: &Arc<Self>, error: String) {
        let delay = {
            let mut inner = self.inner.lock();
            if !inner.want_running {
                return;
            }
            let delay = inner.restarts.on_crash(Instant::now());
            if delay.is_none() {
                inner.want_running = false;
            }
            delay
        };
        let Some(delay) = delay else {
            let error = format!("The engine stopped unexpectedly and couldn't be restarted: {error}");
            let _ = self.apply(Event::Crashed { retrying: false, error });
            return;
        };
        let _ = self.apply(Event::Crashed { retrying: true, error });
        let engine = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if !engine.inner.lock().want_running || engine.run.lock().await.is_some() {
                return;
            }
            match engine.launch(Launch::Restart).await {
                Ok(_) => tracing::info!("the engine is back after a restart"),
                // Counted here alone: `on_exit` leaves a failed start be.
                Err(e) if engine.run.lock().await.is_none() && !e.to_string().contains("stopped while it was starting") => {
                    engine.after_crash(format!("{e:#}"));
                }
                Err(e) => tracing::warn!("the engine's restart failed: {e:#}"),
            }
        });
    }

    /// Stop the engine: `/internal/shutdown`, a short grace, then the kill.
    pub async fn stop(&self) -> Result<EngineStatus, String> {
        {
            let mut inner = self.inner.lock();
            next(&inner.state, Event::Stopped)?;
            inner.want_running = false;
            inner.stopped_by_user = true;
        }
        self.shutdown_process().await;
        let _ = self.apply(Event::Stopped);
        Ok(self.status())
    }

    /// Stop the running `lemond`, if any, gracefully first. What it started
    /// goes with it: the watcher drops its job / process group.
    async fn shutdown_process(&self) {
        let Some(mut running) = self.run.lock().await.take() else {
            return;
        };
        if running.client.shutdown().await.is_ok() {
            let _ = tokio::time::timeout(SHUTDOWN_GRACE, running.exited.wait_for(|e| *e)).await;
        }
        if !*running.exited.borrow() {
            if let Some(kill) = running.kill.take() {
                let _ = kill.send(());
            }
            let _ = tokio::time::timeout(Duration::from_secs(5), running.exited.wait_for(|e| *e)).await;
        }
    }

    /// For `RunEvent::Exit`: stop the engine cleanly, waiting a few seconds
    /// at most. Whatever is left then goes with Loach's process: the job's
    /// last handle closes on Windows, and `kill_all_now` kills the process
    /// group on Unix.
    pub fn shutdown_blocking(self: &Arc<Self>) {
        if self.run.try_lock().is_ok_and(|run| run.is_none()) {
            return;
        }
        self.inner.lock().want_running = false;
        let engine = self.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            tauri::async_runtime::block_on(engine.shutdown_process());
            let _ = done_tx.send(());
        });
        let _ = done_rx.recv_timeout(EXIT_DEADLINE);
    }

    // ---------- install / uninstall ----------

    /// Download, verify and unpack the pinned engine if it isn't installed
    /// (or is older), start it, and install the llama.cpp backend that suits
    /// this machine. Each step that's already done is skipped. Progress goes
    /// to `progress`; a Stop on `cancel` ends it with [`Cancelled`].
    pub async fn install(self: &Arc<Self>, cancel: &Notify, progress: &(dyn Fn(InstallProgress) + Send + Sync)) -> Result<()> {
        self.install_with(None, cancel, progress).await
    }

    /// [`install`](Self::install), with the backend chosen by the caller
    /// rather than from the hardware (the integration tests use the CPU one).
    pub(crate) async fn install_with(
        self: &Arc<Self>,
        backend: Option<&str>,
        cancel: &Notify,
        progress: &(dyn Fn(InstallProgress) + Send + Sync),
    ) -> Result<()> {
        let target = self.target.ok_or_else(|| anyhow!(unsupported_reason(None).unwrap_or_default()))?;
        {
            let mut inner = self.inner.lock();
            if inner.uninstalling {
                bail!(UNINSTALLING);
            }
            inner.state = next(&inner.state, Event::BeginInstall).map_err(|e| anyhow!(e))?;
        }
        self.emit_now();
        let result = self.install_steps(target, backend, cancel, progress).await;
        let running = self.run.lock().await.as_ref().map(|r| r.port);
        let installed = {
            let mut inner = self.inner.lock();
            // Running at the end (after an update, or with the backend in
            // place): a crash from here on restarts it.
            inner.want_running = running.is_some();
            inner.restarts.reset();
            inner.current.is_some()
        };
        let _ = self.apply(Event::InstallEnded { installed, running });
        result
    }

    fn step(&self, step: InstallStep, progress: &(dyn Fn(InstallProgress) + Send + Sync), status: &str) {
        let _ = self.apply(Event::InstallStep(step));
        progress(InstallProgress::step(status));
    }

    async fn install_steps(
        self: &Arc<Self>,
        target: &'static Target,
        backend: Option<&str>,
        cancel: &Notify,
        progress: &(dyn Fn(InstallProgress) + Send + Sync),
    ) -> Result<()> {
        let pinned = &manifest().lemonade.version;
        let installed = self.inner.lock().current.as_ref().map(|c| c.version.clone());
        if installed.as_ref() != Some(pinned) {
            self.install_engine(target, cancel, progress).await?;
        }
        if cancel.notified().now_or_never().is_some() {
            bail!(Cancelled);
        }
        self.install_backend(target, backend, cancel, progress).await
    }

    async fn install_engine(
        self: &Arc<Self>,
        target: &'static Target,
        cancel: &Notify,
        progress: &(dyn Fn(InstallProgress) + Send + Sync),
    ) -> Result<()> {
        crate::cutoff::refuse().map_err(|e| anyhow!(e))?;
        let m = manifest();
        let asset = &target.engine;
        self.step(InstallStep::Download, progress, "Downloading the engine");
        let mut throttle = Throttle::new(PROGRESS_EVERY);
        let archive = install::download(&self.download, &m.engine_url(asset), asset, &self.dirs.downloads(), cancel, |got, total| {
            if got == total || throttle.ready(Instant::now()) {
                progress(InstallProgress::bytes("Downloading the engine", &asset.name, got, total));
            }
        })
        .await?;

        self.step(InstallStep::Verify, progress, "Checking the download");
        let path = archive.clone();
        tokio::task::spawn_blocking(move || install::verify_file(&path, asset)).await??;
        if cancel.notified().now_or_never().is_some() {
            bail!(Cancelled);
        }

        self.step(InstallStep::Extract, progress, "Unpacking the engine");
        let (path, dirs) = (archive.clone(), self.dirs.clone());
        let version_dir = tokio::task::spawn_blocking(move || install::unpack_engine(&path, m, target, &dirs)).await??;
        let _ = tokio::fs::remove_file(&archive).await;
        // Gone if that left it empty.
        let _ = tokio::fs::remove_dir(self.dirs.downloads()).await;
        // Does it start at all? On Linux, this is where a missing library
        // shows (D9): the install can be tried again once it's there.
        if let Err(reason) = process::test_start(&install::lemond_path(&version_dir)).await {
            let _ = install::remove_dir_if_present(&version_dir);
            bail!(reason);
        }

        // Start the new version, replacing an older one that runs, and
        // switch `current.json` only once it answers.
        self.step(InstallStep::Start, progress, "Starting the engine");
        let old = self.inner.lock().current.clone();
        self.inner.lock().want_running = false;
        self.shutdown_process().await;
        let backend = old.as_ref().and_then(|c| c.backend.clone());
        let started = tokio::select! {
            biased;
            _ = cancel.notified() => Err(anyhow!(Cancelled)),
            r = self.spawn_and_wait(&version_dir, backend.as_deref(), Launch::Install) => r,
        };
        if let Err(e) = started {
            self.shutdown_process().await;
            let _ = install::remove_dir_if_present(&version_dir);
            return Err(e);
        }
        // No backend until the llama.cpp step has run for this version: after
        // an update an older build is still there, and an update cut short
        // before that step would pass for a finished one.
        let current = Current { version: m.lemonade.version.clone(), backend: None, installed_at: chrono::Utc::now().timestamp() };
        current.write(&self.dirs)?;
        self.inner.lock().current = Some(current);
        if let Some(old) = old.filter(|o| o.version != m.lemonade.version) {
            let _ = install::remove_dir_if_present(&self.dirs.version_dir(&old.version));
        }
        self.emit_now();
        Ok(())
    }

    /// Install the llama.cpp backend through `lemond` (`/v1/install`), with
    /// the digest Loach pinned for it in place (D7). `offline` is off only
    /// for the length of the download.
    async fn install_backend(
        self: &Arc<Self>,
        target: &'static Target,
        forced: Option<&str>,
        cancel: &Notify,
        progress: &(dyn Fn(InstallProgress) + Send + Sync),
    ) -> Result<()> {
        self.step(InstallStep::Backend, progress, "Setting up llama.cpp");
        // A send that found no backend runs this too (`ensure_ready`): the
        // second in line finds the first one's backend installed.
        let _one_at_a_time = self.backend_lock.lock().await;
        let running = self.run.lock().await.as_ref().map(|r| r.client.clone());
        let client = match running {
            Some(client) => client,
            None => {
                let started = tokio::select! {
                    biased;
                    _ = cancel.notified() => Err(anyhow!(Cancelled)),
                    r = self.launch(Launch::Install) => r,
                };
                if let Err(e) = started {
                    self.shutdown_process().await;
                    return Err(e);
                }
                self.run.lock().await.as_ref().map(|r| r.client.clone()).ok_or_else(|| anyhow!("The engine stopped."))?
            }
        };

        let info = client.system_info().await?;
        let backend = match forced {
            Some(b) => b.to_string(),
            None => client::choose_backend(&info)
                .ok_or_else(|| anyhow!("The engine found no llama.cpp backend this machine can run."))?
                .to_string(),
        };
        if !client::backend_installed(&info, &backend) {
            let dry = client.install_dry_run("llamacpp", &backend).await?;
            let asset = target
                .backend_asset(&dry.filename)
                .filter(|a| a.repo == dry.repo && a.tag == dry.version)
                .ok_or_else(|| anyhow!("Loach has no checksum for {}, so it won't let the engine download it unverified.", dry.filename))?;
            let status = format!("Downloading llama.cpp ({backend})");
            progress(InstallProgress::bytes(&status, &asset.name, 0, asset.size));
            // Back offline whatever happens (the guard's drop), so nothing
            // else reaches GitHub.
            let online = self.go_online(&client).await?;
            let resp = client.install_stream("llamacpp", &backend).await?;
            let mut throttle = Throttle::new(PROGRESS_EVERY);
            client::drive_download(resp, cancel, |p| {
                if throttle.ready(Instant::now()) {
                    progress(InstallProgress::bytes(&status, &asset.name, p.bytes_downloaded, asset.size));
                }
            })
            .await?;
            online.release().await;
            // With GitHub out of reach `lemond` keeps an older build, and
            // calls that done.
            if let Some(kept) = install::llamacpp_build(&self.dirs, &backend).filter(|b| *b != asset.tag) {
                bail!("the engine couldn't reach GitHub for llama.cpp {}, and kept {kept}", asset.tag);
            }
            progress(InstallProgress::bytes(&status, &asset.name, asset.size, asset.size));
        }
        client.set(json!({ "llamacpp": { "backend": backend } })).await?;
        let current = {
            let mut inner = self.inner.lock();
            let current = inner.current.as_mut().ok_or_else(|| anyhow!("The engine isn't installed."))?;
            current.backend = Some(backend);
            current.clone()
        };
        current.write(&self.dirs)?;
        self.emit_now();
        Ok(())
    }

    /// Stop the engine and delete its files: the unpacked versions, the
    /// llama.cpp backends, its config and logs; the models too with
    /// `remove_models`.
    pub async fn uninstall(&self, remove_models: bool) -> Result<EngineStatus, String> {
        {
            let mut inner = self.inner.lock();
            if inner.uninstalling {
                return Err(UNINSTALLING.into());
            }
            if matches!(inner.state, EngineState::Installing { .. }) {
                return Err(next(&inner.state, Event::Uninstalled).unwrap_err());
            }
            inner.want_running = false;
            inner.uninstalling = true;
        }
        self.shutdown_process().await;
        let dirs = self.dirs.clone();
        let removed = tokio::task::spawn_blocking(move || -> Result<()> {
            // First, what says it's installed: with a file left that can't be
            // deleted, it's then gone and can be installed again, rather than
            // installed with parts missing.
            install::remove_file_if_present(&dirs.current_file())?;
            remove_with_retry(&dirs.engine())?;
            if remove_models {
                remove_with_retry(&dirs.models())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r.map_err(|e| format!("{e:#}")));
        let gone = {
            let mut inner = self.inner.lock();
            inner.uninstalling = false;
            inner.current = Current::read(&self.dirs);
            inner.current.is_none()
        };
        if gone {
            let _ = self.apply(Event::Uninstalled);
            if let Some(reason) = unsupported_reason(self.target) {
                let _ = self.apply(Event::Unsupported(reason));
            }
        }
        removed.map(|()| self.status())
    }

    #[cfg(test)]
    async fn client_and_pid(&self) -> Option<(Client, Option<u32>)> {
        self.run.lock().await.as_ref().map(|r| (r.client.clone(), r.pid))
    }

    // ---------- models ----------

    /// What an install would download and where it would go; `None` where
    /// there's no build for this platform.
    pub fn plan(&self) -> Option<EnginePlan> {
        let target = self.target?;
        let m = manifest();
        Some(EnginePlan {
            version: m.lemonade.version.clone(),
            engine_bytes: target.engine.size,
            engine_repo: m.lemonade.repo.clone(),
            backends: backend_sizes(target),
            folder: self.shown.engine().display().to_string(),
            models_folder: self.shown.models().display().to_string(),
        })
    }

    /// The folder `lemond` keeps models in (its `models_dir`).
    pub fn models_dir(&self) -> PathBuf {
        self.dirs.models()
    }

    /// The running `lemond`'s client, for this launch only: the port and
    /// keys change with every start, restarts included, so ask again for
    /// each request rather than keeping it.
    pub async fn client(&self) -> Option<Client> {
        if !matches!(self.inner.lock().state, EngineState::Ready { .. }) {
            return None;
        }
        self.run.lock().await.as_ref().map(|r| r.client.clone())
    }

    /// The engine running and answering, started if it's installed and
    /// stopped (or failed; but see [`Need::Library`]), and with a llama.cpp
    /// backend as `need` says.
    /// A start runs to the end on its own even if the caller gives up
    /// (racing Stop): a launch dropped halfway would leave `Starting` with
    /// nobody to finish it. `cancel` stops a backend download.
    pub async fn ensure_ready(
        self: &Arc<Self>,
        need: Need,
        cancel: &Notify,
        progress: &(dyn Fn(InstallProgress) + Send + Sync),
    ) -> Result<Client, String> {
        let deadline = Instant::now() + HEALTH_TIMEOUT + Duration::from_secs(20);
        let client = loop {
            let (state, stopped_by_user) = {
                let inner = self.inner.lock();
                (inner.state.clone(), inner.stopped_by_user)
            };
            match state {
                EngineState::Unsupported { reason } => return Err(reason),
                EngineState::NotInstalled => {
                    return Err("The built-in engine isn't installed. Install it in Settings → Providers, or pick another model.".into())
                }
                EngineState::Installing { .. } => {
                    return Err("The built-in engine is being installed. Try again once it's done.".into())
                }
                EngineState::Stopped if need == Need::Library && stopped_by_user => {
                    return Err("The built-in engine is stopped. Start it in Settings → Providers.".into())
                }
                EngineState::Failed { .. } if need == Need::Library => {
                    return Err("The built-in engine stopped after an error. Start it in Settings → Providers.".into())
                }
                EngineState::Stopped | EngineState::Failed { .. } => {
                    let engine = self.clone();
                    let started = tauri::async_runtime::spawn(async move { engine.start().await });
                    match started.await {
                        Ok(Ok(_)) => {}
                        Ok(Err(e)) => return Err(format!("The built-in engine couldn't start: {e}")),
                        Err(_) => return Err("The built-in engine couldn't start.".into()),
                    }
                }
                EngineState::Starting => {}
                EngineState::Ready { .. } => {
                    if let Some(client) = self.client().await {
                        break client;
                    }
                }
            }
            if Instant::now() > deadline {
                return Err("The built-in engine didn't come up in time. Restart it in Settings → Providers.".into());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        let has_backend = self.inner.lock().current.as_ref().is_some_and(|c| c.backend.is_some());
        match need {
            Need::Process => Ok(client),
            _ if has_backend => Ok(client),
            Need::BackendIfThere | Need::Library => Err(
                "The built-in engine's llama.cpp backend isn't set up yet. Send a message to a built-in model, or finish the install in Settings → Providers."
                    .into(),
            ),
            Need::Backend => {
                let target = self.target.ok_or_else(|| unsupported_reason(None).unwrap_or_default())?;
                if let Err(e) = self.install_backend(target, None, cancel, progress).await {
                    if install::is_cancelled(&e) {
                        return Err(CANCELLED.into());
                    }
                    return Err(format!("The built-in engine couldn't set up llama.cpp: {e:#}"));
                }
                // The backend step runs on the client it was given; a crash
                // meanwhile means a new one.
                self.client().await.ok_or_else(|| "The built-in engine stopped.".to_string())
            }
        }
    }

    /// Hold `offline` off for a download (see [`Online`]). Turned off every
    /// time, so an engine that restarted meanwhile (back offline, from its
    /// config) is turned off again too. Never with Internet cutoff on.
    pub async fn go_online(self: &Arc<Self>, client: &Client) -> Result<Online> {
        crate::cutoff::refuse().map_err(|e| anyhow!(e))?;
        let mut count = self.online.lock().await;
        client.set(json!({ "offline": false })).await?;
        *count += 1;
        Ok(Online { engine: self.clone(), released: false })
    }

    async fn release_online(&self) {
        let mut count = self.online.lock().await;
        *count = count.saturating_sub(1);
        if *count > 0 {
            return;
        }
        // The running process's, whatever the state says: an install holds
        // one while it's `Installing`. Stopped meanwhile: it comes back
        // offline from its config anyway.
        let running = self.run.lock().await.as_ref().map(|r| r.client.clone());
        if let Some(client) = running {
            if let Err(e) = client.set(json!({ "offline": true })).await {
                tracing::warn!("couldn't put the built-in engine back offline: {e:#}");
            }
        }
    }

    /// Load `model` with `ctx_size` unless it's loaded with it already (or
    /// with the size `lemond` gave the same request before). `any_size`:
    /// a background task (memory extraction, compaction) takes the model as
    /// it's loaded, whatever its size, rather than reload it. `args`: what
    /// its `llama-server` starts with (`builtin::server_args`), and `images`:
    /// whether it's about to be sent one, for which a model loaded without
    /// its vision projector is loaded again. Nothing loads while an app lock
    /// is unanswered (`security::model_loads_allowed`).
    pub async fn ensure_loaded(
        &self,
        client: &Client,
        model: &str,
        ctx_size: Option<u32>,
        any_size: bool,
        args: &str,
        images: bool,
    ) -> Result<()> {
        if !crate::security::model_loads_allowed() {
            bail!("Unlock Loach first: nothing is loaded while the app lock is up.");
        }
        let _one_at_a_time = self.load_lock.lock().await;
        let loaded = client.loaded().await?;
        if let Some(now) = loaded.iter().find(|l| l.model_name == model) {
            let fits = match (ctx_size, now.ctx_size()) {
                _ if any_size => true,
                (None, _) => true,
                (Some(want), Some(have)) => {
                    want == have || self.models.lock().effective_ctx.get(&(model.to_string(), want)) == Some(&have)
                }
                (Some(_), None) => false,
            };
            if fits && !(images && now.without_projector()) {
                self.touch(model);
                return Ok(());
            }
        }
        client.load(model, ctx_size, args).await?;
        self.touch(model);
        if let Some(want) = ctx_size {
            let have = client.loaded().await.ok().and_then(|l| l.into_iter().find(|l| l.model_name == model)?.ctx_size());
            if let Some(have) = have.filter(|&h| h != want) {
                tracing::info!("the built-in engine loaded {model} with {have} tokens of context, not {want}");
                self.models.lock().effective_ctx.insert((model.to_string(), want), have);
            }
        }
        Ok(())
    }

    /// Mark `model` in use until the guard drops (see [`InUse`]).
    pub fn in_use(self: &Arc<Self>, model: &str) -> InUse {
        let mut models = self.models.lock();
        let usage = models.usage.entry(model.to_string()).or_insert(Usage { busy: 0, last: Instant::now() });
        usage.busy += 1;
        usage.last = Instant::now();
        InUse { engine: self.clone(), model: model.to_string() }
    }

    /// `model` was just used (or loaded): the keep-alive starts from now.
    fn touch(&self, model: &str) {
        let mut models = self.models.lock();
        let usage = models.usage.entry(model.to_string()).or_insert(Usage { busy: 0, last: Instant::now() });
        usage.last = Instant::now();
    }

    /// `model` is no longer loaded (or `None`: none is): forget its usage.
    pub fn forget_loaded(&self, model: Option<&str>) {
        let mut models = self.models.lock();
        match model {
            Some(m) => {
                models.usage.remove(m);
            }
            None => models.usage.clear(),
        }
    }

    /// The keep-alive: unload every model nobody has used for `keep` (the
    /// "Keep models loaded" setting, `ollama_keep_alive`). Called on a timer.
    pub async fn unload_idle(&self, keep: Duration) {
        let Some(client) = self.client().await else {
            self.forget_loaded(None);
            return;
        };
        let idle: Vec<String> = {
            let now = Instant::now();
            let models = self.models.lock();
            models
                .usage
                .iter()
                .filter(|(_, u)| u.busy == 0 && now.duration_since(u.last) >= keep)
                .map(|(m, _)| m.clone())
                .collect()
        };
        for model in idle {
            let _one_at_a_time = self.load_lock.lock().await;
            // Used again while this waited for the lock.
            let still_idle = self.models.lock().usage.get(&model).is_some_and(|u| u.busy == 0 && u.last.elapsed() >= keep);
            if !still_idle {
                continue;
            }
            match client.unload(Some(&model)).await {
                Ok(()) => tracing::info!("keep-alive: unloaded {model} from the built-in engine"),
                // Not loaded any more (evicted by another): nothing to do.
                Err(e) if e.downcast_ref::<client::ApiError>().is_some_and(|a| a.status == 404) => {}
                Err(e) => {
                    tracing::warn!("keep-alive: couldn't unload {model}: {e:#}");
                    continue;
                }
            }
            self.forget_loaded(Some(&model));
        }
    }

    /// Unload every chat model (not the embedding model the Library runs
    /// on), when an Ollama model takes over the VRAM.
    pub async fn unload_chat_models(&self) {
        let Some(client) = self.client().await else {
            return;
        };
        let _one_at_a_time = self.load_lock.lock().await;
        let Ok(loaded) = client.loaded().await else {
            return;
        };
        for l in loaded.into_iter().filter(Loaded::is_llm) {
            match client.unload(Some(&l.model_name)).await {
                Ok(()) => {
                    tracing::info!("unloaded {} from the built-in engine for Ollama", l.model_name);
                    self.forget_loaded(Some(&l.model_name));
                }
                Err(e) => tracing::warn!("couldn't unload {} from the built-in engine: {e:#}", l.model_name),
            }
        }
    }
}

/// What [`Engine::ensure_ready`] returns when the caller's Stop ended a
/// backend download, so it can end as cancelled rather than failed.
pub const CANCELLED: &str = "cancelled";

/// The `ollama_keep_alive` setting as the built-in engine reads it: how long
/// a model stays loaded after its last use, or `None` to keep it loaded
/// until unloaded. Ollama's spellings: a Go duration (`5m`, `1h30m`, `90s`),
/// whole seconds, a negative number for "until unloaded". Empty, or
/// anything else, is Ollama's default of five minutes.
pub fn keep_alive(setting: Option<&str>) -> Option<Duration> {
    const DEFAULT: Duration = Duration::from_secs(5 * 60);
    let s = setting.unwrap_or("").trim();
    if s.is_empty() {
        return Some(DEFAULT);
    }
    if let Ok(n) = s.parse::<i64>() {
        return if n < 0 { None } else { Some(Duration::from_secs(n as u64)) };
    }
    if s.starts_with('-') {
        return None;
    }
    // A Go duration: number-unit pairs, `h`, `m`, `s`, `ms`.
    let mut total = Duration::ZERO;
    let mut rest = s;
    while !rest.is_empty() {
        let digits = rest.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(rest.len());
        let Ok(n) = rest[..digits].parse::<f64>() else {
            return Some(DEFAULT);
        };
        rest = &rest[digits..];
        let unit = rest.find(|c: char| c.is_ascii_digit() || c == '.').unwrap_or(rest.len());
        let secs = match &rest[..unit] {
            "h" => n * 3600.0,
            "m" => n * 60.0,
            "s" => n,
            "ms" => n / 1000.0,
            _ => return Some(DEFAULT),
        };
        total += Duration::from_secs_f64(secs.max(0.0));
        rest = &rest[unit..];
    }
    Some(total)
}

/// The process's engine, for the code that has no `AppState` at hand (the
/// Library's embedding calls). Set once, in setup.
static GLOBAL: std::sync::OnceLock<Arc<Engine>> = std::sync::OnceLock::new();

pub fn set_global(engine: Arc<Engine>) {
    let _ = GLOBAL.set(engine);
}

pub fn global() -> Option<Arc<Engine>> {
    GLOBAL.get().cloned()
}

/// Why the engine can't run here, before anything is downloaded.
fn unsupported_reason(target: Option<&Target>) -> Option<String> {
    if target.is_none() {
        return Some("The built-in engine isn't available for this platform. Connect a provider instead.".into());
    }
    process::platform_gate()
}

/// Delete a folder, retrying briefly: on Windows a process that just exited
/// can hold its files a moment longer.
fn remove_with_retry(dir: &Path) -> Result<()> {
    let mut tries = 0;
    loop {
        match install::remove_dir_if_present(dir) {
            Ok(()) => return Ok(()),
            Err(_) if tries < 10 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(e),
        }
    }
}

/// Own one launch's process until it ends: by itself, or killed through
/// `kill` (sent or dropped). Then drop its job / process group, which stops
/// anything it left running (a `llama-server` orphaned when `lemond` alone
/// died), and report the exit.
async fn watch_process(engine: Arc<Engine>, id: u64, spawned: Spawned, exited: watch::Sender<bool>, kill: oneshot::Receiver<()>) {
    // The watchdog's write end lives as long as this does: until after the
    // process has exited.
    let Spawned { mut child, tree, output, watchdog: _watchdog } = spawned;
    let status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = kill => {
            let _ = child.start_kill();
            child.wait().await.ok()
        }
    };
    drop(tree);
    let _ = exited.send(true);
    engine.on_exit(id, describe_exit(status, &output)).await;
}

fn describe_exit(status: Option<std::process::ExitStatus>, output: &OutputTail) -> String {
    let code = match status.and_then(|s| s.code()) {
        Some(code) => format!("exit code {code}"),
        None => "killed".to_string(),
    };
    match process::last_error_line(&output.text()) {
        Some(line) => format!("{code}: {line}"),
        None => code,
    }
}

impl From<InstallProgress> for crate::stream::AdminEvent {
    fn from(p: InstallProgress) -> Self {
        Self::Progress { status: p.status, digest: p.file, total: p.total, completed: p.completed }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plan_sizes_each_backend_from_the_manifest_gpu_first() {
        let target = manifest().target("windows-x64").expect("windows target");
        let sizes = backend_sizes(target);
        assert_eq!(sizes.first().map(|b| b.backend.as_str()), Some("cuda"));
        assert_eq!(sizes.last().map(|b| b.backend.as_str()), Some("cpu"));
        for b in &sizes {
            assert!(b.min_bytes > 0 && b.min_bytes <= b.max_bytes, "{b:?}");
            let listed: Vec<u64> = target.backends.iter().filter(|a| a.backend == b.backend).map(|a| a.size).collect();
            assert_eq!(Some(b.min_bytes), listed.iter().copied().min());
            assert_eq!(Some(b.max_bytes), listed.iter().copied().max());
        }
        // Each backend once.
        let mut names: Vec<&str> = sizes.iter().map(|b| b.backend.as_str()).collect();
        names.dedup();
        assert_eq!(names.len(), sizes.len());
    }

    /// The Windows account's name is in the engine's folder, and Lemonade
    /// garbles its accented letters: the engine gets a short path, before the
    /// folder is even there, and the user sees the real one.
    #[test]
    fn the_engine_opens_a_folder_with_accented_letters() {
        let dir = tempfile::tempdir().unwrap();
        let plain = dir.path().join("Not there yet").join("engine");
        assert_eq!(engine_path(&plain), Some(plain.clone()));

        let account = dir.path().join("łukasz 日");
        std::fs::create_dir(&account).unwrap();
        let root = account.join("dev.loach.app");
        let engine = Engine::new(root.clone(), |_| {}).unwrap();
        let shown = engine.shown.engine();
        assert_eq!(shown, root.join("engine"));
        if engine_path(&root).is_none() {
            // The temporary folder's drive keeps no short names.
            assert!(matches!(engine.status().state, EngineState::Unsupported { .. }));
            return;
        }
        let opened = engine.dirs.engine();
        assert_eq!(opened.to_str().unwrap().is_ascii(), cfg!(windows), "{}", opened.display());
        assert!(opened.ends_with("dev.loach.app/engine"));
        std::fs::create_dir_all(&opened).unwrap();
        assert!(shown.is_dir());
    }
    use EngineState as S;

    fn crash(retrying: bool) -> Event {
        Event::Crashed { retrying, error: "boom".into() }
    }

    #[test]
    fn a_fresh_install_runs_through_its_steps_and_ends_ready() {
        let mut s = S::NotInstalled;
        assert!(next(&s, Event::Start).is_err(), "nothing to start yet");
        s = next(&s, Event::BeginInstall).unwrap();
        assert_eq!(s, S::Installing { step: InstallStep::Download });
        for step in [InstallStep::Verify, InstallStep::Extract, InstallStep::Start, InstallStep::Backend] {
            s = next(&s, Event::InstallStep(step)).unwrap();
            assert_eq!(s, S::Installing { step });
        }
        assert!(next(&s, Event::BeginInstall).is_err(), "one install at a time");
        assert!(next(&s, Event::Start).is_err());
        assert!(next(&s, Event::Stopped).is_err());
        assert!(next(&s, Event::Uninstalled).is_err());
        assert_eq!(next(&s, Event::InstallEnded { installed: true, running: Some(5000) }).unwrap(), S::Ready { port: 5000 });
    }

    #[test]
    fn an_install_that_ends_early_leaves_what_is_on_disk() {
        let installing = S::Installing { step: InstallStep::Download };
        assert_eq!(next(&installing, Event::InstallEnded { installed: false, running: None }).unwrap(), S::NotInstalled);
        assert_eq!(next(&installing, Event::InstallEnded { installed: true, running: None }).unwrap(), S::Stopped);
        assert!(next(&S::Stopped, Event::InstallStep(InstallStep::Verify)).is_err());
        // An update can begin while the engine runs.
        assert!(next(&S::Ready { port: 1 }, Event::BeginInstall).is_ok());
        assert!(next(&S::Starting, Event::BeginInstall).is_err());
    }

    #[test]
    fn start_ready_crash_and_stop() {
        let s = next(&S::Stopped, Event::Start).unwrap();
        assert_eq!(s, S::Starting);
        assert_eq!(next(&s, Event::Start).unwrap(), S::Starting, "a second start waits on the first");
        let s = next(&s, Event::Ready(4242)).unwrap();
        assert_eq!(s, S::Ready { port: 4242 });
        assert_eq!(next(&s, Event::Start).unwrap(), s, "already running");
        // A crash with retries left goes back to starting; out of retries, failed.
        assert_eq!(next(&s, crash(true)).unwrap(), S::Starting);
        assert_eq!(next(&S::Starting, crash(false)).unwrap(), S::Failed { error: "boom".into() });
        // Failed can be started again, and anything running can be stopped.
        assert_eq!(next(&S::Failed { error: "x".into() }, Event::Start).unwrap(), S::Starting);
        for s in [S::Starting, S::Ready { port: 1 }, S::Failed { error: "x".into() }] {
            assert_eq!(next(&s, Event::Stopped).unwrap(), S::Stopped);
        }
        // Late news about a process nobody waits for any more changes nothing.
        assert!(next(&S::Stopped, Event::Ready(1)).is_err());
        assert!(next(&S::Stopped, crash(true)).is_err());
    }

    #[test]
    fn unsupported_refuses_everything_but_says_why() {
        let s = next(&S::NotInstalled, Event::Unsupported("needs glibc 2.38".into())).unwrap();
        for e in [Event::BeginInstall, Event::Start, Event::Stopped, Event::Ready(1)] {
            assert_eq!(next(&s, e).unwrap_err(), "needs glibc 2.38");
        }
        assert_eq!(next(&s, Event::Uninstalled).unwrap(), s, "uninstalling leaves the reason");
    }

    #[test]
    fn uninstall_returns_to_not_installed() {
        for s in [S::Stopped, S::Ready { port: 1 }, S::Failed { error: "x".into() }, S::Starting] {
            assert_eq!(next(&s, Event::Uninstalled).unwrap(), S::NotInstalled);
        }
    }

    /// "Keep models loaded" (`ollama_keep_alive`), read the way Ollama reads
    /// it: a Go duration, whole seconds, negative for "until unloaded".
    #[test]
    fn keep_alive_reads_ollamas_spellings() {
        let mins = |m: u64| Some(Duration::from_secs(m * 60));
        assert_eq!(keep_alive(None), mins(5));
        assert_eq!(keep_alive(Some("")), mins(5));
        assert_eq!(keep_alive(Some("30m")), mins(30));
        assert_eq!(keep_alive(Some("1h")), mins(60));
        assert_eq!(keep_alive(Some("1h30m")), mins(90));
        assert_eq!(keep_alive(Some("90s")), Some(Duration::from_secs(90)));
        assert_eq!(keep_alive(Some("300")), Some(Duration::from_secs(300)));
        assert_eq!(keep_alive(Some("0")), Some(Duration::ZERO));
        assert_eq!(keep_alive(Some("-1")), None);
        assert_eq!(keep_alive(Some("-1m")), None);
        assert_eq!(keep_alive(Some("forever")), mins(5), "unreadable: Ollama's default");
    }

    #[test]
    fn the_status_serializes_flat_for_the_frontend() {
        let status = EngineStatus {
            state: S::Ready { port: 4242 },
            version: Some("2026.51.5".into()),
            pinned_version: "2026.51.5".into(),
            update_available: false,
            backend: Some("cuda".into()),
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({ "state": "ready", "port": 4242, "version": "2026.51.5", "pinned_version": "2026.51.5", "update_available": false, "backend": "cuda" })
        );
        let installing = EngineStatus { state: S::Installing { step: InstallStep::Backend }, ..status };
        assert_eq!(serde_json::to_value(&installing).unwrap()["step"], "backend");
    }
}

/// The real engine, for real: `cargo test --lib engine::live -- --ignored
/// --nocapture`. They download the pinned engine from GitHub (cached in
/// `LOACH_ENGINE_CACHE`, default a folder in the system temp dir) and the
/// llama.cpp backend `lemond` picks; set `LOACH_ENGINE_TEST_BACKEND=cpu` to
/// pin it. The crash test also pulls a 78 MB embedding model, and the
/// download test 1 GB of models.
#[cfg(test)]
mod live {
    use super::*;
    use EngineState as S;

    fn cache_dir() -> PathBuf {
        std::env::var_os("LOACH_ENGINE_CACHE")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("loach-engine-cache"))
    }

    fn forced_backend() -> Option<String> {
        std::env::var("LOACH_ENGINE_TEST_BACKEND").ok().filter(|b| !b.is_empty())
    }

    /// The archive, from the cache when it's there and verifies, else
    /// downloaded into it; then copied where the install looks first.
    async fn seed_archive(engine: &Engine) {
        let target = engine.target.expect("no engine for this platform");
        let cache = cache_dir();
        let cached = cache.join(&target.engine.name);
        if install::verify_file(&cached, &target.engine).is_err() {
            println!("downloading {} into {}", target.engine.name, cache.display());
            install::download(&engine.download, &manifest().engine_url(&target.engine), &target.engine, &cache, &Notify::new(), |_, _| {})
                .await
                .unwrap();
        }
        std::fs::create_dir_all(engine.dirs.downloads()).unwrap();
        std::fs::copy(&cached, engine.dirs.downloads().join(&target.engine.name)).unwrap();
    }

    fn new_engine(root: &Path) -> (Arc<Engine>, Arc<Mutex<Vec<EngineState>>>) {
        let seen: Arc<Mutex<Vec<EngineState>>> = Arc::default();
        let log = seen.clone();
        let engine = Engine::new(root.to_path_buf(), move |s| log.lock().push(s.state.clone())).unwrap();
        (engine, seen)
    }

    /// An engine that exits by itself while starting (its port taken, an
    /// antivirus) says why, and isn't started again behind that error. The
    /// test program stands in for it: it refuses `lemond`'s arguments.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_start_that_fails_keeps_its_reason_and_is_not_retried() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(dir.path().to_path_buf());
        let lemond = install::lemond_path(&dirs.version_dir("1.0"));
        std::fs::create_dir_all(lemond.parent().unwrap()).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &lemond).unwrap();
        Current { version: "1.0".into(), backend: None, installed_at: 0 }.write(&dirs).unwrap();
        let (engine, seen) = new_engine(dir.path());
        // Whatever this system's glibc.
        engine.inner.lock().state = S::Stopped;

        let error = engine.start().await.unwrap_err();
        assert!(error.contains("Unrecognized option"), "{error}");
        assert_eq!(engine.status().state, S::Failed { error });
        assert_eq!(seen.lock().len(), 2, "starting, then failed: {:?}", seen.lock());
        assert!(!engine.inner.lock().want_running, "a restart is on its way");
        assert!(engine.run.lock().await.is_none());
    }

    /// A send or the indexer started the engine again while its files were
    /// being deleted.
    #[tokio::test(flavor = "multi_thread")]
    async fn nothing_starts_an_engine_being_uninstalled() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, seen) = new_engine(dir.path());
        engine.inner.lock().state = S::Stopped;
        engine.inner.lock().uninstalling = true;
        assert_eq!(engine.start().await.unwrap_err(), UNINSTALLING);
        assert_eq!(engine.uninstall(false).await.unwrap_err(), UNINSTALLING);
        if engine.target.is_some() {
            assert_eq!(engine.install(&Notify::new(), &|_| {}).await.unwrap_err().to_string(), UNINSTALLING);
        }
        assert!(seen.lock().is_empty(), "{:?}", seen.lock());
    }

    /// With a file that can't be deleted, it stayed "installed" with parts
    /// missing.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn an_uninstall_that_leaves_a_file_isnt_installed() {
        use std::os::windows::fs::OpenOptionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(dir.path().to_path_buf());
        let lemond = install::lemond_path(&dirs.version_dir("1.0"));
        std::fs::create_dir_all(lemond.parent().unwrap()).unwrap();
        let _open = std::fs::OpenOptions::new().write(true).create(true).truncate(true).share_mode(0).open(&lemond).unwrap();
        Current { version: "1.0".into(), backend: None, installed_at: 0 }.write(&dirs).unwrap();
        let (engine, _) = new_engine(dir.path());
        assert!(engine.is_installed());
        assert!(engine.uninstall(false).await.unwrap_err().contains("couldn't remove"));
        assert!(!engine.is_installed() && !engine.inner.lock().uninstalling);
        assert!(Current::read(&dirs).is_none(), "nor after a restart");
    }

    /// Indexing and searching the Library started an engine again right
    /// after Stop, or after it had given up. One that just hasn't been
    /// needed yet still starts for them.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_library_leaves_a_stopped_engine_alone() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(dir.path().to_path_buf());
        Current { version: "1.0".into(), backend: None, installed_at: 0 }.write(&dirs).unwrap();
        let (engine, seen) = new_engine(dir.path());
        let ask = async || engine.ensure_ready(Need::Library, &Notify::new(), &|_| {}).await.err().unwrap();

        engine.inner.lock().state = S::Ready { port: 1 };
        engine.stop().await.unwrap();
        assert!(ask().await.contains("engine is stopped"));
        assert_eq!(engine.status().state, S::Stopped);
        engine.inner.lock().state = S::Failed { error: "gave up".into() };
        assert!(ask().await.contains("after an error"));
        assert!(!seen.lock().contains(&S::Starting), "{:?}", seen.lock());

        // There's no program to start, but it's tried, and so it is by a send.
        engine.inner.lock().state = S::Stopped;
        engine.inner.lock().stopped_by_user = false;
        assert!(ask().await.contains("couldn't start"));
        engine.inner.lock().state = S::Stopped;
        engine.inner.lock().stopped_by_user = true;
        assert!(engine.ensure_ready(Need::Process, &Notify::new(), &|_| {}).await.err().unwrap().contains("couldn't start"));
        assert!(!engine.inner.lock().stopped_by_user);
    }

    /// On a failure, print the end of `lemond`'s log before the temp folder
    /// goes: CI's macOS leg has no other way to say what went wrong.
    struct LogOnPanic(PathBuf);

    impl Drop for LogOnPanic {
        fn drop(&mut self) {
            if std::thread::panicking() {
                let log = std::fs::read_to_string(&self.0).unwrap_or_else(|e| format!("(no log: {e})"));
                let lines: Vec<&str> = log.lines().collect();
                eprintln!("--- last lines of {} ---", self.0.display());
                for line in &lines[lines.len().saturating_sub(80)..] {
                    eprintln!("{line}");
                }
            }
        }
    }

    fn print_progress(p: InstallProgress) {
        if p.completed.is_none() || p.completed == p.total {
            println!("  {} {:?}", p.status, p.file);
        }
    }

    async fn wait_until(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while !f() {
            assert!(Instant::now() < deadline, "timed out waiting until {what}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    #[cfg(windows)]
    fn alive(pid: u32) -> bool {
        use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        // SAFETY: plain Win32 calls on a handle closed here.
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code).is_ok();
            let _ = CloseHandle(h);
            ok && code == STILL_ACTIVE.0 as u32
        }
    }

    #[cfg(unix)]
    fn alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    /// Kill one process and nothing else, as Task Manager's "End task" does.
    #[cfg(windows)]
    fn kill_alone(pid: u32) {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        // SAFETY: plain Win32 calls on a handle closed here.
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, false, pid).unwrap();
            TerminateProcess(h, 1).unwrap();
            let _ = CloseHandle(h);
        }
    }

    #[cfg(unix)]
    fn kill_alone(pid: u32) {
        // SAFETY: only sends a signal to a process this test started.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }

    /// What the CI smoke job runs: install the pinned engine and a backend,
    /// check what Loach wrote, stop, start again, uninstall.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "downloads the pinned engine and a llama.cpp backend"]
    async fn smoke_install_start_stop_uninstall() {
        let root = tempfile::tempdir().unwrap();
        let (engine, seen) = new_engine(root.path());
        let _log = LogOnPanic(engine.dirs.logs().join("lemond.log"));
        assert_eq!(engine.status().state, S::NotInstalled);
        seed_archive(&engine).await;

        let backend = forced_backend();
        engine.install_with(backend.as_deref(), &Notify::new(), &print_progress).await.unwrap();
        let status = engine.status();
        println!("installed: {status:?}");
        assert!(matches!(status.state, S::Ready { .. }), "{status:?}");
        assert_eq!(status.version.as_deref(), Some(manifest().lemonade.version.as_str()));
        assert!(status.backend.is_some());
        assert!(!engine.dirs.downloads().join(&engine.target.unwrap().engine.name).exists(), "the archive was left behind");
        assert!(seen.lock().contains(&S::Installing { step: InstallStep::Backend }));

        let (client, pid) = engine.client_and_pid().await.unwrap();
        let pid = pid.unwrap();
        // lemond honours the config Loach wrote, and is offline again.
        let config: serde_json::Value = client.request(reqwest::Method::GET, "/internal/config").send().await.unwrap().json().await.unwrap();
        println!("config: offline={} broadcast={} llamacpp={}", config["offline"], config["broadcast"], config["llamacpp"]);
        assert_eq!(config["offline"], true);
        assert_eq!(config["broadcast"], false);
        assert_eq!(config["llamacpp"]["args"], "--cors-origins localhost");
        assert_eq!(config["llamacpp"]["prefer_system"], false);
        // The API key doesn't open /internal/*: only the admin key does.
        let api_only = reqwest::Client::new()
            .get(format!("{}/internal/config", client_base(&client)))
            .send()
            .await
            .unwrap();
        assert_eq!(api_only.status(), 401);
        // Backend digests are in place for lemond to check against.
        let versions = std::fs::read_to_string(
            engine.dirs.version_dir(&manifest().lemonade.version).join("resources").join("backend_versions.json"),
        )
        .unwrap();
        for b in &engine.target.unwrap().backends {
            assert!(versions.contains(&b.sha256), "no digest for {}", b.name);
        }
        let log = std::fs::read_to_string(engine.dirs.logs().join("lemond.log")).unwrap_or_default();
        let verified: Vec<&str> = log.lines().filter(|l| l.to_lowercase().contains("verified")).collect();
        println!("lemond log, verification lines: {verified:?}");

        let stopped = engine.stop().await.unwrap();
        assert_eq!(stopped.state, S::Stopped);
        assert!(!alive(pid), "lemond survived a stop");
        assert!(engine.client_and_pid().await.is_none());

        let again = engine.start().await.unwrap();
        assert!(matches!(again.state, S::Ready { .. }), "{again:?}");
        let (_, pid2) = engine.client_and_pid().await.unwrap();
        engine.stop().await.unwrap();
        assert!(!alive(pid2.unwrap()));

        let gone = engine.uninstall(true).await.unwrap();
        assert_eq!(gone.state, S::NotInstalled);
        assert!(!engine.dirs.engine().exists() && !engine.dirs.models().exists());
    }

    fn client_base(client: &Client) -> String {
        // The request URL carries the base; the test only needs the origin.
        let req = client.request(reqwest::Method::GET, "/").build().unwrap();
        format!("{}://{}", req.url().scheme(), req.url().authority())
    }

    /// Models from Hugging Face through the pull the app runs, its big files
    /// over many connections: paused and resumed, cancelled, ended by the
    /// engine stopping, and taken over by a second run, as after a reload of
    /// the window.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "downloads the engine, a backend and 1 GB of models"]
    async fn a_model_downloads_over_many_connections() {
        use crate::engine::client::HfSource;
        use crate::providers::builtin::{downloads, remove_download, run_pull};
        use crate::stream::AdminEvent as E;
        let root = tempfile::tempdir().unwrap();
        let (engine, _) = new_engine(root.path());
        let _log = LogOnPanic(engine.dirs.logs().join("lemond.log"));
        seed_archive(&engine).await;
        engine.install_with(forced_backend().as_deref(), &Notify::new(), &print_progress).await.unwrap();

        // Runs a pull, stopping it once `at` bytes are there; how it ended,
        // and the first and last byte counts it reported.
        let pull = |model: &'static str, hf: Option<HfSource>, at: u64, cancels: bool| {
            let engine = engine.clone();
            async move {
                let (cancel, pause) = (Notify::new(), Arc::new(Notify::new()));
                let started = Instant::now();
                let seen = Mutex::new(Vec::new());
                let end = run_pull(&engine, model, hf.as_ref(), &cancel, &pause, &|e| {
                    if let E::Progress { completed: Some(n), .. } = e {
                        seen.lock().push(n);
                        if n >= at {
                            if cancels { cancel.notify_one() } else { pause.notify_one() }
                        }
                    }
                })
                .await;
                let seen = seen.into_inner();
                let (first, last) = (seen.iter().copied().find(|n| *n > 0).unwrap_or(0), seen.last().copied().unwrap_or(0));
                let secs = started.elapsed().as_secs_f64();
                println!("{model}: {end:?} after {secs:.1} s, {first} -> {last} bytes, {:.1} MB/s", (last - first) as f64 / secs / 1e6);
                assert!(seen.is_sorted(), "the progress went back: {seen:?}");
                (end, first, last)
            }
        };
        let never = u64::MAX;

        let model = "Qwen3-0.6B-GGUF";
        let (end, _, paused_at) = pull(model, None, 100_000_000, false).await;
        assert!(matches!(end, E::Paused), "{end:?}");
        let listed = downloads(&engine).await.unwrap();
        println!("{listed:?}");
        assert!(listed.iter().any(|d| d.model == model && !d.running && d.status == "paused" && d.completed >= paused_at));
        let (end, resumed_at, _) = pull(model, None, never, false).await;
        assert!(matches!(end, E::Done), "{end:?}");
        assert!(resumed_at >= paused_at, "started again from {resumed_at}, paused at {paused_at}");

        let model = "Qwen3-0.6B-Q8";
        let hf = || Some(HfSource { checkpoint: "unsloth/Qwen3-0.6B-GGUF:Q8_0".into(), mmproj: None, embedding: false });
        let (end, ..) = pull(model, hf(), 100_000_000, true).await;
        assert!(matches!(end, E::Cancelled), "{end:?}");
        let fetched = |bytes: u64| {
            tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(downloads(&engine)))
                .is_ok_and(|l| l.iter().any(|d| d.model == model && d.running && d.completed > bytes))
        };
        let run = tokio::spawn(pull(model, hf(), never, false));
        wait_until("it's fetching again", 60, || fetched(200_000_000)).await;
        engine.stop().await.unwrap();
        let (end, ..) = tokio::time::timeout(Duration::from_secs(5), run).await.expect("it outlived the engine").unwrap();
        assert!(matches!(&end, E::Error { message } if message.contains("stopped")), "{end:?}");

        let lost = tokio::spawn(pull(model, hf(), never, false));
        wait_until("the first run is fetching", 60, || fetched(300_000_000)).await;
        assert!(remove_download(&engine, model).await.is_err(), "removed while it downloads");
        let (end, ..) = pull(model, None, never, false).await;
        assert!(matches!(end, E::Done), "{end:?}");
        assert!(matches!(lost.await.unwrap().0, E::Paused));

        let have = engine.client().await.unwrap().models(false).await.unwrap();
        for m in ["Qwen3-0.6B-GGUF", model] {
            assert!(have.iter().any(|e| e.id == m && e.downloaded), "{m} isn't there: {have:?}");
        }
        engine.stop().await.unwrap();
        let log = std::fs::read_to_string(engine.dirs.logs().join("lemond.log")).unwrap();
        for line in log.lines().filter(|l| l.to_lowercase().contains("hash") || l.contains("partial")) {
            println!("{line}");
        }
        engine.uninstall(true).await.unwrap();
    }

    /// Kill `lemond` alone, as Task Manager would: the `llama-server` it
    /// started must not survive it, and the engine must come back by itself.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "downloads the engine, a backend and a 78 MB model"]
    async fn a_crash_of_lemond_alone_is_reaped_and_restarted() {
        let root = tempfile::tempdir().unwrap();
        let (engine, seen) = new_engine(root.path());
        let _log = LogOnPanic(engine.dirs.logs().join("lemond.log"));
        seed_archive(&engine).await;
        engine.install_with(forced_backend().as_deref(), &Notify::new(), &print_progress).await.unwrap();
        let (client, pid) = engine.client_and_pid().await.unwrap();
        let lemond = pid.unwrap();

        // A model loaded, so a llama-server runs under lemond.
        let model = "nomic-embed-text-v1-GGUF";
        client.set(json!({ "offline": false })).await.unwrap();
        let pull = client
            .request(reqwest::Method::POST, "/v1/pull")
            .json(&json!({ "model_name": model, "stream": true }))
            .send()
            .await
            .unwrap();
        assert!(pull.status().is_success(), "pull: {}", pull.status());
        client::drive_download(pull, &Notify::new(), |_| {}).await.unwrap();
        client.set(json!({ "offline": true })).await.unwrap();
        let load = client
            .request(reqwest::Method::POST, "/v1/load")
            .json(&json!({ "model_name": model }))
            .send()
            .await
            .unwrap();
        assert!(load.status().is_success(), "load: {} {}", load.status(), load.text().await.unwrap_or_default());
        let health: serde_json::Value =
            client.request(reqwest::Method::GET, "/v1/health").send().await.unwrap().json().await.unwrap();
        let server = health["all_models_loaded"][0]["pid"].as_u64().expect("no llama-server pid") as u32;
        println!("lemond {lemond}, llama-server {server}");
        assert!(alive(server));

        seen.lock().clear();
        kill_alone(lemond);
        wait_until("the orphaned llama-server is gone", 10, || !alive(server)).await;
        println!("llama-server {server} is gone");
        wait_until("the engine is back", 60, || matches!(engine.status().state, S::Ready { .. })).await;
        let (_, pid) = engine.client_and_pid().await.unwrap();
        let restarted = pid.unwrap();
        assert_ne!(restarted, lemond);
        let states = seen.lock().clone();
        println!("states after the kill: {states:?}");
        assert_eq!(states.first(), Some(&S::Starting));

        engine.stop().await.unwrap();
        assert!(!alive(restarted));
        engine.uninstall(true).await.unwrap();
    }
}
