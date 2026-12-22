//! The provider registry: named connections (`provider_connections` rows)
//! and how Loach talks to each.
//!
//! A connection's id is what chats, agents, Spaces, snippets, settings and
//! agent files store as their "provider". The two ids 1.8.0 knew, `ollama`
//! and `openai`, are seeded as rows on upgrade, so every stored reference
//! keeps resolving. The backend resolves the endpoint and key from the id:
//! the renderer never sends a base URL with a chat, and a connection saved
//! with another server's loses its key (`provider_save`), so it can't pair a
//! stored key with a server of its choosing.

use serde::{Deserialize, Serialize};

use crate::db::{Database, ProviderConnection};

/// How Loach talks to a connection. Adding a kind is one variant here and
/// one arm wherever a kind is dispatched on (`commands::chat_stream`,
/// `provider_models`, `rag::embed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    /// The built-in engine (`engine`): Lemonade's `lemond` on a private
    /// loopback port that changes with every launch, so its row holds no URL
    /// and every call asks the engine for the current one.
    Builtin,
    /// Ollama's native API (`/api/chat`, `/api/tags`, …).
    Ollama,
    /// Any OpenAI-compatible endpoint (`/chat/completions`, `/models`):
    /// OpenAI itself, Gemini, OpenRouter, LM Studio, llama.cpp, …
    #[serde(rename = "openai")]
    OpenAi,
    /// Anthropic's Messages API, through its official SDK
    /// (`providers::anthropic`). One connection, with a key or this
    /// computer's Anthropic sign-in.
    Anthropic,
}

impl ProviderKind {
    pub fn parse(kind: &str) -> Option<Self> {
        match kind {
            "builtin" => Some(Self::Builtin),
            "ollama" => Some(Self::Ollama),
            "openai" => Some(Self::OpenAi),
            "anthropic" => Some(Self::Anthropic),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Builtin => "builtin",
            Self::Ollama => "ollama",
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
        }
    }

    /// The fixed id of a kind that has exactly one connection, or `None` for
    /// a kind that may have many.
    pub fn singleton_id(self) -> Option<&'static str> {
        match self {
            Self::Builtin => Some(BUILTIN_ID),
            Self::Ollama => Some(OLLAMA_ID),
            Self::Anthropic => Some(ANTHROPIC_ID),
            Self::OpenAi => None,
        }
    }

    /// Whether the kind sends an API key.
    pub fn takes_key(self) -> bool {
        match self {
            Self::Builtin | Self::Ollama => false,
            Self::OpenAi | Self::Anthropic => true,
        }
    }

    /// Whether models run on this machine, in its VRAM: what Private Chat
    /// accepts, and the two sides that unload each other (`local_side`).
    pub fn is_local(self) -> bool {
        matches!(self, Self::Builtin | Self::Ollama)
    }
}

/// The Ollama connection's id. Fixed: Ollama is a singleton kind, and every
/// Ollama-only feature (pull, preload, Private Chat, …) looks it up by id.
pub const OLLAMA_ID: &str = "ollama";
/// The OpenAI-compatible connection 1.8.0 had, seeded from `openai_base_url`.
pub const LEGACY_OPENAI_ID: &str = "openai";
/// The built-in engine's connection id. Fixed, like Ollama's: the engine
/// install adds the row and an uninstall removes it, and a reinstall puts it
/// back under the same id, so chats on it resolve again.
pub const BUILTIN_ID: &str = "builtin";
/// The Anthropic connection's id. Fixed: a removal and a re-add land on the
/// same id, so chats on it resolve again.
pub const ANTHROPIC_ID: &str = "anthropic";

/// What the two legacy settings defaulted to (`src/types.ts` in 1.8.0).
pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://localhost:11434";
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
/// Where the Anthropic connection goes. Not editable: its row records it, as
/// every row records its server.
pub const ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";

/// Ids kept for the singleton kinds: Ollama's, the built-in engine's and
/// Anthropic's. A new OpenAI-compatible connection never takes one.
pub const RESERVED_IDS: &[&str] = &[OLLAMA_ID, BUILTIN_ID, ANTHROPIC_ID];

/// The presets the Providers tab offers. UI only, apart from naming a new
/// connection's id: re-adding a preset reuses its id, so references to a
/// connection that was removed resolve again.
pub const PRESETS: &[&str] =
    &["openai", "gemini", "openrouter", "lmstudio", "llamacpp", "vllm", "litellm", "custom"];

pub const MAX_NAME_CHARS: usize = 60;
pub const MAX_BASE_URL_CHARS: usize = 2048;
const MAX_ID_CHARS: usize = 32;

/// Whether `id` is a well-formed connection id: `^[a-z0-9][a-z0-9-]{0,31}$`.
/// Ids appear inside `model:<id>:<model>` and `<id>/<model>`, so `:` and `/`
/// are out.
pub fn is_valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= MAX_ID_CHARS
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `name` as an id stem: lowercase ASCII letters and digits, anything else
/// collapsed to one `-`, trimmed, at most 24 characters (room for a `-NN`
/// suffix). Empty when nothing is left.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 24 {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

