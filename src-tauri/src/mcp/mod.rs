//! Minimal Model Context Protocol (MCP) client.
//!
//! Two transports:
//!
//!   - **Streamable HTTP** (`client.rs`) — the client POSTs JSON-RPC bodies
//!     to a single URL; the server may reply with `application/json` or a
//!     `text/event-stream` whose first `data:` frame carries the response.
//!     Session continuity is via the `Mcp-Session-Id` response header.
//!   - **stdio** (`stdio.rs`) — Loach spawns the server as a child process
//!     and exchanges newline-delimited JSON-RPC over its pipes. This is how
//!     most published servers ship (`npx -y @modelcontextprotocol/…`,
//!     `uvx …`).
//!
//! The legacy two-endpoint SSE transport is intentionally *not* supported.
//!
//! Two layers are exposed:
//!   - `test_server` (per transport) — handshake + tools/list, used by the
//!     Settings UI.
//!   - [`aggregate_tools`] + [`dispatch_tool_call`] — used by the chat
//!     pipeline to expose tools to the model and dispatch the model's
//!     tool calls back to the right server.
//!
//! Every outbound HTTP request goes through a DNS-pinned reqwest client
//! built from [`crate::tools::fetch_url::resolve_lan_addrs`] +
//! [`crate::tools::fetch_url::build_pinned_client`], so a malicious or
//! misconfigured MCP server URL can't reach a link-local address — which is
//! where most clouds' metadata service lives (169.254.169.254). Self-hosted
//! servers on loopback or the local network are allowed — that's the common
//! MCP deployment — so only link-local addresses (169.254/16, fe80::/10, and
//! IPv6 forms carrying one) are refused. Not every metadata endpoint is
//! link-local: AWS's IPv6 one (`fd00:ec2::254`) and Alibaba's
//! (`100.100.100.200`) sit in ranges a LAN server can use too. stdio servers are gated
//! differently: the exact command line has to be confirmed in a native
//! dialog before it is ever saved or started (see
//! `commands::confirm_stdio_spawn`).

pub mod client;
pub mod stdio;
pub mod types;

pub use client::{test_server, McpSession};
pub use stdio::StdioSession;
pub use types::{Attachment, McpCallResult, McpTestResult, McpToolDef};

use anyhow::{anyhow, bail, Context, Result};
use reqwest::Url;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::db::{Database, McpServer};

/// Build a DNS-pinned reqwest client for a single MCP server URL. Fails
/// if the URL is malformed, the scheme isn't http/https, or any resolved
/// address is link-local (the cloud-metadata range). Loopback and private
/// LAN addresses are allowed.
async fn pin_client_for(server: &McpServer) -> Result<(reqwest::Client, Url)> {
    let raw = server.url.trim();
    if raw.is_empty() {
        bail!("MCP server `{}` has no URL", server.name);
    }
    let url = Url::parse(raw).with_context(|| format!("MCP server `{}` URL is invalid", server.name))?;
    match url.scheme() {
        "http" | "https" => {}
        other => bail!(
            "MCP server `{}` URL must be http or https (got `{other}`)",
            server.name
        ),
    }
    let addrs = crate::tools::fetch_url::resolve_lan_addrs(&url)
        .await
        .map_err(|e| anyhow!("MCP server `{}` URL rejected: {e}", server.name))?;
    let http = crate::tools::fetch_url::build_pinned_client(&url, &addrs)
        .map_err(|e| anyhow!("could not build pinned client for `{}`: {e}", server.name))?;
    Ok((http, url))
}

/// Runs `work` with `server` unless Internet cutoff keeps Loach from it, and
/// only until it's switched on.
pub async fn until_cut_off<T>(server: &McpServer, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    if server.is_stdio() {
        crate::cutoff::program(work).await
    } else {
        crate::cutoff::reach(server.url.trim(), work).await
    }
    .map_err(|e| anyhow!(e))?
}

/// Refuse `server` while Internet cutoff keeps Loach from it. Opening a
/// session checks too, address by address; this is for one already open.
fn refuse_cut_off(server: &McpServer) -> Result<()> {
    let ok = if server.is_stdio() {
        crate::cutoff::refuse_program()
    } else {
        Url::parse(server.url.trim()).map_or(Ok(()), |url| crate::cutoff::screen_url(&url))
    };
    ok.map_err(|e| anyhow!(e))
}

/// Collect every tool exposed by every *enabled* MCP server. One server
/// failing (network down, auth expired, schema decode error, …) is logged
/// but does not abort the aggregation — the model still gets the working
/// servers' tools. Tools are namespaced as `<server-slug>__<tool-slug>`
/// so two servers can both expose a `search` tool without colliding.
///
/// Servers are probed in parallel — one slow server (cold start, network)
/// no longer blocks the aggregate behind it. Per-server timeouts inside
/// `McpSession` still bound the wait.
///
/// Returns `(definitions, errors)`: the second value is a list of
/// per-server failures the chat path can surface to the user.
pub async fn aggregate_tools(
    db: &Database,
) -> (Vec<McpToolDef>, Vec<ServerError>) {
    let servers = match db.list_mcp_servers() {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!("MCP aggregate: list_mcp_servers failed: {e}");
            return (
                Vec::new(),
                vec![ServerError { server_id: String::new(), name: "(database)".into(), error: e.to_string() }],
            );
        }
    };

    // Per-server slug, disambiguated up front so two servers with names
    // that slugify to the same string (e.g. "GitHub" and "GitHub!", or
    // an emoji-only name vs another) get distinct prefixes. Without this
    // both servers would land on the same `qualified_name` and
    // `resolve_qualified` would always route to whichever came first.
    let enabled: Vec<McpServer> = servers.into_iter().filter(|s| s.enabled).collect();
    let slugs = build_unique_slugs(&enabled);

    use futures_util::future::join_all;
    let probes = enabled
        .iter()
        .zip(slugs.iter())
        .map(|(server, slug)| async move {
            let result = until_cut_off(server, collect_one(server, slug)).await;
            (server.id.clone(), server.name.clone(), result)
        });

    let results = join_all(probes).await;

    let mut defs: Vec<McpToolDef> = Vec::new();
    let mut errors: Vec<ServerError> = Vec::new();
    for (server_id, name, result) in results {
        match result {
            Ok(mut these) => defs.append(&mut these),
            Err(e) => {
                // Keep the debug-shape error in logs (operator-facing) but
                // hand the UI a Display-formatted string so internal span
                // paths / source locations don't leak into the chat
                // surface or the MCP status panel.
                //
                // Cut before a stdio server's stderr, too: this list feeds
                // the chat's "couldn't be reached" notice and `/tools`, and
                // stderr can print anything, a token included. The log line
                // keeps it; Test connection shows it in full.
                tracing::warn!("MCP aggregate: `{name}` failed: {e:#}");
                let error = failure_summary(&e);
                errors.push(ServerError { server_id, name, error });
            }
        }
    }
    (defs, errors)
}

/// A server whose tools couldn't be listed. Keyed by id: names aren't
/// unique, and `/tools` matched by name showed a working server as failed
/// beside a broken one of the same name.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ServerError {
    pub server_id: String,
    /// For the chat's notice.
    pub name: String,
    pub error: String,
}

