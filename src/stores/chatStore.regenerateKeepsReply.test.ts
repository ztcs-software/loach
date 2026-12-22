// Regenerate used to delete the old reply as soon as the new one's row
// existed, before the provider had answered: with Ollama stopped or an expired
// key, all that was left was the error line. The old reply is deleted once the
// new one has text or a tool call, and comes back when it ends without either.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, Session, StreamEvent } from "@/types";

const mocks = vi.hoisted(() => ({
  deleted: [] as string[],
  updated: [] as Array<{ id: string; content: string }>,
  onEvent: null as null | ((ev: StreamEvent) => void),
  refuse: null as null | Error,
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    deleteMessage: vi.fn((id: string) => {
      mocks.deleted.push(id);
      return Promise.resolve();
    }),
    updateMessage: vi.fn((args: { id: string; content: string }) => {
      mocks.updated.push(args);
      return Promise.resolve();
    }),
    setMessagePin: vi.fn(() => Promise.resolve()),
    appendMessage: vi.fn((args: { role: string; content: string }) =>
      Promise.resolve(msg("a2", args.role, args.content)),
    ),
    startChatStream: vi.fn((request: { stream_id: string }, onEvent: (ev: StreamEvent) => void) => {
      if (mocks.refuse) return Promise.reject(mocks.refuse);
      mocks.onEvent = onEvent;
      return Promise.resolve({ streamId: request.stream_id, stop: () => Promise.resolve(), unlisten: () => undefined });
    }),
  };
});

import { useChatStore, __testing } from "./chatStore";
import { useToastStore } from "./toastStore";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

const get = () => useChatStore.getState();
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const shown = () => get().messages.c1.map((m) => [m.id, m.content]);
const toasts = () => useToastStore.getState().toasts;

function msg(id: string, role: string, content: string): Message {
  return { id, session_id: "c1", role, content, thinking: null, pinned_at: null, created_at: 1 } as unknown as Message;
}
const question = msg("u1", "user", "question");
const old = { ...msg("a1", "assistant", "good answer"), pinned_at: 5, tool_calls_json: "[]" } as Message;

beforeEach(async () => {
  mocks.deleted.length = 0;
  mocks.updated.length = 0;
  mocks.onEvent = null;
  mocks.refuse = null;
  __testing.resetForTests();
  useToastStore.getState().clear();
  useChatStore.setState({
    sessions: [{ id: "c1", title: "Trip", provider: "openai", model: "gpt", params_json: null, space_id: null } as Session],
    activeSessionId: "c1",
    messages: { c1: [question, old] },
    streamingByMessage: {},
    runningTask: null,
    activeStream: null,
    queue: [],
    unread: {},
  } as never);
});

/** The old reply is back as it was, the failed one's row gone after any save
 *  of it, and nothing is running. */
async function expectRestored() {
  await tick();
  expect(get().messages.c1).toEqual([question, old]);
  expect(mocks.deleted).toEqual(["a2"]);
  expect(mocks.updated.every((u) => u.id === "a2" && !u.content.includes("good"))).toBe(true);
  expect(get().runningTask).toBeNull();
}

describe("a regenerate and the reply it replaces", () => {
  it("deletes the old reply at the new one's first text", async () => {
    await get().regenerateLast("c1");
    mocks.onEvent!({ kind: "thinking", delta: "Hm." });
    mocks.onEvent!({ kind: "token", delta: "\n" });
    expect(mocks.deleted).toEqual([]);
    expect(shown().map(([id]) => id)).toEqual(["u1", "a2"]);

    mocks.onEvent!({ kind: "token", delta: "Better" });
    mocks.onEvent!({ kind: "token", delta: " answer" });
    expect(mocks.deleted).toEqual(["a1"]);

    // From here an error is the new reply's own.
    mocks.onEvent!({ kind: "error", message: "connection reset" });
    await tick();
    expect(mocks.deleted).toEqual(["a1"]);
    expect(get().messages.c1[1].content).toContain("Better answer");
    expect(get().messages.c1[1].content).toContain("_⚠");
  });

  it("deletes it at the first tool call too", async () => {
    await get().regenerateLast("c1");
    mocks.onEvent!({ kind: "tool_call", id: "t1", server_id: "s", server_name: "S", tool: "write", arguments: {} });
    expect(mocks.deleted).toEqual(["a1"]);
  });

  it("puts it back when the provider fails", async () => {
    await get().regenerateLast("c1");
    mocks.onEvent!({ kind: "thinking", delta: "Hm." });
    mocks.onEvent!({ kind: "error", message: "HTTP 401 Unauthorized" });
    await expectRestored();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].body).toContain("API key invalid or expired");
  });

  it("puts it back when the stream can't be opened", async () => {
    mocks.refuse = new Error("nope");
    await get().regenerateLast("c1");
    await expectRestored();
    expect(toasts()[0].body).toContain("nope");
  });

  it("puts it back on Stop, saying nothing", async () => {
    await get().regenerateLast("c1");
    await get().cancelForSession("c1");
    await expectRestored();
    expect(toasts()).toEqual([]);
  });

  it("puts it back when the model answers with nothing", async () => {
    await get().regenerateLast("c1");
    mocks.onEvent!({ kind: "done", cut_off: "max_tokens" });
    await expectRestored();
    expect(toasts()[0].body).toContain("Max Tokens");
  });
});
