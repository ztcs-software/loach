// A request in Writer: what a model writes waits in a proposal, and only the
// user puts it in the document. The passage it's for stays as it is
// meanwhile, a stopped request leaves nothing half-done, and a local model
// writes for one thing at a time.

import { EditorSelection } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeStream {
  request: { system_prompt: string; messages: { content: string }[]; params: { temperature?: number }; private?: boolean; no_tools?: boolean };
  send: (ev: { kind: string; delta?: string; message?: string; cut_off?: string }) => void;
  stopped: boolean;
}
const mocks = vi.hoisted(() => ({ streams: [] as unknown[] }));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    createDocument: vi.fn(async (d: { title: string; content: string; language: string }) => ({
      ...d,
      id: `doc-${Math.random()}`,
      excerpt: d.content,
      words: 0,
      chars: 0,
      lines: 1,
      created_at: 1,
      updated_at: 1,
    })),
    updateDocument: vi.fn(async (id: string) => ({ id })),
    deleteDocument: vi.fn(async () => {}),
    startChatStream: vi.fn(async (request: FakeStream["request"], send: FakeStream["send"]) => {
      const stream: FakeStream = { request, send, stopped: false };
      mocks.streams.push(stream);
      return { streamId: "s", stop: async () => void (stream.stopped = true), unlisten: () => {} };
    }),
  };
});

vi.stubGlobal("window", globalThis);
vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

import { useArenaStore } from "@/stores/arenaStore";
import { useChatStore } from "@/stores/chatStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { updateDocument } from "@/lib/tauri";
import { dispatchTo, noteEditorState, openedDocument, saveWriter, useWriterStore } from "@/stores/writerStore";
import type { ProviderConnection } from "@/types";
import { askWriter, retryProposal, stopWriter } from "./writerAi";
import { createEditorState } from "./writerExtensions";
import { TEXT_ACTIONS } from "./writerPrompts";
import { acceptProposal, proposals } from "./writerProposals";

const streams = mocks.streams as FakeStream[];
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const state = (id: string) => openedDocument(id)!.state!;
const text = (id: string) => state(id).doc.toString();
const list = (id: string) => state(id).field(proposals).list;
const shorten = { instruction: "Make it shorter." };

