// The agent loop's events on the chat: the plan checklist kept on the reply,
// a reply paused at the round limit (a note, and Continue), tool results
// capped as they're stored — and the next message carrying a reply's tool
// calls back to the model.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => {
  interface FakeStream {
    request: { messages: Array<{ role: string; content: string; tool_calls?: unknown[]; thinking?: string }> };
    onEvent: (ev: unknown) => void;
    resolve: () => void;
  }
  const streams: FakeStream[] = [];
  return { streams };
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn(
      (request: { stream_id: string } & (typeof mocks.streams)[number]["request"], onEvent: (ev: unknown) => void) => {
        const entry = { request, onEvent } as unknown as (typeof mocks.streams)[number];
        const promise = new Promise((res) => {
          entry.resolve = () =>
            res({ streamId: request.stream_id, stop: () => Promise.resolve(), unlisten: () => {} });
        });
        mocks.streams.push(entry);
        return promise;
      },
    ),
  };
});

import { CONTINUE_PROMPT, useChatStore, __testing } from "./chatStore";
import { useSettingsStore } from "./settingsStore";
import { useToastStore } from "./toastStore";
import { PAUSED_TOOL } from "@/lib/notices";
import { PLAN_TOOL, planIn } from "@/lib/plan";
import { ROUNDS_NOTE } from "@/lib/providerErrors";
import { STORED_RESULT_CHARS } from "@/lib/toolReplay";
import type { Session, ToolCallRecord } from "@/types";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

const get = () => useChatStore.getState();
const set = ((p: unknown) => useChatStore.setState(p as never)) as Parameters<typeof __testing.startTask>[2];
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const session = {
  id: "sess-A",
  title: "Chat",
  provider: "ollama",
  model: "m",
  system_prompt: null,
  params_json: null,
  space_id: null,
  agent_id: null,
} as unknown as Session;

function makeTask() {
  return {
    id: "task-A",
    sessionId: "sess-A",
    userMsgId: "user-A",
    request: { provider: "ollama", model: "m", system_prompt: null, messages: [], params: {} },
  } as unknown as Parameters<typeof __testing.startTask>[0];
}

const lastMsg = () => {
  const list = get().messages["sess-A"] ?? [];
  return list[list.length - 1]!;
};
const records = () => JSON.parse(lastMsg().tool_calls_json ?? "[]") as ToolCallRecord[];

/** Start a reply and let its stream connect. */
async function startReply() {
  const p = __testing.startTask(makeTask(), get, set);
  await tick();
  mocks.streams.at(-1)!.resolve();
  await tick();
  return { stream: mocks.streams.at(-1)!, done: p };
}

beforeEach(() => {
  mocks.streams.length = 0;
  __testing.resetForTests();
  useSettingsStore.setState({ global_memory_enabled: false, temporal_awareness: false, web_fetch_enabled: false });
  useChatStore.setState({
    sessions: [session],
    activeSessionId: "sess-A",
    messages: { "sess-A": [] },
    streamingByMessage: {},
    activeStream: null,
    isStreaming: false,
    streamingSessionId: null,
    runningTask: null,
    queue: [],
    unread: {},
  } as never);
});

