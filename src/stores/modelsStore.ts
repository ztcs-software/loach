import { create } from "zustand";
import { logger } from "@/lib/logger";
import {
  modelDelete,
  modelDetails,
  modelPull,
  ollamaCopyModel,
  ollamaCreateModel,
  providerModels,
  makeRequestId,
} from "@/lib/tauri";
import { useSettingsStore } from "./settingsStore";
import { isListable, isLocalProvider, kindOf, ollamaBaseUrl, useProvidersStore } from "./providersStore";
import { useSpaceStore } from "./spaceStore";
import { useToastStore } from "./toastStore";
import { defaultNumCtx, modelContextLength, parseModelParameters } from "@/lib/modelParams";
import { fullOllamaTag } from "@/lib/modelChoice";
import {
  OLLAMA_ID,
  OPENAI_COMPAT_NUM_CTX,
  type AdminEvent,
  type GenerationParams,
  type ModelInfo,
  type OllamaShowResponse,
  type ProviderId,
} from "@/types";

// Monotonic token guarding `refresh()` against overlapping runs — a connection
// or key change or rapid Refresh clicks can start a second listing before the
// first resolves. Only the latest-initiated run commits its result, so a slow
// earlier response can't clobber a newer catalog (or clear `loading` early).
let refreshSeq = 0;

/** Progress snapshot for an in-flight pull / create. Either field can be
 *  zero while the daemon is still figuring out what to download, so the UI
 *  shows an indeterminate bar until `total` becomes positive. */
export interface AdminProgress {
  kind: "pull" | "create";
  /** The connection it runs on: the built-in engine or Ollama. */
  provider: ProviderId;
  /** Tag being pulled / created, shown in the progress chip. */
  target: string;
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
  /** Pulls only; a create can't be paused. */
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
  loading: boolean;
  /** Last error string from a refresh attempt. Shown inline in the panel so
   *  users who forget to start `ollama serve` get a clear message. */
  error: string | null;

  /** Tag of the Ollama model currently being edited in the main view, or
   *  null when the user isn't inside the editor. */
  viewingModel: string | null;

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

  /** User-set "default thinking" preference per model (the Thinking toggle
   *  in ModelsView). Sits as a layer between Modelfile defaults and
   *  per-session overrides — sessions still win when the user touches the
   *  toggle in ParameterPanel. Absence of an entry means "no preference,
   *  use the model's natural default" (which is ON for thinking-capable
   *  models, omitted for the rest). */
  modelThinkPrefs: Record<string, boolean>;
  /** Set / clear the per-model thinking preference. Pass `null` to clear
   *  back to the model's natural default; passing `true` / `false`
   *  records an explicit override. Kept per device in localStorage. */
  setModelThinkPref: (modelId: string, value: boolean | null) => void;

  hydrate: () => Promise<void>;
  refresh: () => Promise<void>;
  setViewingModel: (name: string | null) => void;
  /** Lazily fetch + parse a model's PARAMETER block AND capabilities. The
   *  returned promise resolves with the parsed defaults; capabilities land
   *  in `modelCapabilities` as a side effect (they're not on the
   *  GenerationParams shape). OpenAI models cache to `{}` and `[]` since
   *  the catalog endpoint doesn't expose this info. */
  loadModelDefaults: (modelId: string, provider?: ProviderId) => Promise<Partial<GenerationParams>>;

  showModel: (name: string) => Promise<OllamaShowResponse>;
  /** Delete a downloaded model; `provider` defaults to Ollama. */
  deleteModel: (name: string, provider?: ProviderId) => Promise<void>;
  copyModel: (source: string, destination: string) => Promise<void>;
  /** Start a pull into `provider` (Ollama by default); resolves once the
   *  stream *ends* (done, paused, cancelled or error). */
  pullModel: (name: string, provider?: ProviderId) => Promise<void>;
  /** Pause a running pull: what it fetched is kept for `resumeRun`. */
  pauseRun: (streamId: string) => Promise<void>;
  /** Pull a paused (or stopped) run's model again, from what it has. */
  resumeRun: (streamId: string) => Promise<void>;
  /** Start a create; resolves once the stream ends. */
  /** Resolves with the run's terminal state (`finished`/`error`) so callers
   *  can tell success from a daemon-side failure. `runAdminStream` resolves on
   *  ANY terminal state and never rejects, so a bare `await` can't. */
  createModel: (name: string, modelfile: string) => Promise<AdminProgress | null>;
  /** Cancel a running admin stream by id. */
  cancelRun: (streamId: string) => Promise<void>;
  /** Remove a terminal (done / error) run from the tracker. */
  dismissRun: (streamId: string) => void;
}

