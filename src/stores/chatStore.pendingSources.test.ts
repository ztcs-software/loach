// Library sources picked in the composer before its chat exists (the
// welcome screen, a Space's page) belong to the chat that composer creates.
//
// They used to be taken by `newSession` itself, so whichever chat was created
// next got them — one started from the sidebar, a shortcut or the Library's
// "Chat with it", or a send from another Space's page.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, Session } from "@/types";

const calls = vi.hoisted(() => ({
  linked: [] as Array<{ ownerId: string; itemIds: string[] }>,
  sent: [] as string[],
  linkError: null as string | null,
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  let seq = 0;
  return {
    ...actual,
    sessionMessageCounts: vi.fn(async () => ({})),
    deleteSession: vi.fn(async () => undefined),
    renameSession: vi.fn(async () => undefined),
    listMessages: vi.fn(async () => [] as Message[]),
    libraryListSources: vi.fn(async () => []),
    createSession: vi.fn(async (args: { space_id: string | null }) => ({
      id: `chat-${++seq}`,
      title: "New chat",
      provider: "ollama",
      model: "test-model",
      system_prompt: null,
      params_json: null,
      space_id: args.space_id,
      pinned_at: null,
      archived_at: null,
      forked_from_session_id: null,
      label: null,
      folder_id: null,
      workspace_root: null,
      retrieval_mode: null,
      created_at: 0,
      updated_at: 0,
    })),
    libraryAddSources: vi.fn(async (args: { ownerId: string; itemIds: string[] }) => {
      if (calls.linkError) throw new Error(calls.linkError);
      calls.linked.push({ ownerId: args.ownerId, itemIds: args.itemIds });
      return [];
    }),
    appendMessage: vi.fn(async (args: { session_id: string; role: string; content: string }) => {
      if (args.role === "user") calls.sent.push(args.content);
      return {
        id: `m-${++seq}`,
        session_id: args.session_id,
        role: args.role,
        content: args.content,
        created_at: seq,
      };
    }),
    startChatStream: vi.fn((request: { stream_id: string }) =>
      Promise.resolve({ streamId: request.stream_id, stop: () => Promise.resolve(), unlisten: () => undefined }),
    ),
  };
});

import { useChatStore, __testing } from "./chatStore";
import { useLibraryStore } from "./libraryStore";
import { useSpaceStore } from "./spaceStore";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const get = () => useChatStore.getState();
const pick = (itemId: string, spaceId: string | null) =>
  useLibraryStore.getState().addPending({ itemIds: [itemId], datasetIds: [] }, spaceId);

beforeEach(() => {
  Object.assign(calls, { linked: [], sent: [], linkError: null });
  __testing.resetForTests();
  useLibraryStore.setState({
    hydrated: true,
    items: [],
    datasets: [],
    sources: {},
    pending: {},
  });
  useSpaceStore.setState({ viewingSpaceId: null, activeSpaceId: null });
  useChatStore.setState({
    sessions: [] as Session[],
    activeSessionId: null,
    messages: {},
    streamingByMessage: {},
    activeStream: null,
    isStreaming: false,
    streamingSessionId: null,
    runningTask: null,
    queue: [],
    unread: {},
  } as never);
});

describe("sources picked before the chat exists", () => {
  it("go to the chat the composer creates, not one started another way", async () => {
    pick("doc", null);

    // A chat from the sidebar's New chat (or a shortcut, or "Chat with it").
    await get().newSession({ spaceId: null });
    expect(calls.linked).toEqual([]);

    // The composer's own send, with no chat open, still takes them.
    useChatStore.setState({ activeSessionId: null });
    await get().sendUserMessage("hello", []);
    expect(calls.linked).toEqual([{ ownerId: get().activeSessionId, itemIds: ["doc"] }]);
    expect(useLibraryStore.getState().pending).toEqual({});
  });

  it("stay with the Space whose page they were picked on", async () => {
    useSpaceStore.setState({ spaces: [{ id: "space-B", name: "B" }] as never });
    pick("for-A", "space-A");

    // Sent from Space B's page: the picks for A aren't attached — and stay
    // parked for A's page rather than being thrown away.
    useSpaceStore.setState({ viewingSpaceId: "space-B", activeSpaceId: "space-B" });
    await get().sendUserMessage("hello", []);
    expect(calls.linked).toEqual([]);
    expect(useLibraryStore.getState().pending).toEqual({
      "space-A": { itemIds: ["for-A"], datasetIds: [] },
    });

    // Picked and sent on the same page: attached.
    useChatStore.setState({ activeSessionId: null });
    pick("for-B", "space-B");
    useSpaceStore.setState({ viewingSpaceId: "space-B", activeSpaceId: "space-B" });
    await get().sendUserMessage("again", []);
    expect(calls.linked).toEqual([{ ownerId: get().activeSessionId, itemIds: ["for-B"] }]);
  });

  // The failure was only logged: the message went out without its sources.
  it("hold the message back when they can't be attached, and go with the next try", async () => {
    pick("doc", null);
    calls.linkError = "database is locked";
    await expect(get().sendUserMessage("hello", [])).rejects.toThrow(
      "Couldn't attach your Library sources: database is locked",
    );
    const chat = get().activeSessionId!;
    expect(calls.sent).toEqual([]);
    expect(useLibraryStore.getState().pending).toEqual({ [chat]: { itemIds: ["doc"], datasetIds: [] } });

    calls.linkError = null;
    await get().sendUserMessage("hello", []);
    expect(calls.linked).toEqual([{ ownerId: chat, itemIds: ["doc"] }]);
    expect(calls.sent).toEqual(["hello"]);
    expect(useLibraryStore.getState().pending).toEqual({});
  });

  // One slot used to hold them all: a pick in the plain composer threw away
  // what was picked on a Space's page, and the other way round.
  it("are kept apart per composer, each sending only its own", async () => {
    pick("for-A", "space-A");
    pick("plain", null);
    pick("for-A-too", "space-A");
    useLibraryStore.getState().removePending("plain", "space-A"); // not that composer's
    expect(useLibraryStore.getState().pending).toEqual({
      "space-A": { itemIds: ["for-A", "for-A-too"], datasetIds: [] },
      "": { itemIds: ["plain"], datasetIds: [] },
    });

    await get().sendUserMessage("hello", []);
    expect(calls.linked).toEqual([{ ownerId: get().activeSessionId, itemIds: ["plain"] }]);

    useChatStore.setState({ activeSessionId: null });
    useSpaceStore.setState({ spaces: [{ id: "space-A", name: "A" }] as never });
    useSpaceStore.setState({ viewingSpaceId: "space-A", activeSpaceId: "space-A" });
    await get().sendUserMessage("again", []);
    expect(calls.linked[1]).toEqual({ ownerId: get().activeSessionId, itemIds: ["for-A", "for-A-too"] });
    expect(useLibraryStore.getState().pending).toEqual({});
  });
});
