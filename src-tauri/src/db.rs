use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
// `parking_lot::Mutex` instead of `std::sync::Mutex` for two reasons:
//   1. No `PoisonError` to ignore on every lock — a panic inside one
//      command (e.g. an OOM during a query) shouldn't make every
//      subsequent DB call panic with "mutex poisoned".
//   2. Smaller, faster locks. Not a hot-path concern at the scale we
//      run, but free.
// The writer still uses a single Mutex<Connection>; reads on the hottest
// paths (list_sessions / list_messages / list_space_* / get_*) go
// through a small r2d2_sqlite pool instead so they don't queue behind
// every unrelated write. WAL mode lets readers + 1 writer run
// concurrently at the SQLite level — the mutex was the bottleneck, not
// SQLite itself.
use parking_lot::{Mutex, RwLock};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use r2d2::Pool;
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::{params, Connection, OptionalExtension};

/// How long a connection waits for a competing writer before returning
/// SQLITE_BUSY. A second Loach exits at once (the single-instance plugin), but
/// another program can have the file open, and SQLite defaults to no busy
/// handler at all — so without this a write that meets its lock fails
/// instantly, which at boot means `migrate()` errors
/// into the fatal-setup dialog over a collision that would have cleared in
/// milliseconds.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub mod documents;
pub mod library;
pub mod routines;

