//! Typed calls to a running `lemond`, over its private loopback port with
//! the keys of this launch: what the supervisor uses, and the model calls
//! the built-in provider (`providers::builtin`) makes. A client is good for
//! one launch only: the port and keys change with every start, restarts
//! included, so callers ask the engine for it per request.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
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
}

#[derive(Debug, PartialEq)]
pub enum DownloadEvent {
    Progress(Progress),
    Complete,
    Error(String),
}

/// A refusal from `lemond`: its HTTP status, and the `code` and message of
/// its error body, which comes as `{"error": "…", "code": "…"}` or OpenAI's
/// `{"error": {"message": "…", "code": "…"}}`.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub code: Option<String>,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.code {
            Some(code) => write!(f, "HTTP {} {code}: {}", self.status, self.message),
            None => write!(f, "HTTP {}: {}", self.status, self.message),
        }
    }
}

impl std::error::Error for ApiError {}

/// Read an error body from `lemond` (see [`ApiError`]). A body that isn't
/// JSON is the message as it is, cut short.
pub fn parse_api_error(status: u16, body: &str) -> ApiError {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let err = v.get("error");
    let str_at = |v: Option<&Value>, key: &str| v.and_then(|v| v.get(key)).and_then(Value::as_str).map(str::to_string);
    let message = err
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| str_at(err, "message"))
        .or_else(|| str_at(Some(&v), "message"))
        .unwrap_or_else(|| body.trim().chars().take(300).collect());
    let code = str_at(Some(&v), "code")
        .or_else(|| str_at(err, "code"))
        .or_else(|| err.and_then(|e| e.get("code")).and_then(Value::as_i64).map(|n| n.to_string()))
        .filter(|c| !c.is_empty());
    ApiError { status, code, message }
}

/// A model `lemond` lists (`GET /v1/models`).
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct ModelEntry {
    pub id: String,
    #[serde(default, deserialize_with = "nullable")]
    pub labels: Vec<String>,
    /// The longest context the model was trained for, in tokens.
    #[serde(default)]
    pub max_context_window: Option<u64>,
    #[serde(default)]
    pub downloaded: bool,
    /// Its size when known: in GiB for one on disk (1.87 for 2,007,979,968
    /// bytes), in decimal GB as the catalog states it for one that isn't.
    #[serde(default)]
    pub size: Option<f64>,
    #[serde(default)]
    pub recipe: Option<String>,
    #[serde(default)]
    pub checkpoint: Option<String>,
    /// Where it's downloaded from: `huggingface` or `modelscope`.
    #[serde(default)]
    pub source: Option<String>,
    /// Registered by a pull from Hugging Face or an imported file
    /// (`user.<name>`), not one of the catalog's.
    #[serde(default)]
    pub user_registered: bool,
}

impl ModelEntry {
    /// Its size in bytes.
    pub fn bytes(&self) -> Option<u64> {
        let unit = if self.downloaded { 1_073_741_824.0 } else { 1e9 };
        self.size.filter(|s| *s > 0.0).map(|s| (s * unit) as u64)
    }

    /// Loach's capability names for the model's labels, as Ollama's
    /// `/api/show` names them: `thinking`, `tools`, `vision`, `embedding`.
    pub fn capabilities(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for label in &self.labels {
            let cap = match label.as_str() {
                "reasoning" => "thinking",
                "tool-calling" => "tools",
                "vision" => "vision",
                "embeddings" | "embedding" => "embedding",
                "reranking" => "reranking",
                _ => continue,
            };
            if !out.iter().any(|c| c == cap) {
                out.push(cap.to_string());
            }
        }
        out
    }

    /// Whether it's a llama.cpp model a chat can run (not an embedding or
    /// reranking model, nor a recipe Loach doesn't drive).
    pub fn is_chat(&self) -> bool {
        self.recipe.as_deref().is_none_or(|r| r == "llamacpp")
            && !self.labels.iter().any(|l| matches!(l.as_str(), "embeddings" | "embedding" | "reranking"))
    }
}

/// A model `lemond` has loaded (`/v1/health` → `all_models_loaded`).
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Loaded {
    pub model_name: String,
    /// `llm`, `embedding`, …
    #[serde(default, rename = "type")]
    pub kind: Option<String>,
    #[serde(default)]
    pub recipe_options: Option<Value>,
}

