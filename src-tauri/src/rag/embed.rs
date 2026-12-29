//! Embedding calls for the retrieval index: Ollama's `/api/embed`, an
//! OpenAI-compatible `/embeddings`, or the built-in engine's, on the
//! connection chosen in Settings → Library.
//!
//! Both go through the shared provider client with the same guards the chat
//! path uses: link-local hosts are refused, and an API key only travels
//! over https or to loopback.

use std::time::Duration;

use serde::Deserialize;

use crate::db::Database;
use crate::providers::registry::{self, ProviderKind};

/// Long enough for Ollama to load the model on the first batch.
const EMBED_TIMEOUT: Duration = Duration::from_secs(120);
/// A query embedding sits on the send path, so it gets less patience.
const QUERY_TIMEOUT: Duration = Duration::from_secs(20);

/// Why an embedding request failed.
#[derive(Debug)]
pub struct EmbedError {
    pub message: String,
    /// The server answered and turned the input down (too long, malformed),
    /// as opposed to being unreachable, rate-limiting, overloaded or missing
    /// the model — failures that say nothing about the input itself.
    pub refused: bool,
    /// The server said it can't take it right now (429, 503): it's to be
    /// asked again later, even if a smaller request would go through.
    pub busy: bool,
}

impl std::fmt::Display for EmbedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// Transport, decoding and setup failures: never about the input.
impl From<String> for EmbedError {
    fn from(message: String) -> Self {
        Self { message, refused: false, busy: false }
    }
}

/// Whether an error response means "this input can't be embedded" rather
/// than "the server can't embed right now". 400 / 413 / 422 are the
/// input-is-wrong statuses; llama.cpp-based servers answer an input over
/// their batch size with a 500 that says so, hence the wording check.
pub fn is_refusal(status: u16, message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    matches!(status, 400 | 413 | 422)
        || (status >= 500 && (m.contains("too large") || m.contains("too long")))
}

#[derive(Debug, Clone, PartialEq)]
pub struct EmbedConfig {
    /// The connection's id (`embedding_provider`).
    pub provider: String,
    /// How to talk to it. Not part of the index key: the id and the server
    /// already name it.
    pub kind: ProviderKind,
    pub model: String,
    pub base_url: String,
}

impl EmbedConfig {
    /// The configured embedding model, or `None` when none is set — the
    /// index then stays keyword-only. So it does while the connection is
    /// gone or switched off.
    pub fn from_db(db: &Database) -> Option<Self> {
        let get = |k: &str| db.get_setting(k).ok().flatten().unwrap_or_default();
        let model = get("embedding_model").trim().to_string();
        if model.is_empty() {
            return None;
        }
        // Unset means Ollama, as it did before connections.
        let id = match get("embedding_provider") {
            id if id.is_empty() => registry::OLLAMA_ID.to_string(),
            id => id,
        };
        let endpoint = registry::endpoint(db, &id).ok()?;
        Some(Self { provider: endpoint.id, kind: endpoint.kind, model, base_url: endpoint.base_url })
    }

    /// `provider:model`, as the index status names the model.
    pub fn model_label(&self) -> String {
        format!("{}:{}", self.provider, self.model)
    }

    /// What `rag_chunks.embed_model` records, so switching provider, model
    /// or server marks every existing vector stale: the same tag on another
    /// server can be another build of the model, with vectors of the same
    /// length that don't compare. The built-in engine's row holds no URL
    /// (its port changes with every launch), so its key holds no port and a
    /// launch doesn't re-embed the Library.
    pub fn model_key(&self) -> String {
        format!("{}@{}", self.model_label(), self.base_url.trim_end_matches('/'))
    }
}

/// Formats a chunk (given its document title) for embedding.
type DocFormat = fn(&str, &str) -> String;
/// Formats a search query for embedding.
type QueryFormat = fn(&str) -> String;

