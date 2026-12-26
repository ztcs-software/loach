// A request in Writer: what a model writes waits in a proposal, and only the
// user puts it in the document. The passage it's for stays as it is
// meanwhile, a stopped request leaves nothing half-done, and a local model
// writes for one thing at a time.

import { EditorSelection } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import type { EditorView, ViewUpdate } from "@codemirror/view";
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
    modelPreload: vi.fn(async () => {}),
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

import { dropChatTitle, resetAutoTitleForTests } from "@/lib/autoTitle";
import { useArenaStore } from "@/stores/arenaStore";
import { useChatStore } from "@/stores/chatStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { modelPreload, updateDocument } from "@/lib/tauri";
import { dispatchTo, noteEditorState, openedDocument, saveWriter, useWriterStore } from "@/stores/writerStore";
import type { ProviderConnection } from "@/types";
import { askWriter, retryProposal, stopWriter, titleDocument } from "./writerAi";
import { applyLanguage, createEditorState } from "./writerExtensions";
import { PROOFREAD, TEXT_ACTIONS } from "./writerPrompts";
import { acceptProposals, dropProposals, finishOnTab, proposals, TypingPause } from "./writerProposals";

const streams = mocks.streams as FakeStream[];
const settle = async () => {
  if (vi.isFakeTimers()) return void (await vi.advanceTimersByTimeAsync(5));
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const state = (id: string) => openedDocument(id)!.state!;
const text = (id: string) => state(id).doc.toString();
const list = (id: string) => state(id).field(proposals).list;
const shorten = { instruction: "Make it shorter." };
const answer = async (n: number, text: string, done: object = {}) => {
  streams[n].send({ kind: "token", delta: text });
  streams[n].send({ kind: "done", ...done });
  await settle();
};
const block = (find: string, to: string) => `<<<<<<< FIND\n${find}\n=======\n${to}\n>>>>>>> END\n`;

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
    acceptProposals([list(id)[0].id]);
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

  it("keeps its passage from being formatted by halves", async () => {
    const id = await open("One.\n\n[[Two.]]\n\nThree.");
    askWriter(id, shorten);
    await settle();
    const bold = (from: number, to: number) =>
      dispatchTo(id, { changes: [{ from, insert: "**" }, { from: to, insert: "**" }], userEvent: "format" });
    // One mark would be in the passage, the other after it.
    bold(8, 17);
    expect(text(id)).toBe("One.\n\nTwo.\n\nThree.");
    bold(12, 17);
    expect(text(id)).toBe("One.\n\nTwo.\n\n**Three**.");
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

describe("changes to a section", () => {
  const doc = "# One\n\nFirst.\n\n# Two\n\nIt costs |^|9.\n\nIt takes a day.\n\nIt is new.\n\n# Three\n\nIt costs 9.\n";
  const unplaced = (id: string) => state(id).field(proposals).unplaced;

  it("are asked for with that section only, and each is decided on by itself", async () => {
    const id = await open(doc);
    askWriter(id, { instruction: "It costs 12 and takes a week." }, "section");
    await settle();
    expect(streams[0].request.messages[0].content).toContain(
      "<document>\n# Two\n\nIt costs 9.\n\nIt takes a day.\n\nIt is new.\n</document>",
    );
    // All of it waits meanwhile, the rest of the document doesn't.
    dispatchTo(id, { changes: { from: state(id).doc.toString().indexOf("It is new"), insert: "XX" } });
    dispatchTo(id, { changes: { from: 0, insert: "Zero.\n\n" } });
    await answer(0, block("It costs 9.", "It costs 12.") + block("It takes a day.", "It takes a week."));
    expect(list(id)).toMatchObject([
      { phase: "ready", text: "It costs 12.", shared: true },
      { phase: "ready", text: "It takes a week.", shared: true },
    ]);
    const [, week] = list(id);
    acceptProposals([week.id]);
    expect(text(id)).toBe(`Zero.\n\n${doc.replace("|^|", "").replace("a day", "a week")}`);
    expect(list(id)).toMatchObject([{ text: "It costs 12." }]);
  });

  it("go in together as one step to undo", async () => {
    const id = await open(doc);
    const before = text(id);
    askWriter(id, shorten, "section");
    await settle();
    await answer(0, block("It costs 9.", "It costs 12.") + block("It takes a day.", "") + block("It is new.", "It is old and good."));
    acceptProposals(list(id).map((p) => p.id));
    expect(text(id)).toBe("# One\n\nFirst.\n\n# Two\n\nIt costs 12.\n\nIt is old and good.\n\n# Three\n\nIt costs 9.\n");
    expect(list(id)).toEqual([]);
    undo({ state: state(id), dispatch: (tr) => noteEditorState(id, tr.state) });
    expect(text(id)).toBe(before);
  });

  it("are listed when there's no place for them, and asked for again with the others", async () => {
    const id = await open(doc);
    askWriter(id, shorten, "section");
    await settle();
    await answer(0, block("It costs 8.", "It costs 12.") + block("It is new.", "It is old."));
    expect(list(id)).toMatchObject([{ text: "It is old.", shared: true }]);
    expect(unplaced(id)).toMatchObject([{ find: "It costs 8.", text: "It costs 12." }]);
    retryProposal(unplaced(id)[0].id);
    await settle();
    expect(unplaced(id)).toEqual([]);
    expect(list(id)).toMatchObject([{ phase: "working", from: 15 }]);
    await answer(1, block("It costs 9.", "It costs 12."));
    expect(list(id)).toMatchObject([{ text: "It costs 12.", shared: false }]);
  });

  it("say so when there are none", async () => {
    const id = await open(doc);
    const ends: [string, object, string, string][] = [
      ["I would change the price.", {}, "failed", "didn't answer with changes"],
      [block("It is new.", "It is new."), {}, "ready", "change nothing"],
      [block("It is new.", "").slice(0, 30), { cut_off: "max_tokens" }, "failed", "cut off"],
    ];
    for (const [n, [reply, done, phase, note]] of ends.entries()) {
      askWriter(id, shorten, "section");
      await settle();
      await answer(n, reply, done);
      expect(list(id)).toMatchObject([{ phase, changes: [] }]);
      expect(list(id)[0].note).toContain(note);
      dispatchTo(id, { effects: dropProposals.of([list(id)[0].id]) });
    }
  });

  it("are how a long selection is changed, unless every line of it is to change", async () => {
    const id = await open(`One.\n\n[[${"A sentence of the passage. ".repeat(100).trim()}\n\nThe end.]]\n\nThree.`);
    const { from, to } = state(id).selection.main;
    askWriter(id, shorten);
    await settle();
    await answer(0, block("The end.", "The end of it."));
    expect(list(id)).toMatchObject([{ how: "edits", text: "The end of it." }]);
    dispatchTo(id, { effects: dropProposals.of([list(id)[0].id]), selection: { anchor: from, head: to } });
    askWriter(id, TEXT_ACTIONS[0]);
    await settle();
    expect(streams[1].request.messages[0].content).toContain("<selection>");
  });

  it("are shown when all is selected, the line break at its end too, but not to someone writing elsewhere", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `Line ${i} says something about it, in some words.`).join("\n\n");
    const id = await open(`[[${lines}\n]]`);
    askWriter(id, { instruction: "Change one." });
    await settle();
    await answer(0, block("Line 59 says", "Line 59 said"));
    const [change] = list(id);
    expect(change).toMatchObject({ phase: "ready" });
    expect(state(id).selection.main).toMatchObject({ from: change.to, to: change.to });

    const other = await open(doc);
    askWriter(other, shorten, "section");
    await settle();
    dispatchTo(other, { selection: { anchor: 3 } });
    await answer(1, block("It is new.", "It is old."));
    expect(state(other).selection.main.head).toBe(3);
  });
});

describe("proofreading", () => {
  const doc = "# Notes\n\nTeh first.\n\nThe second.\n\n```sh\nteh code\n```\n\nTeh third.\n";
  const sent = (n: number) => /<selection>([^]*)<\/selection>/.exec(streams[n].request.messages[0].content)![1];

  it("goes through a document a paragraph at a time, while the rest can be edited", async () => {
    const id = await open(`|^|${doc}`);
    askWriter(id, PROOFREAD, "document");
    await settle();
    expect(sent(0)).toBe("# Notes\n\nTeh first.");
    expect(streams[0].request.params.temperature).toBe(0.2);
    await answer(0, "# Notes\n\nThe first.");
    expect(sent(1)).toBe("The second.");
    dispatchTo(id, { changes: { from: 0, insert: "New.\n\n" } });
    await answer(1, "NONE");
    expect(sent(2)).toBe("Teh third.");
    // One found earlier can be decided on meanwhile.
    acceptProposals([list(id)[0].id]);
    await answer(2, "The third.");
    expect(streams).toHaveLength(3);
    expect(useWriterStore.getState().asking).toBeNull();
    expect(list(id)).toMatchObject([{ text: "The third.", phase: "ready" }]);
    acceptProposals([list(id)[0].id]);
    expect(text(id)).toBe(`New.\n\n${doc.replaceAll("Teh", "The")}`);
  });

  it("doesn't get in the way of writing in the paragraph it's at", async () => {
    const id = await open(`|^|${doc}`);
    askWriter(id, PROOFREAD, "document");
    await settle();
    dispatchTo(id, { changes: { from: text(id).indexOf("first"), insert: "very " } });
    expect(text(id)).toContain("Teh very first.");
    await answer(0, "# Notes\n\nThe first.");
    expect(sent(1)).toBe("# Notes\n\nTeh very first.");
    dispatchTo(id, { changes: { from: 0, to: text(id).indexOf("The second"), insert: "" } });
    await answer(1, "# Notes\n\nThe very first.");
    expect(sent(2)).toBe("The second.");
    expect(list(id)).toHaveLength(1);
    await answer(2, "NONE");
    await answer(3, "The third.");
    expect(list(id)).toMatchObject([{ text: "The third.", phase: "ready" }]);
  });

  it("keeps what it found when it's stopped", async () => {
    const id = await open(`|^|${doc}`);
    askWriter(id, PROOFREAD, "document");
    await settle();
    await answer(0, "# Notes\n\nThe first.");
    stopWriter();
    await settle();
    expect(streams).toHaveLength(2);
    expect(list(id)).toMatchObject([{ text: "# Notes\n\nThe first.", phase: "ready" }]);
  });

  it("goes on from the paragraph it failed at, and asks again for only one", async () => {
    const id = await open(`|^|${doc}`);
    askWriter(id, PROOFREAD, "document");
    await settle();
    await answer(0, "# Notes\n\nThe first.");
    streams[1].send({ kind: "error", message: "connection refused" });
    await settle();
    const failed = list(id).find((p) => p.phase === "failed")!;
    retryProposal(failed.id);
    await settle();
    expect(sent(2)).toBe("The second.");
    await answer(2, "NONE");
    await answer(3, "The third.");
    expect(list(id)).toHaveLength(2);

    retryProposal(list(id)[0].id);
    await settle();
    expect(sent(4)).toBe("# Notes\n\nTeh first.");
    await answer(4, "# Notes\n\nThe First.");
    expect(streams).toHaveLength(5);
    expect(list(id).map((p) => p.text)).toEqual(["# Notes\n\nThe First.", "The third."]);
  });

  it("is how a long selection is checked for mistakes, and leaves changes that wait alone", async () => {
    const long = `Teh first. ${"A sentence of it. ".repeat(120).trim()}`;
    const id = await open(`Zero.\n\n[[${long}\n\nTwo.\n\nThree.]]\n\nFour.`);
    const { from, to } = state(id).selection.main;
    dispatchTo(id, { selection: { anchor: text(id).indexOf("Two."), head: text(id).indexOf("Two.") + 4 } });
    askWriter(id, shorten);
    await settle();
    await answer(0, "2.");
    dispatchTo(id, { selection: { anchor: from, head: to } });
    askWriter(id, TEXT_ACTIONS.find((a) => a.long === "proofread")!);
    await settle();
    expect(sent(1)).toBe(long);
    await answer(1, "NONE");
    expect(sent(2)).toBe("Three.");
    await answer(2, "NONE");
    expect(streams).toHaveLength(3);
    expect(list(id)).toMatchObject([{ text: "2." }]);
  });
});

const BEGUN = "One.\n\nThe second went better because|^|\n\nThree.";
const WHOLE = "The second went better because it was fast.";
const tab = (id: string) => finishOnTab({ state: state(id) } as EditorView);
/** `open`, set up as a text the way the page does it. */
const openText = async (marked: string) => {
  const id = await open(marked);
  applyLanguage({ state: state(id), dispatch: (spec: object) => dispatchTo(id, spec) } as unknown as EditorView, "markdown");
  return id;
};
const type = (id: string, insert: string) => {
  const { head } = state(id).selection.main;
  dispatchTo(id, { changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent: "input.type" });
};

describe("Tab at the end of a paragraph", () => {
  beforeEach(() => useSettingsStore.setState({ writer_model: "model:ollama:m" }));

  it("shows the rest of the sentence, and a second one keeps it, as one step to undo", async () => {
    const id = await openText(BEGUN);
    const before = text(id);
    expect(tab(id)).toBe(true);
    await settle();
    expect(streams[0].request.messages[0].content).toContain("Unfinished sentence: The second went better because");
    // The model goes on loading when this is stopped.
    expect(modelPreload).toHaveBeenCalledOnce();
    // Pressed again while the model writes, nothing more is asked for.
    tab(id);
    await answer(0, WHOLE);
    expect(streams).toHaveLength(1);
    expect(list(id)).toMatchObject([{ how: "finish", phase: "ready", text: " it was fast." }]);
    expect(text(id)).toBe(before);

    await saveWriter();
    vi.mocked(updateDocument).mockClear();
    tab(id);
    expect(text(id)).toBe(`One.\n\n${WHOLE}\n\nThree.`);
    expect(state(id).selection.main.head).toBe(6 + WHOLE.length);
    expect(list(id)).toEqual([]);
    // No version for it: used often, it would push the others out.
    await saveWriter();
    expect(updateDocument).toHaveBeenCalledWith(id, { content: text(id) }, undefined);
    undo({ state: state(id), dispatch: (tr) => noteEditorState(id, tr.state) });
    expect(text(id)).toBe(before);
  });

  it("writes the next sentence after a whole one", async () => {
    const id = await openText("One.\n\nThe second went well.|^|");
    tab(id);
    await settle();
    expect(streams[0].request.messages[0].content).toContain("The second went well.<cursor>");
    await answer(0, "The third didn't.\n\nThe fourth");
    expect(list(id)).toMatchObject([{ phase: "ready", text: " The third didn't." }]);
  });

  it("is over when the user writes on, moves the cursor or stops it", async () => {
    const ways: ((id: string) => void)[] = [
      (id) => type(id, " it"),
      (id) => dispatchTo(id, { selection: { anchor: 0 } }),
      () => stopWriter(),
    ];
    for (const [n, way] of ways.entries()) {
      const id = await openText(BEGUN);
      tab(id);
      await settle();
      streams[n].send({ kind: "token", delta: "The second went better because it" });
      await settle();
      expect(list(id)).toMatchObject([{ phase: "working", text: " it" }]);
      way(id);
      await settle();
      expect(list(id)).toEqual([]);
      expect(streams[n].stopped).toBe(true);
      expect(useWriterStore.getState().asking).toBeNull();
    }
  });

  it("goes when it's ready and the user writes on, or asks for something else", async () => {
    const id = await openText(BEGUN);
    tab(id);
    await settle();
    await answer(0, WHOLE);
    type(id, " of");
    expect(list(id)).toEqual([]);

    tab(id);
    await settle();
    await answer(1, "The second went better because of it.");
    askWriter(id, shorten);
    await settle();
    expect(list(id)).toMatchObject([{ how: "rewrite", phase: "working" }]);
  });

  it("leaves nothing behind when the model has nothing to add", async () => {
    const id = await openText(BEGUN);
    tab(id);
    await settle();
    await answer(0, "I can't help with that.");
    expect(list(id)).toEqual([]);
    expect(useToastStore.getState().toasts.at(-1)?.title).toContain("couldn't finish");
  });

  it("only asks at the end of one, and indents nothing inside it", async () => {
    const inside = await openText("The second|^| went well.");
    expect(tab(inside)).toBe(true);
    const item = await openText("- one|^|");
    expect(tab(item)).toBe(false);
    await settle();
    expect(streams).toHaveLength(0);
  });

  it("does nothing where another change waits", async () => {
    const id = await openText("One.\n\n[[The second went]]");
    askWriter(id, shorten);
    await settle();
    await answer(0, "The next went");
    expect(tab(id)).toBe(true);
    await settle();
    expect(streams).toHaveLength(1);
    expect(list(id)).toMatchObject([{ how: "rewrite" }]);
  });

  it("doesn't send a cloud model a document it wasn't asked about", async () => {
    useSettingsStore.setState({ writer_model: "model:cloud:m" });
    const id = await openText(BEGUN);
    expect(tab(id)).toBe(true);
    await settle();
    expect(streams).toHaveLength(0);
    expect(useToastStore.getState().toasts.at(-1)?.title).toContain("cloud");

    askWriter(id, shorten);
    await settle();
    await answer(0, "it was fast.");
    dispatchTo(id, { effects: dropProposals.of([list(id)[0].id]) });
    tab(id);
    await settle();
    expect(streams).toHaveLength(2);
  });

  it("counts a model Ollama runs in its cloud as one", async () => {
    useSettingsStore.setState({ writer_model: "model:ollama:gpt-oss:120b-cloud" });
    tab(await openText(BEGUN));
    await settle();
    expect(streams).toHaveLength(0);
  });

  it("stays while the user types what it says, and keeps the rest", async () => {
    const id = await openText(BEGUN);
    tab(id);
    await settle();
    await answer(0, WHOLE);
    type(id, " it");
    type(id, " w");
    expect(list(id)).toMatchObject([{ phase: "ready", text: "as fast." }]);
    tab(id);
    expect(text(id)).toBe(`One.\n\n${WHOLE}\n\nThree.`);
    expect(state(id).selection.main.head).toBe(6 + WHOLE.length);

    undo({ state: state(id), dispatch: (tr) => noteEditorState(id, tr.state) });
    expect(text(id)).toBe("One.\n\nThe second went better because it w\n\nThree.");
  });
});

describe("suggestions while typing", () => {
  const PAUSE = 500;
  /** The page's editor, as far as `TypingPause` looks at it. */
  const page = (id: string, hasFocus = true) =>
    ({ hasFocus, composing: false, get state() { return state(id); } }) as unknown as EditorView;
  /** Type `insert` and tell `pause`, as the editor does. */
  const typeInto = (pause: TypingPause, id: string, insert: string, userEvent = "input.type") => {
    type(id, insert);
    pause.update({ docChanged: true, view: page(id), transactions: [{ isUserEvent: (e: string) => userEvent.startsWith(e) }] } as unknown as ViewUpdate);
  };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  let pause: TypingPause;
  /** Open a text, type at the cursor in it, and pause. */
  const write = async (marked: string, insert: string, userEvent?: string) => {
    const id = await openText(marked);
    pause = new TypingPause(page(id));
    typeInto(pause, id, insert, userEvent);
    await wait(PAUSE + 50);
    return id;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.getState().clear();
    useSettingsStore.setState({ writer_model: "model:ollama:m", writer_suggestions: true });
  });
  afterEach(async () => {
    pause.destroy();
    await settle();
    vi.useRealTimers();
  });

  it("shows how the sentence could go on once the user pauses, and says nothing until then", async () => {
    const id = await openText(BEGUN);
    pause = new TypingPause(page(id));
    typeInto(pause, id, " it");
    await wait(PAUSE / 2);
    typeInto(pause, id, " was");
    await wait(PAUSE / 2 + 50);
    expect(streams).toHaveLength(0);
    await wait(PAUSE / 2);
    expect(streams).toHaveLength(1);
    streams[0].send({ kind: "token", delta: "The second went better because it was f" });
    await settle();
    // Nothing on the page yet, and the ask bar can be used.
    expect(state(id).field(proposals).shown.size).toBe(0);
    expect(useWriterStore.getState().asking).toBeNull();
    streams[0].send({ kind: "token", delta: "ast." });
    streams[0].send({ kind: "done" });
    await settle();
    expect(list(id)).toMatchObject([{ how: "finish", phase: "ready", text: " fast." }]);
    expect(state(id).field(proposals).shown.size).toBe(1);

    // No other one while it's there.
    typeInto(pause, id, " f");
    await wait(PAUSE + 50);
    expect(streams).toHaveLength(1);
    tab(id);
    expect(text(id)).toBe(`One.\n\n${WHOLE}\n\nThree.`);
  });

  it("is off until it's switched on, and never asks a cloud model", async () => {
    useSettingsStore.setState({ writer_suggestions: false });
    await write(BEGUN, " it");
    pause.destroy();
    useSettingsStore.setState({ writer_suggestions: true, writer_model: "model:cloud:m" });
    const id = await openText(BEGUN);
    // Not in a document it was asked about, either.
    askWriter(id, shorten);
    await settle();
    await answer(0, "it was fast.");
    dispatchTo(id, { effects: dropProposals.of([list(id)[0].id]) });
    pause = new TypingPause(page(id));
    typeInto(pause, id, " it");
    await wait(PAUSE + 50);
    pause.destroy();
    useSettingsStore.setState({ writer_model: "model:ollama:gpt-oss:120b-cloud" });
    await write(BEGUN, " it");
    expect(streams).toHaveLength(1);
    expect(useToastStore.getState().toasts.some((t) => t.title.startsWith("Tab didn't"))).toBe(false);
  });

  it.each([
    ["after a whole sentence", "The second went well|^|", ".", undefined],
    ["with only a word or two to go on", "One.\n\nThe|^|", " second", undefined],
    ["inside a paragraph", "The second went|^| better.", " much", undefined],
    ["in a list", "- the second went|^|", " better", undefined],
    ["for a text that was pasted", BEGUN, " it", "input.paste"],
  ])("doesn't ask %s", async (_, marked, insert, userEvent) => {
    await write(marked, insert, userEvent);
    expect(streams).toHaveLength(0);
  });

  it("doesn't ask while a chat's reply needs the model, or a change waits there", async () => {
    useChatStore.setState({ runningTask: { request: { provider: "ollama" } } } as never);
    await write(BEGUN, " it");
    expect(streams).toHaveLength(0);
    useChatStore.setState({ runningTask: null } as never);
    pause.destroy();

    const id = await openText("One.\n\n[[The second]] went better");
    askWriter(id, shorten);
    await settle();
    await answer(0, "The next");
    dispatchTo(id, { selection: { anchor: text(id).length } });
    pause = new TypingPause(page(id));
    typeInto(pause, id, " because");
    await wait(PAUSE + 50);
    expect(streams).toHaveLength(1);
  });

  it("stops when the user writes on or leaves the text", async () => {
    const id = await write(BEGUN, " it");
    typeInto(pause, id, " is");
    await settle();
    expect(streams[0].stopped).toBe(true);
    await wait(PAUSE + 50);
    pause.update({ focusChanged: true, view: page(id, false), transactions: [] } as unknown as ViewUpdate);
    await settle();
    expect(streams[1].stopped).toBe(true);
    expect(list(id)).toEqual([]);
  });

  it("makes way for what the user asks for", async () => {
    const id = await write(BEGUN, " it");
    tab(id);
    await settle();
    expect(streams[0].stopped).toBe(true);
    expect(useWriterStore.getState().asking).toBe(id);
    await answer(1, WHOLE);
    expect(list(id)).toMatchObject([{ phase: "ready", text: " was fast." }]);
    expect(useWriterStore.getState().asking).toBeNull();
  });

  it("says nothing when the model fails or has nothing to add", async () => {
    const before = useToastStore.getState().toasts.length;
    const id = await write(BEGUN, " it");
    streams[0].send({ kind: "error", message: "connection refused" });
    await settle();
    expect(list(id)).toEqual([]);
    typeInto(pause, id, " was");
    await wait(PAUSE + 50);
    await answer(1, "I can't help with that.");
    expect(list(id)).toEqual([]);
    expect(useToastStore.getState().toasts).toHaveLength(before);
  });
});