/// What the "couldn't be reached" notice and `/tools` say about a server
/// that failed: its first message and, when it's another layer, the root
/// cause — "POST to MCP server failed: Connection refused". The retry tag
/// is skipped: as the outermost layer it was all the user saw ("request
/// failed before the server could run the tool", while listing tools), and
/// the cause behind it was lost. Each part loses any stderr tail.
fn failure_summary(e: &anyhow::Error) -> String {
    let tag = client::PreExecutionFailure.to_string();
    let mut layers = e.chain().map(|l| l.to_string()).filter(|l| *l != tag);
    let Some(first) = layers.next() else {
        return tag;
    };
    let first = stdio::without_stderr(&first);
    match layers.last() {
        Some(root) => format!("{first}: {}", stdio::without_stderr(&root)),
        None => first.to_string(),
    }
}

/// How long a cached tool catalogue stays fresh before the next chat send
/// re-probes every enabled server (in the background — see
/// [`aggregate_tools_cached`]). Config edits (add / edit / delete /
/// enable-toggle) and snapshot restores invalidate the cache eagerly via
/// [`invalidate_tools_cache`], so this TTL only bounds how long a server's
/// *own* tool-list change (rare) — or a transient reachability change —
/// stays reflected. Chosen long enough to cover a normal read-then-reply
/// chat cadence (where a 60 s TTL would expire between messages and defeat
/// the purpose) while keeping staleness modest.
const TOOLS_CACHE_TTL: Duration = Duration::from_secs(300);

/// One cached [`aggregate_tools`] result plus the wall-clock instant it was
/// filled, so callers can age it out against [`TOOLS_CACHE_TTL`].
#[derive(Clone)]
pub struct CachedTools {
    cached_at: Instant,
    tools: Vec<McpToolDef>,
    errors: Vec<ServerError>,
    /// A server was skipped as busy: served once, then re-probed, rather
    /// than missing its tools for the whole TTL.
    stale: bool,
}

/// Process-lifetime cache of the aggregated MCP tool catalogue, parked on
/// `AppState`.
pub type ToolsCache = Arc<tokio::sync::Mutex<ToolsCacheState>>;

#[derive(Default)]
pub struct ToolsCacheState {
    /// `None` = empty/invalidated, so the next read repopulates it.
    entry: Option<CachedTools>,
    /// Bumped by every [`invalidate_tools_cache`]. A probe started before an
    /// invalidation stores nothing: its catalogue is from before the change
    /// — a deleted server's tools, a renamed one's old slug.
    generation: u64,
    /// A background re-probe of an expired entry is running, so another
    /// read doesn't start a second one.
    refreshing: bool,
    /// Held by the probe a miss runs, so a second miss waits for its answer
    /// instead of probing beside it (see [`aggregate_tools_cached`]).
    probing: Arc<tokio::sync::Mutex<()>>,
}

impl ToolsCacheState {
    /// Keep a probe's catalogue, unless the config changed while it ran.
    fn keep(&mut self, generation: u64, mut tools: Vec<McpToolDef>, mut errors: Vec<ServerError>) {
        if self.generation == generation {
            let stale = errors.iter().any(|e| e.error == SLOT_BUSY);
            // A busy server keeps the tools it had: without them, a re-probe
            // during a long call took them from the next message.
            if let Some(old) = self.entry.as_ref().filter(|_| stale) {
                errors.retain(|e| {
                    let listed = tools.len();
                    if e.error == SLOT_BUSY {
                        tools.extend(old.tools.iter().filter(|t| t.server_id == e.server_id).cloned());
                    }
                    tools.len() == listed
                });
                // In the order they were in, which a server's cached prompt
                // depends on.
                tools.sort_by_key(|t| {
                    old.tools.iter().position(|o| o.server_id == t.server_id).unwrap_or(usize::MAX)
                });
            }
            self.entry = Some(CachedTools { cached_at: Instant::now(), tools, errors, stale });
        }
    }

    /// The cached catalogue, when there is one, starting a background
    /// re-probe when it has expired or skipped a busy server.
    fn serve(
        &mut self,
        db: &Arc<Database>,
        cache: &ToolsCache,
    ) -> Option<(Vec<McpToolDef>, Vec<ServerError>)> {
        let entry = self.entry.as_ref()?;
        let answer = (entry.tools.clone(), entry.errors.clone());
        if (entry.stale || entry.cached_at.elapsed() >= TOOLS_CACHE_TTL) && !self.refreshing {
            self.refreshing = true;
            let generation = self.generation;
            let (db, cache) = (db.clone(), cache.clone());
            tauri::async_runtime::spawn(async move {
                // The probe in a task of its own: should it panic,
                // `refreshing` still goes back, or no expired catalogue was
                // re-probed again until Loach restarted.
                let probed = tauri::async_runtime::spawn(async move { aggregate_tools(&db).await }).await;
                let mut guard = cache.lock().await;
                if let Ok((tools, errors)) = probed {
                    guard.keep(generation, tools, errors);
                }
                guard.refreshing = false;
            });
        }
        Some(answer)
    }
}

/// Construct a fresh, empty tool cache for `AppState`.
pub fn new_tools_cache() -> ToolsCache {
    Arc::default()
}

/// [`aggregate_tools`] for the chat hot path, served from `cache`. With no
/// entry (first use, or invalidated) it runs the live probe — DNS-pin +
/// initialize + tools/list per enabled server — and stores the result so
/// subsequent sends skip that whole round-trip. An entry past
/// [`TOOLS_CACHE_TTL`] is still the answer, while a background probe
/// replaces it: a send after a quiet spell used to wait on every server
/// again, and a server's own tool-list change showing up one send later is
/// the only cost. Returned shape is identical to `aggregate_tools` so the
/// caller (and its cancel-aware `select!`) is unchanged; a cache hit
/// simply resolves near-instantly.
///
/// One probe at a time on a miss: a second waits for the first and takes
/// its answer. The typing warm-up (`mcp_warm`) is often still starting the
/// servers when the send arrives, and a send probing beside it waited only
/// [`SLOT_WAIT`] for each — so the reply went out without a slow server's
/// tools, beside a notice blaming a call in another chat.
pub async fn aggregate_tools_cached(
    db: &Arc<Database>,
    cache: &ToolsCache,
) -> (Vec<McpToolDef>, Vec<ServerError>) {
    let probing = {
        let mut guard = cache.lock().await;
        if let Some(answer) = guard.serve(db, cache) {
            return answer;
        }
        guard.probing.clone()
    };
    let _probing = probing.lock().await;
    let generation = {
        let mut guard = cache.lock().await;
        // Filled by the probe this one waited for.
        if let Some(answer) = guard.serve(db, cache) {
            return answer;
        }
        guard.generation
    };
    let (tools, errors) = aggregate_tools(db).await;
    // The config changed while this probe ran: its result is still the
    // answer for this send, but it mustn't be kept for the next one.
    cache.lock().await.keep(generation, tools.clone(), errors.clone());
    (tools, errors)
}

/// The cached MCP catalogue, without probing on a miss: for display-only
/// readers (the context bar's tool count), which have no business starting
/// servers. `None` until a send has listed them.
pub async fn cached_tools(cache: &ToolsCache) -> Option<Vec<McpToolDef>> {
    cache.lock().await.entry.as_ref().map(|e| e.tools.clone())
}

/// Drop any cached catalogue so the next chat send re-probes the servers.
/// Must be called after every mutation of the `mcp_servers` table (add /
/// edit / delete / enable-toggle) and after a snapshot restore, or the model
/// would keep seeing the pre-change tool set (including stale slugs, which
/// derive from server names) for up to [`TOOLS_CACHE_TTL`].
pub async fn invalidate_tools_cache(cache: &ToolsCache) {
    let mut guard = cache.lock().await;
    guard.entry = None;
    guard.generation += 1;
}

