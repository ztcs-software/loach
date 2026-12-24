import type { EditorState, StateEffect, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import { createDocument, deleteDocument, getDocument, listDocuments, updateDocument } from "@/lib/tauri";
import { logger } from "@/lib/logger";
import { documentName } from "@/lib/writer";
import type { Proposal, Unplaced } from "@/lib/writerProposals";
import type { WriterDocumentMeta, WriterDocumentPatch } from "@/types";
import { useToastStore } from "./toastStore";

/** How long after the last change a document is saved, and the longest one
 *  waits while the user keeps typing. */
const SAVE_AFTER_MS = 500;
const SAVE_EVERY_MS = 2_000;

/**
 * A document as its editor has it. Kept here from when it's opened until it's
 * deleted or the window reloads, not in the page: the app lock and a visit to
 * another page take that away, and the undo history, the cursor and a text
 * that couldn't be saved must still be there when it's back.
 */
export interface OpenedDocument {
  /** The text it was opened with, for the editor's first state. */
  text: string;
  /** About this document: the user's note, sent with every request. */
  about: string;
  /** The editor's state, once there has been an editor. */
  state?: EditorState;
  /** The editor, while it's on the page. */
  view?: EditorView;
  /** Called after every change of `state`, and when the document is deleted,
   *  while a model writes in it. */
  onChange?: () => void;
  /** Where the editor was scrolled to when it was last taken away. */
  scroll?: StateEffect<unknown>;
  /** The text in the database, as the editor's document. */
  saved?: EditorState["doc"];
  /** Keep the text the next save replaces as a version. */
  keep?: "ai" | "restore";
}

const opened = new Map<string, OpenedDocument>();
/** New titles, languages and notes not saved yet. */
const renamed = new Map<string, Omit<WriterDocumentPatch, "content">>();

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** When the oldest change not saved yet was made. */
let unsavedSince = 0;
/** The save under way, or the last one. */
let lastSave: Promise<unknown> = Promise.resolve();
let held = false;
/** The user has been told that saving fails. */
let toldOfFailure = false;

export type WriterSaveState = "saved" | "saving" | "failed";

/** What a request would work on: the selected text, or the cursor. `"taken"`:
 *  the selection is in a passage that waits for the user's decision. */
export type WriterTarget = "selection" | "cursor" | "taken";

/** Whether a request can work on the section the cursor is in: there may be
 *  none, or it may have changes the user hasn't decided on. */
export type WriterSection = "none" | "free" | "taken";

/** What a line of text is: a heading of a level (1 to 6), in a list or a code
 *  block, or none of these. */
export type WriterLine = "text" | "bullet" | "number" | "check" | "code" | number;

/** What the toolbar shows: how the text at the cursor is formatted, and
 *  whether there's something to undo and redo. */
export interface WriterFormat {
  undo: boolean;
  redo: boolean;
  line: WriterLine;
  quote: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
}

interface WriterState {
  /** The last one written in first. */
  documents: WriterDocumentMeta[];
  loaded: boolean;
  /** The document on the page, or null for the list. */
  openId: string | null;
  saveState: WriterSaveState;
  /** The document a model is writing in (`lib/writerAi`), if any. Here, as
   *  that comes with the editor, and chats have to know. */
  asking: string | null;
  target: WriterTarget;
  section: WriterSection;
  format: WriterFormat;
  /** What a model proposes in the document on the page, and the changes no
   *  place was found for. */
  proposals: readonly Proposal[];
  unplaced: readonly Unplaced[];
  /** The proposal the cursor is at. */
  proposalHere: string | null;
  /** Where the editor shows the selection's menu, while it does. */
  menuHost: HTMLElement | null;
  load: () => Promise<void>;
  /** Show a document. Rejects with a message when it can't be read. */
  open: (id: string) => Promise<void>;
  /** Back to the list. */
  close: () => void;
  /** Make a document and open it. */
  create: (args: { title?: string; content?: string; language: string; about?: string }) => Promise<void>;
  rename: (id: string, title: string) => void;
  setLanguage: (id: string, language: string) => void;
  /** Set what "About this document" says. The document must be open. */
  setAbout: (id: string, about: string) => void;
  remove: (id: string) => Promise<void>;
}

/** What of `id` the database doesn't have yet. */
function unsaved(id: string): WriterDocumentPatch | null {
  const doc = opened.get(id);
  const text = doc?.state && doc.state.doc !== doc.saved ? { content: doc.state.doc.toString() } : null;
  const names = renamed.get(id);
  return text || names ? { ...names, ...text } : null;
}

function anyUnsaved(): boolean {
  return renamed.size > 0 || [...opened.values()].some((d) => d.state && d.state.doc !== d.saved);
}

function forget(id: string) {
  const doc = opened.get(id);
  opened.delete(id);
  doc?.onChange?.();
  renamed.delete(id);
  useWriterStore.setState((s) => ({
    documents: s.documents.filter((d) => d.id !== id),
    openId: s.openId === id ? null : s.openId,
  }));
}

function stopTimer() {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
}

/** Something changed: save it once the typing pauses. */
function saveSoon() {
  if (useWriterStore.getState().saveState !== "saving") useWriterStore.setState({ saveState: "saving" });
  if (held) return;
  const now = Date.now();
  if (saveTimer === null) unsavedSince = now;
  else clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveWriter(), Math.min(SAVE_AFTER_MS, Math.max(0, unsavedSince + SAVE_EVERY_MS - now)));
}

