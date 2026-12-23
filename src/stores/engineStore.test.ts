// The built-in engine's install as the renderer runs it (`engineStore`): one
// install at a time, its progress kept where every setup screen reads it, and
// how it ended — through a mocked `@/lib/tauri`.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminEvent, EngineStatus } from "@/types";

const mocks = vi.hoisted(() => ({
  engineStatus: vi.fn(),
  enginePlan: vi.fn(),
  engineInstall: vi.fn(),
  engineInstallCancel: vi.fn(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, ...mocks };
});

import { useEngineStore } from "./engineStore";

const ready: EngineStatus = {
  state: "ready",
  port: 4242,
  version: "2026.51.5",
  pinned_version: "2026.51.5",
  update_available: false,
  backend: "cuda",
};

/** An install whose events the test sends. */
function scriptedInstall() {
  let send: (ev: AdminEvent) => void = () => {};
  const unlisten = vi.fn();
  mocks.engineInstall.mockImplementation(async (_streamId: string, onEvent: (ev: AdminEvent) => void) => {
    send = onEvent;
    return unlisten;
  });
  return { send: (ev: AdminEvent) => send(ev), unlisten };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.engineStatus.mockResolvedValue(ready);
  useEngineStore.setState({ status: null, plan: undefined, install: null });
});

describe("the engine install", () => {
  it("keeps its progress, and its end, where every setup screen reads them", async () => {
    const install = scriptedInstall();
    await useEngineStore.getState().startInstall();
    expect(useEngineStore.getState().install).toMatchObject({ finished: null });

    install.send({ kind: "progress", status: "Downloading the engine", completed: 5, total: 10 });
    expect(useEngineStore.getState().install).toMatchObject({ status: "Downloading the engine", completed: 5, total: 10 });

    install.send({ kind: "done" });
    expect(useEngineStore.getState().install?.finished).toBe("done");
    expect(install.unlisten).toHaveBeenCalledOnce();
    // The status is read once more at the end, in case its event came first.
    await vi.waitFor(() => expect(useEngineStore.getState().status).toEqual(ready));
  });

  it("runs one at a time, and can be cancelled", async () => {
    const install = scriptedInstall();
    await useEngineStore.getState().startInstall();
    await useEngineStore.getState().startInstall();
    expect(mocks.engineInstall).toHaveBeenCalledOnce();
    await useEngineStore.getState().cancelInstall();
    expect(mocks.engineInstallCancel).toHaveBeenCalledExactlyOnceWith(mocks.engineInstall.mock.calls[0][0]);
    install.send({ kind: "cancelled" });
    expect(useEngineStore.getState().install?.finished).toBe("cancelled");
  });

  it("can still be cancelled once a window reload has forgotten it", async () => {
    scriptedInstall();
    await useEngineStore.getState().startInstall();
    const stream = mocks.engineInstall.mock.calls[0][0];
    vi.resetModules();
    const reloaded = (await import("./engineStore")).useEngineStore;
    expect(reloaded.getState().install).toBeNull();
    await reloaded.getState().cancelInstall();
    expect(mocks.engineInstallCancel).toHaveBeenCalledExactlyOnceWith(stream);
  });

  it("keeps a failure's message, and can be started again after it", async () => {
    const install = scriptedInstall();
    await useEngineStore.getState().startInstall();
    install.send({ kind: "error", message: "couldn't reach https://github.com: error sending request" });
    expect(useEngineStore.getState().install).toMatchObject({ finished: "error", error: expect.stringContaining("couldn't reach") });
    await useEngineStore.getState().startInstall();
    expect(mocks.engineInstall).toHaveBeenCalledTimes(2);
    expect(useEngineStore.getState().install?.finished).toBeNull();
  });

  it("reports an install that couldn't start at all", async () => {
    mocks.engineInstall.mockRejectedValue(new Error("Command engine_install not found"));
    await useEngineStore.getState().startInstall();
    expect(useEngineStore.getState().install).toMatchObject({ finished: "error", error: "Command engine_install not found" });
  });
});