/// How long a tool probe waits for a server's session while another chat's
/// call has it, and what it reports when that runs out.
const SLOT_WAIT: Duration = Duration::from_secs(3);
const SLOT_BUSY: &str = "busy with a tool call in another chat — its tools are back on your next message";

/// Most tools one server may add to the catalogue. Large gateways expose a
/// few dozen; past this the definitions crowd out the conversation.
const MAX_TOOLS_PER_SERVER: usize = 200;
/// Longest tool description passed on to the model, in characters.
const MAX_TOOL_DESCRIPTION_CHARS: usize = 2_000;
/// Largest input schema accepted for one tool, serialised.
const MAX_TOOL_SCHEMA_BYTES: usize = 16 * 1024;

async fn collect_one(server: &McpServer, slug: &str) -> Result<Vec<McpToolDef>> {
    // Reuse the pooled session, whichever the transport. Spawning a stdio
    // process just to list tools and another for the first call would pay
    // the cold start twice — an `npx`-backed server takes seconds each time —
    // and the pool is what keeps the process alive between turns anyway. An
    // HTTP server was handshaken afresh on every send, leaving a session
    // behind on the server each time.
    let slot = session_slot(&server.id);
    // Not for long: another chat's call can hold the session for minutes (a
    // progress-reporting `tools/call`), and the send this probe is for
    // showed nothing until it ended. Skipped as busy, the server is back on
    // the next send (see `ToolsCacheState::keep`).
    let Ok(mut pooled) = tokio::time::timeout(SLOT_WAIT, slot.lock()).await else {
        bail!(SLOT_BUSY);
    };
    let mut retried = false;
    let raws = loop {
        let reused = pooled
            .as_ref()
            .is_some_and(|p| p.fingerprint == session_fingerprint(server) && p.is_fresh());
        let session = ensure_pooled(&mut pooled, server).await?;
        match session.list_tools_raw().await {
            Ok(r) => break r,
            Err(e) => {
                if !pooled.as_ref().is_some_and(|p| keeps_session(p, &e)) {
                    *pooled = None;
                    // Listing changes nothing, so a reused session that has
                    // gone bad — expired on the server, most often — gets
                    // one more try on a fresh one.
                    if reused && !retried {
                        retried = true;
                        continue;
                    }
                }
                return Err(e);
            }
        }
    };
    // Hoist the per-server clones out of the loop. The strings end up
    // copied into every `McpToolDef` anyway, but doing it once and reusing
    // the owned values per iteration costs nothing for servers that
    // expose a single tool and starts mattering for servers that expose
    // dozens (the GitHub gateway, internal aggregators).
    let server_id = server.id.clone();
    let server_name = server.name.clone();
    let mut out: Vec<McpToolDef> = Vec::new();
    for t in raws {
        // Every definition kept rides along in every chat request, so an
        // untrusted server gets bounds: this many tools, descriptions cut
        // to a paragraph, and schemas that are JSON objects of sane size —
        // a non-object makes stricter providers reject the whole request.
        if out.len() >= MAX_TOOLS_PER_SERVER {
            tracing::warn!(
                "MCP aggregate: server `{}` exposes more than {MAX_TOOLS_PER_SERVER} tools — \
                 keeping the first {MAX_TOOLS_PER_SERVER}",
                server_name
            );
            break;
        }
        if let Some(schema) = t.input_schema.as_ref() {
            let size = serde_json::to_vec(schema).map(|v| v.len()).unwrap_or(usize::MAX);
            if !schema.is_object() || size > MAX_TOOL_SCHEMA_BYTES {
                tracing::warn!(
                    "MCP aggregate: server `{}` gives tool `{}` an input schema that isn't a \
                     JSON object under {MAX_TOOL_SCHEMA_BYTES} bytes — skipping",
                    server_name,
                    t.name
                );
                continue;
            }
        }
        // Sanitise the raw tool name too. Some MCP servers expose tools
        // named `repo.search` or `notebook/list` — perfectly legal in MCP,
        // but both OpenAI and Ollama reject anything outside
        // `^[A-Za-z0-9_-]+$` and a single offender would invalidate the
        // entire tools array for the chat turn. Drop tools whose names
        // can't be made valid rather than poison the catalogue.
        let raw = t.name.clone();
        let safe = sanitise_tool_name(&raw);
        if safe.is_empty() {
            tracing::warn!(
                "MCP aggregate: server `{}` exposes tool `{raw}` whose name has no \
                 [A-Za-z0-9_-] characters — skipping",
                server_name
            );
            continue;
        }
        let qualified = qualify(slug, &safe);
        // Two raw names on the same server can sanitise to the same string
        // (`repo.search` and `repo/search` both collapse to `repo_search`).
        // The qualified-name dedup at the slug level only handles cross-
        // server collisions, so a same-server collision would leave two
        // `McpToolDef`s sharing a qualified name. The model would see the
        // duplicate description block and tool-call routing would silently
        // pick one — so drop the second occurrence and warn the operator.
        // First one wins; the server owner can rename one of the colliding
        // tools to recover the dropped one.
        if out.iter().any(|d| d.qualified_name == qualified) {
            tracing::warn!(
                "MCP aggregate: server `{}` exposes tool `{raw}` whose sanitised \
                 name `{qualified}` collides with an earlier tool on the same \
                 server — skipping the duplicate",
                server_name
            );
            continue;
        }
        out.push(McpToolDef {
            server_id: server_id.clone(),
            server_name: server_name.clone(),
            name: raw,
            qualified_name: qualified,
            description: t.description.map(|d| {
                if d.chars().count() > MAX_TOOL_DESCRIPTION_CHARS {
                    let cut: String = d.chars().take(MAX_TOOL_DESCRIPTION_CHARS).collect();
                    format!("{cut}…")
                } else {
                    d
                }
            }),
            input_schema: t.input_schema.unwrap_or_else(|| {
                serde_json::json!({"type": "object", "properties": {}})
            }),
        });
    }
    Ok(out)
}

