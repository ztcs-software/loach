import { modelCanThink, rawSettingsParams, settingsKey } from "@/lib/modelSettings";
import { makeRequestId, startChatStream } from "@/lib/tauri";
import { useModelsStore } from "@/stores/modelsStore";
import { isLocalProvider } from "@/stores/providersStore";
import type { ChatRequest, GenerationParams, ProviderId } from "@/types";

/** `think: false` for a model that takes it, else nothing. Reasoning would be
 *  generated and thrown away (only `token` frames are kept), inside the call's
 *  time limit and token cap. On a local model (Ollama's, the built-in
 *  engine's) only when it can think (`modelCanThink`): Ollama answers any
 *  other with a 400 (`readSessionParams` avoids it the same way). */
export function thinkingOff(provider: ProviderId, model: string): Pick<GenerationParams, "think"> {
  const { modelCapabilities, modelSettings } = useModelsStore.getState();
  const own = rawSettingsParams(modelSettings[settingsKey(provider, model)]).think;
  return !isLocalProvider(provider) || modelCanThink(modelCapabilities[model], typeof own === "boolean" ? { think: own } : {})
    ? { think: false }
    : {};
}

/** The token cap for a hidden call that needs `tokens`. A cloud model may
 *  reason whatever `think` says, and that counts toward the cap: with none to
 *  spare the answer came back empty, and billed. It gets `roomy`. */
export function oneShotCap(provider: ProviderId, tokens: number, roomy: number): number {
  return isLocalProvider(provider) ? tokens : roomy;
}

/**
 * One hidden model call — the memory extractor's, a chat's title — resolved
 * to the reply's text, or to `null` when `signal` aborted it (a new send
 * wants the model). Rejects on a stream error, or after `timeoutMs`.
 *
 * Re-uses `startChatStream` so the per-provider request shaping stays in one
 * place: the tokens it emits are buffered, the rest ignored. An abort or a
 * timeout stops the backend generation, not just the listener — it would
 * otherwise keep the model's generation slot with nobody reading it,
 * competing with the user's next visible turn.
 */
export function runOneShot(
  request: Omit<ChatRequest, "stream_id">,
  opts: { signal: AbortSignal; timeoutMs: number; what: string },
): Promise<string | null> {
  const { signal, timeoutMs, what } = opts;
  if (signal.aborted) return Promise.resolve(null);

  return new Promise<string | null>((resolve, reject) => {
    let buffer = "";
    let handle: { stop: () => Promise<void>; unlisten: () => void } | null = null;
    // Covers the races where the call ends before `startChatStream`
    // resolves: an abort, the timer, or the stream's own done / error /
    // cancelled arrives first, while `handle` is still null. The `.then`
    // below then stops and unlistens a handle nobody holds any more.
    let settled = false;

    const finish = () => {
      settled = true;
      window.clearTimeout(timeoutId);
      signal.removeEventListener("abort", onAbort);
      try {
        handle?.unlisten();
      } catch {
        /* already unlistened — harmless */
      }
    };
    const stopGeneration = () => {
      if (handle) void handle.stop().catch(() => {});
    };
    const onAbort = () => {
      if (settled) return;
      stopGeneration();
      finish();
      resolve(null);
    };
    // A model that goes off the rails and never emits `done` would otherwise
    // hold the slot and leak the listener.
    const timeoutId = window.setTimeout(() => {
      if (settled) return;
      stopGeneration();
      finish();
      reject(new Error(`${what} timed out`));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    startChatStream({ ...request, stream_id: makeRequestId() }, (ev) => {
      if (settled) return;
      if (ev.kind === "token") {
        buffer += ev.delta;
      } else if (ev.kind === "done") {
        finish();
        resolve(buffer);
      } else if (ev.kind === "error") {
        finish();
        reject(new Error(ev.message));
      } else if (ev.kind === "cancelled") {
        // Never the partial output: the caller treats null as "ask again".
        finish();
        resolve(null);
      }
    })
      .then((h) => {
        if (settled) {
          try {
            h.unlisten();
          } catch {
            /* ignore */
          }
          // An ended stream just ignores the stop.
          void h.stop().catch(() => {});
          return;
        }
        handle = h;
      })
      .catch((e) => {
        if (settled) return;
        finish();
        reject(e);
      });
  });
}
