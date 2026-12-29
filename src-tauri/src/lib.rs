mod agent;
mod child_env;
mod commands;
mod cutoff;
mod db;
mod engine;
mod gpu;
mod mcp;
mod ollama_launch;
mod preload;
mod profiles;
mod providers;
mod rag;
mod renderer_crash;
mod routines;
mod sandbox;
mod secrets;
mod security;
mod skills;
mod sse;
mod stream;
mod tools;

use std::sync::Arc;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};
#[cfg(not(target_os = "linux"))]
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::db::Database;
use crate::stream::StreamRegistry;

/// Whether `url` is one of the app's own pages: where the main window may
/// navigate. Tauri serves them from `tauri://localhost` (macOS, Linux) and
/// `http://tauri.localhost` (Windows; `https` with `useHttpsScheme`), and a
/// debug build from the dev server, passed as `dev_url`. `about:blank` is
/// harmless. Anything else — an injected link or form, a `location` write —
/// would load an outside page with the IPC bridge in reach; markdown renders
/// without raw HTML and the CSP holds, so this is defense in depth.
///
/// On macOS and Linux the hook sees frame loads too (WebView2 reports the
/// main frame alone), so the canvas preview's host pages (`sandbox.rs`) pass:
/// refused, the preview stayed blank. Were the main frame sent there, the
/// host page renders only HTML its parent posts, and it has no parent.
fn is_app_url(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || dev_url.is_some_and(|d| d.origin() == url.origin())
        }
        "about" => url.as_str() == "about:blank",
        scheme if scheme == sandbox::SCHEME => {
            url.host_str() == Some("localhost")
                && matches!(url.path(), "/preview.html" | "/preview-static.html")
        }
        _ => false,
    }
}

/// The tray icon's id.
const TRAY_ID: &str = "loach-tray";

/// Whether there's a tray icon to bring a hidden window back by.
pub(crate) fn tray_available(app: &tauri::AppHandle) -> bool {
    #[cfg(target_os = "linux")]
    if !desktop_has_tray() {
        return false;
    }
    app.tray_by_id(TRAY_ID).is_some()
}

/// Whether the desktop shows tray icons at all. Creating one succeeds either
/// way: stock GNOME has no tray, and the icon just never appears. It shows
/// where something answers for StatusNotifierItem (KDE, GNOME's AppIndicator
/// extension), and otherwise in an old X11 tray, which the indicator library
/// falls back to.
#[cfg(target_os = "linux")]
fn desktop_has_tray() -> bool {
    use gtk::gio;
    use gtk::glib::prelude::*;

    let watcher = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE)
        .and_then(|bus| {
            bus.call_sync(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "NameHasOwner",
                Some(&("org.kde.StatusNotifierWatcher",).to_variant()),
                None,
                gio::DBusCallFlags::NONE,
                500,
                gio::Cancellable::NONE,
            )
        })
        .is_ok_and(|reply| reply.child_value(0).get() == Some(true));
    watcher || x11_has_tray().unwrap_or(false)
}

/// Whether an old X11 tray is running: it owns a selection named after the
/// screen. `None` without an X server.
#[cfg(target_os = "linux")]
fn x11_has_tray() -> Option<bool> {
    let xlib = x11_dl::xlib::Xlib::open().ok()?;
    // SAFETY: a connection of its own, closed before it's returned from, and
    // a name that ends in a NUL.
    unsafe {
        let display = (xlib.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return None;
        }
        let name = format!("_NET_SYSTEM_TRAY_S{}\0", (xlib.XDefaultScreen)(display));
        let tray = (xlib.XInternAtom)(display, name.as_ptr().cast(), 0);
        let owner = (xlib.XGetSelectionOwner)(display, tray);
        (xlib.XCloseDisplay)(display);
        Some(owner != 0)
    }
}

/// Hide the main window for the tray — after telling the renderer, which
/// locks first when "Lock when minimized" is on (`autoLock.ts`), and giving
/// it a moment to paint the lock screen. Hidden at once, the window kept the
/// open chat as its last frame, and showing it again drew that first. As the
/// macOS close-to-hide arm below does.
fn hide_main_window(w: &tauri::WebviewWindow) {
    use tauri::Emitter;
    let _ = w.emit("window://hiding", ());
    let w = w.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let _ = w.hide();
    });
}