/// Invoke one tool by its `server_id` + raw `name`. Looks the server up
/// fresh from the DB per call so a URL or header change between the chat
/// request building and the tool dispatch is reflected immediately, and
/// refuses a server that is disabled by then. Returns a structured result
/// the chat pipeline can feed back to the model as a `tool`-role message.
pub async fn dispatch_tool_call(
    db: &Database,
    server_id: &str,
    name: &str,
    arguments: &Value,
    workspace_root: Option<&std::path::Path>,
) -> Result<McpCallResult> {
    // Built-in tools take a synthetic `server_id` and don't touch the DB
    // or open a network session. Keep the catch ahead of `list_mcp_servers`
    // so they work even when the user has zero MCP servers configured.
    //
    // `workspace_root` is only read by the filesystem built-ins; every
    // other tool ignores it. It comes from the session row, never from the
    // model's arguments, so a model can't redirect itself at another tree.
    if server_id == crate::tools::builtin::BUILTIN_SERVER_ID {
        if crate::tools::builtin::switched_off(db, name) {
            return Ok(McpCallResult {
                content_text: format!("`{name}` is switched off in Loach's settings."),
                is_error: true,
                ..Default::default()
            });
        }
        return crate::tools::builtin::dispatch_builtin_guarded(name, arguments, workspace_root)
            .await
            .ok_or_else(|| anyhow!("unknown built-in tool `{name}`"));
    }
    let server = db
        .list_mcp_servers()?
        .into_iter()
        .find(|s| s.id == server_id)
        .ok_or_else(|| anyhow!("MCP server `{server_id}` is no longer configured"))?;
    // A disabled row must never run, even for a tool the model was offered
    // when the turn started. This is the consent gate for stdio: `mcp_save`
    // skips the native dialog for a row saved *disabled* (it can't run), so
    // without this check a row re-saved disabled with a new command — say
    // while an approval card is up — would be spawned here with a command
    // line nobody confirmed. Checking the row we are about to use is enough:
    // flipping the toggle after this point only races a command that was
    // already approved.
    if !server.enabled {
        bail!("MCP server `{}` is disabled", server.name);
    }
    refuse_cut_off(&server)?;
    // Reuse an already-initialized session for this server when we have one.
    // Building a fresh one per call meant every `tools/call` paid a DNS
    // resolve, a new TLS handshake, and the two-POST `initialize` dance
    // before doing any work — up to ten turns' worth in a single tool-heavy
    // reply — and threw away the `Mcp-Session-Id` each time, so servers that
    // allocate per-session state accumulated orphans. For stdio the pooled
    // entry *is* the running process.
    let slot = session_slot(&server.id);
    let mut pooled = slot.lock().await;
    let fingerprint = session_fingerprint(&server);

    // A config edit (URL, headers, command line) or an aged-out / dead
    // entry must not be reused.
    let reusable = pooled
        .as_ref()
        .is_some_and(|p| p.fingerprint == fingerprint && p.is_fresh());
    if !reusable {
        *pooled = None;
    }

    if let Some(p) = pooled.as_mut() {
        let out = p.session.call_tool(name, arguments).await;
        p.used_at = Instant::now();
        match out {
            Ok(r) => return Ok(r),
            Err(e) => {
                // A *pooled* session failing is the expected shape of "the
                // server expired it while we weren't looking", so rebuild
                // and try once — the same revalidation an HTTP client does
                // for a stale keep-alive connection.
                //
                // Only replay failures the transport could prove happened
                // before dispatch (connect refused, HTTP 404 session
                // rejected). A tool that merely *reports* failure comes back
                // as `Ok` with `is_error` so it never lands here, but a
                // transport error raised after delivery — a timeout, a reset
                // mid-response — may have executed the tool already, and
                // re-running a `send_message` or `create_issue` is worse than
                // reporting the error.
                if !client::is_pre_execution(&e) {
                    // Report this call's failure without replaying it — but
                    // still drop the session. A server that has forgotten us
                    // may say so with any status it likes (the spec's 404 is
                    // only a SHOULD; SDKs answer 400 for "not initialized"),
                    // and keeping a session it rejects makes every later call
                    // fail identically until the TTL ages it out.
                    //
                    // Except a server that answered with a JSON-RPC error,
                    // and a stdio server that is merely slow: dropping its
                    // session stops the process, and with it whatever the
                    // call was still doing — over one late reply.
                    if !keeps_session(p, &e) {
                        *pooled = None;
                    }
                    return Err(e);
                }
                tracing::debug!(
                    "MCP: pooled session for `{}` failed pre-dispatch ({e:#}) — re-handshaking once",
                    server.name
                );
                *pooled = None;
            }
        }
    }

    let mut session = open_session(&server).await?;
    let out = session.call_tool(name, arguments).await;
    // Only pool a session that actually worked; a freshly built one that
    // fails is a genuine failure and is never retried. A slow reply isn't a
    // failed session, though — see `keeps_session`.
    let fresh = PooledSession {
        fingerprint,
        used_at: Instant::now(),
        session,
    };
    if out.as_ref().err().is_none_or(|e| keeps_session(&fresh, e)) {
        *pooled = Some(fresh);
    }
    out
}

/// Whether a pooled session survives `err` from a call on it. A server that
/// answered with a JSON-RPC error is up and talking: bad arguments or an
/// unknown tool say nothing against the session, and dropping it stopped a
/// healthy stdio server (and sent HTTP back through the handshake) over a
/// routine refusal.
/// Beyond that, only a stdio server that is still running and just didn't
/// answer in time, or answered with more than — or other than — Loach can
/// read. Stopping it would stop whatever it was still doing — a long
/// download, a sign-in page it opened — over one reply; a late one, when it
/// comes, is ignored. A second miss in a row makes it hung, and no longer
/// fresh (see `StdioSession::is_hung`).
fn keeps_session(p: &PooledSession, err: &anyhow::Error) -> bool {
    p.is_fresh()
        && (client::is_rpc_error(err)
            || (matches!(p.session, Session::Stdio(_))
                && (stdio::is_reply_timeout(err) || stdio::is_unreadable_reply(err))))
}

/// Whether a call to `tool_name` on `server_id` must be confirmed by the
/// user before it runs. Most built-ins never ask (pure local functions);
/// an MCP server asks unless the user set it to auto-approve or already
/// answered "Always allow" for this specific tool. A server that has
/// vanished from the DB doesn't ask either — the dispatch that follows
/// fails on its own, and a prompt for a call that can't run is noise. A
/// failed *read* does ask: it says nothing about what the user allowed, and
/// the dispatch re-reads the row, so a transient error here (a busy read
/// pool) would otherwise run the tool unasked.
///
/// The built-in exceptions are the workspace tools that write to disk, and
/// the two that run scripts (`run_skill_script`, `run_script`), which ask
/// every time. "Local and in-process" is why the others are safe to run
/// unattended; it is not why a write is, since a write changes the user's
/// own files, nor a script, which runs as the user.
/// The per-turn "Always allow" answer is handled by the caller
/// (`providers::execute_tool_call`) rather than here — built-ins have no
/// server row to record an allow-list on.
pub fn needs_approval(db: &Database, server_id: &str, tool_name: &str) -> bool {
    if server_id == crate::tools::builtin::BUILTIN_SERVER_ID {
        return crate::tools::fs::requires_approval(tool_name)
            || tool_name == crate::skills::RUN_SKILL_SCRIPT
            || tool_name == crate::tools::run_script::TOOL_NAME;
    }
    server_needs_approval(db.list_mcp_servers(), server_id, tool_name)
}

/// [`needs_approval`] for an MCP server, given the result of reading the
/// server rows — split out so the failed-read branch can be tested.
fn server_needs_approval(rows: Result<Vec<McpServer>>, server_id: &str, tool_name: &str) -> bool {
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!("MCP: couldn't read the server list to check approval, asking: {e:#}");
            return true;
        }
    };
    let Some(server) = rows.into_iter().find(|s| s.id == server_id) else {
        return false;
    };
    !(server.auto_approve || server.allowed_tools().iter().any(|t| t == tool_name))
}

/// One live connection to a server, whichever way it is wired. The three
/// operations the chat pipeline needs are the whole surface.
pub enum Session {
    Http(McpSession),
    /// Boxed: a stdio session is several times an HTTP one's size, and every
    /// `Session` was as big as the largest variant.
    Stdio(Box<StdioSession>),
}

impl Session {
    async fn list_tools_raw(&mut self) -> Result<Vec<types::McpToolRaw>> {
        match self {
            Session::Http(s) => s.list_tools_raw().await,
            Session::Stdio(s) => s.list_tools_raw().await,
        }
    }