/** Open a document with `[[ ]]` selected in it, or the cursor at `|^|`. */
async function open(marked: string, language = "markdown"): Promise<string> {
  const from = marked.search(/\[\[|\|\^\|/);
  const to = marked.includes("]]") ? marked.indexOf("]]") - 2 : from;
  const content = marked.replace(/\[\[|\]\]|\|\^\|/g, "");
  await useWriterStore.getState().create({ content, language });
  const id = useWriterStore.getState().openId!;
  noteEditorState(id, createEditorState(id, content));
  dispatchTo(id, { selection: EditorSelection.range(from, to) });
  return id;
}

const connection = (id: string, kind: ProviderConnection["kind"]) =>
  ({ id, kind, name: id, base_url: "http://x", enabled: true }) as ProviderConnection;

beforeEach(() => {
  streams.length = 0;
  useProvidersStore.setState({ connections: [connection("cloud", "openai"), connection("ollama", "ollama")] });
  useSettingsStore.setState({ writer_model: "model:cloud:m" });
});

afterEach(async () => {
  stopWriter();
  await settle();
  useChatStore.setState({ runningTask: null } as never);
  useArenaStore.setState({ running: false });
});

describe("a request in Writer", () => {
  it("writes into a proposal, not into the document", async () => {
    const id = await open("One.\n\n[[The old text of it.]]\n\nThree.");
    askWriter(id, shorten);
    await settle();
    const [stream] = streams;
    expect(stream.request).toMatchObject({ private: true, no_tools: true });
    expect(stream.request.messages[0].content).toContain("<selection>The old text of it.</selection>");
    expect(useWriterStore.getState().asking).toBe(id);

    stream.send({ kind: "token", delta: "The new " });
    await settle();
    expect(list(id)).toMatchObject([{ phase: "working", text: "The new" }]);
    stream.send({ kind: "token", delta: "text of it." });
    stream.send({ kind: "done" });
    await settle();
    expect(list(id)).toMatchObject([{ phase: "ready", text: "The new text of it.", note: "", changes: [{ from: 4, to: 7, insert: "new" }] }]);
    expect(text(id)).toBe("One.\n\nThe old text of it.\n\nThree.");
    expect(useWriterStore.getState().asking).toBeNull();
  });

  it("goes in when it's accepted, as one step to undo, and keeps the text from before", async () => {
    const id = await open("One.\n\n[[The old text of it.]]\n\nThree.");
    askWriter(id, shorten);
    await settle();
    streams[0].send({ kind: "token", delta: "A new text of that." });
    streams[0].send({ kind: "done" });
    await settle();
    await saveWriter();
    vi.mocked(updateDocument).mockClear();
    acceptProposal(list(id)[0].id);
    expect(text(id)).toBe("One.\n\nA new text of that.\n\nThree.");
    expect(state(id).selection.main.head).toBe(25);
    expect(list(id)).toEqual([]);
    await saveWriter();
    expect(updateDocument).toHaveBeenCalledWith(id, { content: text(id) }, "ai");
    undo({ state: state(id), dispatch: (tr) => noteEditorState(id, tr.state) });
    expect(text(id)).toBe("One.\n\nThe old text of it.\n\nThree.");
  });

  it("keeps its passage from being edited, and follows it as the rest is", async () => {
    const id = await open("One.\n\n[[Two.]]\n\nThree.");
    askWriter(id, shorten);
    await settle();
    dispatchTo(id, { changes: { from: 8, insert: "XX" } });
    expect(text(id)).toBe("One.\n\nTwo.\n\nThree.");
    dispatchTo(id, { changes: { from: 0, insert: "Zero. " } });
    const [p] = list(id);
    expect(state(id).sliceDoc(p.from, p.to)).toBe("Two.");
  });

  it("is stopped when undo takes its passage away", async () => {
    const id = await open("One. |^|");
    dispatchTo(id, { changes: { from: 5, insert: "Two and more." }, selection: { anchor: 5, head: 18 }, userEvent: "input.type" });
    askWriter(id, shorten);
    await settle();
    undo({ state: state(id), dispatch: (tr) => noteEditorState(id, tr.state) });
    expect(text(id)).toBe("One. ");
    streams[0].send({ kind: "token", delta: "Two." });
    await settle();
    expect(list(id)).toEqual([]);
    expect(streams[0].stopped).toBe(true);
    expect(useWriterStore.getState().asking).toBeNull();
  });

  it("is stopped when its document is deleted", async () => {
    const id = await open("[[Two.]]");
    askWriter(id, shorten);
    await settle();
    await useWriterStore.getState().remove(id);
    await settle();
    expect(streams[0].stopped).toBe(true);
    expect(useWriterStore.getState().asking).toBeNull();
  });

  it("drops half a rewrite when it's stopped, and keeps text written at the cursor", async () => {
    const rewrite = await open("[[Two.]]");
    askWriter(rewrite, shorten);
    await settle();
    streams[0].send({ kind: "token", delta: "Tw" });
    await settle();
    stopWriter();
    streams[0].send({ kind: "token", delta: "o" });
    await settle();
    expect(streams[0].stopped).toBe(true);
    expect(list(rewrite)).toEqual([]);

    const insert = await open("One. |^|");
    askWriter(insert, shorten);
    await settle();
    streams[1].send({ kind: "token", delta: "Two and" });
    await settle();
    stopWriter();
    await settle();
    expect(list(insert)).toMatchObject([{ phase: "ready", text: "Two and", note: "Stopped before it was done." }]);
    expect(text(insert)).toBe("One. ");
  });

  it("runs one at a time", async () => {
    const id = await open("[[Two.]]");
    askWriter(id, shorten);
    askWriter(id, shorten);
    await settle();
    expect(streams).toHaveLength(1);
    expect(list(id)).toHaveLength(1);
  });

  it("says what went wrong, and tries again on the same passage", async () => {
    const id = await open("One. [[Two.]]");
    askWriter(id, shorten);
    await settle();
    streams[0].send({ kind: "error", message: "connection refused" });
    await settle();
    expect(list(id)).toMatchObject([{ phase: "failed", text: "" }]);
    expect(list(id)[0].note).toContain("cloud");
    retryProposal(list(id)[0].id);
    await settle();
    streams[1].send({ kind: "token", delta: "2." });
    streams[1].send({ kind: "done" });
    await settle();
    expect(list(id)).toMatchObject([{ phase: "ready", text: "2." }]);
  });

  it("lets the same text be asked about again after it failed", async () => {
    const id = await open("[[One two three.]]");
    askWriter(id, shorten);
    await settle();
    streams[0].send({ kind: "error", message: "connection refused" });
    await settle();
    dispatchTo(id, { selection: { anchor: 4, head: 7 } });
    askWriter(id, shorten);
    await settle();
    expect(list(id)).toMatchObject([{ phase: "working", from: 4, to: 7 }]);
  });

  it("asks for a look at a reply that was cut off, came back short or changes nothing", async () => {
    const long = "A sentence of the passage. ".repeat(30).trim();
    const cases: [string, object, { shortens?: boolean }, string][] = [
      ["Two and", { cut_off: "max_tokens" }, {}, "Max Tokens"],
      ["Two and", { cut_off: "context" }, {}, "context is full"],
      [long.slice(0, 100), {}, {}, "Much shorter"],
      [long.slice(0, 100), {}, { shortens: true }, ""],
      [long, {}, {}, "change nothing"],
    ];
    for (const [reply, done, ask, note] of cases) {
      const id = await open(`[[${long}]]`);
      askWriter(id, { ...shorten, ...ask });
      await settle();
      streams.at(-1)!.send({ kind: "token", delta: reply });
      streams.at(-1)!.send({ kind: "done", ...done });
      await settle();
      expect(list(id)[0].phase).toBe("ready");
      if (note) expect(list(id)[0].note).toContain(note);
      else expect(list(id)[0].note).toBe("");
    }
  });

  it("doesn't send a passage too long to be rewritten", async () => {
    const id = await open(`[[${"word ".repeat(40_000)}]]`);
    askWriter(id, shorten);
    await settle();
    expect(streams).toHaveLength(0);
    expect(list(id)[0]).toMatchObject({ phase: "failed" });
    expect(list(id)[0].note).toContain("too long");
  });

  it("fixes spelling at a low temperature, and sends what the document is about", async () => {
    const id = await open("[[Teh end.]]");
    useWriterStore.getState().setAbout(id, "For new customers.");
    askWriter(id, TEXT_ACTIONS.find((a) => a.label.startsWith("Fix"))!);
    await settle();
    expect(streams[0].request.params.temperature).toBe(0.2);
    expect(streams[0].request.system_prompt).toContain("For new customers.");
  });

  it("waits for a chat's reply on a local model, but not for one elsewhere", async () => {
    useSettingsStore.setState({ writer_model: "model:ollama:m" });
    useChatStore.setState({ runningTask: { id: "t", sessionId: "s", request: { provider: "cloud" } } } as never);
    const first = await open("[[Two.]]");
    askWriter(first, shorten);
    await settle();
    expect(streams).toHaveLength(1);
    streams[0].send({ kind: "done" });
    await settle();

    useChatStore.setState({ runningTask: { id: "t", sessionId: "s", request: { provider: "ollama" } } } as never);
    const second = await open("[[Two.]]");
    askWriter(second, shorten);
    await settle();
    expect(streams).toHaveLength(1);
    expect(list(second)[0].note).toContain("Waiting");
    useChatStore.setState({ runningTask: null } as never);
    await settle();
    expect(streams).toHaveLength(2);
  });
});
