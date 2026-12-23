//! Brings the window back after the webview's renderer process dies.
//!
//! The webview doesn't restart it by itself: on Windows the window turned
//! into Edge's "This page is having a problem", which has no close button
//! either, as Loach draws its own title bar. Reloading starts a new renderer,
//! and the frontend comes up as after any reload: locked if there is a lock,
//! with leftover chat streams cancelled. It passes over the chat it died
//! opening (`src/lib/openingChat.ts`), or this would go round in circles.

use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// Reloads allowed within [`WINDOW`]. A page that dies on every load is left
/// as it is after that, rather than reloaded for good.
const MAX_RELOADS: usize = 5;
const WINDOW: Duration = Duration::from_secs(60);

static RELOADS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

fn may_reload(reloads: &mut Vec<Instant>, now: Instant) -> bool {
    reloads.retain(|at| now.duration_since(*at) < WINDOW);
    let ok = reloads.len() < MAX_RELOADS;
    if ok {
        reloads.push(now);
    }
    ok
}

/// The renderer is gone: load the page again with `reload`.
pub fn recover(reload: impl FnOnce() -> tauri::Result<()>) {
    if !may_reload(&mut RELOADS.lock(), Instant::now()) {
        tracing::error!("the webview's renderer keeps crashing, not reloading it again");
        return;
    }
    tracing::warn!("the webview's renderer crashed, reloading the window");
    if let Err(e) = reload() {
        tracing::error!("couldn't reload the window: {e}");
    }
}

/// Watch `window`'s renderer. macOS has a hook for it on the Tauri builder
/// instead (`lib.rs`).
#[cfg(not(target_os = "macos"))]
pub fn watch(window: &tauri::WebviewWindow) {
    let w = window.clone();
    let watched = window.with_webview(move |webview| {
        #[cfg(windows)]
        if let Err(e) = watch_webview2(&webview.controller(), w) {
            tracing::warn!("couldn't watch for renderer crashes: {e}");
        }
        #[cfg(target_os = "linux")]
        {
            use gtk::glib::prelude::*;
            webview.inner().connect_local("web-process-terminated", false, move |_| {
                recover(|| w.reload());
                None
            });
        }
    });
    if let Err(e) = watched {
        tracing::warn!("couldn't watch for renderer crashes: {e}");
    }
}

#[cfg(windows)]
fn watch_webview2(
    controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    window: tauri::WebviewWindow,
) -> windows::core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    };
    use webview2_com::ProcessFailedEventHandler;

    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        if let Some(args) = args {
            // SAFETY: `kind` outlives the call, which only writes to it.
            unsafe { args.ProcessFailedKind(&mut kind)? };
        }
        // The others restart by themselves (GPU, utility), or a reload
        // doesn't help (the browser process).
        if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
            recover(|| window.reload());
        }
        Ok(())
    }));
    let mut token = 0;
    // SAFETY: called on the webview's own thread, as `with_webview` does;
    // WebView2 keeps its own reference to the handler.
    unsafe { controller.CoreWebView2()?.add_ProcessFailed(&handler, &mut token) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reloads_stop_when_they_come_too_fast() {
        let start = Instant::now();
        let mut reloads = Vec::new();
        for i in 0..MAX_RELOADS as u64 {
            assert!(may_reload(&mut reloads, start + Duration::from_secs(i)));
        }
        assert!(!may_reload(&mut reloads, start + Duration::from_secs(10)));
        // The first ones are over a minute old: a crash now is its own.
        assert!(may_reload(&mut reloads, start + WINDOW + Duration::from_secs(1)));
    }
}
