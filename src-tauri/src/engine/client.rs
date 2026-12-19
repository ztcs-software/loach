//! Typed calls to a running `lemond`, over its private loopback port with
//! the keys of this launch. Only what the supervisor uses so far; Phase 3
//! adds the model calls on top of [`Client::request`].

use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::install::Cancelled;
use super::process::Keys;

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    base: String,
    api_key: Arc<str>,
    admin_key: Arc<str>,
}

#[derive(Debug, Deserialize)]
pub struct Health {
    #[serde(default)]
    pub version: Option<String>,
}

/// What `/v1/install/dry-run` resolves a backend to.
#[derive(Debug, Deserialize)]
pub struct DryRun {
    pub repo: String,
    pub version: String,
    pub filename: String,
}

/// One progress frame of a `/v1/install` (or `/v1/pull`) event stream.
#[derive(Debug, Deserialize, Clone, PartialEq)]
pub struct Progress {
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub bytes_downloaded: u64,
    #[serde(default)]
    pub bytes_total: u64,
}

#[derive(Debug, PartialEq)]
pub enum DownloadEvent {
    Progress(Progress),
    Complete,
    Error(String),
}

impl Client {
    pub fn new(port: u16, keys: &Keys) -> Result<Self> {
        // Its own client: always loopback, so never through a proxy the
        // environment names, and never redirected.
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .build()
            .context("couldn't set up the engine client")?;
        Ok(Self {
            http,
            base: format!("http://127.0.0.1:{port}"),
            api_key: keys.api.as_str().into(),
            admin_key: keys.admin.as_str().into(),
        })
    }

    /// A request to `path` with this launch's key: the admin key for
    /// `/internal/*`, which the API key doesn't open.
    pub fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        let key = if path.starts_with("/internal/") { &self.admin_key } else { &self.api_key };
        self.http.request(method, format!("{}{path}", self.base)).bearer_auth(key)
    }

    async fn json(&self, req: reqwest::RequestBuilder, what: &str) -> Result<Value> {
        let resp = req.send().await.with_context(|| format!("the engine didn't answer {what}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            bail!("the engine refused {what}: HTTP {status} {}", text.chars().take(300).collect::<String>());
        }
        serde_json::from_str(&text).with_context(|| format!("the engine's answer to {what} isn't JSON"))
    }

    pub async fn health(&self) -> Result<Health> {
        let v = self
            .json(self.request(Method::GET, "/v1/health").timeout(Duration::from_secs(2)), "a health check")
            .await?;
        Ok(serde_json::from_value(v)?)
    }

    pub async fn system_info(&self) -> Result<Value> {
        self.json(self.request(Method::GET, "/v1/system-info").timeout(Duration::from_secs(60)), "system-info")
            .await
    }

    /// Change settings at runtime (`/internal/set`). `lemond` saves them to
    /// `config.json`, which Loach rewrites before every start.
    pub async fn set(&self, patch: Value) -> Result<()> {
        self.json(self.request(Method::POST, "/internal/set").json(&patch).timeout(Duration::from_secs(10)), "a settings change")
            .await
            .map(drop)
    }

    /// Ask `lemond` to unload everything and exit. It answers first and
    /// exits about a second later.
    pub async fn shutdown(&self) -> Result<()> {
        self.json(self.request(Method::POST, "/internal/shutdown").timeout(Duration::from_secs(3)), "shutdown")
            .await
            .map(drop)
    }

    pub async fn install_dry_run(&self, recipe: &str, backend: &str) -> Result<DryRun> {
        let v = self
            .json(
                self.request(Method::POST, "/v1/install/dry-run")
                    .json(&json!({ "recipe": recipe, "backend": backend }))
                    .timeout(Duration::from_secs(30)),
                "the backend lookup",
            )
            .await?;
        Ok(serde_json::from_value(v)?)
    }

    /// Start a backend install and return its event stream. Closing the
    /// stream cancels the install (Phase 0), so it is held until the end.
    pub async fn install_stream(&self, recipe: &str, backend: &str) -> Result<reqwest::Response> {
        let resp = self
            .request(Method::POST, "/v1/install")
            .json(&json!({ "recipe": recipe, "backend": backend, "stream": true }))
            .send()
            .await
            .context("the engine didn't answer the backend install")?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            bail!("the engine refused the backend install: HTTP {status} {}", text.chars().take(300).collect::<String>());
        }
        Ok(resp)
    }
}

/// Read one SSE frame of a download stream: `event: progress|complete|error`
/// and a JSON `data:` line. Frames that carry neither are skipped.
pub fn parse_download_frame(frame: &str) -> Option<DownloadEvent> {
    let mut event = "message";
    let mut data = String::new();
    for line in crate::sse::frame_lines(frame) {
        if let Some(v) = line.strip_prefix("event:") {
            event = v.trim();
        } else if let Some(v) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(v.strip_prefix(' ').unwrap_or(v));
        }
    }
    let body: Value = serde_json::from_str(&data).unwrap_or(Value::Null);
    match event {
        "progress" => serde_json::from_value(body).ok().map(DownloadEvent::Progress),
        "complete" => Some(DownloadEvent::Complete),
        "error" => Some(DownloadEvent::Error(
            body.get("error").and_then(Value::as_str).map_or_else(|| data.clone(), str::to_string),
        )),
        _ => None,
    }
}

