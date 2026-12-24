// A routine run in the chat store (`runRoutine`): the backend made its chat,
// the store sends the prompt into it in the background, and how the reply
// ends is reported back exactly once — done, cut off, failed, stopped, past
// its time limit, or dropped from the queue before it started.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ClaimedRoutineRun, Message, Session } from "@/types";

const mocks = vi.hoisted(() => ({
  streams: [] as Array<{
    request: { session_id?: string; system_prompt: string | null; messages: { content: string }[] };
    onEvent: (ev: unknown) => void;
  }>,
  finished: [] as Array<[string, string, string | undefined]>,
  /** How many `finishRoutineRun` calls fail before one is recorded. */
  finishFailures: 0,
  queueMemoryTurn: vi.fn(),
  queueChatTitle: vi.fn(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn((request: { stream_id: string } & (typeof mocks.streams)[number]["request"], onEvent: (ev: unknown) => void) => {
      mocks.streams.push({ request, onEvent });
      return Promise.resolve({
        streamId: request.stream_id,
        stop: () => Promise.resolve(),
        unlisten: () => undefined,
      });
    }),
    finishRoutineRun: vi.fn((runId: string, status: string, detail?: string) => {
      if (mocks.finishFailures > 0) {
        mocks.finishFailures--;
        return Promise.reject(new Error("database is locked"));
      }
      mocks.finished.push([runId, status, detail]);
      return Promise.resolve(null);
    }),
  };
});

vi.mock("@/lib/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory")>();
  return { ...actual, queueMemoryTurn: mocks.queueMemoryTurn, extractMemories: () => Promise.resolve() };
});

vi.mock("@/lib/autoTitle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/autoTitle")>();
  return { ...actual, queueChatTitle: mocks.queueChatTitle, nameChats: () => Promise.resolve(true) };
});

vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

