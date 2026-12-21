// The profile switch's frontend half: nothing more of the old profile is
// written once the backend moves the database (memory extraction halted,
// queued sends held), the window reloads only after a switch that took, and
// that reload comes back unlocked — the one app lock guards every profile —
// while any other reload locks as usual. Plus the per-profile localStorage
// keys, which keep Default's from before profiles.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  resumeMemory: vi.fn(),
  halt: vi.fn(),
  reload: vi.fn(),
  session: new Map<string, string>(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, profileSwitch: vi.fn(), profilesList: vi.fn() };
});
vi.mock("@/lib/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory")>();
  return {
    ...actual,
    haltMemoryExtraction: () => {
      mocks.halt();
      return mocks.resumeMemory;
    },
  };
});

vi.stubGlobal("window", { location: { reload: mocks.reload } });
vi.stubGlobal("sessionStorage", {
  getItem: (k: string) => mocks.session.get(k) ?? null,
  setItem: (k: string, v: string) => void mocks.session.set(k, v),
  removeItem: (k: string) => void mocks.session.delete(k),
});

import { profileSwitch, profilesList } from "@/lib/tauri";
import { profileStorageKey } from "@/lib/profiles";
import { useChatStore } from "./chatStore";
import { useProfileStore } from "./profileStore";

const WORK = { id: "0b6c5d5e-8f4c-4f4e-9a57-6b0e2f6a3c11", name: "Work" };
const DEFAULT = { id: "default", name: "Default" };
const setQueueHeld = vi.fn();

beforeEach(() => {
  vi.mocked(profileSwitch).mockReset();
  mocks.halt.mockReset();
  mocks.resumeMemory.mockReset();
  mocks.reload.mockReset();
  mocks.session.clear();
  setQueueHeld.mockReset();
  useChatStore.setState({ setQueueHeld });
  useProfileStore.setState({ profiles: [DEFAULT, WORK], activeId: DEFAULT.id });
});

describe("profileStore.switchTo", () => {
  it("holds the writers, switches, and reloads unlocked", async () => {
    vi.mocked(profileSwitch).mockResolvedValueOnce(undefined);
    await useProfileStore.getState().switchTo(WORK.id);

    expect(mocks.halt).toHaveBeenCalledOnce();
    expect(setQueueHeld).toHaveBeenCalledWith(true);
    expect(profileSwitch).toHaveBeenCalledWith(WORK.id);
    expect(mocks.session.get("loach:profile-switch-unlocked")).toBe("1");
    expect(mocks.reload).toHaveBeenCalledOnce();
    // Released only by the reload: nothing of the old profile runs again.
    expect(mocks.resumeMemory).not.toHaveBeenCalled();
  });

  it("lets the writers go again, and stays, when the switch fails", async () => {
    vi.mocked(profileSwitch).mockRejectedValueOnce(new Error("disk full"));
    await expect(useProfileStore.getState().switchTo(WORK.id)).rejects.toThrow("disk full");

    expect(mocks.resumeMemory).toHaveBeenCalledOnce();
    expect(setQueueHeld).toHaveBeenLastCalledWith(false);
    expect(mocks.session.size).toBe(0);
    expect(mocks.reload).not.toHaveBeenCalled();
  });

  it("does nothing for the open profile", async () => {
    await useProfileStore.getState().switchTo(DEFAULT.id);
    expect(profileSwitch).not.toHaveBeenCalled();
    expect(mocks.reload).not.toHaveBeenCalled();
  });
});

describe("per-profile storage keys", () => {
  it("keeps Default's keys from before profiles and gives the others their own", async () => {
    vi.mocked(profilesList).mockResolvedValueOnce({ active: DEFAULT.id, profiles: [DEFAULT, WORK] });
    await useProfileStore.getState().hydrate();
    expect(profileStorageKey("loach:memory-queue")).toBe("loach:memory-queue");

    vi.mocked(profilesList).mockResolvedValueOnce({ active: WORK.id, profiles: [DEFAULT, WORK] });
    await useProfileStore.getState().hydrate();
    expect(useProfileStore.getState().activeId).toBe(WORK.id);
    expect(profileStorageKey("loach:memory-queue")).toBe(`loach:memory-queue:${WORK.id}`);
  });
});

describe("the reload after a switch", () => {
  // `resumingUnlocked` reads the flag once per page load: a fresh module
  // graph stands in for the reloaded page.
  async function freshSecurityStore() {
    vi.resetModules();
    return import("./securityStore");
  }

  it("comes back unlocked, once", async () => {
    mocks.session.set("loach:profile-switch-unlocked", "1");
    const { useSecurityStore, lockUntilHydrated } = await freshSecurityStore();
    lockUntilHydrated();
    lockUntilHydrated(); // React runs the effect twice in development.
    expect(useSecurityStore.getState().unlocked).toBe(true);
    expect(mocks.session.size).toBe(0);
  });

  it("locks as usual on any other reload", async () => {
    const { useSecurityStore, lockUntilHydrated } = await freshSecurityStore();
    lockUntilHydrated();
    expect(useSecurityStore.getState().unlocked).toBe(false);
  });
});
