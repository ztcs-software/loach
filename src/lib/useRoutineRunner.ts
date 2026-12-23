import { useEffect } from "react";
import { logger } from "@/lib/logger";
import { openRoutineChat } from "@/lib/navigation";
import { claimDueRoutines, onRoutinesOpen, onWindowHiding, reconcileRoutines } from "@/lib/tauri";
import { useArenaStore } from "@/stores/arenaStore";
import { chatRunnerIdle, sweepRoutineTasks, useChatStore } from "@/stores/chatStore";
import { useRoutineStore } from "@/stores/routineStore";

// The renderer's half of Routines: it asks the backend what's due and starts
// each run through the chat store. The backend keeps the clock: every poll
// counts towards Loach watching it, so a run that waits for a busy chat is
// late rather than missed (`src-tauri/src/routines/mod.rs`).

/** How often the backend is asked. A hidden webview may stretch this to a
 *  minute, still well inside what the backend counts as unbroken. */
export const POLL_MS = 30_000;

/** How long a busy chat may hold due runs back before they are claimed
 *  anyway and queue behind it. */
export const MAX_DEFER_MS = 10 * 60_000;

/** Runs a reload or a restart left `running` are marked interrupted once
 *  per page load, before the first claim. */
let reconciled: Promise<unknown> | null = null;
let busySince: number | null = null;
let polling = false;

/** One poll: settle runs whose task left the queue unseen (and see to those
 *  held back, `sweepRoutineTasks`), then ask for what's due. Claimed only when a reply could start now (or when a busy
 *  chat has held runs back for `MAX_DEFER_MS`); otherwise the call is only
 *  the heartbeat. Each claimed run starts in the background. */
export async function pollRoutines(now: number = Date.now()): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    reconciled ??= reconcileRoutines().catch((e) => logger.warn("couldn't tidy up routine runs", e));
    await reconciled;
    await sweepRoutineTasks();
    const idle = chatRunnerIdle() && !useArenaStore.getState().running;
    if (idle) busySince = null;
    else busySince ??= now;
    const claim = idle || now - (busySince ?? now) >= MAX_DEFER_MS;
    const runs = await claimDueRoutines(claim);
    for (const run of runs) await useChatStore.getState().runRoutine(run);
    await useRoutineStore.getState().refresh();
  } catch (e) {
    logger.warn("routine poll failed", e);
  } finally {
    polling = false;
  }
}

/** Poll for due routines while `ready` (the chats and settings loaded, which
 *  is after the app lock first opens): every `POLL_MS`, when the window gets
 *  focus or hides to the tray, and after a change that can bring a run
 *  forward. Mounted above the lock screen, so it keeps going while a
 *  configured lock is re-engaged. Also opens what a notification's click or
 *  the tray's Routines asks for. Not on `visibilitychange`: WebView2 never
 *  fires it for a tray hide. */
export function useRoutineRunner(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const poll = () => void pollRoutines();
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    window.addEventListener("focus", poll);
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    for (const listening of [onWindowHiding(poll), onRoutinesOpen(openRoutineChat)]) {
      void listening
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch((e) => logger.warn("couldn't listen for a window or tray event", e));
    }
    const unsubscribe = useRoutineStore.subscribe((s, prev) => {
      if (s.changes !== prev.changes) poll();
    });
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", poll);
      for (const unlisten of unlisteners) unlisten();
      unsubscribe();
    };
  }, [ready]);
}

export const __testing = {
  reset() {
    reconciled = null;
    busySince = null;
    polling = false;
  },
};
