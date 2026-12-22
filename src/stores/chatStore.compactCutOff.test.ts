// A compaction summary cut off at a limit used to be saved as if whole, and
// the turns it left out were gone for the model. It went out with the chat's
// own Max Tokens, so a chat set to short replies cut every summary.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, Session, StreamEvent } from "@/types";

const mocks = vi.hoisted(() => ({
  end: { kind: "done" } as unknown,
  caps: [] as Array<number | undefined>,
  prompts: [] as string[],
  marked: 0,
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn(
      async (
        request: { stream_id: string; params: { max_tokens?: number } },
        onEvent: (ev: StreamEvent) => void,
      ) => {
        mocks.caps.push(request.params.max_tokens);
        onEvent({ kind: "token", delta: "- First half" });
        onEvent(mocks.end as StreamEvent);
        return { streamId: request.stream_id, stop: async () => undefined, unlisten: () => undefined };
      },
    ),
    updateSessionSystemPrompt: vi.fn(async (args: { prompt: string }) => {
      mocks.prompts.push(args.prompt);
    }),
    markMessagesCompacted: vi.fn(async () => {
      mocks.marked += 1;
    }),
  };
});

import { useChatStore, __testing } from "./chatStore";
import { useToastStore } from "./toastStore";

vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

const get = () => useChatStore.getState();
const messages = Array.from({ length: 8 }, (_, i) => ({
  id: `m${i}`,
  session_id: "c1",
  role: i % 2 ? "assistant" : "user",
  content: `turn ${i}`,
  compacted_at: null,
})) as unknown as Message[];

beforeEach(() => {
  Object.assign(mocks, { end: { kind: "done" }, caps: [], prompts: [], marked: 0 });
  __testing.resetForTests();
  useToastStore.getState().clear();
  useChatStore.setState({
    sessions: [
      { id: "c1", title: "A", provider: "openai", model: "gpt", system_prompt: "Mine.", params_json: '{"max_tokens":200}', space_id: null } as Session,
    ],
    activeSessionId: "c1",
    messages: { c1: messages },
    runningTask: null,
    queue: [],
    compactingSessionId: null,
  } as never);
});

describe("compaction", () => {
  it("gives the summary its own room, whatever the chat's Max Tokens", async () => {
    await get().compactContext("c1");
    expect(mocks.caps).toEqual([4096]);
    expect(mocks.prompts[0]).toContain("- First half");
    expect(mocks.marked).toBe(1);
  });

  it.each(["max_tokens", "context"])("changes nothing when the summary is cut off (%s)", async (cut_off) => {
    mocks.end = { kind: "done", cut_off };
    await get().compactContext("c1");
    expect(mocks.prompts).toEqual([]);
    expect(mocks.marked).toBe(0);
    expect(get().messages.c1).toEqual(messages);
    expect(get().compactingSessionId).toBeNull();
    expect(useToastStore.getState().toasts.map((t) => t.title)).toEqual(["Compaction failed"]);
    await expect(get().exportCompactedContext("c1")).rejects.toThrow(/cut off|filled up/);
  });
});