/** Save every change there is; whether all of it is now in the database. */
async function writeAll(): Promise<boolean> {
  let failed: { id: string; reason: string } | null = null;
  for (const id of new Set([...opened.keys(), ...renamed.keys()])) {
    const patch = held ? null : unsaved(id);
    if (!patch) continue;
    const doc = opened.get(id);
    const text = doc?.state?.doc;
    const names = renamed.get(id);
    const keep = doc?.keep;
    renamed.delete(id);
    if (doc) doc.keep = undefined;
    try {
      const meta = await updateDocument(id, patch, keep);
      if (!meta) {
        forget(id);
        continue;
      }
      if (doc) doc.saved = text;
      useWriterStore.setState((s) => ({
        documents: s.documents
          // The title and language as they are here: typed on since, maybe.
          .map((d) => (d.id === id ? { ...meta, title: d.title, language: d.language } : d))
          .sort((a, b) => b.updated_at - a.updated_at),
      }));
    } catch (e) {
      logger.error("couldn't save a document", e);
      failed ??= { id, reason: e instanceof Error ? e.message : String(e) };
      if (names) renamed.set(id, { ...names, ...renamed.get(id) });
      if (doc) doc.keep ??= keep;
    }
  }
  if (failed) {
    const { id, reason } = failed;
    // Once, not at every try after it: the page goes on saying "Not saved".
    if (!toldOfFailure) {
      const doc = useWriterStore.getState().documents.find((d) => d.id === id);
      useToastStore.getState().push({
        kind: "error",
        title: `Couldn't save “${doc ? documentName(doc) : "a document"}”`,
        body: `Your text is still here, and Loach tries again at your next change. (${reason})`,
      });
    }
    toldOfFailure = true;
    useWriterStore.setState({ saveState: "failed" });
    return false;
  }
  toldOfFailure = false;
  if (anyUnsaved()) return false;
  useWriterStore.setState({ saveState: "saved" });
  return true;
}

/** Save what's waiting now, rather than when the typing pauses. Resolves to
 *  whether everything is in the database. */
export function saveWriter(): Promise<boolean> {
  stopTimer();
  const save = lastSave.then(writeAll);
  // One that broke mustn't stop the ones after it.
  lastSave = save.catch(() => undefined);
  return save;
}