import { chatRunnerIdle, sweepRoutineTasks, useChatStore, __testing } from "./chatStore";
import { useSettingsStore } from "./settingsStore";
import { useSnippetVarStore } from "./snippetVarStore";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const get = () => useChatStore.getState();
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function session(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    title: "New chat",
    provider: "ollama",
    model: "test-model",
    system_prompt: null,
    params_json: null,
    space_id: null,
    pinned_at: null,
    archived_at: null,
    forked_from_session_id: null,
    label: null,
    folder_id: null,
    workspace_root: null,
    retrieval_mode: null,
    image_scaling_json: null,
    agent_id: null,
    routine_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

function claimed(over: Partial<Session> = {}): ClaimedRoutineRun {
  return {
    run: {
      id: "run-1",
      routine_id: "r1",
      session_id: "sess-R",
      trigger: "scheduled",
      scheduled_for: 0,
      started_at: 0,
      finished_at: null,
      status: "running",
      detail: null,
    },
    routine_name: "Morning briefing",
    prompt: "News for {{CURRENT_DATE}}, please.",
    session: session("sess-R", {
      title: "Morning briefing · Mon 21 Dec, 08:00",
      routine_id: "r1",
      folder_id: "f1",
      ...over,
    }),
    folder: { id: "f1", name: "Morning briefing", created_at: 0, updated_at: 0 },
    archived: [],
    time_limit_min: 15,
  };
}

/** The stream of the routine's chat. */
function routineStream() {
  const stream = mocks.streams.find((s) => s.request.session_id === "sess-R");
  if (!stream) throw new Error("no stream for the routine's chat");
  return stream;
}

beforeEach(() => {
  mocks.streams.length = 0;
  mocks.finished.length = 0;
  mocks.finishFailures = 0;
  mocks.queueMemoryTurn.mockClear();
  mocks.queueChatTitle.mockClear();
  __testing.resetForTests();
  useSettingsStore.setState({
    default_model_choice: "model:ollama:test-model",
    web_fetch_enabled: false,
    global_memory_enabled: true,
    auto_title_enabled: true,
  });
  useChatStore.setState({
    sessions: [session("sess-A")],
    folders: [],
    activeSessionId: "sess-A",
    messages: { "sess-A": [] },
    streamingByMessage: {},
    activeStream: null,
    isStreaming: false,
    streamingSessionId: null,
    runningTask: null,
    queue: [],
    unread: {},
    compactingSessionId: null,
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runRoutine", () => {
  it("sends the prompt into the routine's chat without opening it", async () => {
    await get().runRoutine(claimed());
    expect(get().activeSessionId).toBe("sess-A");
    expect(get().sessions[0].id).toBe("sess-R");
    expect(get().folders.map((f) => f.id)).toEqual(["f1"]);
    expect(get().runningTask).toMatchObject({ sessionId: "sess-R", routineRun: "run-1" });
    const sent = get().messages["sess-R"].find((m) => m.role === "user")!;
    expect(sent.content).toMatch(/^News for \d{4}-\d{2}-\d{2}, please\.$/);
    // Not the user's message: nothing on screen scrolls to it.
    expect(get().lastSentId).toBeNull();
    expect(routineStream()).toBeTruthy();
    expect(mocks.finished).toEqual([]);
  });

  it("fills in the user's snippet variables, and sends one it doesn't know as written", async () => {
    useSnippetVarStore.setState({
      variables: [{ id: "v1", key: "TEAM", value: "Platform", description: null, created_at: 0, updated_at: 0 }],
    });
    useSettingsStore.setState({ user_name: "Ada" });
    await get().runRoutine({ ...claimed(), prompt: "{{TEAM}} news for {{USER_NAME}}, about {{TOPIC}}." });
    const sent = get().messages["sess-R"].find((m) => m.role === "user")!;
    expect(sent.content).toBe("Platform news for Ada, about {{TOPIC}}.");
  });

  it("reports a finished reply, marks its chat unread, and neither remembers nor titles it", async () => {
    await get().runRoutine(claimed({ title: "New chat" }));
    routineStream().onEvent({ kind: "token", delta: "Here's the news." });
    routineStream().onEvent({ kind: "done" });
    await tick();
    expect(mocks.finished).toEqual([["run-1", "succeeded", undefined]]);
    expect(get().unread).toEqual({ "sess-R": true });
    expect(mocks.queueMemoryTurn).not.toHaveBeenCalled();
    expect(mocks.queueChatTitle).not.toHaveBeenCalled();
  });

  it("leaves an ordinary chat's turn to memory and titling (the control)", async () => {
    await get().sendUserMessage("I live in Lisbon", []);
    mocks.streams[0].onEvent({ kind: "token", delta: "Noted." });
    mocks.streams[0].onEvent({ kind: "done" });
    await tick();
    expect(mocks.queueMemoryTurn).toHaveBeenCalledTimes(1);
    expect(mocks.queueChatTitle).toHaveBeenCalledTimes(1);
    expect(mocks.finished).toEqual([]);
    expect(mocks.streams[0].request).not.toHaveProperty("routine_run");
  });

  it("names its run on the request, and needs attention when a call was skipped for approval", async () => {
    await get().runRoutine(claimed());
    expect(routineStream().request).toMatchObject({ routine_run: "run-1" });
    routineStream().onEvent({
      kind: "tool_call",
      id: "c1",
      server_id: "__builtin__",
      server_name: "Built-in",
      tool: "run_script",
      tool_name: "run_script",
      arguments: { code: "print(2 + 2)" },
      approval_required: false,
    });
    routineStream().onEvent({
      kind: "tool_result",
      id: "c1",
      content: "This is an unattended routine run, so nobody could approve this action and it was not run.",
      is_error: true,
      denied: true,
      timed_out: false,
      unattended: true,
    });
    routineStream().onEvent({ kind: "token", delta: "I would have run the script." });
    routineStream().onEvent({ kind: "done" });
    await tick();
    expect(mocks.finished).toEqual([["run-1", "needs_attention", "1 action needed approval and was skipped."]]);
    const reply = get().messages["sess-R"].at(-1)!;
    expect(JSON.parse(reply.tool_calls_json!)[0]).toMatchObject({ denied: true, unattended: true });
  });

  it("reports a failed reply with the provider's error", async () => {
    await get().runRoutine(claimed());
    routineStream().onEvent({ kind: "error", message: "model 'test-model' not found" });
    await tick();
    expect(mocks.finished).toHaveLength(1);
    const [runId, status, detail] = mocks.finished[0];
    expect([runId, status]).toEqual(["run-1", "failed"]);
    expect(detail).toMatch(/not found/);
  });

  it("reports a cut-off reply as done, with a note", async () => {
    await get().runRoutine(claimed());
    routineStream().onEvent({ kind: "token", delta: "Partial" });
    routineStream().onEvent({ kind: "done", cut_off: "max_tokens" });
    await tick();
    expect(mocks.finished).toEqual([["run-1", "succeeded", "The reply was cut off before it finished."]]);
  });

  it("reports a stopped run as cancelled, once", async () => {
    await get().runRoutine(claimed());
    await get().cancelForSession("sess-R");
    sweepRoutineTasks();
    expect(mocks.finished).toEqual([["run-1", "cancelled", undefined]]);
  });

  it("stops a run at its time limit and reports it timed out", async () => {
    vi.useFakeTimers();
    await get().runRoutine(claimed());
    expect(get().runningTask?.sessionId).toBe("sess-R");
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(get().runningTask).toBeNull();
    expect(mocks.finished).toEqual([["run-1", "timed_out", "Stopped at the 15-minute time limit."]]);
  });

  it("counts the time limit from the reply's start, not while the run waits", async () => {
    vi.useFakeTimers();
    await get().sendUserMessage("hello", []);
    await get().runRoutine(claimed());
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(get().queue.map((t) => t.sessionId)).toEqual(["sess-R"]);
    expect(mocks.finished).toEqual([]);

    mocks.streams[0].onEvent({ kind: "done" });
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(get().runningTask?.sessionId).toBe("sess-R");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.finished).toEqual([["run-1", "timed_out", "Stopped at the 15-minute time limit."]]);
  });

  it("takes the run chats it archived off the list", async () => {
    useChatStore.setState({ sessions: [session("sess-A"), session("sess-old", { routine_id: "r1" })] });
    await get().runRoutine({ ...claimed(), archived: ["sess-old"], run: { ...claimed().run, started_at: 5 } });
    expect(get().sessions.map((s) => [s.id, s.archived_at])).toEqual([
      ["sess-R", null],
      ["sess-A", null],
      ["sess-old", 5],
    ]);
  });

  it("saves how a run ended again when the database didn't take it", async () => {
    mocks.finishFailures = 1;
    await expect(get().runRoutine(claimed())).resolves.toBeNull();
    routineStream().onEvent({ kind: "token", delta: "Hi." });
    routineStream().onEvent({ kind: "done" });
    await tick();
    expect(mocks.finished).toEqual([]);
    await sweepRoutineTasks();
    await sweepRoutineTasks();
    expect(mocks.finished).toEqual([["run-1", "succeeded", undefined]]);
  });

  it("reports a run that can't send, and starts no reply", async () => {
    await expect(get().runRoutine(claimed({ model: "" }))).resolves.toBe(
      "No model selected. Pick one from the model dropdown.",
    );
    expect(mocks.streams).toHaveLength(0);
    expect(mocks.finished).toEqual([["run-1", "failed", "No model selected. Pick one from the model dropdown."]]);
  });

  it("waits behind the user's reply, and a run dropped from the queue is settled by the sweep", async () => {
    await get().sendUserMessage("hello", []);
    expect(get().runningTask?.sessionId).toBe("sess-A");
    await get().runRoutine(claimed());
    expect(get().queue.map((t) => t.sessionId)).toEqual(["sess-R"]);
    sweepRoutineTasks();
    expect(mocks.finished).toEqual([]);
    await get().cancelForSession("sess-R");
    sweepRoutineTasks();
    sweepRoutineTasks();
    expect(mocks.finished).toEqual([["run-1", "cancelled", "Stopped before the reply started."]]);
  });

  it("isn't culled as an empty chat by New chat while its run gets going", async () => {
    useChatStore.setState({ sessions: [claimed().session], messages: {} } as never);
    await get().newSession();
    expect(get().sessions.some((s) => s.id === "sess-R")).toBe(true);
  });
});

describe("a run whose chat is taken", () => {
  /** The user's own message in the routine's chat, still being answered. */
  async function replyingInItsChat() {
    useChatStore.setState({
      sessions: [claimed().session],
      activeSessionId: "sess-R",
      messages: { "sess-R": [] },
    } as never);
    await get().sendUserMessage("And yesterday?", []);
    expect(get().runningTask?.sessionId).toBe("sess-R");
  }

  it("waits for its reply, then runs with that reply in its history", async () => {
    await replyingInItsChat();
    await expect(get().runRoutine(claimed())).resolves.toBeNull();
    await sweepRoutineTasks();
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.finished).toEqual([]);

    mocks.streams[0].onEvent({ kind: "token", delta: "Quiet." });
    mocks.streams[0].onEvent({ kind: "done" });
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(2));
    const sent = mocks.streams[1].request.messages.map((m) => m.content);
    expect(sent.slice(0, 2)).toEqual(["And yesterday?", "Quiet."]);
    expect(sent[2]).toMatch(/^News for /);
    mocks.streams[1].onEvent({ kind: "done" });
    await tick();
    expect(mocks.finished.map(([id]) => id)).toEqual(["run-1"]);
  });

  it("doesn't run in a chat archived meanwhile", async () => {
    await replyingInItsChat();
    await get().runRoutine(claimed());
    await get().cancelForSession("sess-R");
    await tick();
    // A cancel may be an archive's first step: only the sweep decides.
    expect(mocks.streams).toHaveLength(1);
    useChatStore.setState((s) => ({ sessions: s.sessions.map((c) => ({ ...c, archived_at: 1 })) }));
    await sweepRoutineTasks();
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.finished).toEqual([["run-1", "cancelled", "Stopped before the reply started."]]);
  });
});