/// Pragmas applied to BOTH the writer connection and every pooled reader.
/// Skipped: `journal_mode = WAL` (persisted in the file header — only the
/// writer needs to set it, readers inherit) and `foreign_keys` (only
/// affects writes). Everything here is per-connection process-local tuning
/// — if a future pool connection forgets to run it, queries still return
/// correct results, just slower.
fn apply_perf_pragmas(conn: &Connection) {
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    let _ = conn.pragma_update(None, "temp_store", "MEMORY");
    let _ = conn.pragma_update(None, "cache_size", -20_000);
    let _ = conn.pragma_update(None, "mmap_size", 268_435_456i64);
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub params_json: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub pinned_at: Option<i64>,
    /// When non-null, the session is archived and hidden from the main chat
    /// list. The value is the ms-timestamp of when it was archived.
    #[serde(default)]
    pub archived_at: Option<i64>,
    /// Set when this session was created via `fork_session`. Points at the
    /// chat it was branched from. FK uses ON DELETE SET NULL — deleting the
    /// source clears the link so the fork survives on its own.
    #[serde(default)]
    pub forked_from_session_id: Option<String>,
    /// Colour marker shown as a dot at the start of the chat row. Null = no
    /// label. Stores the palette *id* (`"red"`, `"blue"`, …) defined in
    /// `src/lib/labels.ts`, not a colour, so the palette can be retuned
    /// without a data migration. Nothing keys off it — it's purely visual.
    #[serde(default)]
    pub label: Option<String>,
    /// Folder this chat is filed under, or null for a loose chat. FK uses
    /// ON DELETE SET NULL so deleting a folder returns its chats to the
    /// date-grouped list instead of taking them with it.
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Absolute path of the directory this chat's filesystem tools are
    /// scoped to, or null when the user hasn't picked one — which is every
    /// chat by default. Set by `commands::pick_session_workspace` from what
    /// the native folder picker returned (canonicalized, stored without the
    /// `\\?\` prefix), and copied to a fork of the chat; so the value was a
    /// real directory the user chose, as of the moment they chose it.
    ///
    /// Deliberately scrubbed by [`Database::snapshot`]: it's machine-local
    /// state, meaningless on another box, and restoring someone else's
    /// export shouldn't hand their path to your model.
    #[serde(default)]
    pub workspace_root: Option<String>,
    /// How this chat's Library and Space sources reach the model: `"auto"`,
    /// `"full"` or `"retrieval"`. Null means "inherit" — the Space's mode
    /// for a chat in a Space, otherwise `"auto"`. See `src/lib/sources.ts`.
    #[serde(default)]
    pub retrieval_mode: Option<String>,
    /// How images are scaled before they reach the model, as the JSON
    /// [`normalize_image_scaling`] accepts. Null means "inherit" — the
    /// Space's, else the app's. See `src/lib/imageScaling.ts`.
    #[serde(default)]
    pub image_scaling_json: Option<String>,
    /// The agent this chat runs as: an [`Agent`] row's id, a built-in
    /// agent's `builtin:` id (those live in the frontend), or null for none.
    /// Plain text rather than a foreign key, since built-ins have no row;
    /// `delete_agent` and a restore's `clear_dangling_refs` clear ids that
    /// stop naming one. Read by `chat_stream` every turn for the agent's tool
    /// list and round limit.
    #[serde(default)]
    pub agent_id: Option<String>,
    /// The routine whose run created this chat, or null for any other chat.
    /// Plain text like `agent_id`: `delete_routine` clears it. See
    /// `crate::routines`.
    #[serde(default)]
    pub routine_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The columns [`session_from_row`] reads, in its order.
const SESSION_COLUMNS: &str = "id, title, provider, model, system_prompt, params_json, space_id, pinned_at, archived_at, forked_from_session_id, label, folder_id, workspace_root, created_at, updated_at, retrieval_mode, image_scaling_json, agent_id, routine_id";

/// A `sessions` row selected as [`SESSION_COLUMNS`].
fn session_from_row(r: &rusqlite::Row) -> rusqlite::Result<Session> {
    Ok(Session {
        id: r.get(0)?,
        title: r.get(1)?,
        provider: r.get(2)?,
        model: r.get(3)?,
        system_prompt: r.get(4)?,
        params_json: r.get(5)?,
        space_id: r.get(6)?,
        pinned_at: r.get(7)?,
        archived_at: r.get(8)?,
        forked_from_session_id: r.get(9)?,
        label: r.get(10)?,
        folder_id: r.get(11)?,
        workspace_root: r.get(12)?,
        retrieval_mode: r.get(15)?,
        image_scaling_json: r.get(16)?,
        agent_id: r.get(17)?,
        routine_id: r.get(18)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

/// A saved agent: instructions, an icon, optionally a model and its
/// generation settings, the tools it may use and how many tool rounds one
/// reply may take. Built-in agents (the former personas) aren't rows — they
/// are fixed and live in `src/lib/agents.ts`.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Agent {
    pub id: String,
    pub name: String,
    /// Icon key from the frontend's agent icon set.
    pub icon: String,
    #[serde(default)]
    pub instructions: String,
    /// Model the agent switches a chat to when picked. Both set or both
    /// null (the chat keeps its model).
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// JSON `GenerationParams` the agent sets on a chat when picked. Null
    /// leaves the chat's own.
    #[serde(default)]
    pub params_json: Option<String>,
    /// JSON array of tool ids (see `agent::tool_id`) — the only tools the
    /// agent may use — or null for every tool the chat would otherwise get.
    #[serde(default)]
    pub tools_json: Option<String>,
    /// Tool rounds one reply may take, in place of the providers' default.
    #[serde(default = "default_max_rounds")]
    pub max_rounds: u32,
    /// What the agent is for, in a line: on its card, and what `delegate`
    /// tells a model about it. Empty: the first line of the instructions
    /// stands in.
    #[serde(default)]
    pub description: String,
    /// Offered to other chats' models as a sub-agent (`agent::delegate`).
    #[serde(default)]
    pub delegatable: bool,
    /// Tone its chats use unless they pick one (`src/lib/tones.ts` id).
    #[serde(default)]
    pub tone_id: Option<String>,
    /// JSON array of prompts an empty chat with the agent offers to start
    /// with.
    #[serde(default)]
    pub starters_json: Option<String>,
    /// Folder a chat picking the agent gets when it has none of its own.
    /// Set only from the native dialog (`pick_agent_workspace`, then
    /// `claim_agent_workspace`), never from the renderer's fields; scrubbed
    /// from exports and never restored, as a chat's is.
    #[serde(default)]
    pub workspace_root: Option<String>,
    /// Whether its chats read and write memories.
    #[serde(default = "default_true")]
    pub memory: bool,
    /// JSON array of skill names whose instructions its chats — and its
    /// sub-agent runs — start every turn with, as if loaded, or null.
    #[serde(default)]
    pub skills_json: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_max_rounds() -> u32 {
    crate::providers::DEFAULT_TOOL_ROUNDS
}

/// How many chats and Spaces name an agent (`Database::agent_usage`).
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct AgentUsage {
    pub agent_id: String,
    pub chats: i64,
    pub spaces: i64,
}

/// An agent's editable fields, as `create_agent` / `update_agent` store them
/// once `commands` has checked them.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct AgentFields {
    pub name: String,
    pub icon: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub params_json: Option<String>,
    #[serde(default)]
    pub tools_json: Option<String>,
    pub max_rounds: u32,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub delegatable: bool,
    #[serde(default)]
    pub tone_id: Option<String>,
    #[serde(default)]
    pub starters_json: Option<String>,
    #[serde(default = "default_true")]
    pub memory: bool,
    #[serde(default)]
    pub skills_json: Option<String>,
}

const AGENT_SELECT: &str = "SELECT id, name, icon, instructions, provider, model, params_json, tools_json,
            max_rounds, created_at, updated_at, description, delegatable, tone_id, starters_json,
            workspace_root, memory, skills_json
     FROM agents";

fn agent_from_row(r: &rusqlite::Row) -> rusqlite::Result<Agent> {
    Ok(Agent {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        instructions: r.get(3)?,
        provider: r.get(4)?,
        model: r.get(5)?,
        params_json: r.get(6)?,
        // The `encode` tool was `base64` up to 1.8. Read here, it covers the
        // rows and backups of then alike (`agent::file::tool_id`: the files).
        tools_json: r
            .get::<_, Option<String>>(7)?
            .map(|json| json.replace("\"builtin:base64\"", "\"builtin:encode\"")),
        max_rounds: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        description: r.get(11)?,
        delegatable: r.get(12)?,
        tone_id: r.get(13)?,
        starters_json: r.get(14)?,
        workspace_root: r.get(15)?,
        memory: r.get(16)?,
        skills_json: r.get(17)?,
    })
}

/// A user-named bucket of chats, created by dragging one sidebar chat onto
/// another. Purely an organisational container — it carries no prompt,
/// model, or context of its own (that's what a `Space` is for), so the only
/// thing stored is the name.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Space {
    pub id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
    /// Per-space default provider ("ollama" | "openai"). When set together
    /// with `default_model`, new chats created inside the space land on
    /// this pair instead of the user's General Settings default. Null
    /// means "inherit the General Settings default".
    #[serde(default)]
    pub default_provider: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    /// JSON-encoded `GenerationParams` override for chats in this space.
    /// Layered between model defaults and per-session overrides — see
    /// `chatStore::readSessionParams`. Null means "inherit".
    #[serde(default)]
    pub default_params_json: Option<String>,
    /// When true, every assistant turn in this space runs through the
    /// extractor and any new facts are auto-saved as `space_memories`.
    /// Defaults to true on space creation; users can flip it off per-space
    /// from the Memory tab. Defaults to true on deserialization too, so
    /// older Loach exports that predate the field load with memory turned
    /// on (matching the behaviour an existing user would see post-migration).
    #[serde(default = "default_true")]
    pub memory_enabled: bool,
    /// How the Space's sources reach the model: `"auto"` (full text while
    /// they fit, retrieved excerpts once they don't), `"full"` or
    /// `"retrieval"`. Defaults to `"full"` on exports that predate it — what
    /// those Spaces did, as the 1.6 migration keeps for existing rows.
    #[serde(default = "pre_library_retrieval_mode")]
    pub retrieval_mode: String,
    /// How images are scaled for the Space's chats, as the JSON
    /// [`normalize_image_scaling`] accepts. Null means "inherit the app's".
    #[serde(default)]
    pub image_scaling_json: Option<String>,
    /// Agent new chats in this Space start with (an agent id, as on
    /// `Session::agent_id`), or null for none.
    #[serde(default)]
    pub default_agent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_true() -> bool {
    true
}

fn default_retrieval_mode() -> String {
    "auto".to_string()
}

fn pre_library_retrieval_mode() -> String {
    "full".to_string()
}

/// The values a `retrieval_mode` column may hold. The Space page looks its
/// labels up by the value, so anything else breaks it.
pub fn is_retrieval_mode(mode: &str) -> bool {
    matches!(mode, "auto" | "full" | "retrieval")
}

/// A named provider connection (`providers::registry`): Ollama, or one of
/// any number of OpenAI-compatible endpoints. Its id is what a chat, agent,
/// Space, snippet or setting stores as its provider. The API key is never
/// here: it lives in the OS keyring under the id (`secrets`).
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct ProviderConnection {
    pub id: String,
    /// How Loach talks to it: `"ollama"` or `"openai"`
    /// (`registry::ProviderKind`).
    pub kind: String,
    /// The Providers-tab preset it was added from (`registry::PRESETS`),
    /// for the UI only.
    #[serde(default)]
    pub preset: Option<String>,
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    /// Off: hidden from the model pickers, never listed, and a chat on it
    /// is refused until it's switched back on.
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub sort_order: i64,
    /// Per-connection options as a JSON object, NULL for the defaults. No
    /// kind uses any yet; Anthropic's refusal-fallback switch will.
    #[serde(default)]
    pub options_json: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

const PROVIDER_CONNECTION_SELECT: &str =
    "SELECT id, kind, preset, name, base_url, enabled, sort_order, options_json, created_at, updated_at
     FROM provider_connections";

fn provider_connection_from_row(r: &rusqlite::Row) -> rusqlite::Result<ProviderConnection> {
    Ok(ProviderConnection {
        id: r.get(0)?,
        kind: r.get(1)?,
        preset: r.get(2)?,
        name: r.get(3)?,
        base_url: r.get(4)?,
        enabled: r.get(5)?,
        sort_order: r.get(6)?,
        options_json: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
    })
}

fn insert_provider_connection(conn: &Connection, c: &ProviderConnection) -> rusqlite::Result<usize> {
    conn.execute(
        "INSERT INTO provider_connections
             (id, kind, preset, name, base_url, enabled, sort_order, options_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            c.id,
            c.kind,
            c.preset,
            c.name,
            c.base_url,
            c.enabled,
            c.sort_order,
            c.options_json,
            c.created_at,
            c.updated_at
        ],
    )
}

/// A model's settings in Loach (the Model settings editor): its system
/// prompt and the parameters a send layers over the provider's own defaults
/// for it, under the Space's and the chat's. One row per connection and
/// model; a model without a row has no settings of its own.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct ModelSettings {
    pub provider_id: String,
    pub model_id: String,
    /// Joins the system prompt of every chat with the model.
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// A `GenerationParams` JSON object (Thinking included as `think`);
    /// only the keys the user set.
    #[serde(default)]
    pub params_json: Option<String>,
    pub updated_at: i64,
}

const MODEL_SETTINGS_SELECT: &str =
    "SELECT provider_id, model_id, system_prompt, params_json, updated_at FROM model_settings";

fn model_settings_from_row(r: &rusqlite::Row) -> rusqlite::Result<ModelSettings> {
    Ok(ModelSettings {
        provider_id: r.get(0)?,
        model_id: r.get(1)?,
        system_prompt: r.get(2)?,
        params_json: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

fn insert_model_settings(conn: &Connection, m: &ModelSettings) -> rusqlite::Result<usize> {
    conn.execute(
        "INSERT OR REPLACE INTO model_settings (provider_id, model_id, system_prompt, params_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![m.provider_id, m.model_id, m.system_prompt, m.params_json, m.updated_at],
    )
}

/// The longest model id a settings row takes — far past any real one (a
/// Hugging Face repo and quantization, an Ollama tag with its registry).
const MAX_MODEL_ID_CHARS: usize = 512;

/// A settings row's system prompt and parameters, as they may be stored.
pub type ScreenedModelSettings = (Option<String>, Option<String>);

/// A settings row as it may be stored, or why it may not: a well-formed
/// connection id, a model named, a system prompt that isn't blank, and
/// parameters that are a JSON object `GenerationParams` reads (wrong types
/// refused, as an agent's are), `{}` counting as none. `None` when nothing
/// is left to store. Both the save and a restore go through it.
pub fn screen_model_settings(
    provider_id: &str,
    model_id: &str,
    system_prompt: Option<&str>,
    params_json: Option<&str>,
) -> std::result::Result<Option<ScreenedModelSettings>, String> {
    if !crate::providers::registry::is_valid_id(provider_id) {
        return Err(format!("`{provider_id}` isn't a connection id."));
    }
    if model_id.trim().is_empty() || model_id.chars().count() > MAX_MODEL_ID_CHARS {
        return Err("A model needs a name.".into());
    }
    let prompt = system_prompt.filter(|p| !p.trim().is_empty()).map(str::to_string);
    let params = match params_json.map(str::trim).filter(|p| !p.is_empty()) {
        None => None,
        Some(json) => {
            let value: serde_json::Value =
                serde_json::from_str(json).map_err(|e| format!("The model's settings aren't valid JSON: {e}"))?;
            let Some(obj) = value.as_object() else {
                return Err("The model's settings must be a JSON object.".into());
            };
            serde_json::from_value::<crate::providers::GenerationParams>(value.clone())
                .map_err(|e| format!("The model's settings don't read: {e}"))?;
            (!obj.is_empty()).then(|| value.to_string())
        }
    };
    Ok((prompt.is_some() || params.is_some()).then_some((prompt, params)))
}

/// Make sure the Ollama connection exists — a singleton every Ollama-only
/// feature looks up by id, which the app never deletes. `INSERT OR IGNORE`,
/// so it's a no-op once there.
fn ensure_ollama_connection(conn: &Connection, settings: impl Fn(&str) -> Option<String>) -> rusqlite::Result<()> {
    let now = Utc::now().timestamp_millis();
    let ollama = crate::providers::registry::legacy_connections(settings, now).swap_remove(0);
    conn.execute(
        "INSERT OR IGNORE INTO provider_connections
             (id, kind, preset, name, base_url, enabled, sort_order, options_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            ollama.id,
            ollama.kind,
            ollama.preset,
            ollama.name,
            ollama.base_url,
            ollama.enabled,
            ollama.sort_order,
            ollama.options_json,
            ollama.created_at,
            ollama.updated_at
        ],
    )?;
    Ok(())
}

/// An image-scaling override (`src/lib/imageScaling.ts`) re-encoded, or
/// None when `json` isn't one: unparseable, an unknown mode, or a size
/// outside what the UI offers.
pub fn normalize_image_scaling(json: &str) -> Option<String> {
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ImageScaling {
        enabled: bool,
        mode: String,
        px: u32,
        percent: u32,
    }
    let s: ImageScaling = serde_json::from_str(json).ok()?;
    let valid = matches!(s.mode.as_str(), "px" | "percent")
        && (64..=8192).contains(&s.px)
        && (1..=100).contains(&s.percent);
    if valid {
        serde_json::to_string(&s).ok()
    } else {
        None
    }
}

/// One free-text fact persisted across chats in a Space. The extractor
/// proposes new rows after each assistant turn; users can edit, delete, or
/// pin entries from the Memory tab. `source_session_id` / `source_message_id`
/// capture the chat that produced the row so the UI can link back; both go
/// NULL for memories the user authored manually.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SpaceMemory {
    pub id: String,
    pub space_id: String,
    pub content: String,
    #[serde(default)]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub source_message_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One free-text fact that rides along in every non-private chat rather
/// than one Space. Same shape as `SpaceMemory` minus the scope column.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GlobalMemory {
    pub id: String,
    pub content: String,
    #[serde(default)]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub source_message_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SpaceFile {
    pub id: String,
    pub space_id: String,
    pub name: String,
    pub mime: String,
    pub kind: String,
    pub data: String,
    pub size: i64,
    pub position: i32,
    /// `false` keeps the source in the Space but out of every chat's
    /// context. Defaults to on for exports that predate the toggle.
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Snippet {
    pub id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub attachments_json: Option<String>,
    /// Optional default provider ("ollama" | "openai") — when set, running the
    /// snippet creates a new chat pre-selected to this provider/model pair.
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// User-defined static substitution variable. The `key` is the uppercase
/// identifier the user references as `{{KEY}}` inside a snippet body; the
/// `value` is the text that replaces it at expansion time. `description`
/// is an optional human note (e.g. "Default project name"). Reserved keys
/// (`USER_NAME`, `CURRENT_*`) are rejected at the command layer so a custom
/// var can never silently shadow a built-in.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SnippetVariable {
    pub id: String,
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub description: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Last value the user typed into a prompt-on-use placeholder for a given
/// snippet. Persisted so the fill-blanks dialog can pre-populate on the next
/// run instead of starting blank. Keyed by `(snippet_id, key)` — values for
/// the same key on different snippets stay independent. Cascades on snippet
/// delete so orphan rows don't accumulate.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SnippetFillValue {
    pub snippet_id: String,
    pub key: String,
    pub value: String,
    pub updated_at: i64,
}

/// A skill switched on in a chat (`session_skills`). Only the name: the
/// skill itself is a folder on disk, outside the database.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SessionSkill {
    pub session_id: String,
    pub name: String,
    pub created_at: i64,
}

/// A user-configured MCP (Model Context Protocol) server. Two transports:
///
///   - **Streamable HTTP** — one URL, POST JSON-RPC bodies, optional auth
///     headers. `command` / `args_json` / `env_json` stay NULL.
///   - **stdio** — Loach spawns `command args…` as a child process and
///     speaks newline-delimited JSON-RPC over its pipes. `url` /
///     `headers_json` stay empty.
///
/// The per-call approval state lives on the row too: `auto_approve` skips
/// the consent prompt for every tool on the server, and `allowed_tools_json`
/// remembers the individual tools the user chose "Always allow" for.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    /// `"http"` or `"stdio"`. Defaults to `"http"` on deserialise so a
    /// snapshot exported by a build that predates stdio support imports
    /// unchanged.
    #[serde(default = "default_transport")]
    pub transport: String,
    /// The endpoint URL (Streamable HTTP). Empty for stdio rows.
    pub url: String,
    /// JSON-encoded `{k: v}` map of request headers (typically
    /// `Authorization`, `X-API-Key`, etc.). Null means no headers.
    #[serde(default)]
    pub headers_json: Option<String>,
    /// stdio: the executable to run — a bare name looked up on `PATH`
    /// (`npx`, `uvx`, `node`) or a full path.
    #[serde(default)]
    pub command: Option<String>,
    /// stdio: JSON-encoded `string[]` of arguments.
    #[serde(default)]
    pub args_json: Option<String>,
    /// stdio: JSON-encoded `{k: v}` map of environment variables layered
    /// over Loach's own environment. This is where stdio servers take
    /// their API keys, so it is scrubbed from exports like `headers_json`.
    #[serde(default)]
    pub env_json: Option<String>,
    /// When `true`, tool calls from this server run without asking the
    /// user first. Off by default — every call prompts unless the user
    /// has chosen "Always allow" for that specific tool.
    #[serde(default)]
    pub auto_approve: bool,
    /// JSON-encoded `string[]` of raw tool names the user has approved
    /// permanently from the in-chat prompt. Null / empty = none.
    #[serde(default)]
    pub allowed_tools_json: Option<String>,
    /// When `false` the server is kept in the config but not surfaced to the
    /// model — lets users disable a flaky integration without losing its
    /// config.
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_transport() -> String {
    "http".to_string()
}

/// Decode a JSON `string[]` blob, tolerating null / blank / malformed
/// input as "no entries" so a hand-edited row can't crash a chat send.
pub fn json_string_list(json: Option<&str>) -> Vec<String> {
    match json {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s).unwrap_or_default(),
        _ => Vec::new(),
    }
}

impl McpServer {
    pub fn is_stdio(&self) -> bool {
        self.transport == "stdio"
    }

    /// stdio argument vector (empty for HTTP rows).
    pub fn args(&self) -> Vec<String> {
        json_string_list(self.args_json.as_deref())
    }

    /// stdio environment overrides, sorted by name so two rows with the
    /// same variables in a different order fingerprint identically.
    pub fn env(&self) -> Vec<(String, String)> {
        let map: std::collections::BTreeMap<String, String> = match self.env_json.as_deref() {
            Some(s) if !s.trim().is_empty() => serde_json::from_str(s).unwrap_or_default(),
            _ => Default::default(),
        };
        map.into_iter().collect()
    }

    /// Tools the user has permanently approved from the in-chat prompt.
    pub fn allowed_tools(&self) -> Vec<String> {
        json_string_list(self.allowed_tools_json.as_deref())
    }

    /// Canonical identity of *what would be executed* for a stdio row:
    /// command + args + env, order-independent for env. The spawn-consent
    /// dialog is keyed on this, so a rename or an enable/disable toggle
    /// doesn't count as a new program while any change to the command
    /// line or environment does.
    pub fn stdio_fingerprint(&self) -> String {
        serde_json::to_string(&(
            self.command.as_deref().unwrap_or("").trim(),
            self.args(),
            self.env(),
        ))
        .unwrap_or_default()
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub role: String, // "user" | "assistant" | "system"
    pub content: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub attachments_json: Option<String>,
    #[serde(default)]
    pub metrics_json: Option<String>,
    /// JSON-encoded array of `ToolCallRecord` (see frontend `types.ts`):
    /// the MCP tool calls and their results threaded through this message
    /// during a multi-turn tool-use turn. Null on messages that didn't use
    /// any tools so old rows stay compact.
    ///
    /// `#[serde(default)]` is required so importing a snapshot exported by
    /// a pre-MCP build of Loach (where this field didn't exist) doesn't
    /// fail with "missing field" — the absent value rehydrates to None.
    #[serde(default)]
    pub tool_calls_json: Option<String>,
    /// Non-null = this message was rolled into an auto-summary by the
    /// Compact button at this ms-timestamp. The row stays in the DB and
    /// keeps rendering in the transcript so the user can still scroll
    /// back through it — but the chat-history builder skips it when
    /// constructing the next provider request, so the model only sees the
    /// summary block (in `session.system_prompt`) plus the trailing
    /// uncompacted turns. Null on every message until the user
    /// explicitly compacts.
    #[serde(default)]
    pub compacted_at: Option<i64>,
    /// Non-null = this message came from the "Import context" dialog. Every
    /// row of a single import shares one freshly-generated group id so the
    /// UI can render the batch as one collapsible card and remove it as a
    /// unit. Null on normal user/assistant/system turns.
    #[serde(default)]
    pub import_group: Option<String>,
    /// Only meaningful when `import_group` is set: `true` = the user chose
    /// to keep the imported batch folded out of the transcript. It still
    /// reaches the model exactly like a visible import — this flag governs
    /// display only.
    #[serde(default)]
    pub import_hidden: bool,
    /// Non-null = the user pinned this response at this ms-timestamp. Pinned
    /// assistant messages are listed in a bar under the chat header so they
    /// can be jumped back to. Display only — a pinned message reaches the
    /// model exactly like any other.
    #[serde(default)]
    pub pinned_at: Option<i64>,
    pub created_at: i64,
}

/// One hit from the Cmd-K palette's transcript search. A trimmed projection
/// rather than a whole `Message`: the palette only renders a chat title, a
/// one-line excerpt and a role tag, so shipping full rows (with their
/// inlined attachment bodies) over IPC for every keystroke would be wasted
/// bandwidth. `message_id` is enough for the jump-to-message handoff, which
/// reads the real row out of the already-loaded transcript.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MessageHit {
    pub message_id: String,
    pub session_id: String,
    /// Title of the chat the message belongs to, so the palette can label the
    /// row without a second lookup.
    pub session_title: String,
    /// A short window of the message text centred on the match, whitespace
    /// collapsed onto one line, with `…` marking where it was cut.
    pub snippet: String,
    pub created_at: i64,
}

/// One message `search_chats` found ([`Database::search_chats`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatHit {
    pub session_id: String,
    pub session_title: String,
    /// `user` or `assistant`.
    pub role: String,
    pub created_at: i64,
    /// A window of the message around its first match, on one line.
    pub excerpt: String,
}

/// What Settings -> Data reports about on-disk usage. See
/// `Database::storage_stats` for how the two size notions differ.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StorageStats {
    /// Absolute path to `loach.db`, shown so users can find the folder.
    pub db_path: String,
    /// Size of the database file itself.
    pub db_bytes: u64,
    /// The `-wal` + `-shm` sidecars WAL mode keeps beside it.
    pub wal_bytes: u64,

    pub sessions: i64,
    pub messages: i64,
    pub spaces: i64,
    pub space_files: i64,
    pub snippets: i64,
    pub mcp_servers: i64,
    #[serde(default)]
    pub library_items: i64,
    pub documents: i64,

    /// Logical text bytes, by area. These ignore page overhead and indexes,
    /// so they sum to less than `db_bytes`.
    pub message_bytes: i64,
    pub attachment_bytes: i64,
    pub space_bytes: i64,
    /// Library item bodies plus the retrieval index built over them and
    /// over Space sources (chunk text + embeddings).
    #[serde(default)]
    pub library_bytes: i64,
    /// Writer's documents and their earlier versions.
    pub document_bytes: i64,
    pub other_bytes: i64,
}

pub struct Database {
    conn: Mutex<Connection>,
    /// Read-only connection pool used by the hot SELECT paths. WAL mode
    /// already allows readers to run concurrently with the writer at the
    /// SQLite level — the bottleneck was the single Mutex serialising
    /// everything in-process. Pool is small on purpose: 4 readers is
    /// plenty for a desktop app and keeps the file-descriptor / mmap
    /// footprint modest.
    read_pool: RwLock<Pool<SqliteConnectionManager>>,
    /// The file we were opened from. Kept so `storage_stats` can size the
    /// database (plus its -wal / -shm sidecars) without re-deriving the
    /// path from the app data dir and drifting out of sync with `lib.rs`.
    path: RwLock<PathBuf>,
    /// Bumped by [`reopen`](Self::reopen), which points this handle at
    /// another profile's file. Work that read rows before an await and
    /// writes after it checks this (`same_file_as`), as row ids from one
    /// profile's file mean other rows in the next.
    generation: AtomicU64,
    /// Held for writing while `reopen` swaps files, and for reading by a
    /// `same_file_as` guard, so a guarded write can't land in the new file.
    swapping: RwLock<()>,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path).context("open sqlite")?;
        // WAL is persisted in the file header; only the writer needs to
        // set it, pooled readers inherit. Setting it here also ensures
        // the -wal / -shm sidecar files exist by the time the pool
        // opens its first connection.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        // SQLite's default busy handler is *none*: a write that meets another
        // program's lock gets SQLITE_BUSY instantly rather than waiting. At
        // boot that surfaces as the fatal "migration failed" dialog for what
        // is really a transient collision.
        conn.busy_timeout(BUSY_TIMEOUT)?;
        // Performance pragmas. All are durability-safe in combination with
        // WAL: `synchronous=NORMAL` keeps crash safety for the database (only
        // weakens the guarantee about the very last commit on power loss),
        // and the cache / mmap / temp-store knobs are pure local-process
        // tuning. None of them change on-disk format.
        apply_perf_pragmas(&conn);

        // Build the read pool. `with_init` reapplies the per-connection
        // performance pragmas to every checkout so a fresh reader gets
        // the same cache_size / mmap_size / synchronous as the writer.
        // `query_only=ON` makes the read-only contract enforceable: any
        // attempt to INSERT/UPDATE/DELETE/CREATE/DROP through a pooled
        // connection now errors at SQLite level instead of silently
        // succeeding and racing the writer. Connection-local PRAGMAs
        // (cache_size, mmap_size, …) are not "writes" and still apply,
        // and SELECTs against sqlite_master / sqlite_schema work fine.
        // We deliberately keep `max_size` small (4) — a desktop app has
        // a handful of concurrent UI panels, not server-grade
        // concurrency, and each connection holds its own mmap window.
        let manager = SqliteConnectionManager::file(path).with_init(|c| {
            apply_perf_pragmas(c);
            // Readers wait for a writer's commit instead of erroring out —
            // same reasoning as the writer connection above.
            let _ = c.busy_timeout(BUSY_TIMEOUT);
            add_words_shown(c)?;
            // Must run AFTER the perf pragmas. Pragmas like cache_size /
            // mmap_size aren't "writes" so query_only doesn't reject them,
            // but applying them first keeps the call order obvious if a
            // future SQLite tightens that classification.
            let _ = c.pragma_update(None, "query_only", "ON");
            Ok(())
        });
        let read_pool = Pool::builder()
            .max_size(4)
            // Don't block startup opening all 4 reader connections eagerly:
            // r2d2's `min_idle` defaults to `max_size`, so `build()` would open
            // and pragma-init every one (each runs the mmap_size pragma) on the
            // setup thread before first paint. Open them lazily on first SELECT
            // — which only happens post-unlock anyway. Trade-off: a reader that
            // fails to open then surfaces as a per-query "acquire read
            // connection" error rather than the friendly boot dialog, but the
            // writer open of the same file already catches the fatal cases at
            // startup.
            .min_idle(Some(0))
            .build(manager)
            .context("build read pool")?;

        Ok(Self {
            conn: Mutex::new(conn),
            read_pool: RwLock::new(read_pool),
            path: RwLock::new(path.to_path_buf()),
            generation: AtomicU64::new(0),
            swapping: RwLock::new(()),
        })
    }

    /// Point this handle at the database at `path` — another profile's —
    /// opening and migrating it first, so every holder of the handle (the
    /// app state, the indexer, the engine's callback) moves with it. A
    /// failure leaves the handle on the file it was on. Reads already
    /// running finish on the old file.
    pub fn reopen(&self, path: &Path) -> Result<()> {
        let fresh = Database::open(path)?;
        fresh.migrate()?;
        let Database { conn, read_pool, path, .. } = fresh;
        let _swapping = self.swapping.write();
        // Under the writer lock, so no write straddles the swap.
        let mut writer = self.conn.lock();
        *writer = conn.into_inner();
        *self.read_pool.write() = read_pool.into_inner();
        *self.path.write() = path.into_inner();
        self.generation.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    /// Which file this handle is on, as a number that changes with each
    /// [`reopen`](Self::reopen). Pass it to `same_file_as` later.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// A guard to write under when the handle is still on the file it was
    /// on at `generation`: `None` once a `reopen` moved it. Holding it keeps
    /// a `reopen` from starting until it is dropped.
    pub fn same_file_as(&self, generation: u64) -> Option<parking_lot::RwLockReadGuard<'_, ()>> {
        let guard = self.swapping.read();
        (self.generation() == generation).then_some(guard)
    }

    /// Run a read-only closure against a pooled connection. Use this for
    /// SELECT queries that don't need to coordinate with a write. The
    /// closure must not mutate the database — pool connections share the
    /// same file as the writer, and WAL gives them a consistent snapshot
    /// at the start of each statement. Mutations would race with the
    /// writer; use `self.conn.lock()` for writes.
    fn with_read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&Connection) -> Result<R>,
    {
        // Inside `write_snapshot` on this thread: its read transaction, so
        // every table of an export comes from one state of the database.
        if PINNED_READ.with(|p| p.borrow().is_some()) {
            return PINNED_READ.with(|p| f(p.borrow().as_deref().expect("pinned just above")));
        }
        // A clone (an `Arc`), so the lock isn't held through the query.
        let pool = self.read_pool.read().clone();
        let conn = pool.get().context("acquire read connection")?;
        f(&conn)
    }

    pub fn migrate(&self) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                system_prompt TEXT,
                params_json TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            -- Chat folders. Created by dropping one sidebar chat onto
            -- another; membership lives in `sessions.folder_id`. Flat by
            -- design — there's no parent_id, so folders never nest.
            CREATE TABLE IF NOT EXISTS folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                attachments_json TEXT,
                metrics_json TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_messages_session
                ON messages(session_id, created_at);
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            -- Spaces
            CREATE TABLE IF NOT EXISTS spaces (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                instructions TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS space_files (
                id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                kind TEXT NOT NULL,
                data TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_space_files_space
                ON space_files(space_id, position);

            -- Snippets: reusable prompts with optional attachments.
            CREATE TABLE IF NOT EXISTS snippets (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                prompt TEXT NOT NULL,
                attachments_json TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_snippets_updated
                ON snippets(updated_at DESC);

            -- MCP (Model Context Protocol) servers. Scope is always "user"
            -- (global to this install); we don't track per-project scope
            -- because Loach is a chat app, not a per-repo CLI.
            --
            -- `transport` is 'http' or 'stdio'. HTTP rows fill `url` +
            -- `headers_json`; stdio rows fill `command` + `args_json` +
            -- `env_json`. `auto_approve` / `allowed_tools_json` (added by
            -- migration below) hold the per-call approval state.
            CREATE TABLE IF NOT EXISTS mcp_servers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                transport TEXT NOT NULL DEFAULT 'http',
                command TEXT,
                args_json TEXT,
                env_json TEXT,
                url TEXT,
                headers_json TEXT,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            -- Retired: nothing ever ordered or filtered `mcp_servers` by
            -- `updated_at` (the one SELECT sorts by `name`, everything else
            -- goes by primary key), so this only cost write amplification.
            -- Dropped rather than merely un-created so databases that already
            -- have it get cleaned up too; `IF EXISTS` keeps it idempotent,
            -- same as every other statement in this batch.
            DROP INDEX IF EXISTS idx_mcp_servers_updated;
            "#,
        )?;

        // Column-existence probes go through `PRAGMA table_info(...)` rather
        // than the older `SELECT col FROM tbl LIMIT 0` + `.is_ok()` trick.
        // That trick conflates "column missing" with "any other prepare-
        // time error" (transient lock, schema-changed mid-transaction, …)
        // and on a false negative triggers a duplicate `ADD COLUMN` that
        // hard-fails the whole migrate. `table_info` returns rows we can
        // search authoritatively.
        // Every column below is probed and added INDIVIDUALLY, and the
        // indexes are created unconditionally afterwards.
        //
        // Batching several `ALTER TABLE ... ADD COLUMN` statements behind one
        // column's probe was a latent brick: `execute_batch` runs each DDL in
        // its own autocommit, so a crash (or a full disk) between two ALTERs
        // left the schema half-applied. Depending on which column the probe
        // watched, the next boot then either skipped the rest forever — and
        // every SELECT naming the missing column failed at runtime — or
        // re-ran the batch into `duplicate column name`, which fails
        // `migrate()` on every launch with no way out but manual surgery.
        // One probe per column makes each step independently idempotent, so
        // an interrupted migration simply finishes on the next launch.
        if !has_column(&conn, "sessions", "space_id")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL;",
            )?;
        }

        if !has_column(&conn, "sessions", "pinned_at")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN pinned_at INTEGER;",
            )?;
        }

        if !has_column(&conn, "sessions", "label")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN label TEXT;",
            )?;
        }

        if !has_column(&conn, "messages", "thinking")? {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN thinking TEXT;",
            )?;
        }

        // Tool calls + results made during an MCP-enabled assistant turn.
        // Stored as JSON on the assistant message so the transcript can be
        // re-rendered without re-running tools. Null for messages from
        // pre-MCP turns (and for user / system messages, which never have
        // tool calls).
        if !has_column(&conn, "messages", "tool_calls_json")? {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN tool_calls_json TEXT;",
            )?;
        }

        // Per-call tool approvals (v1.5). `auto_approve` lets a server skip
        // the in-chat consent prompt entirely; `allowed_tools_json` holds
        // the tools the user answered "Always allow" for. Both default to
        // the strict setting on existing rows, so upgrading turns the
        // prompt ON for every already-configured server.
        if !has_column(&conn, "mcp_servers", "auto_approve")? {
            conn.execute_batch(
                "ALTER TABLE mcp_servers ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        if !has_column(&conn, "mcp_servers", "allowed_tools_json")? {
            conn.execute_batch(
                "ALTER TABLE mcp_servers ADD COLUMN allowed_tools_json TEXT;",
            )?;
        }

        // `compacted_at`: ms-timestamp set by the Compact button on each
        // message that got rolled into the running auto-summary. Non-null
        // rows stay visible in the transcript but are excluded from the
        // outgoing chat history so the model only consumes the summary.
        // Null on every pre-existing row — older databases just keep
        // showing their full history with the next compaction free to
        // mark new rows.
        if !has_column(&conn, "messages", "compacted_at")? {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN compacted_at INTEGER;",
            )?;
        }

        // `import_group` / `import_hidden`: set on rows that came from the
        // "Import context" dialog. A shared group id lets the UI fold one
        // import into a single collapsible card and delete it as a unit;
        // `import_hidden` keeps that card out of the transcript while the
        // content still reaches the model. Both columns are added together,
        // so probing one is enough. Existing rows default to "not imported"
        // (NULL group, 0 hidden).
        if !has_column(&conn, "messages", "import_group")? {
            conn.execute_batch("ALTER TABLE messages ADD COLUMN import_group TEXT;")?;
        }
        if !has_column(&conn, "messages", "import_hidden")? {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN import_hidden INTEGER NOT NULL DEFAULT 0;",
            )?;
        }

        // `pinned_at`: ms-timestamp set when the user pins an assistant
        // response from its right-click menu. Drives the pinned bar under
        // the chat header. Null on every pre-existing row — nothing is
        // pinned until the user says so.
        if !has_column(&conn, "messages", "pinned_at")? {
            conn.execute_batch(
                "ALTER TABLE messages ADD COLUMN pinned_at INTEGER;",
            )?;
        }

        // Add provider + model columns to snippets if missing (for pinning a
        // default model to a snippet).
        if !has_column(&conn, "snippets", "provider")? {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN provider TEXT;")?;
        }
        if !has_column(&conn, "snippets", "model")? {
            conn.execute_batch("ALTER TABLE snippets ADD COLUMN model TEXT;")?;
        }

        // Add archived_at column to sessions if missing. Null = live chat;
        // otherwise the ms-timestamp the session was archived.
        if !has_column(&conn, "sessions", "archived_at")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN archived_at INTEGER;")?;
        }

        // Track which chat a session was forked from. Null = a normal chat
        // the user created directly; non-null = pointer back to the source
        // chat so the UI can show a "Forked" badge and a link back. FK uses
        // ON DELETE SET NULL so deleting the source orphans the fork's link
        // (and the badge falls off) without destroying the fork itself.
        if !has_column(&conn, "sessions", "forked_from_session_id")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN forked_from_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;",
            )?;
        }

        // Which folder a chat is filed under. Null = a loose chat, which is
        // every row on an existing database. ON DELETE SET NULL means
        // deleting a folder hands its chats back to the date-grouped list
        // rather than deleting them — the sidebar's "Delete folder" relies
        // on that, so it never has to null the column itself.
        if !has_column(&conn, "sessions", "folder_id")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;",
            )?;
        }

        // Directory a chat's filesystem tools are scoped to (v1.5). Null on
        // every existing row, which is the correct default: the workspace
        // tools stay unavailable until the user picks a folder for that
        // specific chat. No FK and no index — it's a leaf value read once
        // per turn by `chat_stream`, never joined on.
        if !has_column(&conn, "sessions", "workspace_root")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN workspace_root TEXT;")?;
        }

        // Indexes for the columns added above. Created unconditionally rather
        // than inside each column's probe: `IF NOT EXISTS` makes them cheap
        // no-ops once present, and pairing them with the probe meant a crash
        // landing between the ALTER and the CREATE INDEX left the index
        // missing forever (the column now exists, so the guard never opens
        // again). Runs after every `ALTER`, so the columns are all there.
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_sessions_space ON sessions(space_id);
             CREATE INDEX IF NOT EXISTS idx_sessions_archived ON sessions(archived_at);
             CREATE INDEX IF NOT EXISTS idx_sessions_folder ON sessions(folder_id);
             -- The fork pointer's `ON DELETE SET NULL` looks up the chats
             -- forked from each one deleted; unindexed, emptying the archive
             -- scanned every chat once per chat removed.
             CREATE INDEX IF NOT EXISTS idx_sessions_forked ON sessions(forked_from_session_id);",
        )?;

        // Add per-space default model + params columns if missing. Null =
        // "inherit from General Settings" — see the Space struct for the
        // full layering story.
        // The probe used to sit on `default_model` while `default_provider`
        // was added first — so an interruption between the two left a
        // database that failed `migrate()` with `duplicate column name:
        // default_provider` on every subsequent launch. Per-column probes
        // repair exactly that state instead of tripping over it.
        if !has_column(&conn, "spaces", "default_provider")? {
            conn.execute_batch("ALTER TABLE spaces ADD COLUMN default_provider TEXT;")?;
        }
        if !has_column(&conn, "spaces", "default_model")? {
            conn.execute_batch("ALTER TABLE spaces ADD COLUMN default_model TEXT;")?;
        }
        if !has_column(&conn, "spaces", "default_params_json")? {
            conn.execute_batch("ALTER TABLE spaces ADD COLUMN default_params_json TEXT;")?;
        }

        // Add memory_enabled column to spaces if missing. Default ON so
        // existing spaces start collecting memory once the feature ships;
        // users can flip it off per-space.
        if !has_column(&conn, "spaces", "memory_enabled")? {
            conn.execute_batch(
                "ALTER TABLE spaces ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1;",
            )?;
        }

        // Per-space free-text memory rows. Strict per-Space scope — chats
        // without a space never write here. Source pointers let the UI link
        // an auto-saved row back to the chat that produced it; manual entries
        // leave both NULL.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS space_memories (
                id TEXT PRIMARY KEY,
                space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
                content TEXT NOT NULL,
                source_session_id TEXT,
                source_message_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_space_memories_space
                ON space_memories(space_id, created_at DESC);
            "#,
        )?;

        // Global (Space-independent) memory rows. A separate table rather
        // than a nullable `space_id` on `space_memories`, so the per-space
        // scoping on update / delete stays a plain equality check and no
        // table rebuild is needed to relax the NOT NULL.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS global_memories (
                id TEXT PRIMARY KEY,
                content TEXT NOT NULL,
                source_session_id TEXT,
                source_message_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )?;

        // Custom snippet variables.
        //   `snippet_variables` — user-defined KEY=VALUE pairs substituted into
        //   snippet bodies at expansion time. UNIQUE on `key` so the same name
        //   can't be defined twice; UI also normalises to uppercase before
        //   insert. Reserved-key collisions (`USER_NAME`, `CURRENT_*`) are
        //   blocked at the command layer.
        //
        //   `snippet_fill_values` — last value the user typed for each
        //   prompt-on-use placeholder on each snippet. Composite PK keeps
        //   recall scoped per-snippet so renaming a placeholder across
        //   snippets doesn't cross-contaminate. ON DELETE CASCADE on
        //   `snippet_id` means deleting a snippet drops its recall rows for
        //   free.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS snippet_variables (
                id TEXT PRIMARY KEY,
                key TEXT NOT NULL UNIQUE,
                value TEXT NOT NULL,
                description TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS snippet_fill_values (
                snippet_id TEXT NOT NULL REFERENCES snippets(id) ON DELETE CASCADE,
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (snippet_id, key)
            );
            "#,
        )?;

        // Library (v1.6): how sources reach the model, per Space and per chat
        // (NULL on a chat = inherit), and the per-source on/off switch for a
        // Space's own uploads. Spaces that exist when the column arrives get
        // "full" — what every Space did before 1.6: inline every file, at any
        // size. "auto" (the default for new Spaces) would switch an existing
        // Space whose files pass half the window to excerpts without the user
        // ever choosing it. Uploads land enabled.
        if !has_column(&conn, "spaces", "retrieval_mode")? {
            conn.execute_batch(
                "BEGIN;
                 ALTER TABLE spaces ADD COLUMN retrieval_mode TEXT NOT NULL DEFAULT 'auto';
                 UPDATE spaces SET retrieval_mode = 'full';
                 COMMIT;",
            )?;
        }
        if !has_column(&conn, "sessions", "retrieval_mode")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN retrieval_mode TEXT;")?;
        }
        if !has_column(&conn, "space_files", "enabled")? {
            conn.execute_batch(
                "ALTER TABLE space_files ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;",
            )?;
        }
        // Image scaling, per chat and per Space (NULL = inherit).
        if !has_column(&conn, "sessions", "image_scaling_json")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN image_scaling_json TEXT;")?;
        }
        if !has_column(&conn, "spaces", "image_scaling_json")? {
            conn.execute_batch("ALTER TABLE spaces ADD COLUMN image_scaling_json TEXT;")?;
        }

        // Library: items (texts, files, links) stored once, grouped into
        // datasets (an item can sit in several), and linked — not copied —
        // into Spaces and chats. A link row points at exactly one of an item
        // or a dataset; the partial unique indexes stop the same thing being
        // linked twice to one owner.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS library_items (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                title TEXT NOT NULL,
                mime TEXT NOT NULL DEFAULT '',
                media TEXT NOT NULL DEFAULT 'text',
                content TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                url TEXT,
                fetched_at INTEGER,
                content_hash TEXT NOT NULL DEFAULT '',
                truncated INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            -- Retired: nothing looks items up by hash (duplicates are found
            -- from the listed metadata), so it only cost a write per insert
            -- or edit. Dropped for databases that have it, as
            -- `idx_mcp_servers_updated` was.
            DROP INDEX IF EXISTS idx_library_items_hash;
            CREATE TABLE IF NOT EXISTS library_datasets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS library_dataset_items (
                dataset_id TEXT NOT NULL REFERENCES library_datasets(id) ON DELETE CASCADE,
                item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
                position INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (dataset_id, item_id)
            );
            CREATE INDEX IF NOT EXISTS idx_library_dataset_items_item
                ON library_dataset_items(item_id);
            CREATE TABLE IF NOT EXISTS space_library_sources (
                id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
                item_id TEXT REFERENCES library_items(id) ON DELETE CASCADE,
                dataset_id TEXT REFERENCES library_datasets(id) ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_space_library_sources_item
                ON space_library_sources(owner_id, item_id) WHERE item_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_space_library_sources_dataset
                ON space_library_sources(owner_id, dataset_id) WHERE dataset_id IS NOT NULL;
            CREATE TABLE IF NOT EXISTS session_library_sources (
                id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                item_id TEXT REFERENCES library_items(id) ON DELETE CASCADE,
                dataset_id TEXT REFERENCES library_datasets(id) ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_library_sources_item
                ON session_library_sources(owner_id, item_id) WHERE item_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_library_sources_dataset
                ON session_library_sources(owner_id, dataset_id) WHERE dataset_id IS NOT NULL;
            -- Plain indexes beside the partial unique ones, which can serve
            -- neither an `owner_id = ?` lookup (listing a chat's or Space's
            -- links on every send, and the cascade when one is deleted) nor
            -- `item_id = ?` / `dataset_id = ?` (the cascade when a Library
            -- item or dataset is deleted): each was a scan of the table.
            CREATE INDEX IF NOT EXISTS idx_space_library_sources_owner
                ON space_library_sources(owner_id);
            CREATE INDEX IF NOT EXISTS idx_space_library_sources_item_id
                ON space_library_sources(item_id);
            CREATE INDEX IF NOT EXISTS idx_space_library_sources_dataset_id
                ON space_library_sources(dataset_id);
            CREATE INDEX IF NOT EXISTS idx_session_library_sources_owner
                ON session_library_sources(owner_id);
            CREATE INDEX IF NOT EXISTS idx_session_library_sources_item_id
                ON session_library_sources(item_id);
            CREATE INDEX IF NOT EXISTS idx_session_library_sources_dataset_id
                ON session_library_sources(dataset_id);
            -- Agent Skills switched on in a chat, by name (see `skills`). The
            -- skills themselves are folders on disk, not rows: a name whose
            -- folder is gone is simply skipped when the prompt is built.
            CREATE TABLE IF NOT EXISTS session_skills (
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, name)
            );
            "#,
        )?;

        // Retrieval index over every text source — Library items
        // (`doc_kind = 'library'`) and a Space's own uploads
        // (`'space_file'`). Derived data: never exported, rebuilt by the
        // indexer from the documents themselves. `rag_chunks_fts` is an
        // external-content FTS5 index kept in step by triggers; `embedding`
        // is a unit-length f32 vector (little-endian) from `embed_model`,
        // NULL until the background indexer gets to it. The polymorphic
        // `doc_id` can't carry a cascading FK, so the two delete triggers do
        // that job — they also fire for rows removed by a Space's cascade.
        //
        // Ids are AUTOINCREMENT so a deleted chunk's id is never handed to a
        // new one: the indexer stores vectors by id after a slow request, and
        // a reused id would put an old text's vector on a new text. Pre-1.6
        // development builds created the table without it; being derived
        // data, that table is dropped and rebuilt (the indexer re-chunks
        // every document on its first pass).
        let legacy_rag: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master
              WHERE type = 'table' AND name = 'rag_chunks' AND sql NOT LIKE '%AUTOINCREMENT%'",
            [],
            |r| r.get(0),
        )?;
        if legacy_rag > 0 {
            conn.execute_batch("DROP TABLE IF EXISTS rag_chunks_fts; DROP TABLE rag_chunks;")?;
        }
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS rag_chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                doc_kind TEXT NOT NULL,
                doc_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                text TEXT NOT NULL,
                embedding BLOB,
                embed_model TEXT,
                title TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc
                ON rag_chunks(doc_kind, doc_id, seq);
            -- Covers the per-document "embedded with this model" counts,
            -- which otherwise read each row past its embedding BLOB to
            -- reach `embed_model`.
            CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_model
                ON rag_chunks(doc_kind, doc_id, embed_model);
            "#,
        )?;
        // Up to 1.8 only the text was searched by keyword, never the title:
        // fill it in for the chunks already there, keeping their embeddings,
        // and index both.
        let titled = has_column(&conn, "rag_chunks", "title")?;
        let tx = conn.unchecked_transaction()?;
        if !titled {
            tx.execute_batch(&format!(
                "ALTER TABLE rag_chunks ADD COLUMN title TEXT NOT NULL DEFAULT '';
                 UPDATE rag_chunks SET title = {};
                 DROP TRIGGER IF EXISTS rag_chunks_ai;
                 DROP TRIGGER IF EXISTS rag_chunks_ad;
                 DROP TABLE IF EXISTS rag_chunks_fts;",
                library::doc_title("doc_kind", "doc_id")
            ))?;
        }
        tx.execute_batch(
            r#"
            CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
                text,
                title,
                content = 'rag_chunks',
                content_rowid = 'id',
                tokenize = 'unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER IF NOT EXISTS rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
                INSERT INTO rag_chunks_fts(rowid, text, title) VALUES (new.id, new.text, new.title);
            END;
            CREATE TRIGGER IF NOT EXISTS rag_chunks_ad AFTER DELETE ON rag_chunks BEGIN
                INSERT INTO rag_chunks_fts(rag_chunks_fts, rowid, text, title)
                    VALUES ('delete', old.id, old.text, old.title);
            END;
            CREATE TRIGGER IF NOT EXISTS library_items_rag_ad AFTER DELETE ON library_items BEGIN
                DELETE FROM rag_chunks WHERE doc_kind = 'library' AND doc_id = old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS space_files_rag_ad AFTER DELETE ON space_files BEGIN
                DELETE FROM rag_chunks WHERE doc_kind = 'space_file' AND doc_id = old.id;
            END;
            "#,
        )?;
        if !titled {
            tx.execute("INSERT INTO rag_chunks_fts(rag_chunks_fts) VALUES('rebuild')", [])?;
        }
        tx.commit()?;

        // A Library item's character count and preview, stored and read
        // with the rest of its metadata from a covering index
        // (`idx_library_items_list`). Every metadata column sits after
        // `content` in the row, so listing the Library walked each body's
        // overflow pages — the whole base64 of every image — and `length()` /
        // `substr()` on a body load all of it. Triggers keep them right on
        // every write path (create, edit, link refresh, restore). Plain
        // columns: SQLite doesn't read virtual generated ones from an index.
        // Each added and backfilled on its own, so an interrupted migration
        // finishes on the next launch.
        // In one transaction each, column and backfill: committed apart, a
        // launch killed during the backfill kept the column, so the next
        // one skipped the backfill and every item stayed at 0 / ''.
        if !has_column(&conn, "library_items", "chars")? {
            conn.execute_batch(
                "BEGIN;
                 ALTER TABLE library_items ADD COLUMN chars INTEGER NOT NULL DEFAULT 0;
                 UPDATE library_items SET chars = CASE WHEN media = 'text' THEN length(content) ELSE 0 END;
                 COMMIT;",
            )?;
        }
        if !has_column(&conn, "library_items", "preview")? {
            conn.execute_batch(
                "BEGIN;
                 ALTER TABLE library_items ADD COLUMN preview TEXT NOT NULL DEFAULT '';
                 UPDATE library_items SET preview = CASE WHEN media = 'text' THEN substr(content, 1, 280) ELSE '' END;
                 COMMIT;",
            )?;
        }
        conn.execute_batch(
            "CREATE TRIGGER IF NOT EXISTS library_items_derive_ai AFTER INSERT ON library_items BEGIN
                 UPDATE library_items
                    SET chars = CASE WHEN new.media = 'text' THEN length(new.content) ELSE 0 END,
                        preview = CASE WHEN new.media = 'text' THEN substr(new.content, 1, 280) ELSE '' END
                  WHERE rowid = new.rowid;
             END;
             CREATE TRIGGER IF NOT EXISTS library_items_derive_au AFTER UPDATE OF content, media ON library_items BEGIN
                 UPDATE library_items
                    SET chars = CASE WHEN new.media = 'text' THEN length(new.content) ELSE 0 END,
                        preview = CASE WHEN new.media = 'text' THEN substr(new.content, 1, 280) ELSE '' END
                  WHERE rowid = new.rowid;
             END;
             CREATE INDEX IF NOT EXISTS idx_library_items_list ON library_items(
                 updated_at, id, kind, title, mime, media, size, chars, preview,
                 url, fetched_at, content_hash, truncated, created_at
             );",
        )?;

        // Agents (v1.8). `tools_json` NULL = every tool the chat would get
        // anyway. A chat's and a Space's agent are plain ids, not foreign
        // keys: built-in agents have no row (see `Session::agent_id`).
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS agents (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                icon TEXT NOT NULL,
                instructions TEXT NOT NULL DEFAULT '',
                provider TEXT,
                model TEXT,
                params_json TEXT,
                tools_json TEXT,
                max_rounds INTEGER NOT NULL DEFAULT 10,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )?;
        if !has_column(&conn, "sessions", "agent_id")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN agent_id TEXT;")?;
        }
        if !has_column(&conn, "spaces", "default_agent_id")? {
            conn.execute_batch("ALTER TABLE spaces ADD COLUMN default_agent_id TEXT;")?;
        }
        // An agent's one-line description, and whether other chats' models
        // may hand it tasks as a sub-agent — opt-in.
        if !has_column(&conn, "agents", "description")? {
            conn.execute_batch("ALTER TABLE agents ADD COLUMN description TEXT NOT NULL DEFAULT '';")?;
        }
        if !has_column(&conn, "agents", "delegatable")? {
            conn.execute_batch("ALTER TABLE agents ADD COLUMN delegatable INTEGER NOT NULL DEFAULT 0;")?;
        }
        // What an agent brings to its chats beyond a prompt: a tone, starter
        // prompts, a folder, memory on or off, preloaded skills, and Library
        // sources.
        for (column, def) in [
            ("tone_id", "TEXT"),
            ("starters_json", "TEXT"),
            ("workspace_root", "TEXT"),
            ("memory", "INTEGER NOT NULL DEFAULT 1"),
            ("skills_json", "TEXT"),
        ] {
            if !has_column(&conn, "agents", column)? {
                conn.execute_batch(&format!("ALTER TABLE agents ADD COLUMN {column} {def};"))?;
            }
        }
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS agent_library_sources (
                id TEXT PRIMARY KEY,
                owner_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
                item_id TEXT REFERENCES library_items(id) ON DELETE CASCADE,
                dataset_id TEXT REFERENCES library_datasets(id) ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_library_sources_item
                ON agent_library_sources(owner_id, item_id) WHERE item_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_library_sources_dataset
                ON agent_library_sources(owner_id, dataset_id) WHERE dataset_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_agent_library_sources_owner
                ON agent_library_sources(owner_id);
            CREATE INDEX IF NOT EXISTS idx_agent_library_sources_item_id
                ON agent_library_sources(item_id);
            CREATE INDEX IF NOT EXISTS idx_agent_library_sources_dataset_id
                ON agent_library_sources(dataset_id);
            "#,
        )?;

        // Provider connections (2.0). Before, the provider was one of two
        // fixed names with a base URL each in settings. Upgrading seeds both
        // as rows under those same ids, so no chat, agent, Space, snippet or
        // setting naming one is rewritten, and drops the two URL settings
        // in the same transaction — a crash before the commit leaves both
        // for the next launch to seed from. The API keys stay in the keyring
        // as they are (`secrets`).
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS provider_connections (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                preset TEXT,
                name TEXT NOT NULL,
                base_url TEXT NOT NULL DEFAULT '',
                enabled INTEGER NOT NULL DEFAULT 1,
                sort_order INTEGER NOT NULL DEFAULT 0,
                options_json TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )?;
        let connections: i64 =
            conn.query_row("SELECT COUNT(*) FROM provider_connections", [], |r| r.get(0))?;
        if connections == 0 {
            let setting = |key: &str| -> Option<String> {
                conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
                    .optional()
                    .ok()
                    .flatten()
            };
            let now = Utc::now().timestamp_millis();
            let rows = crate::providers::registry::legacy_connections(setting, now);
            conn.execute_batch("BEGIN")?;
            let seeded = (|| -> rusqlite::Result<()> {
                for row in &rows {
                    insert_provider_connection(&conn, row)?;
                }
                conn.execute(
                    "DELETE FROM settings WHERE key IN ('ollama_base_url', 'openai_base_url')",
                    [],
                )?;
                Ok(())
            })();
            match seeded {
                Ok(()) => conn.execute_batch("COMMIT")?,
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(e.into());
                }
            }
        }
        ensure_ollama_connection(&conn, |_| None)?;

        // Model settings (2.0): what 1.8 kept in a Modelfile ("Save as") and
        // the per-model Thinking default in localStorage, now one row per
        // connection and model, for every kind.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS model_settings (
                provider_id TEXT NOT NULL,
                model_id TEXT NOT NULL,
                system_prompt TEXT,
                params_json TEXT,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (provider_id, model_id)
            );
            "#,
        )?;

        // Routines (2.0): saved prompts sent on a schedule (`routines`), and
        // the history of their runs. `schedule_json` is a
        // `routines::Schedule`; `next_run_at` is UTC ms, null for a manual
        // routine, a finished one-off or a disabled routine. A run's chat is
        // tagged with `sessions.routine_id`, plain text like `agent_id`.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS routines (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                icon TEXT NOT NULL,
                prompt TEXT NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                agent_id TEXT,
                space_id TEXT,
                workspace_root TEXT,
                think INTEGER,
                schedule_json TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                output TEXT NOT NULL DEFAULT 'new_chat',
                session_id TEXT,
                folder_id TEXT,
                keep_runs INTEGER NOT NULL DEFAULT 20,
                approvals TEXT NOT NULL DEFAULT 'skip',
                catch_up TEXT NOT NULL DEFAULT 'once',
                notify TEXT NOT NULL DEFAULT 'problems',
                time_limit_min INTEGER NOT NULL DEFAULT 15,
                next_run_at INTEGER,
                template_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS routine_runs (
                id TEXT PRIMARY KEY,
                routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
                session_id TEXT,
                trigger TEXT NOT NULL,
                scheduled_for INTEGER,
                started_at INTEGER NOT NULL,
                finished_at INTEGER,
                status TEXT NOT NULL,
                detail TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_routine_runs_routine
                ON routine_runs(routine_id, started_at DESC);
            "#,
        )?;
        if !has_column(&conn, "sessions", "routine_id")? {
            conn.execute_batch("ALTER TABLE sessions ADD COLUMN routine_id TEXT;")?;
        }

        // Writer (2.0): documents, and the earlier versions kept of each
        // (`db::documents`). A version's `saved_at` is when its text was
        // written, `created_at` when it was kept.
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL DEFAULT '',
                language TEXT NOT NULL DEFAULT 'markdown',
                instructions TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS document_versions (
                id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                content TEXT NOT NULL,
                reason TEXT NOT NULL,
                saved_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_document_versions
                ON document_versions(document_id, created_at DESC);
            "#,
        )?;

        Ok(())
    }

    // ------------ model settings ------------

    /// Every model's settings.
    pub fn list_model_settings(&self) -> Result<Vec<ModelSettings>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!("{MODEL_SETTINGS_SELECT} ORDER BY provider_id, model_id"))?;
            let rows = stmt.query_map([], model_settings_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_model_settings(&self, provider_id: &str, model_id: &str) -> Result<Option<ModelSettings>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row(
                    &format!("{MODEL_SETTINGS_SELECT} WHERE provider_id = ?1 AND model_id = ?2"),
                    [provider_id, model_id],
                    model_settings_from_row,
                )
                .optional()?)
        })
    }

    /// Save a model's settings, screened by [`screen_model_settings`]; with
    /// nothing left to store, its row goes. The row as saved, if any.
    pub fn save_model_settings(
        &self,
        provider_id: &str,
        model_id: &str,
        system_prompt: Option<&str>,
        params_json: Option<&str>,
    ) -> Result<Option<ModelSettings>> {
        let screened = screen_model_settings(provider_id, model_id, system_prompt, params_json).map_err(anyhow::Error::msg)?;
        let conn = self.conn.lock();
        let Some((system_prompt, params_json)) = screened else {
            conn.execute(
                "DELETE FROM model_settings WHERE provider_id = ?1 AND model_id = ?2",
                [provider_id, model_id],
            )?;
            return Ok(None);
        };
        let row = ModelSettings {
            provider_id: provider_id.to_string(),
            model_id: model_id.to_string(),
            system_prompt,
            params_json,
            updated_at: Utc::now().timestamp_millis(),
        };
        insert_model_settings(&conn, &row)?;
        Ok(Some(row))
    }

    // ------------ provider connections ------------

    /// Every connection, in the order the Providers tab and the model
    /// pickers show them.
    pub fn list_provider_connections(&self) -> Result<Vec<ProviderConnection>> {
        self.with_read(|conn| {
            let mut stmt =
                conn.prepare(&format!("{PROVIDER_CONNECTION_SELECT} ORDER BY sort_order, created_at, id"))?;
            let rows = stmt.query_map([], provider_connection_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_provider_connection(&self, id: &str) -> Result<Option<ProviderConnection>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row(&format!("{PROVIDER_CONNECTION_SELECT} WHERE id = ?1"), [id], provider_connection_from_row)
                .optional()?)
        })
    }

    /// Whether a connection `id` exists — the check a stored provider passes
    /// (switched off still counts: it's there to switch back on).
    pub fn has_provider_connection(&self, id: &str) -> bool {
        matches!(self.get_provider_connection(id), Ok(Some(_)))
    }

    /// Add a connection, after the last one in the list.
    pub fn create_provider_connection(&self, mut c: ProviderConnection) -> Result<ProviderConnection> {
        let conn = self.conn.lock();
        c.sort_order = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM provider_connections",
            [],
            |r| r.get(0),
        )?;
        insert_provider_connection(&conn, &c)?;
        Ok(c)
    }

    /// Save a connection's editable fields: its name, base URL and on/off
    /// switch. Its id, kind, preset, order and options don't change here.
    pub fn update_provider_connection(&self, id: &str, name: &str, base_url: &str, enabled: bool) -> Result<()> {
        let conn = self.conn.lock();
        let n = conn.execute(
            "UPDATE provider_connections SET name = ?2, base_url = ?3, enabled = ?4, updated_at = ?5
             WHERE id = ?1",
            params![id, name, base_url, enabled, Utc::now().timestamp_millis()],
        )?;
        anyhow::ensure!(n == 1, "no provider connection `{id}`");
        Ok(())
    }

    /// Replace a connection's options (`options_json`): `None` clears them.
    pub fn set_provider_connection_options(&self, id: &str, options_json: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        let n = conn.execute(
            "UPDATE provider_connections SET options_json = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, options_json, Utc::now().timestamp_millis()],
        )?;
        anyhow::ensure!(n == 1, "no provider connection `{id}`");
        Ok(())
    }

    /// Add the built-in engine's connection if it isn't there: the engine
    /// install calls this (`provider_save` refuses a singleton kind), and so
    /// does startup with the engine installed. Whether it was added.
    pub fn ensure_builtin_connection(&self) -> Result<bool> {
        let c = crate::providers::registry::builtin_connection(Utc::now().timestamp_millis());
        let conn = self.conn.lock();
        let n = conn.execute(
            "INSERT OR IGNORE INTO provider_connections
                 (id, kind, preset, name, base_url, enabled, sort_order, options_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                c.id,
                c.kind,
                c.preset,
                c.name,
                c.base_url,
                c.enabled,
                c.sort_order,
                c.options_json,
                c.created_at,
                c.updated_at
            ],
        )?;
        Ok(n == 1)
    }

    /// Remove a connection. What still names it keeps the id: a chat on it
    /// asks for a model on its next send.
    pub fn delete_provider_connection(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM provider_connections WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Back to 1.8.0's schema, for the upgrade tests: no connections table.
    #[cfg(test)]
    pub fn drop_provider_connections_for_test(&self) {
        self.conn.lock().execute_batch("DROP TABLE provider_connections").unwrap();
    }

    // ------------ sessions ------------

    pub fn list_sessions(&self) -> Result<Vec<Session>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!("SELECT {SESSION_COLUMNS} FROM sessions ORDER BY updated_at DESC"))?;
            let rows = stmt.query_map([], session_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn create_session(
        &self,
        title: &str,
        provider: &str,
        model: &str,
        system_prompt: Option<&str>,
        space_id: Option<&str>,
    ) -> Result<Session> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO sessions (id, title, provider, model, system_prompt, params_json, space_id, forked_from_session_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, NULL, ?7, ?7)",
            params![id, title, provider, model, system_prompt, space_id, now],
        )?;
        Ok(Session {
            id,
            title: title.to_string(),
            provider: provider.to_string(),
            model: model.to_string(),
            system_prompt: system_prompt.map(|s| s.to_string()),
            params_json: None,
            space_id: space_id.map(|s| s.to_string()),
            pinned_at: None,
            archived_at: None,
            forked_from_session_id: None,
            label: None,
            folder_id: None,
            workspace_root: None,
            retrieval_mode: None,
            image_scaling_json: None,
            agent_id: None,
            routine_id: None,
            created_at: now,
            updated_at: now,
        })
    }

    /// Create a new session as a fork of `source_id`, copying the source's
    /// title / provider / model / system prompt / params / space verbatim,
    /// and duplicating its messages up to (and including) `up_to_message_id`
    /// — or every message in the source when that arg is None. The one
    /// exception to "verbatim" is a compaction summary that covers turns
    /// after the cut (see below).
    ///
    /// Message copies get fresh ids and a fresh session_id but keep the
    /// source's `created_at` so transcript ordering matches the original.
    /// `forked_from_session_id` is stamped on the new session so the UI can
    /// render the "Forked from …" badge and link back.
    pub fn fork_session(
        &self,
        source_id: &str,
        up_to_message_id: Option<&str>,
    ) -> Result<Session> {
        let source = self
            .get_session(source_id)?
            .ok_or_else(|| anyhow::anyhow!("source session not found"))?;

        let messages = self.list_messages(source_id)?;
        let take_until_idx = match up_to_message_id {
            None => messages.len(),
            Some(id) => {
                // Inclusive of the named message — "Fork from here" branches
                // *from* that turn, so the user can immediately reply with a
                // different follow-up.
                match messages.iter().position(|m| m.id == id) {
                    Some(i) => i + 1,
                    None => {
                        return Err(anyhow::anyhow!(
                            "up_to_message_id not found in source chat"
                        ));
                    }
                }
            }
        };
        let to_copy = &messages[..take_until_idx];
        // A compaction summary in the prompt stands in for every compacted
        // turn. When the cut falls before the last of them, the fork would
        // inherit a summary of turns it doesn't contain — so it drops the
        // summary and sends the turns it does copy in full again.
        let drop_summary = messages[take_until_idx..]
            .iter()
            .any(|m| m.compacted_at.is_some());
        let system_prompt = if drop_summary {
            source.system_prompt.as_deref().map(strip_summary_block)
        } else {
            source.system_prompt.clone()
        };

        let new_id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let mut conn = self.conn.lock();

        // Insert the new session row, then duplicate the selected messages —
        // all inside ONE transaction so a fork is atomic. Without it, a
        // message insert failing mid-loop (disk full, oversized row) left a
        // committed session holding a partial transcript while the command
        // returned Err, so the UI never navigated to it but the half-baked
        // chat lingered in the sidebar. Mirrors the transactional pattern in
        // `import_messages` / `mark_messages_compacted`.
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO sessions (id, title, provider, model, system_prompt, params_json,
                                   space_id, pinned_at, archived_at, forked_from_session_id,
                                   folder_id, workspace_root, retrieval_mode, image_scaling_json,
                                   agent_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, ?8, ?9, ?10, ?11, ?12, ?14, ?13, ?13)",
            params![
                new_id,
                source.title,
                source.provider,
                source.model,
                system_prompt,
                source.params_json,
                source.space_id,
                source.id,
                source.folder_id,
                source.workspace_root,
                source.retrieval_mode,
                source.image_scaling_json,
                now,
                source.agent_id,
            ],
        )?;
        // The chat's Library sources come along too: a branch continues the
        // same conversation, so it should be looking at the same material.
        tx.execute(
            "INSERT INTO session_library_sources (id, owner_id, item_id, dataset_id, enabled, position, created_at)
             SELECT lower(hex(randomblob(16))), ?1, item_id, dataset_id, enabled, position, ?2
             FROM session_library_sources WHERE owner_id = ?3",
            params![new_id, now, source.id],
        )?;
        // …and so do its skills, for the same reason.
        tx.execute(
            "INSERT INTO session_skills (session_id, name, created_at)
             SELECT ?1, name, created_at FROM session_skills WHERE session_id = ?2",
            params![new_id, source.id],
        )?;

        // One prepare for the whole copy — forking a long chat replays every
        // message, and `tx.execute` would re-parse the INSERT each time.
        {
            let mut stmt = tx.prepare(
                "INSERT INTO messages (id, session_id, role, content, thinking,
                                       attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )?;
            for m in to_copy {
                let msg_id = Uuid::new_v4().to_string();
                stmt.execute(params![
                    msg_id,
                    new_id,
                    m.role,
                    m.content,
                    m.thinking,
                    m.attachments_json,
                    m.metrics_json,
                    m.tool_calls_json,
                    if drop_summary { None } else { m.compacted_at },
                    m.created_at,
                    m.import_group,
                    m.import_hidden,
                    m.pinned_at,
                ])?;
            }
        }
        tx.commit()?;
        drop(conn);

        Ok(Session {
            id: new_id,
            title: source.title,
            provider: source.provider,
            model: source.model,
            system_prompt,
            params_json: source.params_json,
            space_id: source.space_id,
            pinned_at: None,
            archived_at: None,
            forked_from_session_id: Some(source.id),
            // A fork starts unlabelled, like it starts unpinned: the label is
            // a manual mark on one chat, and the branch hasn't been triaged
            // yet. The INSERT above omits the column, so the row agrees.
            label: None,
            // The folder, unlike the label, IS inherited — for the same
            // reason `space_id` is. A folder is where the user filed this
            // conversation, and a branch of it belongs in the same drawer;
            // dropping the fork back into "Today" would make it look lost.
            folder_id: source.folder_id,
            // Inherited for the same reason: a fork continues the same piece
            // of work, and the whole point of branching a coding chat is to
            // try something else against the same project.
            workspace_root: source.workspace_root,
            retrieval_mode: source.retrieval_mode,
            image_scaling_json: source.image_scaling_json,
            // The branch carries on with the same agent, like the model.
            agent_id: source.agent_id,
            // A branch is the user's own chat, not a routine's run; the
            // INSERT above leaves the column out too.
            routine_id: None,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn rename_session(&self, id: &str, title: &str) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params![title, now, id],
        )?;
        Ok(())
    }

    /// Update only the (provider, model) pair on a session. Leaves
    /// `system_prompt` and `params_json` untouched so a model swap doesn't
    /// silently clobber per-chat instructions or generation overrides.
    pub fn update_session_model(
        &self,
        id: &str,
        provider: &str,
        model: &str,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET provider = ?1, model = ?2, updated_at = ?3 WHERE id = ?4",
            params![provider, model, now, id],
        )?;
        Ok(())
    }

    /// Update only the `system_prompt` column. Empty string is stored as
    /// empty (not NULL) so the round-trip back through `get_session` matches
    /// what the textarea last contained.
    pub fn update_session_system_prompt(&self, id: &str, prompt: &str) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET system_prompt = ?1, updated_at = ?2 WHERE id = ?3",
            params![prompt, now, id],
        )?;
        Ok(())
    }

    /// Update only the `params_json` column. `None` clears the override
    /// (session falls back to model defaults); `Some(json)` pins the supplied
    /// JSON blob.
    pub fn update_session_params(
        &self,
        id: &str,
        params_json: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET params_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![params_json, now, id],
        )?;
        Ok(())
    }

    pub fn pin_session(&self, id: &str, pinned: bool) -> Result<()> {
        let conn = self.conn.lock();
        let now = Utc::now().timestamp_millis();
        // Pinning bumps `updated_at` too so the sidebar's `ORDER BY
        // updated_at DESC` surfaces the just-pinned chat to the top. Without
        // this, pinning a buried chat leaves it visually unchanged even
        // though the pinned-icon flipped on. Unpinning leaves it alone — the
        // chat drops back to its own date group instead of jumping to
        // "Today".
        if pinned {
            conn.execute(
                "UPDATE sessions SET pinned_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, id],
            )?;
        } else {
            conn.execute(
                "UPDATE sessions SET pinned_at = NULL WHERE id = ?1",
                params![id],
            )?;
        }
        Ok(())
    }

    /// Set the chat's colour label, or clear it with `None`. Deliberately
    /// does NOT bump `updated_at` the way `pin_session` does: the sidebar is
    /// ordered by it, and yanking a chat to the top of "Today" is the point
    /// of pinning but not of marking it a colour.
    pub fn update_session_label(&self, id: &str, label: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET label = ?1 WHERE id = ?2",
            params![label, id],
        )?;
        Ok(())
    }

    /// Point a chat's filesystem tools at `root`, or pass `None` to take the
    /// directory away. `root` is the display form of a canonical path (no
    /// `\\?\` prefix); `commands::chat_stream` canonicalizes it again every
    /// turn before the sandbox compares anything against it. `false` when no
    /// chat has `id`.
    pub fn set_session_workspace_root(&self, id: &str, root: Option<&str>) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn.execute(
            "UPDATE sessions SET workspace_root = ?1 WHERE id = ?2",
            params![root, id],
        )?;
        Ok(changed > 0)
    }

    /// File the chat under `folder_id`, or pull it back out to the loose
    /// list with `None`. Like `update_session_label` and unlike
    /// `pin_session`, this deliberately leaves `updated_at` alone: chats
    /// inside a folder are still ordered by it, and filing a chat is not a
    /// reason to shuffle it to the top of its new drawer.
    pub fn set_session_folder(&self, id: &str, folder_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET folder_id = ?1 WHERE id = ?2",
            params![folder_id, id],
        )?;
        Ok(())
    }

    /// Move the chat into the Space `space_id`, or out of any Space with
    /// `None`. Like `set_session_folder` this leaves `updated_at` alone —
    /// moving a chat isn't new activity in it. An unknown Space id fails on
    /// the foreign key instead of leaving the chat pointing at nothing.
    pub fn set_session_space(&self, id: &str, space_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET space_id = ?1 WHERE id = ?2",
            params![space_id, id],
        )?;
        Ok(())
    }

    /// Run the chat as `agent_id`, or as no agent with `None`. Leaves
    /// `updated_at` alone, like `set_session_space`. The caller checks the
    /// id names an agent (`commands::check_agent_ref`).
    pub fn set_session_agent(&self, id: &str, agent_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET agent_id = ?1 WHERE id = ?2",
            params![agent_id, id],
        )?;
        Ok(())
    }

    pub fn archive_session(&self, id: &str, archived: bool) -> Result<()> {
        let conn = self.conn.lock();
        let now = Utc::now().timestamp_millis();
        let archived_at: Option<i64> = if archived { Some(now) } else { None };
        // Archiving also clears the pinned flag so an unarchived chat doesn't
        // silently re-appear as a pinned item. Bump `updated_at` so the
        // archive list is ordered by archive time and the active list
        // re-surfaces a just-restored chat.
        conn.execute(
            "UPDATE sessions SET archived_at = ?1,
                                 pinned_at = CASE WHEN ?1 IS NULL THEN pinned_at ELSE NULL END,
                                 updated_at = ?2
             WHERE id = ?3",
            params![archived_at, now, id],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Skills switched on in a chat, in the order they were switched on.
    pub fn session_skills(&self, session_id: &str) -> Result<Vec<String>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT name FROM session_skills WHERE session_id = ?1 ORDER BY created_at, name",
            )?;
            let names = stmt
                .query_map(params![session_id], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(names)
        })
    }

    /// Switch a skill on in a chat. `Ok(false)` when it already was; an
    /// error when the chat is gone.
    pub fn add_session_skill(&self, session_id: &str, name: &str) -> Result<bool> {
        let conn = self.conn.lock();
        let added = conn.execute(
            "INSERT OR IGNORE INTO session_skills (session_id, name, created_at) VALUES (?1, ?2, ?3)",
            params![session_id, name, Utc::now().timestamp_millis()],
        )?;
        Ok(added > 0)
    }

    fn all_session_skills(&self) -> Result<Vec<SessionSkill>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare("SELECT session_id, name, created_at FROM session_skills")?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(SessionSkill {
                        session_id: r.get(0)?,
                        name: r.get(1)?,
                        created_at: r.get(2)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn remove_session_skill(&self, session_id: &str, name: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM session_skills WHERE session_id = ?1 AND name = ?2",
            params![session_id, name],
        )?;
        Ok(())
    }

    pub fn get_session(&self, id: &str) -> Result<Option<Session>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row(&format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1"), params![id], session_from_row)
                .optional()?)
        })
    }

    // ------------ folders ------------

    /// Every folder, ordered by name so the sidebar section reads like a
    /// filing cabinet. `COLLATE NOCASE` keeps "archive" and "Archive"
    /// adjacent instead of splitting on ASCII case.
    pub fn list_folders(&self) -> Result<Vec<Folder>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, created_at, updated_at
                 FROM folders ORDER BY name COLLATE NOCASE ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(Folder {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        created_at: r.get(2)?,
                        updated_at: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Names are not unique — two folders may share one. Enforcing
    /// uniqueness would mean rejecting the drag mid-gesture, and the user
    /// already sees both rows in the sidebar if they do it by accident.
    pub fn create_folder(&self, name: &str) -> Result<Folder> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO folders (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
            params![id, name, now],
        )?;
        Ok(Folder {
            id,
            name: name.to_string(),
            created_at: now,
            updated_at: now,
        })
    }

    pub fn rename_folder(&self, id: &str, name: &str) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![name, now, id],
        )?;
        Ok(())
    }

    /// Drop the folder. Member chats survive — `sessions.folder_id` is
    /// ON DELETE SET NULL, so they fall back into the date-grouped list.
    pub fn delete_folder(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ------------ messages ------------

    pub fn list_messages(&self, session_id: &str) -> Result<Vec<Message>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, session_id, role, content, thinking, attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at
                 FROM messages WHERE session_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )?;
            let rows = stmt
                .query_map(params![session_id], |r| {
                    Ok(Message {
                        id: r.get(0)?,
                        session_id: r.get(1)?,
                        role: r.get(2)?,
                        content: r.get(3)?,
                        thinking: r.get(4)?,
                        attachments_json: r.get(5)?,
                        metrics_json: r.get(6)?,
                        tool_calls_json: r.get(7)?,
                        compacted_at: r.get(8)?,
                        created_at: r.get(9)?,
                        import_group: r.get(10)?,
                        import_hidden: r.get(11)?,
                        pinned_at: r.get(12)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// One message's `attachments_json`, or `None` when it has none or isn't
    /// in `session_id` (scoped like `update_message`).
    pub fn message_attachments(&self, id: &str, session_id: &str) -> Result<Option<String>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row(
                    "SELECT attachments_json FROM messages WHERE id = ?1 AND session_id = ?2",
                    params![id, session_id],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten())
        })
    }

    /// Per-session message counts in one indexed pass — `SELECT session_id,
    /// COUNT(*) ... GROUP BY session_id`, covered by `idx_messages_session`.
    /// Lets the frontend's startup empty-session cull learn which chats are
    /// empty without loading every session's full transcript (with inlined
    /// attachments) over IPC. Sessions with zero messages don't appear in the
    /// map (GROUP BY emits only sessions that have rows), so a missing key
    /// means count 0.
    pub fn session_message_counts(&self) -> Result<std::collections::HashMap<String, i64>> {
        self.with_read(|conn| {
            let mut stmt =
                conn.prepare("SELECT session_id, COUNT(*) FROM messages GROUP BY session_id")?;
            let map = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
                .collect::<Result<std::collections::HashMap<String, i64>, _>>()?;
            Ok(map)
        })
    }

    /// Messages from chats other than `exclude_session` that contain any of
    /// `terms`, for the model's `search_chats` tool: those with the most of
    /// the terms first, then the newest. The rows [`Self::search_messages`]
    /// searches — the user's and the model's turns, in chats that aren't
    /// archived, imports' hidden turns left out — matched against the
    /// displayed text too, so a term found only inside an inlined attachment
    /// or fetched page doesn't count.
    pub fn search_chats(&self, terms: &[String], exclude_session: &str, limit: usize) -> Result<Vec<ChatHit>> {
        let terms: Vec<String> = terms.iter().filter(|t| !t.is_empty()).map(|t| fold_case(t)).collect();
        if terms.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        // Materialized, so each message is looked through once, not for the
        // filter and the order both.
        let words: Vec<String> = (0..terms.len()).map(|i| format!("?{}", i + 2)).collect();
        let sql = format!(
            "WITH found AS MATERIALIZED (
                 SELECT m.rowid AS id, words_shown(m.role, m.content, {}) AS words
                   FROM messages m
                   JOIN sessions s ON s.id = m.session_id
                  WHERE s.archived_at IS NULL
                    AND m.session_id <> ?1
                    AND m.import_hidden = 0
                    AND m.role IN ('user', 'assistant'))
             SELECT m.session_id, s.title, m.role, m.content, m.created_at
               FROM found
               JOIN messages m ON m.rowid = found.id
               JOIN sessions s ON s.id = m.session_id
              WHERE found.words > 0
              ORDER BY found.words DESC, m.created_at DESC
              LIMIT {}",
            words.join(", "),
            limit
        );
        let values = std::iter::once(exclude_session).chain(terms.iter().map(String::as_str));
        let rows = self.with_read(|conn| {
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(values), |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;

        Ok(rows
            .into_iter()
            .filter_map(|(session_id, session_title, role, content, created_at)| {
                let shown = shown_text(&role, &content);
                let excerpt = terms.iter().find_map(|t| snippet_around(shown, t, 120, 400))?;
                Some(ChatHit { session_id, session_title, role, created_at, excerpt })
            })
            .collect())
    }

    /// Full-text-ish search across every live chat transcript, backing the
    /// Cmd-K palette's message results. Substring match, newest first.
    ///
    /// Scoped deliberately:
    ///   - archived chats are skipped, matching the palette's title search
    ///   - `system` rows are skipped — they're UI notices, not conversation
    ///   - hidden imported rows are skipped for the same reason the in-chat
    ///     finder skips them: they live inside a collapsed card, so a hit
    ///     there scrolls nowhere
    ///
    /// Matched against the *displayed* text, not the stored `content`, which
    /// for user turns still carries the inlined attachment / fetched-page
    /// bodies the bubble hides, so a result always highlights something once
    /// the user jumps to it. Case is ignored in every script
    /// ([`fold_case`]), which SQLite's `LIKE` does for ASCII only.
    pub fn search_messages(&self, query: &str, limit: usize) -> Result<Vec<MessageHit>> {
        let needle = query.trim();
        if needle.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let rows = self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT m.id, m.session_id, m.role, m.content, m.created_at, s.title
                 FROM messages m
                 JOIN sessions s ON s.id = m.session_id
                 WHERE s.archived_at IS NULL
                   AND m.import_hidden = 0
                   AND m.role IN ('user', 'assistant')
                   AND words_shown(m.role, m.content, ?1) > 0
                 ORDER BY m.created_at DESC
                 LIMIT ?2",
            )?;
            let rows = stmt
                .query_map(params![fold_case(needle), limit as i64], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })?;

        let mut out = Vec::with_capacity(rows.len());
        for (message_id, session_id, role, content, created_at, session_title) in rows {
            let Some(snippet) = build_snippet(shown_text(&role, &content), needle) else {
                continue;
            };
            out.push(MessageHit {
                message_id,
                session_id,
                session_title,
                snippet,
                created_at,
            });
        }
        Ok(out)
    }

    /// Byte + row totals for the Settings -> Data storage tile.
    ///
    /// Two different notions of "size" live here on purpose:
    ///
    ///   - `db_bytes` / `wal_bytes` are what the filesystem reports. This is
    ///     what the user's disk actually gives up, and it never shrinks on
    ///     delete — SQLite recycles freed pages instead of truncating.
    ///   - The `*_bytes` buckets are *logical* sizes: the length of the text
    ///     we store, ignoring page overhead, indexes, and slack. They're
    ///     comparable to each other but always add up to less than the file.
    ///
    /// `LENGTH(CAST(x AS BLOB))` rather than plain `LENGTH(x)`: on a TEXT
    /// value the latter counts characters, so any non-ASCII transcript would
    /// under-report. The CAST forces the octet count.
    pub fn storage_stats(&self) -> Result<StorageStats> {
        let file_len = |p: std::path::PathBuf| -> u64 {
            std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
        };
        let path = self.path.read().clone();
        let db_bytes = file_len(path.clone());
        // WAL mode keeps two sidecars next to the database. The -wal in
        // particular can hold tens of MB between checkpoints, so leaving it
        // out would under-report what the folder costs.
        let sidecar = |suffix: &str| {
            let mut name = path.as_os_str().to_os_string();
            name.push(suffix);
            file_len(std::path::PathBuf::from(name))
        };
        let wal_bytes = sidecar("-wal") + sidecar("-shm");

        self.with_read(|conn| {
            let scalar = |sql: &str| -> Result<i64> {
                Ok(conn.query_row(sql, [], |r| r.get::<_, i64>(0))?)
            };
            Ok(StorageStats {
                db_path: path.display().to_string(),
                db_bytes,
                wal_bytes,

                sessions: scalar("SELECT COUNT(*) FROM sessions")?,
                messages: scalar("SELECT COUNT(*) FROM messages")?,
                spaces: scalar("SELECT COUNT(*) FROM spaces")?,
                space_files: scalar("SELECT COUNT(*) FROM space_files")?,
                snippets: scalar("SELECT COUNT(*) FROM snippets")?,
                mcp_servers: scalar("SELECT COUNT(*) FROM mcp_servers")?,
                library_items: scalar("SELECT COUNT(*) FROM library_items")?,
                documents: scalar("SELECT COUNT(*) FROM documents")?,

                // The transcript as stored: the reply text plus its reasoning,
                // tool-call records (results included) and per-turn metrics.
                message_bytes: scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))
                                       + LENGTH(CAST(COALESCE(thinking, '') AS BLOB))
                                       + LENGTH(CAST(COALESCE(tool_calls_json, '') AS BLOB))
                                       + LENGTH(CAST(COALESCE(metrics_json, '') AS BLOB))), 0)
                     FROM messages",
                )?,
                // Attachments are inlined as base64 into the owning row —
                // there's no separate file store — so they're the bucket
                // that actually grows the database.
                attachment_bytes: scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(attachments_json AS BLOB))), 0) FROM messages",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(attachments_json AS BLOB))), 0) FROM snippets",
                )?,
                space_bytes: scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) FROM space_files",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) FROM space_memories",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(description AS BLOB))
                                       + LENGTH(CAST(instructions AS BLOB))), 0) FROM spaces",
                )?,
                library_bytes: scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) FROM library_items",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB))
                                       + COALESCE(LENGTH(embedding), 0)), 0) FROM rag_chunks",
                )?,
                document_bytes: scalar("SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) FROM documents")?
                    + scalar("SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) FROM document_versions")?,
                // Everything else worth counting: prompt text, settings, and
                // the per-chat metadata. Deliberately not exhaustive over
                // every column — this is a rough "and the rest" figure, so a
                // future column that goes unlisted only nudges it slightly.
                other_bytes: scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(title AS BLOB))
                                       + LENGTH(CAST(prompt AS BLOB))), 0) FROM snippets",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(key AS BLOB))
                                       + LENGTH(CAST(value AS BLOB))), 0) FROM settings",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) FROM snippet_variables",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) FROM snippet_fill_values",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) FROM global_memories",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(name AS BLOB))
                                       + LENGTH(CAST(COALESCE(url, '') AS BLOB))
                                       + LENGTH(CAST(COALESCE(headers_json, '') AS BLOB))), 0)
                     FROM mcp_servers",
                )? + scalar(
                    "SELECT COALESCE(SUM(LENGTH(CAST(title AS BLOB))
                                       + LENGTH(CAST(COALESCE(system_prompt, '') AS BLOB))
                                       + LENGTH(CAST(COALESCE(params_json, '') AS BLOB))), 0)
                     FROM sessions",
                )?,
            })
        })
    }

    pub fn append_message(
        &self,
        session_id: &str,
        role: &str,
        content: &str,
        attachments_json: Option<&str>,
    ) -> Result<Message> {
        self.append_message_replacing(session_id, role, content, attachments_json, &[])
    }

    /// `append_message`, deleting the session's messages in `replaces` in the
    /// same transaction: an edited prompt takes the place of the old one and
    /// of everything after it, or, if the write fails, of nothing.
    pub fn append_message_replacing(
        &self,
        session_id: &str,
        role: &str,
        content: &str,
        attachments_json: Option<&str>,
        replaces: &[String],
    ) -> Result<Message> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let created_at;
        {
            // Insert the message and bump the session's sort timestamp in ONE
            // transaction: a single lock acquisition + a single WAL commit
            // rather than two (the old shape dropped the lock, then
            // `touch_session` reacquired it for a separate implicit commit).
            // Also tightens crash atomicity — a message can't land with its
            // session's updated_at left un-bumped.
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            created_at = now.max(after_newest(&tx, session_id)?);
            tx.execute(
                "INSERT INTO messages (id, session_id, role, content, thinking, attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at)
                 VALUES (?1, ?2, ?3, ?4, NULL, ?5, NULL, NULL, NULL, ?6, NULL, 0, NULL)",
                params![id, session_id, role, content, attachments_json, created_at],
            )?;
            for old in replaces {
                tx.execute(
                    "DELETE FROM messages WHERE id = ?1 AND session_id = ?2",
                    params![old, session_id],
                )?;
            }
            tx.execute(
                "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
                params![now, session_id],
            )?;
            tx.commit()?;
        }
        Ok(Message {
            id,
            session_id: session_id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            thinking: None,
            attachments_json: attachments_json.map(|s| s.to_string()),
            metrics_json: None,
            tool_calls_json: None,
            compacted_at: None,
            created_at,
            import_group: None,
            import_hidden: false,
            pinned_at: None,
        })
    }

    /// Insert a batch of imported messages as one unit. Every row shares a
    /// freshly-generated `import_group` so the UI renders the batch as a
    /// single collapsible card and can delete it as a unit; `hidden`
    /// controls whether that card sits inline in the transcript or stays
    /// folded away — the content reaches the model either way. `created_at`
    /// steps forward one ms per row so ordering inside a single import is
    /// stable. Returns the inserted rows (with ids + timestamps) so the
    /// caller can splice them straight into the in-memory transcript.
    pub fn import_messages(
        &self,
        session_id: &str,
        items: &[(String, String)],
        hidden: bool,
    ) -> Result<Vec<Message>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let group = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let mut out = Vec::with_capacity(items.len());
        {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            let base = now.max(after_newest(&tx, session_id)?);
            {
                let mut stmt = tx.prepare(
                    "INSERT INTO messages (id, session_id, role, content, thinking, attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at)
                     VALUES (?1, ?2, ?3, ?4, NULL, NULL, NULL, NULL, NULL, ?5, ?6, ?7, NULL)",
                )?;
                for (i, (role, content)) in items.iter().enumerate() {
                    let id = Uuid::new_v4().to_string();
                    let created_at = base + i as i64;
                    stmt.execute(params![id, session_id, role, content, created_at, group, hidden])?;
                    out.push(Message {
                        id,
                        session_id: session_id.to_string(),
                        role: role.clone(),
                        content: content.clone(),
                        thinking: None,
                        attachments_json: None,
                        metrics_json: None,
                        tool_calls_json: None,
                        compacted_at: None,
                        created_at,
                        import_group: Some(group.clone()),
                        import_hidden: hidden,
                        pinned_at: None,
                    });
                }
            }
            // Bump the session's sort timestamp in the same transaction so the
            // import is one commit, not two (matches append_message).
            tx.execute(
                "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
                params![now, session_id],
            )?;
            tx.commit()?;
        }
        Ok(out)
    }

    /// Delete every message belonging to one import batch. Scoped by
    /// `session_id` for the same defense-in-depth reason `delete_message`
    /// is. The 0-row case is silently accepted (the batch may already be
    /// gone).
    pub fn delete_import_group(&self, session_id: &str, group: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM messages WHERE session_id = ?1 AND import_group = ?2",
            params![session_id, group],
        )?;
        Ok(())
    }

    /// Mark a batch of messages as compacted — sets `compacted_at = now`
    /// on every row whose id is in `ids` AND that belongs to
    /// `session_id`. The session filter is defensive (matches
    /// `delete_message` / `update_message`) so a leaked id can't reach
    /// across sessions. Rows that are already compacted have their
    /// timestamp left alone, since the divider should track the FIRST
    /// time a message left the model's context, not the most recent
    /// re-compaction.
    pub fn mark_messages_compacted(
        &self,
        session_id: &str,
        ids: &[String],
    ) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let now = Utc::now().timestamp_millis();
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "UPDATE messages SET compacted_at = ?1
                 WHERE id = ?2 AND session_id = ?3 AND compacted_at IS NULL",
            )?;
            for id in ids {
                stmt.execute(params![now, id, session_id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Pin or unpin a single message — sets `pinned_at` to now, or clears
    /// it. Scoped by `session_id` like the other single-message writes so a
    /// leaked id can't reach across sessions. Deliberately leaves the
    /// session's `updated_at` alone: pinning a response is a bookmark, not
    /// activity worth reshuffling the sidebar for.
    pub fn pin_message(&self, id: &str, session_id: &str, pinned: bool) -> Result<()> {
        let conn = self.conn.lock();
        let pinned_at: Option<i64> = if pinned {
            Some(Utc::now().timestamp_millis())
        } else {
            None
        };
        conn.execute(
            "UPDATE messages SET pinned_at = ?1 WHERE id = ?2 AND session_id = ?3",
            params![pinned_at, id, session_id],
        )?;
        Ok(())
    }

    /// Delete a single message. Scoped by `session_id` for the same
    /// defense-in-depth reason `update_message` is: a leaked or
    /// confused message id can't reach across sessions to delete an
    /// arbitrary row. The 0-row case is silently accepted — callers
    /// treat a miss as benign (the row may already be gone).
    pub fn delete_message(&self, id: &str, session_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM messages WHERE id = ?1 AND session_id = ?2",
            params![id, session_id],
        )?;
        Ok(())
    }

    /// Delete every message in a session in a single statement — the atomic
    /// backing for the `/clear` command, replacing a per-message
    /// `delete_message` IPC loop. A lone `DELETE` is itself atomic, so a
    /// mid-clear failure can't leave the chat half-emptied. The 0-row case
    /// is silently accepted (an already-empty chat).
    pub fn clear_session_messages(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM messages WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_message(
        &self,
        id: &str,
        session_id: &str,
        content: &str,
        thinking: Option<&str>,
        metrics_json: Option<&str>,
        tool_calls_json: Option<&str>,
        attachments_json: Option<&str>,
    ) -> Result<()> {
        // Scope by session_id so a renderer that ever gets confused — or a
        // compromised one calling commands directly with a leaked message id
        // — can't reach across sessions to mutate arbitrary messages. The
        // 0-row case is silently accepted because callers should treat a
        // miss as benign (the row may legitimately have been deleted under
        // them while the update was in flight).
        //
        // `tool_calls_json` is `COALESCE`'d the same way `metrics_json` is —
        // passing `None` preserves whatever's already on the row, so the
        // chat path can update content+thinking on the streaming flush
        // without clobbering tool-call records that were saved on a
        // separate write. `attachments_json` follows the same pattern so
        // tools that produce attachments (e.g. the built-in `pdf` tool)
        // can append them onto the assistant message without the next
        // streaming flush clobbering them back to NULL.
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE messages
             SET content = ?1,
                 thinking = ?2,
                 metrics_json = COALESCE(?3, metrics_json),
                 tool_calls_json = COALESCE(?4, tool_calls_json),
                 attachments_json = COALESCE(?5, attachments_json)
             WHERE id = ?6 AND session_id = ?7",
            params![content, thinking, metrics_json, tool_calls_json, attachments_json, id, session_id],
        )?;
        Ok(())
    }

    // ------------ settings ------------

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Fetch a single setting by key. Returns `None` when the row is
    /// missing so callers can apply their own default rather than guess
    /// from an empty string. Used by chat_stream to gate built-in tools
    /// (e.g. `calculate_tool_enabled`) without paying for the full
    /// `all_settings` scan on every turn.
    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        self.with_read(|conn| {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(Into::into)
        })
    }

    pub fn all_settings(&self) -> Result<Vec<(String, String)>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    // ------------ spaces ------------

    pub fn list_spaces(&self) -> Result<Vec<Space>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, description, instructions,
                        default_provider, default_model, default_params_json,
                        memory_enabled, created_at, updated_at, retrieval_mode, image_scaling_json,
                        default_agent_id
                 FROM spaces ORDER BY updated_at DESC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(Space {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        description: r.get(2)?,
                        instructions: r.get(3)?,
                        default_provider: r.get(4)?,
                        default_model: r.get(5)?,
                        default_params_json: r.get(6)?,
                        memory_enabled: r.get::<_, i64>(7)? != 0,
                        retrieval_mode: r.get(10)?,
                        image_scaling_json: r.get(11)?,
                        default_agent_id: r.get(12)?,
                        created_at: r.get(8)?,
                        updated_at: r.get(9)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_space(&self, id: &str) -> Result<Option<Space>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, description, instructions,
                        default_provider, default_model, default_params_json,
                        memory_enabled, created_at, updated_at, retrieval_mode, image_scaling_json,
                        default_agent_id
                 FROM spaces WHERE id = ?1",
            )?;
            let mut rows = stmt.query(params![id])?;
            if let Some(r) = rows.next()? {
                Ok(Some(Space {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    instructions: r.get(3)?,
                    default_provider: r.get(4)?,
                    default_model: r.get(5)?,
                    default_params_json: r.get(6)?,
                    memory_enabled: r.get::<_, i64>(7)? != 0,
                    retrieval_mode: r.get(10)?,
                    image_scaling_json: r.get(11)?,
                    default_agent_id: r.get(12)?,
                    created_at: r.get(8)?,
                    updated_at: r.get(9)?,
                }))
            } else {
                Ok(None)
            }
        })
    }

    pub fn create_space(
        &self,
        name: &str,
        description: &str,
        instructions: &str,
    ) -> Result<Space> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO spaces (id, name, description, instructions, memory_enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)",
            params![id, name, description, instructions, now],
        )?;
        Ok(Space {
            id,
            name: name.to_string(),
            description: description.to_string(),
            instructions: instructions.to_string(),
            default_provider: None,
            default_model: None,
            default_params_json: None,
            memory_enabled: true,
            retrieval_mode: default_retrieval_mode(),
            image_scaling_json: None,
            default_agent_id: None,
            created_at: now,
            updated_at: now,
        })
    }

    // 9 args matches the shape of the `spaces` table's editable columns
    // 1:1; refactoring to an args struct would only shift the noise to
    // the call site (commands.rs already deserialises into `UpdateSpaceArgs`
    // and then explodes it here). Suppressed rather than restructured.
    #[allow(clippy::too_many_arguments)]
    pub fn update_space(
        &self,
        id: &str,
        name: &str,
        description: &str,
        instructions: &str,
        default_provider: Option<&str>,
        default_model: Option<&str>,
        default_params_json: Option<&str>,
        memory_enabled: Option<bool>,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        // memory_enabled is optional so older callers (and the snippets-style
        // partial updates from the frontend) don't have to thread it through —
        // None means "leave the existing value alone".
        conn.execute(
            "UPDATE spaces SET name = ?1, description = ?2, instructions = ?3,
                               default_provider = ?4, default_model = ?5,
                               default_params_json = ?6,
                               memory_enabled = COALESCE(?7, memory_enabled),
                               updated_at = ?8
             WHERE id = ?9",
            params![
                name,
                description,
                instructions,
                default_provider,
                default_model,
                default_params_json,
                memory_enabled.map(|b| if b { 1_i64 } else { 0_i64 }),
                now,
                id,
            ],
        )?;
        Ok(())
    }

    pub fn delete_space(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM spaces WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Start new chats in the Space as `agent_id`, or as no agent with
    /// `None`. The caller checks the id names an agent.
    pub fn set_space_default_agent(&self, id: &str, agent_id: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE spaces SET default_agent_id = ?1 WHERE id = ?2",
            params![agent_id, id],
        )?;
        Ok(())
    }

    // ------------ agents ------------

    /// Every saved agent, by name.
    pub fn list_agents(&self) -> Result<Vec<Agent>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!("{AGENT_SELECT} ORDER BY name COLLATE NOCASE, created_at"))?;
            let rows = stmt.query_map([], agent_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_agent(&self, id: &str) -> Result<Option<Agent>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row(&format!("{AGENT_SELECT} WHERE id = ?1"), params![id], agent_from_row)
                .optional()?)
        })
    }

    /// Save a new agent from `a`; its id and timestamps are made here.
    pub fn create_agent(&self, a: &AgentFields) -> Result<Agent> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO agents (id, name, icon, instructions, provider, model, params_json,
                                 tools_json, max_rounds, created_at, updated_at, description,
                                 delegatable, tone_id, starters_json, memory, skills_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                id,
                a.name,
                a.icon,
                a.instructions,
                a.provider,
                a.model,
                a.params_json,
                a.tools_json,
                a.max_rounds,
                now,
                a.description,
                a.delegatable,
                a.tone_id,
                a.starters_json,
                a.memory,
                a.skills_json
            ],
        )?;
        Ok(Agent {
            id,
            name: a.name.clone(),
            icon: a.icon.clone(),
            instructions: a.instructions.clone(),
            provider: a.provider.clone(),
            model: a.model.clone(),
            params_json: a.params_json.clone(),
            tools_json: a.tools_json.clone(),
            max_rounds: a.max_rounds,
            description: a.description.clone(),
            delegatable: a.delegatable,
            tone_id: a.tone_id.clone(),
            starters_json: a.starters_json.clone(),
            workspace_root: None,
            memory: a.memory,
            skills_json: a.skills_json.clone(),
            created_at: now,
            updated_at: now,
        })
    }

    /// Replace agent `id`'s fields with `a`. `false` when there's no such
    /// agent.
    pub fn update_agent(&self, id: &str, a: &AgentFields) -> Result<bool> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        let changed = conn.execute(
            "UPDATE agents SET name = ?1, icon = ?2, instructions = ?3, provider = ?4, model = ?5,
                               params_json = ?6, tools_json = ?7, max_rounds = ?8, updated_at = ?9,
                               description = ?11, delegatable = ?12, tone_id = ?13,
                               starters_json = ?14, memory = ?15, skills_json = ?16
             WHERE id = ?10",
            params![
                a.name,
                a.icon,
                a.instructions,
                a.provider,
                a.model,
                a.params_json,
                a.tools_json,
                a.max_rounds,
                now,
                id,
                a.description,
                a.delegatable,
                a.tone_id,
                a.starters_json,
                a.memory,
                a.skills_json
            ],
        )?;
        Ok(changed > 0)
    }

    /// Set or clear agent `id`'s folder. Only `claim_agent_workspace` and
    /// `clear_agent_workspace` call this — the folder never comes from the
    /// renderer's fields. `false` when there's no such agent.
    pub fn set_agent_workspace_root(&self, id: &str, root: Option<&str>) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn.execute("UPDATE agents SET workspace_root = ?1 WHERE id = ?2", params![root, id])?;
        Ok(changed > 0)
    }

    /// How many chats and Spaces name each agent (saved or built-in) — for
    /// its card, and what deleting it would touch.
    pub fn agent_usage(&self) -> Result<Vec<AgentUsage>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT agent_id, SUM(chats), SUM(spaces) FROM (
                    SELECT agent_id, COUNT(*) AS chats, 0 AS spaces FROM sessions
                     WHERE agent_id IS NOT NULL GROUP BY agent_id
                    UNION ALL
                    SELECT default_agent_id, 0, COUNT(*) FROM spaces
                     WHERE default_agent_id IS NOT NULL GROUP BY default_agent_id
                 ) GROUP BY agent_id",
            )?;
            let rows = stmt
                .query_map([], |r| Ok(AgentUsage { agent_id: r.get(0)?, chats: r.get(1)?, spaces: r.get(2)? }))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Delete agent `id`. The chats and Spaces that named it go back to no
    /// agent, as a foreign key's `ON DELETE SET NULL` would have done, and
    /// it leaves the tool lists of the agents that could delegate to it.
    pub fn delete_agent(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute("UPDATE sessions SET agent_id = NULL WHERE agent_id = ?1", params![id])?;
        tx.execute("UPDATE spaces SET default_agent_id = NULL WHERE default_agent_id = ?1", params![id])?;
        tx.execute("DELETE FROM agents WHERE id = ?1", params![id])?;
        let entry = format!("agent:{id}");
        let lists: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT id, tools_json FROM agents WHERE tools_json IS NOT NULL")?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (other, json) in lists {
            // A list that doesn't parse stays as it is: it already reads as
            // "no tools" (`agent::Policy`).
            let Ok(ids) = serde_json::from_str::<Vec<String>>(&json) else { continue };
            if ids.contains(&entry) {
                let kept: Vec<&String> = ids.iter().filter(|i| **i != entry).collect();
                tx.execute(
                    "UPDATE agents SET tools_json = ?1 WHERE id = ?2",
                    params![serde_json::to_string(&kept)?, other],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    // ------------ space files ------------

    pub fn list_space_files(&self, space_id: &str) -> Result<Vec<SpaceFile>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, space_id, name, mime, kind, data, size, position, created_at, enabled
                 FROM space_files WHERE space_id = ?1 ORDER BY position ASC",
            )?;
            let rows = stmt
                .query_map(params![space_id], |r| {
                    Ok(SpaceFile {
                        id: r.get(0)?,
                        space_id: r.get(1)?,
                        name: r.get(2)?,
                        mime: r.get(3)?,
                        kind: r.get(4)?,
                        data: r.get(5)?,
                        size: r.get(6)?,
                        position: r.get(7)?,
                        enabled: r.get::<_, i64>(9)? != 0,
                        created_at: r.get(8)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    // Same rationale as `update_space`: column-shaped, single caller
    // (`commands::add_space_file`) that already has an `AddSpaceFileArgs`
    // struct on the other side of the IPC boundary.
    #[allow(clippy::too_many_arguments)]
    pub fn add_space_file(
        &self,
        space_id: &str,
        name: &str,
        mime: &str,
        kind: &str,
        data: &str,
        size: i64,
        position: i32,
    ) -> Result<SpaceFile> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let mut conn = self.conn.lock();
        // Row and retrieval chunks in one transaction, so a text source is
        // keyword-searchable the moment it exists.
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO space_files (id, space_id, name, mime, kind, data, size, position, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![id, space_id, name, mime, kind, data, size, position, now],
        )?;
        if kind == "text" {
            library::replace_chunks(&tx, library::DOC_SPACE_FILE, &id, data)?;
        }
        tx.commit()?;
        Ok(SpaceFile {
            id,
            space_id: space_id.to_string(),
            name: name.to_string(),
            mime: mime.to_string(),
            kind: kind.to_string(),
            data: data.to_string(),
            size,
            position,
            enabled: true,
            created_at: now,
        })
    }

    /// Switch one of a Space's own uploads in or out of its chats' context
    /// without removing it.
    pub fn set_space_file_enabled(&self, file_id: &str, enabled: bool) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE space_files SET enabled = ?1 WHERE id = ?2",
            params![enabled as i64, file_id],
        )?;
        Ok(())
    }

    /// Set how a Space's sources reach the model (`auto` / `full` /
    /// `retrieval`). Validated by the caller.
    pub fn set_space_retrieval_mode(&self, id: &str, mode: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE spaces SET retrieval_mode = ?1 WHERE id = ?2",
            params![mode, id],
        )?;
        Ok(())
    }

    /// Set a chat's own retrieval mode, or `None` to inherit its Space's.
    /// Leaves `updated_at` alone, like the label: it's a setting, not
    /// activity.
    pub fn set_session_retrieval_mode(&self, id: &str, mode: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET retrieval_mode = ?1 WHERE id = ?2",
            params![mode, id],
        )?;
        Ok(())
    }

    /// Set a Space's image scaling, or `None` to inherit the app's.
    /// Validated by the caller.
    pub fn set_space_image_scaling(&self, id: &str, json: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE spaces SET image_scaling_json = ?1 WHERE id = ?2",
            params![json, id],
        )?;
        Ok(())
    }

    /// Set a chat's own image scaling, or `None` to inherit. Leaves
    /// `updated_at` alone, like the retrieval mode.
    pub fn set_session_image_scaling(&self, id: &str, json: Option<&str>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET image_scaling_json = ?1 WHERE id = ?2",
            params![json, id],
        )?;
        Ok(())
    }

    pub fn remove_space_file(&self, file_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM space_files WHERE id = ?1", params![file_id])?;
        Ok(())
    }

    // ------------ space memories ------------

    pub fn list_space_memories(&self, space_id: &str) -> Result<Vec<SpaceMemory>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, space_id, content, source_session_id, source_message_id,
                        created_at, updated_at
                 FROM space_memories WHERE space_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )?;
            let rows = stmt
                .query_map(params![space_id], |r| {
                    Ok(SpaceMemory {
                        id: r.get(0)?,
                        space_id: r.get(1)?,
                        content: r.get(2)?,
                        source_session_id: r.get(3)?,
                        source_message_id: r.get(4)?,
                        created_at: r.get(5)?,
                        updated_at: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// `restore` puts back a memory that was removed (the Undo on a
    /// "Removed memory" toast) under its old id and creation time, so it
    /// returns to its place in the list, and in the newest-first window the
    /// prompt takes, rather than coming back as the newest fact.
    pub fn add_space_memory(
        &self,
        space_id: &str,
        content: &str,
        source_session_id: Option<&str>,
        source_message_id: Option<&str>,
        restore: Option<(&str, i64)>,
    ) -> Result<SpaceMemory> {
        let now = Utc::now().timestamp_millis();
        let (id, created_at) = match restore {
            Some((id, created_at)) => (id.to_string(), created_at),
            None => (Uuid::new_v4().to_string(), now),
        };
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO space_memories (id, space_id, content, source_session_id,
                                          source_message_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, space_id, content, source_session_id, source_message_id, created_at, now],
        )?;
        Ok(SpaceMemory {
            id,
            space_id: space_id.to_string(),
            content: content.to_string(),
            source_session_id: source_session_id.map(|s| s.to_string()),
            source_message_id: source_message_id.map(|s| s.to_string()),
            created_at,
            updated_at: now,
        })
    }

    /// `false` when no memory in `space_id` has `id` (it was deleted first).
    pub fn update_space_memory(&self, id: &str, space_id: &str, content: &str) -> Result<bool> {
        // Scope by space_id — see the comment on `update_message` for the
        // same defense-in-depth rationale.
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        let changed = conn.execute(
            "UPDATE space_memories
             SET content = ?1, updated_at = ?2
             WHERE id = ?3 AND space_id = ?4",
            params![content, now, id, space_id],
        )?;
        Ok(changed > 0)
    }

    /// `false` when there was nothing to remove.
    pub fn remove_space_memory(&self, id: &str, space_id: &str) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn.execute(
            "DELETE FROM space_memories WHERE id = ?1 AND space_id = ?2",
            params![id, space_id],
        )?;
        Ok(changed > 0)
    }

    /// [`remove_space_memory`](Self::remove_space_memory) for many, in one
    /// transaction — "Clear all" made one call (and one write) per memory.
    /// Returns how many went.
    pub fn remove_space_memories(&self, ids: &[String], space_id: &str) -> Result<usize> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut removed = 0;
        {
            let mut stmt = tx.prepare("DELETE FROM space_memories WHERE id = ?1 AND space_id = ?2")?;
            for id in ids {
                removed += stmt.execute(params![id, space_id])?;
            }
        }
        tx.commit()?;
        Ok(removed)
    }

    /// Read every memory across every space — used by the export path.
    pub fn all_space_memories(&self) -> Result<Vec<SpaceMemory>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, space_id, content, source_session_id, source_message_id,
                        created_at, updated_at
                 FROM space_memories ORDER BY space_id, created_at, rowid",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(SpaceMemory {
                        id: r.get(0)?,
                        space_id: r.get(1)?,
                        content: r.get(2)?,
                        source_session_id: r.get(3)?,
                        source_message_id: r.get(4)?,
                        created_at: r.get(5)?,
                        updated_at: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    // ------------ global memories ------------

    pub fn list_global_memories(&self) -> Result<Vec<GlobalMemory>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, content, source_session_id, source_message_id,
                        created_at, updated_at
                 FROM global_memories ORDER BY created_at ASC, rowid ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(GlobalMemory {
                        id: r.get(0)?,
                        content: r.get(1)?,
                        source_session_id: r.get(2)?,
                        source_message_id: r.get(3)?,
                        created_at: r.get(4)?,
                        updated_at: r.get(5)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// `restore` as in [`add_space_memory`](Self::add_space_memory).
    pub fn add_global_memory(
        &self,
        content: &str,
        source_session_id: Option<&str>,
        source_message_id: Option<&str>,
        restore: Option<(&str, i64)>,
    ) -> Result<GlobalMemory> {
        let now = Utc::now().timestamp_millis();
        let (id, created_at) = match restore {
            Some((id, created_at)) => (id.to_string(), created_at),
            None => (Uuid::new_v4().to_string(), now),
        };
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO global_memories (id, content, source_session_id,
                                          source_message_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, content, source_session_id, source_message_id, created_at, now],
        )?;
        Ok(GlobalMemory {
            id,
            content: content.to_string(),
            source_session_id: source_session_id.map(|s| s.to_string()),
            source_message_id: source_message_id.map(|s| s.to_string()),
            created_at,
            updated_at: now,
        })
    }

    /// `false` when no memory has `id` (it was deleted first).
    pub fn update_global_memory(&self, id: &str, content: &str) -> Result<bool> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        let changed = conn.execute(
            "UPDATE global_memories SET content = ?1, updated_at = ?2 WHERE id = ?3",
            params![content, now, id],
        )?;
        Ok(changed > 0)
    }

    /// `false` when there was nothing to remove.
    pub fn remove_global_memory(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock();
        let changed = conn.execute("DELETE FROM global_memories WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    /// [`remove_global_memory`](Self::remove_global_memory) for many, in one
    /// transaction. Returns how many went.
    pub fn remove_global_memories(&self, ids: &[String]) -> Result<usize> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut removed = 0;
        {
            let mut stmt = tx.prepare("DELETE FROM global_memories WHERE id = ?1")?;
            for id in ids {
                removed += stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(removed)
    }

    // ------------ snippets ------------

    pub fn list_snippets(&self) -> Result<Vec<Snippet>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, title, prompt, attachments_json, provider, model,
                        created_at, updated_at
                 FROM snippets ORDER BY updated_at DESC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(Snippet {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        prompt: r.get(2)?,
                        attachments_json: r.get(3)?,
                        provider: r.get(4)?,
                        model: r.get(5)?,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn create_snippet(
        &self,
        title: &str,
        prompt: &str,
        attachments_json: Option<&str>,
        provider: Option<&str>,
        model: Option<&str>,
    ) -> Result<Snippet> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO snippets (id, title, prompt, attachments_json, provider, model, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![id, title, prompt, attachments_json, provider, model, now],
        )?;
        Ok(Snippet {
            id,
            title: title.to_string(),
            prompt: prompt.to_string(),
            attachments_json: attachments_json.map(|s| s.to_string()),
            provider: provider.map(|s| s.to_string()),
            model: model.map(|s| s.to_string()),
            created_at: now,
            updated_at: now,
        })
    }

    pub fn update_snippet(
        &self,
        id: &str,
        title: &str,
        prompt: &str,
        attachments_json: Option<&str>,
        provider: Option<&str>,
        model: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE snippets SET title = ?1, prompt = ?2, attachments_json = ?3,
                                 provider = ?4, model = ?5, updated_at = ?6
             WHERE id = ?7",
            params![title, prompt, attachments_json, provider, model, now, id],
        )?;
        Ok(())
    }

    pub fn delete_snippet(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM snippets WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ------------ snippet variables ------------

    pub fn list_snippet_variables(&self) -> Result<Vec<SnippetVariable>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, key, value, description, created_at, updated_at
                 FROM snippet_variables ORDER BY key ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(SnippetVariable {
                        id: r.get(0)?,
                        key: r.get(1)?,
                        value: r.get(2)?,
                        description: r.get(3)?,
                        created_at: r.get(4)?,
                        updated_at: r.get(5)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn create_snippet_variable(
        &self,
        key: &str,
        value: &str,
        description: Option<&str>,
    ) -> Result<SnippetVariable> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO snippet_variables (id, key, value, description, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, key, value, description, now],
        )?;
        Ok(SnippetVariable {
            id,
            key: key.to_string(),
            value: value.to_string(),
            description: description.map(|s| s.to_string()),
            created_at: now,
            updated_at: now,
        })
    }

    pub fn update_snippet_variable(
        &self,
        id: &str,
        key: &str,
        value: &str,
        description: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE snippet_variables
             SET key = ?1, value = ?2, description = ?3, updated_at = ?4
             WHERE id = ?5",
            params![key, value, description, now, id],
        )?;
        Ok(())
    }

    pub fn delete_snippet_variable(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM snippet_variables WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    // ------------ snippet fill values (prompt-on-use recall) ------------

    pub fn list_snippet_fill_values(
        &self,
        snippet_id: &str,
    ) -> Result<Vec<SnippetFillValue>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT snippet_id, key, value, updated_at
                 FROM snippet_fill_values WHERE snippet_id = ?1",
            )?;
            let rows = stmt
                .query_map(params![snippet_id], |r| {
                    Ok(SnippetFillValue {
                        snippet_id: r.get(0)?,
                        key: r.get(1)?,
                        value: r.get(2)?,
                        updated_at: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Every fill-value row across every snippet. Used by `snapshot()` to
    /// round-trip prompt-on-use recall through export / import; the
    /// per-snippet `list_snippet_fill_values` powers the live dialog.
    fn all_snippet_fill_values(&self) -> Result<Vec<SnippetFillValue>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT snippet_id, key, value, updated_at FROM snippet_fill_values",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(SnippetFillValue {
                        snippet_id: r.get(0)?,
                        key: r.get(1)?,
                        value: r.get(2)?,
                        updated_at: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Upsert a batch of `(key, value)` pairs for one snippet. The whole batch
    /// runs inside a single transaction so a partial write can't leave the
    /// recall row half-applied. Empty values are stored verbatim — the UI
    /// treats them as "no recall" but persisting them keeps round-trips
    /// idempotent.
    pub fn upsert_snippet_fill_values(
        &self,
        snippet_id: &str,
        values: &[(String, String)],
    ) -> Result<()> {
        let now = Utc::now().timestamp_millis();
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        for (k, v) in values {
            tx.execute(
                "INSERT INTO snippet_fill_values (snippet_id, key, value, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(snippet_id, key)
                 DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![snippet_id, k, v, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    // ------------ mcp servers ------------

    pub fn list_mcp_servers(&self) -> Result<Vec<McpServer>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, transport, url, headers_json, command, args_json, env_json,
                        auto_approve, allowed_tools_json, enabled, created_at, updated_at
                 FROM mcp_servers ORDER BY name ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(McpServer {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        transport: r
                            .get::<_, Option<String>>(2)?
                            .unwrap_or_else(default_transport),
                        url: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                        headers_json: r.get(4)?,
                        command: r.get(5)?,
                        args_json: r.get(6)?,
                        env_json: r.get(7)?,
                        auto_approve: r.get::<_, i64>(8)? != 0,
                        allowed_tools_json: r.get(9)?,
                        enabled: r.get::<_, i64>(10)? != 0,
                        created_at: r.get(11)?,
                        updated_at: r.get(12)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Upsert: create a new row when `row.id` is empty, otherwise update
    /// the existing one. The timestamps on `row` are ignored — the DB owns
    /// them. Returns the row as it now stands.
    pub fn upsert_mcp_server(&self, row: &McpServer) -> Result<McpServer> {
        let now = Utc::now().timestamp_millis();
        let conn = self.conn.lock();
        let enabled = if row.enabled { 1_i64 } else { 0_i64 };
        let auto_approve = if row.auto_approve { 1_i64 } else { 0_i64 };

        if !row.id.is_empty() {
            let affected = conn.execute(
                "UPDATE mcp_servers SET name = ?1, transport = ?2, url = ?3, headers_json = ?4,
                                         command = ?5, args_json = ?6, env_json = ?7,
                                         auto_approve = ?8, allowed_tools_json = ?9,
                                         enabled = ?10, updated_at = ?11
                 WHERE id = ?12",
                params![
                    row.name,
                    row.transport,
                    row.url,
                    row.headers_json,
                    row.command,
                    row.args_json,
                    row.env_json,
                    auto_approve,
                    row.allowed_tools_json,
                    enabled,
                    now,
                    row.id,
                ],
            )?;
            if affected == 0 {
                // The row is gone — deleted in another window, or the id
                // came from a hand-edited import. Without this check the
                // UPDATE quietly changed nothing and the SELECT below
                // failed with rusqlite's bare "Query returned no rows",
                // which is what the user saw as their save error.
                return Err(anyhow::anyhow!(
                    "MCP server `{}` no longer exists — it may have been deleted in another window. Add it again.",
                    row.name
                ));
            }
            let mut stmt = conn.prepare("SELECT created_at FROM mcp_servers WHERE id = ?1")?;
            let created_at: i64 = stmt.query_row(params![row.id], |r| r.get(0))?;
            return Ok(McpServer {
                created_at,
                updated_at: now,
                ..row.clone()
            });
        }

        let new_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO mcp_servers (id, name, transport, url, headers_json, command, args_json,
                                      env_json, auto_approve, allowed_tools_json, enabled,
                                      created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
            params![
                new_id,
                row.name,
                row.transport,
                row.url,
                row.headers_json,
                row.command,
                row.args_json,
                row.env_json,
                auto_approve,
                row.allowed_tools_json,
                enabled,
                now,
            ],
        )?;
        Ok(McpServer {
            id: new_id,
            created_at: now,
            updated_at: now,
            ..row.clone()
        })
    }

    /// Remember an "Always allow" answer from the in-chat approval prompt:
    /// append `tool` to the server's allowed list. Idempotent. Returns
    /// `false` when the server no longer exists (deleted mid-turn), which
    /// the caller treats as "nothing to remember" rather than an error.
    pub fn add_mcp_allowed_tool(&self, server_id: &str, tool: &str) -> Result<bool> {
        let conn = self.conn.lock();
        let current: Option<Option<String>> = conn
            .query_row(
                "SELECT allowed_tools_json FROM mcp_servers WHERE id = ?1",
                params![server_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(current) = current else {
            return Ok(false);
        };
        let mut list = json_string_list(current.as_deref());
        if list.iter().any(|t| t == tool) {
            return Ok(true);
        }
        list.push(tool.to_string());
        conn.execute(
            "UPDATE mcp_servers SET allowed_tools_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![
                serde_json::to_string(&list)?,
                Utc::now().timestamp_millis(),
                server_id
            ],
        )?;
        Ok(true)
    }

    pub fn delete_mcp_server(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM mcp_servers WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ------------ snapshot / wipe (Data tab) ------------
    //
    // The Data tab in Settings offers four operations: export, import,
    // archive-all, and erase. They all boil down to bulk reads or writes
    // that touch every table at once, which is why they live here rather
    // than being patched together from the per-entity helpers above.
    //
    // Export → `snapshot()` returns a `DatabaseSnapshot` that serialises
    // straight to JSON. Import → `restore_snapshot()` clears every table
    // then re-inserts in FK-safe order. Erase → `wipe_user_data()` clears
    // the user-owned tables (sessions/spaces/snippets/mcp) while leaving
    // `settings` alone; `wipe_all()` also drops `settings` for a true
    // factory reset.

    /// Read every space file across every space.
    #[cfg(test)]
    pub fn all_space_files(&self) -> Result<Vec<SpaceFile>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(ALL_SPACE_FILES_SQL)?;
            let rows = stmt.query_map([], space_file_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// The full database state as JSON — an export — written to `out`.
    /// `settings` is a key/value list — its shape is deliberately loose so
    /// future settings keys don't require a schema bump.
    ///
    /// **MCP credentials are scrubbed.** Each `mcp_servers` row's
    /// `headers_json` (HTTP) or `env_json` (stdio) carries the user's
    /// bearer tokens / API keys for that integration. A snapshot is meant to be portable (backup,
    /// support handoff, hand-edited gist) so shipping credentials in
    /// plaintext would silently leak them whenever the user shared a
    /// dump. We blank the field at export time; the user must
    /// reconfigure auth after re-importing. The import path tolerates
    /// a NULL `headers_json` already (an MCP server with no auth headers
    /// is a valid configuration), so the round-trip remains valid.
    ///
    /// Every table is read in one read transaction, pinned for this thread
    /// so the readers below use it (`with_read`): one state of the database
    /// throughout, without stopping writers — with seventeen separate reads,
    /// a session created halfway through left `messages` naming a session
    /// absent from `sessions`, and a restore dropped those as orphans. The
    /// big tables (messages, Space files, Library items — the inlined
    /// bodies) are written row by row, never all in memory: the export
    /// used to hold the whole database, and the writer lock, until it was
    /// written.
    pub fn write_snapshot(&self, out: impl std::io::Write) -> Result<()> {
        let pool = self.read_pool.read().clone();
        let conn = pool.get().context("acquire read connection")?;
        let _pinned = PinnedRead::begin(conn)?;
        let mcp_servers: Vec<McpServer> = self
            .list_mcp_servers()?
            .into_iter()
            .map(|mut s| {
                s.headers_json = None;
                // stdio servers take their API keys through the environment
                // map, so it is credentials in the same sense.
                s.env_json = None;
                // Arguments are the configuration and stay — but a password
                // in a connection URL (the reference Postgres server takes
                // `postgresql://user:pass@host/db` as its one argument) or
                // after a `--token` doesn't.
                s.args_json = s.args_json.as_deref().and_then(redact_args_json);
                // An HTTP server's URL can carry its credentials too: a token
                // as the userinfo or as a query parameter.
                s.url = redact_http_url(&s.url);
                s
            })
            .collect();
        // Workspace roots are machine-local absolute paths. They mean nothing
        // on the machine a snapshot is restored to, and carrying them would
        // let an export hand a recipient's model a directory they never
        // picked. Scrubbed for the same reason MCP credentials are, one
        // field up: a snapshot is a portable document, not a copy of this
        // installation's local state.
        let sessions: Vec<Session> = self
            .list_sessions()?
            .into_iter()
            .map(|mut s| {
                s.workspace_root = None;
                s
            })
            .collect();
        let doc = SnapshotOut {
            schema: SNAPSHOT_SCHEMA.to_string(),
            exported_at: Utc::now().timestamp_millis(),
            loach_version: env!("CARGO_PKG_VERSION").to_string(),
            data: SnapshotDataOut {
                sessions,
                folders: self.list_folders()?,
                messages: Streamed { sql: ALL_MESSAGES_SQL.to_string(), map: message_from_row },
                spaces: self.list_spaces()?,
                space_files: Streamed { sql: ALL_SPACE_FILES_SQL.to_string(), map: space_file_from_row },
                space_memories: self.all_space_memories()?,
                global_memories: self.list_global_memories()?,
                snippets: self.list_snippets()?,
                snippet_variables: self.list_snippet_variables()?,
                snippet_fill_values: self.all_snippet_fill_values()?,
                mcp_servers,
                settings: self.all_settings()?,
                library_items: Streamed {
                    sql: format!("{} ORDER BY created_at", library::ITEM_SELECT),
                    map: library::item_from_row,
                },
                library_datasets: self.list_library_datasets()?,
                space_library_sources: self.all_library_sources(library::SourceOwner::Space)?,
                session_library_sources: self.all_library_sources(library::SourceOwner::Session)?,
                session_skills: self.all_session_skills()?,
                // An agent's folder is a machine-local path, scrubbed as a
                // chat's is (above).
                agents: self
                    .list_agents()?
                    .into_iter()
                    .map(|mut a| {
                        a.workspace_root = None;
                        a
                    })
                    .collect(),
                agent_library_sources: self.all_library_sources(library::SourceOwner::Agent)?,
                // API keys aren't in the rows; they stay in this machine's
                // keyring. A URL can hold a password, as an MCP server's can.
                provider_connections: self
                    .list_provider_connections()?
                    .into_iter()
                    .map(|mut c| {
                        c.base_url = redact_http_url(&c.base_url);
                        c
                    })
                    .collect(),
                model_settings: self.list_model_settings()?,
                // Folders scrubbed as an agent's is. The run history stays
                // behind, the newest run each row carries included.
                routines: self
                    .list_routines()?
                    .into_iter()
                    .map(|mut r| {
                        r.workspace_root = None;
                        r.last_run = None;
                        r
                    })
                    .collect(),
                documents: documents::all_documents(),
            },
        };
        serde_json::to_writer_pretty(out, &doc)?;
        Ok(())
    }

    /// The export as a value, through `write_snapshot` — for tests.
    #[cfg(test)]
    pub fn snapshot(&self) -> Result<DatabaseSnapshot> {
        let mut buf = Vec::new();
        self.write_snapshot(&mut buf)?;
        Ok(serde_json::from_slice(&buf)?)
    }

    /// Replace the contents of every table with the snapshot. Returns a
    /// row-count breakdown for the UI to display ("Imported 12 chats, 145
    /// messages, …"). FK enforcement is disabled for the duration so a
    /// snapshot that's missing e.g. a referenced space_id for a session
    /// still imports; `clear_dangling_refs` then settles every such
    /// reference before the commit, the way the FK's own action would have.
    ///
    /// `PRAGMA foreign_keys = ON` is restored on every exit path — including
    /// errors mid-import — so a bad snapshot can't leave the shared
    /// connection with FK enforcement disabled.
    pub fn restore_snapshot(&self, snap: &DatabaseSnapshot) -> Result<ImportStats> {
        let mut conn = self.conn.lock();

        // PRAGMA foreign_keys cannot be toggled inside a transaction, so
        // flip it before begin and restore after commit.
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        let result = Self::restore_snapshot_locked(&mut conn, snap);
        if let Err(e) = conn.pragma_update(None, "foreign_keys", "ON") {
            tracing::error!("failed to re-enable foreign_keys after restore: {e:?}");
        }
        // The one a hand-edited or merged backup runs into; SQLite's own
        // "UNIQUE constraint failed: sessions.id" says nothing to a user.
        result.map_err(|e| match e.downcast_ref::<rusqlite::Error>().and_then(|e| e.sqlite_error_code()) {
            Some(rusqlite::ErrorCode::ConstraintViolation) => anyhow!(
                "this backup is damaged: something in it is there twice ({}). Nothing was changed",
                e.to_string().trim_start_matches("UNIQUE constraint failed: ")
            ),
            _ => e,
        })
    }

    fn restore_snapshot_locked(
        conn: &mut Connection,
        snap: &DatabaseSnapshot,
    ) -> Result<ImportStats> {
        let tx = conn.transaction()?;
        // `snippet_fill_values` is deleted ahead of `snippets` so its FK to
        // `snippets(id)` is satisfied at delete time even with FK enforcement
        // toggled back on mid-transaction. `snippet_variables` is independent.
        tx.execute_batch(
            r#"
            DELETE FROM rag_chunks;
            DELETE FROM routine_runs;
            DELETE FROM routines;
            DELETE FROM document_versions;
            DELETE FROM documents;
            DELETE FROM agent_library_sources;
            DELETE FROM agents;
            DELETE FROM session_skills;
            DELETE FROM session_library_sources;
            DELETE FROM space_library_sources;
            DELETE FROM library_dataset_items;
            DELETE FROM library_datasets;
            DELETE FROM library_items;
            DELETE FROM messages;
            DELETE FROM space_files;
            DELETE FROM space_memories;
            DELETE FROM global_memories;
            DELETE FROM sessions;
            DELETE FROM folders;
            DELETE FROM spaces;
            DELETE FROM snippet_fill_values;
            DELETE FROM snippet_variables;
            DELETE FROM snippets;
            DELETE FROM mcp_servers;
            DELETE FROM settings;
            DELETE FROM provider_connections;
            DELETE FROM model_settings;
            "#,
        )?;

        let d = &snap.data;

        // Connections ahead of the agents, whose models are kept only with
        // a provider that exists. A backup from before connections maps its
        // two URL settings onto rows, as an upgrade does; the Ollama row is
        // there either way. (`import_data_with_dialog` has already screened
        // these and kept the URL of every connection with a stored key.)
        let connections = if d.provider_connections.is_empty() {
            let setting = |key: &str| d.settings.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
            crate::providers::registry::legacy_connections(setting, Utc::now().timestamp_millis())
        } else {
            d.provider_connections.clone()
        };
        for c in &connections {
            insert_provider_connection(&tx, c)?;
        }
        ensure_ollama_connection(&tx, |_| None)?;
        let has_provider = |id: &str| -> rusqlite::Result<bool> {
            tx.query_row("SELECT EXISTS(SELECT 1 FROM provider_connections WHERE id = ?1)", [id], |r| r.get(0))
        };

        // Model settings through the save's own screen: a row it would
        // refuse (a malformed id, parameters of the wrong type) is left out,
        // and one with nothing in it isn't stored. A connection the backup
        // doesn't carry keeps its rows, as it keeps the chats naming it.
        for m in &d.model_settings {
            match screen_model_settings(&m.provider_id, &m.model_id, m.system_prompt.as_deref(), m.params_json.as_deref()) {
                Ok(Some((system_prompt, params_json))) => {
                    insert_model_settings(&tx, &ModelSettings { system_prompt, params_json, ..m.clone() })?;
                }
                Ok(None) => {}
                Err(e) => tracing::warn!("restore: left out the settings of {}/{}: {e}", m.provider_id, m.model_id),
            }
        }

        // Folders first so the sessions that follow point at rows that
        // exist. FK enforcement is off for this transaction, so this is
        // about the database being sane afterwards, not about the INSERT
        // succeeding.
        for f in &d.folders {
            tx.execute(
                "INSERT INTO folders (id, name, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![f.id, f.name, f.created_at, f.updated_at],
            )?;
        }

        // `workspace_root` is deliberately absent from this column list, so a
        // restored session always comes back without a directory. `snapshot`
        // scrubs the field on the way out; omitting it here is the other half
        // of that, and it also means a hand-edited snapshot can't grant a
        // model access to a path the user never picked. Don't "complete" this
        // list.
        //
        // `retrieval_mode` is screened here because a snapshot never passes
        // the setters' `check_retrieval_mode`: an unknown value goes back to
        // inheriting (NULL), and an unknown Space mode below to what a new
        // Space gets. `image_scaling_json` likewise goes back to inheriting
        // unless it's one the setters would have taken.
        for s in &d.sessions {
            tx.execute(
                "INSERT INTO sessions (id, title, provider, model, system_prompt, params_json,
                                       space_id, pinned_at, archived_at, forked_from_session_id,
                                       label, folder_id, created_at, updated_at, retrieval_mode,
                                       image_scaling_json, agent_id, routine_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                params![
                    s.id,
                    s.title,
                    s.provider,
                    s.model,
                    s.system_prompt,
                    s.params_json,
                    s.space_id,
                    s.pinned_at,
                    s.archived_at,
                    s.forked_from_session_id,
                    s.label,
                    s.folder_id,
                    s.created_at,
                    s.updated_at,
                    s.retrieval_mode.as_deref().filter(|m| is_retrieval_mode(m)),
                    s.image_scaling_json.as_deref().and_then(normalize_image_scaling),
                    s.agent_id,
                    s.routine_id,
                ],
            )?;
        }

        // A name off the skill-name rule never came from `/skill` or the
        // model, so it's left out rather than shown as a chip. One whose
        // chat isn't in the snapshot falls to `clear_dangling_refs`.
        for sk in d.session_skills.iter().filter(|sk| crate::skills::is_valid_name(&sk.name)) {
            tx.execute(
                "INSERT OR IGNORE INTO session_skills (session_id, name, created_at)
                 VALUES (?1, ?2, ?3)",
                params![sk.session_id, sk.name, sk.created_at],
            )?;
        }

        // Prepared once for the whole batch, like `import_messages` and
        // `mark_messages_compacted` do. `tx.execute` re-parses the statement on
        // every call, which is the dominant cost when a restore replays tens of
        // thousands of rows.
        {
            let mut stmt = tx.prepare(
                "INSERT INTO messages (id, session_id, role, content, thinking,
                                       attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )?;
            for m in &d.messages {
                stmt.execute(params![
                    m.id,
                    m.session_id,
                    m.role,
                    m.content,
                    m.thinking,
                    m.attachments_json,
                    m.metrics_json,
                    m.tool_calls_json,
                    m.compacted_at,
                    m.created_at,
                    m.import_group,
                    m.import_hidden,
                    m.pinned_at,
                ])?;
            }
        }

        for sp in &d.spaces {
            tx.execute(
                "INSERT INTO spaces (id, name, description, instructions,
                                     default_provider, default_model,
                                     default_params_json, memory_enabled,
                                     created_at, updated_at, retrieval_mode, image_scaling_json,
                                     default_agent_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    sp.id,
                    sp.name,
                    sp.description,
                    sp.instructions,
                    sp.default_provider,
                    sp.default_model,
                    sp.default_params_json,
                    if sp.memory_enabled { 1_i64 } else { 0_i64 },
                    sp.created_at,
                    sp.updated_at,
                    if is_retrieval_mode(&sp.retrieval_mode) {
                        sp.retrieval_mode.clone()
                    } else {
                        default_retrieval_mode()
                    },
                    sp.image_scaling_json.as_deref().and_then(normalize_image_scaling),
                    sp.default_agent_id,
                ],
            )?;
        }

        // Screened where a bad value would change what the agent may do or
        // run: a model only with a known provider, a round limit in range,
        // and preloaded skills by well-formed names, as a chat's are. A
        // `tools_json` that doesn't parse reads as "no tools" (see
        // `agent::Policy`), never as all. The rest goes in as the backup has
        // it — Loach writes only what `check_fields` passed, and an icon or
        // tone edited by hand into something else is put right the next time
        // the agent is saved.
        for a in &d.agents {
            let known = match a.provider.as_deref() {
                Some(p) => has_provider(p)?,
                None => false,
            };
            let model = a.model.as_deref().filter(|m| !m.trim().is_empty() && known);
            tx.execute(
                "INSERT INTO agents (id, name, icon, instructions, provider, model, params_json,
                                     tools_json, max_rounds, created_at, updated_at, description,
                                     delegatable, tone_id, starters_json, memory, skills_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                params![
                    a.id,
                    a.name,
                    a.icon,
                    a.instructions,
                    model.and(a.provider.as_deref()),
                    model,
                    a.params_json,
                    a.tools_json,
                    a.max_rounds.clamp(1, crate::agent::MAX_ROUNDS_LIMIT),
                    a.created_at,
                    a.updated_at,
                    a.description,
                    a.delegatable,
                    a.tone_id,
                    a.starters_json,
                    a.memory,
                    crate::agent::screen_skills(a.skills_json.as_deref()),
                ],
            )?;
        }

        for mem in &d.space_memories {
            tx.execute(
                "INSERT INTO space_memories (id, space_id, content, source_session_id,
                                              source_message_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    mem.id,
                    mem.space_id,
                    mem.content,
                    mem.source_session_id,
                    mem.source_message_id,
                    mem.created_at,
                    mem.updated_at,
                ],
            )?;
        }

        for mem in &d.global_memories {
            tx.execute(
                "INSERT INTO global_memories (id, content, source_session_id,
                                              source_message_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    mem.id,
                    mem.content,
                    mem.source_session_id,
                    mem.source_message_id,
                    mem.created_at,
                    mem.updated_at,
                ],
            )?;
        }

        for f in &d.space_files {
            // `kind` decides how the file is chunked and sent; one outside
            // the three the app writes reached neither path.
            if !matches!(f.kind.as_str(), "text" | "image" | "file") {
                tracing::warn!("restore: skipped Space file {} of unknown kind `{}`", f.id, f.kind);
                continue;
            }
            tx.execute(
                "INSERT INTO space_files (id, space_id, name, mime, kind, data, size, position, created_at, enabled)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    f.id,
                    f.space_id,
                    f.name,
                    f.mime,
                    f.kind,
                    f.data,
                    f.size,
                    f.position,
                    f.created_at,
                    f.enabled as i64,
                ],
            )?;
        }

        for sn in &d.snippets {
            tx.execute(
                "INSERT INTO snippets (id, title, prompt, attachments_json, provider, model,
                                       created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    sn.id,
                    sn.title,
                    sn.prompt,
                    sn.attachments_json,
                    sn.provider,
                    sn.model,
                    sn.created_at,
                    sn.updated_at,
                ],
            )?;
        }

        for mcp in &d.mcp_servers {
            tx.execute(
                "INSERT INTO mcp_servers (id, name, transport, url, headers_json, command,
                                           args_json, env_json, auto_approve, allowed_tools_json,
                                           enabled, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    mcp.id,
                    mcp.name,
                    mcp.transport,
                    mcp.url,
                    mcp.headers_json,
                    mcp.command,
                    mcp.args_json,
                    mcp.env_json,
                    if mcp.auto_approve { 1_i64 } else { 0_i64 },
                    mcp.allowed_tools_json,
                    if mcp.enabled { 1_i64 } else { 0_i64 },
                    mcp.created_at,
                    mcp.updated_at,
                ],
            )?;
        }

        for v in &d.snippet_variables {
            tx.execute(
                "INSERT INTO snippet_variables (id, key, value, description, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![v.id, v.key, v.value, v.description, v.created_at, v.updated_at],
            )?;
        }

        for f in &d.snippet_fill_values {
            // `snippet_id` references `snippets(id)`. FK is OFF for this
            // transaction so an orphaned row inserts cleanly (and is dropped
            // by `clear_dangling_refs`) — but with the snippets table
            // populated above, the common case lines up.
            tx.execute(
                "INSERT INTO snippet_fill_values (snippet_id, key, value, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(snippet_id, key)
                 DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![f.snippet_id, f.key, f.value, f.updated_at],
            )?;
        }

        for (k, v) in d.settings.iter().filter(|(k, _)| !matches!(k.as_str(), "ollama_base_url" | "openai_base_url")) {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )?;
        }

        // Library rows. The retrieval index (`rag_chunks`) isn't part of a
        // snapshot — the indexer rebuilds it from these bodies after the
        // restore, so an export never carries embeddings from a model the
        // importing machine may not even have.
        library::restore_library(&tx, d)?;

        let routines = routines::restore_routines(&tx, &d.routines, Utc::now(), &chrono::Local)?;
        documents::restore_documents(&tx, &d.documents)?;

        let dropped = clear_dangling_refs(&tx)?;
        if dropped > 0 {
            tracing::warn!(
                "restore: dropped {dropped} row(s) whose chat, Space or other parent the snapshot didn't carry"
            );
        }

        // From the tables, emptied at the start: a row skipped on its way in,
        // or dropped just now, isn't there.
        let mut left_out = d.routines.len() - routines;
        let mut restored = |table: &str, in_file: usize| -> Result<usize> {
            let rows: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
            left_out += in_file.saturating_sub(rows as usize);
            Ok(rows as usize)
        };
        let stats = ImportStats {
            sessions: restored("sessions", d.sessions.len())?,
            folders: restored("folders", d.folders.len())?,
            messages: restored("messages", d.messages.len())?,
            spaces: restored("spaces", d.spaces.len())?,
            space_files: restored("space_files", d.space_files.len())?,
            space_memories: restored("space_memories", d.space_memories.len())?,
            global_memories: restored("global_memories", d.global_memories.len())?,
            snippets: restored("snippets", d.snippets.len())?,
            snippet_variables: restored("snippet_variables", d.snippet_variables.len())?,
            snippet_fill_values: restored("snippet_fill_values", d.snippet_fill_values.len())?,
            mcp_servers: restored("mcp_servers", d.mcp_servers.len())?,
            settings: d.settings.len(),
            library_items: restored("library_items", d.library_items.len())?,
            library_datasets: restored("library_datasets", d.library_datasets.len())?,
            agents: restored("agents", d.agents.len())?,
            routines,
            documents: restored("documents", d.documents.len())?,
            left_out,
            mcp_disabled: Vec::new(),
            mcp_renamed: Vec::new(),
            provider_urls_kept: Vec::new(),
            connections_disabled: Vec::new(),
            routines_disabled: Vec::new(),
        };

        tx.commit()?;
        Ok(stats)
    }

    /// Archive every session that isn't already archived. Pinned flags are
    /// cleared for parity with `archive_session`. Returns the number of
    /// rows that were newly archived so the UI can show a toast.
    pub fn archive_all_sessions(&self) -> Result<i64> {
        let conn = self.conn.lock();
        let now = Utc::now().timestamp_millis();
        let affected = conn.execute(
            "UPDATE sessions SET archived_at = ?1, pinned_at = NULL
             WHERE archived_at IS NULL",
            params![now],
        )?;
        Ok(affected as i64)
    }

    /// Permanently delete every archived session (and their messages via
    /// ON DELETE CASCADE). Live chats are untouched. Returns the row count
    /// so the UI can confirm "Removed N chats".
    pub fn delete_archived_sessions(&self) -> Result<i64> {
        let conn = self.conn.lock();
        let affected = conn.execute(
            "DELETE FROM sessions WHERE archived_at IS NOT NULL",
            [],
        )?;
        Ok(affected as i64)
    }

    /// Delete everything the user created (chats, spaces, snippets,
    /// MCP servers) while leaving app settings intact. FK enforcement is off
    /// for the transaction, so nothing cascades: every table is emptied by
    /// its own DELETE in [`Self::wipe_user_data_locked`].
    ///
    /// `PRAGMA foreign_keys = ON` is restored on every exit path so a mid-
    /// transaction failure can't leave the shared connection with FK
    /// enforcement disabled.
    pub fn wipe_user_data(&self) -> Result<()> {
        let mut conn = self.conn.lock();
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        let result = Self::wipe_user_data_locked(&mut conn);
        if let Err(e) = conn.pragma_update(None, "foreign_keys", "ON") {
            tracing::error!("failed to re-enable foreign_keys after wipe_user_data: {e:?}");
        }
        result
    }

    fn wipe_user_data_locked(conn: &mut Connection) -> Result<()> {
        let tx = conn.transaction()?;
        // `snippet_fill_values` and `snippet_variables` are user-authored
        // content too — `wipe_user_data` is the "drop everything I made,
        // keep my settings" path, so they belong here. Without these two
        // DELETEs a wipe used to leave ghost variables behind that then
        // resurfaced on the next snippet run.
        tx.execute_batch(
            r#"
            DELETE FROM rag_chunks;
            DELETE FROM routine_runs;
            DELETE FROM routines;
            DELETE FROM document_versions;
            DELETE FROM documents;
            DELETE FROM agent_library_sources;
            DELETE FROM agents;
            DELETE FROM session_skills;
            DELETE FROM session_library_sources;
            DELETE FROM space_library_sources;
            DELETE FROM library_dataset_items;
            DELETE FROM library_datasets;
            DELETE FROM library_items;
            DELETE FROM messages;
            DELETE FROM space_files;
            DELETE FROM space_memories;
            DELETE FROM global_memories;
            DELETE FROM sessions;
            DELETE FROM folders;
            DELETE FROM spaces;
            DELETE FROM snippet_fill_values;
            DELETE FROM snippet_variables;
            DELETE FROM snippets;
            DELETE FROM mcp_servers;
            "#,
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Reclaim the pages a bulk delete freed — after an erase, a factory
    /// reset or a restore. Deleted rows otherwise stay readable in the file's
    /// free pages (any SQLite forensic tool carves them out), the search
    /// index keeps their words as delete markers, and the file never shrinks:
    /// "Permanently delete" left the chats in `loach.db`. Rebuilds the FTS
    /// index from its (now emptied or replaced) content, VACUUMs, and
    /// truncates the WAL, which holds the last copies of rewritten pages.
    /// Best effort: a failure doesn't undo what came before it, so it's
    /// logged rather than returned.
    pub fn compact(&self) {
        let run = || -> Result<()> {
            {
                let conn = self.conn.lock();
                conn.execute("INSERT INTO rag_chunks_fts(rag_chunks_fts) VALUES('rebuild')", [])?;
                conn.execute_batch("VACUUM;")?;
            }
            let give_up = Instant::now() + Duration::from_secs(60);
            while !self.empty_wal()? {
                if Instant::now() > give_up {
                    anyhow::bail!("something kept reading the database, so erased text may still be in the file");
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Ok(())
        };
        if let Err(e) = run() {
            tracing::warn!("couldn't compact the database after a bulk delete: {e:#}");
        }
    }

    /// Move what the WAL holds into the file, cut the file to its new size
    /// and empty the WAL. `false` while something is still reading: an export
    /// keeps the old pages in use, and the checkpoint only says so in its
    /// result.
    ///
    /// The pooled readers are closed first (the next read opens a new one).
    /// They map the file into memory, and Windows won't cut a mapped file
    /// short: the erased pages at its end stayed, and SQLite doesn't tell.
    fn empty_wal(&self) -> Result<bool> {
        let conn = self.conn.lock();
        let mut read_pool = self.read_pool.write();
        let path = self.path.read();
        let readers = read_pool.state();
        if readers.connections > readers.idle_connections {
            return Ok(false);
        }
        *read_pool = Database::open(&path)?.read_pool.into_inner();
        let busy: bool = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        if busy {
            return Ok(false);
        }
        let size: i64 = conn.query_row(
            "SELECT page_count * page_size FROM pragma_page_count, pragma_page_size",
            [],
            |r| r.get(0),
        )?;
        if std::fs::metadata(&*path)?.len() > size as u64 {
            anyhow::bail!("another program has the file open, so erased text may still be in it");
        }
        Ok(true)
    }

    /// Factory reset: everything `wipe_user_data` does, plus a settings
    /// purge, and the provider connections back to a fresh install's. The
    /// caller is responsible for clearing the OS-kept API keys since those
    /// live outside SQLite.
    ///
    /// FK enforcement is restored on every exit path (see [`wipe_user_data`]).
    pub fn wipe_all(&self) -> Result<()> {
        let mut conn = self.conn.lock();
        conn.pragma_update(None, "foreign_keys", "OFF")?;
        let result = Self::wipe_all_locked(&mut conn);
        if let Err(e) = conn.pragma_update(None, "foreign_keys", "ON") {
            tracing::error!("failed to re-enable foreign_keys after wipe_all: {e:?}");
        }
        result
    }

    fn wipe_all_locked(conn: &mut Connection) -> Result<()> {
        let tx = conn.transaction()?;
        // `space_memories` is intentionally listed here even though `wipe_all`
        // used to rely on ON DELETE CASCADE from `spaces`: FK enforcement is
        // OFF for the duration of this transaction, so the cascade never
        // fires. Explicitly truncate the table so a factory reset really
        // does land back at zero rows.
        tx.execute_batch(
            r#"
            DELETE FROM rag_chunks;
            DELETE FROM routine_runs;
            DELETE FROM routines;
            DELETE FROM document_versions;
            DELETE FROM documents;
            DELETE FROM agent_library_sources;
            DELETE FROM agents;
            DELETE FROM session_skills;
            DELETE FROM session_library_sources;
            DELETE FROM space_library_sources;
            DELETE FROM library_dataset_items;
            DELETE FROM library_datasets;
            DELETE FROM library_items;
            DELETE FROM messages;
            DELETE FROM space_files;
            DELETE FROM space_memories;
            DELETE FROM global_memories;
            DELETE FROM sessions;
            DELETE FROM folders;
            DELETE FROM spaces;
            DELETE FROM snippet_fill_values;
            DELETE FROM snippet_variables;
            DELETE FROM snippets;
            DELETE FROM mcp_servers;
            DELETE FROM settings;
            DELETE FROM provider_connections;
            DELETE FROM model_settings;
            "#,
        )?;
        // Back to the connections a fresh install starts with.
        for c in crate::providers::registry::legacy_connections(|_| None, Utc::now().timestamp_millis()) {
            insert_provider_connection(&tx, &c)?;
        }
        tx.commit()?;
        Ok(())
    }
}

/// The earliest `created_at` that puts a new message after all of the chat's.
/// The rows of a large import, a millisecond apart, run past the present: a
/// message sent within that time sorted into the middle of them.
fn after_newest(conn: &Connection, session_id: &str) -> rusqlite::Result<i64> {
    let newest: Option<i64> = conn.query_row(
        "SELECT MAX(created_at) FROM messages WHERE session_id = ?1",
        [session_id],
        |r| r.get(0),
    )?;
    Ok(newest.map_or(0, |t| t.saturating_add(1)))
}

/// Settle the references a restore left dangling — FK enforcement is off
/// for it, so a snapshot naming a Space, folder or chat it doesn't carry
/// (hand-edited, or trimmed) inserts cleanly and nothing would otherwise
/// fix it: a chat pointing at a missing Space sits in no list at all. Does
/// what each FK's own action would have done had the parent been deleted:
/// the optional pointers on `sessions` go NULL (`ON DELETE SET NULL`), and
/// every row whose required parent is missing — which nothing can display
/// or ever cascade away — is dropped (`ON DELETE CASCADE`). Returns how many
/// rows were dropped.
fn clear_dangling_refs(tx: &Connection) -> Result<usize> {
    tx.execute_batch(
        "UPDATE sessions SET space_id = NULL
          WHERE space_id IS NOT NULL AND space_id NOT IN (SELECT id FROM spaces);
         UPDATE sessions SET folder_id = NULL
          WHERE folder_id IS NOT NULL AND folder_id NOT IN (SELECT id FROM folders);
         UPDATE sessions SET forked_from_session_id = NULL
          WHERE forked_from_session_id IS NOT NULL
            AND forked_from_session_id NOT IN (SELECT id FROM sessions);
         UPDATE sessions SET agent_id = NULL
          WHERE agent_id IS NOT NULL AND agent_id NOT LIKE 'builtin:%'
            AND agent_id NOT IN (SELECT id FROM agents);
         UPDATE sessions SET routine_id = NULL
          WHERE routine_id IS NOT NULL AND routine_id NOT IN (SELECT id FROM routines);
         UPDATE spaces SET default_agent_id = NULL
          WHERE default_agent_id IS NOT NULL AND default_agent_id NOT LIKE 'builtin:%'
            AND default_agent_id NOT IN (SELECT id FROM agents);",
    )?;
    // What's left are the children of a missing required parent. No table
    // here is WITHOUT ROWID, so every violation names its row. A row with two
    // dangling references is listed twice; the second DELETE finds nothing.
    let orphans: Vec<(String, i64)> = tx
        .prepare("PRAGMA foreign_key_check")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut dropped = 0;
    for (table, rowid) in &orphans {
        dropped +=
            tx.execute(&format!("DELETE FROM \"{table}\" WHERE rowid = ?1"), params![rowid])?;
    }
    Ok(dropped)
}

/// The wire-format tag every export is written with. v2 (1.6) added the
/// Library tables, `retrieval_mode` and `space_files.enabled`: a 1.5 build
/// accepts only v1, so the bump makes it refuse a 1.6 export instead of
/// wiping everything and restoring it without the Library. v3 (1.8) added
/// agents, and is there for the same reason: a 1.7 build took a v2 export
/// with agents in it, wiped everything and restored it without them. v4
/// (2.0) moved the provider base URLs out of settings into
/// `provider_connections`, and added model settings, routines and Writer's
/// documents: a 1.8 build would restore a v4 export with its providers back at
/// the defaults, every connection but two unknown, no routines and no
/// documents.
pub const SNAPSHOT_SCHEMA: &str = "loach/v4";

/// Whether this build can restore an export tagged `schema`. Older exports
/// load with the later fields at their serde defaults.
pub fn is_supported_snapshot_schema(schema: &str) -> bool {
    matches!(schema, "loach/v1" | "loach/v2" | "loach/v3" | SNAPSHOT_SCHEMA)
}

thread_local! {
    /// The read transaction `write_snapshot` runs in, for `with_read` to use
    /// on this thread while it does (see there).
    static PINNED_READ: std::cell::RefCell<Option<r2d2::PooledConnection<SqliteConnectionManager>>> =
        const { std::cell::RefCell::new(None) };
}

/// Holds [`PINNED_READ`] for the length of an export: begun with the read
/// transaction, rolled back (it only read) and unpinned when dropped — on
/// an error or a panic too, so no later read on this pool thread lands in
/// a stale transaction.
struct PinnedRead;

impl PinnedRead {
    fn begin(conn: r2d2::PooledConnection<SqliteConnectionManager>) -> Result<Self> {
        conn.execute_batch("BEGIN")?;
        PINNED_READ.with(|p| *p.borrow_mut() = Some(conn));
        Ok(PinnedRead)
    }
}

impl Drop for PinnedRead {
    fn drop(&mut self) {
        if let Some(conn) = PINNED_READ.with(|p| p.borrow_mut().take()) {
            let _ = conn.execute_batch("ROLLBACK");
        }
    }
}

/// A table written into the export row by row from the pinned read
/// transaction, one row in memory at a time.
struct Streamed<T> {
    sql: String,
    map: fn(&rusqlite::Row) -> rusqlite::Result<T>,
}

impl<T: Serialize> Serialize for Streamed<T> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::{Error as _, SerializeSeq as _};
        PINNED_READ.with(|pinned| {
            let pinned = pinned.borrow();
            let conn = pinned
                .as_deref()
                .ok_or_else(|| S::Error::custom("the export's read transaction isn't open"))?;
            let mut stmt = conn.prepare(&self.sql).map_err(S::Error::custom)?;
            let rows = stmt.query_map([], self.map).map_err(S::Error::custom)?;
            let mut seq = s.serialize_seq(None)?;
            for row in rows {
                seq.serialize_element(&row.map_err(S::Error::custom)?)?;
            }
            seq.end()
        })
    }
}

/// [`DatabaseSnapshot`] as `write_snapshot` writes it: the same fields in
/// the same order, the big tables streamed.
#[derive(Serialize)]
struct SnapshotOut {
    schema: String,
    exported_at: i64,
    loach_version: String,
    data: SnapshotDataOut,
}

/// [`SnapshotData`]'s fields, in its order — keep the two in step.
#[derive(Serialize)]
struct SnapshotDataOut {
    sessions: Vec<Session>,
    folders: Vec<Folder>,
    messages: Streamed<Message>,
    spaces: Vec<Space>,
    space_files: Streamed<SpaceFile>,
    space_memories: Vec<SpaceMemory>,
    global_memories: Vec<GlobalMemory>,
    snippets: Vec<Snippet>,
    snippet_variables: Vec<SnippetVariable>,
    snippet_fill_values: Vec<SnippetFillValue>,
    mcp_servers: Vec<McpServer>,
    settings: Vec<(String, String)>,
    library_items: Streamed<library::LibraryItem>,
    library_datasets: Vec<library::LibraryDataset>,
    space_library_sources: Vec<library::LibrarySource>,
    session_library_sources: Vec<library::LibrarySource>,
    session_skills: Vec<SessionSkill>,
    agents: Vec<Agent>,
    agent_library_sources: Vec<library::LibrarySource>,
    provider_connections: Vec<ProviderConnection>,
    model_settings: Vec<ModelSettings>,
    routines: Vec<routines::Routine>,
    documents: Streamed<documents::Document>,
}

const ALL_MESSAGES_SQL: &str = "SELECT id, session_id, role, content, thinking, attachments_json, metrics_json, tool_calls_json, compacted_at, created_at, import_group, import_hidden, pinned_at
     FROM messages ORDER BY session_id, created_at, rowid";

fn message_from_row(r: &rusqlite::Row) -> rusqlite::Result<Message> {
    Ok(Message {
        id: r.get(0)?,
        session_id: r.get(1)?,
        role: r.get(2)?,
        content: r.get(3)?,
        thinking: r.get(4)?,
        attachments_json: r.get(5)?,
        metrics_json: r.get(6)?,
        tool_calls_json: r.get(7)?,
        compacted_at: r.get(8)?,
        created_at: r.get(9)?,
        import_group: r.get(10)?,
        import_hidden: r.get(11)?,
        pinned_at: r.get(12)?,
    })
}

const ALL_SPACE_FILES_SQL: &str = "SELECT id, space_id, name, mime, kind, data, size, position, created_at, enabled
     FROM space_files ORDER BY space_id, position";

fn space_file_from_row(r: &rusqlite::Row) -> rusqlite::Result<SpaceFile> {
    Ok(SpaceFile {
        id: r.get(0)?,
        space_id: r.get(1)?,
        name: r.get(2)?,
        mime: r.get(3)?,
        kind: r.get(4)?,
        data: r.get(5)?,
        size: r.get(6)?,
        position: r.get(7)?,
        enabled: r.get::<_, i64>(9)? != 0,
        created_at: r.get(8)?,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DatabaseSnapshot {
    /// Wire-format tag — bump when the shape changes so loaders can
    /// reject or migrate older dumps.
    pub schema: String,
    pub exported_at: i64,
    pub loach_version: String,
    pub data: SnapshotData,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SnapshotData {
    pub sessions: Vec<Session>,
    /// Chat folders. Empty on exports that predate the feature, in which
    /// case every restored session's `folder_id` is already NULL too.
    #[serde(default)]
    pub folders: Vec<Folder>,
    pub messages: Vec<Message>,
    pub spaces: Vec<Space>,
    pub space_files: Vec<SpaceFile>,
    /// Per-space memory rows. Defaults to an empty list on older exports
    /// that predate the memory feature so loading them stays a no-op.
    #[serde(default)]
    pub space_memories: Vec<SpaceMemory>,
    /// Global memory rows. Empty on exports that predate the feature.
    #[serde(default)]
    pub global_memories: Vec<GlobalMemory>,
    pub snippets: Vec<Snippet>,
    /// User-defined `{{KEY}}` global variables. Defaults to empty on older
    /// exports that predate the feature so loading them stays a no-op.
    #[serde(default)]
    pub snippet_variables: Vec<SnippetVariable>,
    /// Per-snippet prompt-on-use recall. Empty on older exports.
    #[serde(default)]
    pub snippet_fill_values: Vec<SnippetFillValue>,
    pub mcp_servers: Vec<McpServer>,
    /// Key/value settings as stored in the `settings` table. A plain list
    /// (not a map) so round-trip order is stable.
    pub settings: Vec<(String, String)>,
    /// Library items with their full bodies. Empty on exports that predate
    /// the Library.
    #[serde(default)]
    pub library_items: Vec<library::LibraryItem>,
    /// Datasets, each carrying its ordered member ids.
    #[serde(default)]
    pub library_datasets: Vec<library::LibraryDataset>,
    /// Library items / datasets linked into Spaces.
    #[serde(default)]
    pub space_library_sources: Vec<library::LibrarySource>,
    /// Library items / datasets linked into chats.
    #[serde(default)]
    pub session_library_sources: Vec<library::LibrarySource>,
    /// Skills switched on in each chat. Empty on exports that predate
    /// skills. Older builds ignore the field, so it needs no schema bump.
    #[serde(default)]
    pub session_skills: Vec<SessionSkill>,
    /// Saved agents. Empty on exports that predate them; older builds ignore
    /// the field, like `session_skills`.
    #[serde(default)]
    pub agents: Vec<Agent>,
    /// Library items / datasets linked to agents. Older builds ignore it.
    #[serde(default)]
    pub agent_library_sources: Vec<library::LibrarySource>,
    /// Provider connections, without their keys. Empty on exports that
    /// predate them: a restore then maps the backup's `ollama_base_url` /
    /// `openai_base_url` settings onto the `ollama` and `openai` rows
    /// (`registry::legacy_connections`).
    #[serde(default)]
    pub provider_connections: Vec<ProviderConnection>,
    /// Model settings, by connection and model. Empty on exports that
    /// predate them (a 1.8 Modelfile customization stays in Ollama).
    #[serde(default)]
    pub model_settings: Vec<ModelSettings>,
    /// Routines, without their folders or run history. Empty on exports that
    /// predate them.
    #[serde(default)]
    pub routines: Vec<routines::Routine>,
    /// Writer's documents, without their earlier versions. Empty on exports
    /// that predate them.
    #[serde(default)]
    pub documents: Vec<documents::Document>,
}

/// Row-count breakdown returned after a successful import.
#[derive(Debug, Serialize)]
pub struct ImportStats {
    pub sessions: usize,
    pub folders: usize,
    pub messages: usize,
    pub spaces: usize,
    pub space_files: usize,
    pub space_memories: usize,
    pub global_memories: usize,
    pub snippets: usize,
    pub snippet_variables: usize,
    pub snippet_fill_values: usize,
    pub mcp_servers: usize,
    pub settings: usize,
    pub library_items: usize,
    pub library_datasets: usize,
    pub agents: usize,
    pub routines: usize,
    pub documents: usize,
    /// Rows of the file that weren't restored: damaged ones, and those whose
    /// chat, Space or other parent it doesn't carry.
    pub left_out: usize,
    /// MCP servers brought back switched off (stdio awaiting consent, hosts
    /// that couldn't be screened). Filled by `import_data_with_dialog`.
    pub mcp_disabled: Vec<String>,
    /// MCP servers renamed to fit the name rule, as `"old" → "new"`.
    pub mcp_renamed: Vec<String>,
    /// Connections whose base URL the backup would have changed, kept as
    /// they are because an API key is stored for them. Filled by
    /// `import_data_with_dialog`.
    pub provider_urls_kept: Vec<String>,
    /// Connections brought back switched off: the export left a password or
    /// other values out of their URL, and this install doesn't have them.
    /// Filled by `import_data_with_dialog`.
    pub connections_disabled: Vec<String>,
    /// Routines brought back switched off, by name: this install didn't have
    /// them on. Filled by `import_data_with_dialog`.
    pub routines_disabled: Vec<String>,
}

/// How much text `search_messages` keeps around a hit, in characters: the
/// lead is what sits *before* the match so the excerpt reads as a sentence
/// rather than starting mid-word on the query itself.
const SNIPPET_LEAD: usize = 40;
const SNIPPET_LEN: usize = 180;

/// `words_shown(role, content, word, …)` for the transcript searches: how
/// many of the words, already through [`fold_case`], the message displays.
fn add_words_shown(conn: &Connection) -> rusqlite::Result<()> {
    use rusqlite::functions::FunctionFlags;
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("words_shown", -1, flags, |ctx| {
        let text = fold_case(shown_text(ctx.get_raw(0).as_str()?, ctx.get_raw(1).as_str()?));
        let mut found = 0;
        for i in 2..ctx.len() {
            found += i64::from(text.contains(ctx.get_raw(i).as_str()?));
        }
        Ok(found)
    })
}

/// `s` in lower case, as the transcript searches compare it: one character
/// for each of its own, so a match's position is the same in `s` — unlike
/// `str::to_lowercase`, which makes two of 'İ'.
pub(crate) fn fold_case(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    s.chars()
        .map(|c| match c {
            // The 'Σ' that ends a word.
            'ς' => 'σ',
            _ => c.to_lowercase().next().unwrap_or(c),
        })
        .collect()
}

/// What a message's bubble displays of its stored `content`.
fn shown_text<'a>(role: &str, content: &'a str) -> &'a str {
    if role == "user" { strip_inlined_attachments(content) } else { content }
}

/// Rust mirror of `stripInlinedAttachments` in `src/lib/files.ts`: cuts a user
/// message at the first inlined attachment / fetched-page header, which is
/// where the bubble stops rendering too. Kept in sync by hand — the two live
/// on opposite sides of the IPC boundary, and the alternative (shipping whole
/// transcripts to the frontend to strip them there) is what this search
/// exists to avoid.
fn strip_inlined_attachments(content: &str) -> &str {
    const MARKER: &str = "\n\n---\n";
    const HEADERS: [&str; 4] = [
        "Attached ",
        "The user also attached ",
        "Fetched URL: ",
        "Failed to fetch ",
    ];
    let mut from = 0;
    while let Some(rel) = content[from..].find(MARKER) {
        let at = from + rel;
        let rest = &content[at + MARKER.len()..];
        if HEADERS.iter().any(|h| rest.starts_with(h)) {
            return content[..at].trim_end();
        }
        // The marker starts with a newline, so `at + 1` is always a char
        // boundary — safe to resume the scan just past it.
        from = at + 1;
    }
    content.trim_end()
}

/// A one-line excerpt of `text` centred on the first case-insensitive
/// occurrence of `needle`, or `None` when the needle isn't there at all.
fn build_snippet(text: &str, needle: &str) -> Option<String> {
    snippet_around(text, needle, SNIPPET_LEAD, SNIPPET_LEN)
}

/// [`build_snippet`] with `lead` characters before the match and `len` in
/// all.
fn snippet_around(text: &str, needle: &str, lead: usize, len: usize) -> Option<String> {
    if needle.is_empty() {
        return None;
    }
    // One folded copy and a substring search, rather than two `Vec<char>`
    // materialisations (four bytes per character, twice over) and a naive
    // sliding-window compare: this runs on every candidate row of every
    // keystroke's scan, and assistant turns run to tens of kilobytes.
    let folded = fold_case(text);
    let at = folded.find(&fold_case(needle))?;

    // Widen to a character window around the hit. Counted in the folded
    // copy, whose characters are `text`'s one for one.
    let start = folded[..at].chars().count().saturating_sub(lead);
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    let mut chars = text.chars().skip(start);
    for _ in 0..len {
        match chars.next() {
            Some(c) => out.push(c),
            None => break,
        }
    }
    if chars.next().is_some() {
        out.push('…');
    }
    // The palette renders the excerpt as a single truncated line, so fold the
    // markdown's newlines and indentation into single spaces.
    Some(out.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Stands in for a secret [`redact_args_json`] leaves out of an export.
pub(crate) const REDACTED: &str = "REDACTED";

/// Whether a flag, environment variable, header or query parameter called
/// `name` holds a credential. `auth`, `key`, `pat` and `bearer` only count as
/// whole words (`--auth`, `--basic-auth`, `--key`, `GITHUB_PAT`), so
/// `--author`, `--authority` and `--keyspace` keep their values — though a
/// name *ending* in `key` counts too (`--privatekey`, `ACCESSKEY`,
/// `OPENAI_KEY`). Erring this way costs a harmless value retyped after a
/// restore; the other way, a key in a shared backup.
fn is_secret_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [
        "token", "secret", "password", "passwd", "apikey", "api-key", "api_key", "authorization",
        "credential", "cookie",
    ]
    .iter()
    .any(|w| n.contains(w))
        || n.ends_with("key")
        || n.split(['-', '_', '.']).any(|word| matches!(word, "auth" | "key" | "pat" | "bearer"))
}

/// A stdio server's `args_json` as it goes into an export: the value of a
/// flag whose name says it holds a credential (`--token x`, `--api-key=x`),
/// of such an environment assignment or header (`-e GITHUB_TOKEN=x`,
/// `--header "Authorization: Bearer x"`), and a URL's credentials (see
/// [`redact_url_credentials`]) are replaced with [`REDACTED`]; everything
/// else is kept as typed. A value that doesn't parse as a list of strings is
/// dropped whole — it's not a shape Loach writes, so nothing in it can be
/// told apart from a secret.
fn redact_args_json(json: &str) -> Option<String> {
    let args: Vec<String> = serde_json::from_str(json).ok()?;
    let mut out = Vec::with_capacity(args.len());
    let mut value_is_secret = false;
    for arg in args {
        if std::mem::take(&mut value_is_secret) {
            out.push(REDACTED.to_string());
            continue;
        }
        if let Some(flag) = arg.strip_prefix('-') {
            let flag = flag.trim_start_matches('-');
            match flag.split_once('=') {
                Some((name, value)) => {
                    let keep = &arg[..arg.len() - flag.len() + name.len() + 1];
                    if is_secret_name(name) {
                        out.push(format!("{keep}{REDACTED}"));
                    } else {
                        // `--env=GITHUB_TOKEN=x`, `--header=Authorization: …`
                        out.push(format!("{keep}{}", redact_arg_value(value)));
                    }
                    continue;
                }
                None if is_secret_name(flag) => value_is_secret = true,
                None => {}
            }
        }
        out.push(redact_arg_value(&arg));
    }
    serde_json::to_string(&out).ok()
}

/// One argument, or a flag's inline value, as it goes into an export. An
/// environment assignment (`GITHUB_TOKEN=x`, as `docker run -e` takes it) or
/// a header (`Authorization: Bearer x`, as `--header` takes it) whose name
/// says it holds a credential keeps only its name; a URL in it loses its
/// credentials.
fn redact_arg_value(arg: &str) -> String {
    let is_name = |s: &str| {
        !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    };
    for sep in ['=', ':'] {
        if let Some((name, value)) = arg.split_once(sep) {
            if is_name(name) && is_secret_name(name) {
                let keep = arg.len() - value.trim_start().len();
                return format!("{}{REDACTED}", &arg[..keep]);
            }
        }
    }
    if looks_like_token(arg) {
        return REDACTED.to_string();
    }
    redact_url_credentials(arg)
}

/// An argument shaped like a key on its own, with no flag naming it: a known
/// key prefix (`sk-…`, `ghp_…`, `xoxb-…`) or a long run of key characters
/// holding both letters and digits. The same rule as the on-screen masking
/// (`redactArgs` in src/stores/mcpStore.ts).
fn looks_like_token(arg: &str) -> bool {
    const PREFIXES: [&str; 13] = [
        "sk", "pk", "rk", "ghp", "gho", "ghs", "github_pat", "glpat", "xoxa", "xoxb", "xoxp", "xoxr", "xoxs",
    ];
    let lower = arg.to_ascii_lowercase();
    let prefixed = PREFIXES.iter().any(|p| {
        lower
            .strip_prefix(p)
            .and_then(|rest| rest.strip_prefix(['-', '_']))
            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    });
    prefixed
        || (arg.len() >= 32
            && arg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            && arg.chars().any(|c| c.is_ascii_digit())
            && arg.chars().any(|c| c.is_ascii_alphabetic()))
}

/// Whether an MCP row came out of an export with a credential replaced by
/// [`REDACTED`] — it can't run as it stands until the value is entered again.
pub(crate) fn carries_redaction(row: &McpServer) -> bool {
    row.url.contains(REDACTED) || row.args_json.as_deref().is_some_and(|a| a.contains(REDACTED))
}

/// `text` with the credentials of any URL in it replaced by [`REDACTED`]:
/// the password of `scheme://user:pass@host`, a bare userinfo whole (it's
/// as likely a token, as in `https://ghp_x@github.com`, as a user name), and
/// the value of a query parameter whose name says it holds a credential
/// (`?api_key=x`).
fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        // The authority ends at the first `/`, `?` or `#`; its userinfo, if
        // any, before the last `@` in it.
        let authority_end = tail.find(['/', '?', '#']).unwrap_or(tail.len());
        match tail[..authority_end].rfind('@') {
            Some(at_sign) => {
                if let Some((user, _)) = tail[..at_sign].split_once(':') {
                    out.push_str(user);
                    out.push(':');
                }
                out.push_str(REDACTED);
                rest = &tail[at_sign..];
            }
            None => rest = tail,
        }
    }
    out.push_str(rest);

    let text = out;
    let mut out = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while let Some(i) = rest.find(['?', '&']) {
        let (head, tail) = rest.split_at(i + 1);
        out.push_str(head);
        let end = tail
            .find(|c: char| c == '&' || c == '#' || c.is_whitespace())
            .unwrap_or(tail.len());
        rest = match tail[..end].split_once('=') {
            Some((name, value)) if !value.is_empty() && is_secret_name(name) => {
                out.push_str(name);
                out.push('=');
                out.push_str(REDACTED);
                &tail[end..]
            }
            _ => tail,
        };
    }
    out.push_str(rest);
    out
}

/// The `url` of an HTTP MCP server or a provider connection as it goes into
/// an export: the whole userinfo (`user:pass@`, or a bare token as in
/// `https://ghp_x@github.com`) and the value of every query parameter are
/// replaced with [`REDACTED`]. Scheme, host, path and parameter names stay,
/// so the row still names its endpoint and passes `validate_mcp_input` on the
/// way back in.
pub(crate) fn redact_http_url(url: &str) -> String {
    let mut out = String::with_capacity(url.len());
    let mut rest = url;
    if let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let authority_end = tail.find(['/', '?', '#']).unwrap_or(tail.len());
        rest = match tail[..authority_end].rfind('@') {
            Some(at_sign) => {
                out.push_str(REDACTED);
                &tail[at_sign..]
            }
            None => tail,
        };
    }
    let (rest, fragment) = rest.split_at(rest.find('#').unwrap_or(rest.len()));
    match rest.split_once('?') {
        Some((path, query)) => {
            out.push_str(path);
            out.push('?');
            let params: Vec<String> = query
                .split('&')
                .map(|p| match p.split_once('=') {
                    Some((name, value)) if !value.is_empty() => format!("{name}={REDACTED}"),
                    _ => p.to_string(),
                })
                .collect();
            out.push_str(&params.join("&"));
        }
        None => out.push_str(rest),
    }
    out.push_str(fragment);
    out
}

/// `prompt` without the summary block the Compact button parks in a chat's
/// system prompt — the twin of `stripSummaryBlock` in
/// `src/lib/contextUsage.ts`, whose markers these must match.
fn strip_summary_block(prompt: &str) -> String {
    const START: &str = "[Loach: earlier conversation summary]";
    const END: &str = "[End of Loach summary]";
    let mut out = String::with_capacity(prompt.len());
    let mut rest = prompt;
    while let Some(start) = rest.find(START) {
        let Some(end) = rest[start..].find(END) else { break };
        out.push_str(&rest[..start]);
        rest = &rest[start + end + END.len()..];
        // The block is followed by a blank line before the user's own text.
        for _ in 0..2 {
            rest = rest.strip_prefix('\n').unwrap_or(rest);
        }
    }
    out.push_str(rest);
    out
}

/// Authoritative "does this column exist?" check via `PRAGMA table_info`.
/// Used by `migrate()` to decide whether to run an `ALTER TABLE ADD COLUMN`.
/// Returns an `Err` only on genuine query failures (bad table name,
/// connection problem) — a missing column returns `Ok(false)`, which the
/// older `SELECT col FROM tbl LIMIT 0` + `.is_ok()` pattern couldn't
/// distinguish from transient lock errors.
fn has_column(conn: &rusqlite::Connection, table: &str, column: &str) -> Result<bool> {
    // PRAGMA table_info doesn't accept bound parameters, so we substitute
    // the table name into the SQL. Validate it as a SQL identifier first
    // so we can't be tricked into emitting arbitrary SQL via a future
    // caller's user-supplied table name. Migrations only ever pass
    // hard-coded table names, but the guard makes the function safe to
    // re-use.
    if !table
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
        || table.is_empty()
    {
        return Err(anyhow::anyhow!("invalid table name: {table}"));
    }
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        // PRAGMA table_info layout: (cid, name, type, notnull, dflt_value, pk).
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

// ---------------------------------------------------------------------------
// Tests.
//
// Each test opens its own `Database` in a per-test tempdir (via `tempfile`),
// so there's no shared state to coordinate and `cargo test` can run them in
// parallel. Tests cover the migration boot, basic CRUD round-trips, FK
// cascades, and the `query_only` enforcement added in v1.0.1.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    /// Open a fresh database in an ephemeral tempdir and run migrations.
    /// The `TempDir` handle must outlive the `Database`; we return both so
    /// the caller can drop them together at the end of the test.
    fn fresh_db() -> (Database, TempDir) {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("loach.db");
        let db = Database::open(&path).expect("open");
        db.migrate().expect("migrate");
        (db, dir)
    }

    /// X3-03: an erased chat's text doesn't survive in the file — not in
    /// free pages, not in the WAL.
    #[test]
    fn compacting_after_a_wipe_leaves_no_trace_of_the_erased_text() {
        let (db, dir) = fresh_db();
        let s = db.create_session("c", "ollama", "llama3", None, None).unwrap();
        let secret = "quixotic-marmalade-".repeat(200);
        db.append_message(&s.id, "user", &secret, None).unwrap();
        db.wipe_user_data().unwrap();
        db.compact();

        let needle = b"quixotic-marmalade-";
        for name in ["loach.db", "loach.db-wal"] {
            let Ok(bytes) = std::fs::read(dir.path().join(name)) else { continue };
            assert!(
                !bytes.windows(needle.len()).any(|w| w == needle),
                "{name} still holds the erased text"
            );
        }
    }

    /// A read still under way during the erase (an export) kept the erased
    /// text in the file, and on Windows so did any read before it: the
    /// pooled connection it left open had the file mapped.
    #[test]
    fn compacting_gets_past_the_pooled_readers() {
        let (db, dir) = fresh_db();
        let s = db.create_session("c", "ollama", "llama3", None, None).unwrap();
        db.append_message(&s.id, "user", &"quixotic-marmalade-".repeat(20_000), None).unwrap();
        assert!(db.empty_wal().unwrap());
        let file = dir.path().join("loach.db");
        let before = std::fs::metadata(&file).unwrap().len();
        assert_eq!(db.list_messages(&s.id).unwrap().len(), 1);
        let export = db.read_pool.read().get().unwrap();
        export.execute_batch("BEGIN; SELECT COUNT(*) FROM messages;").unwrap();
        db.wipe_user_data().unwrap();
        assert!(!db.empty_wal().unwrap());
        let export = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            export.execute_batch("ROLLBACK").unwrap();
        });
        db.compact();
        export.join().unwrap();

        let needle = b"quixotic-marmalade-";
        let bytes = std::fs::read(&file).unwrap();
        assert!((bytes.len() as u64) < before && !bytes.windows(needle.len()).any(|w| w == needle));
        assert_eq!(std::fs::metadata(dir.path().join("loach.db-wal")).unwrap().len(), 0);
        assert!(db.list_messages(&s.id).unwrap().is_empty(), "reads go on");
    }

    /// A large import's rows run past the present, a millisecond each, and
    /// the next message sorted into the middle of them.
    #[test]
    fn messages_after_a_large_import_come_after_it() {
        let (db, _dir) = fresh_db();
        let s = db.create_session("c", "ollama", "llama3", None, None).unwrap();
        let import = |n: usize| {
            let rows: Vec<_> = (0..n).map(|i| ("user".to_string(), format!("old {i}"))).collect();
            db.import_messages(&s.id, &rows, false).unwrap();
        };
        import(20_000);
        let sent = db.append_message(&s.id, "user", "new", None).unwrap();
        import(1);
        let listed = db.list_messages(&s.id).unwrap();
        assert_eq!(listed[20_000].id, sent.id);
        assert_eq!(listed[20_000].created_at, sent.created_at);
        assert_eq!(listed[20_001].content, "old 0");
        // The chat itself is as recent as it is, not days ahead.
        assert!(db.get_session(&s.id).unwrap().unwrap().updated_at <= Utc::now().timestamp_millis());
    }

    #[test]
    fn an_edited_prompt_replaces_the_old_one_and_what_followed() {
        let (db, _dir) = fresh_db();
        let a = db.create_session("a", "ollama", "m", None, None).unwrap();
        let b = db.create_session("b", "ollama", "m", None, None).unwrap();
        let first = db.append_message(&a.id, "user", "hi", None).unwrap();
        let old = db.append_message(&a.id, "user", "teh question", None).unwrap();
        let reply = db.append_message(&a.id, "assistant", "teh?", None).unwrap();
        let elsewhere = db.append_message(&b.id, "user", "other chat", None).unwrap();

        let replaces = [old.id, reply.id, elsewhere.id];
        // Nothing goes when the new prompt can't be saved.
        assert!(db.append_message_replacing("missing", "user", "x", None, &replaces).is_err());
        assert_eq!(db.list_messages(&a.id).unwrap().len(), 3);

        let new = db.append_message_replacing(&a.id, "user", "the question", None, &replaces).unwrap();
        let left: Vec<_> = db.list_messages(&a.id).unwrap().into_iter().map(|m| m.id).collect();
        assert_eq!(left, [first.id, new.id]);
        assert_eq!(db.list_messages(&b.id).unwrap().len(), 1, "another chat's row stays");
    }

    /// An unsaved MCP row of either transport, minimal but valid.
    fn mcp_draft(name: &str, transport: &str) -> McpServer {
        let stdio = transport == "stdio";
        McpServer {
            id: String::new(),
            name: name.to_string(),
            transport: transport.to_string(),
            url: if stdio { String::new() } else { "http://localhost:3000/mcp".into() },
            headers_json: if stdio { None } else { Some(r#"{"Authorization":"Bearer x"}"#.into()) },
            command: if stdio { Some("npx".into()) } else { None },
            args_json: if stdio {
                Some(r#"["-y","@modelcontextprotocol/server-filesystem"]"#.into())
            } else {
                None
            },
            env_json: if stdio { Some(r#"{"B":"2","A":"1"}"#.into()) } else { None },
            auto_approve: false,
            allowed_tools_json: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// stdio fields and the per-call approval state survive the insert →
    /// list → update round-trip; the decoded accessors give the editor and
    /// the spawner what they need without touching JSON.
    #[test]
    fn mcp_server_round_trips_stdio_fields_and_approval_state() {
        let (db, _dir) = fresh_db();
        let saved = db.upsert_mcp_server(&mcp_draft("fs", "stdio")).expect("insert");
        assert!(!saved.id.is_empty());

        let rows = db.list_mcp_servers().expect("list");
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert!(row.is_stdio());
        assert_eq!(row.command.as_deref(), Some("npx"));
        assert_eq!(row.args(), vec!["-y", "@modelcontextprotocol/server-filesystem"]);
        // Sorted by name so the fingerprint is order-independent.
        assert_eq!(
            row.env(),
            vec![("A".to_string(), "1".to_string()), ("B".to_string(), "2".to_string())]
        );
        assert!(!row.auto_approve, "prompting is the default");
        assert!(row.allowed_tools().is_empty());

        let updated = db
            .upsert_mcp_server(&McpServer {
                auto_approve: true,
                ..row.clone()
            })
            .expect("update");
        assert_eq!(updated.id, row.id, "update keeps the id");
        assert!(db.list_mcp_servers().unwrap()[0].auto_approve);

        // HTTP rows decode to empty stdio accessors rather than failing.
        let http = db.upsert_mcp_server(&mcp_draft("gh", "http")).expect("insert http");
        assert!(!http.is_stdio());
        assert!(http.args().is_empty());
        assert!(http.env().is_empty());
    }

    /// The consent dialog is keyed on what would *run*: a rename, an
    /// enable flip, or the same env in a different order is the same
    /// program; a changed argument is not.
    #[test]
    fn stdio_fingerprint_tracks_the_command_line_only() {
        let a = mcp_draft("fs", "stdio");
        let mut b = a.clone();
        b.name = "renamed".into();
        b.enabled = false;
        b.env_json = Some(r#"{"A":"1","B":"2"}"#.into());
        assert_eq!(a.stdio_fingerprint(), b.stdio_fingerprint());

        b.args_json = Some(r#"["-y","@modelcontextprotocol/server-everything"]"#.into());
        assert_ne!(a.stdio_fingerprint(), b.stdio_fingerprint());

        let mut c = a.clone();
        c.env_json = Some(r#"{"A":"1","B":"2","NODE_OPTIONS":"--require x"}"#.into());
        assert_ne!(a.stdio_fingerprint(), c.stdio_fingerprint(), "env changes what runs");
    }

    /// "Always allow" appends once, ignores repeats, and reports a vanished
    /// server as `false` rather than an error.
    #[test]
    fn add_mcp_allowed_tool_is_idempotent_and_tolerates_missing_rows() {
        let (db, _dir) = fresh_db();
        let saved = db.upsert_mcp_server(&mcp_draft("gh", "http")).expect("insert");
        assert!(db.add_mcp_allowed_tool(&saved.id, "search").unwrap());
        assert!(db.add_mcp_allowed_tool(&saved.id, "search").unwrap());
        assert!(db.add_mcp_allowed_tool(&saved.id, "list_issues").unwrap());
        assert_eq!(
            db.list_mcp_servers().unwrap()[0].allowed_tools(),
            vec!["search", "list_issues"]
        );
        assert!(!db.add_mcp_allowed_tool("no-such-server", "search").unwrap());
    }

    /// "Clear all" removes the listed memories in one go — only the scope's
    /// own, for a Space — and says how many went.
    #[test]
    fn memories_are_removed_in_bulk() {
        let (db, _dir) = fresh_db();
        let ids: Vec<String> = ["a", "b", "c"]
            .iter()
            .map(|c| db.add_global_memory(c, None, None, None).unwrap().id)
            .collect();
        assert_eq!(db.remove_global_memories(&ids[..2]).unwrap(), 2);
        let left: Vec<String> = db.list_global_memories().unwrap().into_iter().map(|m| m.id).collect();
        assert_eq!(left, [ids[2].clone()]);

        let space = db.create_space("S", "", "").unwrap();
        let m = db.add_space_memory(&space.id, "fact", None, None, None).unwrap();
        assert_eq!(db.remove_space_memories(std::slice::from_ref(&m.id), "another-space").unwrap(), 0);
        assert_eq!(db.remove_space_memories(&[m.id], &space.id).unwrap(), 1);
    }

    /// The export reads in one transaction pinned to its thread, and lets go
    /// of it when done: left pinned, every later read on that thread would
    /// still see the database as it was during the export.
    #[test]
    fn export_releases_its_read_transaction() {
        let (db, _dir) = fresh_db();
        db.create_session("before", "ollama", "llama3", None, None).unwrap();
        let snap = db.snapshot().expect("snapshot");
        assert_eq!(snap.data.sessions.len(), 1);
        db.create_session("after", "ollama", "llama3", None, None).unwrap();
        assert_eq!(db.list_sessions().unwrap().len(), 2);
        assert!(PINNED_READ.with(|p| p.borrow().is_none()));
    }

    /// stdio servers take their API keys through `env_json`; an export
    /// must scrub it exactly as it scrubs HTTP headers.
    #[test]
    fn snapshot_scrubs_stdio_env_like_http_headers() {
        let (db, _dir) = fresh_db();
        db.upsert_mcp_server(&mcp_draft("fs", "stdio")).expect("insert stdio");
        db.upsert_mcp_server(&mcp_draft("gh", "http")).expect("insert http");
        let snap = db.snapshot().expect("snapshot");
        assert_eq!(snap.data.mcp_servers.len(), 2);
        for row in &snap.data.mcp_servers {
            assert!(row.headers_json.is_none(), "{}: headers leaked", row.name);
            assert!(row.env_json.is_none(), "{}: env leaked", row.name);
        }
        // The non-secret command line still round-trips.
        let fs = snap.data.mcp_servers.iter().find(|r| r.name == "fs").unwrap();
        assert_eq!(fs.command.as_deref(), Some("npx"));
        assert!(fs.args_json.is_some());
    }

    /// Arguments are exported as typed — except a password in a URL or
    /// the value of a credential flag.
    #[test]
    fn exported_arguments_lose_their_passwords() {
        let args = serde_json::to_string(&[
            "-y",
            "@modelcontextprotocol/server-postgres",
            "postgresql://app:hunter2@db.local:5432/shop",
            "--token",
            "ghp_abc",
            "--api-key=sk-123",
            "https://example.com/a@b",
            "--verbose",
        ])
        .unwrap();
        let out: Vec<String> =
            serde_json::from_str(&redact_args_json(&args).expect("a list of strings")).unwrap();
        assert_eq!(
            out,
            [
                "-y",
                "@modelcontextprotocol/server-postgres",
                "postgresql://app:REDACTED@db.local:5432/shop",
                "--token",
                "REDACTED",
                "--api-key=REDACTED",
                "https://example.com/a@b",
                "--verbose",
            ]
        );
        assert_eq!(redact_args_json("not json"), None);
    }

    /// A row whose export replaced a credential is recognised as such, so an
    /// import can switch it off until the value is entered again; one with
    /// nothing masked isn't.
    #[test]
    fn masked_rows_are_recognised() {
        let (db, _dir) = fresh_db();
        let mut keyed = mcp_draft("pg", "stdio");
        keyed.args_json = Some(r#"["postgresql://app:hunter2@db/shop"]"#.into());
        db.upsert_mcp_server(&keyed).expect("insert");
        db.upsert_mcp_server(&mcp_draft("fs", "stdio")).expect("insert");
        let snap = db.snapshot().expect("snapshot");
        let row = |name: &str| snap.data.mcp_servers.iter().find(|r| r.name == name).expect("row");
        assert!(carries_redaction(row("pg")));
        assert!(!carries_redaction(row("fs")));
    }

    /// A key passed on its own, with no flag naming it, goes too — as the
    /// settings list masks it on screen — while ordinary arguments stay.
    #[test]
    fn exported_arguments_lose_bare_tokens() {
        let args = serde_json::to_string(&[
            "sk-proj-abc123",
            "ghp_abcdef",
            "xoxb-1-2",
            "0123456789abcdef0123456789abcdef",
            "@modelcontextprotocol/server-filesystem",
            "C:\\Users\\you\\Documents",
            "skills",
            "sk",
            "--port=8080",
        ])
        .unwrap();
        let out: Vec<String> =
            serde_json::from_str(&redact_args_json(&args).expect("a list of strings")).unwrap();
        assert_eq!(
            out,
            [
                "REDACTED",
                "REDACTED",
                "REDACTED",
                "REDACTED",
                "@modelcontextprotocol/server-filesystem",
                "C:\\Users\\you\\Documents",
                "skills",
                "sk",
                "--port=8080",
            ]
        );
    }

    /// The other places a stdio command line carries a credential — a token
    /// as the whole URL userinfo, an env assignment for `docker run -e`, an
    /// auth header, a key in the query — lose it too, while flags that only
    /// contain "auth" in a longer word keep their values.
    #[test]
    fn exported_arguments_lose_tokens_in_env_headers_and_queries() {
        let args = serde_json::to_string(&vec![
            "https://ghp_abc@github.com/org/repo",
            "-e",
            "GITHUB_TOKEN=ghp_abc",
            "-e",
            "GITHUB_PERSONAL_ACCESS_TOKEN",
            "--env=OPENAI_API_KEY=sk-123",
            "--header",
            "Authorization: Bearer abc",
            "--header=X-Api-Key: abc",
            "-H",
            "X-Request-Id: 42",
            "https://mcp.example.com/sse?api_key=sk-123&region=eu",
            "--author",
            "Jane",
            "--authority=ca.example.com",
            "--auth",
            "hunter2",
            // `key`-named, and the rest of B2-03's shapes.
            "--key",
            "sk-live-1",
            "-e",
            "OPENAI_KEY=sk-2",
            "--private-key",
            "pk-3",
            "--accesskey=ak-4",
            "--credentials",
            "c-5",
            "-H",
            "Cookie: session=c-6",
            "-e",
            "GITHUB_PAT=ghp_7",
            "--keyspace",
            "main",
            "--sort-order",
            "asc",
        ])
        .unwrap();
        let out: Vec<String> =
            serde_json::from_str(&redact_args_json(&args).expect("a list of strings")).unwrap();
        assert_eq!(
            out,
            [
                "https://REDACTED@github.com/org/repo",
                "-e",
                "GITHUB_TOKEN=REDACTED",
                "-e",
                "GITHUB_PERSONAL_ACCESS_TOKEN",
                "--env=OPENAI_API_KEY=REDACTED",
                "--header",
                "Authorization: REDACTED",
                "--header=X-Api-Key: REDACTED",
                "-H",
                "X-Request-Id: 42",
                "https://mcp.example.com/sse?api_key=REDACTED&region=eu",
                "--author",
                "Jane",
                "--authority=ca.example.com",
                "--auth",
                "REDACTED",
                "--key",
                "REDACTED",
                "-e",
                "OPENAI_KEY=REDACTED",
                "--private-key",
                "REDACTED",
                "--accesskey=REDACTED",
                "--credentials",
                "REDACTED",
                "-H",
                "Cookie: REDACTED",
                "-e",
                "GITHUB_PAT=REDACTED",
                "--keyspace",
                "main",
                "--sort-order",
                "asc",
            ]
        );
    }

    /// An HTTP server's URL loses its userinfo (a bare token included) and
    /// its query values in an export, but keeps everything that says which
    /// endpoint it is — and still parses, so the row imports again.
    #[test]
    fn exported_http_urls_lose_their_credentials() {
        for (url, want) in [
            ("https://ghp_abc@github.com/mcp", "https://REDACTED@github.com/mcp"),
            ("https://me:hunter2@host.local:8443/mcp", "https://REDACTED@host.local:8443/mcp"),
            (
                "https://mcp.example.com/sse?api_key=sk-123&region=eu&flag",
                "https://mcp.example.com/sse?api_key=REDACTED&region=REDACTED&flag",
            ),
            ("http://localhost:3000/mcp", "http://localhost:3000/mcp"),
            ("https://example.com/a@b?k=", "https://example.com/a@b?k="),
            ("", ""),
        ] {
            let out = redact_http_url(url);
            assert_eq!(out, want, "{url}");
            if !url.is_empty() {
                reqwest::Url::parse(&out).expect("a redacted URL still parses");
            }
        }

        let (db, _dir) = fresh_db();
        let mut row = mcp_draft("gh", "http");
        row.url = "https://ghp_abc@api.example.com/mcp?token=t0k".into();
        db.upsert_mcp_server(&row).expect("insert");
        db.update_provider_connection("ollama", "Ollama", "https://me:hunter2@gpu.lan", true).expect("save");
        let snap = db.snapshot().expect("snapshot");
        assert!(snap.data.provider_connections.iter().any(|c| c.base_url == "https://REDACTED@gpu.lan"));
        assert_eq!(
            snap.data.mcp_servers[0].url,
            "https://REDACTED@api.example.com/mcp?token=REDACTED"
        );
    }

    /// Forking above the end of a compacted range: the summary covers turns
    /// the fork doesn't get, so the fork drops it and un-hides the turns it
    /// did copy. Forking below the range keeps both.
    #[test]
    fn fork_before_the_compacted_range_drops_the_summary() {
        let (db, _dir) = fresh_db();
        let s = db.create_session("c", "ollama", "llama3", None, None).unwrap();
        let ids: Vec<String> = (0..6)
            .map(|i| {
                let role = if i % 2 == 0 { "user" } else { "assistant" };
                db.append_message(&s.id, role, &format!("m{i}"), None).unwrap().id
            })
            .collect();
        db.mark_messages_compacted(&s.id, &ids[..4]).unwrap();
        db.update_session_system_prompt(
            &s.id,
            "[Loach: earlier conversation summary]\n- m0..m3\n[End of Loach summary]\n\nBe terse.",
        )
        .unwrap();

        let early = db.fork_session(&s.id, Some(&ids[1])).unwrap();
        assert_eq!(early.system_prompt.as_deref(), Some("Be terse."));
        let copied = db.list_messages(&early.id).unwrap();
        assert_eq!(copied.len(), 2);
        assert!(copied.iter().all(|m| m.compacted_at.is_none()), "copies stayed hidden");
        assert_eq!(
            db.get_session(&early.id).unwrap().unwrap().system_prompt.as_deref(),
            Some("Be terse.")
        );

        let late = db.fork_session(&s.id, Some(&ids[4])).unwrap();
        assert!(late.system_prompt.unwrap().starts_with("[Loach: earlier conversation summary]"));
        let copied = db.list_messages(&late.id).unwrap();
        assert_eq!(copied.iter().filter(|m| m.compacted_at.is_some()).count(), 4);
    }

    /// A workspace root is local to this machine, so it must not travel in
    /// a snapshot — neither out (someone else's model learning your paths)
    /// nor back in (a hand-edited export granting a directory nobody picked).
    #[test]
    fn snapshot_scrubs_and_never_restores_the_workspace_root() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("coding", "ollama", "llama3", None, None)
            .expect("session");
        db.set_session_workspace_root(&s.id, Some("/home/me/project"))
            .expect("set root");
        assert_eq!(
            db.get_session(&s.id).unwrap().unwrap().workspace_root.as_deref(),
            Some("/home/me/project"),
            "the root should round-trip through the session row"
        );

        let mut snap = db.snapshot().expect("snapshot");
        assert!(
            snap.data.sessions.iter().all(|r| r.workspace_root.is_none()),
            "workspace_root leaked into the export"
        );

        // Even if the file is edited to put one back, restore must drop it.
        snap.data.sessions[0].workspace_root = Some("/etc".to_string());
        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).expect("restore");
        assert_eq!(
            db2.get_session(&s.id).unwrap().unwrap().workspace_root,
            None,
            "a hand-edited snapshot granted a workspace root"
        );
    }

    /// Exports carry the v2 tag (so a 1.5 build, which reads only v1,
    /// refuses them instead of restoring them without the Library); this
    /// build still reads v1.
    #[test]
    fn snapshots_are_tagged_v4_and_older_ones_still_restore() {
        let (db, _dir) = fresh_db();
        assert_eq!(db.snapshot().expect("snapshot").schema, "loach/v4");
        assert!(is_supported_snapshot_schema("loach/v1"));
        assert!(is_supported_snapshot_schema("loach/v2"));
        assert!(is_supported_snapshot_schema("loach/v3"));
        assert!(is_supported_snapshot_schema("loach/v4"));
        assert!(!is_supported_snapshot_schema("loach/v5"));
        assert!(!is_supported_snapshot_schema(""));
    }

    fn agent_on(provider: &str, model: &str) -> AgentFields {
        AgentFields {
            name: "Coder".into(),
            icon: "bot".into(),
            instructions: String::new(),
            provider: Some(provider.into()),
            model: Some(model.into()),
            params_json: None,
            tools_json: None,
            max_rounds: 10,
            description: String::new(),
            delegatable: false,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        }
    }

    fn connection(id: &str, url: &str) -> ProviderConnection {
        ProviderConnection {
            id: id.into(),
            kind: "openai".into(),
            preset: Some("custom".into()),
            name: id.to_uppercase(),
            base_url: url.into(),
            enabled: true,
            sort_order: 0,
            options_json: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    /// Upgrading a 1.8.0 database: both providers become rows under their
    /// old ids, with the URLs the settings held, the two settings go, and
    /// every reference to a provider — a chat's, an agent's, a Space's, a
    /// snippet's, the default-model settings — still names one.
    #[test]
    fn upgrading_seeds_the_two_providers_and_every_reference_still_resolves() {
        let (db, _dir) = fresh_db();
        db.drop_provider_connections_for_test();
        for (k, v) in [
            ("ollama_base_url", "http://gpu.lan:11434"),
            ("openai_base_url", "http://localhost:1234/v1"),
            ("default_provider", "openai"),
            ("default_model_choice", "model:ollama:qwen3:8b"),
            ("embedding_provider", "ollama"),
            ("theme", "light"),
        ] {
            db.set_setting(k, v).unwrap();
        }
        let chat = db.create_session("c", "openai", "qwen3-8b", None, None).unwrap();
        let agent = db.create_agent(&agent_on("ollama", "llama3")).unwrap();
        let sp = db.create_space("Work", "", "").unwrap();
        db.update_space(&sp.id, "Work", "", "", Some("openai"), Some("m"), None, None).unwrap();
        db.create_snippet("s", "p", None, Some("ollama"), Some("m")).unwrap();

        db.migrate().expect("migrate a 1.8.0 database");

        let rows = db.list_provider_connections().unwrap();
        let ids: Vec<&str> = rows.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["ollama", "openai"]);
        assert_eq!((rows[0].kind.as_str(), rows[0].base_url.as_str()), ("ollama", "http://gpu.lan:11434"));
        assert_eq!((rows[1].kind.as_str(), rows[1].base_url.as_str()), ("openai", "http://localhost:1234/v1"));
        assert_eq!(db.get_setting("ollama_base_url").unwrap(), None);
        assert_eq!(db.get_setting("openai_base_url").unwrap(), None);
        assert_eq!(db.get_setting("theme").unwrap().as_deref(), Some("light"));

        let resolves = |id: &str| crate::providers::registry::endpoint(&db, id).is_ok();
        assert!(resolves(&db.get_session(&chat.id).unwrap().unwrap().provider));
        assert!(resolves(db.get_agent(&agent.id).unwrap().unwrap().provider.as_deref().unwrap()));
        let space = db.list_spaces().unwrap().into_iter().find(|s| s.id == sp.id).unwrap();
        assert!(resolves(space.default_provider.as_deref().unwrap()));
        assert!(resolves(db.list_snippets().unwrap()[0].provider.as_deref().unwrap()));
        for key in ["default_provider", "embedding_provider"] {
            assert!(resolves(&db.get_setting(key).unwrap().unwrap()), "{key}");
        }

        // Once seeded, a later launch adds nothing and keeps what changed.
        db.update_provider_connection("openai", "LM Studio", "http://localhost:1234/v1", true).unwrap();
        db.migrate().unwrap();
        assert_eq!(db.list_provider_connections().unwrap().len(), 2);
        assert_eq!(db.get_provider_connection("openai").unwrap().unwrap().name, "LM Studio");
    }

    /// A fresh install starts with the defaults 1.8.0 had.
    #[test]
    fn a_fresh_install_gets_ollama_and_openai_at_their_defaults() {
        let (db, _dir) = fresh_db();
        let rows = db.list_provider_connections().unwrap();
        let got: Vec<(&str, &str)> = rows.iter().map(|c| (c.id.as_str(), c.base_url.as_str())).collect();
        assert_eq!(got, [("ollama", "http://localhost:11434"), ("openai", "https://api.openai.com/v1")]);
    }

    /// A backup from before connections restores its two URL settings as
    /// the two rows, and an agent's model naming one is kept.
    #[test]
    fn restoring_a_pre_2_0_backup_maps_its_urls_onto_rows() {
        let (db, _dir) = fresh_db();
        db.create_agent(&agent_on("openai", "gpt-x")).unwrap();
        let mut snap = db.snapshot().unwrap();
        snap.schema = "loach/v3".into();
        snap.data.provider_connections.clear();
        snap.data.settings = vec![
            ("ollama_base_url".into(), "http://gpu.lan:11434".into()),
            ("openai_base_url".into(), "https://openrouter.ai/api/v1".into()),
            ("theme".into(), "light".into()),
        ];

        let (db2, _dir2) = fresh_db();
        db2.create_provider_connection(connection("gemini", "https://g")).unwrap();
        db2.restore_snapshot(&snap).expect("restore");
        let rows = db2.list_provider_connections().unwrap();
        let got: Vec<(&str, &str)> = rows.iter().map(|c| (c.id.as_str(), c.base_url.as_str())).collect();
        assert_eq!(got, [("ollama", "http://gpu.lan:11434"), ("openai", "https://openrouter.ai/api/v1")]);
        // The URL settings never land as settings.
        assert_eq!(db2.get_setting("ollama_base_url").unwrap(), None);
        assert_eq!(db2.get_setting("theme").unwrap().as_deref(), Some("light"));
        let agent = &db2.list_agents().unwrap()[0];
        assert_eq!((agent.provider.as_deref(), agent.model.as_deref()), (Some("openai"), Some("gpt-x")));
    }

    /// A 2.0 export carries its connections (no keys) and restores them;
    /// an agent on a connection the backup lacks loses only its model; the
    /// Ollama row is there whatever the backup says.
    #[test]
    fn connections_round_trip_through_an_export() {
        let (db, _dir) = fresh_db();
        db.create_provider_connection(connection("lm-studio", "http://localhost:1234/v1")).unwrap();
        db.create_agent(&agent_on("lm-studio", "qwen3")).unwrap();
        db.create_agent(&agent_on("gone", "m")).unwrap();
        let mut snap = db.snapshot().unwrap();
        let json = serde_json::to_string(&snap).unwrap();
        assert!(json.contains("\"provider_connections\""));
        assert!(!json.contains("ollama_base_url"));

        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).unwrap();
        assert_eq!(db2.list_provider_connections().unwrap(), db.list_provider_connections().unwrap());
        let agents = db2.list_agents().unwrap();
        let on = |p: &str| agents.iter().find(|a| a.model.is_some() && a.provider.as_deref() == Some(p)).is_some();
        assert!(on("lm-studio"));
        assert!(!on("gone"));

        snap.data.provider_connections.retain(|c| c.id != "ollama");
        db2.restore_snapshot(&snap).unwrap();
        assert!(db2.get_provider_connection("ollama").unwrap().is_some());
    }

    /// Model settings: saved per connection and model, replaced on the next
    /// save, gone when nothing is left in them; wrong-typed parameters are
    /// refused as an agent's are.
    #[test]
    fn model_settings_save_replace_and_clear() {
        let (db, _dir) = fresh_db();
        assert!(db.list_model_settings().unwrap().is_empty());
        let saved = db
            .save_model_settings("ollama", "qwen3:4b", Some("Be brief."), Some(r#"{"temperature":0.2,"think":false}"#))
            .unwrap()
            .expect("stored");
        assert_eq!(saved.system_prompt.as_deref(), Some("Be brief."));
        db.save_model_settings("builtin", "Qwen3.5-2B-GGUF", None, Some(r#"{"think":true}"#)).unwrap();
        // Same model id on another connection is another row.
        db.save_model_settings("openai", "qwen3:4b", None, Some(r#"{"num_ctx":65536}"#)).unwrap();
        assert_eq!(db.list_model_settings().unwrap().len(), 3);

        // A save replaces the row; a blank prompt and `{}` are nothing.
        db.save_model_settings("ollama", "qwen3:4b", Some("  "), Some(r#"{"num_gpu":20,"num_thread":8}"#)).unwrap();
        let row = db.get_model_settings("ollama", "qwen3:4b").unwrap().unwrap();
        assert_eq!(row.system_prompt, None);
        assert_eq!(row.params_json.as_deref(), Some(r#"{"num_gpu":20,"num_thread":8}"#));
        assert_eq!(db.save_model_settings("ollama", "qwen3:4b", None, Some("{}")).unwrap(), None);
        assert_eq!(db.get_model_settings("ollama", "qwen3:4b").unwrap(), None);

        // Refused: parameters of the wrong type or shape, a bad id, no model.
        assert!(db.save_model_settings("ollama", "m", None, Some(r#"{"temperature":"hot"}"#)).is_err());
        assert!(db.save_model_settings("ollama", "m", None, Some("[1]")).is_err());
        assert!(db.save_model_settings("ollama", "m", None, Some("{not json")).is_err());
        assert!(db.save_model_settings("Bad/Id", "m", Some("x"), None).is_err());
        assert!(db.save_model_settings("ollama", " ", Some("x"), None).is_err());
        assert_eq!(db.list_model_settings().unwrap().len(), 2);
    }

    /// An export carries the model settings and a restore brings them back,
    /// leaving out a row the save would refuse; a reset clears them.
    #[test]
    fn model_settings_round_trip_through_an_export() {
        let (db, _dir) = fresh_db();
        db.save_model_settings("ollama", "gemma4:e2b", Some("Answer in French."), Some(r#"{"top_k":20}"#)).unwrap();
        db.save_model_settings("builtin", "Qwen3.5-2B-GGUF", None, Some(r#"{"think":false}"#)).unwrap();
        let mut snap = db.snapshot().unwrap();
        assert!(serde_json::to_string(&snap).unwrap().contains("\"model_settings\""));
        snap.data.model_settings.push(ModelSettings {
            provider_id: "ollama".into(),
            model_id: "bad".into(),
            system_prompt: None,
            params_json: Some(r#"{"seed":"x"}"#.into()),
            updated_at: 1,
        });
        snap.data.model_settings.push(ModelSettings {
            provider_id: "ollama".into(),
            model_id: "empty".into(),
            system_prompt: Some(" ".into()),
            params_json: None,
            updated_at: 1,
        });

        let (db2, _dir2) = fresh_db();
        db2.save_model_settings("ollama", "replaced-by-the-restore", Some("x"), None).unwrap();
        db2.restore_snapshot(&snap).unwrap();
        assert_eq!(db2.list_model_settings().unwrap(), db.list_model_settings().unwrap());

        // A backup from before model settings restores with none.
        snap.data.model_settings.clear();
        db2.restore_snapshot(&snap).unwrap();
        assert!(db2.list_model_settings().unwrap().is_empty());

        db.wipe_all().unwrap();
        assert!(db.list_model_settings().unwrap().is_empty());
    }

    /// A factory reset puts the connections back to a fresh install's.
    #[test]
    fn a_factory_reset_restores_the_default_connections() {
        let (db, _dir) = fresh_db();
        db.create_provider_connection(connection("gemini", "https://g")).unwrap();
        db.update_provider_connection("ollama", "Ollama", "http://gpu.lan:11434", false).unwrap();
        db.wipe_all().unwrap();
        let rows = db.list_provider_connections().unwrap();
        let got: Vec<(&str, &str, bool)> =
            rows.iter().map(|c| (c.id.as_str(), c.base_url.as_str(), c.enabled)).collect();
        assert_eq!(
            got,
            [("ollama", "http://localhost:11434", true), ("openai", "https://api.openai.com/v1", true)]
        );
        // An erase keeps them, as it keeps settings.
        db.create_provider_connection(connection("gemini", "https://g")).unwrap();
        db.wipe_user_data().unwrap();
        assert!(db.get_provider_connection("gemini").unwrap().is_some());
    }

    #[test]
    fn restoring_a_backup_with_the_same_chat_twice_says_so_and_changes_nothing() {
        let (db, _dir) = fresh_db();
        db.create_session("chat", "ollama", "llama3", None, None).unwrap();
        let mut snap = db.snapshot().unwrap();
        snap.data.sessions.push(snap.data.sessions[0].clone());

        let error = db.restore_snapshot(&snap).unwrap_err().to_string();
        assert!(error.contains("there twice (sessions.id)"), "{error}");
        assert_eq!(db.list_sessions().unwrap().len(), 1);
    }

    /// A snapshot that names a Space, folder or fork source it doesn't carry
    /// restores with those pointers cleared, and rows whose required parent
    /// is missing are dropped — FK enforcement is off for the restore, so
    /// nothing else would settle them.
    #[test]
    fn restore_settles_references_the_snapshot_does_not_carry() {
        let (db, _dir) = fresh_db();
        let sp = db.create_space("Work", "", "").unwrap();
        let f = db.create_folder("Research").unwrap();
        let src = db
            .create_session("src", "ollama", "llama3", None, Some(&sp.id))
            .unwrap();
        db.set_session_folder(&src.id, Some(&f.id)).unwrap();
        db.append_message(&src.id, "user", "hi", None).unwrap();
        let fork = db.fork_session(&src.id, None).unwrap();
        db.add_space_file(&sp.id, "f.txt", "text/plain", "text", "x", 1, 0)
            .unwrap();

        let mut snap = db.snapshot().unwrap();
        // Trim the parents out, as a hand-edited export might.
        snap.data.spaces.clear();
        snap.data.folders.clear();
        snap.data.sessions.retain(|s| s.id != src.id);

        let (db2, _dir2) = fresh_db();
        let stats = db2.restore_snapshot(&snap).expect("restore");
        // Counted as restored, not as in the file: a message and a file went.
        assert_eq!((stats.sessions, stats.messages, stats.space_files, stats.left_out), (1, 1, 0, 2));
        let kept = db2.get_session(&fork.id).unwrap().expect("the fork is kept");
        assert_eq!(kept.space_id, None);
        assert_eq!(kept.folder_id, None);
        assert_eq!(kept.forked_from_session_id, None);
        assert_eq!(db2.list_messages(&fork.id).unwrap().len(), 1);
        assert!(db2.list_messages(&src.id).unwrap().is_empty(), "orphan messages dropped");
        assert!(db2.all_space_files().unwrap().is_empty(), "orphan files dropped");
        let violations: i64 = db2
            .conn
            .lock()
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(violations, 0);
    }

    /// The `encode` tool was `base64` up to 1.8: an agent saved with it then
    /// keeps the tool.
    #[test]
    fn an_agents_base64_tool_is_read_as_encode() {
        let (db, _dir) = fresh_db();
        let agent = db
            .create_agent(&AgentFields {
                name: "Old".into(),
                icon: "bot".into(),
                instructions: String::new(),
                provider: None,
                model: None,
                params_json: None,
                tools_json: Some(r#"["builtin:base64","mcp:srv:base64"]"#.into()),
                max_rounds: 5,
                description: String::new(),
                delegatable: false,
                tone_id: None,
                starters_json: None,
                memory: true,
                skills_json: None,
            })
            .unwrap();
        let want = Some(r#"["builtin:encode","mcp:srv:base64"]"#);
        assert_eq!(db.get_agent(&agent.id).unwrap().unwrap().tools_json.as_deref(), want);
        assert_eq!(db.list_agents().unwrap()[0].tools_json.as_deref(), want);
    }

    /// Agents come back with the chats and Spaces naming them; a name the
    /// snapshot doesn't carry goes back to no agent, a built-in one stays,
    /// and a round limit out of range is pulled back into it.
    #[test]
    fn restore_carries_agents_and_clears_the_ones_it_does_not() {
        let (db, _dir) = fresh_db();
        let fields = |name: &str| AgentFields {
            name: name.into(),
            icon: "bot".into(),
            instructions: "Be brief.".into(),
            provider: Some("ollama".into()),
            model: Some("llama3".into()),
            params_json: None,
            tools_json: Some(r#"["builtin:calculate"]"#.into()),
            max_rounds: 5,
            description: "Answers briefly.".into(),
            delegatable: true,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        };
        let kept = db.create_agent(&fields("Kept")).unwrap();
        let dropped = db.create_agent(&fields("Dropped")).unwrap();
        let sp = db.create_space("Work", "", "").unwrap();
        db.set_space_default_agent(&sp.id, Some(&kept.id)).unwrap();
        let a = db.create_session("a", "ollama", "llama3", None, None).unwrap();
        let b = db.create_session("b", "ollama", "llama3", None, None).unwrap();
        let c = db.create_session("c", "ollama", "llama3", None, None).unwrap();
        db.set_session_agent(&a.id, Some(&kept.id)).unwrap();
        db.set_session_agent(&b.id, Some(&dropped.id)).unwrap();
        db.set_session_agent(&c.id, Some("builtin:translator")).unwrap();
        let fork = db.fork_session(&a.id, None).unwrap();
        assert_eq!(fork.agent_id.as_deref(), Some(kept.id.as_str()));

        let mut snap = db.snapshot().unwrap();
        snap.data.agents.retain(|x| x.id != dropped.id);
        snap.data.agents[0].max_rounds = 500;

        let (db2, _dir2) = fresh_db();
        let stats = db2.restore_snapshot(&snap).expect("restore");
        assert_eq!(stats.agents, 1);
        let restored = db2.get_agent(&kept.id).unwrap().expect("agent restored");
        assert_eq!(restored.tools_json, kept.tools_json);
        assert_eq!(restored.max_rounds, crate::agent::MAX_ROUNDS_LIMIT);
        assert_eq!((restored.description.as_str(), restored.delegatable), ("Answers briefly.", true));
        let agent_of = |id: &str| db2.get_session(id).unwrap().unwrap().agent_id;
        assert_eq!(agent_of(&a.id).as_deref(), Some(kept.id.as_str()));
        assert_eq!(agent_of(&fork.id).as_deref(), Some(kept.id.as_str()));
        assert_eq!(agent_of(&b.id), None);
        assert_eq!(agent_of(&c.id).as_deref(), Some("builtin:translator"));
        assert_eq!(
            db2.get_space(&sp.id).unwrap().unwrap().default_agent_id.as_deref(),
            Some(kept.id.as_str())
        );

        db2.wipe_user_data().unwrap();
        assert!(db2.list_agents().unwrap().is_empty());
    }

    /// What an agent brings beyond its prompt: its chats and Spaces are
    /// counted, its folder never leaves the machine, and its Library links
    /// travel with it.
    #[test]
    fn an_agents_usage_folder_and_sources() {
        let (db, _dir) = fresh_db();
        let fields = AgentFields {
            name: "Reader".into(),
            icon: "bot".into(),
            instructions: String::new(),
            provider: None,
            model: None,
            params_json: None,
            tools_json: None,
            max_rounds: 10,
            description: String::new(),
            delegatable: false,
            tone_id: Some("direct".into()),
            starters_json: Some(r#"["Hi"]"#.into()),
            memory: false,
            skills_json: Some(r#"["pdf"]"#.into()),
        };
        let agent = db.create_agent(&fields).unwrap();
        let a = db.create_session("a", "ollama", "m", None, None).unwrap();
        let b = db.create_session("b", "ollama", "m", None, None).unwrap();
        db.set_session_agent(&a.id, Some(&agent.id)).unwrap();
        db.set_session_agent(&b.id, Some(&agent.id)).unwrap();
        let sp = db.create_space("Work", "", "").unwrap();
        db.set_space_default_agent(&sp.id, Some(&agent.id)).unwrap();
        db.set_session_agent(&db.create_session("c", "ollama", "m", None, None).unwrap().id, Some("builtin:translator"))
            .unwrap();
        let mut usage = db.agent_usage().unwrap();
        // The saved agent first. Not by id: its random one sorts after
        // `builtin:` a quarter of the time (a first digit of c–f).
        usage.sort_by_key(|u| u.agent_id.starts_with("builtin:"));
        assert_eq!(
            usage,
            [
                AgentUsage { agent_id: agent.id.clone(), chats: 2, spaces: 1 },
                AgentUsage { agent_id: "builtin:translator".into(), chats: 1, spaces: 0 },
            ]
        );

        assert!(db.set_agent_workspace_root(&agent.id, Some("/home/me/project")).unwrap());
        let item = db
            .create_library_item(&library::NewLibraryItem {
                kind: "text",
                title: "Notes",
                mime: "text/plain",
                media: "text",
                content: "hello",
                size: 5,
                url: None,
                fetched_at: None,
                truncated: false,
            }, None)
            .unwrap();
        db.add_library_sources(library::SourceOwner::Agent, &agent.id, std::slice::from_ref(&item.id), &[]).unwrap();
        // Deleting the item says the agent would lose it.
        assert_eq!(db.library_usage(std::slice::from_ref(&item.id), &[]).unwrap().agents, ["Reader"]);
        // Saving the agent's fields leaves its folder alone.
        db.update_agent(&agent.id, &fields).unwrap();
        let stored = db.get_agent(&agent.id).unwrap().unwrap();
        assert_eq!(stored.workspace_root.as_deref(), Some("/home/me/project"));
        assert_eq!((stored.tone_id.as_deref(), stored.memory), (Some("direct"), false));

        let mut snap = db.snapshot().unwrap();
        assert!(snap.data.agents.iter().all(|x| x.workspace_root.is_none()), "the folder leaked into the export");
        assert_eq!(snap.data.agents[0].skills_json.as_deref(), Some(r#"["pdf"]"#));
        // A backup's preloaded skills are screened as a chat's are.
        snap.data.agents[0].skills_json = Some(r#"["pdf","Bad Name","pdf","con"]"#.into());
        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).unwrap();
        let restored = db2.get_agent(&agent.id).unwrap().unwrap();
        assert_eq!(restored.workspace_root, None);
        assert_eq!(restored.starters_json.as_deref(), Some(r#"["Hi"]"#));
        assert_eq!(restored.skills_json.as_deref(), Some(r#"["pdf"]"#));
        assert_eq!(db2.list_library_sources(library::SourceOwner::Agent, &agent.id).unwrap().len(), 1);

        db2.delete_agent(&agent.id).unwrap();
        assert!(db2.all_library_sources(library::SourceOwner::Agent).unwrap().is_empty(), "links go with the agent");
    }

    /// A deleted agent leaves the tool lists of the agents that could hand
    /// it tasks; the rest of each list stays.
    #[test]
    fn a_deleted_agent_leaves_the_lists_that_named_it() {
        let (db, _dir) = fresh_db();
        let fields = |name: &str, tools: Option<String>| AgentFields {
            name: name.into(),
            icon: "bot".into(),
            instructions: String::new(),
            provider: None,
            model: None,
            params_json: None,
            tools_json: tools,
            max_rounds: 10,
            description: String::new(),
            delegatable: true,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        };
        let sub = db.create_agent(&fields("Sub", None)).unwrap();
        let other = db.create_agent(&fields("Other", None)).unwrap();
        let list = format!(r#"["builtin:read_file","agent:{}","agent:{}"]"#, sub.id, other.id);
        let caller = db.create_agent(&fields("Caller", Some(list))).unwrap();
        let open = db.create_agent(&fields("Open", None)).unwrap();

        db.delete_agent(&sub.id).unwrap();
        let tools = db.get_agent(&caller.id).unwrap().unwrap().tools_json.unwrap();
        assert_eq!(tools, format!(r#"["builtin:read_file","agent:{}"]"#, other.id));
        assert_eq!(db.get_agent(&open.id).unwrap().unwrap().tools_json, None, "no list stays no list");
    }

    /// The setters refuse an unknown `retrieval_mode`, but a snapshot never
    /// passes them; restore falls back instead of storing a value the Space
    /// page can't label.
    #[test]
    fn restore_replaces_unknown_retrieval_modes() {
        let (db, _dir) = fresh_db();
        let sp = db.create_space("Work", "", "").unwrap();
        let s = db
            .create_session("t", "ollama", "llama3", None, Some(&sp.id))
            .unwrap();
        let mut snap = db.snapshot().unwrap();
        snap.data.spaces[0].retrieval_mode = "bogus".into();
        snap.data.sessions[0].retrieval_mode = Some("bogus".into());

        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).expect("restore");
        assert_eq!(db2.get_space(&sp.id).unwrap().unwrap().retrieval_mode, "auto");
        assert_eq!(db2.get_session(&s.id).unwrap().unwrap().retrieval_mode, None);

        // Known values pass through untouched.
        snap.data.spaces[0].retrieval_mode = "retrieval".into();
        snap.data.sessions[0].retrieval_mode = Some("full".into());
        db2.restore_snapshot(&snap).expect("restore again");
        assert_eq!(db2.get_space(&sp.id).unwrap().unwrap().retrieval_mode, "retrieval");
        assert_eq!(
            db2.get_session(&s.id).unwrap().unwrap().retrieval_mode.as_deref(),
            Some("full")
        );
    }

    #[test]
    fn image_scaling_accepts_only_what_the_ui_offers() {
        let ok = r#"{"enabled":true,"mode":"px","px":1024,"percent":50}"#;
        assert_eq!(normalize_image_scaling(ok).as_deref(), Some(ok));
        // Re-encoded, so key order and whitespace don't matter.
        assert_eq!(
            normalize_image_scaling(r#"{ "percent": 25, "px": 64, "mode": "percent", "enabled": false }"#)
                .as_deref(),
            Some(r#"{"enabled":false,"mode":"percent","px":64,"percent":25}"#)
        );
        for bad in [
            "",
            "null",
            r#"{"enabled":true,"mode":"px","px":1024}"#,
            r#"{"enabled":true,"mode":"zoom","px":1024,"percent":50}"#,
            r#"{"enabled":true,"mode":"px","px":32,"percent":50}"#,
            r#"{"enabled":true,"mode":"px","px":9000,"percent":50}"#,
            r#"{"enabled":true,"mode":"percent","px":1024,"percent":0}"#,
            r#"{"enabled":true,"mode":"percent","px":1024,"percent":150}"#,
            r#"{"enabled":true,"mode":"px","px":1024,"percent":50,"extra":1}"#,
        ] {
            assert_eq!(normalize_image_scaling(bad), None, "{bad}");
        }
    }

    #[test]
    fn image_scaling_round_trips_and_restores_screened() {
        let (db, _dir) = fresh_db();
        let sp = db.create_space("Work", "", "").unwrap();
        let s = db
            .create_session("t", "ollama", "llama3", None, Some(&sp.id))
            .unwrap();
        let json = r#"{"enabled":true,"mode":"percent","px":1024,"percent":40}"#;
        db.set_space_image_scaling(&sp.id, Some(json)).unwrap();
        db.set_session_image_scaling(&s.id, Some(json)).unwrap();
        assert_eq!(db.get_space(&sp.id).unwrap().unwrap().image_scaling_json.as_deref(), Some(json));
        assert_eq!(db.get_session(&s.id).unwrap().unwrap().image_scaling_json.as_deref(), Some(json));
        // A fork keeps the chat's own setting.
        let fork = db.fork_session(&s.id, None).unwrap();
        assert_eq!(fork.image_scaling_json.as_deref(), Some(json));

        let mut snap = db.snapshot().unwrap();
        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).expect("restore");
        assert_eq!(db2.get_space(&sp.id).unwrap().unwrap().image_scaling_json.as_deref(), Some(json));

        // Anything the setters wouldn't take goes back to inheriting.
        snap.data.spaces[0].image_scaling_json = Some("bogus".into());
        for s in &mut snap.data.sessions {
            s.image_scaling_json = Some(r#"{"enabled":true,"mode":"px","px":1,"percent":50}"#.into());
        }
        db2.restore_snapshot(&snap).expect("restore again");
        assert_eq!(db2.get_space(&sp.id).unwrap().unwrap().image_scaling_json, None);
        assert_eq!(db2.get_session(&s.id).unwrap().unwrap().image_scaling_json, None);

        db.set_session_image_scaling(&s.id, None).unwrap();
        assert_eq!(db.get_session(&s.id).unwrap().unwrap().image_scaling_json, None);
    }

    #[test]
    fn workspace_root_clears_back_to_none() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("coding", "ollama", "llama3", None, None)
            .expect("session");
        db.set_session_workspace_root(&s.id, Some("/tmp/x")).unwrap();
        db.set_session_workspace_root(&s.id, None).unwrap();
        assert_eq!(db.get_session(&s.id).unwrap().unwrap().workspace_root, None);
    }

    /// A pre-1.5 export has no transport / approval fields at all; it must
    /// still deserialise (as an HTTP row that prompts) and restore.
    #[test]
    fn legacy_mcp_snapshot_rows_default_to_http_and_prompting() {
        let raw = r#"{"id":"m1","name":"old","url":"http://localhost:1/mcp",
                      "headers_json":null,"enabled":true,"created_at":1,"updated_at":1}"#;
        let row: McpServer = serde_json::from_str(raw).expect("legacy row parses");
        assert_eq!(row.transport, "http");
        assert!(!row.auto_approve);
        assert!(row.command.is_none());
    }

    /// Guards the `storage_stats` SQL. Every bucket names tables and columns
    /// as string literals, so a rename that `cargo check` waves through would
    /// otherwise only surface as a runtime error in the Settings tile.
    ///
    /// Also pins the octet-vs-character distinction: the message content here
    /// is deliberately non-ASCII, which a plain `LENGTH()` would under-count.
    #[test]
    fn storage_stats_counts_rows_and_octets() {
        let (db, _dir) = fresh_db();

        let empty = db.storage_stats().expect("stats on empty db");
        assert_eq!(empty.messages, 0);
        assert_eq!(empty.message_bytes, 0);
        assert!(empty.db_bytes > 0, "an open database is never zero-length");

        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        // 5 chars, 10 octets in UTF-8 — the gap a character count would miss.
        db.append_message(&s.id, "user", "źdźbło", Some("[\"att\"]"))
            .expect("message");
        // Reasoning, tool calls and metrics are part of the transcript too.
        let reply = db.append_message(&s.id, "assistant", "ok", None).expect("reply");
        db.update_message(&reply.id, &s.id, "ok", Some("hmm"), Some("{}"), Some("[]"), None)
            .expect("finish reply");
        let sp = db.create_space("s", "", "").expect("space");
        db.add_space_file(&sp.id, "f.txt", "text/plain", "text", "0123456789", 10, 0)
            .expect("file");
        let doc = db.create_document("", "źdźbło".into(), "markdown".into(), 0).expect("document");
        let patch = documents::DocumentPatch { content: Some("new".into()), ..Default::default() };
        db.update_document(&doc.id, patch, None, 1).expect("save");

        let st = db.storage_stats().expect("stats");
        assert_eq!(st.sessions, 1);
        assert_eq!(st.messages, 2);
        assert_eq!(st.spaces, 1);
        assert_eq!(st.space_files, 1);
        assert_eq!(st.message_bytes, ("źdźbło".len() + "ok".len() + "hmm{}[]".len()) as i64);
        assert_eq!(st.attachment_bytes, 7);
        assert_eq!(st.space_bytes, 10);
        assert_eq!(st.documents, 1);
        assert_eq!(st.document_bytes, ("źdźbło".len() + "new".len()) as i64, "its text and the version it replaced");
        // Session title + the two NULL-coalesced columns.
        assert_eq!(st.other_bytes, 1);
    }

    /// Pins what the Cmd-K palette's transcript search is allowed to surface:
    /// user + assistant turns from live chats, newest first, and nothing from
    /// an archived chat or a `system` notice row.
    #[test]
    fn search_messages_scopes_to_live_user_and_assistant_turns() {
        let (db, _dir) = fresh_db();

        let live = db
            .create_session("Rust notes", "ollama", "llama3", None, None)
            .expect("session");
        db.append_message(&live.id, "user", "how do I pin a borrow?", None)
            .expect("prompt");
        db.append_message(&live.id, "assistant", "You BORROW it mutably.", None)
            .expect("response");
        db.append_message(&live.id, "system", "borrow notice", None)
            .expect("system");

        let archived = db
            .create_session("Old", "ollama", "llama3", None, None)
            .expect("session");
        db.append_message(&archived.id, "user", "borrow checker again", None)
            .expect("prompt");
        db.archive_session(&archived.id, true).expect("archive");

        let hits = db.search_messages("BoRrOw", 10).expect("search");
        assert_eq!(hits.len(), 2, "user + assistant from the live chat only");
        // `ORDER BY created_at DESC` — the response was appended last.
        assert_eq!(hits[0].snippet, "You BORROW it mutably.");
        assert_eq!(hits[1].snippet, "how do I pin a borrow?");
        assert_eq!(hits[0].session_title, "Rust notes");
        assert_eq!(hits[0].session_id, live.id);

        assert!(db.search_messages("", 10).expect("empty").is_empty());
        assert!(db.search_messages("borrow", 0).expect("no room").is_empty());
    }

    /// A hit that only exists inside an inlined attachment body is dropped:
    /// the bubble never renders that text, so jumping to it would land the
    /// user on a message with nothing highlighted.
    #[test]
    fn search_messages_ignores_inlined_attachment_bodies() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        db.append_message(
            &s.id,
            "user",
            "summarise this\n\n---\nAttached file `notes.txt`:\nkaleidoscope",
            None,
        )
        .expect("message");

        assert!(db.search_messages("kaleidoscope", 10).expect("search").is_empty());
        let hits = db.search_messages("summarise", 10).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].snippet, "summarise this");
    }

    /// Only ASCII letters were matched across cases, so "żółw" missed "Żółw".
    #[test]
    fn search_messages_ignores_case_in_every_script() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        // 'İ' and 'ẞ' take a different number of bytes in lower case.
        let content = format!("{}ŻÓŁW w {}", "İẞ".repeat(60), "Ż".repeat(200));
        db.append_message(&s.id, "assistant", &content, None).expect("a");
        db.append_message(&s.id, "user", "ΟΔΟΣ, улица", None).expect("b");

        let hits = db.search_messages("żółw", 10).expect("search");
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.starts_with('…') && hits[0].snippet.contains("ŻÓŁW w"), "{}", hits[0].snippet);
        for q in ["Żółw W", "οδος", "УЛИЦА"] {
            assert_eq!(db.search_messages(q, 10).expect("search").len(), 1, "{q}");
        }
        assert!(db.search_messages("zolw", 10).expect("search").is_empty(), "accents still count");
    }

    /// Messages that hold the word only in an attached file used up the rows
    /// looked at, hiding an older one that says it.
    #[test]
    fn search_messages_looks_past_matches_in_attachments() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        db.append_message(&s.id, "user", "about otters", None).expect("a");
        for _ in 0..10 {
            db.append_message(&s.id, "user", "see this\n\n---\nAttached file `a.txt`:\notters", None).expect("b");
        }
        assert_eq!(db.search_messages("otters", 1).expect("search")[0].snippet, "about otters");
    }

    /// `%` and `_` are ordinary characters in the search box, not wildcards.
    #[test]
    fn search_messages_escapes_like_wildcards() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        db.append_message(&s.id, "user", "battery at 100% now", None)
            .expect("a");
        db.append_message(&s.id, "user", "battery at 42 percent", None)
            .expect("b");

        let hits = db.search_messages("100%", 10).expect("search");
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("100%"));
        // Bare `%` would match every row if it reached SQLite unescaped.
        assert_eq!(db.search_messages("at %", 10).expect("search").len(), 0);
    }

    /// Long messages come back as a window around the match, cut marks and
    /// all, with the markdown's line breaks folded onto one line.
    #[test]
    fn search_messages_centres_the_snippet_on_the_match() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        let content = format!("{}\nNEEDLE\n{}", "a".repeat(200), "b".repeat(200));
        db.append_message(&s.id, "assistant", &content, None)
            .expect("message");

        let hits = db.search_messages("needle", 10).expect("search");
        assert_eq!(hits.len(), 1);
        let snip = &hits[0].snippet;
        assert!(snip.starts_with('…') && snip.ends_with('…'), "{snip}");
        assert!(snip.contains("NEEDLE"), "{snip}");
        assert!(!snip.contains('\n'), "newlines are folded away: {snip}");
        assert!(snip.chars().count() <= SNIPPET_LEN + 2);
    }

    /// The snippet window is measured in characters but located by byte
    /// offset, so multi-byte text on both sides of the hit is the case that
    /// would panic on a bad slice.
    #[test]
    fn search_messages_snippet_handles_multibyte_text() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("session");
        let content = format!("{}NEEDLE{}", "é🌍".repeat(120), "ß—".repeat(120));
        db.append_message(&s.id, "assistant", &content, None)
            .expect("message");

        let hits = db.search_messages("needle", 10).expect("search");
        assert_eq!(hits.len(), 1);
        let snip = &hits[0].snippet;
        assert!(snip.contains("NEEDLE"), "{snip}");
        assert!(snip.starts_with('…') && snip.ends_with('…'), "{snip}");
        assert!(snip.chars().count() <= SNIPPET_LEN + 2);
    }

    #[test]
    fn open_migrate_is_idempotent() {
        // Running migrate twice on the same file must succeed — the suite
        // uses `CREATE TABLE IF NOT EXISTS` + has_column-gated ALTERs.
        let (db, _dir) = fresh_db();
        db.migrate().expect("second migrate");
        db.migrate().expect("third migrate");
    }

    /// Spaces from before 1.6 keep inlining every file, as they always did;
    /// only Spaces created afterwards start on "auto", which may switch to
    /// excerpts. Imports of pre-1.6 exports get the same treatment.
    #[test]
    fn pre_library_spaces_keep_full_text() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("loach.db");

        {
            let db = Database::open(&path).expect("open");
            db.migrate().expect("initial migrate");
            // Rebuild `spaces` as 1.5 left it (no `retrieval_mode`) with one
            // Space in it. (SQLite predating DROP COLUMN is why this goes the
            // long way round.)
            let conn = db.conn.lock();
            conn.execute_batch(
                r#"
                DROP TABLE spaces;
                CREATE TABLE spaces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    instructions TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                INSERT INTO spaces (id, name, created_at, updated_at) VALUES ('old', 'Notes', 0, 0);
                "#,
            )
            .expect("simulate a 1.5 database");
        }

        let db = Database::open(&path).expect("reopen");
        db.migrate().expect("migrate a 1.5 database");
        let old = db.get_space("old").expect("read").expect("kept");
        assert_eq!(old.retrieval_mode, "full");
        let new = db.create_space("Fresh", "", "").expect("create");
        assert_eq!(new.retrieval_mode, "auto");

        let imported: Space = serde_json::from_value(serde_json::json!({
            "id": "s", "name": "Notes", "description": "", "instructions": "",
            "created_at": 0, "updated_at": 0,
        }))
        .expect("pre-1.6 export row");
        assert_eq!(imported.retrieval_mode, "full");
    }

    /// A migration interrupted part-way through must be finishable on the
    /// next launch, not fatal forever.
    ///
    /// `execute_batch` runs each `ALTER TABLE` in its own autocommit, so a
    /// crash between two of them left the schema half-applied. When several
    /// ALTERs sat behind ONE column's probe, the next boot either skipped the
    /// rest permanently (and every SELECT naming the missing column failed)
    /// or re-ran the batch into `duplicate column name`, failing `migrate()`
    /// on every subsequent launch — an install with no recovery path short of
    /// hand-editing the database. The `spaces` trio was the live example: it
    /// probed `default_model` while adding `default_provider` first.
    /// A profile switch moves the one handle to another file: reads and
    /// writes follow it, the old file keeps its rows, and a write guarded by
    /// the file it was read from (the indexer's) isn't let into the new one.
    #[test]
    fn reopen_moves_the_handle_to_another_file() {
        let dir = TempDir::new().expect("tempdir");
        let (a, b) = (dir.path().join("a.db"), dir.path().join("b.db"));
        let db = Database::open(&a).expect("open");
        db.migrate().expect("migrate");
        db.set_setting("theme", "dark").unwrap();
        let before = db.generation();
        assert!(db.same_file_as(before).is_some());

        db.reopen(&b).expect("reopen");
        assert_eq!(db.get_setting("theme").unwrap(), None, "b is migrated and empty");
        db.set_setting("theme", "light").unwrap();
        assert!(db.same_file_as(before).is_none());
        assert!(db.storage_stats().unwrap().db_path.ends_with("b.db"));

        db.reopen(&a).expect("reopen");
        assert_eq!(db.get_setting("theme").unwrap().as_deref(), Some("dark"));
    }

    #[test]
    fn migrate_repairs_a_half_applied_column_batch() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("loach.db");

        {
            let db = Database::open(&path).expect("open");
            db.migrate().expect("initial migrate");
            // Simulate the crash: rebuild `spaces` carrying only the FIRST
            // column of the trio, exactly the state an interrupted batch
            // leaves behind. (SQLite predating DROP COLUMN is why this goes
            // the long way round.)
            let conn = db.conn.lock();
            conn.execute_batch(
                r#"
                DROP TABLE spaces;
                CREATE TABLE spaces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    instructions TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    default_provider TEXT
                );
                "#,
            )
            .expect("simulate interrupted batch");
        }

        // The next launch must finish the job rather than trip over it.
        let db = Database::open(&path).expect("reopen");
        db.migrate().expect("migrate must repair a half-applied batch");

        let conn = db.conn.lock();
        for col in ["default_provider", "default_model", "default_params_json"] {
            assert!(
                has_column(&conn, "spaces", col).expect("probe"),
                "`spaces.{col}` missing after repair",
            );
        }
        drop(conn);
        // And still idempotent afterwards.
        db.migrate().expect("migrate again after repair");
    }

    #[test]
    fn session_crud_roundtrip() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("My chat", "ollama", "llama3", Some("be helpful"), None)
            .expect("create");
        let listed = db.list_sessions().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, s.id);
        assert_eq!(listed[0].title, "My chat");
        assert_eq!(listed[0].provider, "ollama");
        assert_eq!(listed[0].model, "llama3");
        assert_eq!(listed[0].system_prompt.as_deref(), Some("be helpful"));

        db.delete_session(&s.id).expect("delete");
        assert!(db.list_sessions().unwrap().is_empty());
    }

    #[test]
    fn session_label_roundtrips_and_leaves_updated_at_alone() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("create");
        assert_eq!(s.label, None, "new chats start unlabelled");

        db.update_session_label(&s.id, Some("blue")).expect("set");
        let listed = db.list_sessions().unwrap();
        assert_eq!(listed[0].label.as_deref(), Some("blue"));
        assert_eq!(
            listed[0].updated_at, s.updated_at,
            "labelling must not re-sort the chat list the way pinning does",
        );

        db.update_session_label(&s.id, None).expect("clear");
        assert_eq!(db.get_session(&s.id).unwrap().unwrap().label, None);
    }

    /// Pinning lifts a chat to the top of the list; unpinning must not, or
    /// a month-old chat would land in "Today" just for being unpinned.
    #[test]
    fn unpinning_leaves_updated_at_alone() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("create");
        db.conn
            .lock()
            .execute("UPDATE sessions SET updated_at = 1 WHERE id = ?1", params![s.id])
            .unwrap();

        db.pin_session(&s.id, true).expect("pin");
        let pinned = db.get_session(&s.id).unwrap().unwrap();
        assert!(pinned.pinned_at.is_some());
        assert!(pinned.updated_at > 1, "pinning surfaces the chat");

        db.conn
            .lock()
            .execute("UPDATE sessions SET updated_at = 1 WHERE id = ?1", params![s.id])
            .unwrap();
        db.pin_session(&s.id, false).expect("unpin");
        let unpinned = db.get_session(&s.id).unwrap().unwrap();
        assert_eq!(unpinned.pinned_at, None);
        assert_eq!(unpinned.updated_at, 1, "unpinning must not re-sort the chat");
    }

    #[test]
    fn deleting_folder_releases_its_chats_instead_of_deleting_them() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("create");
        assert_eq!(s.folder_id, None, "new chats start outside any folder");

        let f = db.create_folder("Research").expect("create folder");
        db.set_session_folder(&s.id, Some(&f.id)).expect("file");
        let listed = db.list_sessions().unwrap();
        assert_eq!(listed[0].folder_id.as_deref(), Some(f.id.as_str()));
        assert_eq!(
            listed[0].updated_at, s.updated_at,
            "filing a chat must not re-sort the list the way pinning does",
        );

        // ON DELETE SET NULL: the folder goes, the chat stays and falls
        // back into the date-grouped list. A regression here would delete
        // the user's conversations along with the folder.
        db.delete_folder(&f.id).expect("delete folder");
        assert!(db.list_folders().unwrap().is_empty());
        let after = db.list_sessions().unwrap();
        assert_eq!(after.len(), 1, "the chat survives its folder");
        assert_eq!(after[0].folder_id, None);
    }

    #[test]
    fn moving_a_chat_between_spaces_keeps_its_place_in_the_list() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .expect("create");
        let sp = db.create_space("Work", "", "").expect("space");

        db.set_session_space(&s.id, Some(&sp.id)).expect("move in");
        let listed = db.list_sessions().unwrap();
        assert_eq!(listed[0].space_id.as_deref(), Some(sp.id.as_str()));
        assert_eq!(
            listed[0].updated_at, s.updated_at,
            "moving a chat must not re-sort the list the way pinning does",
        );

        // A Space that doesn't exist is refused, not stored as a dangling id.
        assert!(db.set_session_space(&s.id, Some("no-such-space")).is_err());
        assert_eq!(
            db.get_session(&s.id).unwrap().unwrap().space_id.as_deref(),
            Some(sp.id.as_str()),
        );

        db.set_session_space(&s.id, None).expect("move out");
        assert_eq!(db.get_session(&s.id).unwrap().unwrap().space_id, None);
    }

    #[test]
    fn deleting_session_cascades_to_messages() {
        let (db, _dir) = fresh_db();
        let s = db
            .create_session("t", "ollama", "llama3", None, None)
            .unwrap();
        db.append_message(&s.id, "user", "hello", None).unwrap();
        db.append_message(&s.id, "assistant", "hi", None).unwrap();
        assert_eq!(db.list_messages(&s.id).unwrap().len(), 2);

        db.delete_session(&s.id).unwrap();
        // ON DELETE CASCADE on `messages.session_id` should have nuked the
        // child rows. A regression here would silently retain orphan messages
        // pinned to nothing — visible only in DB inspection.
        assert!(db.list_messages(&s.id).unwrap().is_empty());
    }

    #[test]
    fn session_message_counts_groups_by_session_and_omits_empty() {
        let (db, _dir) = fresh_db();
        let a = db.create_session("a", "ollama", "llama3", None, None).unwrap();
        let b = db.create_session("b", "ollama", "llama3", None, None).unwrap();
        // `c` stays empty — it must be ABSENT from the map (GROUP BY emits only
        // sessions that have rows). The startup cull relies on a missing key
        // meaning "0 messages"; if this query ever started emitting a 0 row for
        // empty sessions the cull would still work, but the absence is the
        // contract the frontend's `counts[id] ?? 0` is written against.
        let c = db.create_session("c", "ollama", "llama3", None, None).unwrap();

        db.append_message(&a.id, "user", "hi", None).unwrap();
        db.append_message(&a.id, "assistant", "yo", None).unwrap();
        db.append_message(&b.id, "user", "solo", None).unwrap();

        let counts = db.session_message_counts().unwrap();
        assert_eq!(counts.get(&a.id), Some(&2));
        assert_eq!(counts.get(&b.id), Some(&1));
        assert_eq!(counts.get(&c.id), None);
        assert_eq!(counts.len(), 2);
    }

    #[test]
    fn space_crud_and_session_link() {
        let (db, _dir) = fresh_db();
        let sp = db.create_space("Work", "stuff", "be concise").unwrap();
        assert_eq!(db.list_spaces().unwrap().len(), 1);

        // A session attached to the space should round-trip the space_id.
        let s = db
            .create_session("t", "ollama", "llama3", None, Some(&sp.id))
            .unwrap();
        let listed = db.list_sessions().unwrap();
        assert_eq!(listed[0].space_id.as_deref(), Some(sp.id.as_str()));

        // Deleting the space sets `sessions.space_id = NULL` (ON DELETE
        // SET NULL); the chat itself survives but is orphaned.
        db.delete_space(&sp.id).unwrap();
        let after = db.list_sessions().unwrap();
        assert_eq!(after.len(), 1, "session must outlive its space");
        assert_eq!(after[0].id, s.id);
        assert!(after[0].space_id.is_none(), "space_id must be cleared");
    }

    #[test]
    fn pool_connection_is_query_only() {
        // The new `PRAGMA query_only=ON` in `with_init` (v1.0.1) means any
        // attempted write through a pooled connection errors at SQLite level.
        // This locks in the safety invariant the comment in `Database` now
        // actually advertises.
        let (db, _dir) = fresh_db();
        // Seed a row through the writer so the table isn't empty when we
        // try the forbidden write.
        db.create_session("t", "ollama", "llama3", None, None)
            .unwrap();

        let err = db
            .with_read(|conn| {
                conn.execute(
                    "UPDATE sessions SET title = 'pwned'",
                    rusqlite::params![],
                )?;
                Ok(())
            })
            .expect_err("write through read pool must fail under query_only=ON");

        let msg = err.to_string().to_lowercase();
        assert!(
            msg.contains("read") || msg.contains("readonly") || msg.contains("read-only"),
            "expected read-only/readonly error, got: {msg}"
        );

        // Reads through the same pool still work.
        let listed = db
            .with_read(|conn| {
                let mut stmt = conn.prepare("SELECT COUNT(*) FROM sessions")?;
                let n: i64 = stmt.query_row([], |r| r.get(0))?;
                Ok(n)
            })
            .unwrap();
        assert_eq!(listed, 1);
    }

    #[test]
    fn snippet_crud_roundtrip() {
        let (db, _dir) = fresh_db();
        let sn = db
            .create_snippet(
                "Greet",
                "Hi {name}",
                None,
                Some("ollama"),
                Some("llama3"),
            )
            .unwrap();
        let all = db.list_snippets().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, sn.id);
        assert_eq!(all[0].title, "Greet");
        assert_eq!(all[0].provider.as_deref(), Some("ollama"));
    }

    #[test]
    fn global_memory_crud_roundtrip() {
        let (db, _dir) = fresh_db();
        assert!(db.list_global_memories().unwrap().is_empty());

        let a = db
            .add_global_memory("Prefers TypeScript.", Some("sess-1"), Some("msg-1"), None)
            .unwrap();
        let b = db.add_global_memory("Lives in Warsaw.", None, None, None).unwrap();

        let listed = db.list_global_memories().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, a.id);
        assert_eq!(listed[0].source_session_id.as_deref(), Some("sess-1"));
        assert_eq!(listed[1].source_session_id, None);

        db.update_global_memory(&b.id, "Lives in Berlin.").unwrap();
        let listed = db.list_global_memories().unwrap();
        assert_eq!(listed[1].content, "Lives in Berlin.");
        assert!(listed[1].updated_at >= listed[1].created_at);

        db.remove_global_memory(&a.id).unwrap();
        let listed = db.list_global_memories().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, b.id);

        // Global rows ride the export/import path alongside space memories.
        let snapshot = db.snapshot().unwrap();
        assert_eq!(snapshot.data.global_memories.len(), 1);
        db.wipe_all().unwrap();
        assert!(db.list_global_memories().unwrap().is_empty());
        let stats = db.restore_snapshot(&snapshot).unwrap();
        assert_eq!(stats.global_memories, 1);
        assert_eq!(db.list_global_memories().unwrap()[0].content, "Lives in Berlin.");
    }

    #[test]
    fn session_skills_follow_the_chat() {
        let (db, _dir) = fresh_db();
        let s = db.create_session("t", "ollama", "m", None, None).unwrap();
        assert!(db.add_session_skill(&s.id, "pdf").unwrap());
        assert!(!db.add_session_skill(&s.id, "pdf").unwrap());
        assert!(db.add_session_skill(&s.id, "docx").unwrap());
        assert_eq!(db.session_skills(&s.id).unwrap().len(), 2);
        db.remove_session_skill(&s.id, "docx").unwrap();
        assert_eq!(db.session_skills(&s.id).unwrap(), ["pdf"]);

        let fork = db.fork_session(&s.id, None).unwrap();
        assert_eq!(db.session_skills(&fork.id).unwrap(), ["pdf"]);

        db.delete_session(&s.id).unwrap();
        assert!(db.session_skills(&s.id).unwrap().is_empty());
        assert!(db.add_session_skill("gone", "pdf").is_err());
    }

    /// A restore used to delete every chat's skills without exporting them.
    /// They now travel in the snapshot; a name off the skill-name rule or a
    /// chat the snapshot doesn't carry is dropped on the way back in.
    #[test]
    fn session_skills_survive_a_snapshot_round_trip() {
        let (db, _dir) = fresh_db();
        let s = db.create_session("t", "ollama", "m", None, None).unwrap();
        db.add_session_skill(&s.id, "pdf").unwrap();
        db.add_session_skill(&s.id, "docx").unwrap();

        let mut snap = db.snapshot().expect("snapshot");
        assert_eq!(snap.data.session_skills.len(), 2);
        snap.data.session_skills.push(SessionSkill {
            session_id: s.id.clone(),
            name: "<b>Bad Name</b>".into(),
            created_at: 0,
        });
        snap.data.session_skills.push(SessionSkill {
            session_id: "missing-chat".into(),
            name: "pdf".into(),
            created_at: 0,
        });

        let (db2, _dir2) = fresh_db();
        db2.restore_snapshot(&snap).expect("restore");
        let mut names = db2.session_skills(&s.id).unwrap();
        names.sort();
        assert_eq!(names, ["docx", "pdf"]);
        assert!(db2.session_skills("missing-chat").unwrap().is_empty());
    }

    /// `message_attachments` hands back a message's attachments whole, but
    /// only to the chat the message is in.
    #[test]
    fn message_attachments_are_scoped_to_their_chat() {
        let (db, _dir) = fresh_db();
        let a = db.create_session("a", "ollama", "m", None, None).unwrap();
        let b = db.create_session("b", "ollama", "m", None, None).unwrap();
        let json = r#"[{"kind":"image","name":"cat.png","mime":"image/png","data":"iVBORw0K"}]"#;
        let with = db.append_message(&a.id, "user", "look", Some(json)).unwrap();
        let without = db.append_message(&a.id, "assistant", "a cat", None).unwrap();

        assert_eq!(db.message_attachments(&with.id, &a.id).unwrap().as_deref(), Some(json));
        assert_eq!(db.message_attachments(&with.id, &b.id).unwrap(), None);
        assert_eq!(db.message_attachments(&without.id, &a.id).unwrap(), None);
        assert_eq!(db.message_attachments("missing", &a.id).unwrap(), None);
    }
}
