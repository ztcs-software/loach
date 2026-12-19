import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  CircleDot,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  Loader2,
  Play,
  Plug2,
  RefreshCw,
  Server,
  Sparkles,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSettingsStore } from "@/stores/settingsStore";
import { useModelsStore, type AdminProgress } from "@/stores/modelsStore";
import { useOnboardingStore } from "@/stores/onboardingStore";
import {
  openExternal,
  ollamaStart,
  providerModels,
  providerTest,
  systemInfo,
} from "@/lib/tauri";
import { OPENAI_BASE_URL } from "@/lib/providerPresets";
import { connectionOf, useOllamaBaseUrl, useProvidersStore } from "@/stores/providersStore";
import { useToastStore } from "@/stores/toastStore";
import {
  bytesToGb,
  capacityBasis,
  classifyFit,
  formatGb,
  fullOllamaTag,
  rankChatModels,
  recommendVariant,
  type FitVerdict,
  type HostCapacity,
  type SizedVariant,
} from "@/lib/modelChoice";
import { pullPercent, useLivePulls } from "@/lib/usePullRuns";
import { PullProgress } from "@/components/PullProgress";
import { OLLAMA_ID, type ModelInfo, type ProviderId } from "@/types";
import { cn, prefersReducedMotion } from "@/lib/utils";
import { StepShell } from "./StepShell";

/**
 * Provider configuration — the only step the user can't skip past
 * without consequence. Two flows live here side by side:
 *
 *   - Ollama: probe `/api/tags`. If the daemon already lists models we show
 *     them in a default-model picker and unblock Continue. If it's running
 *     but empty we size the recommended catalog against the machine's GPU
 *     (falling back to RAM when there isn't one) and lead with one suggestion. If it isn't answering at all we offer to
 *     start it, and keep re-probing in the background so a user who leaves to
 *     install Ollama comes back to a green panel instead of a stale warning.
 *     Pulls run inline and the user can keep onboarding while one finishes —
 *     `PullStrip` (in StepShell) follows the download through the rest of the
 *     wizard, and `ModelDownloadBanner` takes over in the chat.
 *
 *   - OpenAI API: base URL + optional key (local servers like LM Studio
 *     accept keyless requests). Saving runs `openai_list_models` as
 *     a connectivity probe; a 401 / network error blocks Continue and
 *     surfaces inline. The returned catalog feeds the same default-model
 *     picker.
 *
 * The X behaviour (`onCloseRequest`) bubbles up to the controller so
 * it can show the "Skip setup?" confirmation; the local state stays
 * intact in case the user cancels the dismiss.
 */

type Phase = "choose" | "ollama" | "openai";

/** `SizedVariant` (download / resident / MoE semantics documented there)
 *  plus what the rows need to render and pull. */
interface CatalogVariant extends SizedVariant {
  tag: string;
  label: string;
}

