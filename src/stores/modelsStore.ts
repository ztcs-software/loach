import { create } from "zustand";
import { logger } from "@/lib/logger";
import {
  modelDelete,
  modelDetails,
  modelPull,
  modelSettingsList,
  modelSettingsSave,
  providerModels,
  makeRequestId,
} from "@/lib/tauri";
import { useSettingsStore } from "./settingsStore";
import { isListable, isLocalKind, isLocalProvider, kindOf, ollamaBaseUrl, useProvidersStore } from "./providersStore";
import { useSpaceStore } from "./spaceStore";
import { useToastStore } from "./toastStore";
import { defaultNumCtx, parseModelParameters } from "@/lib/modelParams";
import { fullOllamaTag } from "@/lib/modelChoice";
import { planThinkPrefsFold, rawSettingsParams, settingsKey, THINK_PREFS_KEY } from "@/lib/modelSettings";
import {
  OLLAMA_ID,
  OPENAI_COMPAT_NUM_CTX,
  type AdminEvent,
  type GenerationParams,
  type HfSource,
  type ModelInfo,
  type ModelSettings,
  type ProviderId,
} from "@/types";

// Monotonic token guarding `refresh()` against overlapping runs — a connection
// or key change or rapid Refresh clicks can start a second listing before the
// first resolves. Only the latest-initiated run commits its result, so a slow
// earlier response can't clobber a newer catalog (or clear `loading` early).
let refreshSeq = 0;

/** The last listing begun: what it was for, and when it ended (never, while
 *  it runs). See `ensureListed`. */
let listing: { connections: unknown; keySet: unknown; onboarded: boolean; at: number } | null = null;
const LISTING_FRESH_MS = 30_000;

/** Progress snapshot for an in-flight pull. Either field can be zero while
 *  the daemon is still figuring out what to download, so the UI shows an
 *  indeterminate bar until `total` becomes positive. */
export interface AdminProgress {
  kind: "pull";
  /** The connection it runs on: the built-in engine or Ollama. */
  provider: ProviderId;
  /** Model being pulled, as the pickers will list it; shown in the chip. */
  target: string;
  /** A Hugging Face model the built-in engine registers under `target`;
   *  kept so a resume registers it the same way. */
  hf?: HfSource;
  status: string;
  total: number;
  completed: number;
  /** Terminal state — progress is kept around briefly so the chip can show
   *  "done" / "cancelled" / "error" instead of silently vanishing.
   *  `"cancelled"` is distinct from `"ok"` so the UI can render a neutral
   *  "Cancelled" badge rather than a misleading green checkmark when a
   *  partial pull was interrupted. `"paused"`: the user paused it, and
   *  `resumeRun` carries on from what it fetched. */
  finished: "ok" | "cancelled" | "paused" | "error" | null;
  error: string | null;
}

interface AdminRun {
  stop: () => Promise<void>;
  pause?: () => Promise<void>;
  unlisten: () => void;
}

interface ModelsState {
  /** Flat list of every connection's models, in connection order.
   *  `provider` names the connection. */
  models: ModelInfo[];
  /** Whether each connection listed on the last refresh answered, by id. A
   *  connection that wasn't asked (switched off, or OpenAI without a key) has
   *  no entry. */
  reachable: Record<string, boolean>;
  /** What each one that didn't answer said. Shown in its section of the
   *  Models page. */
  failed: Record<string, string>;
  loading: boolean;

  /** The model whose Model settings are open in the main view, or null
   *  when the user isn't inside the editor. */
  viewingModel: { provider: ProviderId; model: string } | null;

  /** Progress map keyed by stream id. Multiple pulls can run concurrently
   *  (the user might queue a few at once) so we keep them separate. */
  runs: Record<string, AdminProgress>;

  /** Per-model default parameters parsed from the Modelfile (`/api/show`
   *  `parameters` block). Lazy-populated by `loadModelDefaults`; entries are
   *  keyed by model id (e.g. `llama3.1:8b`). Empty `{}` is a valid result
   *  meaning "we looked, the model lists no overrides" — distinct from
   *  "missing key" which means "we haven't asked yet, or asking failed". */
  modelDefaults: Record<string, Partial<GenerationParams>>;