/** Active admin streams kept at module scope so we can tear them down on
 *  cancel without putting function handles into zustand state (which would
 *  make state non-serialisable for devtools). */
const activeRuns = new Map<string, AdminRun>();

/** localStorage key for `modelThinkPrefs`. The Models page labels the toggle
 *  "Default for new chats with this model", and in memory only it was gone
 *  on the next launch. */
const THINK_PREFS_KEY = "loach:model-think-prefs";

function loadThinkPrefs(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(THINK_PREFS_KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(
      Object.entries(saved).filter((e): e is [string, boolean] => typeof e[1] === "boolean"),
    );
  } catch {
    // No storage (or a corrupt entry): start with no preferences.
    return {};
  }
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
 *  These two caches were filled once and never invalidated, so editing a
 *  model (the Models editor saves by re-creating the same tag) or deleting
 *  one left `readSessionParams`, the parameter panel and the context bar
 *  layering the OLD temperature / num_ctx into every request until the app
 *  restarted.
 *
 *  `modelThinkPrefs` is deliberately NOT cleared: it isn't derived from the
 *  Modelfile, it's the user's own per-model Thinking choice, and dropping it
 *  here would silently discard a setting they made. */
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
  loading: false,
  error: null,
  viewingModel: null,
  runs: {},
  modelDefaults: {},
  modelCapabilities: {},
  modelContextMax: {},
  modelThinkPrefs: loadThinkPrefs(),

  setModelThinkPref: (modelId, value) =>
    set((s) => {
      const next = { ...s.modelThinkPrefs };
      if (value === null) delete next[modelId];
      else next[modelId] = value;
      try {
        localStorage.setItem(THINK_PREFS_KEY, JSON.stringify(next));
      } catch (e) {
        // Still applies for this run; only the next launch loses it.
        logger.warn("couldn't save the model's Thinking default", e);
      }
      return { modelThinkPrefs: next };
    }),

  hydrate: async () => {
    await get().refresh();
  },

  refresh: async () => {
    const seq = ++refreshSeq;
    set({ loading: true, error: null });
    const { connections, keySet } = useProvidersStore.getState();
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

    // Every connection worth asking (`isListable`), all at once — a slow or
    // unreachable Ollama (connect timeout) used to hold the cloud list behind
    // its sequential await. `allSettled` so one failing never rejects the
    // others.
    const listed = connections.filter((c) => isListable(c, keySet));
    const results = await Promise.allSettled(listed.map((c) => providerModels(c.id)));

    // Assembled in connection order (Ollama first), and the first failure
    // wins the error line: Ollama unreachable is the common "not running"
    // state, surfaced softly (the Models tab shows it inline) without hiding
    // the other lists.
    const out: ModelInfo[] = [];
    const reachable: Record<string, boolean> = {};
    let err: string | null = null;
    results.forEach((r, i) => {
      const id = listed[i].id;
      reachable[id] = r.status === "fulfilled";
      if (r.status === "fulfilled") {
        out.push(...r.value);
      } else if (!err) {
        err = r.reason instanceof Error ? r.reason.message : String(r.reason);
      }
    });

    // Drop the result if a newer refresh superseded this run — otherwise a
    // slow earlier listing could overwrite the fresher one (and clear
    // `loading` while the newer run is still in flight).
    if (seq === refreshSeq) {
      // A listing that says what its models can do (the built-in engine's)
      // fills the details caches at once: no per-model round-trip.
      set((s) => {
        const modelDefaults = { ...s.modelDefaults };
        const modelCapabilities = { ...s.modelCapabilities };
        const modelContextMax = { ...s.modelContextMax };
        for (const m of out) {
          if (!m.capabilities) continue;
          modelDefaults[m.id] = modelDefaults[m.id] ?? {};
          modelCapabilities[m.id] = m.capabilities;
          if (m.context_max) modelContextMax[m.id] = m.context_max;
        }
        return { models: out, reachable, loading: false, error: err, modelDefaults, modelCapabilities, modelContextMax };
      });
    }
  },

  setViewingModel: (name) => set({ viewingModel: name }),

  showModel: async (name) => modelDetails(OLLAMA_ID, name),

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
        max = resp.context_max ?? modelContextLength(resp.model_info);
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
    if (get().viewingModel === name) set({ viewingModel: null });
    forgetModel(set, name);
    await get().refresh();
    await unpinDeletedModel(name, provider);
  },

  copyModel: async (source, destination) => {
    const base = ollamaBaseUrl();
    try {
      await ollamaCopyModel({ base_url: base, source, destination });
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't duplicate model",
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    // Duplicating over an existing tag (the grid offers "Replace") makes it
    // another model: its cached Modelfile values and capabilities went on
    // being layered into every request until a restart.
    forgetModel(set, destination);
    await get().refresh();
  },

  pullModel: async (name, provider = OLLAMA_ID) => {
    const streamId = makeRequestId();

    set((s) => ({
      runs: {
        ...s.runs,
        [streamId]: {
          kind: "pull",
          provider,
          target: name,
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
          { provider, name, stream_id: streamId },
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

  createModel: async (name, modelfile) => {
    const base = ollamaBaseUrl();
    const streamId = makeRequestId();

    set((s) => ({
      runs: {
        ...s.runs,
        [streamId]: {
          kind: "create",
          provider: OLLAMA_ID,
          target: name,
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
        ollamaCreateModel(
          { base_url: base, name, modelfile, stream_id: streamId },
          (ev) => handleAdminEvent(set, streamId, ev),
        ),
      async () => {
        // The Models editor saves edits by re-creating the SAME tag, so the
        // cached Modelfile params and capabilities for `name` are now stale.
        // Without this they kept being layered into every request (and shown
        // in the parameter panel) until the app restarted.
        forgetModel(set, name);
        await get().refresh();
      },
    );

    // Surface the terminal outcome — runAdminStream resolves on ANY terminal
    // state (done / error / cancelled) and never rejects, so without this a
    // failed create looks like success to the caller.
    return get().runs[streamId] ?? null;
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
    await get().pullModel(run.target, run.provider);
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
      // instead of showing a green checkmark. Pull/create may have left
      // partial state on the Ollama side — treat as a soft failure.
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
 *  loaded (Ollama's `/api/show`, the built-in engine's listing). The bottom
 *  `num_ctx` layer of `chatStore.layerParams`. */
export function useDefaultNumCtx(provider: ProviderId | undefined, model: string | undefined): number {
  const setting = useSettingsStore((s) => s.default_num_ctx);
  const local = useProvidersStore((s) => isLocalProvider(provider, s.connections));
  const max = useModelsStore((s) => (local && model ? s.modelContextMax[model] : undefined));
  return defaultNumCtx(setting, max);
}

/** The window under a chat's Space and own layers, as the send layers it:
 *  an Ollama model's Modelfile `num_ctx`, else the app default
 *  (`useDefaultNumCtx`), which for a built-in model is capped at its real
 *  maximum; for an OpenAI-compatible model, the one assumed. */
export function useModelNumCtx(provider: ProviderId | undefined, model: string | undefined): number {
  const fallback = useDefaultNumCtx(provider, model);
  const own = useModelsStore((s) =>
    provider === OLLAMA_ID && model ? s.modelDefaults[model]?.num_ctx : undefined,
  );
  const openaiKind = useProvidersStore((s) => !!provider && kindOf(provider, s.connections) === "openai");
  return openaiKind ? OPENAI_COMPAT_NUM_CTX : (own ?? fallback);
}
