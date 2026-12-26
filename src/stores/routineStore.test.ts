// The routine list follows what happens to its routines elsewhere: a run
// that ends shows at once rather than at the poller's next tick, and the
// chats of a deleted routine lose its badge without a restart.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ClaimedRoutineRun, Routine, Session } from "@/types";

const mocks = vi.hoisted(() => ({
  onEvent: null as null | ((ev: unknown) => void),
  status: "running",
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn((request: { stream_id: string }, onEvent: (ev: unknown) => void) => {
      mocks.onEvent = onEvent;
      return Promise.resolve({ streamId: request.stream_id, stop: () => Promise.resolve(), unlisten: () => undefined });
    }),
    deleteFolder: vi.fn(async () => undefined),
    finishRoutineRun: vi.fn(async (_run: string, status: string) => {
      mocks.status = status;
      return null;
    }),
    runRoutineNow: vi.fn(async () => claimed({ model: "" })),
    listRoutines: vi.fn(async () => [{ id: "r1", last_run: { status: mocks.status } }] as unknown as Routine[]),
  };
});

vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

import { useChatStore, __testing } from "./chatStore";
import { useRoutineStore } from "./routineStore";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const chat = (id: string, routine_id: string | null) => ({ id, title: id, provider: "ollama", model: "m", routine_id }) as Session;

const claimed = (over: Partial<Session> = {}) =>
  ({
    run: { id: "run-1" },
    routine_name: "R",
    prompt: "hi",
    session: { ...chat("c1", "r1"), ...over },
    folder: { id: "f1", name: "R", created_at: 0, updated_at: 0 },
    archived: [] as string[],
    time_limit_min: 15,
  }) as ClaimedRoutineRun;

beforeEach(() => {
  mocks.onEvent = null;
  mocks.status = "running";
  __testing.resetForTests();
  useRoutineStore.setState({ routines: [], loaded: false });
  useChatStore.setState({ sessions: [], folders: [], messages: {}, runningTask: null, queue: [], unread: {} } as never);
});

describe("routineStore", () => {
  it("shows how a run ended as soon as it's recorded", async () => {
    await useRoutineStore.getState().load();
    await useChatStore.getState().runRoutine(claimed());
    expect(useRoutineStore.getState().routines[0]!.last_run!.status).toBe("running");
    mocks.onEvent!({ kind: "token", delta: "Hello." });
    mocks.onEvent!({ kind: "done" });
    await vi.waitFor(() => expect(useRoutineStore.getState().routines[0]!.last_run!.status).toBe("succeeded"));
  });

  it("says why Run now couldn't start", async () => {
    await expect(useRoutineStore.getState().runNow("r1")).rejects.toThrow("No model selected.");
  });

  it("takes a deleted routine's badge off its chats, and only its own", async () => {
    useChatStore.setState({ sessions: [chat("a", "r1"), chat("b", "r2"), chat("c", null)] });
    await useRoutineStore.getState().remove("r1");
    expect(useChatStore.getState().sessions.map((s) => s.routine_id)).toEqual([null, "r2", null]);
  });

  // The chat list puts a folder under Routines by its routine's `folder_id`.
  it("knows a routine's folder as soon as its first run makes it", async () => {
    const routine = (id: string) => ({ id, folder_id: null }) as Routine;
    useRoutineStore.setState({ routines: [routine("r1"), routine("r2")] });
    const first = claimed({ folder_id: "f1" });
    await useChatStore.getState().runRoutine({ ...first, run: { ...first.run, routine_id: "r1" } });
    expect(useRoutineStore.getState().routines.map((r) => r.folder_id)).toEqual(["f1", null]);
  });

  it("removes a deleted routine's folder only when nothing is in it", async () => {
    const folder = (id: string) => ({ id, name: id, created_at: 0, updated_at: 0 });
    useRoutineStore.setState({ routines: [{ id: "r1", folder_id: "f1" }, { id: "r2", folder_id: "f2" }] as Routine[] });
    useChatStore.setState({
      folders: [folder("f1"), folder("f2"), folder("mine")],
      sessions: [{ ...chat("a", "r2"), folder_id: "f2", archived_at: 1 }],
    });
    await useRoutineStore.getState().remove("r1");
    await useRoutineStore.getState().remove("r2");
    expect(useChatStore.getState().folders.map((f) => f.id)).toEqual(["f2", "mine"]);
  });
});