  /** Per-model capability tags from `/api/show` (e.g. `"thinking"`,
   *  `"tools"`, `"vision"`). Populated alongside `modelDefaults` by
   *  `loadModelDefaults`. Empty `[]` means "we looked and the model lists
   *  none"; missing key means "we haven't asked yet, or asking failed".
   *  Older Ollama builds that omit the field show up as `[]` here. */
  modelCapabilities: Record<string, string[]>;

  /** Per-model trained context window from `/api/show`'s `model_info`,
   *  filled alongside `modelDefaults`. Caps the app's default context length
   *  (`defaultNumCtx`); a missing key (not asked yet, or the model doesn't
   *  say) caps nothing. */
  modelContextMax: Record<string, number>;

  /** Every model's settings in Loach (Model settings), keyed by
   *  `settingsKey(provider, model)`. Filled by `ensureModelSettings`. */
  modelSettings: Record<string, ModelSettings>;
  /** Load the model settings once (later calls share the first load), the
   *  old per-model Thinking defaults folded in the first time. */
  ensureModelSettings: () => Promise<void>;
  /** Save a model's settings: its system prompt and the parameters it sets
   *  (only those — every other one follows the layers below). Throws what
   *  the backend refused. */
  saveModelSettings: (
    provider: ProviderId,
    model: string,
    systemPrompt: string,
    params: Partial<GenerationParams>,
  ) => Promise<void>;

  hydrate: () => Promise<void>;
  refresh: () => Promise<void>;
  /** `refresh`, unless a listing of the same connections and keys is running
   *  or only just ended: every chat opened mounts a model picker. */
  ensureListed: () => void;
  setViewingModel: (target: { provider: ProviderId; model: string } | null) => void;
  /** Lazily fetch + parse a model's PARAMETER block AND capabilities. The
   *  returned promise resolves with the parsed defaults; capabilities land
   *  in `modelCapabilities` as a side effect (they're not on the
   *  GenerationParams shape). OpenAI models cache to `{}` and `[]` since
   *  the catalog endpoint doesn't expose this info. */
  loadModelDefaults: (modelId: string, provider?: ProviderId) => Promise<Partial<GenerationParams>>;

  /** Delete a downloaded model; `provider` defaults to Ollama. */
  deleteModel: (name: string, provider?: ProviderId) => Promise<void>;
  /** Start a pull into `provider` (Ollama by default); resolves once the
   *  stream *ends* (done, paused, cancelled or error). `hf`: a Hugging Face
   *  model the built-in engine registers as `name` and downloads. */
  pullModel: (name: string, provider?: ProviderId, hf?: HfSource) => Promise<void>;
  /** Pause a running pull: what it fetched is kept for `resumeRun`. */
  pauseRun: (streamId: string) => Promise<void>;
  /** Pull a paused (or stopped) run's model again, from what it has. */
  resumeRun: (streamId: string) => Promise<void>;
  /** Cancel a running admin stream by id. */
  cancelRun: (streamId: string) => Promise<void>;
  /** Remove a terminal (done / error) run from the tracker. */
  dismissRun: (streamId: string) => void;
}

/** Active admin streams kept at module scope so we can tear them down on
 *  cancel without putting function handles into zustand state (which would
 *  make state non-serialisable for devtools). */
const activeRuns = new Map<string, AdminRun>();

/** The first `ensureModelSettings` load, which later calls share. */
let modelSettingsLoad: Promise<void> | null = null;

/** Fold the old per-model Thinking defaults (localStorage) into Model
 *  settings, then remove them — only once every save went through, so a
 *  failed one is tried again on the next launch. */