/// Several embedding models are trained with task prefixes and retrieve
/// noticeably worse without them. Returns `(document, query)` formatters.
fn prefixes(model: &str) -> (DocFormat, QueryFormat) {
    let m = model.to_ascii_lowercase();
    if m.contains("nomic-embed") {
        (|t, x| format!("search_document: {t}\n\n{x}"), |q| format!("search_query: {q}"))
    } else if m.contains("embeddinggemma") {
        (
            |t, x| format!("title: {} | text: {x}", if t.is_empty() { "none" } else { t }),
            |q| format!("task: search result | query: {q}"),
        )
    } else if m.contains("mxbai-embed") {
        (
            |t, x| format!("{t}\n\n{x}"),
            |q| format!("Represent this sentence for searching relevant passages: {q}"),
        )
    } else if m.contains("qwen3-embedding") {
        (
            |t, x| format!("{t}\n\n{x}"),
            |q| format!("Instruct: Given a question, retrieve passages that answer it\nQuery: {q}"),
        )
    } else {
        (|t, x| format!("{t}\n\n{x}"), |q| q.to_string())
    }
}

/// Text the indexer embeds for one chunk of the document titled `title`.
pub fn document_input(cfg: &EmbedConfig, title: &str, text: &str) -> String {
    (prefixes(&cfg.model).0)(title, text)
}

/// Embed one search query, unit-length. The time limit covers everything a
/// send waits for: the built-in engine starting and the model loading took
/// minutes behind a big chat model's load. Both go on past it (the work has
/// its own task), so a later message finds them ready.
pub async fn embed_query(http: &reqwest::Client, cfg: &EmbedConfig, query: &str) -> Result<Vec<f32>, EmbedError> {
    let input = (prefixes(&cfg.model).1)(query);
    let (http, cfg) = (http.clone(), cfg.clone());
    let work = tokio::spawn(async move { embed(&http, &cfg, &[input], QUERY_TIMEOUT).await });
    let mut out = tokio::time::timeout(QUERY_TIMEOUT, work)
        .await
        .map_err(|_| format!("no answer within {} seconds", QUERY_TIMEOUT.as_secs()))?
        .map_err(|e| e.to_string())??;
    out.pop().ok_or_else(|| "the embedding model returned nothing".to_string().into())
}

/// Embed a batch of inputs, unit-length, in input order.
pub async fn embed_batch(http: &reqwest::Client, cfg: &EmbedConfig, inputs: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
    embed(http, cfg, inputs, EMBED_TIMEOUT).await
}

/// Embed one trivial input: whether the model embeds anything at all, when
/// an input failed on its own or every real input was refused. Background
/// work, so the indexer's patience: after a runner crashed on an input,
/// Ollama reloads the model before answering.
pub async fn probe(http: &reqwest::Client, cfg: &EmbedConfig) -> Result<(), EmbedError> {
    embed(http, cfg, &["hello".to_string()], EMBED_TIMEOUT).await.map(|_| ())
}

#[derive(Deserialize)]
struct OllamaEmbedResponse {
    embeddings: Vec<Vec<f32>>,
}

#[derive(Deserialize)]
struct OpenAIEmbedResponse {
    data: Vec<OpenAIEmbedding>,
}

#[derive(Deserialize)]
struct OpenAIEmbedding {
    index: usize,
    embedding: Vec<f32>,
}

async fn embed(
    http: &reqwest::Client,
    cfg: &EmbedConfig,
    inputs: &[String],
    timeout: Duration,
) -> Result<Vec<Vec<f32>>, EmbedError> {
    if cfg.kind == ProviderKind::Builtin {
        return embed_builtin(http, cfg, inputs, timeout).await;
    }
    // Dropped if Internet cutoff is switched on meanwhile: the inputs are the
    // user's documents.
    crate::cutoff::reach(&cfg.base_url, embed_at_url(http, cfg, inputs, timeout)).await?
}