/// Drive a download's event stream to its end, holding the connection open
/// the whole time (closing it cancels the download), and pass each progress
/// frame on. A Stop drops the stream, which is what cancels it in `lemond`.
pub async fn drive_download(resp: reqwest::Response, cancel: &Notify, mut on_progress: impl FnMut(&Progress)) -> Result<()> {
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let chunk = tokio::select! {
            biased;
            _ = cancel.notified() => return Err(anyhow!(Cancelled)),
            c = stream.next() => c,
        };
        let Some(chunk) = chunk else {
            bail!("the engine closed the download before it finished");
        };
        buf.extend_from_slice(&chunk.context("the download stream broke off")?);
        if buf.len() > 1 << 20 && crate::sse::find_frame_end(&buf).is_none() {
            bail!("the engine sent a download frame over 1 MiB");
        }
        while let Some((end, delim)) = crate::sse::find_frame_end(&buf) {
            let frame = String::from_utf8_lossy(&buf[..end]).into_owned();
            buf.drain(..end + delim);
            match parse_download_frame(&frame) {
                Some(DownloadEvent::Progress(p)) => on_progress(&p),
                Some(DownloadEvent::Complete) => return Ok(()),
                Some(DownloadEvent::Error(e)) => bail!("{e}"),
                None => {}
            }
        }
    }
}

/// The llama.cpp backend to install, from `/v1/system-info`, in the plan's
/// order: Metal on macOS, CUDA on NVIDIA, Vulkan on any other GPU, CPU last.
/// Vulkan lists the CPU among its devices on some hosts (Phase 0), and a
/// Vulkan load "succeeds" on CPU, so it counts only with a real GPU listed.
pub fn choose_backend(system_info: &Value) -> Option<&'static str> {
    let backends = system_info.pointer("/recipes/llamacpp/backends")?.as_object()?;
    let usable = |name: &str| {
        backends
            .get(name)
            .filter(|b| b.get("state").and_then(Value::as_str).is_some_and(|s| s != "unsupported"))
    };
    let has_gpu = |b: &Value| {
        b.get("devices")
            .and_then(Value::as_array)
            .is_some_and(|d| d.iter().filter_map(Value::as_str).any(|d| d != "cpu"))
    };
    [("metal", false), ("cuda", true), ("vulkan", true), ("cpu", false)]
        .into_iter()
        .find(|(name, needs_gpu)| usable(name).is_some_and(|b| !needs_gpu || has_gpu(b)))
        .map(|(name, _)| name)
}

/// Whether `/v1/system-info` already reports `backend` installed.
pub fn backend_installed(system_info: &Value, backend: &str) -> bool {
    system_info
        .pointer(&format!("/recipes/llamacpp/backends/{backend}/state"))
        .and_then(Value::as_str)
        == Some("installed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_frames_parse_into_progress_completion_and_errors() {
        let p = parse_download_frame(
            "event: progress\ndata: {\"file\": \"llama.zip\", \"file_index\": 1, \"total_files\": 1, \"bytes_downloaded\": 512, \"bytes_total\": 1024, \"percent\": 50}",
        );
        assert_eq!(
            p,
            Some(DownloadEvent::Progress(Progress { file: "llama.zip".into(), bytes_downloaded: 512, bytes_total: 1024 }))
        );
        assert_eq!(parse_download_frame("event: complete\ndata: {\"percent\": 100}"), Some(DownloadEvent::Complete));
        assert_eq!(
            parse_download_frame("event: error\ndata: {\"error\": \"hash mismatch\"}"),
            Some(DownloadEvent::Error("hash mismatch".into()))
        );
        assert_eq!(parse_download_frame(": keep-alive"), None);
    }

    fn info(backends: Value) -> Value {
        json!({ "recipes": { "llamacpp": { "backends": backends } } })
    }

    #[test]
    fn the_backend_follows_metal_cuda_vulkan_then_cpu() {
        // This PC in Phase 0: CUDA on the RTX 4060, Vulkan on the iGPU and CPU.
        let pc = info(json!({
            "cuda": { "state": "installable", "devices": ["nvidia_gpu"] },
            "vulkan": { "state": "installable", "devices": ["amd_igpu", "cpu"] },
            "cpu": { "state": "installable", "devices": ["cpu"] },
            "rocm": { "state": "unsupported", "devices": [] }
        }));
        assert_eq!(choose_backend(&pc), Some("cuda"));

        let amd = info(json!({
            "cuda": { "state": "unsupported", "devices": [] },
            "vulkan": { "state": "installable", "devices": ["amd_dgpu"] },
            "cpu": { "state": "installed", "devices": ["cpu"] }
        }));
        assert_eq!(choose_backend(&amd), Some("vulkan"));

        // Vulkan with nothing but the CPU behind it is no GPU.
        let headless = info(json!({
            "vulkan": { "state": "installable", "devices": ["cpu"] },
            "cpu": { "state": "installable", "devices": ["cpu"] }
        }));
        assert_eq!(choose_backend(&headless), Some("cpu"));

        let mac = info(json!({
            "metal": { "state": "installable", "devices": ["apple_gpu"] },
            "cpu": { "state": "unsupported", "devices": [] }
        }));
        assert_eq!(choose_backend(&mac), Some("metal"));

        assert_eq!(choose_backend(&json!({})), None);
        assert!(backend_installed(&amd, "cpu"));
        assert!(!backend_installed(&amd, "vulkan"));
    }
}