describe("a run in a chat that every run adds to", () => {
  /** Three earlier runs, `chars` a message: at 4 characters a token, 6000
   *  each is past half of the default 16384-token window. */
  function earlierRuns(chars: number) {
    const messages = ["user", "assistant", "user", "assistant", "user", "assistant"].map(
      (role, i) => ({ id: `m${i}`, session_id: "sess-R", role, content: `${i}${"x".repeat(chars)}` }) as Message,
    );
    useChatStore.setState((s) => ({ messages: { ...s.messages, "sess-R": messages } }));
  }
  /** What the run sent, each message by its first character. */
  const sent = () => routineStream().request.messages.map((m) => m.content[0]).join("");

  it("sends a short one as it is", async () => {
    earlierRuns(400);
    await get().runRoutine(claimed());
    expect(mocks.streams).toHaveLength(1);
    expect(sent()).toBe("012345N");
  });

  it("summarises the older runs of a long one first, outside the time limit", async () => {
    earlierRuns(6000);
    const run = get().runRoutine(claimed());
    await tick();
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.streams[0].request.messages[0].content).toMatch(/^Summarize the conversation/);
    expect(get().compactingSessionId).toBe("sess-R");
    expect(chatRunnerIdle()).toBe(false);
    // A reply asked for meanwhile waits for the model.
    await get().sendUserMessage("hello", []);
    expect(get().queue.map((t) => t.sessionId)).toEqual(["sess-A"]);

    mocks.streams[0].onEvent({ kind: "token", delta: "- Rates held" });
    mocks.streams[0].onEvent({ kind: "done" });
    await run;
    expect(get().compactingSessionId).toBeNull();
    expect(sent()).toBe("2345N");
    expect(routineStream().request.system_prompt).toContain("- Rates held");
    expect(get().messages["sess-R"].filter((m) => m.compacted_at != null).map((m) => m.id)).toEqual(["m0", "m1"]);
  });

  it("goes out in full when the summary fails", async () => {
    earlierRuns(6000);
    const run = get().runRoutine(claimed());
    await tick();
    mocks.streams[0].onEvent({ kind: "error", message: "out of memory" });
    await run;
    expect(sent()).toBe("012345N");
    expect(get().compactingSessionId).toBeNull();
  });

  it("doesn't start when it's stopped, or Private Chat opens, during the summary", async () => {
    earlierRuns(6000);
    const run = get().runRoutine(claimed());
    await tick();
    get().setQueueHeld(true);
    mocks.streams[0].onEvent({ kind: "token", delta: "- Rates held" });
    mocks.streams[0].onEvent({ kind: "done" });
    await run;
    expect(mocks.streams).toHaveLength(1);
    expect(get().queue.map((t) => t.sessionId)).toEqual(["sess-R"]);
    get().setQueueHeld(false);
    await tick();
    expect(sent()).toBe("2345N");
    await get().cancelForSession("sess-R");
    mocks.streams.length = 0;
    mocks.finished.length = 0;

    earlierRuns(6000);
    const stopped = get().runRoutine(claimed());
    await tick();
    await get().cancelForSession("sess-R");
    mocks.streams[0].onEvent({ kind: "token", delta: "- Rates held" });
    mocks.streams[0].onEvent({ kind: "done" });
    await stopped;
    sweepRoutineTasks();
    expect(mocks.streams).toHaveLength(1);
    expect(mocks.finished).toEqual([["run-1", "cancelled", "Stopped before the reply started."]]);
  });
});

describe("chatRunnerIdle", () => {
  it("is idle only with nothing running, queued or held", async () => {
    expect(chatRunnerIdle()).toBe(true);
    get().setQueueHeld(true);
    expect(chatRunnerIdle()).toBe(false);
    get().setQueueHeld(false);
    await get().sendUserMessage("hello", []);
    expect(chatRunnerIdle()).toBe(false);
    mocks.streams[0].onEvent({ kind: "done" });
    await tick();
    expect(chatRunnerIdle()).toBe(true);
    useChatStore.setState({ compactingSessionId: "sess-A" } as never);
    expect(chatRunnerIdle()).toBe(false);
  });
});
