import { create } from "zustand";
import { logger } from "@/lib/logger";
import { engineInstall, enginePlan, engineStatus, makeRequestId } from "@/lib/tauri";
import type { EnginePlan, EngineStatus } from "@/types";

/** A running or finished engine install, as its progress frames left it. */
export interface EngineInstallRun {
  streamId: string;
  /** The backend's words for the step it's on ("Downloading the engine", …). */
  status: string;
  completed?: number;
  total?: number;
  finished: null | "done" | "cancelled" | "error";
  error: string | null;
}

/**
 * The built-in engine as the renderer sees it: its status (`engine://status`,
 * kept current by `App.tsx`), what an install would download (`engine_plan`),
 * and the one install that may run. Kept here rather than in a component so
 * onboarding, the Settings card and the upgrade card show the same install,
 * and an install outlives the screen that started it.
 */
interface EngineStoreState {
  status: EngineStatus | null;
  /** `undefined` until read; `null` where there's no build for this
   *  platform (and outside the desktop app). */
  plan: EnginePlan | null | undefined;
  install: EngineInstallRun | null;
  hydrate: () => Promise<void>;
  setStatus: (status: EngineStatus) => void;
  /** Download, verify, unpack and start the engine, then set up llama.cpp.
   *  Steps already done are skipped, so it also finishes a cut-short one. */
  startInstall: () => Promise<void>;
  cancelInstall: () => Promise<void>;
}

/** The running install's way to stop, and its event listener's unlisten:
 *  outside the state, which holds only what can be shown. */
let stopInstall: (() => Promise<void>) | null = null;
let unlistenInstall: (() => void) | null = null;

/** Let go of a finished install's listener and stop handle. */
function releaseInstall() {
  unlistenInstall?.();
  unlistenInstall = null;
  stopInstall = null;
}

export const useEngineStore = create<EngineStoreState>((set, get) => ({
  status: null,
  plan: undefined,
  install: null,

  hydrate: async () => {
    const [status, plan] = await Promise.all([
      engineStatus().catch((e) => {
        logger.warn("engine status unavailable", e);
        return null;
      }),
      enginePlan().catch(() => null),
    ]);
    set({ status, plan });
  },

  setStatus: (status) => set({ status }),

  startInstall: async () => {
    if (get().install?.finished === null) return;
    const streamId = `engine-install-${makeRequestId()}`;
    set({ install: { streamId, status: "Starting the install", finished: null, error: null } });
    const update = (patch: Partial<EngineInstallRun>) => {
      const run = get().install;
      if (run?.streamId === streamId) set({ install: { ...run, ...patch } });
    };
    try {
      const handle = await engineInstall(streamId, (ev) => {
        switch (ev.kind) {
          case "progress":
            update({ status: ev.status, completed: ev.completed, total: ev.total });
            break;
          case "done":
            update({ finished: "done" });
            break;
          case "cancelled":
            update({ finished: "cancelled" });
            break;
          case "error":
            update({ finished: "error", error: ev.message });
            break;
          default:
            break;
        }
        if (ev.kind !== "progress") {
          releaseInstall();
          // The engine's own status catches up through `engine://status`;
          // read it once too, in case that event came first.
          void engineStatus()
            .then((status) => set({ status }))
            .catch(() => {});
        }
      });
      unlistenInstall = handle.unlisten;
      stopInstall = handle.stop;
      // It may have ended before `engineInstall` returned.
      if (get().install?.finished) releaseInstall();
    } catch (e) {
      update({ finished: "error", error: e instanceof Error ? e.message : String(e) });
    }
  },

  cancelInstall: async () => {
    await stopInstall?.();
  },
}));
