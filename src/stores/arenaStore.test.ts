// Arena's round: one message to two sides, each with its own conversation;
// taking turns; Stop across both streams (connected or not); the blind
// shuffle; and Continue as a chat copying a side into a regular chat.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => {
  interface FakeStream {
    request: {
      provider: string;
      model: string;
      system_prompt: string | null;
      messages: { role: string; content: string; images: string[] }[];
      private?: boolean;
      no_tools?: boolean;
    };
    onEvent: (ev: unknown) => void;
    resolve: () => void;
    stopped: boolean;
    unlistened: boolean;
  }
  return {
    streams: [] as FakeStream[],
    appended: [] as { role: string; content: string; attachments_json?: string | null }[],
    updated: [] as { id: string; thinking?: string | null; metrics_json?: string | null }[],
  };
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn((request: (typeof mocks.streams)[number]["request"] & { stream_id: string }, onEvent: (ev: unknown) => void) => {
      const entry = {
        request: request as (typeof mocks.streams)[number]["request"],
        onEvent,
        stopped: false,
        unlistened: false,
      } as (typeof mocks.streams)[number];
      mocks.streams.push(entry);
      return new Promise((resolve) => {
        entry.resolve = () =>
          resolve({
            streamId: request.stream_id,
            stop: async () => {
              entry.stopped = true;
            },
            unlisten: () => {
              entry.unlistened = true;
            },
          });
      });
    }),
    appendMessage: vi.fn(async (args: { session_id: string; role: string; content: string; attachments_json?: string | null }) => {
      mocks.appended.push(args);
      return {
        id: `row${mocks.appended.length}`,
        session_id: args.session_id,
        role: args.role,
        content: args.content,
        thinking: null,
        attachments_json: args.attachments_json ?? null,
        metrics_json: null,
        tool_calls_json: null,
        compacted_at: null,
        import_group: null,
        import_hidden: false,
        pinned_at: null,
        created_at: 0,
      };
    }),
    updateMessage: vi.fn(async (args: { id: string; thinking?: string | null; metrics_json?: string | null }) => {
      mocks.updated.push(args);
    }),
  };
});

import { modelsHidden, roundCount, shownContent, useArenaStore, type ArenaSide } from "./arenaStore";
import { appendMessage } from "@/lib/tauri";
import { useChatStore } from "./chatStore";
import { useUIStore } from "./uiStore";