/** Save nothing more until the returned function is called: the documents
 *  are about to be erased or replaced, and a late save would write over what
 *  a backup brings back. Called off, what waited is saved after all. */
export function holdWriter(): () => void {
  held = true;
  stopTimer();
  return () => {
    held = false;
    if (anyUnsaved()) void saveWriter();
  };
}

export function openedDocument(id: string): OpenedDocument | undefined {
  return opened.get(id);
}

/** Change document `id` in its editor, or in the state kept of it while it's
 *  off the page. */
export function dispatchTo(id: string, spec: TransactionSpec) {
  const doc = opened.get(id);
  if (doc?.view) doc.view.dispatch(spec);
  else if (doc?.state) noteEditorState(id, doc.state.update(spec).state);
}

/** The editor's state after every change in it. */
export function noteEditorState(id: string, state: EditorState) {
  const doc = opened.get(id);
  if (!doc) return;
  doc.saved ??= state.doc;
  const changed = doc.state && doc.state.doc !== state.doc;
  doc.state = state;
  if (changed) saveSoon();
  doc.onChange?.();
}

/** A document's text and its note as they are now, saved or not. */
export async function documentContents(id: string): Promise<{ text: string; about: string }> {
  const doc = opened.get(id);
  if (doc) return { text: doc.state?.doc.toString() ?? doc.text, about: doc.about };
  const stored = await getDocument(id);
  if (!stored) throw new Error("This document no longer exists.");
  return { text: stored.content, about: stored.instructions };
}

export const useWriterStore = create<WriterState>((set) => ({
  documents: [],
  loaded: false,
  openId: null,
  saveState: "saved",
  asking: null,
  target: "cursor",
  section: "none",
  format: {
    undo: false,
    redo: false,
    line: "text",
    quote: false,
    bold: false,
    italic: false,
    strike: false,
    code: false,
    link: false,
  },
  proposals: [],
  unplaced: [],
  proposalHere: null,
  menuHost: null,

  load: async () => {
    await saveWriter();
    const documents = await listDocuments();
    // What couldn't be saved stays as the user has it.
    set({ documents: documents.map((d) => ({ ...d, ...renamed.get(d.id) })), loaded: true });
  },

  open: async (id) => {
    if (!opened.has(id)) {
      const stored = await getDocument(id);
      if (!stored) {
        forget(id);
        throw new Error("This document no longer exists.");
      }
      opened.set(id, { text: stored.content, about: stored.instructions });
    }
    set({ openId: id });
  },

  close: () => {
    set({ openId: null });
    void saveWriter();
  },

  create: async ({ title = "", content = "", language, about = "" }) => {
    const doc = await createDocument({ title, content, language });
    opened.set(doc.id, { text: content, about });
    set((s) => ({ documents: [doc, ...s.documents], openId: doc.id }));
    if (about) useWriterStore.getState().setAbout(doc.id, about);
  },

  rename: (id, title) => {
    renamed.set(id, { ...renamed.get(id), title });
    set((s) => ({ documents: s.documents.map((d) => (d.id === id ? { ...d, title } : d)) }));
    saveSoon();
  },

  setLanguage: (id, language) => {
    renamed.set(id, { ...renamed.get(id), language });
    set((s) => ({ documents: s.documents.map((d) => (d.id === id ? { ...d, language } : d)) }));
    saveSoon();
  },

  setAbout: (id, about) => {
    const doc = opened.get(id);
    if (!doc) return;
    doc.about = about;
    renamed.set(id, { ...renamed.get(id), instructions: about });
    saveSoon();
  },

  remove: async (id) => {
    await deleteDocument(id);
    forget(id);
  },
}));

// Leaving Loach for another window, hiding it, and closing it from anywhere
// but the title bar all start with one of these.
if (typeof document !== "undefined") {
  window.addEventListener("blur", () => void saveWriter());
  window.addEventListener("pagehide", () => void saveWriter());
  document.addEventListener("visibilitychange", () => void saveWriter());
}
