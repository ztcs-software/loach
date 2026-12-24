//! Speculative model warming at application startup.
//!
//! When the user has enabled "preload default model" in settings, the
//! frontend would normally fire [`crate::commands::model_preload`]
//! only after the JS bundle parses, React mounts, the security probe
//! resolves, the settings + chats stores hydrate, and the IPC round-trip
//! lands. On a cold launch that easily stacks 1–3 s of user-visible
//! latency on top of the actual model load — which is itself the single
//! biggest contributor to time-to-first-token for local models.
//!
//! Doing the warming in Rust from inside Tauri's `setup()` shifts that
//! work to overlap with webview boot. By the time the user sees the
//! composer, Ollama already has the model resident and the first chat
//! request skips the cold load entirely.
//!
//! Not a replacement for the JS preload in `App.tsx`:
//!   - Users with an app-lock configured shouldn't have anything warmed
//!     before they prove identity, so this preload bails out in that
//!     case. The post-unlock JS preload still picks it up.
//!   - The JS preload runs once per unlock, after the stores hydrate (it
//!     doesn't re-fire when `default_model_choice` changes; the per-chat
//!     typing warm-up is the other caller); this one runs once at startup,
//!     against the values present in the DB at that moment.
//!   - Defense in depth: if the Rust preload misses (Ollama not yet up
//!     when Loach starts), the JS one runs a few hundred ms later and
//!     usually succeeds. The duplicate is harmless — the second `/api/chat`
//!     against an already-loaded model is a no-op.
//!
//! Every failure path is silent: this is best-effort.

use std::collections::HashMap;
use std::sync::Arc;

use crate::db::{Database, Session};
use crate::providers::registry;

