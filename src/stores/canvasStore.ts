import { create } from "zustand";
import { codeBlocks } from "@/lib/codeBlocks";
import { useChatStore } from "@/stores/chatStore";

/** localStorage key for the persisted canvas width. */
const WIDTH_KEY = "loach:canvas-width";

/** Hard limits for the draggable canvas width. The min keeps the header
 *  controls from colliding; the max depends on the window
 *  (`clampCanvasWidth`), so the chat never gets squeezed to nothing. */
export const CANVAS_MIN_WIDTH = 320;

/** Lower bound of chat width we refuse to cross when sizing the canvas, so
 *  there's always a usable transcript next to it. */
const CHAT_MIN_WIDTH = 420;

/** The rest of the window beside the chat and the canvas: the icon rail
 *  (72px) and each card's right margin (8px), plus the chat list (256px)
 *  while it's open. */
const RAIL_AND_MARGINS = 72 + 8 + 8;
const CHAT_LIST_WIDTH = 256;

/** The width a canvas set to `width` gets in this window: what leaves the
 *  chat its minimum, and never less than the canvas's own. Applied when the
 *  canvas is drawn, not to the stored width, so a canvas narrowed by a small
 *  window goes back once there's room. */
export function clampCanvasWidth(
  width: number,
  windowWidth: number,
  chatListOpen: boolean,
): number {
  const beside = RAIL_AND_MARGINS + (chatListOpen ? CHAT_LIST_WIDTH : 0);
  const max = Math.max(CANVAS_MIN_WIDTH, windowWidth - beside - CHAT_MIN_WIDTH);
  return Math.min(max, Math.max(CANVAS_MIN_WIDTH, Math.round(width)));
}

/** Initial width: the user's persisted choice, else a sensible default that
 *  mirrors the old `clamp(360px, 42vw, 720px)` behaviour. */
function initialWidth(): number {
  if (typeof window !== "undefined") {
    const saved = window.localStorage.getItem(WIDTH_KEY);
    if (saved) {
      const n = Number(saved);
      if (Number.isFinite(n)) return n;
    }
    return Math.round(window.innerWidth * 0.42);
  }
  return 560;
}

/** Identifies the live source a canvas is bound to: the fenced code block of
 *  a streaming message that the canvas was opened on, which we mirror as it
 *  streams. Null for static snapshots (attachments, a completed code block
 *  opened after the fact, or a live one whose reply has finished). */
export interface CanvasBinding {
  sessionId: string;
  messageId: string;
  /** The block's position among the message's fenced blocks. Following the
   *  message's last block instead switched a "Preview" of an ```html block
   *  over to the ```bash block the reply went on to write. */
  blockIndex: number;
}

/** What the canvas body shows: the source, or — for HTML — the rendered page. */
export type CanvasView = "code" | "preview";

/** Languages the canvas can render as a page (`html` code fences and
 *  `.html` / `.htm` attachments, whose extension is their language). */
export function isHtmlLanguage(language: string | null | undefined): boolean {
  return language === "html" || language === "htm";
}

interface CanvasState {
  isOpen: boolean;
  /** Raw source pushed in by `CodeBlock` when the user hits "Open in canvas". */
  code: string;
  /** Highlight.js language id, lower-case (e.g. `python`, `tsx`). Used both
   *  to drive syntax highlighting in the canvas and to pick a default file
   *  extension on Export. */
  language: string | null;
  /** Optional human title shown in the canvas header. The canvas falls back
   *  to a derived label (e.g. "Python") when null. */
  title: string | null;
  /** Optional filename hint — used as the Export dialog's default file
   *  name when the canvas was opened from an attachment chip (so the saved
   *  file inherits the original name like `notes.md` instead of a generic
   *  `snippet.md`). Null when the canvas was opened from a code block in
   *  a model reply, where there's no source filename to preserve. */
  name: string | null;
  /** When set, the canvas mirrors this block of the message as it streams.
   *  `code`/`language` still hold the snapshot captured at open time so the
   *  canvas renders before the first live tick and after the source message
   *  goes away. */
  binding: CanvasBinding | null;
  /** Code or rendered preview. Only honoured for HTML; other languages
   *  always show the code. */
  view: CanvasView;
  /** Current width of the canvas in px. Persisted across sessions. */
  width: number;

  /** Open with a static snapshot (attachments, completed blocks). */
  open: (args: {
    code: string;
    language: string | null;
    title?: string;
    name?: string;
    view?: CanvasView;
  }) => void;
  /** Open bound to a streaming message's last code block — the one still
   *  growing. The snapshot seeds the initial render; the canvas re-derives
   *  from the live message after. */
  openLive: (args: {
    sessionId: string;
    messageId: string;
    code: string;
    language: string | null;
    title?: string;
    view?: CanvasView;
  }) => void;
  /** Drop the live binding, keeping the block as it now stands. */
  freeze: (code: string, language: string | null) => void;
  setView: (view: CanvasView) => void;
  close: () => void;
  setWidth: (width: number) => void;
}

/**
 * Holds the artifact currently shown in the right-side code canvas.
 *
 * Single-slot — opening a different code block replaces the contents. The
 * `binding` lets a single slot also track a still-streaming block (feature:
 * "auto-update code as it generates"); attachment-opened canvases keep
 * `binding` null and stay a static snapshot.
 */
export const useCanvasStore = create<CanvasState>((set) => ({
  isOpen: false,
  code: "",
  language: null,
  title: null,
  name: null,
  binding: null,
  view: "code",
  width: initialWidth(),
  open: ({ code, language, title, name, view }) =>
    set({
      isOpen: true,
      code,
      language,
      title: title ?? null,
      name: name ?? null,
      binding: null,
      view: view ?? "code",
    }),
  openLive: ({ sessionId, messageId, code, language, title, view }) => {
    const content =
      useChatStore.getState().messages[sessionId]?.find((m) => m.id === messageId)
        ?.content ?? "";
    set({
      isOpen: true,
      code,
      language,
      title: title ?? null,
      name: null,
      binding: {
        sessionId,
        messageId,
        blockIndex: Math.max(0, codeBlocks(content).length - 1),
      },
      view: view ?? "code",
    });
  },
  freeze: (code, language) => set({ code, language, binding: null }),
  setView: (view) => set({ view }),
  close: () => set({ isOpen: false, binding: null }),
  setWidth: (width) => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(WIDTH_KEY, String(width));
    }
    set({ width });
  },
}));
