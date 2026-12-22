//! System notifications about routine runs: one that ended, or one waiting
//! for an approval. Sent from here only, so the renderer needs no permission
//! for it. A click opens the run's chat where the system reports one: always
//! on Linux, on Windows only while the banner is still on screen. The tray's
//! Routines entry and the dot on the rail are the ways that always work.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicI32, Ordering};

use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

/// Asks the renderer to show a run's chat (the payload, its id) or, with
/// none, the Routines page.
const OPEN_EVENT: &str = "routines://open";

/// Sent notifications whose click can still be traced to a chat.
const REMEMBERED: usize = 50;

static SENT: Mutex<VecDeque<(i32, String)>> = Mutex::new(VecDeque::new());
static NEXT_ID: AtomicI32 = AtomicI32::new(1);

/// What there is to tell about a run.
pub enum News {
    /// It ended, with this status and detail.
    Ended { status: String, detail: Option<String> },
    /// A tool call in it waits for the user's approval.
    Waiting,
}

impl News {
    /// Whether a routine set to `notify` tells the user this. A run they
    /// stopped themselves is never news.
    fn wanted(&self, notify: &str) -> bool {
        let problem = match self {
            News::Waiting => true,
            News::Ended { status, .. } if status == "cancelled" => return false,
            News::Ended { status, .. } => status != "succeeded",
        };
        match notify {
            "always" => true,
            "problems" => problem,
            _ => false,
        }
    }

    /// The notification's title and body. With an app lock set they name
    /// neither the routine nor what happened in it: a banner shows over the
    /// lock screen, and stays in the system's own list.
    fn text(&self, routine: &str, locked: bool) -> (String, String) {
        if locked {
            let body = match self {
                News::Waiting => "A routine is waiting for your approval.",
                News::Ended { status, .. } if status == "succeeded" => "A routine finished.",
                News::Ended { .. } => "A routine needs your attention.",
            };
            return ("Loach".into(), body.into());
        }
        let body = match self {
            News::Waiting => "Waiting for your approval.".into(),
            News::Ended { status, detail } => match (status.as_str(), detail.as_deref()) {
                ("succeeded", None) => "Finished.".into(),
                ("succeeded", Some(detail)) => format!("Finished. {detail}"),
                ("failed", Some(detail)) => format!("Couldn't finish: {detail}"),
                (_, Some(detail)) => detail.to_string(),
                (_, None) => "Couldn't finish.".into(),
            },
        };
        (routine.to_string(), body)
    }
}

/// Tell the user `news` about a run of `routine_id` in chat `session_id`,
/// if the routine is set to. Returns at once: the lock check may read the
/// keyring.
pub fn announce(app: &AppHandle, routine_id: String, session_id: Option<String>, news: News) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(state) = app.try_state::<crate::AppState>() else { return };
        let Ok(Some(routine)) = state.db.get_routine(&routine_id) else { return };
        if !news.wanted(&routine.notify) {
            return;
        }
        // A lock that can't be read counts as one.
        let locked = crate::security::status().map_or(true, |s| s.configured);
        let (title, body) = news.text(&routine.name, locked);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        if let Some(session_id) = session_id {
            let mut sent = SENT.lock();
            sent.push_back((id, session_id));
            if sent.len() > REMEMBERED {
                sent.pop_front();
            }
        }
        if let Err(e) = app.notification().builder().id(id).title(title).body(body).show() {
            tracing::warn!("couldn't send a routine notification: {e}");
        }
    });
}

/// Listen for clicks. Before anything is sent: the plugin reports only those
/// on notifications shown after.
pub fn init(app: &AppHandle) {
    let handle = app.clone();
    let listening = app.notification().on_action(move |action| {
        let Some(id) = action.notification().map(|n| n.id()) else { return };
        let session_id = SENT.lock().iter().find(|(sent, _)| *sent == id).map(|(_, s)| s.clone());
        open(&handle, session_id);
    });
    if let Err(e) = listening {
        tracing::warn!("notification clicks won't open their chats: {e}");
    }
}

/// Bring the window up on a run's chat, or on the Routines page. With an app
/// lock engaged, the lock screen comes up first.
pub fn open(app: &AppHandle, session_id: Option<String>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    let _ = app.emit(OPEN_EVENT, session_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ended(status: &str, detail: Option<&str>) -> News {
        News::Ended { status: status.into(), detail: detail.map(str::to_string) }
    }

    #[test]
    fn a_routine_hears_only_what_it_asked_for() {
        let told = |notify| {
            ["succeeded", "needs_attention", "failed", "timed_out", "cancelled"]
                .into_iter()
                .filter(|s| ended(s, None).wanted(notify))
                .collect::<Vec<_>>()
        };
        assert_eq!(told("always"), ["succeeded", "needs_attention", "failed", "timed_out"], "never one the user stopped");
        assert_eq!(told("problems"), ["needs_attention", "failed", "timed_out"]);
        assert!(told("never").is_empty());
        assert!(News::Waiting.wanted("problems"));
        assert!(!News::Waiting.wanted("never"));
    }

    #[test]
    fn the_text_says_which_routine_and_how_it_went() {
        let body = |news: News| news.text("Morning briefing", false).1;
        assert_eq!(News::Waiting.text("Morning briefing", false).0, "Morning briefing");
        assert_eq!(body(ended("succeeded", None)), "Finished.");
        assert_eq!(body(ended("succeeded", Some("Ran late."))), "Finished. Ran late.");
        assert_eq!(body(ended("failed", Some("model not found"))), "Couldn't finish: model not found");
        assert_eq!(body(ended("timed_out", Some("Stopped at the 15-minute time limit."))), "Stopped at the 15-minute time limit.");
    }

    #[test]
    fn with_an_app_lock_nothing_of_the_routine_shows() {
        let secret = "Letter to my lawyer";
        for news in [News::Waiting, ended("succeeded", None), ended("failed", Some(secret)), ended("needs_attention", Some(secret))] {
            let (title, body) = news.text(secret, true);
            assert_eq!(title, "Loach");
            assert!(!body.contains(secret), "{body}");
        }
    }
}
