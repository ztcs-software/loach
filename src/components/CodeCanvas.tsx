import { useEffect, useMemo, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { Check, Copy, Download, MessageSquarePlus, PenLine, RotateCw, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CanvasEditor } from "./CanvasEditor";
import { CodeView } from "./CodeView";
import { HtmlPreview, PreviewScripts } from "./HtmlPreview";
import {
  useCanvasStore,
  clampCanvasWidth,
  isHtmlLanguage,
  CANVAS_MIN_WIDTH,
  type CanvasView,
} from "@/stores/canvasStore";
import { useChatStore } from "@/stores/chatStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { codeBlocks } from "@/lib/codeBlocks";
import { openInWriter } from "@/lib/openInWriter";
import { openInVscode } from "@/lib/tauri";
import { saveCodeToFile, defaultFilename } from "@/lib/codeExport";
import { cn } from "@/lib/utils";

/**
 * Right-side code canvas — opens via "Open in canvas" on any inline
 * `CodeBlock`, or from an attachment chip.
 *
 * Four behaviours layered on the original read-only viewer:
 *  - editable once the block is complete (`CanvasEditor`), as a copy: the
 *    reply or file it came from stays as it was;
 *  - horizontally resizable via a left-edge drag handle (width persisted in
 *    `canvasStore`);
 *  - live: when opened on a still-streaming code block it mirrors that block
 *    as it generates, by re-deriving from the bound message in `chatStore`;
 *  - HTML gets a Code / Preview switch that renders the page in a sandbox
 *    (`HtmlPreview`).
 *
 * Mutually exclusive with `ParameterPanel` (App.tsx swaps which one renders
 * in the right slot).
 */
export function CodeCanvas() {
  const isOpen = useCanvasStore((s) => s.isOpen);
  const code = useCanvasStore((s) => s.code);
  const original = useCanvasStore((s) => s.original);
  const language = useCanvasStore((s) => s.language);
  const title = useCanvasStore((s) => s.title);
  const name = useCanvasStore((s) => s.name);
  const binding = useCanvasStore((s) => s.binding);
  const view = useCanvasStore((s) => s.view);
  const width = useCanvasStore((s) => s.width);
  const close = useCanvasStore((s) => s.close);
  const setWidth = useCanvasStore((s) => s.setWidth);
  const setView = useCanvasStore((s) => s.setView);
  const revert = useCanvasStore((s) => s.revert);
  const editorRef = useRef<EditorView | null>(null);
  // Without an open chat there's no message to add to.
  const hasChat = useChatStore((s) => s.activeSessionId !== null);

  // Live source: the bound message's current content (null when not bound or
  // the message is gone). A primitive selector so we only re-render when the
  // text actually changes.
  const liveContent = useChatStore((s) =>
    binding
      ? s.messages[binding.sessionId]?.find((m) => m.id === binding.messageId)
          ?.content ?? null
      : null,
  );

  const [copied, setCopied] = useState(false);
  // Transient width while dragging the resize handle — committed (and
  // persisted) to the store on pointer-up so we don't write localStorage on
  // every move.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  // Narrowed to what this window has room for beside the chat, also when the
  // window shrinks or the chat list opens with the canvas up.
  const chatListOpen = useUIStore((s) => s.sidebarOpen);
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const clamp = (w: number) => clampCanvasWidth(w, windowWidth, chatListOpen);
  const shownWidth = clamp(dragWidth ?? width);
  // Bumped by the preview's Reload button to remount the frame.
  const [reloadNonce, setReloadNonce] = useState(0);
  // The source whose preview may run its scripts. Previews start with
  // scripts off, and any other source (a new block, an edit) is off again.
  const [scriptsFor, setScriptsFor] = useState<string | null>(null);

  // When bound to a live message, re-extract the bound block so the canvas
  // tracks the streaming code — verbatim, since code is never TeX-rewritten.
  // Falls back to the snapshot the canvas was opened with (attachments,
  // completed blocks, or a deleted source).
  const live = useMemo(
    () =>
      binding && liveContent != null
        ? (codeBlocks(liveContent)[binding.blockIndex] ?? null)
        : null,
    [binding, liveContent],
  );
  const displayCode = live ? live.code : code;
  const displayLanguage = live ? live.language : language;

  // True only while the bound message is ACTIVELY streaming (not merely still
  // bound after it finished).
  const bindingStreaming = useChatStore((s) => {
    if (!binding || s.streamingSessionId !== binding.sessionId) return false;
    const msgs = s.messages[binding.sessionId];
    const last = msgs && msgs.length > 0 ? msgs[msgs.length - 1] : null;
    return !!last && last.id === binding.messageId;
  });

  // Once the reply has finished the block is final: keep it as a snapshot.
  // A binding left live went on following the message after it was done.
  const freeze = useCanvasStore((s) => s.freeze);
  useEffect(() => {
    if (binding && !bindingStreaming) {
      freeze(live ? live.code : code, live ? live.language : language);
    }
  }, [binding, bindingStreaming, live, code, language, freeze]);

  if (!isOpen) return null;

  // Plain text and "no language" both render as the text variant — same as
  // the inline code block toolbar already does.
  const isText =
    !displayLanguage ||
    displayLanguage === "text" ||
    displayLanguage === "plain" ||
    displayLanguage === "plaintext" ||
    displayLanguage === "txt";

  const heading = title?.trim() || (isText ? "Text canvas" : "Code Canvas");
  const badgeLabel = isText ? "Text" : displayLanguage;
  const previewable = isHtmlLanguage(displayLanguage);
  const showPreview = previewable && view === "preview";
  const runScripts = scriptsFor === displayCode;
  // Not by a newline at the end, which the same block can have or not.
  const edited = !binding && code.trimEnd() !== original.trimEnd();
  const filename = name ?? defaultFilename(displayLanguage);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't copy",
        body: "Clipboard isn't available in this window.",
      });
    }
  };

  const onExport = () => {
    void saveCodeToFile(displayCode, displayLanguage, filename);
  };

  // As a file dropped on the composer: added to what's written there.
  const onAddToMessage = () => {
    const file = new File([displayCode], filename, { type: "text/plain" });
    window.dispatchEvent(new CustomEvent("loach:attach-files", { detail: [file] }));
  };

  const onOpenInVscode = async () => {
    try {
      await openInVscode(displayCode, filename);
    } catch (e) {
      // The Rust command rejects with a ready-to-show string (e.g. `code`
      // not on PATH); fall back to a generic line for anything unexpected.
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't open in VS Code",
        body: typeof e === "string" ? e : "Something went wrong launching VS Code.",
      });
    }
  };

  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = shownWidth;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    let current = startWidth;
    const onMove = (ev: PointerEvent) => {
      // Canvas hugs the right edge, so dragging the handle left widens it.
      current = clamp(startWidth + (startX - ev.clientX));
      setDragWidth(current);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      // Commit once (persists to localStorage); drop the transient width. A
      // plain click keeps the stored one, which may be wider than shown.
      if (current !== startWidth) setWidth(current);
      setDragWidth(null);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    // A cancelled pointer (touch cancel, an OS gesture, lost capture) never
    // fires `pointerup`. Without this the listeners stayed attached and
    // `dragWidth` froze at its transient value — so the NEXT drag ran two
    // sets of handlers with conflicting `startWidth`s and the panel jumped.
    handle.addEventListener("pointercancel", onUp);
  };

  // The same from the keyboard: the handle was named but not reachable by
  // Tab, and keys did nothing. Left widens, as dragging left does.
  const onResizeKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    const delta = e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0;
    if (delta === 0) return;
    e.preventDefault();
    setWidth(clamp(shownWidth + delta));
  };

  // Too narrow for the buttons' names beside the heading.
  const iconsOnly = shownWidth < 500;

  return (
    <aside
      style={{ width: shownWidth, minWidth: CANVAS_MIN_WIDTH }}
      className={cn(
        // A card of its own beside the chat's, on the background layer
        // (`.surface-card`), rather than a pane split off it by a line.
        "surface-card relative mb-2 mr-2 flex flex-col overflow-hidden rounded-xl",
        // Solid theme-aware fill — see the original note: a flat surface keeps
        // the canvas from reading as two stacked panels under the dark
        // syntax-highlight slab. On Aurora a dimmed sheet the mesh shows
        // through, like the chat card (`--canvas-surface`).
        "bg-[hsl(var(--canvas-surface))]",
      )}
    >
      {/* Left-edge resize handle. A hairline that thickens on hover; the wide
          hit area makes it easy to grab without a visible bar. */}
      <div
        onPointerDown={onResizeStart}
        onKeyDown={onResizeKey}
        tabIndex={0}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize canvas"
        aria-valuenow={shownWidth}
        aria-valuemin={CANVAS_MIN_WIDTH}
        aria-valuemax={clamp(Number.POSITIVE_INFINITY)}
        className="group absolute left-0 top-0 z-30 h-full w-1.5 -translate-x-1/2 cursor-col-resize outline-none"
      >
        <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:bg-primary/40 group-focus-visible:bg-primary/70" />
      </div>

      <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={close}
            aria-label="Close canvas"
            title="Close canvas"
            className="h-7 w-7 rounded-md text-foreground/55 hover:bg-foreground/10 hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </Button>
          <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground/85">
            {heading}
          </h2>
          <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-2xs uppercase tracking-wider text-foreground/55">
            {badgeLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void onOpenInVscode()}
            className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
            title="Open in VS Code"
          >
            <VsCodeIcon className="h-3.5 w-3.5" /> {!iconsOnly && "VS Code"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void openInWriter(displayCode, displayLanguage, name ?? undefined)}
            disabled={bindingStreaming}
            className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
            title="Open in Writer"
          >
            <PenLine className="h-3.5 w-3.5" /> {!iconsOnly && "Writer"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void onCopy()}
            className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
            title="Copy code"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" /> {!iconsOnly && "Copied"}
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" /> {!iconsOnly && "Copy"}
              </>
            )}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onExport}
            className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
            title={`Export to ${defaultFilename(displayLanguage)}`}
          >
            <Download className="h-3.5 w-3.5" /> {!iconsOnly && "Export"}
          </Button>
        </div>
      </header>

      {previewable && (
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3">
          <Tabs value={view} onValueChange={(v) => setView(v as CanvasView)}>
            <TabsList className="h-7 rounded-lg p-0.5">
              <TabsTrigger value="code" className="rounded-md px-2.5 py-0.5 text-xs">
                Code
              </TabsTrigger>
              <TabsTrigger value="preview" className="rounded-md px-2.5 py-0.5 text-xs">
                Preview
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {showPreview && (
            <div className="flex min-w-0 items-center gap-1">
              <PreviewScripts
                running={runScripts}
                onToggle={() => setScriptsFor(runScripts ? null : displayCode)}
                disabled={bindingStreaming}
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setReloadNonce((n) => n + 1)}
                disabled={bindingStreaming}
                className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
                title="Reload preview"
              >
                <RotateCw className="h-3.5 w-3.5" /> Reload
              </Button>
            </div>
          )}
        </div>
      )}

      {showPreview ? (
        // Re-rendering the page on every token would restart its scripts
        // each flush; show it once the block settles instead.
        bindingStreaming ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
            The preview appears when the code finishes generating.
          </div>
        ) : (
          <HtmlPreview key={reloadNonce} html={displayCode} scripts={runScripts} />
        )
      ) : binding ? (
        <CodeView code={displayCode} />
      ) : (
        <CanvasEditor original={original} language={displayLanguage} viewRef={editorRef} />
      )}

      {/* What to do with the changes, which nothing saves. */}
      {edited && (
        <footer className="flex h-10 shrink-0 items-center justify-between gap-2 border-t border-foreground/[0.08] px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-2xs text-foreground/65">
              Edited
            </span>
            <span className="truncate text-xs text-foreground/55">Kept until you close Loach</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => revert(editorRef.current)}
              className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
              title="Go back to the original code"
            >
              <Undo2 className="h-3.5 w-3.5" /> Revert
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={onAddToMessage}
              disabled={!hasChat}
              className="h-7 gap-1 rounded-md px-2 text-xs text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
              title="Attach your version to your next message, so the model works from it"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" /> Add to message
            </Button>
          </div>
        </footer>
      )}
    </aside>
  );
}

/** The official VS Code logo mark (single-path silhouette), rendered in the
 *  brand blue so the action reads unmistakably as VS Code rather than a
 *  generic editor glyph. Sizing comes from the caller via `className`. */
function VsCodeIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="#0098FF"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z" />
    </svg>
  );
}