    async fn call_tool(&mut self, name: &str, arguments: &Value) -> Result<McpCallResult> {
        match self {
            Session::Http(s) => s.call_tool(name, arguments).await,
            Session::Stdio(s) => s.call_tool(name, arguments).await,
        }
    }
}

/// Open and handshake a fresh session for `server`.
async fn open_session(server: &McpServer) -> Result<Session> {
    if server.is_stdio() {
        let mut session = StdioSession::spawn(server).await?;
        session.initialize().await?;
        Ok(Session::Stdio(Box::new(session)))
    } else {
        let (http, _) = pin_client_for(server).await?;
        let mut session = McpSession::new(http, server)?;
        session.initialize().await?;
        Ok(Session::Http(session))
    }
}

/// Hand back the pooled session for `server`, opening one when the slot is
/// empty, stale, or was opened against a different config.
async fn ensure_pooled<'a>(
    pooled: &'a mut Option<PooledSession>,
    server: &McpServer,
) -> Result<&'a mut Session> {
    let fingerprint = session_fingerprint(server);
    let reusable = pooled
        .as_ref()
        .is_some_and(|p| p.fingerprint == fingerprint && p.is_fresh());
    if !reusable {
        *pooled = None;
    }
    if pooled.is_none() {
        let session = open_session(server).await?;
        *pooled = Some(PooledSession {
            fingerprint,
            used_at: Instant::now(),
            session,
        });
    }
    let pooled = pooled.as_mut().expect("just filled");
    pooled.used_at = Instant::now();
    Ok(&mut pooled.session)
}

/// Forget (and for stdio: kill) the pooled session for one server. Called
/// after every config save so a disabled or reconfigured server's process
/// doesn't linger. Never blocks the caller: if a tool call on that
/// server is mid-flight the slot is cleared once it finishes.
pub fn drop_session(server_id: &str) {
    let slot = session_slot(server_id);
    clear_slot(slot);
}

/// [`drop_session`] for a server that no longer exists: its slot leaves the
/// pool too, rather than staying behind for the life of the app.
pub fn forget_session(server_id: &str) {
    let slot = {
        let pool = SESSION_POOL.get_or_init(Default::default);
        let mut map = pool.lock().expect("MCP session pool mutex poisoned");
        map.remove(server_id)
    };
    if let Some(slot) = slot {
        clear_slot(slot);
    }
}

/// [`forget_session`] for every server — snapshot restore, data wipe, and
/// app exit, when the whole table changes under us.
pub fn drop_all_sessions() {
    let slots: Vec<SessionSlot> = {
        let pool = SESSION_POOL.get_or_init(Default::default);
        let mut map = pool.lock().expect("MCP session pool mutex poisoned");
        map.drain().map(|(_, slot)| slot).collect()
    };
    for slot in slots {
        clear_slot(slot);
    }
}

fn clear_slot(slot: SessionSlot) {
    if let Ok(mut guard) = slot.try_lock() {
        *guard = None;
        return;
    }
    // A call on this server is mid-flight; clear once it's done.
    tauri::async_runtime::spawn(async move {
        *slot.lock().await = None;
    });
}

/// How long a pooled session may lie unused before we re-handshake. A server
/// may keep state in it (an open page, a sign-in, a transaction), which a new
/// one loses, so longer than an approval card can wait
/// (`providers::APPROVAL_TIMEOUT`). Servers expire idle sessions on their own
/// schedule too: one that did so sooner should say so with a 404, and the
/// call is then retried in a new session.
const SESSION_TTL: Duration = Duration::from_secs(15 * 60);

struct PooledSession {
    /// Config the session was opened against. Any change to the server's URL
    /// / headers / command line makes the pooled entry unusable, so a config
    /// edit that slips past `drop_session` is still caught on the next call.
    fingerprint: String,
    /// When it last answered, or failed to. Not when it was opened: a session
    /// in the middle of a reply was dropped by age, with its state.
    used_at: Instant,
    session: Session,
}

impl PooledSession {
    /// HTTP sessions age out [`SESSION_TTL`] after their last use. A stdio
    /// process is the session —
    /// it stays good for as long as it is running and answering.
    fn is_fresh(&self) -> bool {
        match &self.session {
            Session::Http(_) => self.used_at.elapsed() < SESSION_TTL,
            Session::Stdio(s) => s.is_alive() && !s.is_hung(),
        }
    }
}

/// Per-server slot. The map lock is held only long enough to clone the
/// `Arc`, so a slow call to one server never blocks calls to another; calls
/// to the *same* server serialize, which is what a stateful session wants.
type SessionSlot = Arc<tokio::sync::Mutex<Option<PooledSession>>>;

static SESSION_POOL: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, SessionSlot>>,
> = std::sync::OnceLock::new();

fn session_slot(server_id: &str) -> SessionSlot {
    let pool = SESSION_POOL.get_or_init(Default::default);
    let mut map = pool.lock().expect("MCP session pool mutex poisoned");
    map.entry(server_id.to_string()).or_default().clone()
}

fn session_fingerprint(server: &crate::db::McpServer) -> String {
    format!(
        "{}\u{1f}{}\u{1f}{}\u{1f}{}",
        server.transport,
        server.url.trim(),
        server.headers_json.as_deref().unwrap_or(""),
        server.stdio_fingerprint()
    )
}

/// Tool names exposed to the LLM must match a fairly narrow pattern —
/// both OpenAI and Ollama expect `^[A-Za-z0-9_-]+$`. Server names are
/// free-form ("GitHub", "ACME — production", "💼"), so we slugify them
/// here. Empty / all-punctuation names fall back to `srv`.
fn slug_for(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('_');
        }
        // Anything else (punctuation, emoji, non-ASCII) is dropped.
    }
    if out.is_empty() {
        "srv".to_string()
    } else {
        out
    }
}

/// Same character class as `slug_for`, but applied to a tool name reported
/// by an MCP server. The model-facing pattern is the same so the
/// transform is identical; kept as a separate function so the intent at
/// each call site is obvious. Returns "" for inputs that contain no
/// usable characters — the caller drops such tools.
fn sanitise_tool_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else if ch == '.' || ch == '/' || ch == ':' || ch.is_whitespace() {
            // Common MCP separators — promote to `_` so namespacey names
            // like `repo.search` survive as `repo_search` rather than
            // collapsing to `reposearch`.
            out.push('_');
        }
        // Everything else is dropped.
    }
    out
}

/// Longest function name OpenAI accepts. One tool over it fails every
/// request that offers tools, not just calls to that one.
const MAX_QUALIFIED_NAME_LEN: usize = 64;

/// `slug__tool`, cut to [`MAX_QUALIFIED_NAME_LEN`] when the pair runs over
/// it. A cut name ends in a hash of the whole one, so two long names that
/// start alike stay apart. It only has to be unique: a call is routed by
/// looking the name up (`providers::resolve_qualified`), never by taking it
/// apart.
fn qualify(slug: &str, tool: &str) -> String {
    let full = format!("{slug}__{tool}");
    if full.len() <= MAX_QUALIFIED_NAME_LEN {
        return full;
    }
    let hash = stable_id_suffix(&full);
    // Slugs and sanitised tool names are ASCII, so any cut is a char boundary.
    format!("{}_{hash}", &full[..MAX_QUALIFIED_NAME_LEN - hash.len() - 1])
}