// Recommended Ollama catalog. Sizes are rough disk-footprint estimates so
// users can budget; exact bytes come back during the pull stream.
//
// Parameter sizes only: a family's quantization and format tags (q4_K_M, q8_0,
// bf16, mlx, mxfp8, nvfp4, …) are deliberately left out. Several families ship
// a single parameter size and a dozen quant variants of it, and listing those
// would rebuild exactly the wall of near-identical options this step exists to
// spare a newcomer — a one-variant family here is complete, not truncated.
// The custom-tag field below covers anyone who wants a specific quant.
const OLLAMA_CATALOG: {
  family: string;
  url: string;
  variants: CatalogVariant[];
}[] = [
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

const ALL_VARIANTS: CatalogVariant[] = OLLAMA_CATALOG.flatMap((f) => f.variants);

/** Read the host's RAM / VRAM / free disk once per mount. Null while in flight,
 *  and stays null outside the Tauri shell or if the probe fails — every
 *  consumer treats that as "no fit hints", never as "zero RAM". `gpuName` is
 *  display-only, so it rides alongside rather than inside `HostCapacity`
 *  (which the pure sizing helpers own). */
function useHostCapacity(): { host: HostCapacity | null; gpuName: string | null } {
  const [host, setHost] = useState<HostCapacity | null>(null);
  const [gpuName, setGpuName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void systemInfo()
      .then((info) => {
        if (cancelled || !info) return;
        setHost({
          totalRamBytes: info.total_ram_bytes,
          freeDiskBytes: info.free_disk_bytes,
          vramBytes: info.vram_bytes,
        });
        setGpuName(info.gpu_name);
      })
      .catch(() => {
        /* No hardware hints — the catalog still works unaided. */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { host, gpuName };
}

export function ProviderStep({
  onClose,
}: {
  onClose: () => void;
}) {
  const goNext = useOnboardingStore((s) => s.goNext);
  const goBack = useOnboardingStore((s) => s.goBack);

  const [phase, setPhase] = useState<Phase>("choose");
  // Tracks whether the user has done enough on the chosen path to advance.
  // Ollama: at least one model present (whether pre-existing, just pulled,
  // or pull in flight). OpenAI: key validated.
  const [provisioned, setProvisioned] = useState(false);

  return (
    <StepShell
      step="provider"
      title="Pick a provider"
      subtitle="Loach can run local models through Ollama or talk to any OpenAI-compatible API."
      primaryLabel="Continue"
      primaryDisabled={!provisioned}
      // Say why Continue is dead instead of leaving a greyed-out mystery.
      // Phrased around the unlock condition (not a specific action) so it
      // stays true whether Ollama is down or merely empty. The ✕ route
      // through "Skip setup?" stays available on every branch.
      primaryHint={
        phase === "ollama"
          ? "Continue unlocks once Ollama has a model — or close (✕) to finish setup later."
          : phase === "openai"
            ? "Continue unlocks once the connection is verified — or close (✕) to finish setup later."
            : "Pick a provider to continue — or close (✕) to finish setup later."
      }
      onPrimary={goNext}
      canGoBack={phase === "choose"}
      onBack={goBack}
      onClose={onClose}
    >
      {phase === "choose" ? (
        <ProviderChoice
          onPick={(p) => {
            setPhase(p === "ollama" ? "ollama" : "openai");
          }}
        />
      ) : (
        <div className="space-y-4">
          <ProviderSwitch
            value={phase}
            onChange={(p) => {
              if (p === phase) return;
              setProvisioned(false);
              setPhase(p);
            }}
          />
          {phase === "ollama" ? (
            <OllamaPath
              onProvisioned={() => setProvisioned(true)}
              onUnprovisioned={() => setProvisioned(false)}
            />
          ) : (
            <OpenAIPath
              onProvisioned={() => setProvisioned(true)}
              onUnprovisioned={() => setProvisioned(false)}
            />
          )}
        </div>
      )}
    </StepShell>
  );
}

/* ───────────────────────── choose card row ───────────────────────── */

function ProviderChoice({ onPick }: { onPick: (p: ProviderId) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <ProviderCard
        title="Ollama"
        tagline="Local · private · free"
        description="Run models on this machine. Requires the free Ollama app — the next step helps you set it up."
        icon={<HardDrive className="h-5 w-5" />}
        recommended
        onClick={() => onPick("ollama")}
      />
      <ProviderCard
        title="OpenAI API"
        tagline="Cloud or local server"
        description="Use a cloud API or local server — anything OpenAI-compatible works."
        icon={<Plug2 className="h-5 w-5" />}
        onClick={() => onPick("openai")}
      />
    </div>
  );
}

function ProviderCard({
  title,
  tagline,
  description,
  icon,
  recommended,
  onClick,
}: {
  title: string;
  tagline: string;
  description: string;
  icon: React.ReactNode;
  recommended?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group relative flex flex-col items-start gap-2 rounded-2xl border-2 border-foreground/10 p-4 text-left transition-all",
        "hover:border-primary/40 hover:bg-foreground/[0.02] hover:-translate-y-0.5",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
      )}
    >
      {recommended && (
        <span className="absolute right-3 top-3 rounded-full bg-primary/15 px-2 py-0.5 text-2xs font-medium uppercase tracking-wider text-primary">
          Recommended
        </span>
      )}
      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-foreground/[0.05] text-foreground/80 group-hover:bg-primary/10 group-hover:text-primary transition-colors">
        {icon}
      </span>
      <div>
        <h3 className="text-md font-semibold">{title}</h3>
        <p className="text-2xs uppercase tracking-wider text-foreground/45">
          {tagline}
        </p>
      </div>
      <p className="text-[13px] leading-relaxed text-foreground/60">
        {description}
      </p>
    </button>
  );
}

/* ───────────────────────── Ollama path ───────────────────────── */

type OllamaProbe =
  | { kind: "probing" }
  | { kind: "down"; error: string }
  | { kind: "up"; models: ModelInfo[] };

/** How often to silently re-probe while Ollama is unreachable. The expected
 *  journey out of that state is "leave, install Ollama, come back", so the
 *  panel has to heal itself — a user who never finds the Recheck button would
 *  otherwise sit in front of a warning that is no longer true. */
const REPROBE_MS = 3000;

function OllamaPath({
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
      const list = await providerModels(OLLAMA_ID);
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
    if (!next) return;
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
        <div className="rounded-xl border border-foreground/10 bg-foreground/[0.02] p-3">
          <Label htmlFor="onboarding-ollama-url">Ollama base URL</Label>
          <div className="mt-1.5 flex gap-2">
            <Input
              id="onboarding-ollama-url"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="http://localhost:11434"
              className="h-9"
            />
            <Button size="sm" onClick={() => void handleUrlSave()}>
              Save
            </Button>
          </div>
        </div>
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
        <ModelCatalog host={host} gpuName={gpuName} onPulled={onProvisioned} />
      )}
    </div>
  );
}