/// Best-effort speculative preload. Called from `lib.rs::setup` after the
/// DB is open and the HTTP client is built. Spawns a background task and
/// returns immediately — startup is never blocked on this.
pub fn try_warm_default_model(db: Arc<Database>, http: reqwest::Client, engine: Arc<crate::engine::Engine>) {
    // `tauri::async_runtime::spawn` so we don't have to assume the caller
    // already has a tokio runtime in scope. Tauri sets one up before
    // `setup()` runs, so this is safe from inside the builder closure.
    tauri::async_runtime::spawn(async move {
        let settings: HashMap<String, String> = match db.all_settings() {
            Ok(rows) => rows.into_iter().collect(),
            Err(e) => {
                tracing::debug!("preload: settings read failed: {e}");
                return;
            }
        };

        // Bail out unless the user has explicitly opted in. The settings
        // KV table is stringly-typed (see `settingsStore::hydrate` for
        // the matching coerce-back on the frontend), so treat anything
        // other than the literal `"true"` as the default-off case —
        // including the missing-row case on a fresh install.
        if settings.get("default_model_preload").map(String::as_str) != Some("true") {
            return;
        }

        // If the user has an app-lock configured, don't warm anything
        // before they prove they're allowed to be here. The lock-screen
        // UI then drives the post-unlock JS preload. (The model itself
        // isn't user data, but spinning up VRAM before authentication
        // crosses a sensible boundary — and saves nothing for someone
        // who closes the lock screen without unlocking.)
        //
        // Checked *after* the opt-in gate and off the async runtime: it's a
        // keyring read — a DBus round-trip on Linux — so every other keyring
        // call goes through `spawn_blocking`, and running it ahead of the
        // gate made every launch pay for it even with preload off, which is
        // the default.
        match tokio::task::spawn_blocking(crate::security::status).await {
            Ok(Ok(s)) if s.configured => {
                tracing::debug!("preload: skipped, app-lock configured");
                return;
            }
            Ok(Err(e)) => {
                tracing::debug!("preload: security status read failed: {e}");
                return;
            }
            Err(e) => {
                tracing::debug!("preload: security status task failed: {e}");
                return;
            }
            _ => {}
        }
        // No lock: models may load from now on (the startup probe in
        // `lib.rs` says the same, maybe a moment later).
        crate::security::allow_model_loads();

        let choice = settings
            .get("default_model_choice")
            .cloned()
            .unwrap_or_else(|| "recent".to_string());
        let default_provider = settings
            .get("default_provider")
            .cloned()
            .unwrap_or_else(|| "ollama".to_string());
        let default_model = settings.get("default_model").cloned().unwrap_or_default();

        // The session list is only consulted by `provider:` choices; skip
        // the read otherwise. `list_sessions` returns rows ordered by
        // `updated_at DESC` today, but the resolver baked an implicit
        // dependency on that ORDER BY which would silently rot if the
        // query ever changed. Re-sort defensively here — matches what
        // `resolveDefaultModelChoice` does in `chatStore.ts` and removes
        // the hidden coupling between the two files.
        let sessions: Vec<Session> = if choice.starts_with("provider:") {
            let mut s = db.list_sessions().unwrap_or_default();
            s.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            s
        } else {
            Vec::new()
        };

        let Some((provider, model)) = resolve_default_model_choice(
            &choice,
            &default_provider,
            &default_model,
            &sessions,
        ) else {
            return;
        };

        // The built-in engine: started, and the model loaded at Settings'
        // default context length (capped at the model's maximum), as a new
        // chat with it asks for. Never downloads llama.cpp (a send does).
        if provider == registry::BUILTIN_ID && !model.is_empty() {
            match db.get_provider_connection(registry::BUILTIN_ID) {
                Ok(Some(c)) if c.enabled => {}
                _ => return,
            }
            tracing::info!("preload: warming {model} on the built-in engine");
            let own = model_settings_params(&db, &provider, &model);
            let num_ctx =
                own.num_ctx.unwrap_or_else(|| default_num_ctx(settings.get("default_num_ctx").map(String::as_str), None));
            if let Err(e) = crate::providers::builtin::preload(&http, &db, &engine, &model, Some(num_ctx), false).await {
                tracing::debug!("preload: the built-in engine didn't warm {model}: {e}");
            }
            return;
        }

        // Cloud providers have no local load step — there's nothing to
        // warm. We don't probe the cloud endpoint here either: pre-
        // establishing an idle keep-alive socket helps at most for ~30 s
        // (see `pool_max_idle_per_host` / `tcp_keepalive` in lib.rs) and
        // costs an extra /v1/models call on every launch with no
        // guaranteed payoff.
        if provider != registry::OLLAMA_ID || model.is_empty() {
            return;
        }
        // The Ollama connection's server. Switched off in Settings →
        // Providers, there's nothing to warm.
        let base_url = match db.get_provider_connection(registry::OLLAMA_ID) {
            Ok(Some(c)) if c.enabled => c.base_url,
            _ => return,
        };

        // Refuse to fire the speculative warm at anything other than a
        // loopback or private-LAN host. Preload runs before the app-lock
        // screen and reads the URL straight out of the settings table — a
        // corrupted settings row or an imported snapshot pointing at an
        // attacker-controlled host would otherwise leak a model-name probe
        // on every cold launch. Real chat traffic isn't gated by this
        // check; it still goes through the regular request path with the
        // user's full intent. Worst case here: a user running Ollama on a
        // public IP gets a slightly slower first request (preload skipped),
        // not a broken app.
        if !is_safe_preload_host(&base_url) {
            tracing::debug!(
                "preload: skipped, {base_url} is not a loopback or private-LAN host"
            );
            return;
        }

        tracing::info!("preload: warming {model} via {base_url}");
        // Warm with the user's configured keep_alive so the model doesn't
        // evaporate before their first message if they picked a longer
        // residency than Ollama's 5-minute default.
        let keep_alive = settings
            .get("ollama_keep_alive")
            .map(String::as_str)
            .and_then(crate::providers::ollama::keep_alive_value);
        // Size the warmed runner like the first real request will: the
        // model's Model settings (`num_ctx`, `num_gpu`, `num_thread`), over
        // its Modelfile's `num_ctx` / `num_gpu`, else the app default
        // num_ctx (Settings' default context length, capped at the model's
        // maximum) — as the post-unlock JS preload does. Warming at the app
        // default regardless had Ollama load a model whose Modelfile sets
        // another size twice: here, then again for the JS preload. A failed
        // `/api/show` (Ollama not up yet) falls back to the default.
        let ((num_ctx, num_gpu), model_max) =
            match crate::providers::ollama::show_model(&http, &base_url, &model).await {
                Ok(show) => (
                    modelfile_runner_options(show.parameters.as_deref()),
                    model_context_length(show.model_info.as_ref()),
                ),
                Err(_) => ((None, None), None),
            };
        let own = model_settings_params(&db, &provider, &model);
        let app_num_ctx =
            default_num_ctx(settings.get("default_num_ctx").map(String::as_str), model_max);
        let options = crate::providers::ollama::preload_options(
            Some(own.num_ctx.or(num_ctx).unwrap_or(app_num_ctx)),
            own.num_gpu.or(num_gpu),
            own.num_thread,
        );
        // `preload_model` swallows its own transport errors (timeout,
        // connection refused, 4xx model-not-found) and returns Ok(()).
        // The `let _ =` is belt-and-braces for any future signature change.
        let _ = crate::providers::ollama::preload_model(
            &http, &base_url, &model, keep_alive, options,
        )
        .await;
    });
}