impl Loaded {
    /// The context size it was loaded with (Phase 0: read back from
    /// `recipe_options.ctx_size`).
    pub fn ctx_size(&self) -> Option<u32> {
        self.recipe_options
            .as_ref()?
            .get("ctx_size")?
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
    }

    pub fn is_llm(&self) -> bool {
        self.kind.as_deref().is_none_or(|k| k == "llm")
    }

    /// Whether it was loaded without its vision projector ([`NO_PROJECTOR`]
    /// among its arguments), so it can't be sent an image.
    pub fn without_projector(&self) -> bool {
        self.recipe_options
            .as_ref()
            .and_then(|o| o.get("llamacpp_args")?.as_str())
            .is_some_and(|args| args.split_whitespace().any(|a| a == NO_PROJECTOR))
    }
}

/// `llama-server`'s flag to leave a vision model's projector out, the one
/// projector flag Lemonade takes in a load's `llamacpp_args`.
pub const NO_PROJECTOR: &str = "--no-mmproj";

/// One download job (`GET /v1/downloads`).
#[derive(Debug, Clone, Deserialize, PartialEq, Default)]
pub struct Job {
    pub id: String,
    /// `model` for a model's download, `backend` for llama.cpp's.
    #[serde(default, rename = "type")]
    pub kind: String,
    /// The model it downloads, as the pull named it (`user.<name>` for a
    /// Hugging Face model it registered).
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub file_index: u64,
    #[serde(default)]
    pub total_files: u64,
    #[serde(default)]
    pub total_download_size: u64,
    #[serde(default)]
    pub overall_bytes_downloaded: u64,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
}

/// `null` for a list, as an empty one.
fn nullable<'de, D, T>(d: D) -> std::result::Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

/// The download job id `lemond` gives a model's pull.
pub fn model_job_id(model: &str) -> String {
    format!("model:{model}")
}

/// The namespace `lemond` registers a Hugging Face model under. It lists
/// the model without it (`user.X` as `X`) unless a catalog model has the
/// same name, which is why Loach never registers one that does.
pub const USER_PREFIX: &str = "user.";

/// A Hugging Face model for `/v1/pull` to register (as `user.<name>`)
/// before downloading it.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct HfSource {
    /// `owner/repo:VARIANT`, a variant `/v1/pull/variants` listed.
    pub checkpoint: String,
    /// The repo's vision projector, for a model that takes images.
    #[serde(default)]
    pub mmproj: Option<String>,
    /// An embedding model (the repo's suggested labels say so).
    #[serde(default)]
    pub embedding: bool,
}

/// The `/v1/pull` body that downloads `model` as a job: a catalog model by
/// its name, or with `source` a Hugging Face model registered as
/// `user.<model>` first (llama.cpp's recipe, its projector when it has one).
pub fn pull_body(model: &str, source: Option<&HfSource>) -> Value {
    let mut body = json!({ "model_name": model, "stream": true, "subscribe": false });
    if let Some(src) = source {
        body["model_name"] = json!(format!("{USER_PREFIX}{model}"));
        body["checkpoint"] = json!(src.checkpoint);
        body["recipe"] = json!("llamacpp");
        if let Some(mmproj) = &src.mmproj {
            body["mmproj"] = json!(mmproj);
            body["vision"] = json!(true);
        }
        if src.embedding {
            body["embedding"] = json!(true);
        }
    }
    body
}

/// What `GET /v1/pull/variants` says a Hugging Face repo offers.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
pub struct Variants {
    pub checkpoint: String,
    #[serde(default)]
    pub recipe: String,
    /// `gguf`, `onnx-ryzenai` or `collection`; Loach takes `gguf` only.
    #[serde(default)]
    pub repo_kind: String,
    /// The repo's name without its owner.
    #[serde(default)]
    pub suggested_name: String,
    #[serde(default, deserialize_with = "nullable")]
    pub suggested_labels: Vec<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub mmproj_files: Vec<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub variants: Vec<Variant>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
pub struct Variant {
    /// The quantization, e.g. `Q4_K_M`.
    pub name: String,
    /// Every file of it, from the registry's listing.
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub sharded: bool,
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
    /// `/internal/*`, which the API key doesn't open, and for a load, whose
    /// `llamacpp_args` Lemonade takes with that key only.
    pub fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        let admin = path.starts_with("/internal/") || path == "/v1/load";
        let key = if admin { &self.admin_key } else { &self.api_key };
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