function StatusPanel({
  tone,
  icon,
  title,
  children,
}: {
  tone: "ok" | "warn" | "neutral";
  icon: React.ReactNode;
  title?: string;
  children: React.ReactNode;
}) {
  // The tone colour is inherited by the leading icon (the body below sets
  // its own `text-foreground/85`). Light/dark pair rather than the bare
  // bright tone: on the light theme these washes are near-white, where
  // emerald-300 / amber-300 land around 1.3:1.
  const palette =
    tone === "ok"
      ? "border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-800 dark:text-emerald-300"
      : tone === "warn"
        ? "border-amber-500/30 bg-amber-500/[0.06] text-amber-800 dark:text-amber-300"
        : "border-foreground/10 bg-foreground/[0.03] text-foreground/75";
  return (
    <div className={cn("rounded-xl border p-3.5 text-[13px] leading-relaxed", palette)}>
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div className="min-w-0 flex-1 text-foreground/85">
          {title && <p className="mb-0.5 font-medium text-foreground">{title}</p>}
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * Provider selector shown once a path is open. Replaces the old
 * "Pick a different provider" back-chip, which could say only that *a*
 * choice had been made — never which one. The big choice cards unmount as
 * soon as a provider is picked, so this row is the only place the current
 * selection can be represented: it shows both options, marks the active
 * one visually and via `aria-pressed`, and switches in one click instead
 * of back-then-repick.
 *
 * Toggle buttons rather than `role="radio"` on purpose: a radiogroup owes
 * the user arrow-key roving focus, and two plain `aria-pressed` buttons
 * announce their state just as clearly without that keyboard debt.
 */
function ProviderSwitch({
  value,
  onChange,
}: {
  value: Exclude<Phase, "choose">;
  onChange: (p: Exclude<Phase, "choose">) => void;
}) {
  const options = [
    { id: "ollama" as const, label: "Ollama", icon: <HardDrive className="h-3.5 w-3.5" /> },
    { id: "openai" as const, label: "OpenAI API", icon: <Plug2 className="h-3.5 w-3.5" /> },
  ];
  return (
    <div className="flex items-center gap-2">
      <span id="provider-switch-label" className="text-xs text-foreground/50">
        Provider
      </span>
      <div
        role="group"
        aria-labelledby="provider-switch-label"
        className="inline-flex gap-1 rounded-full border border-foreground/[0.08] bg-foreground/[0.03] p-0.5"
      >
        {options.map((o) => {
          const active = o.id === value;
          return (
            <button
              key={o.id}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(o.id)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                active
                  ? "bg-foreground/[0.10] text-foreground"
                  : "text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground/85",
              )}
            >
              {o.icon}
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ───────────────────────── default model picker ───────────────────────── */

/**
 * Shows — and lets the user change — which model this install will start new
 * chats with. Both provider paths used to pin `list[0]` and say nothing,
 * which on api.openai.com means the first reply can come from whatever
 * `/v1/models` happened to return first. The pick is now visible even when
 * the user accepts it unchanged.
 */
function OnboardingDefaultPicker({
  models,
  value,
  onSelect,
  hint,
}: {
  models: ModelInfo[];
  value: string;
  onSelect: (id: string) => void;
  hint: string;
}) {
  // No fallback to `models[0]`: a check on a model that isn't the default
  // says new chats will use it when they won't.
  const current = models.find((m) => m.id === value);
  return (
    <div className="rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-3">
      <Label>Default model</Label>
      <div className="mt-1.5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="w-full justify-between gap-2 font-mono text-[13px]"
            >
              <span className="truncate">{current?.label ?? current?.id ?? "Select a model"}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          {/* z-60, not the primitive's default z-50: this menu portals to
              document.body, where it lands in the same stacking context as the
              onboarding overlay (z-55). At the default it opens *behind* the
              backdrop and reads as a dead button. 60 clears the overlay while
              staying under the TitleBar (z-70), so window controls keep
              working — the same band LockScreen uses. */}
          <DropdownMenuContent
            align="start"
            className="z-[60] max-h-72 w-72 overflow-y-auto"
          >
            {models.map((m) => (
              <DropdownMenuItem
                key={m.id}
                onSelect={() => onSelect(m.id)}
                className="gap-2 font-mono text-[13px]"
              >
                <Check
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    m.id === current?.id ? "opacity-100" : "opacity-0",
                  )}
                />
                <span className="truncate">{m.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p className="mt-1.5 text-xs text-foreground/50">{hint}</p>
    </div>
  );
}

/* ───────────────────────── Ollama catalog ───────────────────────── */

/** Small coloured pill answering the only question a newcomer has per row:
 *  will this run on my machine, and how well? Labels are plain verdicts that
 *  need no tooltip to decode ("Runs well", "Runs slowly", "Too big for this
 *  machine") — the tooltip carries the numbers and mechanics for anyone who
 *  hovers. Every evaluated row gets one, the recommended row included — the
 *  pick is already singled out by the card above the list, and a special
 *  badge there hid the row's actual verdict. "Good" is stated instead of
 *  implied by absence. Solid standard fills — green (Runs well), amber
 *  (Runs OK), yellow (Runs slowly), red (Too big / disk) — with one shared
 *  dark text colour on every status pill; dark text is the only choice that
 *  stays readable on yellow, and solid fills need no per-theme variants. */
function FitBadge({ fit }: { fit: FitVerdict | null }) {
  if (!fit) return null;

  // One text colour for every status pill, carried by the shared base so a
  // future badge can't drift. Solid fills read identically in both themes.
  // A tick marks the good verdict; an exclamation marks everything below it.
  const pill =
    "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium text-black/85";
  const icon = "h-2.5 w-2.5 shrink-0";

  if (fit.insufficientDisk) {
    return (
      <span className={cn(pill, "bg-red-500")}>
        <AlertCircle className={icon} />
        Not enough disk space
      </span>
    );
  }
  if (fit.tier === "heavy") {
    return (
      <span
        title={`Needs ~${formatGb(fit.requiredGb)} of memory — more than this machine has.`}
        className={cn(pill, "bg-red-500")}
      >
        <AlertCircle className={icon} />
        Too big for this machine
      </span>
    );
  }
  if (fit.tier === "offload" && !fit.moeSplit) {
    return (
      <span
        title={`Needs ~${formatGb(fit.requiredGb)} — more than your GPU has, so part of it will run on the CPU. It works, just noticeably slower.`}
        className={cn(pill, "bg-yellow-400")}
      >
        <AlertCircle className={icon} />
        Runs slowly
      </span>
    );
  }
  if (fit.tier === "tight") {
    return (
      <span
        title="Fits, but with little memory to spare — close other heavy apps for best results."
        className={cn(pill, "bg-amber-500")}
      >
        <AlertCircle className={icon} />
        Runs OK
      </span>
    );
  }
  // Comfortable — and MoE splits, which overflow the GPU but are built to:
  // only a small share of the model works per token, so from the user's chair
  // the verdict is the same "runs well". The tooltip is where the two differ.
  return (
    <span
      title={
        fit.moeSplit
          ? "Doesn't fit on your GPU alone, but as a mixture-of-experts model only a small part runs per token — split across GPU and system RAM it stays fast."
          : "Fits this machine's memory with room to spare."
      }
      className={cn(pill, "bg-green-500")}
    >
      <Check className={icon} />
      Runs well
    </span>
  );
}

function ModelCatalog({
  host,
  gpuName,
  onPulled,
}: {
  host: HostCapacity | null;
  gpuName: string | null;
  onPulled: () => void;
}) {
  const pullModel = useModelsStore((s) => s.pullModel);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);
  const runs = useModelsStore((s) => s.runs);

  // Track which family rows are expanded. All start collapsed — the
  // recommendation card leads the step, and an auto-opened first family
  // just pushed everything else below the fold.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggle = (k: string) =>
    setExpanded((e) => ({ ...e, [k]: !e[k] }));

  // Custom tag input
  const [customTag, setCustomTag] = useState("");
  // The custom-tag card sits below the catalog and can end up under the
  // fold on short windows; the header link scrolls it into view so users
  // who arrived with a specific tag in mind can find it without hunting.
  const customTagRef = useRef<HTMLInputElement>(null);
  const jumpToCustomTag = () => {
    customTagRef.current?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
    customTagRef.current?.focus({ preventScroll: true });
  };

  // Track tags we've kicked off so we can show their progress chip even
  // after the run cleans up. Map: tag -> stream id.
  const [pulledTags, setPulledTags] = useState<Record<string, string>>({});

  const recommended = useMemo(
    () => (host ? recommendVariant(ALL_VARIANTS, host) : null),
    [host],
  );

  const startPull = async (tag: string) => {
    if (!tag.trim()) return;
    // Don't stack a second pull of the same tag on top of a live one — the
    // Retry button is reachable while the previous attempt is still running.
    const live = Object.values(useModelsStore.getState().runs).some(
      (r) =>
        r.kind === "pull" &&
        fullOllamaTag(r.target) === fullOllamaTag(tag) &&
        r.finished === null,
    );
    if (live) return;
    // Pin as default and unblock Continue immediately — the pull
    // streams in the background, and the user can keep onboarding
    // while it finishes. Progress remains visible on the Models tab
    // via the existing run-tracker; in-card progress here updates
    // live too.
    await setProviderDefault("ollama", tag);
    onPulled();
    void pullModel(tag);
    // The store generates a stream id internally, so we can't pre-bind it.
    // Instead, after a tick, find this tag's run and remember its id for
    // progress display.
    //
    // Crucially this looks for an UNFINISHED run. Failed runs are never
    // dismissed during onboarding, so plain `find` returned the first
    // (already errored) one — Retry re-bound the row to the dead run and
    // appeared to do nothing while the new pull streamed invisibly.
    window.setTimeout(() => {
      const all = useModelsStore.getState().runs;
      const match = Object.entries(all).find(
        ([, r]) => r.kind === "pull" && r.target === tag && r.finished === null,
      );
      if (match) setPulledTags((t) => ({ ...t, [tag]: match[0] }));
    }, 50);
  };

  const inFlight = useMemo(() => {
    const out: Record<string, AdminProgress> = {};
    for (const [tag, sid] of Object.entries(pulledTags)) {
      const r = runs[sid];
      if (r) out[tag] = r;
    }
    return out;
  }, [runs, pulledTags]);

  return (
    <div className="space-y-3">
      {recommended && host && (
        <RecommendationCard
          variant={recommended}
          host={host}
          gpuName={gpuName}
          run={inFlight[recommended.tag]}
          onPull={() => void startPull(recommended.tag)}
        />
      )}

      <div>
        <h3 className="text-[13px] font-medium">
          {recommended ? "Download models" : "Recommended models"}
        </h3>
        <p className="mt-0.5 text-xs text-foreground/50">
          Sizes are approximate download. Badges are based on this machine's
          GPU memory, RAM, and free disk space.
        </p>
        <button
          type="button"
          onClick={jumpToCustomTag}
          className="mt-1 text-xs text-primary underline underline-offset-2 hover:text-primary/80"
        >
          Have a specific tag in mind?
        </button>
      </div>

      <ul className="overflow-hidden rounded-xl border border-foreground/[0.08] bg-foreground/[0.015]">
        {OLLAMA_CATALOG.map((fam, idx) => {
          const open = expanded[fam.family];
          return (
            <li
              key={fam.family}
              className={cn(
                "transition-colors",
                idx > 0 && "border-t border-foreground/[0.06]",
              )}
            >
              {/* Family row is a div (not a button) because it contains an
                  inner "ollama.com" button — nesting <button> inside <button>
                  is invalid HTML and trips React's validateDOMNesting. Manual
                  role + key handler keeps the row keyboard-operable. */}
              <div
                role="button"
                tabIndex={0}
                onClick={() => toggle(fam.family)}
                onKeyDown={(e) => {
                  // The row's own keys only: Enter on the "ollama.com"
                  // button inside it toggled the row, and the link never
                  // opened.
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggle(fam.family);
                  }
                }}
                className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-foreground/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <ChevronDown
                    className={cn(
                      "h-3.5 w-3.5 shrink-0 text-foreground/45 transition-transform",
                      open ? "rotate-0" : "-rotate-90",
                    )}
                  />
                  <span className="text-[13px] font-medium">{fam.family}</span>
                  <span className="text-xs text-foreground/45">
                    {fam.variants.length}{" "}
                    {fam.variants.length === 1 ? "variant" : "variants"}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void openExternal(fam.url);
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-foreground/45 hover:bg-foreground/[0.06] hover:text-foreground"
                >
                  <ExternalLink className="h-3 w-3" />
                  ollama.com
                </button>
              </div>
              {open && (
                <div className="border-t border-foreground/[0.05] bg-background/40">
                  {/* Ordered by what actually occupies the machine (resident
                      footprint), matching the axis the fit badges judge on —
                      in download or label order the badge column reads as
                      arbitrary (an E-variant's fat download is a better fit
                      than a slimmer dense model). */}
                  {[...fam.variants]
                    .sort(
                      (a, b) =>
                        (a.residentGb ?? a.sizeGb) - (b.residentGb ?? b.sizeGb),
                    )
                    .map((v) => {
                      const run = inFlight[v.tag];
                      const fit = host ? classifyFit(v, host) : null;
                      return (
                        <VariantRow
                          key={v.tag}
                          label={v.label}
                          sizeGb={v.sizeGb}
                          residentGb={v.residentGb}
                          tag={v.tag}
                          run={run}
                          fit={fit}
                          onPull={() => void startPull(v.tag)}
                        />
                      );
                    })}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div className="rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-3">
        <Label htmlFor="onboarding-custom-tag">Pull a custom tag</Label>
        <p className="mt-1 text-xs text-foreground/50">
          Any tag from{" "}
          <button
            type="button"
            onClick={() => void openExternal("https://ollama.com/library")}
            className="text-foreground/70 underline-offset-2 hover:underline"
          >
            ollama.com/library
          </button>
          . Example: <span className="font-mono">granite4.2:8b</span>.
        </p>
        <div className="mt-2 flex gap-2">
          <Input
            id="onboarding-custom-tag"
            ref={customTagRef}
            value={customTag}
            onChange={(e) => setCustomTag(e.target.value)}
            placeholder="model:tag"
            className="h-9 font-mono text-[13px]"
          />
          <Button
            size="sm"
            disabled={!customTag.trim()}
            onClick={() => void startPull(customTag.trim())}
            className="gap-1.5"
          >
            <Download className="h-3.5 w-3.5" />
            Pull
          </Button>
        </div>
        {customTag && inFlight[customTag.trim()] && (
          <div className="mt-2">
            <ProgressBar run={inFlight[customTag.trim()]} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The one suggestion the step leads with. A newcomer's real question is "what
 * should I pick for this machine?", which a list of seventeen tags and their
 * disk sizes doesn't answer — so we answer it directly and keep the full
 * catalog underneath as the escape hatch.
 */
function RecommendationCard({
  variant,
  host,
  gpuName,
  run,
  onPull,
}: {
  variant: CatalogVariant;
  host: HostCapacity;
  gpuName: string | null;
  run: AdminProgress | undefined;
  onPull: () => void;
}) {
  const fit = classifyFit(variant, host);
  const basis = capacityBasis(host);
  const diskGb = host.freeDiskBytes === null ? null : bytesToGb(host.freeDiskBytes);
  const downloading = run && !run.finished;
  const done = run?.finished === "ok";

  return (
    <div className="rounded-xl border border-primary/25 bg-primary/[0.05] p-3.5">
      <div className="flex items-center gap-1.5 eyebrow text-primary">
        <Sparkles className="h-3 w-3" />
        Recommended for this machine
      </div>
      <div className="mt-2 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-sm font-medium">{variant.tag}</p>
          <p className="mt-0.5 text-xs text-foreground/60">
            ~{formatGb(variant.sizeGb)} download ·{" "}
            {variant.residentGb !== undefined && `~${formatGb(variant.residentGb)} in memory · `}
            {fit.tier === "comfortable"
              ? basis.kind === "vram"
                ? "fits entirely on your GPU"
                : "runs comfortably alongside your other apps"
              : fit.tier === "tight"
                ? "the smallest we list — expect it to be tight here"
                : fit.tier === "offload"
                  ? "the smallest we list — part of it will still run on the CPU"
                  : "larger than this machine can hold, but the smallest we list"}
          </p>
        </div>
        {done ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-1 text-2xs text-emerald-800 dark:text-emerald-300">
            <Check className="h-3 w-3" />
            Ready
          </span>
        ) : downloading ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-foreground/55">
            <Loader2 className="h-3 w-3 animate-spin" />
            {fmtPct(run!)}
          </span>
        ) : (
          <Button
            size="sm"
            disabled={fit.insufficientDisk}
            onClick={onPull}
            className="shrink-0 gap-1.5"
          >
            <Download className="h-3.5 w-3.5" />
            Pull this one
          </Button>
        )}
      </div>
      {run && (
        <div className="mt-2">
          <ProgressBar run={run} />
        </div>
      )}
      {/* Name the constraint actually used. Showing a RAM figure to someone
          with a discrete GPU describes the wrong bottleneck — VRAM is what
          decides whether the model runs on the card or spills to the CPU. */}
      <p className="mt-2 text-xs text-foreground/45">
        Based on {formatGb(basis.totalGb)}{" "}
        {basis.kind === "vram" ? `VRAM${gpuName ? ` · ${gpuName}` : ""}` : "RAM"}
        {diskGb !== null && ` · ${formatGb(diskGb)} free on disk`}
        {fit.insufficientDisk && " — not enough free space for this download"}
      </p>
    </div>
  );
}

function VariantRow({
  label,
  sizeGb,
  residentGb,
  tag,
  run,
  fit,
  onPull,
}: {
  label: string;
  sizeGb: number;
  /** What it holds in memory, when that's far less than the download (the
   *  edge models) — the download alone made E2B look as heavy as a 12B. */
  residentGb?: number;
  tag: string;
  run: AdminProgress | undefined;
  fit: FitVerdict | null;
  onPull: () => void;
}) {
  const downloading = run && !run.finished;
  const done = run?.finished === "ok";
  const failed = run?.finished === "error";

  return (
    <div className="flex items-center gap-3 px-3.5 py-2 text-[13px]">
      <CircleDot className="h-3 w-3 text-foreground/30" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{label}</span>
          <span className="text-xs text-foreground/45">
            ~{formatGb(sizeGb)}
            {residentGb !== undefined && ` download · ~${formatGb(residentGb)} in memory`}
          </span>
          <FitBadge fit={fit} />
        </div>
        <p className="font-mono text-xs text-foreground/40">{tag}</p>
        {run && (
          <div className="mt-1.5">
            <ProgressBar run={run} />
          </div>
        )}
      </div>
      {done ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-2xs text-emerald-800 dark:text-emerald-300">
          <Check className="h-3 w-3" />
          Ready
        </span>
      ) : failed ? (
        <Button size="sm" variant="outline" onClick={onPull} className="gap-1.5">
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </Button>
      ) : downloading ? (
        <span className="inline-flex items-center gap-1 text-xs text-foreground/55">
          <Loader2 className="h-3 w-3 animate-spin" />
          {fmtPct(run!)}
        </span>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={fit?.insufficientDisk}
          title={fit?.insufficientDisk ? "Not enough free disk space for this download" : undefined}
          onClick={onPull}
          className="gap-1.5"
        >
          <Download className="h-3.5 w-3.5" />
          Pull
        </Button>
      )}
    </div>
  );
}

function ProgressBar({ run }: { run: AdminProgress }) {
  if (run.finished === "error") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-destructive">
        <XCircle className="h-3 w-3" />
        {run.error ?? "Pull failed"}
      </p>
    );
  }
  const pct = pullPercent(run);
  return (
    <div>
      <PullProgress run={run} />
      <p className="mt-1 text-xs text-foreground/45">
        {run.status}
        {pct !== null && ` · ${pct}%`}
      </p>
    </div>
  );
}

function fmtPct(run: AdminProgress) {
  const pct = pullPercent(run);
  return pct === null ? "starting…" : `${pct}%`;
}

/* ───────────────────────── OpenAI path ───────────────────────── */

/** The connection the OpenAI path sets up: 1.8's one OpenAI-compatible
 *  provider, kept under its id. */
const OPENAI_ID = "openai";

/** Point the `openai` connection at `url`, adding it (from the OpenAI
 *  preset, which gives it that id) if it was removed. */
async function saveOpenAIConnection(url: string): Promise<void> {
  const c = connectionOf(OPENAI_ID);
  await useProvidersStore.getState().save(
    c
      ? { id: c.id, name: c.name, base_url: url, enabled: true }
      : { kind: "openai", preset: "openai", name: "OpenAI", base_url: url, enabled: true },
  );
}

/** A reachable endpoint with nothing to chat with — LM Studio with no model
 *  loaded answers `{"data":[]}`. "You're ready to chat" there ended the wizard
 *  with no model. */
const NO_OPENAI_MODELS = "Connected, but this server lists no models — load one, then verify again.";

function OpenAIPath({
  onProvisioned,
  onUnprovisioned,
}: {
  onProvisioned: () => void;
  onUnprovisioned: () => void;
}) {
  // The `openai` connection — the one this path has always set up.
  const baseUrl = useProvidersStore(
    (s) => s.connections.find((c) => c.id === OPENAI_ID)?.base_url ?? OPENAI_BASE_URL,
  );
  const keySet = useProvidersStore((s) => !!s.keySet[OPENAI_ID]);
  const pinnedModel = useSettingsStore((s) => s.default_model);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);
  const refreshModels = useModelsStore((s) => s.refresh);

  const [urlDraft, setUrlDraft] = useState(baseUrl);
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A stored key isn't a verified one — it may have been revoked since — so
  // this waits for a probe to succeed: the one below, or Verify & save.
  const [verified, setVerified] = useState(false);
  /** Models the verified endpoint returned, ranked so a chat model leads.
   *  Feeds the default-model picker below. */
  const [catalog, setCatalog] = useState<ModelInfo[]>([]);
  // Set once Verify & save starts: its result is the one that counts.
  const superseded = useRef(false);

  // If a key is already stored (the user set it, advanced, then navigated
  // back), the parent's `provisioned` flag has reset. Re-check that key
  // and mark provisioned once it answers, so Continue re-enables without
  // forcing a full re-type. Snapshot the flag at MOUNT rather than
  // subscribing to it: `setKey` flips `keySet` true partway through a save,
  // so a live subscription would fire mid-save and enable Continue before
  // the rest of the save has landed.
  const keySetAtMount = useRef(!!useProvidersStore.getState().keySet[OPENAI_ID]);
  useEffect(() => {
    if (!keySetAtMount.current) return;
    // The probe also re-loads the catalog. `catalog` is otherwise only
    // filled by `handleSave`, so a user returning to this step with a key
    // already verified got no default-model picker at all — nothing to
    // change the pick with, and no indication of what the pick even was.
    //
    // Genuinely mount-only: `onProvisioned` used to be the dependency, but the
    // parent passes it as an inline arrow, so this effect's own
    // `onProvisioned()` call flipped parent state, re-rendered it, produced a
    // fresh arrow and re-ran the effect — a second, redundant `/v1/models`
    // request on every entry to this path. Reading `baseUrl` from the mount
    // closure is deliberate for the same reason the key snapshot above is.
    void providerTest({ id: OPENAI_ID, kind: "openai", base_url: baseUrl })
      .then((list) => {
        if (superseded.current) return;
        const ranked = rankChatModels(list);
        setCatalog(ranked);
        if (ranked.length === 0) {
          setError(NO_OPENAI_MODELS);
          return;
        }
        setVerified(true);
        onProvisioned();
      })
      .catch((e) => {
        if (superseded.current) return;
        setError(
          `${e instanceof Error ? e.message : String(e)}. The stored key didn't work — double-check it and the base URL.`,
        );
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSave = async () => {
    superseded.current = true;
    setError(null);
    setBusy(true);
    // A blank key is a supported path, not a validation error: local
    // OpenAI-compatible servers (LM Studio, vLLM, llama.cpp) accept keyless
    // requests, and the Rust side already omits the Authorization header
    // when no key is stored.
    const newKey = key.trim();
    const url = urlDraft.trim() || baseUrl;
    try {
      // Probe — a key that isn't valid will surface here as a 401. A typed
      // key is checked as typed, before anything is saved: a failed check
      // then leaves the stored URL and key — possibly a working pair, which
      // the parent's `provisioned` flag still vouches for — as they were.
      // Nothing typed probes with the stored key while the URL is still the
      // stored one (the backend never sends it elsewhere): usually nothing,
      // the keyless local-server case, or a stored key re-verified without a
      // re-type.
      const list = await providerTest({
        id: OPENAI_ID,
        kind: "openai",
        base_url: url,
        api_key: newKey || undefined,
      });
      if (url !== baseUrl || !connectionOf(OPENAI_ID)) await saveOpenAIConnection(url);
      if (newKey) {
        try {
          await useProvidersStore.getState().setKey(OPENAI_ID, newKey);
        } catch (e) {
          // The key just worked: it's the OS credential store that refused
          // it (no Secret Service running, say) — not the key, nor the URL.
          setError(
            `Couldn't store the key in the OS credential manager: ${e instanceof Error ? e.message : String(e)}`,
          );
          setVerified(false);
          return;
        }
      }
      const ranked = rankChatModels(list);
      setCatalog(ranked);
      if (ranked.length === 0) {
        setKey("");
        setVerified(false);
        setError(NO_OPENAI_MODELS);
        onUnprovisioned();
        return;
      }
      // Pin the best chat candidate rather than whatever `/v1/models`
      // listed first — on api.openai.com that's frequently an embedding
      // or audio model. The picker below shows the result either way.
      // Not over a pick from that picker, though, as OllamaPath doesn't:
      // re-verifying (after fixing the key, say) stamped it back to the top.
      const settings = useSettingsStore.getState();
      const alreadyPinned =
        settings.default_provider === "openai" && ranked.some((m) => m.id === settings.default_model);
      if (!alreadyPinned) await setProviderDefault("openai", ranked[0].id);
      await refreshModels();
      setVerified(true);
      setKey("");
      onProvisioned();
    } catch (e) {
      // Only tell the user to check a key that exists to be checked.
      const hint =
        newKey || keySet
          ? "Double-check the key and base URL."
          : "Double-check the base URL.";
      setError(
        e instanceof Error
          ? `${e.message}. ${hint}`
          : "Couldn't reach the endpoint.",
      );
      setVerified(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-4 space-y-4">
        <div>
          <Label htmlFor="onboarding-openai-url">Base URL</Label>
          <Input
            id="onboarding-openai-url"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://api.openai.com/v1"
            className="mt-1.5 h-9"
          />
          <p className="mt-1 text-xs text-foreground/50">
            Override to use vLLM, LM Studio, LiteLLM, or any
            OpenAI-compatible proxy.
          </p>
        </div>

        <div>
          <Label htmlFor="onboarding-openai-key">API key</Label>
          <div className="mt-1.5 flex gap-2">
            <div className="relative flex-1">
              <Input
                id="onboarding-openai-key"
                type={showKey ? "text" : "password"}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={keySet ? "•••••••• (stored)" : "sk-…"}
                className="h-9 pr-9 font-mono text-[13px]"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-7 w-7 items-center justify-center rounded-md text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground"
                aria-label={showKey ? "Hide key" : "Show key"}
              >
                {showKey ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void handleSave()}
              className="gap-1.5"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                // Arrow (not Check) before the click — Check would read as
                // "already verified". The success state below the input
                // owns the check-mark once the probe returns.
                <ArrowRight className="h-3.5 w-3.5" />
              )}
              {busy ? "Verifying" : "Verify & save"}
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-foreground/50">
            Local servers like LM Studio usually need no key — leave it blank.
            Keys are stored in your OS credential manager, never written to
            disk in plain text.{" "}
            <button
              type="button"
              onClick={() =>
                void openExternal("https://platform.openai.com/api-keys")
              }
              className="text-foreground/65 underline-offset-2 hover:text-foreground hover:underline"
            >
              Create an API key →
            </button>
          </p>
        </div>

        {error && (
          <p className="flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </p>
        )}

        {verified && !error && (
          <p className="flex items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-[13px] text-emerald-800 dark:text-emerald-300">
            <Check className="h-3.5 w-3.5" />
            Connection verified — you're ready to chat.
          </p>
        )}
        {keySet && !verified && !error && (
          <p className="flex items-center gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-3 py-2 text-[13px] text-foreground/65">
            <KeyRound className="h-3.5 w-3.5" />
            Key stored — not verified yet.
          </p>
        )}
      </div>

      {catalog.length > 0 && (
        <OnboardingDefaultPicker
          models={catalog}
          value={pinnedModel}
          onSelect={(id) => void setProviderDefault("openai", id)}
          hint={`${catalog.length} models available. Used for new chats — change it any time from the model dropdown.`}
        />
      )}
    </div>
  );
}
