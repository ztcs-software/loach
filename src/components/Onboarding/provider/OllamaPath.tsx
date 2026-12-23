// Onboarding's Ollama path: find the running Ollama (or start it, or wait for
// it to be installed), then pick an installed model or pull one sized for
// this machine. Pulls run on while the user carries on through the wizard:
// `PullStrip` follows them, and `ModelDownloadBanner` in the chat after.

import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, ExternalLink, Loader2, Play, RefreshCw, Server, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fullOllamaTag, isEmbeddingModel } from "@/lib/modelChoice";
import { ollamaStart, openExternal, providerModels } from "@/lib/tauri";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { useLivePulls } from "@/lib/usePullRuns";
import { useModelsStore } from "@/stores/modelsStore";
import { connectionOf, useOllamaBaseUrl, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { OLLAMA_ID, type ModelInfo } from "@/types";
import { ModelCatalog, type CatalogFamily } from "./ModelRecommendation";
import { baseUrlProblem } from "@/components/settings/shared";
import { OnboardingDefaultPicker, StatusPanel } from "./shared";

// Recommended Ollama catalog. Sizes are rough disk-footprint estimates so
// users can budget; exact bytes come back during the pull stream.
//
// Parameter sizes only: a family's quantization and format tags (q4_K_M, q8_0,
// bf16, mlx, mxfp8, nvfp4, …) are deliberately left out. Several families ship
// a single parameter size and a dozen quant variants of it, and listing those
// would rebuild exactly the wall of near-identical options this step exists to
// spare a newcomer — a one-variant family here is complete, not truncated.
// The custom-tag field below covers anyone who wants a specific quant.
const OLLAMA_CATALOG: CatalogFamily[] = [
  {
    family: "Gemma 4",
    url: "https://ollama.com/library/gemma4",
    variants: [
      // The E-variants ("effective" parameters) are built for edge devices:
      // their per-layer embeddings stay in system RAM, so the accelerator
      // holds far less than the download suggests — E2B is 2.3B-effective
      // out of 5.1B total, E4B 4.5B out of 8B. Judging them by download size
      // declared a phone-class model too big for an 8 GB card. `residentGb`
      // carries the commonly cited on-accelerator footprints (~2–3 GB and
      // ~5 GB at this quantization); they're estimates — Ollama publishes no
      // runtime memory numbers to pin them against.
      { tag: "gemma4:e2b", label: "E2B", sizeGb: 7.2, residentGb: 2.5 },
      { tag: "gemma4:e4b", label: "E4B", sizeGb: 7.6, residentGb: 5 },
      { tag: "gemma4:12b", label: "12B", sizeGb: 7.6 },
      { tag: "gemma4:26b", label: "26B (MoE)", sizeGb: 19, moe: true },
      { tag: "gemma4:31b", label: "31B", sizeGb: 20 },
    ],
  },
  {
    family: "Qwen 3.5",
    url: "https://ollama.com/library/qwen3.5",
    variants: [
      { tag: "qwen3.5:0.8b", label: "0.8B", sizeGb: 1 },
      { tag: "qwen3.5:2b", label: "2B", sizeGb: 2.7 },
      { tag: "qwen3.5:4b", label: "4B", sizeGb: 3.4 },
      { tag: "qwen3.5:9b", label: "9B", sizeGb: 6.6 },
      { tag: "qwen3.5:27b", label: "27B", sizeGb: 17 },
      { tag: "qwen3.5:35b", label: "35B (MoE)", sizeGb: 24, moe: true },
      { tag: "qwen3.5:122b", label: "122B (MoE)", sizeGb: 81, moe: true },
    ],
  },
  {
    family: "Qwen 3.6",
    url: "https://ollama.com/library/qwen3.6",
    variants: [
      { tag: "qwen3.6:27b", label: "27B", sizeGb: 18 },
      { tag: "qwen3.6:35b", label: "35B (MoE)", sizeGb: 23, moe: true },
    ],
  },
  {
    family: "Qwen 3.8",
    url: "https://ollama.com/library/qwen3.8",
    variants: [{ tag: "qwen3.8:27b", label: "27B", sizeGb: 18 }],
  },
  {
    family: "Nemotron 3.5 Lightning",
    url: "https://ollama.com/library/nemotron-3.5-lightning",
    // NVIDIA's 30B MoE with 3B active per token, pitched at always-on agents
    // on consumer hardware. All 30B of weights still have to be held (MoE
    // cuts work per token, not residency), but with only 3B active the
    // GPU/RAM split it lands in on most machines stays fast — which is
    // exactly what the `moe` flag tells the classifier.
    variants: [
      { tag: "nemotron-3.5-lightning:30b", label: "30B (MoE)", sizeGb: 25, moe: true },
    ],
  },
  {
    family: "Muse Glimmer",
    url: "https://ollama.com/library/muse-glimmer",
    variants: [{ tag: "muse-glimmer:30b", label: "30B", sizeGb: 18 }],
  },
];

type OllamaProbe =
  | { kind: "probing" }
  | { kind: "down"; error: string }
  | { kind: "up"; models: ModelInfo[] };

/** How often to silently re-probe while Ollama is unreachable. The expected
 *  journey out of that state is "leave, install Ollama, come back", so the
 *  panel has to heal itself — a user who never finds the Recheck button would
 *  otherwise sit in front of a warning that is no longer true. */
const REPROBE_MS = 3000;

export function OllamaPath({
  onProvisioned,
  onUnprovisioned,
}: {
  onProvisioned: () => void;
  onUnprovisioned: () => void;
}) {
  const baseUrl = useOllamaBaseUrl();
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);
  const pinnedModel = useSettingsStore((s) => s.default_model);
  const refreshModels = useModelsStore((s) => s.refresh);
  const { host, gpuName } = useHostCapacity();

  const [probe, setProbe] = useState<OllamaProbe>({ kind: "probing" });
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState(baseUrl);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // Guards the background poll against stacking probes when a connect attempt
  // takes longer than the poll interval.
  const probing = useRef(false);

  const runProbe = async (opts?: { quiet?: boolean }) => {
    if (probing.current) return;
    probing.current = true;
    // A background poll must not flip the panel back to "Looking for…" every
    // few seconds — the user would watch it strobe between two states.
    if (!opts?.quiet) setProbe({ kind: "probing" });
    try {
      const installed = await providerModels(OLLAMA_ID);
      // Without the ones that can't chat: Ollama lists the newest first, so
      // an embedding model pulled last became the default, and the first
      // send failed. Its listing doesn't say which they are.
      const { loadModelDefaults } = useModelsStore.getState();
      await Promise.all(installed.map((m) => loadModelDefaults(m.id, OLLAMA_ID)));
      const caps = useModelsStore.getState().modelCapabilities;
      const list = installed.filter((m) => !isEmbeddingModel(m.id, caps[m.id]));
      setProbe({ kind: "up", models: list });
      if (list.length > 0) {
        // Pre-existing models — pin the first as the default so Continue is
        // live immediately. Unlike before, the pick is *shown* in a picker
        // below, so it's a visible default rather than a silent one.
        //
        // Only when nothing usable is pinned yet, though: that picker writes
        // this same setting, and the probe re-runs on every remount of this
        // path (toggling the provider switch away and back, saving a base URL,
        // leaving and re-entering the step). Pinning unconditionally stamped
        // the user's explicit choice back to `list[0]` each time. Nor over
        // another provider's default: a model verified on the OpenAI tab
        // stays the default when the user merely looks at this one — the
        // picker below shows nothing picked, and picking is explicit.
        const settings = useSettingsStore.getState();
        const alreadyPinned =
          settings.default_provider === "ollama"
            ? list.some(
                (m) => fullOllamaTag(m.id) === fullOllamaTag(settings.default_model ?? ""),
              )
            : !!settings.default_model;
        if (!alreadyPinned) await setProviderDefault("ollama", list[0].id);
        await refreshModels();
        onProvisioned();
      } else if (
        !Object.values(useModelsStore.getState().runs).some(
          (r) => r.kind === "pull" && r.finished === null,
        )
      ) {
        // Nothing installed and nothing downloading: the pull that unlocked
        // Continue failed or was cancelled, and Continue led on to "You're
        // all set" with no model to chat with.
        onUnprovisioned();
      }
    } catch (e) {
      setProbe({
        kind: "down",
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      probing.current = false;
    }
  };

  useEffect(() => {
    void runProbe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseUrl]);

  // Self-healing poll while unreachable. Torn down as soon as the probe
  // succeeds (or the user edits the URL, which re-runs the effect above).
  useEffect(() => {
    if (probe.kind !== "down") return;
    const id = window.setInterval(() => void runProbe({ quiet: true }), REPROBE_MS);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probe.kind, baseUrl]);

  // A download already running is reason enough to continue — that's the whole
  // point of letting the wizard proceed while it finishes. This step remounts
  // unprovisioned whenever the user comes back to it, and mid-pull the probe
  // sees an empty model list, so without this Continue stayed dead for the rest
  // of the download and clicking Pull again just hit `startPull`'s dedup guard.
  // When the last pull ends, re-probe so the model list and the picker catch up
  // in place.
  const livePullCount = useLivePulls().length;
  const hadLivePull = useRef(livePullCount > 0);
  useEffect(() => {
    const justFinished = hadLivePull.current && livePullCount === 0;
    hadLivePull.current = livePullCount > 0;
    if (livePullCount > 0) onProvisioned();
    else if (justFinished) void runProbe({ quiet: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePullCount]);

  const handleUrlSave = async () => {
    const next = urlDraft.trim();
    const problem = baseUrlProblem(next);
    setUrlError(problem);
    if (problem) return;
    const ollama = connectionOf(OLLAMA_ID);
    try {
      await useProvidersStore
        .getState()
        .save({ id: OLLAMA_ID, name: ollama?.name ?? "Ollama", base_url: next, enabled: ollama?.enabled ?? true });
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't save the address",
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    setEditingUrl(false);
    // Probe will re-fire via the baseUrl effect.
  };

  const handleStartOllama = async () => {
    setStarting(true);
    setStartError(null);
    try {
      await ollamaStart(baseUrl);
      await runProbe();
    } catch (e) {
      // Typically "couldn't find the ollama binary" — which is exactly the
      // signal that distinguishes "installed but not running" from "not
      // installed", so it's worth showing verbatim.
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Status panel */}
      {probe.kind === "probing" ? (
        <StatusPanel tone="neutral" icon={<Loader2 className="h-4 w-4 animate-spin" />}>
          Looking for a running Ollama instance at{" "}
          <span className="font-mono">{baseUrl}</span>…
        </StatusPanel>
      ) : probe.kind === "down" ? (
        <StatusPanel
          tone="warn"
          icon={<AlertCircle className="h-4 w-4" />}
          title="Ollama isn't reachable"
        >
          <p>
            Nothing is answering at <span className="font-mono">{baseUrl}</span>.
            If Ollama is already installed, Loach can start it for you.
            Otherwise install it first — it starts on its own once installed.
          </p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={starting}
              onClick={() => void handleStartOllama()}
              className="gap-1.5"
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {starting ? "Starting…" : "Start Ollama"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void openExternal("https://ollama.com/download")}
              className="gap-1.5"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Download Ollama
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setEditingUrl((v) => !v)}
            >
              Change URL
            </Button>
          </div>
          {startError && (
            <p className="mt-2 flex items-start gap-1.5 text-xs text-destructive">
              <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
              {startError}
            </p>
          )}
          <p className="mt-2 flex items-center gap-1.5 text-xs text-foreground/45">
            <RefreshCw className="h-3 w-3 animate-spin [animation-duration:3s]" />
            Rechecking automatically — this panel updates itself when Ollama
            comes up.
          </p>
        </StatusPanel>
      ) : probe.models.length > 0 ? (
        <StatusPanel
          tone="ok"
          icon={<Check className="h-4 w-4" />}
          title="Found a running Ollama instance"
        >
          {probe.models.length === 1
            ? "1 model installed and ready to use."
            : `${probe.models.length} models installed and ready to use.`}
        </StatusPanel>
      ) : (
        <StatusPanel
          tone="neutral"
          icon={<Server className="h-4 w-4" />}
          title="Ollama is running, no models yet"
        >
          Pick one from the list below or pull a custom tag from Ollama
          library.
        </StatusPanel>
      )}

      {editingUrl && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleUrlSave();
          }}
          className="rounded-xl border border-foreground/10 bg-foreground/[0.02] p-3"
        >
          <Label htmlFor="onboarding-ollama-url">Ollama base URL</Label>
          <div className="mt-1.5 flex gap-2">
            <Input
              id="onboarding-ollama-url"
              value={urlDraft}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                setUrlError(null);
              }}
              placeholder="http://localhost:11434"
              className="h-9"
            />
            <Button size="sm" type="submit">
              Save
            </Button>
          </div>
          {urlError && (
            <p role="alert" className="mt-1.5 text-xs text-destructive">
              {urlError}
            </p>
          )}
        </form>
      )}

      {/* Models already installed — let the user choose which one this
          install defaults to instead of silently taking the first. */}
      {probe.kind === "up" && probe.models.length > 0 && (
        <OnboardingDefaultPicker
          models={probe.models}
          value={pinnedModel}
          onSelect={(id) => void setProviderDefault("ollama", id)}
          hint="Used for new chats. Change it any time from the model dropdown."
        />
      )}

      {/* Catalog only when we know Ollama is up but empty (or after the
          user has clicked Recheck successfully). When models already
          exist we hide the catalog — the picker above is enough; if
          they want more they can pull from the Models page later. */}
      {probe.kind === "up" && probe.models.length === 0 && (
        <ModelCatalog provider={OLLAMA_ID} families={OLLAMA_CATALOG} host={host} gpuName={gpuName} onPulled={onProvisioned} />
      )}
    </div>
  );
}