    /// The `/v1` base the OpenAI-compatible routes live under, for the chat
    /// wire, and the API key that opens them. For this launch only.
    pub fn openai_base(&self) -> (String, String) {
        (format!("{}/v1", self.base), self.api_key.to_string())
    }

    /// A model call: JSON in, JSON out, a refusal as an [`ApiError`].
    async fn call(&self, req: reqwest::RequestBuilder) -> Result<Value> {
        let resp = req.send().await.context("the built-in engine didn't answer")?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(parse_api_error(status.as_u16(), &text).into());
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text).context("the built-in engine's answer isn't JSON")
    }

    /// The downloaded models, or with `show_all` the whole catalog too.
    pub async fn models(&self, show_all: bool) -> Result<Vec<ModelEntry>> {
        let path = if show_all { "/v1/models?show_all=true" } else { "/v1/models" };
        let v = self.call(self.request(Method::GET, path).timeout(Duration::from_secs(30))).await?;
        let list = match v {
            Value::Object(mut o) => o.remove("data").unwrap_or(Value::Array(Vec::new())),
            other => other,
        };
        serde_json::from_value(list).context("the built-in engine's model list didn't parse")
    }

    /// What's loaded now.
    pub async fn loaded(&self) -> Result<Vec<Loaded>> {
        let v = self.call(self.request(Method::GET, "/v1/health").timeout(Duration::from_secs(5))).await?;
        let list = v.get("all_models_loaded").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(list).context("the built-in engine's health check didn't parse")
    }

    /// Load `model`, with `ctx_size` tokens of context when given, and
    /// `args` for its `llama-server` beside the config's own, which Lemonade
    /// merges in. Loading a model that's loaded with the same options does
    /// nothing.
    pub async fn load(&self, model: &str, ctx_size: Option<u32>, args: &str) -> Result<()> {
        let mut body = json!({ "model_name": model });
        if let Some(n) = ctx_size {
            body["ctx_size"] = json!(n);
        }
        if !args.is_empty() {
            body["llamacpp_args"] = json!(args);
        }
        // A big model off a slow disk takes a while; bounded, so a wedged
        // engine can't hold a send forever.
        self.call(self.request(Method::POST, "/v1/load").json(&body).timeout(Duration::from_secs(600)))
            .await
            .map(drop)
    }

    /// Unload `model`, or every model.
    pub async fn unload(&self, model: Option<&str>) -> Result<()> {
        let body = match model {
            Some(m) => json!({ "model_name": m }),
            None => json!({}),
        };
        self.call(self.request(Method::POST, "/v1/unload").json(&body).timeout(Duration::from_secs(30)))
            .await
            .map(drop)
    }

    /// Delete a downloaded model's files (unloading it first).
    pub async fn delete(&self, model: &str) -> Result<()> {
        // It retries a locked file three times, five seconds apart.
        self.call(
            self.request(Method::POST, "/v1/delete")
                .json(&json!({ "model_name": model }))
                .timeout(Duration::from_secs(60)),
        )
        .await
        .map(drop)
    }

    /// Register a GGUF file on this computer as `user.<model>`, to run from
    /// where it is, in place of what that name stood for. Deleting it only
    /// drops the registration.
    pub async fn register_file(&self, model: &str, main: &Path, mmproj: Option<&Path>, embedding: bool) -> Result<()> {
        let mut body = json!({
            "model_name": format!("{USER_PREFIX}{model}"),
            "recipe": "llamacpp",
            "source": "local_path",
            "checkpoints": { "main": main },
            "labels": [],
        });
        if let Some(mmproj) = mmproj {
            body["checkpoints"]["mmproj"] = json!(mmproj);
            body["labels"] = json!(["vision"]);
        }
        if embedding {
            body["labels"] = json!(["embeddings"]);
        }
        self.call(self.request(Method::POST, "/v1/models/register").json(&body).timeout(Duration::from_secs(30)))
            .await
            .map(drop)
    }