/// A free id for a new OpenAI-compatible connection: the preset's own (for
/// a known preset other than custom), else one made from the name, with
/// `-2`, `-3`, … appended while it's taken or reserved.
pub fn new_id(preset: Option<&str>, name: &str, taken: impl Fn(&str) -> bool) -> String {
    let stem = match preset {
        Some(p) if p != "custom" && PRESETS.contains(&p) => p.to_string(),
        _ => match slugify(name) {
            s if s.is_empty() => "custom".to_string(),
            s => s,
        },
    };
    let free = |id: &str| !taken(id) && !RESERVED_IDS.contains(&id);
    if free(&stem) {
        return stem;
    }
    (2..)
        .map(|n| format!("{stem}-{n}"))
        .find(|id| free(id))
        .expect("an unbounded range always finds a free id")
}

/// A connection as the chat, listing and embedding paths use it.
#[derive(Debug, Clone, PartialEq)]
pub struct Endpoint {
    pub id: String,
    pub kind: ProviderKind,
    pub name: String,
    pub base_url: String,
}

impl Endpoint {
    fn from_row(row: ProviderConnection) -> Result<Self, String> {
        let kind = ProviderKind::parse(&row.kind)
            .ok_or_else(|| format!("{} is a kind of connection this version of Loach can't use.", row.name))?;
        Ok(Self { id: row.id, kind, name: row.name, base_url: row.base_url })
    }
}

/// The connection `id` names, for a chat or a model listing: refused when
/// there is none, or when it's switched off in Settings → Providers.
pub fn endpoint(db: &Database, id: &str) -> Result<Endpoint, String> {
    let row = db
        .get_provider_connection(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| {
            format!("The provider \"{id}\" no longer exists. Pick a model again to repair this chat.")
        })?;
    if !row.enabled {
        return Err(format!(
            "{} is switched off in Settings → Providers. Switch it on, or pick another model.",
            row.name
        ));
    }
    Endpoint::from_row(row)
}

/// The stored API key for `endpoint`, read off the async runtime (an OS
/// keyring call). `None` for a kind that sends no key, and when the keyring
/// can't be read: a keyless local server still works then, as it did.
pub async fn api_key(endpoint: &Endpoint) -> Option<String> {
    if !endpoint.kind.takes_key() {
        return None;
    }
    let id = endpoint.id.clone();
    tokio::task::spawn_blocking(move || crate::secrets::get_provider_key(&id).ok().flatten())
        .await
        .ok()
        .flatten()
}

/// The rows 1.8.0's two URL settings stand for, as an upgrade seeds them
/// and a restore of an older backup maps them. Each URL is taken exactly as
/// it was read then: the setting's value, or the default when it's missing
/// or empty. The Library's index key names the server (`rag::embed`), so
/// any other spelling would re-embed every document on upgrade.
pub fn legacy_connections(setting: impl Fn(&str) -> Option<String>, now: i64) -> Vec<ProviderConnection> {
    let url = |key: &str, default: &str| {
        setting(key).filter(|s| !s.is_empty()).unwrap_or_else(|| default.to_string())
    };
    let openai_url = url("openai_base_url", DEFAULT_OPENAI_BASE_URL);
    // Named for what it points at, as far as that's known: many 1.8.0
    // installs aimed the one slot at LM Studio or OpenRouter.
    let (name, preset) = if openai_url == DEFAULT_OPENAI_BASE_URL {
        ("OpenAI", "openai")
    } else {
        ("OpenAI-compatible", "custom")
    };
    vec![
        ProviderConnection {
            id: OLLAMA_ID.into(),
            kind: ProviderKind::Ollama.as_str().into(),
            preset: None,
            name: "Ollama".into(),
            base_url: url("ollama_base_url", DEFAULT_OLLAMA_BASE_URL),
            enabled: true,
            sort_order: 0,
            options_json: None,
            created_at: now,
            updated_at: now,
        },
        ProviderConnection {
            id: LEGACY_OPENAI_ID.into(),
            kind: ProviderKind::OpenAi.as_str().into(),
            preset: Some(preset.into()),
            name: name.into(),
            base_url: openai_url,
            enabled: true,
            sort_order: 1,
            options_json: None,
            created_at: now,
            updated_at: now,
        },
    ]
}

/// The built-in engine's row, as the engine install adds it. Its base URL
/// is empty: the engine's port changes with every launch, so the URL is
/// asked of the engine per request (`providers::builtin`), and the Library's
/// index key, which names the server, stays the same across launches
/// (`rag::embed::EmbedConfig::model_key`). First in the pickers.
pub fn builtin_connection(now: i64) -> ProviderConnection {
    ProviderConnection {
        id: BUILTIN_ID.into(),
        kind: ProviderKind::Builtin.as_str().into(),
        preset: None,
        name: "Built-in".into(),
        base_url: String::new(),
        enabled: true,
        sort_order: -1,
        options_json: None,
        created_at: now,
        updated_at: now,
    }
}