/// Build per-server slugs, disambiguating collisions by appending a
/// short slice of the server id. The first server to land on a given
/// slug keeps it bare; subsequent collisions get `_<6-char-id>` suffixed
/// so they stay distinct without uglifying the common case.
///
/// When the server id has no usable alphanumeric characters we fall back
/// to a hash of the full id rather than a positional counter — counter-
/// based suffixes would reshuffle whenever a server is added, removed,
/// or simply re-ordered by the DB, breaking the qualified-name → tool
/// mapping that chat history and model prompts hold across restarts.
fn build_unique_slugs(servers: &[McpServer]) -> Vec<String> {
    use std::collections::HashSet;
    let mut taken: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::with_capacity(servers.len());
    for s in servers {
        let base = slug_for(&s.name);
        let mut slug = if taken.contains(&base) {
            let suffix: String = s
                .id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(6)
                .collect();
            if suffix.is_empty() {
                format!("{base}_{}", stable_id_suffix(&s.id))
            } else {
                format!("{base}_{suffix}")
            }
        } else {
            base.clone()
        };
        // The disambiguated candidate can itself collide — e.g. a third
        // server sharing the same name whose id has the same first 6 alnum
        // chars, or a literal name that slugifies to an already-suffixed
        // form. Fall back to the full-id hash (stable across runs and DB
        // row order, since it derives from the id rather than a counter),
        // then a deterministic counter only if even that clashes.
        if taken.contains(&slug) {
            let hashed = stable_id_suffix(&s.id);
            slug = format!("{base}_{hashed}");
            let mut n = 2;
            while taken.contains(&slug) {
                slug = format!("{base}_{hashed}_{n}");
                n += 1;
            }
        }
        taken.insert(slug.clone());
        out.push(slug);
    }
    out
}

