import { create } from "zustand";
import { logger } from "@/lib/logger";
import { engineInstall, engineInstallCancel, enginePlan, engineStatus } from "@/lib/tauri";
import type { EnginePlan, EngineStatus } from "@/types";

/** A running or finished engine install, as its progress frames left it. */
export interface EngineInstallRun {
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

/** The stream every install runs under. Only one runs at a time, so it needs
 *  no name of its own, and Cancel also reaches one started before the window
 *  reloaded (a profile switch, a restore), which nothing here remembers. */
const INSTALL_STREAM = "engine-install";

/** The running install's event listener's unlisten: outside the state, which
 *  holds only what can be shown. */
let unlistenInstall: (() => void) | null = null;

/** Let go of a finished install's listener. */
function releaseInstall() {
  unlistenInstall?.();
  unlistenInstall = null;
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
    set({ install: { status: "Starting the install", finished: null, error: null } });
    const update = (patch: Partial<EngineInstallRun>) => {
      const run = get().install;
      if (run) set({ install: { ...run, ...patch } });
    };
    try {
      unlistenInstall = await engineInstall(INSTALL_STREAM, (ev) => {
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
      // It may have ended before `engineInstall` returned.
      if (get().install?.finished) releaseInstall();
    } catch (e) {
      update({ finished: "error", error: e instanceof Error ? e.message : String(e) });
    }
  },

  cancelInstall: async () => {
    await engineInstallCancel(INSTALL_STREAM);
  },
}));