describe("a document's title", () => {
  const LETTER = "Dear Anna,\n\nthank you for the weekend in Gdynia.|^|";
  const titleOf = (id: string) => useWriterStore.getState().documents.find((d) => d.id === id)?.title;

  beforeEach(() => {
    resetAutoTitleForTests();
    useSettingsStore.setState({ writer_model: "model:ollama:m", auto_title_enabled: true });
  });
  afterEach(resetAutoTitleForTests);

  it("comes from Writer's model, read from the document's text", async () => {
    const id = await open(LETTER);
    titleDocument(id);
    await settle();
    expect(streams[0].request).toMatchObject({ provider: "ollama", model: "m", no_tools: true });
    expect(streams[0].request.messages[0].content).toContain("<document>\nDear Anna,");
    await answer(0, '"Weekend in Gdynia".');
    expect(titleOf(id)).toBe("Weekend in Gdynia");
    await saveWriter();
    expect(updateDocument).toHaveBeenCalledWith(id, { title: "Weekend in Gdynia" }, undefined);
    expect(text(id)).toBe(LETTER.replace("|^|", ""));
  });

  it("isn't asked for when there is one, the text starts with its own, or the setting is off", async () => {
    const named = await open(LETTER);
    useWriterStore.getState().rename(named, "To Anna");
    titleDocument(named);
    titleDocument(await open("# Gdynia\n\nThank you for the weekend.|^|"));
    titleDocument(await open("|^|"));
    useSettingsStore.setState({ auto_title_enabled: false });
    titleDocument(await open(LETTER));
    await settle();
    expect(streams).toHaveLength(0);
  });

  it("isn't asked of a cloud model that hasn't been sent the document", async () => {
    useSettingsStore.setState({ writer_model: "model:cloud:m" });
    const id = await open("Dear Anna,\n\n[[thank you for the weekend in Gdynia.]]");
    titleDocument(id);
    await settle();
    expect(streams).toHaveLength(0);

    askWriter(id, shorten);
    await settle();
    await answer(0, "Thanks for Gdynia.");
    titleDocument(id);
    await settle();
    await answer(1, "Weekend in Gdynia");
    expect(titleOf(id)).toBe("Weekend in Gdynia");
  });

  it("waits for a request in Writer to end", async () => {
    const id = await open("Dear Anna,\n\n[[thank you for the weekend in Gdynia.]]");
    askWriter(id, shorten);
    await settle();
    titleDocument(id);
    await settle();
    expect(streams).toHaveLength(1);
    await answer(0, "Thanks for Gdynia.");
    expect(streams).toHaveLength(2);
    expect(streams[1].request.messages[0].content).toContain("<document>");
  });

  it("is the user's when they type one, or are about to, while the model writes", async () => {
    const id = await open(LETTER);
    titleDocument(id);
    await settle();
    useWriterStore.getState().rename(id, "To Anna");
    await answer(0, "Weekend in Gdynia");
    expect(titleOf(id)).toBe("To Anna");

    useWriterStore.getState().rename(id, "");
    titleDocument(id);
    await settle();
    dropChatTitle(id);
    await settle();
    expect(streams[1].stopped).toBe(true);
    expect(titleOf(id)).toBe("");
  });
});