/// 6-character base-36 hash of a server id. Stable across runs (same
/// input always yields the same suffix) so a qualified tool name persists
/// even if the DB row order shifts or another server is removed from the
/// configured list. For ids, only used as a defensive fallback when the id
/// itself contains no usable alphanumeric characters; [`qualify`] also
/// hashes an over-long qualified name with it.
fn stable_id_suffix(id: &str) -> String {
    // FNV-1a 64-bit. Cheap, no deps, plenty of bits for a 6-char base-36
    // window — collisions in that window only matter inside a single
    // server's `taken` set, which already disambiguates by exact match.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in id.bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x00000100000001b3);
    }
    let mut buf = String::with_capacity(6);
    let mut h = hash;
    for _ in 0..6 {
        let d = (h % 36) as u32;
        let ch = if d < 10 {
            (b'0' + d as u8) as char
        } else {
            (b'a' + (d - 10) as u8) as char
        };
        buf.push(ch);
        h /= 36;
    }
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed(name: &str, error: &str) -> ServerError {
        ServerError { server_id: format!("id-{name}"), name: name.into(), error: error.into() }
    }

    fn fresh_db() -> (Database, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let db = Database::open(&dir.path().join("loach.db")).expect("open");
        db.migrate().expect("migrate");
        (db, dir)
    }

    fn http_row(name: &str) -> McpServer {
        McpServer {
            id: String::new(),
            name: name.to_string(),
            transport: "http".into(),
            url: "http://localhost:3000/mcp".into(),
            headers_json: None,
            command: None,
            args_json: None,
            env_json: None,
            auto_approve: false,
            allowed_tools_json: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// The consent gate: prompt by default, skip for an always-allowed tool
    /// or an auto-approve server, never for built-ins or a vanished server.
    #[test]
    fn needs_approval_follows_the_server_policy() {
        let (db, _dir) = fresh_db();
        let saved = db.upsert_mcp_server(&http_row("gh")).expect("insert");
        assert!(needs_approval(&db, &saved.id, "search"));

        db.add_mcp_allowed_tool(&saved.id, "search").expect("allow");
        assert!(!needs_approval(&db, &saved.id, "search"));
        assert!(needs_approval(&db, &saved.id, "delete_repo"), "allow-list is per tool");

        db.upsert_mcp_server(&McpServer {
            auto_approve: true,
            ..saved.clone()
        })
        .expect("update");
        assert!(!needs_approval(&db, &saved.id, "delete_repo"));

        assert!(!needs_approval(&db, crate::tools::builtin::BUILTIN_SERVER_ID, "calculate"));
        // ... but the workspace tools that write do prompt, on the same path.
        assert!(needs_approval(
            &db,
            crate::tools::builtin::BUILTIN_SERVER_ID,
            crate::tools::fs::WRITE_FILE
        ));
        for mutating in [
            crate::tools::fs::EDIT_FILE,
            crate::tools::fs::MOVE_FILE,
            crate::tools::fs::DELETE_FILE,
        ] {
            assert!(
                needs_approval(&db, crate::tools::builtin::BUILTIN_SERVER_ID, mutating),
                "{mutating} must prompt"
            );
        }
        for reading in [crate::tools::fs::READ_FILE, crate::tools::fs::FIND_FILES] {
            assert!(
                !needs_approval(&db, crate::tools::builtin::BUILTIN_SERVER_ID, reading),
                "{reading} must not prompt"
            );
        }
        assert!(!needs_approval(&db, "no-such-server", "anything"));
    }

    /// Not being able to read the rows is not an answer: ask.
    #[test]
    fn a_failed_server_read_asks_rather_than_runs() {
        let rows: Result<Vec<McpServer>> = Err(anyhow!("database is busy"));
        assert!(server_needs_approval(rows, "any-server", "delete_repo"));
    }

    /// A pooled session is keyed on the whole connection config, so an
    /// edit to the command line (or transport) can't reuse a process that
    /// was started with the old one.
    #[test]
    fn session_fingerprint_covers_both_transports() {
        let http = http_row("x");
        let mut stdio = http_row("x");
        stdio.transport = "stdio".into();
        stdio.url = String::new();
        stdio.command = Some("npx".into());
        stdio.args_json = Some(r#"["-y","server-a"]"#.into());
        assert_ne!(session_fingerprint(&http), session_fingerprint(&stdio));

        let mut edited = stdio.clone();
        edited.args_json = Some(r#"["-y","server-b"]"#.into());
        assert_ne!(session_fingerprint(&stdio), session_fingerprint(&edited));

        let mut renamed = stdio.clone();
        renamed.name = "y".into();
        assert_eq!(session_fingerprint(&stdio), session_fingerprint(&renamed));
    }

    /// Saving a stdio row *disabled* skips the consent dialog, so a tool
    /// call against it — from a catalogue built before it was switched off,
    /// or after it was re-saved with a new command — must be refused rather
    /// than spawn a command line nobody confirmed.
    #[tokio::test]
    async fn dispatch_refuses_a_disabled_server_without_spawning_it() {
        let (db, _dir) = fresh_db();
        let mut row = http_row("fs");
        row.transport = "stdio".into();
        row.url = String::new();
        row.command = Some("loach-test-no-such-program".into());
        row.args_json = Some("[]".into());
        row.enabled = false;
        let saved = db.upsert_mcp_server(&row).expect("insert");

        let err = dispatch_tool_call(&db, &saved.id, "read_file", &serde_json::json!({}), None)
            .await
            .expect_err("a disabled server must not run");
        assert!(err.to_string().contains("disabled"), "{err:#}");

        // Control: enabled, the same row does try to start its program —
        // so the refusal above comes from the gate, not from the command.
        db.upsert_mcp_server(&McpServer {
            enabled: true,
            ..saved.clone()
        })
        .expect("enable");
        let err = dispatch_tool_call(&db, &saved.id, "read_file", &serde_json::json!({}), None)
            .await
            .expect_err("the program doesn't exist");
        assert!(!err.to_string().contains("disabled"), "{err:#}");
    }

    /// A stdio row running a shell `script` — `cmd /c` on Windows, `sh -c`
    /// elsewhere.
    fn stdio_row(name: &str, windows: &str, unix: &str) -> McpServer {
        let (command, script) = if cfg!(windows) { ("cmd", windows) } else { ("sh", unix) };
        let flags: &[&str] = if cfg!(windows) { &["/d", "/c"] } else { &["-c"] };
        let mut args: Vec<&str> = flags.to_vec();
        args.push(script);
        McpServer {
            transport: "stdio".into(),
            url: String::new(),
            command: Some(command.into()),
            args_json: Some(serde_json::to_string(&args).unwrap()),
            ..http_row(name)
        }
    }

    /// A reply over 4 MiB fails that call only: like a late reply, it
    /// leaves a stdio server running. A server that went away doesn't keep
    /// its session.
    #[tokio::test]
    async fn a_stdio_session_survives_an_oversized_or_late_reply() {
        // Waits on stdin, so it runs until the session is dropped.
        let row = stdio_row("big", "set /p _=", "read _");
        let pooled = PooledSession {
            fingerprint: session_fingerprint(&row),
            used_at: Instant::now(),
            session: Session::Stdio(Box::new(StdioSession::spawn(&row).await.expect("spawn"))),
        };
        let too_long = anyhow::Error::new(stdio::UnreadableReply)
            .context("MCP server `big`: its reply was over 4 MiB");
        let late = anyhow::Error::new(stdio::ReplyTimeout)
            .context("MCP server `big` did not reply to `tools/call` within 30s");
        assert!(keeps_session(&pooled, &too_long));
        assert!(keeps_session(&pooled, &late));
        assert!(!keeps_session(
            &pooled,
            &anyhow!("MCP server `big` exited before replying to `tools/call`")
        ));
    }

    /// A JSON-RPC error reply comes from a server that is up and answering,
    /// so neither transport loses its session over one; a transport failure
    /// or an HTTP status still does.
    #[tokio::test]
    async fn a_json_rpc_error_reply_keeps_the_session() {
        let resp: types::JsonRpcResponse = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "error": { "code": -32602, "message": "Invalid params" },
        }))
        .expect("parses");
        let refused = client::unwrap_response::<Value>(resp)
            .expect_err("an error reply")
            .context("MCP server `x`");
        assert!(format!("{refused:#}").contains("server returned error -32602: Invalid params"));

        let row = stdio_row("x", "set /p _=", "read _");
        let stdio = PooledSession {
            fingerprint: session_fingerprint(&row),
            used_at: Instant::now(),
            session: Session::Stdio(Box::new(StdioSession::spawn(&row).await.expect("spawn"))),
        };
        let web = http_row("x");
        let http = PooledSession {
            fingerprint: session_fingerprint(&web),
            used_at: Instant::now(),
            session: Session::Http(McpSession::new(reqwest::Client::new(), &web).expect("session")),
        };
        for pooled in [&stdio, &http] {
            assert!(keeps_session(pooled, &refused));
            assert!(!keeps_session(pooled, &anyhow!("POST to MCP server failed")));
        }
        assert!(!keeps_session(&http, &anyhow!("server responded with HTTP 400: not initialized")));
    }

    /// An HTTP session was dropped two minutes after it was opened, even in
    /// the middle of a reply, and the server lost what it kept in it.
    #[tokio::test]
    async fn an_http_session_ages_from_its_last_use() {
        let row = http_row("web");
        let last_used = |minutes: u64| {
            Some(PooledSession {
                fingerprint: session_fingerprint(&row),
                // `None` on a machine that booted less than that ago.
                used_at: Instant::now().checked_sub(Duration::from_secs(minutes * 60))?,
                session: Session::Http(McpSession::new(reqwest::Client::new(), &row).expect("session")),
            })
        };
        let (Some(used), Some(idle)) = (last_used(11), last_used(16)) else { return };
        assert!(!idle.is_fresh());
        assert!(used.is_fresh(), "longer than an approval card can wait");
        let mut pooled = Some(used);
        // Nothing listens there: a new session would fail to open.
        ensure_pooled(&mut pooled, &row).await.expect("the same session");
        assert!(pooled.expect("kept").used_at.elapsed() < Duration::from_secs(60), "used just now");
    }

    /// Server names are free-form; the slug keeps only what a function name
    /// may hold, turns whitespace into `_`, and never comes out empty.
    #[test]
    fn slug_for_keeps_only_function_name_characters() {
        assert_eq!(slug_for("GitHub"), "GitHub");
        assert_eq!(slug_for("ACME — production"), "ACME__production");
        assert_eq!(slug_for("my-server_2"), "my-server_2");
        assert_eq!(slug_for("Zürich files!"), "Zrich_files");
        assert_eq!(slug_for("💼"), "srv");
        assert_eq!(slug_for(""), "srv");
    }

    /// MCP's own separators become `_` so namespaced names stay readable;
    /// anything else outside the pattern is dropped, down to nothing.
    #[test]
    fn sanitise_tool_name_maps_separators_and_drops_the_rest() {
        assert_eq!(sanitise_tool_name("search"), "search");
        assert_eq!(sanitise_tool_name("repo.search"), "repo_search");
        assert_eq!(sanitise_tool_name("notebook/list"), "notebook_list");
        assert_eq!(sanitise_tool_name("ns:get item"), "ns_get_item");
        assert_eq!(sanitise_tool_name("ask?(now)"), "asknow");
        assert_eq!(sanitise_tool_name("🔧"), "", "the caller drops the tool");
    }

    /// Two servers whose names slug alike get distinct prefixes, decided by
    /// their ids — not their order — so a qualified name survives a restart.
    #[test]
    fn colliding_slugs_are_told_apart_by_server_id() {
        let server = |id: &str, name: &str| McpServer {
            id: id.into(),
            ..http_row(name)
        };
        let slugs = build_unique_slugs(&[
            server("abc123def", "GitHub"),
            server("xyz789uvw", "GitHub!"),
            server("other", "Linear"),
        ]);
        assert_eq!(slugs, ["GitHub", "GitHub_xyz789", "Linear"]);

        // Same first six id characters: the full-id hash separates them.
        let slugs = build_unique_slugs(&[
            server("aaaaaa-1", "fs"),
            server("aaaaaa-2", "fs"),
            server("aaaaaa-3", "fs"),
        ]);
        assert_eq!(slugs[0], "fs");
        assert_eq!(slugs[1], "fs_aaaaaa");
        assert_eq!(slugs[2], format!("fs_{}", stable_id_suffix("aaaaaa-3")));

        // An id with no usable characters still gets a stable suffix.
        let slugs = build_unique_slugs(&[server("x", "db"), server("---", "db")]);
        assert_eq!(slugs[1], format!("db_{}", stable_id_suffix("---")));
        assert_eq!(slugs, build_unique_slugs(&[server("x", "db"), server("---", "db")]));
    }

    /// OpenAI refuses a function name over 64 characters, so a long server
    /// plus tool name is cut — and stays unique and the same across runs.
    #[test]
    fn long_qualified_names_are_cut_to_the_limit_and_kept_apart() {
        assert_eq!(qualify("github", "search"), "github__search");
        let at_limit = "t".repeat(MAX_QUALIFIED_NAME_LEN - "srv__".len());
        assert_eq!(qualify("srv", &at_limit), format!("srv__{at_limit}"));

        let slug = "acme_production_internal_tools_gateway";
        let a = qualify(slug, "list_pull_request_review_comments_for_repository");
        let b = qualify(slug, "list_pull_request_review_comments_for_organization");
        assert_eq!(a.len(), MAX_QUALIFIED_NAME_LEN);
        assert_eq!(b.len(), MAX_QUALIFIED_NAME_LEN);
        assert_ne!(a, b, "names alike up to the cut stay apart");
        assert_eq!(a, qualify(slug, "list_pull_request_review_comments_for_repository"));
        assert!(a.starts_with("acme_production_internal_tools_gateway__list_pull"));
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'), "{a}");
    }

    /// A built-in switched off after the turn began doesn't run: the
    /// workspace tools went on reading the folder for the rest of the reply.
    #[tokio::test]
    async fn a_builtin_switched_off_mid_turn_is_refused() {
        let (db, dir) = fresh_db();
        let args = serde_json::json!({});
        let builtin = crate::tools::builtin::BUILTIN_SERVER_ID;
        let tool = crate::tools::fs::LIST_DIRECTORY;
        db.set_setting(crate::tools::fs::SETTING_KEY, "false").expect("setting");
        let off = dispatch_tool_call(&db, builtin, tool, &args, Some(dir.path())).await.expect("dispatched");
        assert!(off.is_error && off.content_text.contains("switched off"), "{}", off.content_text);
        db.set_setting(crate::tools::fs::SETTING_KEY, "true").expect("setting");
        let on = dispatch_tool_call(&db, builtin, tool, &args, Some(dir.path())).await.expect("dispatched");
        assert!(!on.content_text.contains("switched off"), "{}", on.content_text);
    }

    /// A stdio server that dies while starting leaves its stderr — which can
    /// print anything, a token included — out of the errors the chat notice
    /// and `/tools` show. Test connection still shows it.
    #[tokio::test]
    async fn aggregate_errors_leave_out_a_dying_servers_stderr() {
        let (db, _dir) = fresh_db();
        let row = stdio_row(
            "dies",
            "echo token-123 1>&2 & ping -n 2 127.0.0.1 >nul",
            "echo token-123 >&2; sleep 1",
        );
        let saved = db.upsert_mcp_server(&row).expect("insert");

        // Control: the stderr is there to leak.
        let test = stdio::test_server(&saved).await;
        let shown = test.error.unwrap_or_default();
        assert!(shown.contains("token-123"), "{shown}");

        let (_, errors) = aggregate_tools(&db).await;
        let e = &errors.first().expect("the server failed to start").error;
        assert!(e.contains("exited before replying"), "{e}");
        assert!(!e.contains("token-123"), "{e}");
    }

    /// B5-07: a catalogue with a server skipped as busy is kept stale — used
    /// once, then re-probed — not cached without that server for the TTL.
    #[test]
    fn a_busy_server_leaves_the_catalogue_stale() {
        let mut state = ToolsCacheState::default();
        state.keep(0, Vec::new(), vec![failed("gh", SLOT_BUSY)]);
        assert!(state.entry.as_ref().unwrap().stale);
        state.keep(0, Vec::new(), vec![failed("gh", "connection refused")]);
        assert!(!state.entry.as_ref().unwrap().stale);
    }

    /// Re-listing tools during a long call dropped the busy server's from
    /// the next message, with a notice that it was busy.
    #[test]
    fn a_busy_server_keeps_the_tools_it_had() {
        let tool = |server: &str, name: &str| McpToolDef {
            server_id: server.into(),
            server_name: server.into(),
            name: name.into(),
            qualified_name: format!("{server}__{name}"),
            description: None,
            input_schema: serde_json::json!({}),
        };
        let gh = failed("gh", SLOT_BUSY);
        let mut state = ToolsCacheState::default();
        state.keep(0, vec![tool(&gh.server_id, "a"), tool(&gh.server_id, "b"), tool("fs", "old")], vec![]);
        state.keep(0, vec![tool("fs", "new")], vec![gh.clone(), failed("down", "connection refused")]);
        let entry = state.entry.as_ref().unwrap();
        assert_eq!(entry.tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["a", "b", "new"]);
        assert_eq!(entry.errors, [failed("down", "connection refused")]);
        assert!(entry.stale);
        // One that had none is still said to be busy.
        state.entry = None;
        state.keep(0, vec![tool("fs", "new")], vec![gh.clone()]);
        assert_eq!(state.entry.as_ref().unwrap().errors, [gh]);
    }

    /// An expired catalogue is still the answer while a background probe
    /// replaces it: a send after a quiet spell doesn't wait on every server.
    #[tokio::test]
    async fn an_expired_catalogue_answers_while_it_refreshes() {
        let (db, _dir) = fresh_db();
        let db = Arc::new(db);
        let cache = new_tools_cache();
        let old = vec![ServerError {
            server_id: "s-old".to_string(),
            name: "old".to_string(),
            error: "unreachable".to_string(),
        }];
        cache.lock().await.entry = Some(CachedTools {
            cached_at: Instant::now()
                .checked_sub(TOOLS_CACHE_TTL + Duration::from_secs(1))
                .expect("uptime past the TTL"),
            tools: Vec::new(),
            errors: old.clone(),
            stale: false,
        });

        let (_, errors) = aggregate_tools_cached(&db, &cache).await;
        assert_eq!(errors, old);

        // The background probe (no servers configured) replaces it.
        for _ in 0..200 {
            if !cache.lock().await.refreshing {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let guard = cache.lock().await;
        assert!(!guard.refreshing);
        let entry = guard.entry.as_ref().expect("refreshed");
        assert!(entry.errors.is_empty());
        assert!(entry.cached_at.elapsed() < TOOLS_CACHE_TTL);
    }

    /// The notice names the cause, not the retry tag, and never a stderr
    /// tail (B5-01).
    #[test]
    fn failure_summary_shows_the_cause_without_the_retry_tag() {
        use client::PreExecutionFailure;
        let io = |m: &str| std::io::Error::other(m.to_string());

        // HTTP connect failure: tag over "POST … failed" over reqwest's chain.
        let refused = anyhow::Error::new(io("Connection refused (os error 111)"))
            .context("tcp connect error")
            .context("error sending request")
            .context("POST to MCP server failed")
            .context(PreExecutionFailure);
        assert_eq!(
            failure_summary(&refused),
            "POST to MCP server failed: Connection refused (os error 111)"
        );

        // stdio: the stderr tail goes, from either part.
        let exited = anyhow!("MCP server `fs` process has exited — stderr: TOKEN=abc")
            .context(PreExecutionFailure);
        assert_eq!(failure_summary(&exited), "MCP server `fs` process has exited");
        let write = anyhow::Error::new(io("The pipe is being closed."))
            .context("couldn't write to MCP server `fs` — stderr: TOKEN=abc")
            .context(PreExecutionFailure);
        assert_eq!(
            failure_summary(&write),
            "couldn't write to MCP server `fs`: The pipe is being closed."
        );

        // A one-layer error reads as before.
        let rpc = anyhow!("server returned error -32601: Method not found");
        assert_eq!(failure_summary(&rpc), "server returned error -32601: Method not found");
    }
}
