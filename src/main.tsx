import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applySavedLook } from "./stores/settingsStore";
import { useToastStore } from "./stores/toastStore";
import { logger } from "./lib/logger";
import { primaryMod } from "./lib/shortcuts";
import "./styles/globals.css";

// Suppress the WebView's native context menu globally, EXCEPT inside form
// fields where right-click → Cut/Copy/Paste is genuinely useful and the
// keyboard shortcuts (Ctrl/Cmd + C/V/X/A) are too painful to rely on
// exclusively. Loach has its own inline menus everywhere else a right-
// click is meaningful (chat-row kebabs via `onContextMenu`, tile menus,
// header dropdowns); the browser-default "Back / Refresh / Save as /
// Print / Inspect" menu shouldn't surface in a packaged app.
//
// Listener installed at module scope (not in a React effect) so it fires
// for the entire lifetime of the document, including any modal/portal
// children Radix mounts. React `onContextMenu` handlers in components
// (e.g. `SessionRow`) keep working — they bubble independently and call
// `preventDefault()` themselves, which is idempotent with this one.
window.addEventListener("contextmenu", (e) => {
  const target = e.target as Element | null;
  // Leave editable surfaces alone so the OS-native copy/paste menu still
  // appears. `closest` matches the click target *and* its ancestors so
  // a right-click on a span inside a contenteditable div still falls
  // through.
  if (
    target?.closest(
      'input, textarea, [contenteditable=""], [contenteditable="true"]',
    )
  ) {
    return;
  }
  e.preventDefault();
});

// Suppress the WebView's built-in find-in-page accelerators. On Windows
// (WebView2) F3, Ctrl+G and Ctrl+F pop a Chrome-style toolbar that doesn't
// match the app's chrome and isn't wired to any Loach search surface.
// Ctrl+F is only kept from the WebView, not stopped: `KeyboardShortcuts`
// still gets it and opens the in-chat finder where its gates allow — where
// they don't (Private Chat, a dialog, the lock screen) the toolbar opened.
// Through `primaryMod`: on macOS Ctrl+F belongs to the text field.
// Writer's editor has a find of its own on all of these keys.
window.addEventListener(
  "keydown",
  (e) => {
    if ((e.target as Element | null)?.closest?.(".cm-editor")) return;
    const k = e.key.toLowerCase();
    if (((e.ctrlKey || e.metaKey) && k === "g") || e.key === "F3") {
      e.preventDefault();
      e.stopPropagation();
    } else if (k === "f" && primaryMod(e) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
    }
  },
  { capture: true },
);

// Last-resort safety net for promise rejections that nothing caught. The
// mutating store actions now surface their own failures via toast; this only
// fires for anything that still slips through (a future fire-and-forget
// caller, an unexpected throw) so a failure is never completely invisible.
// No `preventDefault()` — devs still get the console trace in dev builds.
window.addEventListener("unhandledrejection", (e) => {
  const reason = e.reason;
  logger.error("unhandledrejection", reason);
  useToastStore.getState().push({
    kind: "error",
    title: "Something went wrong",
    body: reason instanceof Error ? reason.message : String(reason),
  });
});

applySavedLook();

ReactDOM.createRoot(document.getElementById("root")!, {
  // React 19 stopped re-throwing render errors: uncaught ones go to
  // `window.reportError` and boundary-caught ones to a lone `console.error`.
  // Nothing here listens for either, so without these two hooks a render
  // crash is invisible outside devtools — including throws from ref
  // callbacks and layout-effect cleanups, which no ErrorBoundary can catch.
  // Route them through the same logger + toast path as the rejection
  // handler above. `onCaughtError` only logs: a boundary already handled it
  // and is rendering its own fallback, so a toast would double up.
  onUncaughtError: (error) => {
    logger.error("uncaught render error", error);
    useToastStore.getState().push({
      kind: "error",
      title: "Something went wrong",
      body: error instanceof Error ? error.message : String(error),
    });
  },
  onCaughtError: (error) => {
    logger.error("caught render error", error);
  },
}).render(
  <React.StrictMode>
    {/* Outermost safety net. Catches anything that escapes the per-panel
        boundaries inside App.tsx (or that fails before App's own boundaries
        mount — e.g., a crash in a top-level provider, store hydrate, etc.).
        `scope="app"` means the only escape is a full Reload Loach button. */}
    <ErrorBoundary name="Loach" scope="app">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