/// Bring the main window back for the tray, hidden or minimised.
fn show_main_window(w: &tauri::WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// Show a blocking native error dialog and exit. Used during `setup` for
/// failures we can't reasonably recover from (data dir unresolvable, DB
/// corrupt, etc.) — much friendlier than the prior `panic!` which left
/// the user staring at a closed app and no explanation. Falls back to
/// stderr if the dialog itself can't be shown.
fn fatal_setup_error(app: &tauri::AppHandle, what: &str, err: impl std::fmt::Display) -> ! {
    let body = format!(
        "Loach can't start because {what}.\n\nDetails: {err:#}\n\n\
         If this keeps happening, please file an issue with the details above."
    );
    // `{:#}`: for an anyhow error the whole cause chain — `{}` showed only
    // the outermost context, "open sqlite", and lost the OS error under it.
    eprintln!("[fatal] {what}: {err:#}");
    // `blocking_show` returns once the user clicks "OK". On platforms where
    // the dialog can't be shown (very headless CI, broken display) this
    // returns immediately — we still exit afterwards so the app doesn't
    // limp on with broken state.
    //
    // Not on Linux: `setup` runs inside tao's event loop, which holds GLib's
    // default main context for as long as it runs, and rfd's GTK dialog is
    // created from an idle callback on that context — so with this thread
    // blocked waiting for it (here, or on any other thread we joined) it never
    // appeared and the window hung blank. `gtk_dialog_run` spins a nested
    // loop on this thread instead, which owns the context.
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;
        let _ = app; // the plugin's dialog is the one path that needs it
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::MODAL,
            gtk::MessageType::Error,
            gtk::ButtonsType::Ok,
            &body,
        );
        dialog.set_title("Loach failed to start");
        dialog.run();
    }
    #[cfg(not(target_os = "linux"))]
    let _ = app
        .dialog()
        .message(&body)
        .title("Loach failed to start")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    std::process::exit(1);
}

pub struct AppState {
    pub db: Arc<Database>,
    pub http: reqwest::Client,
    pub streams: StreamRegistry,
    /// Cached MCP tool catalogue so each chat send doesn't re-handshake
    /// every enabled server. Invalidated on MCP config changes and restores.
    pub mcp_tools_cache: crate::mcp::ToolsCache,
    /// Per-call tool approvals parked by the provider loop and answered by
    /// `tool_approval_respond`.
    pub approvals: crate::stream::ApprovalRegistry,
    /// stdio MCP command lines the user confirmed in the native consent
    /// dialog this session (keyed by `McpServer::stdio_fingerprint`), so a
    /// test-then-save asks once. Deliberately not persisted: a fresh
    /// process re-asks before anything runs.
    pub stdio_approved: parking_lot::Mutex<std::collections::HashSet<String>>,
    /// Background worker keeping the Library / Space-source retrieval index
    /// chunked and embedded. Woken by anything that can create work.
    pub indexer: Arc<rag::indexer::Indexer>,
    /// The folders Agent Skills are read from (see `skills`).
    pub skill_roots: skills::Roots,
    /// A folder picked for an agent or routine not saved yet, until it's
    /// created.
    pub pending_agent_folder: commands::PendingAgentFolder,
    /// The built-in engine's supervisor (`engine`). Starts nothing by
    /// itself: a command does.
    pub engine: Arc<engine::Engine>,
    /// The profiles there are and the open one, whose file `db` is on.
    pub profiles: Arc<profiles::Profiles>,
    /// Whether the renderer has been polling for due routines without a
    /// break, which tells a late run from a missed one (`routines`).
    pub routine_clock: parking_lot::Mutex<routines::PollClock>,
}