async fn embed_at_url(
    http: &reqwest::Client,
    cfg: &EmbedConfig,
    inputs: &[String],
    timeout: Duration,
) -> Result<Vec<Vec<f32>>, EmbedError> {
    if cfg.kind == ProviderKind::Anthropic {
        return Err("Anthropic has no embedding models: pick one from another provider for the Library."
            .to_string()
            .into());
    }
    crate::providers::refuse_link_local_host(&cfg.base_url).await?;
    crate::providers::ollama::refuse_cloud_model(http, &cfg.base_url, &cfg.model).await?;
    let http = crate::providers::http_for(http, &cfg.base_url);
    let vectors = if cfg.kind == ProviderKind::OpenAi {
        let mut req = http
            .post(format!("{}/embeddings", cfg.base_url.trim_end_matches('/')))
            .timeout(timeout)
            .json(&serde_json::json!({ "model": cfg.model, "input": inputs }));
        // Off the runtime — blocking OS-keyring read, as in the chat path.
        // A keyring that can't be read counts as no key, as it does there
        // and in model listing: on Linux without a Secret Service, failing
        // here left a keyless LM Studio unable to embed anything — every
        // search keyword-only — while chatting with it worked.
        let id = cfg.provider.clone();
        let key = tokio::task::spawn_blocking(move || crate::secrets::get_provider_key(&id).ok().flatten())
            .await
            .ok()
            .flatten();
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            if crate::providers::openai::is_safe_for_bearer(&cfg.base_url) {
                req = req.bearer_auth(key);
            }
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        if !status.is_success() {
            return Err(error_body(status, resp).await);
        }
        let mut body: OpenAIEmbedResponse = resp.json().await.map_err(|e| e.to_string())?;
        body.data.sort_by_key(|d| d.index);
        body.data.into_iter().map(|d| d.embedding).collect::<Vec<_>>()
    } else {
        let resp = http
            .post(crate::providers::ollama::api_url(&cfg.base_url, "/api/embed"))
            .timeout(timeout)
            .json(&serde_json::json!({ "model": cfg.model, "input": inputs, "truncate": true }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        if !status.is_success() {
            return Err(error_body(status, resp).await);
        }
        let body: OllamaEmbedResponse = resp.json().await.map_err(|e| e.to_string())?;
        body.embeddings
    };
    if vectors.len() != inputs.len() {
        return Err(format!(
            "the embedding model returned {} vectors for {} inputs",
            vectors.len(),
            inputs.len()
        )
        .into());
    }
    Ok(vectors.into_iter().map(super::normalize).collect())
}

/// Embed on the built-in engine: its `/v1/embeddings`, at the URL and with
/// the key of the launch running now (asked of the engine per request, never
/// kept). The engine is started if it isn't running, unless the user stopped
/// it or it gave up; llama.cpp isn't downloaded for this (a send does that),
/// and nothing is loaded before the app lock is answered: each is reported as
/// a failure, which the indexer retries.
async fn embed_builtin(
    http: &reqwest::Client,
    cfg: &EmbedConfig,
    inputs: &[String],
    timeout: Duration,
) -> Result<Vec<Vec<f32>>, EmbedError> {
    let engine = crate::engine::global().ok_or_else(|| "the built-in engine isn't set up".to_string())?;
    let client = engine
        .ensure_ready(crate::engine::Need::Library, &tokio::sync::Notify::new(), &|_| {})
        .await?;
    let _in_use = engine.in_use(&cfg.model);
    // Its context size is the engine's choice; a chat's load leaves it be.
    engine
        .ensure_loaded(&client, &cfg.model, None, true, "", false)
        .await
        .map_err(|e| crate::providers::builtin::describe(&e))?;
    let (base, key) = client.openai_base();
    let resp = crate::providers::http_for(http, &base)
        .post(format!("{base}/embeddings"))
        .timeout(timeout)
        .bearer_auth(key)
        .json(&serde_json::json!({ "model": cfg.model, "input": inputs }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(error_body(status, resp).await);
    }
    let mut body: OpenAIEmbedResponse = resp.json().await.map_err(|e| e.to_string())?;
    body.data.sort_by_key(|d| d.index);
    let vectors: Vec<Vec<f32>> = body.data.into_iter().map(|d| d.embedding).collect();
    if vectors.len() != inputs.len() {
        return Err(format!("the embedding model returned {} vectors for {} inputs", vectors.len(), inputs.len()).into());
    }
    Ok(vectors.into_iter().map(super::normalize).collect())
}

/// A short, readable reason from an error response (`{"error": "..."}` from
/// Ollama, `{"error": {"message": ...}}` from OpenAI-style servers).
async fn error_body(status: reqwest::StatusCode, resp: reqwest::Response) -> EmbedError {
    // Read capped (`providers::error_body`): a proxy's multi-MB HTML error
    // page was buffered whole, and a JSON `error` of any length reached the
    // Library status line in full.
    let text = crate::providers::error_body(resp).await;
    let reason: String = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| {
            let e = v.get("error")?;
            e.as_str()
                .map(str::to_string)
                .or_else(|| e.get("message").and_then(|m| m.as_str()).map(str::to_string))
        })
        .unwrap_or(text)
        .chars()
        .take(200)
        .collect();
    let reason = reason.trim();
    let refused = is_refusal(status.as_u16(), reason);
    EmbedError {
        message: format!("HTTP {}: {}", status.as_u16(), reason),
        refused,
        busy: !refused && matches!(status.as_u16(), 429 | 503),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(model: &str) -> EmbedConfig {
        EmbedConfig { provider: "ollama".into(), kind: ProviderKind::Ollama, model: model.into(), base_url: String::new() }
    }

    #[test]
    fn task_prefixes_follow_the_model() {
        assert_eq!(document_input(&cfg("nomic-embed-text:latest"), "T", "x"), "search_document: T\n\nx");
        assert_eq!(document_input(&cfg("embeddinggemma"), "", "x"), "title: none | text: x");
        // EmbeddingGemma 2 kept the first one's prompts.
        assert_eq!(document_input(&cfg("embeddinggemma-2:270m"), "", "x"), "title: none | text: x");
        assert_eq!(document_input(&cfg("bge-m3"), "T", "x"), "T\n\nx");
    }

    // Regression: the key left out the server, so pointing the same tag at
    // another server (another build of the model) mixed old and new vectors.
    #[test]
    fn the_index_key_names_the_server() {
        let at = |url: &str| EmbedConfig { base_url: url.into(), ..cfg("bge-m3") };
        assert_eq!(at("http://localhost:11434").model_key(), "ollama:bge-m3@http://localhost:11434");
        assert_ne!(at("http://localhost:11434").model_key(), at("http://lan:11434").model_key());
        // A trailing slash is the same server.
        assert_eq!(at("http://lan:11434/").model_key(), at("http://lan:11434").model_key());
        assert_eq!(at("http://lan:11434").model_label(), "ollama:bge-m3");
    }

    /// A 1.8.0 database the way it stored the embedding setup: the provider
    /// a name, the server a setting. Upgrading turns the setting into the
    /// connection's row, so the index key must come out the same —
    /// otherwise every document is re-embedded on the first launch of 2.0.
    fn upgraded_db(settings: &[(&str, &str)]) -> (Database, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("loach.db")).unwrap();
        db.migrate().unwrap();
        // Back to the 1.8.0 schema: no connections, the URLs in settings.
        db.drop_provider_connections_for_test();
        for (k, v) in settings {
            db.set_setting(k, v).unwrap();
        }
        db.migrate().unwrap();
        (db, dir)
    }

    #[test]
    fn the_index_key_survives_the_upgrade_from_1_8() {
        // What 1.8.0's `model_key` gave for each setup, spelled out.
        let cases: &[(&[(&str, &str)], &str)] = &[
            // Ollama with no URL saved: the default.
            (&[("embedding_model", "bge-m3")], "ollama:bge-m3@http://localhost:11434"),
            (
                &[("embedding_provider", "ollama"), ("embedding_model", "bge-m3"), ("ollama_base_url", "")],
                "ollama:bge-m3@http://localhost:11434",
            ),
            (
                &[("embedding_model", "nomic-embed-text"), ("ollama_base_url", "http://gpu.lan:11434/")],
                "ollama:nomic-embed-text@http://gpu.lan:11434",
            ),
            (
                &[("embedding_provider", "openai"), ("embedding_model", "text-embedding-3-small")],
                "openai:text-embedding-3-small@https://api.openai.com/v1",
            ),
            (
                &[
                    ("embedding_provider", "openai"),
                    ("embedding_model", "nomic-embed"),
                    ("openai_base_url", "http://localhost:1234/v1/"),
                ],
                "openai:nomic-embed@http://localhost:1234/v1",
            ),
        ];
        for (settings, key) in cases {
            let (db, _dir) = upgraded_db(settings);
            let cfg = EmbedConfig::from_db(&db).expect("an embedding model is set");
            assert_eq!(cfg.model_key(), *key, "{settings:?}");
        }
        // And the kind follows the connection, not the name.
        let (db, _dir) = upgraded_db(&[("embedding_provider", "openai"), ("embedding_model", "m")]);
        assert_eq!(EmbedConfig::from_db(&db).unwrap().kind, ProviderKind::OpenAi);
    }

    /// The built-in engine's port changes with every launch; its key mustn't,
    /// or every launch re-embeds the whole Library.
    #[test]
    fn the_builtin_index_key_holds_no_port() {
        let (db, _dir) = upgraded_db(&[("embedding_provider", "builtin"), ("embedding_model", "nomic-embed-text-v1-GGUF")]);
        // No engine, no row: keyword-only, as for any missing connection.
        assert_eq!(EmbedConfig::from_db(&db), None);
        db.ensure_builtin_connection().unwrap();
        let cfg = EmbedConfig::from_db(&db).expect("the engine's row is there");
        assert_eq!(cfg.kind, ProviderKind::Builtin);
        assert_eq!(cfg.model_key(), "builtin:nomic-embed-text-v1-GGUF@");
        // Added again (a reinstall, a later launch): the same key.
        db.delete_provider_connection("builtin").unwrap();
        db.ensure_builtin_connection().unwrap();
        assert_eq!(EmbedConfig::from_db(&db).unwrap().model_key(), cfg.model_key());
        // Renaming or switching it back on doesn't move it either.
        db.update_provider_connection("builtin", "My engine", "", true).unwrap();
        assert_eq!(EmbedConfig::from_db(&db).unwrap().model_key(), cfg.model_key());
    }

    #[test]
    fn a_missing_or_switched_off_connection_leaves_the_index_keyword_only() {
        let (db, _dir) = upgraded_db(&[("embedding_provider", "gone"), ("embedding_model", "m")]);
        assert_eq!(EmbedConfig::from_db(&db), None);
        db.set_setting("embedding_provider", "openai").unwrap();
        assert!(EmbedConfig::from_db(&db).is_some());
        db.update_provider_connection("openai", "OpenAI", "https://api.openai.com/v1", false).unwrap();
        assert_eq!(EmbedConfig::from_db(&db), None);
    }

    #[test]
    fn only_input_errors_count_as_refusals() {
        // The input itself is the problem: worth isolating and setting aside.
        assert!(is_refusal(400, "input length exceeds the context length"));
        assert!(is_refusal(413, "Input validation error: inputs must have less than 512 tokens"));
        assert!(is_refusal(422, "invalid input"));
        assert!(is_refusal(500, "input is too large to process. increase the physical batch size"));
        // The server or model is: retry later, set nothing aside.
        assert!(!is_refusal(404, "model 'nomic-embed-text' not found"));
        assert!(!is_refusal(401, "invalid api key"));
        assert!(!is_refusal(429, "rate limit reached"));
        assert!(!is_refusal(500, "llama runner process has terminated"));
        assert!(!is_refusal(503, "server overloaded"));
    }
}