/// The parameters a model's Model settings set (none when it has no row, or
/// one that doesn't read): a new chat with it sends them over the
/// provider's defaults.
fn model_settings_params(db: &Database, provider: &str, model: &str) -> crate::providers::GenerationParams {
    db.get_model_settings(provider, model)
        .ok()
        .flatten()
        .and_then(|m| m.params_json)
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default()
}

/// The `num_ctx` and `num_gpu` in `/api/show`'s `parameters` text (one
/// `name value` per line), read like the frontend's `parseModelParameters`:
/// whole numbers that fit a u32, the last one winning, anything else skipped.
fn modelfile_runner_options(parameters: Option<&str>) -> (Option<u32>, Option<u32>) {
    let (mut num_ctx, mut num_gpu) = (None, None);
    for line in parameters.unwrap_or("").lines() {
        let mut parts = line.split_whitespace();
        let (Some(key), Some(value)) = (parts.next(), parts.next()) else {
            continue;
        };
        let value = value.trim_matches('"').parse::<u32>().ok();
        match key {
            "num_ctx" => num_ctx = value.or(num_ctx),
            "num_gpu" => num_gpu = value.or(num_gpu),
            _ => {}
        }
    }
    (num_ctx, num_gpu)
}

/// The window a new chat gets when its model's Modelfile sets none, read like
/// the frontend's `defaultNumCtx`: the `default_num_ctx` setting (else
/// [`crate::providers::ollama::DEFAULT_NUM_CTX`] when it isn't a positive whole
/// number), capped at the model's trained maximum when known.
fn default_num_ctx(setting: Option<&str>, model_max: Option<u32>) -> u32 {
    let n = setting
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(crate::providers::ollama::DEFAULT_NUM_CTX);
    model_max.filter(|&m| m > 0 && m < n).unwrap_or(n)
}

/// The window a model was trained for, from `/api/show`'s `model_info`
/// (`<general.architecture>.context_length`), as the frontend's
/// `modelContextLength` reads it.
fn model_context_length(info: Option<&serde_json::Value>) -> Option<u32> {
    let info = info?;
    let arch = info.get("general.architecture")?.as_str()?;
    let n = info.get(format!("{arch}.context_length"))?.as_u64()?;
    u32::try_from(n).ok().filter(|&n| n > 0)
}