/// The main window, as `tauri.conf.json` describes it. On Windows, where its
/// web view can be told which hosts there are, one opened with Internet
/// cutoff on knows none, for as long as it's open; the page is told
/// (`windowCutOff` in `lib/tauri.ts`).
fn open_main_window(app: &tauri::App) -> tauri::Result<()> {
    let mut config = app.config().app.windows[0].clone();
    let cut_off = cfg!(windows) && cutoff::on();
    if cut_off {
        config.additional_browser_args = config.additional_browser_args.as_deref().map(cutoff::browser_args);
    }
    let mut window = tauri::WebviewWindowBuilder::from_config(app, &config)?;
    if cut_off {
        window = window.initialization_script("window.__LOACH_WINDOW_CUT_OFF__ = true;");
    }
    window.build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Tracing defaults differ by build mode. Release builds default to `warn`
    // so a packaged app's stderr (which a sysadmin can capture via console
    // redirect on Windows or `journalctl` on Linux) is signal-rich and noise-
    // free; debug builds default to chatty `info,loach_lib=debug` so a dev
    // running `npm run tauri:dev` sees everything. `RUST_LOG=…` always wins
    // when set, so support can still ask a user to "run with RUST_LOG=debug"
    // to capture full traces for a bug report.
    let default_filter = if cfg!(debug_assertions) {
        "info,loach_lib=debug"
    } else {
        "warn,loach_lib=warn"
    };
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| default_filter.into()),
        )
        .init();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder =
        builder.on_web_content_process_terminate(|webview| renderer_crash::recover(|| webview.reload()));
    builder
        // First, as the plugin requires. A second launch (Start menu while
        // hidden to the tray, a desktop file, a double click on the app)
        // brings the running window back and exits, instead of a second
        // process sharing loach.db, running its own indexer and MCP servers,
        // and overwriting edits made in the other window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Keeps the window on the app's own pages (`is_app_url`). Consulted
        // on every main-frame navigation, the window's first load included,
        // and on macOS and Linux on frame loads too.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    let dev_url = if cfg!(debug_assertions) {
                        webview.config().build.dev_url.clone()
                    } else {
                        None
                    };
                    let allowed = is_app_url(url, dev_url.as_ref());
                    if !allowed {
                        tracing::warn!("kept the window from navigating to {url}");
                    }
                    allowed
                })
                .build(),
        )
        .register_uri_scheme_protocol(sandbox::SCHEME, |_ctx, request| sandbox::handle(&request))
        .setup(|app| {
            // Replace the prior `.expect(...)` chain with explicit user-
            // facing error dialogs. The old behaviour silent-crashed the
            // app whenever the data dir was unresolvable, the DB file was
            // corrupt, or a migration tripped over a half-written schema —
            // the user just saw the window never appear.
            let handle = app.handle();

            let data_dir = match app.path().app_data_dir() {
                Ok(d) => d,
                Err(e) => fatal_setup_error(
                    handle,
                    "the app data directory couldn't be resolved",
                    e,
                ),
            };
            if let Err(e) = std::fs::create_dir_all(&data_dir) {
                fatal_setup_error(
                    handle,
                    &format!(
                        "the app data directory ({}) couldn't be created",
                        data_dir.display()
                    ),
                    e,
                );
            }

            security::init_marker(&data_dir);

            // Loach's own skills folder exists from the start, so "Open
            // skills folder" always has somewhere to go.
            let skill_roots = skills::Roots::new(&data_dir, app.path().home_dir().ok().as_deref());
            if let Err(e) = std::fs::create_dir_all(skill_roots.loach_dir()) {
                tracing::warn!("couldn't create the skills folder: {e}");
            }

            // The profile open when Loach last quit; Default — `loach.db`,
            // where an install from before profiles has its data — if none.
            let profiles = profiles::Profiles::load(&data_dir);
            profiles.load_shared_settings();
            // Not made by Tauri before this (`"create": false`): with Internet
            // cutoff on, it opens with no way online of its own.
            if let Err(e) = open_main_window(app) {
                fatal_setup_error(handle, "the window couldn't be opened", e);
            }
            let db_path = match profiles.active_db_path() {
                Ok(p) => p,
                Err(e) => fatal_setup_error(handle, "the profile's folder couldn't be created", e),
            };
            let db = match Database::open(&db_path) {
                Ok(d) => d,
                Err(e) => fatal_setup_error(
                    handle,
                    &format!("the database at {} couldn't be opened", db_path.display()),
                    e,
                ),
            };
            if let Err(e) = db.migrate() {
                fatal_setup_error(
                    handle,
                    "the database schema migration failed",
                    e,
                );
            }

            // Notes on the builder config:
            //   - We DON'T call `.http2_prior_knowledge()`. HTTP/2 negotiates
            //     via TLS ALPN with rustls-tls — every hosted provider we
            //     talk to (OpenAI, Anthropic, OpenRouter, Groq, Together, …)
            //     supports it and gets multiplexing for free; cleartext
            //     endpoints (local Ollama on http://127.0.0.1) stay on
            //     HTTP/1.1, which is what they want.
            //   - `gzip` / `brotli` only decompress when the server actually
            //     sets `Content-Encoding`. SSE chat streams typically don't
            //     compress, so this is a no-op for the hot streaming path;
            //     non-streamed admin responses (model lists etc.) shrink.
            //   - `connect_timeout` applies to the TCP+TLS handshake only,
            //     not the response body — long generations still work
            //     because the chat stream's body has no client-side cap.
            //   - `tcp_keepalive` keeps idle pooled connections alive so a
            //     burst of admin calls reuses the same socket.
            //   - `redirect(none)` is a deliberate SSRF guard. Providers call
            //     `refuse_link_local_host` on the *configured* base URL, but
            //     that check can't see a 30x redirect — a hosted (or
            //     compromised) endpoint could otherwise bounce a request to
            //     `http://169.254.169.254/…` (cloud metadata) and reqwest
            //     would follow it by default. No real LLM API redirects its
            //     endpoints, so refusing outright is safe; the MCP and
            //     web-fetch paths already disable redirects on their own
            //     pinned clients (`build_pinned_client`).
            fn build(builder: reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> {
                builder
                    .user_agent(concat!("Loach/", env!("CARGO_PKG_VERSION")))
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(std::time::Duration::from_secs(10))
                    .tcp_keepalive(Some(std::time::Duration::from_secs(30)))
                    .pool_max_idle_per_host(8)
                    .dns_resolver(Arc::new(cutoff::Resolver))
                    .build()
            }
            // This one is for servers on this computer, which a proxy has no
            // part in; `providers::http_for` hands out the other.
            let http = match build(reqwest::Client::builder().no_proxy())
                .and_then(|local| providers::init_http(local, || build(reqwest::Client::builder())))
            {
                Ok(http) => http,
                Err(e) => fatal_setup_error(
                    handle,
                    "the HTTP client couldn't be initialised (TLS or root certs may be missing)",
                    e,
                ),
            };

            // Hold on to clones of the DB handle and HTTP client BEFORE
            // moving them into `AppState` so the speculative-preload task
            // below doesn't need to fish them back out of managed state.
            // Both types are cheap to clone — `Arc` bumps a refcount, and
            // `reqwest::Client` is internally `Arc`-shared too.
            let db = Arc::new(db);
            let preload_db = db.clone();
            let preload_http = http.clone();
            let indexer = rag::indexer::Indexer::spawn(handle.clone(), db.clone(), http.clone());

            // The built-in engine and its models live in the local (not
            // roaming) app data folder: multi-GB files don't belong in a
            // roaming profile (A5). Nothing is created there until an install.
            let engine_root = match app.path().app_local_data_dir() {
                Ok(d) => d,
                Err(e) => fatal_setup_error(handle, "the local app data directory couldn't be resolved", e),
            };
            let emitter = handle.clone();
            let wake_indexer = indexer.clone();
            let engine_db = db.clone();
            let engine = match engine::Engine::new(engine_root, move |status| {
                use tauri::Emitter;
                // Its connection is there exactly while an engine is
                // installed: added by an install (through the db, as
                // `provider_save` refuses a singleton kind), removed by an
                // uninstall — chats on it keep the id and ask for a model on
                // their next send (D13), and a reinstall brings it back.
                // Before the event goes out, so the frontend finds it.
                let row = if status.version.is_some() {
                    engine_db.ensure_builtin_connection().map(drop)
                } else if !matches!(status.state, engine::EngineState::Installing { .. }) {
                    engine_db.delete_provider_connection(providers::registry::BUILTIN_ID)
                } else {
                    Ok(())
                };
                if let Err(e) = row {
                    tracing::warn!("couldn't update the built-in engine's connection: {e:#}");
                }
                let _ = emitter.emit(engine::STATUS_EVENT, status);
                // The Library's embeddings may run on it: anything they left
                // waiting for the engine goes now.
                if matches!(status.state, engine::EngineState::Ready { .. }) {
                    wake_indexer.engine_ready();
                }
            }) {
                Ok(e) => e,
                Err(e) => fatal_setup_error(handle, "the built-in engine's download client couldn't be set up", e),
            };
            engine::set_global(engine.clone());
            // Its connection, there whenever an engine is: one installed
            // before this build had none, and a factory reset or restore
            // may have taken it.
            if engine.is_installed() {
                if let Err(e) = db.ensure_builtin_connection() {
                    tracing::warn!("couldn't add the built-in engine's connection: {e:#}");
                }
            }
            // Models may load into VRAM once the app lock (if any) is
            // answered: with none set, from now on. A keyring read, so off
            // the setup thread; the Library's embeddings wait for it. A read
            // that fails (no Secret Service on Linux, say) opens the app
            // unlocked (`securityStore.hydrate` fails open), so it allows
            // loads too: otherwise every built-in send would ask for an
            // unlock there is no screen for.
            {
                let indexer = indexer.clone();
                tauri::async_runtime::spawn(async move {
                    let locked = matches!(
                        tokio::task::spawn_blocking(security::status).await,
                        Ok(Ok(status)) if status.configured
                    );
                    if !locked {
                        security::allow_model_loads();
                        indexer.wake();
                    }
                });
            }
            // The built-in engine's keep-alive ("Keep models loaded", the
            // `ollama_keep_alive` setting): a model nobody has used for that
            // long is unloaded. Ollama keeps its own timer.
            {
                let (engine, db) = (engine.clone(), db.clone());
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                        let setting = db.get_setting("ollama_keep_alive").ok().flatten();
                        if let Some(keep) = engine::keep_alive(setting.as_deref()) {
                            engine.unload_idle(keep).await;
                        }
                    }
                });
            }

            let preload_engine = engine.clone();
            let state = AppState {
                db,
                http,
                streams: StreamRegistry::new(),
                mcp_tools_cache: crate::mcp::new_tools_cache(),
                approvals: crate::stream::ApprovalRegistry::new(),
                stdio_approved: Default::default(),
                indexer,
                skill_roots,
                pending_agent_folder: Default::default(),
                engine,
                profiles: Arc::new(profiles),
                routine_clock: Default::default(),
            };
            app.manage(state);

            // Speculative VRAM warming. Fires only when the user opted in
            // via "preload default model" AND no app-lock is configured;
            // otherwise the post-unlock JS preload in `App.tsx` covers it.
            // This call returns immediately — the actual `/api/chat` to
            // Ollama runs on a background task, so a slow / unreachable
            // Ollama can never extend startup time. See `preload.rs` for
            // the full rationale and the JS/Rust handoff story.
            preload::try_warm_default_model(preload_db, preload_http, preload_engine);

            // System tray. Not essential: where it can't be built (a Linux
            // desktop with no working tray or appindicator), Loach starts
            // without one. As an error out of `setup`, Tauri turned it into a
            // panic — the silent crash `fatal_setup_error` exists to replace.
            let tray = (|| -> tauri::Result<()> {
                let show_i = MenuItem::with_id(app, "show", "Show Loach", true, None::<&str>)?;
                let hide_i = MenuItem::with_id(app, "hide", "Hide to tray", true, None::<&str>)?;
                let routines_i = MenuItem::with_id(app, "routines", "Routines", true, None::<&str>)?;
                let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_i, &hide_i, &routines_i, &quit_i])?;

                // macOS menu-bar icons render as template images — single-channel
                // masks taken from the alpha channel — so they auto-invert in
                // light vs. dark menu bars. That rules out the app icon there: it
                // is an opaque rounded square, so its mask is a solid blob. macOS
                // gets `icons/tray-template.png` instead, the fish alone in
                // black on transparent. It is 36 px tall because tray-icon draws
                // the image 18 pt tall, so it maps 2:1 onto a Retina menu bar.
                let _tray = {
                    let builder = TrayIconBuilder::with_id(TRAY_ID)
                        .menu(&menu)
                        .show_menu_on_left_click(false)
                        .tooltip("Loach");
                    // `default_window_icon()` is Some in any normal bundled build,
                    // but guard rather than `unwrap()` so a packaging slip that
                    // ships without the icon degrades to an icon-less tray instead
                    // of panicking the whole `setup` (which would bypass the
                    // friendly `fatal_setup_error` dialog the rest of setup uses).
                    #[cfg(not(target_os = "macos"))]
                    let builder = match app.default_window_icon() {
                        Some(icon) => builder.icon(icon.clone()),
                        None => builder,
                    };
                    #[cfg(target_os = "macos")]
                    let builder = builder
                        .icon(tauri::include_image!("icons/tray-template.png"))
                        .icon_as_template(true);
                    builder
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(w) = app.get_webview_window("main") {
                                show_main_window(&w);
                            }
                        }
                        "hide" => {
                            if let Some(w) = app.get_webview_window("main") {
                                hide_main_window(&w);
                            }
                        }
                        "routines" => routines::notify::open(app, None),
                        "quit" => {
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(w) = app.get_webview_window("main") {
                                // A minimised window counts as visible.
                                if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) {
                                    hide_main_window(&w);
                                } else {
                                    show_main_window(&w);
                                }
                            }
                        }
                    })
                    .build(app)?
                };
                Ok(())
            })();
            if let Err(e) = tray {
                tracing::warn!("couldn't create the tray icon, starting without one: {e}");
            }

            // macOS: closing the window (red button, ⌘W) hides it and Loach
            // stays in the Dock, like other Mac apps; the Dock icon (the
            // `Reopen` arm below) or the tray brings it back. ⌘Q and the
            // tray's Quit still quit — they end the app without a close
            // request. Windows and Linux: see the arm after this one.
            #[cfg(target_os = "macos")]
            {
                use tauri::Emitter;
                if let Some(window) = app.get_webview_window("main") {
                    let w = window.clone();
                    window.on_window_event(move |event| {
                        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                            api.prevent_close();
                            // Closing used to quit, and every launch meets the
                            // app lock; the renderer locks on this when one is
                            // set (`useAutoLock`), so a close still locks.
                            let _ = w.emit("window://close-hidden", ());
                            // Hiding in the same breath left the renderer no
                            // frame to paint the lock screen in, so a Dock
                            // reopen could flash the unlocked chat first. Give
                            // it a moment, then hide.
                            let fullscreen = w.is_fullscreen().unwrap_or(false);
                            let w = w.clone();
                            tauri::async_runtime::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                if fullscreen {
                                    // Hiding a full-screen window leaves its
                                    // Space behind, empty and black. Hiding
                                    // the app (⌘H) steps out of it properly.
                                    let _ = w.app_handle().hide();
                                } else {
                                    let _ = w.hide();
                                }
                            });
                        }
                    });
                }
            }

            // Windows and Linux: closing quits, unless the user has chosen to
            // keep Loach in the tray (`close_to_tray`), for its routines. Only
            // with a tray icon to come back by: without one the window would
            // be gone, with Loach still running behind it.
            #[cfg(not(target_os = "macos"))]
            if let Some(window) = app.get_webview_window("main") {
                use tauri::Emitter;
                let w = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        let app = w.app_handle();
                        let keep = app.try_state::<AppState>().is_some_and(|state| {
                            matches!(state.db.get_setting("close_to_tray"), Ok(Some(v)) if v == "true")
                        });
                        if !keep || !tray_available(app) {
                            return;
                        }
                        api.prevent_close();
                        // Closing used to quit, and every launch meets the app
                        // lock: as on macOS above, a close still locks.
                        let _ = w.emit("window://close-hidden", ());
                        hide_main_window(&w);
                    }
                });
            }

            routines::notify::init(app.handle());

            #[cfg(not(target_os = "macos"))]
            if let Some(window) = app.get_webview_window("main") {
                renderer_crash::watch(&window);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_sessions,
            commands::create_session,
            commands::rename_session,
            commands::pin_session,
            commands::archive_session,
            commands::delete_session,
            commands::fork_session,
            commands::update_session_model,
            commands::update_session_system_prompt,
            commands::update_session_params,
            commands::update_session_label,
            commands::set_session_folder,
            commands::set_session_space,
            commands::pick_session_workspace,
            commands::clear_session_workspace,
            commands::open_session_workspace,
            commands::read_workspace_instructions,
            commands::chat_tools_size,
            commands::skills_list,
            commands::skill_set_enabled,
            commands::skill_import,
            commands::skills_open_folder,
            commands::session_skills,
            commands::session_skill_set,
            commands::list_folders,
            commands::create_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::export_session,
            commands::list_messages,
            commands::message_attachments,
            commands::session_message_counts,
            commands::search_messages,
            commands::append_message,
            commands::import_messages,
            commands::delete_import_group,
            commands::update_message,
            commands::delete_message,
            commands::pin_message,
            commands::clear_session_messages,
            commands::mark_messages_compacted,
            commands::get_settings,
            commands::set_setting,
            commands::providers_list,
            commands::providers_key_status,
            commands::provider_save,
            commands::provider_delete,
            commands::provider_set_key,
            commands::provider_clear_key,
            commands::web_search_key_status,
            commands::web_search_set_key,
            commands::web_search_clear_key,
            commands::provider_test,
            commands::provider_models,
            commands::profiles_list,
            commands::profile_create,
            commands::profile_rename,
            commands::profile_delete,
            commands::profile_switch,
            commands::security_status,
            commands::security_setup,
            commands::security_unlock,
            commands::security_get_hint,
            commands::security_clear,
            commands::system_info,
            commands::ollama_start,
            commands::chat_stream,
            commands::chat_cancel,
            commands::chat_cancel_all,
            commands::model_details,
            commands::model_delete,
            commands::model_preload,
            commands::model_unload,
            commands::model_pull,
            commands::model_pull_control,
            commands::model_settings_list,
            commands::model_settings_save,
            commands::builtin_variants,
            commands::builtin_catalog,
            commands::builtin_import_gguf,
            commands::builtin_downloads,
            commands::builtin_download_remove,
            commands::builtin_models_storage,
            commands::admin_cancel,
            commands::list_spaces,
            commands::create_space,
            commands::update_space,
            commands::delete_space,
            commands::list_space_files,
            commands::add_space_file,
            commands::remove_space_file,
            commands::get_space_context,
            commands::list_space_memories,
            commands::add_space_memory,
            commands::update_space_memory,
            commands::remove_space_memory,
            commands::remove_space_memories,
            commands::list_global_memories,
            commands::add_global_memory,
            commands::update_global_memory,
            commands::remove_global_memory,
            commands::remove_global_memories,
            commands::list_agents,
            commands::create_agent,
            commands::update_agent,
            commands::delete_agent,
            commands::agent_usage,
            commands::pick_agent_workspace,
            commands::discard_agent_workspace,
            commands::clear_agent_workspace,
            commands::claim_agent_workspace,
            commands::export_agent,
            commands::import_agent,
            commands::routines_list,
            commands::routine_save,
            commands::routine_delete,
            commands::routine_set_enabled,
            commands::routine_pick_folder,
            commands::routine_claim_folder,
            commands::routine_clear_folder,
            commands::routine_runs,
            commands::routines_claim_due,
            commands::routine_run_now,
            commands::routine_finish_run,
            commands::routines_reconcile,
            commands::documents_list,
            commands::document_get,
            commands::document_create,
            commands::document_update,
            commands::document_delete,
            commands::document_versions,
            commands::document_version_get,
            commands::set_session_agent,
            commands::set_space_default_agent,
            commands::agent_builtin_tools,
            commands::list_snippets,
            commands::create_snippet,
            commands::update_snippet,
            commands::delete_snippet,
            commands::list_snippet_variables,
            commands::create_snippet_variable,
            commands::update_snippet_variable,
            commands::delete_snippet_variable,
            commands::list_snippet_fill_values,
            commands::upsert_snippet_fill_values,
            commands::fetch_url,
            commands::library_list,
            commands::library_get_items,
            commands::library_create_item,
            commands::library_rename_item,
            commands::library_update_text,
            commands::library_add_link,
            commands::library_refresh_link,
            commands::library_delete_items,
            commands::library_usage,
            commands::library_create_dataset,
            commands::library_update_dataset,
            commands::library_set_dataset_items,
            commands::library_delete_dataset,
            commands::library_list_sources,
            commands::library_add_sources,
            commands::library_remove_source,
            commands::library_set_source_enabled,
            commands::set_space_file_enabled,
            commands::set_space_retrieval_mode,
            commands::set_session_retrieval_mode,
            commands::set_space_image_scaling,
            commands::set_session_image_scaling,
            commands::rag_search,
            commands::rag_status,
            commands::rag_reindex,
            commands::mcp_list,
            commands::mcp_save,
            commands::mcp_delete,
            commands::mcp_test,
            commands::mcp_tools,
            commands::mcp_warm,
            commands::tool_approval_respond,
            commands::tool_question_respond,
            commands::storage_stats,
            commands::export_data_to_file,
            commands::import_data_with_dialog,
            commands::save_text_to_file,
            commands::save_binary_to_file,
            commands::archive_all_sessions,
            commands::delete_archived_sessions,
            commands::wipe_user_data,
            commands::factory_reset,
            commands::updater_supported,
            commands::update_check,
            commands::update_download,
            commands::update_install,
            commands::tray_available,
            commands::clipboard_read_text,
            commands::open_link,
            commands::open_third_party_licenses,
            commands::open_in_vscode,
            commands::engine_status,
            commands::engine_plan,
            commands::engine_install,
            commands::engine_install_cancel,
            commands::engine_start,
            commands::engine_stop,
            commands::engine_uninstall,
            commands::engine_open_logs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Loach")
        .run(|_app, event| match event {
            tauri::RunEvent::Exit => {
                // The built-in engine first, while it can still be asked to
                // unload and exit (`/internal/shutdown`); what is left after
                // a few seconds goes with Loach's job / process group. Also
                // the path an update's `relaunch()` takes on macOS and Linux.
                if let Some(state) = _app.try_state::<AppState>() {
                    state.engine.shutdown_blocking();
                }
                // Pooled stdio MCP servers are our child processes. Dropping
                // the sessions closes their stdin; `kill_all_now` then gives
                // them a shared second to exit on their own and kills
                // whatever is left, rather than relying on each one noticing
                // once we're gone.
                crate::mcp::drop_all_sessions();
                crate::mcp::stdio::kill_all_now();
            }
            // A Dock click while the window is hidden to the tray. macOS
            // brings back minimized windows itself, but not hidden ones, so
            // without this the click did nothing.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                if let Some(w) = _app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::is_app_url;
    use tauri::Url;

    fn url(s: &str) -> Url {
        Url::parse(s).expect("url")
    }

    /// The window may load the app's own pages — on every platform, and the
    /// dev server in a debug build — and nothing else.
    #[test]
    fn navigation_stays_on_the_app() {
        let dev = url("http://localhost:1420");
        for ok in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/assets/x.js",
            "about:blank",
            // The canvas preview's frame, as macOS and Linux report it.
            "loach-sandbox://localhost/preview.html",
            "loach-sandbox://localhost/preview-static.html#top",
        ] {
            assert!(is_app_url(&url(ok), None), "{ok}");
        }
        assert!(is_app_url(&url("http://localhost:1420/?x=1"), Some(&dev)));
        for refused in [
            "https://example.com/",
            "http://localhost:1420/",
            "tauri://evil.example/",
            "http://tauri.localhost.evil.example/",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:srcdoc",
            "loach-sandbox://localhost/other.html",
            "loach-sandbox://evil.example/preview.html",
        ] {
            assert!(!is_app_url(&url(refused), None), "{refused}");
        }
        // The dev server's own origin only: another port isn't it.
        assert!(!is_app_url(&url("http://localhost:1421/"), Some(&dev)));
    }

    /// macOS draws the tray icon as a template, from the alpha channel alone
    /// and 18 pt tall, so the file must stay black on transparent and 36 px
    /// (2x) tall. Off macOS this is also the only place the `include_image!`
    /// path is compiled.
    #[test]
    fn tray_template_is_a_retina_menu_bar_template() {
        let icon = tauri::include_image!("icons/tray-template.png");
        assert_eq!(icon.height(), 36);
        assert!(icon.rgba().chunks(4).all(|px| px[..3] == [0, 0, 0]));
        assert!(icon.rgba().chunks(4).any(|px| px[3] == 255));
    }
}