    /// Start downloading `model` as a job (`subscribe: false`), which
    /// `/v1/downloads/control` can pause; a job's own stream, which would
    /// cancel the download when closed (Phase 0), is never opened. Calling
    /// it again for a paused or cancelled job resumes it from the bytes it
    /// has. Returns at once with the job.
    /// With `source`, a Hugging Face model is registered first (see
    /// [`pull_body`]), and its job is `model:user.<model>`.
    pub async fn start_pull(&self, model: &str, source: Option<&HfSource>) -> Result<Job> {
        let body = pull_body(model, source);
        let named = body["model_name"].as_str().unwrap_or(model).to_string();
        let v = self
            .call(self.request(Method::POST, "/v1/pull").json(&body).timeout(Duration::from_secs(60)))
            .await?;
        // Some answers carry the job; one with nothing to download says
        // only `{"status": "ok"}`.
        Ok(serde_json::from_value::<Job>(v.clone()).unwrap_or_else(|_| Job {
            id: model_job_id(&named),
            status: v.get("status").and_then(Value::as_str).unwrap_or_default().to_string(),
            ..Job::default()
        }))
    }

    /// The variants (quantizations) a Hugging Face repo offers. `lemond`
    /// asks Hugging Face, so it must be online (`Engine::go_online`).
    pub async fn pull_variants(&self, checkpoint: &str) -> Result<Variants> {
        let v = self
            .call(
                self.request(Method::GET, "/v1/pull/variants")
                    .query(&[("checkpoint", checkpoint)])
                    .timeout(Duration::from_secs(60)),
            )
            .await?;
        serde_json::from_value(v).context("the built-in engine's list of variants didn't parse")
    }

    /// Every download job `lemond` knows of.
    pub async fn downloads(&self) -> Result<Vec<Job>> {
        let v = self.call(self.request(Method::GET, "/v1/downloads").timeout(Duration::from_secs(10))).await?;
        let list = match v {
            Value::Object(mut o) => o.remove("downloads").or_else(|| o.remove("data")).unwrap_or(Value::Array(Vec::new())),
            other => other,
        };
        serde_json::from_value(list).context("the built-in engine's download list didn't parse")
    }