/// Whether `base_url`'s host is safe to fire a speculative warm at before
/// the user has had a chance to intervene (lock screen, settings UI). Accepts
/// loopback (127.0.0.0/8, ::1), `localhost`, RFC 1918 LAN ranges (10/8,
/// 172.16/12, 192.168/16), and Tailscale's CGNAT-overlay range
/// (100.64.0.0/10). Link-local (169.254/16) is *rejected* even though it's
/// technically private — that range hosts cloud-metadata services, which
/// are exactly the SSRF target a corrupted-settings preload would aim at.
///
/// A hostname that doesn't parse as an IP is rejected because we can't tell
/// during startup whether the DNS resolution will end up at a private or a
/// public address — preload is best-effort, so erring on the side of "skip"
/// is the right call here.
fn is_safe_preload_host(base_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(base_url) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") || host.eq_ignore_ascii_case("ip6-localhost") {
        return true;
    }
    // `url::Url::host_str` returns IPv6 hosts with the surrounding `[ ]`
    // brackets (e.g. `[::1]`). Strip them before letting `IpAddr::parse`
    // see the address — `"::1".parse()` works, `"[::1]".parse()` doesn't.
    let host_for_ip = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let Ok(ip) = host_for_ip.parse::<std::net::IpAddr>() else {
        // Hostnames (e.g. `ollama.lan`, `gpu-box.tailnet.ts.net`) can't be
        // statically classified without a DNS lookup. Preload is best-effort
        // so we err on the side of "skip" — the JS-side preload that runs
        // post-unlock can pick it up with the real chat client.
        return false;
    };
    if ip.is_loopback() || ip.is_unspecified() {
        // `is_unspecified` covers 0.0.0.0 / ::, which both resolve to
        // loopback on a request from the local host. Including them keeps
        // configurations like `ollama serve --host 0.0.0.0` working.
        return true;
    }
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            // RFC 1918 private ranges
            if o[0] == 10 {
                return true;
            }
            if o[0] == 172 && (16..=31).contains(&o[1]) {
                return true;
            }
            if o[0] == 192 && o[1] == 168 {
                return true;
            }
            // IPv4 link-local (169.254/16): *rejected*. Even though it's
            // technically a private range, it's where cloud-metadata
            // services live (AWS / GCP / Azure all use 169.254.169.254),
            // so warming a model at one of those addresses would defeat
            // the SSRF guard the chat-stream path applies. Fall through
            // to the `false` return at the bottom.
            // Tailscale CGNAT-overlay range (100.64.0.0/10)
            if o[0] == 100 && (64..=127).contains(&o[1]) {
                return true;
            }
            false
        }
        std::net::IpAddr::V6(v6) => {
            // IPv6 unique-local (fc00::/7) is fine — that's the v6
            // equivalent of RFC 1918. Link-local (fe80::/10) is
            // *rejected* for the same reason as IPv4 169.254/16 above:
            // it's where cloud-metadata services live, not where a
            // legitimate model server runs. `Ipv6Addr::is_unique_local`
            // is currently unstable, so we check the high bits
            // directly.
            let first = v6.segments()[0];
            (first & 0xfe00) == 0xfc00
        }
    }
}