describe("the agent loop on the chat", () => {
  it("keeps the latest plan on the reply, one record however often it changes", async () => {
    const { stream, done } = await startReply();
    stream.onEvent({ kind: "plan", steps: [{ step: "Read", status: "in_progress" }, { step: "Fix", status: "pending" }] });
    stream.onEvent({ kind: "plan", steps: [{ step: "Read", status: "completed" }, { step: "Fix", status: "in_progress" }] });
    stream.onEvent({ kind: "token", delta: "Working on it." });
    stream.onEvent({ kind: "done", tools: true });
    await tick();
    await done;
    expect(records().filter((r) => r.tool === PLAN_TOOL)).toHaveLength(1);
    // Not taken for a call the reply's end cut short.
    expect(records().find((r) => r.tool === PLAN_TOOL)!.interrupted).toBeUndefined();
    expect(planIn(lastMsg().tool_calls_json)).toEqual([
      { step: "Read", status: "completed" },
      { step: "Fix", status: "in_progress" },
    ]);
  });

  it("marks a reply paused at the round limit and says so", async () => {
    const { stream, done } = await startReply();
    stream.onEvent({ kind: "token", delta: "Read two files so far." });
    stream.onEvent({ kind: "done", cut_off: "rounds", tools: true });
    await tick();
    await done;
    expect(lastMsg().content).toBe(`Read two files so far.\n\n${ROUNDS_NOTE}`);
    const paused = records().find((r) => r.tool === PAUSED_TOOL);
    expect(paused).toBeDefined();
    // Not taken for a call the reply's end cut short.
    expect(paused!.interrupted).toBeUndefined();
  });

  it("stores a tool result capped", async () => {
    const { stream, done } = await startReply();
    stream.onEvent({ kind: "tool_call", id: "call_0_0", server_id: "s", server_name: "S", tool: "s__read", arguments: {} });
    stream.onEvent({ kind: "tool_result", id: "call_0_0", content: "x".repeat(STORED_RESULT_CHARS * 2), is_error: false });
    stream.onEvent({ kind: "done", tools: true });
    await tick();
    await done;
    const result = records()[0]!.result!;
    expect(result.length).toBeLessThan(STORED_RESULT_CHARS + 100);
    expect(result).toContain("more characters not kept");
  });

  it("Continue says why it couldn't send rather than throwing", async () => {
    useChatStore.setState({ sessions: [{ ...session, model: "" }] } as never);
    await expect(get().continueReply("sess-A")).resolves.toBeUndefined();
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ title: "Couldn't continue" });
  });

  it("keeps which sub-agent made a call", async () => {
    const { stream, done } = await startReply();
    stream.onEvent({ kind: "tool_call", id: "call_0_0", server_id: "__builtin__", server_name: "Loach", tool: "delegate", arguments: { agent: "Explorer", task: "t" } });
    stream.onEvent({ kind: "tool_call", id: "call_1_0", server_id: "__builtin__", server_name: "Loach", tool: "read_file", arguments: {}, via: "Explorer" });
    stream.onEvent({ kind: "tool_result", id: "call_1_0", content: "text", is_error: false });
    stream.onEvent({ kind: "tool_result", id: "call_0_0", content: "It's in a.rs.", is_error: false });
    stream.onEvent({ kind: "done", tools: true });
    await tick();
    await done;
    const [delegated, read] = records();
    expect(delegated).toMatchObject({ tool: "delegate", result: "It's in a.rs." });
    expect(delegated!.via).toBeUndefined();
    expect(read).toMatchObject({ tool: "read_file", via: "Explorer" });
  });

  it("shows what a sub-agent writes on its card while it works, nests its calls, and never keeps the text", async () => {
    const { stream, done } = await startReply();
    const delegateCall = { kind: "tool_call", id: "call_0_0", server_id: "__builtin__", server_name: "Loach", tool: "delegate", arguments: { agent: "Explorer", task: "t" } };
    stream.onEvent(delegateCall);
    stream.onEvent({ kind: "sub_text", id: "call_0_0", delta: "Let me ", thinking: false });
    stream.onEvent({ kind: "sub_text", id: "call_0_0", delta: "look.", thinking: false });
    await tick();
    expect(records()[0]!.live).toEqual({ text: "Let me look.", thinking: false });
    // It reached for a tool: what it wrote before is done.
    stream.onEvent({ kind: "tool_call", id: "call_1_0", server_id: "__builtin__", server_name: "Loach", tool: "read_file", arguments: {}, via: "Explorer", parent: "call_0_0" });
    await tick();
    expect(records()[0]!.live).toBeUndefined();
    expect(records()[1]).toMatchObject({ via: "Explorer", parent: "call_0_0" });
    stream.onEvent({ kind: "sub_text", id: "call_0_0", delta: "Found it.", thinking: false });
    stream.onEvent({ kind: "tool_result", id: "call_0_0", content: "It's in a.rs.", is_error: false });
    stream.onEvent({ kind: "done", tools: true });
    await tick();
    await done;
    expect(records()[0]!.live).toBeUndefined();
  });

  it("drops a sub-agent's text when Stop cuts its work short", async () => {
    const { stream, done } = await startReply();
    stream.onEvent({ kind: "tool_call", id: "call_0_0", server_id: "__builtin__", server_name: "Loach", tool: "delegate", arguments: { agent: "Explorer", task: "t" } });
    stream.onEvent({ kind: "sub_text", id: "call_0_0", delta: "Thinking hard", thinking: true });
    stream.onEvent({ kind: "cancelled" });
    await tick();
    await done;
    expect(records()[0]).toMatchObject({ interrupted: true });
    expect(records()[0]!.live).toBeUndefined();
  });

  it("hands a /delegate message to its sub-agent, and again when the reply is regenerated", async () => {
    const sending = get().sendUserMessage("find the parser", [], { delegateTo: "Reader" });
    for (let i = 0; i < 20 && mocks.streams.length === 0; i++) await tick();
    mocks.streams.at(-1)!.resolve();
    await sending;
    const sent = mocks.streams.at(-1)!.request as unknown as { delegate_first?: unknown };
    expect(sent.delegate_first).toEqual({ agent: "Reader", task: "find the parser" });
    mocks.streams.at(-1)!.onEvent({ kind: "tool_call", id: "call_user", server_id: "__builtin__", server_name: "Loach", tool: "delegate", arguments: { agent: "Reader", task: "find the parser" } });
    mocks.streams.at(-1)!.onEvent({ kind: "tool_result", id: "call_user", content: "In parse.rs.", is_error: false });
    mocks.streams.at(-1)!.onEvent({ kind: "token", delta: "It's in parse.rs." });
    mocks.streams.at(-1)!.onEvent({ kind: "done", tools: true });
    for (let i = 0; i < 5; i++) await tick();

    const regenerating = get().regenerateLast("sess-A");
    for (let i = 0; i < 20 && mocks.streams.length < 2; i++) await tick();
    expect(mocks.streams).toHaveLength(2);
    mocks.streams.at(-1)!.resolve();
    await regenerating;
    const again = mocks.streams.at(-1)!.request as unknown as { delegate_first?: unknown };
    expect(again.delegate_first).toEqual({ agent: "Reader", task: "find the parser" });
  });

  it("Continue sends the paused reply's tool calls and reasoning back with it", async () => {
    const paused = {
      id: "a1",
      session_id: "sess-A",
      role: "assistant",
      content: `So far: 4.\n\n${ROUNDS_NOTE}`,
      thinking: "Add first.",
      tool_calls_json: JSON.stringify([
        { id: "call_0_0", server_id: "__builtin__", server_name: "Loach", tool: "calculate", arguments: { expr: "2+2" }, result: "4", is_error: false },
        { id: "p", server_id: "__builtin__", server_name: "Loach", tool: PAUSED_TOOL, arguments: {}, result: null, is_error: false },
      ]),
      created_at: 1,
    };
    useChatStore.setState({
      messages: {
        "sess-A": [{ id: "u1", session_id: "sess-A", role: "user", content: "add", created_at: 0 }, paused],
      },
    } as never);
    const sending = get().continueReply("sess-A");
    for (let i = 0; i < 20 && mocks.streams.length === 0; i++) await tick();
    mocks.streams.at(-1)!.resolve();
    await sending;
    const sent = mocks.streams.at(-1)!.request.messages;
    expect(sent.at(-1)).toMatchObject({ role: "user", content: CONTINUE_PROMPT });
    const reply = sent.find((m) => m.role === "assistant")!;
    // The note Loach added for the user doesn't go back; the calls do.
    expect(reply.content).toBe("So far: 4.");
    expect(reply.thinking).toBe("Add first.");
    expect(reply.tool_calls).toEqual([{ id: "h00000100", name: "calculate", arguments: { expr: "2+2" }, result: "4" }]);
  });
});