// Node has no requestAnimationFrame; the batched flush needs one.
globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const store = () => useArenaStore.getState();
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/** Let the send get through its awaits (images, model details) to its streams. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};
const reply = (id: "a" | "b") => store().sides[id].messages.filter((m) => m.role === "assistant").at(-1);

// Connections the providers store doesn't know count as OpenAI-compatible:
// not local, so a round runs both sides at once unless told to take turns.
function side(provider: string, model: string): ArenaSide {
  return {
    provider,
    model,
    params: {},
    systemPrompt: "",
    messages: [],
    phase: "idle",
    replyId: null,
    view: "chat",
  };
}

beforeEach(() => {
  mocks.streams.length = 0;
  mocks.appended.length = 0;
  mocks.updated.length = 0;
  store().clear();
  useArenaStore.setState({
    sides: { a: side("conn-a", "model-a"), b: side("conn-b", "model-b") },
    takeTurns: null,
    blind: false,
    revealed: false,
    votes: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Arena round", () => {
  it("sends one message to both sides, each with its own conversation", async () => {
    const first = store().send("hi", []);
    await settle();
    expect(mocks.streams).toHaveLength(2);
    const [a, b] = mocks.streams;
    expect(a.request.model).toBe("model-a");
    expect(b.request.model).toBe("model-b");
    // No tools and no MCP servers.
    expect(a.request.private).toBe(true);
    expect(a.request.no_tools).toBe(true);
    a.onEvent({ kind: "token", delta: "from A" });
    a.onEvent({ kind: "done" });
    b.onEvent({ kind: "token", delta: "from B" });
    b.onEvent({ kind: "done" });
    a.resolve();
    b.resolve();
    await first;
    expect(store().running).toBe(false);
    expect(reply("a")?.content).toBe("from A");
    expect(reply("b")?.content).toBe("from B");

    const second = store().send("again", []);
    await settle();
    const history = (i: number) => mocks.streams[i].request.messages.map((m) => `${m.role}:${m.content}`);
    expect(history(2)).toEqual(["user:hi", "assistant:from A", "user:again"]);
    expect(history(3)).toEqual(["user:hi", "assistant:from B", "user:again"]);
    store().stop();
    await second;
  });

  it("sends each side's instructions as its system prompt", async () => {
    store().setSystemPrompt("b", "  Answer in French.  ");
    const sending = store().send("hi", []);
    await settle();
    expect(mocks.streams[0].request.system_prompt).toBeNull();
    expect(mocks.streams[1].request.system_prompt).toBe("Answer in French.");
    store().stop();
    await sending;
  });

  it("takes turns: B's request goes out once A's reply is done", async () => {
    store().setTakeTurns(true);
    const sending = store().send("hi", []);
    await settle();
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.streams[0].request.model).toBe("model-a");
    expect(store().sides.b.phase).toBe("waiting");

    mocks.streams[0].onEvent({ kind: "done" });
    await settle();
    expect(mocks.streams).toHaveLength(2);
    expect(mocks.streams[1].request.model).toBe("model-b");
    mocks.streams[1].onEvent({ kind: "done" });
    await sending;
    expect(store().running).toBe(false);
  });

  it("Stop ends both replies, keeps what they wrote, and drops what comes later", async () => {
    const sending = store().send("hi", []);
    await settle();
    mocks.streams[0].resolve();
    await tick();
    mocks.streams[0].onEvent({ kind: "token", delta: "part" });
    store().stop();
    await sending;
    expect(store().running).toBe(false);
    expect(reply("a")?.content).toBe("part");
    expect(mocks.streams[0].stopped).toBe(true);

    // B's handle arrives after the Stop: stopped, not adopted.
    mocks.streams[1].resolve();
    await tick();
    expect(mocks.streams[1].stopped).toBe(true);
    expect(mocks.streams[1].unlistened).toBe(true);
    mocks.streams[0].onEvent({ kind: "token", delta: " late" });
    mocks.streams[1].onEvent({ kind: "token", delta: "late" });
    await tick();
    expect(reply("a")?.content).toBe("part");
    expect(reply("b")?.content).toBe("");
  });

  it("Stop while taking turns means B never starts", async () => {
    store().setTakeTurns(true);
    const sending = store().send("hi", []);
    await settle();
    store().stop();
    await sending;
    mocks.streams[0].onEvent({ kind: "done" });
    await settle();
    expect(mocks.streams).toHaveLength(1);
    expect(store().sides.b.phase).toBe("idle");
  });

  it("refuses to send without a model on both sides", async () => {
    useArenaStore.setState((s) => ({ sides: { ...s.sides, b: side("conn-b", "") } }));
    await expect(store().send("hi", [])).rejects.toThrow(/both sides/);
    expect(roundCount(store())).toBe(0);
  });
});

describe("Arena blind mode", () => {
  it("shuffles the sides at the first send and hides the models until a vote", async () => {
    store().setBlind(true);
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const sending = store().send("hi", []);
    await settle();
    expect(store().sides.a.model).toBe("model-b");
    expect(store().sides.b.model).toBe("model-a");
    expect(modelsHidden(store())).toBe(true);
    // Blind can't be switched off mid-comparison.
    store().setBlind(false);
    expect(store().blind).toBe(true);

    for (const s of mocks.streams) s.onEvent({ kind: "done" });
    await sending;
    store().vote("a");
    expect(store().votes).toEqual({ 0: "a" });
    expect(modelsHidden(store())).toBe(false);
  });

  it("keeps the sides as set when the toss says so", async () => {
    store().setBlind(true);
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const sending = store().send("hi", []);
    await settle();
    expect(store().sides.a.model).toBe("model-a");
    store().stop();
    await sending;
  });
});

describe("Arena notes in a blind round", () => {
  it("doesn't tell the sides apart by an error or a full context until they're revealed", async () => {
    store().setBlind(true);
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const sending = store().send("hi", []);
    await settle();
    mocks.streams[0].onEvent({ kind: "token", delta: "part" });
    mocks.streams[0].onEvent({ kind: "error", message: "HTTP 401 from conn-a" });
    mocks.streams[1].onEvent({ kind: "done", cut_off: "context" });
    await sending;
    expect(shownContent(reply("a")!, true)).toBe(
      "part\n\n_⚠ This side's reply failed. Vote or reveal the models to see why._",
    );
    expect(shownContent(reply("b")!, true)).toBe("\n\n_⚠ Cut off: the context window is full._");
    expect(shownContent(reply("a")!, false)).toContain("conn-a");
    expect(shownContent(reply("b")!, false)).toContain("on its server");
  });
});

describe("Arena Continue as a chat", () => {
  it("leaves no part of a chat behind when the copy fails", async () => {
    const remove = vi.fn(async () => {});
    useChatStore.setState({ newSession: vi.fn(async () => ({ id: "s1" }) as never), remove });
    vi.mocked(appendMessage).mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    useArenaStore.setState((s) => ({
      sides: { ...s.sides, a: { ...s.sides.a, messages: [{ id: "u1", role: "user", content: "look" }] } },
    }));
    await expect(store().continueAsChat("a")).rejects.toThrow("disk full");
    expect(remove).toHaveBeenCalledWith("s1");
  });

  it("copies the side's turns, model and settings into a new chat and opens it", async () => {
    const newSession = vi.fn(async () => ({ id: "s1" }) as never);
    const setSessionSystemPrompt = vi.fn(async () => {});
    const setSessionParams = vi.fn(async () => true);
    const rename = vi.fn(async () => {});
    useChatStore.setState({ newSession, setSessionSystemPrompt, setSessionParams, rename });
    const attachment = { kind: "image" as const, name: "a.png", mime: "image/png", data: "AAAA" };
    useArenaStore.setState((s) => ({
      sides: {
        ...s.sides,
        a: {
          ...s.sides.a,
          systemPrompt: "Be brief.",
          params: { temperature: 0.2 },
          messages: [
            { id: "u1", role: "user", content: "look", text: "look", attachments: [attachment] },
            {
              id: "r1",
              role: "assistant",
              content: "a cat",
              thinking: "hmm",
              provider: "conn-old",
              model: "model-old",
              metrics: { tokens: 3, elapsed_ms: 100, tokens_per_second: 30 },
            },
            { id: "u2", role: "user", content: "more", text: "more" },
            // Stopped before its first token: nothing to carry over.
            { id: "r2", role: "assistant", content: "", provider: "conn-old", model: "model-old" },
          ],
        },
      },
    }));

    await store().continueAsChat("a");

    // The model that wrote the replies, not the side's current one.
    expect(newSession).toHaveBeenCalledWith({ provider: "conn-old", model: "model-old", spaceId: null });
    expect(useUIStore.getState().pendingAgent).toEqual({ id: null });
    expect(mocks.appended.map((m) => `${m.role}:${m.content}`)).toEqual(["user:look", "assistant:a cat", "user:more"]);
    expect(JSON.parse(mocks.appended[0].attachments_json!)).toEqual([attachment]);
    expect(mocks.updated).toEqual([
      expect.objectContaining({ id: "row2", thinking: "hmm", metrics_json: JSON.stringify({ tokens: 3, elapsed_ms: 100, tokens_per_second: 30 }) }),
    ]);
    expect(useChatStore.getState().messages.s1.map((m) => m.id)).toEqual(["row1", "row2", "row3"]);
    expect(setSessionSystemPrompt).toHaveBeenCalledWith("s1", "Be brief.");
    expect(setSessionParams).toHaveBeenCalledWith("s1", { temperature: 0.2 });
    expect(rename).toHaveBeenCalledWith("s1", "look");
    expect(useUIStore.getState().sidebarTab).toBe("chats");
  });
});