async function foldThinkPrefs(rows: ModelSettings[]): Promise<ModelSettings[]> {
  let raw: unknown;
  try {
    const saved = localStorage.getItem(THINK_PREFS_KEY);
    if (saved === null) return rows;
    raw = JSON.parse(saved);
  } catch {
    // No storage, or a corrupt entry: nothing to fold.
    raw = null;
  }
  const out = [...rows];
  let ok = true;
  for (const save of planThinkPrefsFold(raw, rows)) {
    try {
      const row = await modelSettingsSave(save);
      const at = out.findIndex((r) => r.provider_id === save.provider && r.model_id === save.model);
      if (at >= 0) out.splice(at, 1);
      if (row) out.push(row);
    } catch (e) {
      ok = false;
      logger.warn("couldn't move a model's Thinking default into its settings", e);
    }
  }
  if (ok) {
    try {
      localStorage.removeItem(THINK_PREFS_KEY);
    } catch {
      /* no storage */
    }
  }
  return out;
}

/** In-flight `loadModelDefaults` calls, keyed by model id. Lets concurrent
 *  callers share one `/api/show` round-trip instead of each issuing their
 *  own — the cache below only de-duplicates once a load has *finished*. */
const pendingDefaults = new Map<string, Promise<Partial<GenerationParams>>>();
/** Bumped per model by `forgetModel`; a Modelfile load caches only if it's
 *  unchanged since the load began. */
const defaultsGeneration = new Map<string, number>();
/** The Ollama base URL the caches were filled against (see `refresh`). */
let cachedFromBase: string | null = null;

/** Drop what we've *derived* from one model's Modelfile.
 *
 *  These caches were filled once and never invalidated, so re-pulling a
 *  model (a new manifest) or deleting one left `readSessionParams`, the
 *  parameter panel and the context bar layering the OLD temperature /
 *  num_ctx into every request until the app restarted.
 *
 *  `modelSettings` is deliberately NOT cleared: it isn't derived from the
 *  model, it's the user's own settings for it, and dropping it here would
 *  silently discard what they set (a re-download brings them back into
 *  play). */
function forgetModel(
  set: (fn: (s: ModelsState) => Partial<ModelsState>) => void,
  name: string,
) {
  // Under either spelling: a model saved as `x` is listed — and so cached by
  // the chats that picked it — as `x:latest`, and the other way round.
  const keys = new Set([name, fullOllamaTag(name), name.replace(/:latest$/, "")]);
  for (const k of keys) {
    pendingDefaults.delete(k);
    // A load already out read the model as it was: it mustn't cache that.
    defaultsGeneration.set(k, (defaultsGeneration.get(k) ?? 0) + 1);
  }
  set((s) => {
    const modelDefaults = { ...s.modelDefaults };
    const modelCapabilities = { ...s.modelCapabilities };
    const modelContextMax = { ...s.modelContextMax };
    for (const k of keys) {
      delete modelDefaults[k];
      delete modelCapabilities[k];
      delete modelContextMax[k];
    }
    return { modelDefaults, modelCapabilities, modelContextMax };
  });
}

