// The routine poller (`pollRoutines`): it tidies up once per page load
// before its first claim, claims only when a reply could start now, sends a
// heartbeat otherwise, and gives up waiting on a busy chat after a while.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ClaimedRoutineRun } from "@/types";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  due: [] as unknown[],
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    reconcileRoutines: vi.fn(async () => {
      mocks.order.push("reconcile");
      return 0;
    }),
    claimDueRoutines: vi.fn(async (idle: boolean) => {
      mocks.order.push(`claim:${idle}`);
      return idle ? mocks.due.splice(0) : [];
    }),
  };
});

import { MAX_DEFER_MS, pollRoutines, __testing } from "./useRoutineRunner";
import { useArenaStore } from "@/stores/arenaStore";
import { useChatStore, __testing as chatTesting } from "@/stores/chatStore";
import { useWriterStore } from "@/stores/writerStore";

const runRoutine = vi.fn(async (_run: ClaimedRoutineRun) => {});

beforeEach(() => {
  mocks.order.length = 0;
  mocks.due.length = 0;
  runRoutine.mockClear();
  __testing.reset();
  chatTesting.resetForTests();
  useArenaStore.setState({ running: false });
  useChatStore.setState({ runningTask: null, queue: [], compactingSessionId: null, runRoutine } as never);
});

describe("pollRoutines", () => {
  it("tidies up once, before the first claim, then starts what's due", async () => {
    mocks.due.push({ run: { id: "a" } }, { run: { id: "b" } });
    await pollRoutines();
    await pollRoutines();
    expect(mocks.order).toEqual(["reconcile", "claim:true", "claim:true"]);
    expect(runRoutine.mock.calls.map(([run]) => run.run.id)).toEqual(["a", "b"]);
  });

  it("only sends a heartbeat while a reply runs, until the wait has been too long", async () => {
    useChatStore.setState({ runningTask: { id: "t", sessionId: "s" } } as never);
    const t0 = 1_000_000;
    await pollRoutines(t0);
    await pollRoutines(t0 + MAX_DEFER_MS - 1);
    expect(mocks.order).toEqual(["reconcile", "claim:false", "claim:false"]);
    await pollRoutines(t0 + MAX_DEFER_MS);
    expect(mocks.order.at(-1)).toBe("claim:true");
  });

  it("starts the wait again once the chat is free", async () => {
    useChatStore.setState({ runningTask: { id: "t", sessionId: "s" } } as never);
    await pollRoutines(0);
    useChatStore.setState({ runningTask: null } as never);
    await pollRoutines(1);
    useChatStore.setState({ runningTask: { id: "t2", sessionId: "s" } } as never);
    await pollRoutines(MAX_DEFER_MS);
    expect(mocks.order.slice(1)).toEqual(["claim:false", "claim:true", "claim:false"]);
  });

  it("doesn't claim while Arena, Writer or Private Chat has the model", async () => {
    useArenaStore.setState({ running: true });
    await pollRoutines();
    useArenaStore.setState({ running: false });
    useWriterStore.setState({ asking: "doc" });
    await pollRoutines();
    useWriterStore.setState({ asking: null });
    useChatStore.getState().setQueueHeld(true);
    await pollRoutines();
    useChatStore.getState().setQueueHeld(false);
    expect(mocks.order).toEqual(["reconcile", "claim:false", "claim:false", "claim:false"]);
    expect(runRoutine).not.toHaveBeenCalled();
  });
});
