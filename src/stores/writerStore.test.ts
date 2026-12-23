// Writer saves as the user types. What must hold: nothing typed is lost to a
// save that fails or to one still under way, nothing is written while the
// data is being erased or replaced (and all of it once that's called off),
// and a document that's gone stays gone.

import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    createDocument: vi.fn(),
    deleteDocument: vi.fn(),
    getDocument: vi.fn(),
    listDocuments: vi.fn(),
    updateDocument: vi.fn(),
  };
});

import { createDocument, deleteDocument, getDocument, updateDocument } from "@/lib/tauri";
import type { WriterDocumentMeta, WriterDocumentPatch } from "@/types";
import { useToastStore } from "./toastStore";
import { documentContents, holdWriter, noteEditorState, openedDocument, saveWriter, useWriterStore } from "./writerStore";

const meta = (id: string, patch: WriterDocumentPatch = {}): WriterDocumentMeta => ({
  id,
  title: patch.title ?? "",
  excerpt: patch.content ?? "",
  language: patch.language ?? "markdown",
  words: 0,
  chars: 0,
  lines: 1,
  created_at: 1,
  updated_at: 1,
});

/** The editor's state for `id`, as its component starts it. */
function mount(id: string): EditorState {
  const doc = openedDocument(id)!;
  const state = doc.state ?? EditorState.create({ doc: doc.text });
  noteEditorState(id, state);
  return state;
}

function type(id: string, text: string) {
  const state = openedDocument(id)!.state!;
  noteEditorState(id, state.update({ changes: { from: state.doc.length, insert: text } }).state);
}

// A toast times itself out on it.
vi.stubGlobal("window", globalThis);

let nextId = 0;
async function newDocument(content = ""): Promise<string> {
  const id = `doc-${++nextId}`;
  vi.mocked(createDocument).mockResolvedValueOnce(meta(id, { content }));
  await useWriterStore.getState().create({ content, language: "markdown" });
  mount(id);
  return id;
}

/** The texts saved to `id`, in order. */
const savedTexts = (id: string) =>
  vi.mocked(updateDocument).mock.calls.filter((c) => c[0] === id && c[1].content !== undefined).map((c) => c[1].content);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(updateDocument).mockReset();
  vi.mocked(updateDocument).mockImplementation(async (id, patch) => meta(id, patch));
  useToastStore.setState({ toasts: [] });
});

afterEach(async () => {
  for (const d of useWriterStore.getState().documents) await useWriterStore.getState().remove(d.id);
  vi.useRealTimers();
});

describe("autosave", () => {
  it("saves once the typing pauses, and every two seconds while it doesn't", async () => {
    const id = await newDocument();
    type(id, "a");
    expect(useWriterStore.getState().saveState).toBe("saving");
    await vi.advanceTimersByTimeAsync(499);
    expect(updateDocument).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(savedTexts(id)).toEqual(["a"]);
    expect(useWriterStore.getState().saveState).toBe("saved");

    for (let i = 0; i < 11; i++) {
      type(id, "b");
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(savedTexts(id)).toEqual(["a", `a${"b".repeat(10)}`]);
  });

  it("leaves a document alone that was only opened, and one whose cursor moved", async () => {
    const id = await newDocument("text");
    const state = openedDocument(id)!.state!;
    noteEditorState(id, state.update({ selection: { anchor: 2 } }).state);
    await saveWriter();
    expect(updateDocument).not.toHaveBeenCalled();
  });

  it("saves what was typed during a save", async () => {
    const id = await newDocument();
    let finish = (_: WriterDocumentMeta) => {};
    vi.mocked(updateDocument).mockImplementationOnce(() => new Promise((r) => (finish = r)));
    type(id, "one");
    await vi.advanceTimersByTimeAsync(500);
    type(id, " two");
    finish(meta(id));
    await vi.advanceTimersByTimeAsync(0);
    expect(useWriterStore.getState().saveState).toBe("saving");
    await vi.advanceTimersByTimeAsync(500);
    expect(savedTexts(id)).toEqual(["one", "one two"]);
    expect(useWriterStore.getState().saveState).toBe("saved");
  });

  it("keeps a title as it's being typed, whatever the save in between returns", async () => {
    const id = await newDocument();
    useWriterStore.getState().rename(id, "My ");
    vi.mocked(updateDocument).mockResolvedValueOnce(meta(id, { title: "My" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.mocked(updateDocument).mock.calls[0]).toEqual([id, { title: "My " }, undefined]);
    expect(useWriterStore.getState().documents[0].title).toBe("My ");
  });

  it("holds on to what couldn't be saved, and says so once", async () => {
    const id = await newDocument();
    vi.mocked(updateDocument).mockRejectedValueOnce("disk full").mockRejectedValueOnce("disk full");
    openedDocument(id)!.keep = "restore";
    type(id, "precious");
    useWriterStore.getState().rename(id, "Named");
    expect(await saveWriter()).toBe(false);
    expect(useWriterStore.getState().saveState).toBe("failed");
    useWriterStore.getState().close();
    await vi.advanceTimersByTimeAsync(0);
    expect(useToastStore.getState().toasts).toHaveLength(1);

    // The page was left and is back: the text comes from here, not from the
    // database, and the next try saves all of it.
    await useWriterStore.getState().open(id);
    expect(getDocument).not.toHaveBeenCalled();
    expect((await documentContents(id)).text).toBe("precious");
    expect(await saveWriter()).toBe(true);
    expect(vi.mocked(updateDocument).mock.lastCall).toEqual([id, { title: "Named", content: "precious" }, "restore"]);
    expect(useWriterStore.getState().saveState).toBe("saved");
  });
});

describe("while the data is erased or replaced", () => {
  it("saves nothing, and all of it once that's called off", async () => {
    const id = await newDocument();
    type(id, "draft");
    const resume = holdWriter();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await saveWriter()).toBe(false);
    expect(updateDocument).not.toHaveBeenCalled();

    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(savedTexts(id)).toEqual(["draft"]);
  });
});

describe("a deleted document", () => {
  it("isn't saved again, and leaves the page", async () => {
    const id = await newDocument();
    type(id, "x");
    vi.mocked(deleteDocument).mockResolvedValueOnce(undefined);
    await useWriterStore.getState().remove(id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(updateDocument).not.toHaveBeenCalled();
    expect(useWriterStore.getState()).toMatchObject({ openId: null, documents: [] });
  });

  it("is dropped when a save finds it gone", async () => {
    const id = await newDocument();
    vi.mocked(updateDocument).mockResolvedValueOnce(null);
    type(id, "x");
    await saveWriter();
    expect(useWriterStore.getState()).toMatchObject({ openId: null, documents: [] });
    expect(openedDocument(id)).toBeUndefined();
  });
});
