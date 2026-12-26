import type { EditorState, StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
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

/** The editor of a block the user has changed, as it was last on screen. */
interface CanvasDraft {
  state: EditorState;
  scroll?: StateEffect<unknown>;
}

/** The blocks changed since Loach started, by their text before that. Kept
 *  so that closing the canvas, opening another block or showing the preview
 *  loses neither the changes nor what can be undone. In memory only: what
 *  should last goes to Writer, a file or a message. */
const drafts = new Map<string, CanvasDraft>();

/** A block has a newline at its end when it's opened from a finished reply,
 *  and none when it was followed while it streamed. */
const keyOf = (original: string) => original.trimEnd();

export function canvasDraft(original: string): CanvasDraft | undefined {
  return drafts.get(keyOf(original));
}

/** The text of `state`, with the line endings its file came with: the editor
 *  has only "\n". */
function textOf(state: EditorState, original: string): string {
  const text = state.doc.toString();
  return original.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
}

/** A block as the canvas shows it: with the changes made to it before. */
function withDraft(original: string): Pick<CanvasState, "original" | "code"> {
  const draft = canvasDraft(original);
  return { original, code: draft ? textOf(draft.state, original) : original };
}

interface CanvasState {
  isOpen: boolean;
  /** Raw source pushed in by `CodeBlock` when the user hits "Open in canvas",
   *  with the user's changes. */
  code: string;
  /** The same without them, as the reply or file has it. Neither is ever
   *  changed from here. */
  original: string;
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
  /** Drop the live binding, keeping the block as it now stands. It can be
   *  edited from then on. */
  freeze: (code: string, language: string | null) => void;
  /** The user changed the block on show: its editor's new state. */
  edit: (state: EditorState) => void;
  /** Put the original text back, in `view` where the editor is on screen. A
   *  change like any other, so undo brings the user's back. */
  revert: (view: EditorView | null) => void;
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
 *
 * A snapshot can be edited (`CanvasEditor`). That changes only what the canvas
 * has: its copy, export and preview, and what it sends to Writer, VS Code or
 * the next message. The reply stays what the model wrote.
 */
export const useCanvasStore = create<CanvasState>((set, get) => ({
  isOpen: false,
  code: "",
  original: "",
  language: null,
  title: null,
  name: null,
  binding: null,
  view: "code",
  width: initialWidth(),
  open: ({ code, language, title, name, view }) =>
    set({
      isOpen: true,
      ...withDraft(code),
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
      original: code,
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
  freeze: (code, language) => set({ ...withDraft(code), language, binding: null }),
  edit: (state) => {
    const { original } = get();
    drafts.set(keyOf(original), { ...canvasDraft(original), state });
    set({ code: textOf(state, original) });
  },
  revert: (view) => {
    const { original, edit } = get();
    const state = view?.state ?? canvasDraft(original)?.state;
    if (!state) return;
    const back = state.update({
      changes: { from: 0, to: state.doc.length, insert: original },
      // Named, or it could join the typing just before it as one undo step.
      userEvent: "revert",
    });
    if (view) view.dispatch(back);
    else edit(back.state);
  },
  setView: (view) => set({ view }),
  close: () => set({ isOpen: false, binding: null }),
  setWidth: (width) => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(WIDTH_KEY, String(width));
    }
    set({ width });
  },
}));