export const useModelsStore = create<ModelsState>((set, get) => ({
  models: [],
  reachable: {},
  failed: {},
  loading: false,
  viewingModel: null,
  runs: {},
  modelDefaults: {},
  modelCapabilities: {},
  modelContextMax: {},
  modelSettings: {},

  ensureModelSettings: () => {
    modelSettingsLoad ??= (async () => {
      let rows: ModelSettings[];
      try {
        rows = await modelSettingsList();
      } catch (e) {
        // Asked again by the next caller rather than left empty for good.
        modelSettingsLoad = null;
        logger.warn("couldn't load model settings", e);
        return;
      }
      rows = await foldThinkPrefs(rows);
      set({ modelSettings: Object.fromEntries(rows.map((r) => [settingsKey(r.provider_id, r.model_id), r])) });
    })();
    return modelSettingsLoad;
  },

  saveModelSettings: async (provider, model, systemPrompt, params) => {
    const json = Object.keys(params).length > 0 ? JSON.stringify(params) : null;
    const row = await modelSettingsSave({
      provider,
      model,
      system_prompt: systemPrompt.trim() ? systemPrompt : null,
      params_json: json,
    });
    set((s) => {
      const modelSettings = { ...s.modelSettings };
      const key = settingsKey(provider, model);
      if (row) modelSettings[key] = row;
      else delete modelSettings[key];
      return { modelSettings };
    });
  },

  hydrate: async () => {
    await get().refresh();
  },

  ensureListed: () => {
    const { connections, keySet } = useProvidersStore.getState();
    if (
      listing?.connections === connections &&
      listing.keySet === keySet &&
      listing.onboarded === useSettingsStore.getState().onboarding_completed &&
      Date.now() - listing.at < LISTING_FRESH_MS
    )
      return;
    void get().refresh();
  },

  refresh: async () => {
    const seq = ++refreshSeq;
    set({ loading: true });
    const { connections, keySet } = useProvidersStore.getState();
    const run = { connections, keySet, onboarded: useSettingsStore.getState().onboarding_completed, at: Infinity };
    listing = run;
    const ollamaUrl = ollamaBaseUrl();
    // Another Ollama server's Modelfile values and capabilities aren't this
    // one's: the same tag there can be another build (the Rust embedding
    // cache keys by server for the same reason). Dropped when the URL
    // changed, in-flight reads included.
    if (cachedFromBase !== null && cachedFromBase !== ollamaUrl) {
      for (const k of [...pendingDefaults.keys(), ...Object.keys(get().modelDefaults)]) {
        defaultsGeneration.set(k, (defaultsGeneration.get(k) ?? 0) + 1);
      }
      pendingDefaults.clear();
      set({ modelDefaults: {}, modelCapabilities: {}, modelContextMax: {} });
    }
    cachedFromBase = ollamaUrl;

    // Every connection worth asking (`isListable`), all at once, each list
    // shown as it arrives: an unreachable Ollama (connect timeout) used to
    // hold the others back. Until then a connection keeps the list it had.
    const listed = connections.filter((c) => isListable(c, keySet));
    // In connection order (Ollama first), without the connections gone since.
    const kept = (s: ModelsState) => {
      const of = <T,>(record: Record<string, T>) =>
        Object.fromEntries(listed.filter((c) => c.id in record).map((c) => [c.id, record[c.id]]));
      return {
        models: listed.flatMap((c) => s.models.filter((m) => m.provider === c.id)),
        reachable: of(s.reachable),
        failed: of(s.failed),
      };
    };
    // Nothing from a run a newer refresh superseded — otherwise a slow
    // earlier listing could overwrite the fresher one (and clear `loading`
    // while the newer run is still in flight).
    const arrived = (id: ProviderId, models: ModelInfo[], error?: string) => {
      if (seq !== refreshSeq) return;
      set((s) => {
        // A listing that says what its models can do (the built-in engine's)
        // fills the details caches at once: no per-model round-trip.
        const modelDefaults = { ...s.modelDefaults };
        const modelCapabilities = { ...s.modelCapabilities };
        const modelContextMax = { ...s.modelContextMax };
        for (const m of models) {
          if (!m.capabilities) continue;
          modelDefaults[m.id] = modelDefaults[m.id] ?? {};
          modelCapabilities[m.id] = m.capabilities;
          if (m.context_max) modelContextMax[m.id] = m.context_max;
        }
        const { [id]: _, ...failed } = s.failed;
        return {
          ...kept({
            ...s,
            models: [...s.models.filter((m) => m.provider !== id), ...models],
            reachable: { ...s.reachable, [id]: error === undefined },
            failed: error === undefined ? failed : { ...failed, [id]: error },
          }),
          modelDefaults,
          modelCapabilities,
          modelContextMax,
        };
      });
    };
    await Promise.all(
      listed.map((c) =>
        providerModels(c.id).then(
          (models) => arrived(c.id, models),
          // One that failed (Ollama not running is common) doesn't hide the
          // other lists.
          (e) => arrived(c.id, [], e instanceof Error ? e.message : String(e)),
        ),
      ),
    );
    run.at = Date.now();
    if (seq === refreshSeq) set((s) => ({ ...kept(s), loading: false }));
  },

  setViewingModel: (target) => set({ viewingModel: target }),

  loadModelDefaults: async (modelId, provider) => {
    if (!modelId) return {};
    const cached = get().modelDefaults[modelId];
    if (cached) return cached;
    // De-dupe concurrent loads. `newSession`'s warm-up, the parameter panel
    // and the first send all reach for the same model at once on a cold
    // open; keyed on the *promise* rather than the result, each extra caller
    // joins the in-flight `/api/show` instead of firing its own.
    const inFlight = pendingDefaults.get(modelId);
    if (inFlight) return inFlight;

    // OpenAI catalog: the listing endpoint doesn't return Modelfile-style
    // parameters, so we cache an empty patch and move on. Identifying it
    // through the existing `models` array works as long as the user has
    // refreshed at least once; if they haven't, we conservatively try
    // Ollama's `/api/show` and let it 404 — which, like any failed show,
    // caches nothing (see below).
    const known = get().models.find((m) => m.id === modelId && (!provider || m.provider === provider));
    const owner = provider ?? known?.provider ?? OLLAMA_ID;
    if (!isLocalProvider(owner)) {
      set((s) => ({
        modelDefaults: { ...s.modelDefaults, [modelId]: {} },
        modelCapabilities: { ...s.modelCapabilities, [modelId]: [] },
      }));
      return {};
    }

    const generation = defaultsGeneration.get(modelId) ?? 0;
    const load = (async () => {
      let patch: Partial<GenerationParams>;
      let caps: string[];
      let max: number | undefined;
      try {
        // Ollama's `/api/show`, or the built-in engine's listing entry (no
        // Modelfile there: its defaults are the app's).
        const resp = await modelDetails(owner, modelId);
        patch = parseModelParameters(resp.parameters);
        caps = resp.capabilities ?? [];
        max = resp.context_max ?? undefined;
      } catch {
        // Network / 404 — app defaults for now, but nothing cached: Ollama
        // simply not running yet failed here, and a cached `{}` / `[]` then
        // outlived its start — the panel said the model can't think, and
        // sends dropped the Modelfile's num_ctx — until a restart. The next
        // caller (a send, opening the chat or the panel) asks again.
        return {};
      }
      // The model was re-created (or deleted) while this read the old one:
      // cached, its values came back over the new Modelfile's.
      if ((defaultsGeneration.get(modelId) ?? 0) !== generation) return patch;
      set((s) => {
        const modelContextMax = { ...s.modelContextMax };
        if (max) modelContextMax[modelId] = max;
        else delete modelContextMax[modelId];
        return {
          modelDefaults: { ...s.modelDefaults, [modelId]: patch },
          modelCapabilities: { ...s.modelCapabilities, [modelId]: caps },
          modelContextMax,
        };
      });
      return patch;
    })();
    pendingDefaults.set(modelId, load);
    try {
      return await load;
    } finally {
      // Only its own entry: a newer load for the same model may be there.
      if (pendingDefaults.get(modelId) === load) pendingDefaults.delete(modelId);
    }
  },

  deleteModel: async (name, provider = OLLAMA_ID) => {
    try {
      await modelDelete(provider, name);
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't delete model",
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    // If the user was viewing the model they just deleted, drop the editor
    // view so we don't leave them staring at a stale form.
    const viewing = get().viewingModel;
    if (viewing?.provider === provider && viewing.model === name) set({ viewingModel: null });
    forgetModel(set, name);
    await get().refresh();
    await unpinDeletedModel(name, provider);
  },

  pullModel: async (name, provider = OLLAMA_ID, hf) => {
    const streamId = makeRequestId();

    set((s) => ({
      runs: {
        // It takes the place of this model's runs that ended without it
        // (failed, cancelled, paused), as `resumeRun`'s does: each Retry
        // left another "Failed" row in onboarding's download strip.
        ...Object.fromEntries(
          Object.entries(s.runs).filter(
            ([, r]) =>
              !(
                r.kind === "pull" &&
                r.finished !== null &&
                r.finished !== "ok" &&
                sameModel(provider, { id: r.target, provider: r.provider }, name)
              ),
          ),
        ),
        [streamId]: {
          kind: "pull",
          provider,
          target: name,
          ...(hf ? { hf } : {}),
          status: "starting",
          total: 0,
          completed: 0,
          finished: null,
          error: null,
        },
      },
    }));

    await runAdminStream(
      streamId,
      () =>
        modelPull(
          { provider, name, stream_id: streamId, ...(hf ? { hf } : {}) },
          (ev) => handleAdminEvent(set, streamId, ev),
        ),
      async () => {
        // Re-pulling an installed tag is how a model is updated: its new
        // manifest may change the Modelfile values and capabilities cached
        // for it. Whatever the outcome — a miss costs one `/api/show`.
        forgetModel(set, name);
        await get().refresh();
      },
    );
  },

  cancelRun: async (streamId) => {
    const run = activeRuns.get(streamId);
    if (!run) return;
    try {
      run.unlisten();
    } catch {
      /* already detached */
    }
    try {
      await run.stop();
    } catch (e) {
      logger.warn("admin cancel failed", e);
    }
    activeRuns.delete(streamId);
    set((s) => ({
      runs: {
        ...s.runs,
        [streamId]: s.runs[streamId]
          ? { ...s.runs[streamId], finished: "cancelled", status: "cancelled" }
          : s.runs[streamId],
      },
    }));
  },

  pauseRun: async (streamId) => {
    const run = activeRuns.get(streamId);
    if (!run?.pause) return;
    try {
      // The stream ends with `paused`, which settles the run.
      await run.pause();
    } catch (e) {
      logger.warn("pausing the download failed", e);
    }
  },

  resumeRun: async (streamId) => {
    const run = get().runs[streamId];
    if (!run || run.kind !== "pull" || run.finished === null) return;
    // A new run takes its place: the backend resumes from the bytes it kept.
    get().dismissRun(streamId);
    await get().pullModel(run.target, run.provider, run.hf);
  },

  dismissRun: (streamId) =>
    set((s) => {
      const runs = { ...s.runs };
      delete runs[streamId];
      return { runs };
    }),
}));

/** Apply an `AdminEvent` to the progress tracker. The "finished" flag is
 *  sticky — once set, the chip stays until the user dismisses it. */
function handleAdminEvent(
  set: (partial: Partial<ModelsState> | ((s: ModelsState) => Partial<ModelsState>)) => void,
  streamId: string,
  ev: AdminEvent,
) {
  set((s: ModelsState) => {
    const prev = s.runs[streamId];
    if (!prev) return {};
    let next: AdminProgress;
    if (ev.kind === "progress") {
      next = {
        ...prev,
        status: ev.status,
        total: ev.total ?? prev.total,
        completed: ev.completed ?? prev.completed,
      };
    } else if (ev.kind === "done") {
      next = { ...prev, finished: "ok", status: "done" };
    } else if (ev.kind === "paused") {
      next = { ...prev, finished: "paused", status: "paused" };
    } else if (ev.kind === "cancelled") {
      // Distinct from `done` so the UI can label this run "Cancelled"
      // instead of showing a green checkmark. A pull may have left partial
      // files on the provider's side — treat as a soft failure.
      next = { ...prev, finished: "cancelled", status: "cancelled" };
    } else {
      next = { ...prev, finished: "error", error: ev.message, status: "error" };
    }
    return { runs: { ...s.runs, [streamId]: next } };
  });
}

/** Wire up an admin stream: register the handle, wait for the stream's own
 *  "done" / "error" terminal frame, then run the onFinish hook (usually a
 *  model-list refresh). Always clears the handle from `activeRuns` so a
 *  second pull doesn't leak the previous listener. */
async function runAdminStream(
  streamId: string,
  start: () => Promise<AdminRun>,
  onFinish: () => Promise<void>,
): Promise<void> {
  let handle: AdminRun;
  try {
    handle = await start();
  } catch (e) {
    // Failure to even *start* the stream — surface as a terminal error
    // progress entry so the UI can show it.
    useModelsStore.setState((s) => {
      const prev = s.runs[streamId];
      if (!prev) return {};
      return {
        runs: {
          ...s.runs,
          [streamId]: {
            ...prev,
            finished: "error",
            error: e instanceof Error ? e.message : String(e),
            status: "error",
          },
        },
      };
    });
    return;
  }
  activeRuns.set(streamId, handle);

  // Wait for the run to reach a terminal state. The subscribe + check order
  // matters: a fast local stream can deliver `done` *before* this code runs
  // (the listener was attached inside `start()` above, so it can already
  // have flipped `finished`). If we just subscribed without an initial
  // snapshot check, we'd never see another store update for this run and
  // the promise would hang forever.
  await new Promise<void>((resolve) => {
    // Snapshot check — terminal already? Resolve immediately.
    if (useModelsStore.getState().runs[streamId]?.finished) {
      resolve();
      return;
    }
    // Otherwise, subscribe and watch for the transition. We track the
    // previous `finished` value ourselves so the callback only fires
    // real work when our run's terminal state actually changes — the
    // default `useModelsStore.subscribe(...)` fires on EVERY state
    // change (model list refreshes, viewing-model swaps, …) which adds
    // up over a long pull. Cheap, but trivially avoidable.
    let prevFinished = useModelsStore.getState().runs[streamId]?.finished ?? null;
    const unsub = useModelsStore.subscribe((s) => {
      const finished = s.runs[streamId]?.finished ?? null;
      if (finished === prevFinished) return;
      prevFinished = finished;
      if (finished) {
        unsub();
        resolve();
      }
    });
  });

  try {
    handle.unlisten();
  } catch {
    /* already detached */
  }
  activeRuns.delete(streamId);
  try {
    await onFinish();
  } catch (e) {
    logger.warn("admin onFinish hook failed", e);
  }
  await unpinAbandonedPull(streamId);
}

/** Undo an optimistic default-model pin when the pull that justified it never
 *  produced a model.
 *
 *  Onboarding pins the tag at pull *start* — that's what lets the user leave
 *  the wizard while a multi-gigabyte download runs. Cancel or fail that
 *  download and the pin was left aimed at a tag Ollama doesn't have, so the
 *  first message came back as a bare 404 rendered "endpoint or model not found.
 *  Check the model name and URL" — precisely the first-run dead end the pin
 *  exists to avoid.
 *
 *  Runs after `onFinish` has refreshed the model list, so "did it land?" is
 *  answered against fresh state: cancelling a re-pull of a model that was
 *  already installed correctly keeps its pin. */
async function unpinAbandonedPull(streamId: string) {
  const models = useModelsStore.getState();
  const run = models.runs[streamId];
  // Paused: the user means to carry on with it.
  if (!run || run.kind !== "pull" || run.finished === "ok" || run.finished === "paused") return;
  const installed = (tag: string) => models.models.some((m) => sameModel(run.provider, m, tag));
  if (installed(run.target)) return;

  const settings = useSettingsStore.getState();
  if (
    settings.default_provider !== run.provider ||
    settings.default_model !== run.target
  ) {
    return;
  }
  // Onboarding pins every pull it starts, so this one may have displaced an
  // earlier pick: hand the pin back to another pull's model, one that landed
  // before one still running (latest first). Clearing it outright left no
  // default although the first download had finished fine.
  const others = Object.entries(models.runs)
    .filter(([id, r]) => id !== streamId && r.kind === "pull" && r.provider === run.provider)
    .map(([, r]) => r);
  const fallback =
    others.filter((r) => r.finished === "ok" && installed(r.target)).at(-1) ??
    others.filter((r) => r.finished === null).at(-1);
  // Else "", the no-pin state a fresh install starts from — new chats fall
  // back to the most recently used model instead of a tag that doesn't exist.
  try {
    await settings.update("default_model", fallback?.target ?? "");
  } catch (e) {
    logger.warn("could not clear the default model after an abandoned pull", e);
  }
}

/** Unpin every default aimed at a model the user just deleted, the way
 *  `unpinAbandonedPull` does for a pull that never landed: the global one
 *  (the Settings pick and the last-used pair) and any Space's. Left in
 *  place, each new chat started on a tag Ollama no longer has. */
async function unpinDeletedModel(name: string, provider: ProviderId) {
  const settings = useSettingsStore.getState();
  // Compared with the tag filled in, as `unpinAbandonedPull` does: a default
  // typed bare in onboarding (`llama3.2`) is the listed `llama3.2:latest`,
  // and an exact match left it pinned to a model that's gone.
  const isDeleted = (model: string | null | undefined) =>
    !!model && sameModel(provider, { id: model, provider }, name);
  // `update` reports a failed write itself (a toast) and reverts.
  const choice = settings.default_model_choice;
  const prefix = `model:${provider}:`;
  if (choice.startsWith(prefix) && isDeleted(choice.slice(prefix.length))) {
    await settings.update("default_model_choice", "recent");
  }
  if (settings.default_provider === provider && isDeleted(settings.default_model)) {
    await settings.update("default_model", "");
  }
  for (const space of useSpaceStore.getState().spaces) {
    if (space.default_provider !== provider || !isDeleted(space.default_model)) continue;
    try {
      await useSpaceStore.getState().updateSpace(space.id, {
        name: space.name,
        description: space.description,
        instructions: space.instructions,
        default_provider: null,
        default_model: null,
      });
    } catch (e) {
      logger.warn("could not clear a Space's default model after deleting it", e);
    }
  }
}

/** Whether listed model `m` is `name` on `provider`: Ollama's tags compare
 *  with `:latest` filled in (`llama3` is `llama3:latest`), the built-in
 *  engine's names as they are. */
function sameModel(provider: ProviderId, m: Pick<ModelInfo, "id" | "provider">, name: string): boolean {
  if (m.provider !== provider) return false;
  return provider === OLLAMA_ID ? fullOllamaTag(m.id) === fullOllamaTag(name) : m.id === name;
}

/** The app-default context window for a chat on `model`: Settings' default
 *  context length, capped at a local model's maximum once its details have
 *  loaded (Ollama's `/api/show`, the built-in engine's listing). An
 *  Anthropic model's is its own window (`anthropicNumCtx`). The bottom
 *  `num_ctx` layer of `chatStore.layerParams`. */
export function useDefaultNumCtx(provider: ProviderId | undefined, model: string | undefined): number {
  const setting = useSettingsStore((s) => s.default_num_ctx);
  const kind = useProvidersStore((s) => (provider ? kindOf(provider, s.connections) : undefined));
  const local = !!kind && isLocalKind(kind);
  const max = useModelsStore((s) => ((local || kind === "anthropic") && model ? s.modelContextMax[model] : undefined));
  return kind === "anthropic" ? anthropicNumCtx(max) : defaultNumCtx(setting, max);
}

/** The window an Anthropic chat assumes: the model's, as its listing
 *  reports it, else the one assumed for an OpenAI-compatible model until the
 *  listing loads. */
export function anthropicNumCtx(contextMax: number | undefined): number {
  return contextMax && contextMax > 0 ? contextMax : OPENAI_COMPAT_NUM_CTX;
}

/** The window under a chat's Space and own layers, as the send layers it:
 *  the model's Model settings, else an Ollama model's Modelfile `num_ctx`,
 *  else the app default (`useDefaultNumCtx`), which for a built-in model is
 *  capped at its real maximum; for an OpenAI-compatible model, its Model
 *  settings or the one assumed. */
export function useModelNumCtx(provider: ProviderId | undefined, model: string | undefined): number {
  const fallback = useDefaultNumCtx(provider, model);
  const own = useModelsStore((s) =>
    provider === OLLAMA_ID && model ? s.modelDefaults[model]?.num_ctx : undefined,
  );
  const ownSetting = useModelsStore((s) => {
    if (!provider || !model) return undefined;
    const n = rawSettingsParams(s.modelSettings[settingsKey(provider, model)]).num_ctx;
    return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
  });
  const openaiKind = useProvidersStore((s) => !!provider && kindOf(provider, s.connections) === "openai");
  return ownSetting ?? (openaiKind ? OPENAI_COMPAT_NUM_CTX : (own ?? fallback));
}