/// Rust port of `resolveDefaultModelChoice` in `src/stores/chatStore.ts`.
/// The encoding is decoded in two places — this function and
/// `decodeModelChoice` in `src/lib/modelChoice.ts`, which the TS resolver,
/// `components/settings/DefaultModelPicker.tsx` and, through the resolver,
/// `ChatSources.useNewChatModelCtx` all use — keep them in lockstep. One
/// deliberate gap: the TS `provider:` branch passes over chats whose model
/// is no longer installed; this one has no model list, so it may pick a
/// deleted model, whose preload just 404s quietly.
///
/// Returns `None` only for future-proofing (no current branch produces
/// it); callers must treat `None` as "skip the preload".
fn resolve_default_model_choice(
    choice: &str,
    recent_provider: &str,
    recent_model: &str,
    sessions: &[Session],
) -> Option<(String, String)> {
    // "model:<provider>:<id>" — pin to this exact model. The model id
    // itself may contain ':' (e.g. "llama3:8b"), so split on the FIRST
    // ':' after the prefix, not the last.
    if let Some(rest) = choice.strip_prefix("model:") {
        if let Some(sep) = rest.find(':') {
            let p = &rest[..sep];
            let m = &rest[sep + 1..];
            if registry::is_valid_id(p) && !m.is_empty() {
                return Some((p.to_string(), m.to_string()));
            }
        }
        // Malformed `model:` choice — fall through to the default branch
        // below rather than the `provider:` check, matching the TS impl.
    }

    // "provider:<id>" — most recent session for that provider.
    if let Some(p) = choice.strip_prefix("provider:") {
        if registry::is_valid_id(p) {
            // sessions arrive in `updated_at DESC` order from
            // `Database::list_sessions`, so the first match here is already
            // the most recent. The caller re-sorts anyway rather than rely on
            // that ordering holding across both implementations.
            if let Some(s) = sessions
                .iter()
                .find(|s| s.provider == p && !s.model.is_empty())
            {
                return Some((p.to_string(), s.model.clone()));
            }
            // No history for this provider yet — preserve the recent
            // model only if it happens to match the pinned provider,
            // otherwise leave the model blank (the caller will skip
            // because empty model + ollama still bails out below).
            let m = if recent_provider == p { recent_model } else { "" };
            return Some((p.to_string(), m.to_string()));
        }
    }

    // "recent" or anything unrecognised — recent (provider, model) pair.
    // Matches the TS fallthrough so a corrupted settings value never
    // blocks the warming path entirely.
    Some((recent_provider.to_string(), recent_model.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(provider: &str, model: &str, updated_at: i64) -> Session {
        Session {
            id: format!("{provider}-{model}-{updated_at}"),
            title: String::new(),
            provider: provider.into(),
            model: model.into(),
            system_prompt: None,
            params_json: None,
            space_id: None,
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
            created_at: 0,
            updated_at,
        }
    }

    #[test]
    fn pinned_model_choice_wins() {
        // Model ids with embedded colons must round-trip — Ollama uses
        // `name:tag` widely (llama3:8b, qwen2.5:14b-instruct, etc.).
        let got =
            resolve_default_model_choice("model:ollama:llama3:8b", "openai", "gpt-4o", &[]);
        assert_eq!(got, Some(("ollama".into(), "llama3:8b".into())));
    }

    #[test]
    fn provider_choice_uses_most_recent_matching_session() {
        // Caller passes sessions in `updated_at DESC` order (the order
        // `list_sessions` returns) — the resolver trusts that and picks
        // the first match.
        let sessions = vec![
            s("ollama", "llama3", 200),
            s("ollama", "phi", 100),
            s("openai", "gpt-4o", 300),
        ];
        let got = resolve_default_model_choice("provider:ollama", "openai", "gpt-4o", &sessions);
        assert_eq!(got, Some(("ollama".into(), "llama3".into())));
    }

    #[test]
    fn provider_choice_falls_back_to_recent_when_matching() {
        let got = resolve_default_model_choice("provider:ollama", "ollama", "phi", &[]);
        assert_eq!(got, Some(("ollama".into(), "phi".into())));
    }

    #[test]
    fn provider_choice_returns_blank_model_on_mismatch() {
        // Empty model — the caller bails before issuing the preload, so
        // there's no danger of /api/chat with a missing `model` field.
        let got = resolve_default_model_choice("provider:ollama", "openai", "gpt-4o", &[]);
        assert_eq!(got, Some(("ollama".into(), "".into())));
    }

    #[test]
    fn recent_choice_returns_recent_pair() {
        let got = resolve_default_model_choice("recent", "ollama", "phi", &[]);
        assert_eq!(got, Some(("ollama".into(), "phi".into())));
    }

    #[test]
    fn unrecognised_choice_falls_back_to_recent() {
        // A garbage settings value (corrupted DB, downgrade from a future
        // build that introduced a new choice kind) must not block the
        // preload — fall back to whatever the user last touched.
        let got = resolve_default_model_choice("nonsense", "ollama", "phi", &[]);
        assert_eq!(got, Some(("ollama".into(), "phi".into())));
    }

    #[test]
    fn malformed_model_choice_falls_back_to_recent() {
        // "model:ollama:" — empty model id. Must NOT silently warm an
        // empty Ollama model name (which would 404 anyway).
        let got = resolve_default_model_choice("model:ollama:", "openai", "gpt-4o", &[]);
        assert_eq!(got, Some(("openai".into(), "gpt-4o".into())));
    }

    #[test]
    fn any_connection_id_is_a_provider_but_a_malformed_one_falls_back_to_recent() {
        // Any connection's id, not just the two 1.8.0 knew — as
        // `decodeModelChoice` reads it.
        let got = resolve_default_model_choice("model:lm-studio:qwen3:8b", "ollama", "phi", &[]);
        assert_eq!(got, Some(("lm-studio".into(), "qwen3:8b".into())));
        let got = resolve_default_model_choice("model:Not An Id:claude-3", "ollama", "phi", &[]);
        assert_eq!(got, Some(("ollama".into(), "phi".into())));
        let got = resolve_default_model_choice("provider:a/b", "ollama", "phi", &[]);
        assert_eq!(got, Some(("ollama".into(), "phi".into())));
    }

    #[test]
    fn preload_host_allowlist_accepts_local_and_lan() {
        // Loopback + the `localhost` aliases that callers commonly type.
        assert!(is_safe_preload_host("http://localhost:11434"));
        assert!(is_safe_preload_host("http://127.0.0.1:11434"));
        assert!(is_safe_preload_host("http://[::1]:11434"));
        assert!(is_safe_preload_host("http://0.0.0.0:11434"));
        // RFC 1918 ranges — LAN GPU box is a first-class deployment.
        assert!(is_safe_preload_host("http://10.0.1.5:11434"));
        assert!(is_safe_preload_host("http://172.16.0.1:11434"));
        assert!(is_safe_preload_host("http://172.31.255.255:11434"));
        assert!(is_safe_preload_host("http://192.168.1.10:11434"));
        // Tailscale CGNAT-overlay range (100.64.0.0/10).
        assert!(is_safe_preload_host("http://100.64.0.1:11434"));
        assert!(is_safe_preload_host("http://100.127.255.254:11434"));
        // IPv6 unique-local.
        assert!(is_safe_preload_host("http://[fc00::1]:11434"));
    }

    #[test]
    fn preload_host_allowlist_rejects_public_and_ambiguous() {
        // Public IPv4 — exactly the case we're defending against.
        assert!(!is_safe_preload_host("http://8.8.8.8:11434"));
        assert!(!is_safe_preload_host("http://203.0.113.10:11434"));
        // 172.32/12 sits just outside the RFC 1918 172.16/12 block.
        assert!(!is_safe_preload_host("http://172.32.0.1:11434"));
        // 100.128/9 sits just outside the Tailscale CGNAT range.
        assert!(!is_safe_preload_host("http://100.128.0.1:11434"));
        // Hostnames can't be classified without DNS — err on the side of
        // skipping so a `gpu-box.example.com` snapshot can't auto-fire.
        assert!(!is_safe_preload_host("http://ollama.example.com:11434"));
        // Malformed URLs short-circuit to false.
        assert!(!is_safe_preload_host("not a url"));
    }

    #[test]
    fn preload_host_allowlist_rejects_link_local() {
        // Link-local is the SSRF target the guard exists for — cloud
        // metadata services live at 169.254.169.254. Even though it's
        // technically "private", we must NOT preload at it.
        assert!(!is_safe_preload_host("http://169.254.169.254:80"));
        assert!(!is_safe_preload_host("http://169.254.1.1:11434"));
        // IPv6 link-local: same threat model (fe80::a9fe:a9fe style).
        assert!(!is_safe_preload_host("http://[fe80::1]:11434"));
    }

    /// The warm-up is sized from the Modelfile like a new chat's first send,
    /// so Ollama doesn't load the model again for that send.
    #[test]
    fn runner_options_come_from_the_modelfile() {
        // `/api/show` pads names to a column and quotes strings.
        let shown = "num_ctx                        32768\n\
                     stop                           \"<|im_end|>\"\n\
                     num_gpu                        20";
        assert_eq!(modelfile_runner_options(Some(shown)), (Some(32768), Some(20)));
        // The last whole number wins; others are skipped.
        assert_eq!(
            modelfile_runner_options(Some("num_ctx 4096\nnum_ctx 8192\nnum_ctx big\nnum_gpu -1")),
            (Some(8192), None)
        );
        assert_eq!(modelfile_runner_options(None), (None, None));
    }

    /// Without a Modelfile `num_ctx`, the warm-up uses Settings' default
    /// context length, capped at the model's maximum, as a new chat does.
    #[test]
    fn default_window_comes_from_the_setting_capped_at_the_model() {
        let default = crate::providers::ollama::DEFAULT_NUM_CTX;
        assert_eq!(default_num_ctx(Some("32768"), None), 32768);
        assert_eq!(default_num_ctx(Some("32768"), Some(131072)), 32768);
        assert_eq!(default_num_ctx(Some("65536"), Some(8192)), 8192);
        assert_eq!(default_num_ctx(Some("65536"), Some(0)), 65536);
        for bad in [None, Some(""), Some("0"), Some("-1"), Some("big"), Some("4096.5")] {
            assert_eq!(default_num_ctx(bad, None), default);
        }

        let info = serde_json::json!({
            "general.architecture": "gemma4",
            "gemma4.context_length": 131072,
            "gemma4.embedding_length": 2560,
        });
        assert_eq!(model_context_length(Some(&info)), Some(131072));
        assert_eq!(model_context_length(Some(&serde_json::json!({ "llama.context_length": 8192 }))), None);
        assert_eq!(model_context_length(None), None);
    }
}
