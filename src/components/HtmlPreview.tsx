import { useEffect, useRef, useState } from "react";
import { Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { noteActivity } from "@/lib/autoLock";
import { sandboxPreviewUrl, windowCutOff } from "@/lib/tauri";
import { useSecurityStore } from "@/stores/securityStore";
import { useSettingsStore } from "@/stores/settingsStore";

/** One of the host page's reports (`preview.html`): exactly `{ type }`. */
function isFrameMessage(data: unknown, type: string): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    Object.keys(data).length === 1 &&
    (data as { type?: unknown }).type === type
  );
}

/** Whether the user has just clicked or pressed a key in `frame`, whose user
 *  activation reaches this window as well — or, where that isn't exposed,
 *  whether it has focus. The page can post the host page's reports too, so
 *  they count only then. */
function justUsed(frame: HTMLIFrameElement | null): boolean {
  const ua = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  return ua ? ua.isActive : document.activeElement === frame;
}

/** WebKit (macOS, Linux) runs the preview frame on the app's own main
 *  thread, so a page that loops forever freezes all of Loach; WebView2 gives
 *  the cross-site frame a process of its own. Said in the Run tooltip. */
const PREVIEW_SHARES_APP_THREAD =
  typeof navigator !== "undefined" && !/Windows/i.test(navigator.userAgent);

/** Internet cutoff keeps a page's scripts off where one can still reach a
 *  server with a `<link rel="preconnect">` (`sandbox.rs`): in WebKit any, and
 *  in a WebView2 window opened before the cutoff, Microsoft's. */
function useScriptsCutOff(): boolean {
  return useSettingsStore((s) => s.internet_cutoff) && !windowCutOff;
}

/** What an `HtmlPreview` runs in, and the button that lets its page's
 *  scripts run or stops them. */
export function PreviewScripts({ running: wanted, onToggle, disabled }: { running: boolean; onToggle: () => void; disabled?: boolean }) {
  const cutOff = useScriptsCutOff();
  const running = wanted && !cutOff;
  return (
    <>
      <span
        className="truncate text-xs text-foreground/45"
        title="Previews run sandboxed and offline: scripts, stylesheets, images and fonts from the web don't load, and the page can't reach Loach or your files."
      >
        {running ? "Offline sandbox" : cutOff ? "Scripts stay off with Internet cutoff on" : "Offline sandbox · scripts off"}
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={onToggle}
        disabled={disabled || cutOff}
        className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
        title={
          running
            ? "Show the page with its scripts off"
            : PREVIEW_SHARES_APP_THREAD
              ? "Run the page's scripts. The preview shares Loach's thread here, so a script that never stops freezes the app until you quit it."
              : "Run the page's scripts, still sandboxed and offline."
        }
      >
        {running ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        {running ? "Stop scripts" : "Run scripts"}
      </Button>
    </>
  );
}

/** Messages a second a page may send before it's taken for one flooding the
 *  app, and the loads of its own: each gets the whole page again. The host
 *  page's reports stay far below either. */
const MAX_MESSAGES_PER_SECOND = 100;
const MAX_LOADS_PER_SECOND = 5;

/**
 * Renders untrusted HTML — a model's code block, an `.html` attachment — as a
 * page inside the Code canvas.
 *
 * The page runs in a sandboxed iframe on the `loach-sandbox` protocol (see
 * `src-tauri/src/sandbox.rs` for what keeps it away from the app). The frame
 * loads a fixed host page that posts "ready"; we answer with the HTML and the
 * host replaces itself with it. Keying the iframe on `html` gives every new
 * source a fresh page, and a page that reloads itself asks again and gets
 * the same HTML back.
 *
 * With `scripts` off the host page is served under a CSP that runs only its
 * own script, so the page renders as markup and styles alone. Such a page can
 * still send the frame to the scripts-on host page, which gets no HTML.
 */
export function HtmlPreview({ html, scripts: wanted }: { html: string; scripts: boolean }) {
  const scripts = !useScriptsCutOff() && wanted;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const src = sandboxPreviewUrl(scripts);
  /** The page flooded the app with messages and was taken away: answering
   *  them kept Loach too busy to notice Stop scripts being clicked. */
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    setStopped(false);
    let second = 0;
    let messages = 0;
    let loads = 0;
    const onMessage = (e: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || e.source !== frame) return;
      // Counted before `data` is read, which is what decodes a large one.
      const now = Math.floor(performance.now() / 1000);
      if (now !== second) {
        second = now;
        messages = 0;
        loads = 0;
      }
      messages += 1;
      if (messages > MAX_MESSAGES_PER_SECOND) {
        setStopped(true);
        return;
      }
      // Typing or playing in the frame never reaches the app's own listeners,
      // so the host page reports it, and the panic key pressed in there.
      // Nothing else the frame sends is honoured.
      if (isFrameMessage(e.data, "loach-preview:lock")) {
        // The key was pressed in the frame, so it has focus; the click on
        // Run scripts, which counts as use as well, leaves that outside.
        if (document.activeElement === frameRef.current && justUsed(frameRef.current)) {
          useSecurityStore.getState().lock();
        }
        return;
      }
      if (isFrameMessage(e.data, "loach-preview:activity")) {
        // Else the page could hold the idle lock off for someone who walked
        // away.
        if (justUsed(frameRef.current)) noteActivity();
        return;
      }
      if (e.data?.type !== "loach-preview:ready" || e.data.scripts !== scripts) return;
      loads += 1;
      if (loads > MAX_LOADS_PER_SECOND) {
        setStopped(true);
        return;
      }
      // The frame's origin is opaque, so "*" is the only target that reaches
      // it; `frame-src` means only our own host page can be loaded there.
      frame.postMessage({ type: "loach-preview:render", html }, "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html, scripts]);

  if (!src) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
        HTML preview is only available in the desktop app.
      </div>
    );
  }

  if (stopped) {
    return (
      <div
        role="alert"
        className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground"
      >
        This page was stopped because it kept Loach too busy.
        {scripts && " Press Stop scripts to see it without them."}
      </div>
    );
  }

  return (
    <iframe
      key={`${scripts}:${html}`}
      ref={frameRef}
      src={src}
      title="HTML preview"
      // No `allow-same-origin` (keeps the origin opaque), popups, modals,
      // downloads or top navigation. `allow-forms` is there only because
      // without it a form's `submit` event never fires, which breaks the
      // usual `preventDefault()` handler; the host CSP's `form-action 'none'`
      // still blocks the submission itself.
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      // White like a browser tab: a page that sets no background would
      // otherwise show the canvas through it.
      className="min-h-0 w-full flex-1 border-0 bg-white"
    />
  );
}