/// The Anthropic connection's row, as **Add a connection → Anthropic** adds
/// it: no options (fallbacks on, the stored key rather than this computer's
/// sign-in; `providers::anthropic::Options`).
pub fn anthropic_connection(name: String, enabled: bool, now: i64) -> ProviderConnection {
    ProviderConnection {
        id: ANTHROPIC_ID.into(),
        kind: ProviderKind::Anthropic.as_str().into(),
        preset: None,
        name,
        base_url: ANTHROPIC_BASE_URL.into(),
        enabled,
        sort_order: 0,
        options_json: None,
        created_at: now,
        updated_at: now,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_slugs_without_separators() {
        assert!(is_valid_id("ollama"));
        assert!(is_valid_id("lm-studio-2"));
        assert!(is_valid_id("0x"));
        assert!(!is_valid_id(""));
        assert!(!is_valid_id("-a"));
        assert!(!is_valid_id("Gemini"));
        assert!(!is_valid_id("a:b"));
        assert!(!is_valid_id("a/b"));
        assert!(!is_valid_id(&"a".repeat(33)));
        assert!(is_valid_id(&"a".repeat(32)));
    }

    #[test]
    fn new_ids_follow_the_preset_then_the_name() {
        let none = |_: &str| false;
        assert_eq!(new_id(Some("gemini"), "My Gemini", none), "gemini");
        assert_eq!(new_id(Some("custom"), "Work proxy (EU)", none), "work-proxy-eu");
        assert_eq!(new_id(None, "  ", none), "custom");
        assert_eq!(new_id(Some("not-a-preset"), "LM box", none), "lm-box");
        // Taken: numbered. Reserved: never handed out, so later phases find
        // `builtin` and `anthropic` free.
        let taken = |id: &str| id == "openai" || id == "openai-2";
        assert_eq!(new_id(Some("openai"), "OpenAI", taken), "openai-3");
        assert_eq!(new_id(Some("custom"), "Anthropic", none), "anthropic-2");
        assert_eq!(new_id(Some("custom"), "Ollama", none), "ollama-2");
        assert!(is_valid_id(&new_id(Some("custom"), &"x".repeat(200), none)));
    }

    #[test]
    fn kinds_round_trip_and_know_their_singletons() {
        for k in [ProviderKind::Builtin, ProviderKind::Ollama, ProviderKind::OpenAi, ProviderKind::Anthropic] {
            assert_eq!(ProviderKind::parse(k.as_str()), Some(k));
            assert_eq!(serde_json::to_value(k).unwrap(), k.as_str());
        }
        assert_eq!(ProviderKind::parse("gemini"), None);
        assert_eq!(ProviderKind::Anthropic.singleton_id(), Some("anthropic"));
        assert!(ProviderKind::Anthropic.takes_key() && !ProviderKind::Anthropic.is_local());
        assert_eq!(ProviderKind::Builtin.singleton_id(), Some("builtin"));
        assert!(!ProviderKind::Builtin.takes_key());
        assert!(ProviderKind::Builtin.is_local() && ProviderKind::Ollama.is_local());
        assert!(!ProviderKind::OpenAi.is_local());
        // The row holds no URL, so nothing port-shaped reaches the index key.
        let row = builtin_connection(1);
        assert_eq!((row.id.as_str(), row.kind.as_str(), row.base_url.as_str()), ("builtin", "builtin", ""));
        assert_eq!(ProviderKind::Ollama.singleton_id(), Some("ollama"));
        assert_eq!(ProviderKind::OpenAi.singleton_id(), None);
        assert!(!ProviderKind::Ollama.takes_key());
        assert!(ProviderKind::OpenAi.takes_key());
    }

    #[test]
    fn legacy_rows_keep_the_urls_exactly_as_read() {
        let from = |pairs: &'static [(&'static str, &'static str)]| {
            move |k: &str| pairs.iter().find(|(key, _)| *key == k).map(|(_, v)| v.to_string())
        };
        // Missing or empty: the 1.8.0 defaults. Otherwise untouched — no
        // trimming, no trailing-slash fix.
        let rows = legacy_connections(from(&[("ollama_base_url", "")]), 7);
        assert_eq!(rows[0].id, "ollama");
        assert_eq!(rows[0].base_url, DEFAULT_OLLAMA_BASE_URL);
        assert_eq!((rows[1].id.as_str(), rows[1].name.as_str()), ("openai", "OpenAI"));
        assert_eq!(rows[1].base_url, DEFAULT_OPENAI_BASE_URL);
        let rows = legacy_connections(
            from(&[("ollama_base_url", "http://gpu.lan:11434/"), ("openai_base_url", "http://localhost:1234/v1")]),
            7,
        );
        assert_eq!(rows[0].base_url, "http://gpu.lan:11434/");
        assert_eq!(rows[1].base_url, "http://localhost:1234/v1");
        assert_eq!(rows[1].name, "OpenAI-compatible");
        assert_eq!(rows[1].preset.as_deref(), Some("custom"));
    }
}