    /// `pause`, `cancel` or `remove` a download job.
    pub async fn download_control(&self, id: &str, action: &str) -> Result<()> {
        self.call(
            self.request(Method::POST, "/v1/downloads/control")
                .json(&json!({ "id": id, "action": action }))
                .timeout(Duration::from_secs(10)),
        )
        .await
        .map(drop)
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

    /// A catalog model by its name; a Hugging Face one registered as
    /// `user.<name>` with llama.cpp's recipe and its projector.
    #[test]
    fn pull_bodies() {
        assert_eq!(
            pull_body("Qwen3-0.6B-GGUF", None),
            json!({ "model_name": "Qwen3-0.6B-GGUF", "stream": true, "subscribe": false })
        );
        let src = HfSource { checkpoint: "unsloth/Qwen3.5-2B-GGUF:Q4_K_M".into(), mmproj: Some("mmproj-F16.gguf".into()), embedding: false };
        assert_eq!(
            pull_body("Qwen3.5-2B-GGUF-Q4_K_M", Some(&src)),
            json!({
                "model_name": "user.Qwen3.5-2B-GGUF-Q4_K_M",
                "checkpoint": "unsloth/Qwen3.5-2B-GGUF:Q4_K_M",
                "recipe": "llamacpp",
                "mmproj": "mmproj-F16.gguf",
                "vision": true,
                "stream": true,
                "subscribe": false,
            })
        );
        let embed = HfSource { checkpoint: "nomic-ai/nomic-embed-text-v2-moe-GGUF:Q8_0".into(), mmproj: None, embedding: true };
        assert_eq!(pull_body("e", Some(&embed))["embedding"], json!(true));
    }

    #[test]
    fn variants_parse_as_the_docs_show_them() {
        let v: Variants = serde_json::from_value(json!({
            "checkpoint": "unsloth/Qwen3-8B-GGUF",
            "source": "huggingface",
            "recipe": "llamacpp",
            "repo_kind": "gguf",
            "suggested_name": "Qwen3-8B-GGUF",
            "suggested_labels": ["chat"],
            "mmproj_files": null,
            "draft_files": [],
            "variants": [{ "name": "Q4_K_M", "primary_file": "Qwen3-8B-Q4_K_M.gguf", "files": ["Qwen3-8B-Q4_K_M.gguf"], "sharded": false, "size_bytes": 5027784512u64 }]
        }))
        .unwrap();
        assert_eq!(v.variants, vec![Variant { name: "Q4_K_M".into(), size_bytes: 5_027_784_512, sharded: false }]);
        assert!(v.mmproj_files.is_empty());
        let job: Job = serde_json::from_value(json!({ "id": "model:user.X", "type": "model", "model_name": "user.X", "status": "paused" })).unwrap();
        assert_eq!((job.kind.as_str(), job.model_name.as_str()), ("model", "user.X"));
    }

    #[test]
    fn download_frames_parse_into_progress_completion_and_errors() {
        let p = parse_download_frame(
            "event: progress\ndata: {\"file\": \"llama.zip\", \"file_index\": 1, \"total_files\": 1, \"bytes_downloaded\": 512, \"bytes_total\": 1024, \"percent\": 50}",
        );
        assert_eq!(
            p,
            Some(DownloadEvent::Progress(Progress { file: "llama.zip".into(), bytes_downloaded: 512 }))
        );
        assert_eq!(parse_download_frame("event: complete\ndata: {\"percent\": 100}"), Some(DownloadEvent::Complete));
        assert_eq!(
            parse_download_frame("event: error\ndata: {\"error\": \"hash mismatch\"}"),
            Some(DownloadEvent::Error("hash mismatch".into()))
        );
        assert_eq!(parse_download_frame(": keep-alive"), None);
    }

    /// `lemond` answers with `{"error": "…", "code": "…"}` or OpenAI's
    /// nested shape; both are read, and a body that isn't JSON is the message.
    #[test]
    fn error_bodies_parse_in_either_shape() {
        assert_eq!(
            parse_api_error(404, r#"{"error":"Model Qwen3-8B-GGUF not found","code":"model_not_found"}"#),
            ApiError { status: 404, code: Some("model_not_found".into()), message: "Model Qwen3-8B-GGUF not found".into() }
        );
        assert_eq!(
            parse_api_error(500, r#"{"error":{"message":"llama-server failed to start","type":"server_error","code":"model_load_error"}}"#),
            ApiError { status: 500, code: Some("model_load_error".into()), message: "llama-server failed to start".into() }
        );
        assert_eq!(
            parse_api_error(400, r#"{"error":"Lemonade is offline","code":"lemond_offline"}"#).code.as_deref(),
            Some("lemond_offline")
        );
        let plain = parse_api_error(502, "  <html>bad gateway</html> ");
        assert_eq!((plain.code, plain.message.as_str()), (None, "<html>bad gateway</html>"));
        assert_eq!(
            parse_api_error(404, r#"{"error":"Download not found"}"#).to_string(),
            "HTTP 404: Download not found"
        );
    }

    #[test]
    fn labels_become_capabilities_and_loads_read_their_context() {
        let m: ModelEntry = serde_json::from_value(json!({
            "id": "Qwen3-1.7B-GGUF", "labels": ["chat", "reasoning", "tool-calling", "hot"],
            "max_context_window": 40960, "downloaded": true, "size": 1.06, "recipe": "llamacpp"
        }))
        .unwrap();
        assert_eq!(m.capabilities(), ["thinking", "tools"]);
        assert!(m.is_chat());
        let embed: ModelEntry =
            serde_json::from_value(json!({ "id": "nomic-embed-text-v1-GGUF", "labels": ["embeddings"], "recipe": "llamacpp" })).unwrap();
        assert_eq!(embed.capabilities(), ["embedding"]);
        assert!(!embed.is_chat());
        // A null label list and missing fields are fine.
        let bare: ModelEntry = serde_json::from_value(json!({ "id": "user.x", "labels": null })).unwrap();
        assert!(bare.capabilities().is_empty() && !bare.downloaded && bare.max_context_window.is_none());

        let loaded: Loaded = serde_json::from_value(json!({
            "model_name": "Qwen3-1.7B-GGUF", "type": "llm", "recipe_options": { "ctx_size": 8192, "llamacpp_backend": "cuda" }
        }))
        .unwrap();
        assert_eq!(loaded.ctx_size(), Some(8192));
        assert!(loaded.is_llm());
        let embedding: Loaded = serde_json::from_value(json!({ "model_name": "e", "type": "embedding" })).unwrap();
        assert!(!embedding.is_llm() && embedding.ctx_size().is_none());
        assert_eq!(model_job_id("Qwen3-1.7B-GGUF"), "model:Qwen3-1.7B-GGUF");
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
