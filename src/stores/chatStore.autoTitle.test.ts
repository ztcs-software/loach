// When a reply ends with the model idle (`finishRunning`), a chat still named
// after its first message is named by the model that wrote the reply — before
// memory extraction, which waits for the title. A send that cancels the title
// call leaves extraction for the next idle moment too.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatRequest, Message, Session } from "@/types";

const mocks = vi.hoisted(() => ({
  streams: [] as Array<{ request: ChatRequest; onEvent: (ev: unknown) => void; stopped: boolean }>,
  renameSession: vi.fn<(id: string, title: string) => Promise<void>>(() => Promise.resolve()),
  extractMemories: vi.fn<typeof import("@/lib/memory").extractMemories>(() => Promise.resolve()),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    renameSession: mocks.renameSession,
    startChatStream: vi.fn((request: ChatRequest, onEvent: (ev: unknown) => void) => {
      const stream = { request, onEvent, stopped: false };
      mocks.streams.push(stream);
      return Promise.resolve({
        streamId: request.stream_id,
        stop: () => {
          stream.stopped = true;
          return Promise.resolve();
        },
        unlisten: () => undefined,
      });
    }),
  };
});

vi.mock("@/lib/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory")>();
  return { ...actual, queueMemoryTurn: vi.fn(), extractMemories: mocks.extractMemories };
});

import { cancelChatTitles, placeholderTitle } from "@/lib/autoTitle";
import { useArenaStore } from "./arenaStore";
import { useChatStore, __testing } from "./chatStore";
import { useSettingsStore } from "./settingsStore";

vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});
globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const get = () => useChatStore.getState();
const set = ((p: unknown) =>
  useChatStore.setState(p as never)) as Parameters<typeof __testing.startTask>[2];

const FIRST = "Hello, Gemma E4B, write a Haiku about Loaches.";
const userTurn = { id: "u1", session_id: "c1", role: "user", content: FIRST } as Message;

/** Run the chat's reply to its end; the title call, if any, is stream 1. */
async function reply() {
  const task = {
    id: "task-1",
    sessionId: "c1",
    userMsgId: "u1",
    request: { provider: "ollama", model: "gemma3n:e4b", system_prompt: null, messages: [], params: {} },
    memoryScope: { kind: "global" },
  } as unknown as Parameters<typeof __testing.startTask>[0];
  await __testing.startTask(task, get, set);
  mocks.streams[0].onEvent({ kind: "token", delta: "Slender loaches glide…" });
  mocks.streams[0].onEvent({ kind: "done" });
}

function chatTitled(title: string) {
  useChatStore.setState({
    sessions: [{ id: "c1", title, provider: "ollama", model: "gemma3n:e4b", space_id: null } as Session],
  });
}

describe("naming a chat after its first reply", () => {
  beforeEach(() => {
    mocks.streams.length = 0;
    mocks.renameSession.mockClear();
    mocks.extractMemories.mockClear();
    __testing.resetForTests();
    useSettingsStore.setState({ global_memory_enabled: true, auto_title_enabled: true });
    useChatStore.setState({
      activeSessionId: "c1",
      messages: { c1: [userTurn] },
      streamingByMessage: {},
      activeStream: null,
      isStreaming: false,
      streamingSessionId: null,
      runningTask: null,
      queue: [],
      unread: {},
    } as never);
  });

  it("asks the reply's model for a title, swaps it in, then extracts memories", async () => {
    chatTitled(placeholderTitle(FIRST));
    await reply();
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(2));
    const title = mocks.streams[1];
    expect(title.request).toMatchObject({ provider: "ollama", model: "gemma3n:e4b", no_tools: true });
    expect(title.request.messages[0].content).toContain("Slender loaches glide");
    expect(mocks.extractMemories).not.toHaveBeenCalled();

    title.onEvent({ kind: "token", delta: "Haiku about Loaches" });
    title.onEvent({ kind: "done" });
    await vi.waitFor(() => expect(mocks.extractMemories).toHaveBeenCalledTimes(1));
    expect(mocks.renameSession).toHaveBeenCalledWith("c1", "Haiku about Loaches");
    expect(get().sessions[0].title).toBe("Haiku about Loaches");
  });

  it("leaves extraction for later when a send cancels the title call", async () => {
    chatTitled(placeholderTitle(FIRST));
    await reply();
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(2));
    cancelChatTitles();
    await vi.waitFor(() => expect(mocks.streams[1].stopped).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.extractMemories).not.toHaveBeenCalled();
    expect(get().sessions[0].title).toBe(placeholderTitle(FIRST));
  });

  it("waits for an Arena round to end", async () => {
    chatTitled(placeholderTitle(FIRST));
    useArenaStore.setState({ running: true });
    await reply();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.extractMemories).not.toHaveBeenCalled();
    useArenaStore.setState({ running: false });
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(2));
  });

  it("doesn't title a chat from the error its first message got", async () => {
    chatTitled(placeholderTitle(FIRST));
    const error = { id: "a1", session_id: "c1", role: "assistant", content: "_⚠ Couldn't reach Ollama_" } as Message;
    const again = { id: "u2", session_id: "c1", role: "user", content: "Try again" } as Message;
    useChatStore.setState({ messages: { c1: [userTurn, error, again] } });
    await reply();
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(2));
    const prompt = mocks.streams[1].request.messages[0].content;
    expect(prompt).toContain("Slender loaches glide");
    expect(prompt).not.toContain("Couldn't reach");
  });

  it("asks nothing for a chat the user named", async () => {
    chatTitled("Loach poetry");
    await reply();
    await vi.waitFor(() => expect(mocks.extractMemories).toHaveBeenCalledTimes(1));
    expect(mocks.streams).toHaveLength(1);
  });

  it("asks nothing with the setting off", async () => {
    chatTitled(placeholderTitle(FIRST));
    useSettingsStore.setState({ auto_title_enabled: false });
    await reply();
    await vi.waitFor(() => expect(mocks.extractMemories).toHaveBeenCalledTimes(1));
    expect(mocks.streams).toHaveLength(1);
  });
});
