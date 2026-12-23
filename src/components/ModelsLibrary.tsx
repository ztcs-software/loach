import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  CircleAlert,
  Cpu,
  Download,
  HardDrive,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Sparkles,
  SquarePen,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState, PAGE_GRID, Page, PageHeader, SectionHeading } from "@/components/ui/page";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ConfirmDialog";
import { FitBadge } from "@/components/FitBadge";
import { ConnTestResult } from "@/components/settings/ConnTest";
import { useChatStore } from "@/stores/chatStore";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import type { AdminProgress } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { BUILTIN_CATALOG, BUILTIN_VARIANTS, hfDownloadName, parseHfRepo } from "@/lib/builtinCatalog";
import { classifyFit, fullOllamaTag, recommendVariant, type HostCapacity } from "@/lib/modelChoice";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { builtinDownloadRemove, builtinDownloads, builtinVariants } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { cn } from "@/lib/utils";
import type { BuiltinDownload, HfVariants, ModelInfo, ProviderConnection, ProviderId } from "@/types";
import { PullProgress } from "./PullProgress";

const BYTES_PER_GIB = 1024 ** 3;

/** The downloads `LeftoverDownloads` last saw running, kept while the page is
 *  closed: one gone since has finished, and the models are listed again. */
let leftRunning: string[] = [];

/**
 * The Models page: one section per connection, in connection order.
 *
 * - The built-in engine: its installed models, its downloads (pause, resume,
 *   cancel; ones it still holds from before a reload), "Recommended for this
 *   machine" from the curated catalog (`lib/builtinCatalog.ts`), and "Add
 *   from Hugging Face" (a repo, its quantizations with a fit badge each).
 * - Ollama: installed models and "Pull model" by tag.
 * - OpenAI-compatible connections: the models they list.
 *
 * Every model opens its Model settings (`ModelSettingsView`), where its
 * system prompt and defaults live in Loach.
 */
export function ModelsLibrary() {
  const loading = useModelsStore((s) => s.loading);
  const hydrate = useModelsStore((s) => s.hydrate);
  const refresh = useModelsStore((s) => s.refresh);
  const connections = useProvidersStore((s) => s.connections);
  const { host } = useHostCapacity();

  // Lazy hydrate on first mount.
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const shown = connections.filter((c) => c.enabled);
  // The built-in engine has no section until it's installed (no row): say
  // where it's set up instead, where this system can run it.
  const engineOffer = useEngineStore((s) => s.status?.state === "not_installed");

  return (
    <Page>
      <PageHeader
        icon={Cpu}
        title="Models"
        description="Download and manage the models on each connection. Open a model to set its system prompt, sampling and Thinking defaults."
        actions={
          <Button variant="outline" onClick={() => void refresh()} disabled={loading} title="Refresh model list">
            <RefreshCw className={cn(loading && "animate-spin")} />
            Refresh
          </Button>
        }
      />

      <div className="space-y-12">
        {engineOffer && (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-4">
            <div className="min-w-0">
              <p className="text-[15px] font-semibold tracking-tight">Built-in engine</p>
              <p className="mt-1 text-[13px] text-foreground/60">
                Run models on this computer without a separate app. Loach downloads its engine once you set it up.
              </p>
            </div>
            <Button variant="outline" onClick={() => useUIStore.getState().openSettingsTab("providers")}>
              Set it up in Settings
            </Button>
          </section>
        )}
        {shown.map((c) =>
          c.kind === "builtin" ? (
            <BuiltinSection key={c.id} connection={c} host={host} />
          ) : c.kind === "ollama" ? (
            <OllamaSection key={c.id} connection={c} />
          ) : (
            <CatalogSection key={c.id} connection={c} />
          ),
        )}
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

/** Why a connection has no models to show, as its test says it. */
function ListFailed({ connection, error }: { connection: ProviderConnection; error: string }) {
  return <ConnTestResult result={{ kind: "error", error }} kind={connection.kind} providerLabel={connection.name} />;
}

/** A connection's models, its runs, and the verbs on them. */
function useConnection(connection: ProviderConnection) {
  const allModels = useModelsStore((s) => s.models);
  const allRuns = useModelsStore((s) => s.runs);
  const models = useMemo(() => allModels.filter((m) => m.provider === connection.id), [allModels, connection.id]);
  const runs = useMemo(
    () => Object.entries(allRuns).filter(([, r]) => r.provider === connection.id),
    [allRuns, connection.id],
  );
  const failed = useModelsStore((s) => s.failed[connection.id]);
  return { models, runs, failed };
}

/** Open a new chat on `m`, from the chats canvas (no Space). */
function useNewChatWithModel() {
  const newSession = useChatStore((s) => s.newSession);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  return (m: ModelInfo) => {
    setViewingSpace(null);
    setSidebarTab("chats");
    void newSession({ spaceId: null, provider: m.provider as ProviderId, model: m.id });
  };
}

/** Installed models as tiles: open (Model settings), New chat, Delete. */
function ModelGrid({ models, deletable }: { models: ModelInfo[]; deletable: boolean }) {
  const { confirm } = useConfirm();
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const deleteModel = useModelsStore((s) => s.deleteModel);
  const newChat = useNewChatWithModel();
  return (
    <div className={PAGE_GRID}>
      {models.map((m) => (
        <ModelTile
          key={`${m.provider}-${m.id}`}
          model={m}
          onOpen={() => setViewingModel({ provider: m.provider, model: m.id })}
          onNewChat={m.capabilities?.includes("embedding") ? undefined : () => newChat(m)}
          onDelete={
            deletable
              ? async () => {
                  const ok = await confirm({
                    title: `Delete “${m.id}”?`,
                    body: "This removes the model files from disk and cannot be undone. Its settings in Loach are kept, for if you download it again.",
                    confirmLabel: "Delete model",
                    destructive: true,
                  });
                  if (ok) void deleteModel(m.id, m.provider);
                }
              : undefined
          }
        />
      ))}
    </div>
  );
}

function ModelTile({
  model,
  onOpen,
  onNewChat,
  onDelete,
}: {
  model: ModelInfo;
  /** Tile body and the menu's "Model settings": opens the editor. */
  onOpen: () => void;
  /** Footer button; none for an embedding model. */
  onNewChat?: () => void;
  onDelete?: () => void;
}) {
  const sizeLabel = model.size ? formatBytes(model.size) : null;
  const caps = (model.capabilities ?? []).filter((c) => c !== "tools");
  return (
    <article
      role="button"
      tabIndex={0}
      aria-label={`Model settings: ${model.id}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        // Only keys pressed on the tile itself: the footer button and the
        // menu (through React's portal bubbling) send their Enter here too.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "group relative flex h-full cursor-pointer flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025]",
        "p-4 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}
    >
      <header className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Cpu className="h-3.5 w-3.5 shrink-0 text-foreground/45" />
          <h3 className="line-clamp-1 text-md font-semibold text-foreground/90" title={model.id}>
            {model.id}
          </h3>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Model actions"
              onClick={(e) => e.stopPropagation()}
              className="-m-1 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem onSelect={onOpen}>
              <Sliders className="h-4 w-4" /> Model settings
            </DropdownMenuItem>
            {onDelete && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onDelete} className="text-destructive focus:text-destructive">
                  <Trash2 className="h-4 w-4" /> Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {model.family && <Chip>{model.family}</Chip>}
        {caps.map((c) => (
          <Chip key={c}>{c}</Chip>
        ))}
        {sizeLabel && (
          <Chip>
            <HardDrive className="h-2.5 w-2.5" />
            {sizeLabel}
          </Chip>
        )}
      </div>

      <div className="flex-1" />

      {onNewChat && (
        <footer className="mt-4 flex items-center justify-end gap-2 border-t border-foreground/[0.06] pt-3">
          <Button
            size="sm"
            variant="outline"
            onClick={(e) => {
              // The tile body opens the settings; this is a separate verb.
              e.stopPropagation();
              onNewChat();
            }}
            className="h-8 gap-1 rounded-lg px-3 text-xs"
          >
            <SquarePen className="h-3 w-3" />
            New chat
          </Button>
        </footer>
      )}
    </article>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-2xs font-medium text-foreground/65">
      {children}
    </span>
  );
}

/** This connection's downloads, one chip each. */
function RunList({ runs }: { runs: [string, AdminProgress][] }) {
  const cancelRun = useModelsStore((s) => s.cancelRun);
  const pauseRun = useModelsStore((s) => s.pauseRun);
  const resumeRun = useModelsStore((s) => s.resumeRun);
  const dismissRun = useModelsStore((s) => s.dismissRun);
  if (runs.length === 0) return null;
  return (
    <div className="mb-4 space-y-2">
      {runs.map(([id, run]) => (
        <RunChip
          key={id}
          run={run}
          onPause={() => void pauseRun(id)}
          onResume={() => void resumeRun(id)}
          onCancel={() => void cancelRun(id)}
          onDismiss={() => dismissRun(id)}
        />
      ))}
    </div>
  );
}

function RunChip({
  run,
  onPause,
  onResume,
  onCancel,
  onDismiss,
}: {
  run: AdminProgress;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const terminal = run.finished;
  const status =
    terminal === "paused"
      ? "Paused — what it downloaded is kept"
      : terminal === "cancelled"
        ? "Cancelled"
        : terminal === "ok"
          ? "Downloaded"
          : terminal === "error"
            ? (run.error ?? "Couldn't download it")
            : run.status;
  return (
    <div
      className={cn(
        "rounded-xl border px-3 py-2.5 text-[13px]",
        terminal === "error"
          ? "border-destructive/30 bg-destructive/[0.06] text-destructive"
          : "border-foreground/10 bg-foreground/[0.04] text-foreground/75",
      )}
    >
      <div className="flex items-center gap-2">
        {terminal === null && <Download className="h-3.5 w-3.5 shrink-0 animate-pulse" />}
        {terminal === "ok" && <Download className="h-3.5 w-3.5 shrink-0 text-emerald-500" />}
        {terminal === "paused" && <Pause className="h-3.5 w-3.5 shrink-0 text-primary" />}
        {terminal === "error" && <CircleAlert className="h-3.5 w-3.5 shrink-0" />}
        {terminal === "cancelled" && <Ban className="h-3.5 w-3.5 shrink-0 text-foreground/45" />}
        <span className="min-w-0 flex-1 truncate font-medium">{run.target}</span>
        {terminal === null && (
          <IconButton label={`Pause downloading ${run.target}`} onClick={onPause}>
            <Pause className="h-3.5 w-3.5" />
          </IconButton>
        )}
        {(terminal === "paused" || terminal === "error" || terminal === "cancelled") && (
          <Button size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" onClick={onResume}>
            <Play className="h-3 w-3" />
            {terminal === "paused" ? "Resume" : "Retry"}
          </Button>
        )}
        <IconButton
          label={`${terminal === null ? "Cancel" : "Dismiss"} ${run.target}`}
          onClick={terminal === null ? onCancel : onDismiss}
        >
          ✕
        </IconButton>
      </div>
      {/* Truncated to one line: the whole of a long error on hover. */}
      <div className="mt-1 truncate text-xs text-foreground/55" title={run.error ?? undefined}>
        {status}
      </div>
      {(terminal === null || terminal === "paused") && <PullProgress run={run} className="mt-2" />}
    </div>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// The built-in engine
// ---------------------------------------------------------------------------

function BuiltinSection({ connection, host }: { connection: ProviderConnection; host: HostCapacity | null }) {
  const { models, runs, failed } = useConnection(connection);
  const loading = useModelsStore((s) => s.loading);
  const pullModel = useModelsStore((s) => s.pullModel);
  const installed = useMemo(() => new Set(models.map((m) => m.id)), [models]);
  const checkpoints = useMemo(
    () =>
      new Map([
        ...models.flatMap((m) => (m.checkpoint ? [[m.id, m.checkpoint] as const] : [])),
        ...runs.flatMap(([, r]) => (r.hf ? [[r.target, r.hf.checkpoint] as const] : [])),
      ]),
    [models, runs],
  );
  // A model already downloading (or paused) isn't offered again: a second
  // pull of it would share its job.
  const busy = useMemo(
    () => new Set(runs.filter(([, r]) => r.finished === null || r.finished === "paused").map(([, r]) => r.target)),
    [runs],
  );
  const start = (name: string, hf?: Parameters<typeof pullModel>[2]) => {
    if (busy.has(name)) return;
    void pullModel(name, connection.id, hf);
  };

  return (
    <section>
      <SectionHeading
        title={connection.name}
        count={models.length}
        hint="Runs on this computer, downloaded and managed by Loach"
      />
      <RunList runs={runs} />
      <LeftoverDownloads provider={connection.id} tracked={new Set(runs.map(([, r]) => r.target))} installed={installed} />

      {models.length > 0 ? (
        <ModelGrid models={models} deletable />
      ) : (
        !loading && (
          <EmptyState
            compact
            icon={<Cpu className="h-5 w-5 text-foreground/45" />}
            title={failed ? "The built-in engine couldn't list its models" : "No models downloaded yet"}
            description={
              failed ?? "Pick one from the recommendations below, or add one from Hugging Face."
            }
          />
        )
      )}

      <div className="mt-8">
        <Recommended host={host} installed={installed} busy={busy} onDownload={(tag) => start(tag)} />
      </div>
      <div className="mt-8">
        <HuggingFaceAdd host={host} installed={installed} checkpoints={checkpoints} busy={busy} onDownload={start} />
      </div>
    </section>
  );
}

/** Downloads the engine holds that no chip here tracks: paused ones whose
 *  chip was dismissed, and ones a reload of the window lost (it keeps them
 *  while it runs; a restart of the engine forgets them, and their partial
 *  files stay for a later download to resume from). Stopped ones can be
 *  resumed or removed with their partial files, unless the model is
 *  installed after all. */
function LeftoverDownloads({
  provider,
  tracked,
  installed,
}: {
  provider: ProviderId;
  tracked: Set<string>;
  installed: Set<string>;
}) {
  const { confirm } = useConfirm();
  const pullModel = useModelsStore((s) => s.pullModel);
  const [jobs, setJobs] = useState<BuiltinDownload[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // Read again at once when a chip comes or goes: one dismissed hands its
  // download to this list, which would otherwise show the last poll's state.
  const trackedKey = [...tracked].sort().join("\n");

  useEffect(() => {
    let cancelled = false;
    const read = () =>
      builtinDownloads()
        .then((list) => {
          if (cancelled) return;
          const finished = leftRunning.some((m) => !list.some((j) => j.model === m));
          leftRunning = list.filter((j) => j.running && !tracked.has(j.model)).map((j) => j.model);
          // A stopped engine lists none either, and asking it for its models
          // would start it.
          if (finished && useEngineStore.getState().status?.state === "ready") void useModelsStore.getState().refresh();
          setJobs(list);
          setError(null);
        })
        .catch(() => {
          /* The engine stopped: nothing to list until it's back. */
        });
    void read();
    const timer = window.setInterval(read, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // `tracked` is a new set each render: `trackedKey` stands for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, trackedKey]);

  const left = jobs.filter((j) => !tracked.has(j.model) && (j.running || !installed.has(j.model)));
  if (left.length === 0 && !error) return null;
  return (
    <div className="mb-4 space-y-2">
      {left.map((j) => {
        const pct = j.total > 0 ? Math.round((j.completed / j.total) * 100) : null;
        return (
          <div key={j.model} className="rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2.5 text-[13px] text-foreground/75">
            <div className="flex items-center gap-2">
              {j.running ? <Download className="h-3.5 w-3.5 shrink-0 animate-pulse" /> : <Pause className="h-3.5 w-3.5 shrink-0" />}
              <span className="min-w-0 flex-1 truncate font-medium">{j.model}</span>
              {!j.running && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 px-2 text-xs"
                    onClick={() => void pullModel(j.model, provider)}
                  >
                    <Play className="h-3 w-3" />
                    Resume
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 gap-1 px-2 text-xs text-destructive hover:text-destructive"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Remove the download of “${j.model}”?`,
                        body: "Its partial files are deleted; downloading it again starts from the beginning.",
                        confirmLabel: "Remove",
                        destructive: true,
                      });
                      if (!ok) return;
                      try {
                        await builtinDownloadRemove(j.model);
                      } catch (e) {
                        setError(e instanceof Error ? e.message : String(e));
                      }
                      setTick((t) => t + 1);
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                    Remove
                  </Button>
                </>
              )}
            </div>
            <div className="mt-1 text-xs text-foreground/55">
              {j.running
                ? "Downloading — started before this window reloaded"
                : `${j.status === "paused" ? "Paused" : j.status === "error" ? "Failed" : "Stopped"}${
                    j.total > 0 ? ` at ${formatBytes(j.completed)} of ${formatBytes(j.total)}` : ""
                  }`}
            </div>
            {pct !== null && (
              <div
                className="mt-2 h-1 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
                role="progressbar"
                aria-label={`Downloading ${j.model}`}
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="h-full rounded-full bg-primary/70" style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
        );
      })}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** The curated catalog, each model with how it would run here. */
function Recommended({
  host,
  installed,
  busy,
  onDownload,
}: {
  host: HostCapacity | null;
  installed: Set<string>;
  busy: Set<string>;
  onDownload: (tag: string) => void;
}) {
  const pick = useMemo(
    () => (host ? recommendVariant(BUILTIN_VARIANTS.filter((v) => !installed.has(v.tag)), host) : null),
    [host, installed],
  );
  return (
    <div>
      <SectionHeading title="Recommended for this machine" level={3} />
      <div className="grid gap-3 lg:grid-cols-2">
        {BUILTIN_CATALOG.map((fam) => (
          <div key={fam.family} className="rounded-2xl border border-foreground/10 bg-foreground/[0.02]">
            <div className="border-b border-foreground/[0.06] px-4 py-2.5 text-sm font-semibold text-foreground/85">
              {fam.family}
            </div>
            <div className="divide-y divide-foreground/[0.05]">
              {fam.variants.map((v) => {
                const have = installed.has(v.tag);
                const going = busy.has(v.tag);
                return (
                  <div key={v.tag} className="flex items-center gap-2 px-4 py-2">
                    <span className="w-24 shrink-0 text-sm text-foreground/85">{v.label}</span>
                    <span className="w-16 shrink-0 text-xs tabular-nums text-foreground/50">{formatBytes(v.catalogGb * 1e9)}</span>
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                      {host && <FitBadge fit={classifyFit(v, host)} />}
                      {pick?.tag === v.tag && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-2xs font-medium text-primary-text">
                          <Sparkles className="h-2.5 w-2.5" />
                          Recommended
                        </span>
                      )}
                    </span>
                    {have ? (
                      <span className="shrink-0 text-xs text-foreground/45">Installed</span>
                    ) : (
                      <Button
                        size="sm"
                        variant={pick?.tag === v.tag ? "default" : "outline"}
                        className="h-7 shrink-0 gap-1 px-2 text-xs"
                        disabled={going}
                        title={`Download ${v.tag} (${formatBytes(v.catalogGb * 1e9)}) from Hugging Face`}
                        onClick={() => onDownload(v.tag)}
                      >
                        <Download className="h-3 w-3" />
                        {going ? "Downloading" : "Download"}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A Hugging Face GGUF repo: its quantizations with sizes and a fit badge
 *  each, any one downloaded and registered under its own name. */
function HuggingFaceAdd({
  host,
  installed,
  checkpoints,
  busy,
  onDownload,
}: {
  host: HostCapacity | null;
  installed: Set<string>;
  /** What each installed or downloading model was downloaded from. */
  checkpoints: Map<string, string>;
  busy: Set<string>;
  onDownload: (name: string, hf: { checkpoint: string; mmproj: string | null; embedding: boolean }) => void;
}) {
  const [input, setInput] = useState("");
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<HfVariants | null>(null);

  const lookUp = async () => {
    const repo = parseHfRepo(input);
    if (!repo) {
      setError("Enter a repo as owner/name, e.g. unsloth/Qwen3-8B-GGUF, or paste its huggingface.co link.");
      setFound(null);
      return;
    }
    setLooking(true);
    setError(null);
    setFound(null);
    try {
      setFound(await builtinVariants(repo));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLooking(false);
    }
  };

  const mmproj = found?.mmproj_files[0] ?? null;
  const embedding = found?.suggested_labels.includes("embeddings") ?? false;

  return (
    <div>
      <SectionHeading title="Add from Hugging Face" level={3} />
      <div className="rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-4">
        <div className="flex gap-2">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // The Enter that confirms an IME candidate isn't a lookup.
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Enter") void lookUp();
            }}
            placeholder="owner/name of a GGUF repo, e.g. unsloth/Qwen3-8B-GGUF"
            aria-label="Hugging Face repo"
            className="h-9 rounded-lg text-sm"
          />
          <Button className="h-9 gap-1.5 rounded-lg px-4" disabled={!input.trim() || looking} onClick={() => void lookUp()}>
            {looking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
            Look up
          </Button>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-foreground/50">
          The built-in engine asks huggingface.co for the repo's files, and downloads the one you pick from there.
        </p>
        {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
        {found && (
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-foreground/60">
              <span className="font-medium text-foreground/80">{found.checkpoint}</span>
              {mmproj && <Chip>vision</Chip>}
              {embedding && <Chip>embedding</Chip>}
              <span>· {found.variants.length} variant{found.variants.length === 1 ? "" : "s"}</span>
            </div>
            {found.variants.length === 0 ? (
              <p className="text-xs text-foreground/55">This repo has no variant the built-in engine can run.</p>
            ) : (
              <div className="max-h-96 divide-y divide-foreground/[0.05] overflow-y-auto rounded-xl border border-foreground/[0.08]">
                {found.variants.map((v) => {
                  const name = hfDownloadName(found, v.name, checkpoints);
                  const sizeGb = v.size_bytes / BYTES_PER_GIB;
                  const have = installed.has(name);
                  const going = busy.has(name);
                  return (
                    <div key={v.name} className="flex items-center gap-2 px-3 py-2">
                      <span className="w-32 shrink-0 truncate font-mono text-xs text-foreground/85" title={v.name}>
                        {v.name}
                      </span>
                      <span className="w-16 shrink-0 text-xs tabular-nums text-foreground/50">
                        {v.size_bytes > 0 ? formatBytes(v.size_bytes) : "—"}
                      </span>
                      <span className="min-w-0 flex-1">
                        {host && v.size_bytes > 0 && <FitBadge fit={classifyFit({ sizeGb }, host)} />}
                      </span>
                      {have ? (
                        <span className="shrink-0 text-xs text-foreground/45">Installed</span>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 shrink-0 gap-1 px-2 text-xs"
                          disabled={going}
                          title={`Download as ${name}`}
                          onClick={() =>
                            onDownload(name, { checkpoint: `${found.checkpoint}:${v.name}`, mmproj, embedding })
                          }
                        >
                          <Download className="h-3 w-3" />
                          {going ? "Downloading" : "Download"}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ollama
// ---------------------------------------------------------------------------

function OllamaSection({ connection }: { connection: ProviderConnection }) {
  const { models, runs, failed } = useConnection(connection);
  const loading = useModelsStore((s) => s.loading);
  const pullModel = useModelsStore((s) => s.pullModel);
  const [pullOpen, setPullOpen] = useState(false);
  const [pullTag, setPullTag] = useState("");

  const close = () => {
    setPullOpen(false);
    setPullTag("");
  };
  const handleStartPull = async () => {
    const tag = pullTag.trim();
    if (!tag) return;
    close();
    // Not a second pull of a tag already downloading — its chip is right
    // below, and cancelling either would unpin the tag under the other. As
    // onboarding's `startPull` guards it.
    const live = Object.values(useModelsStore.getState().runs).some(
      (r) => r.provider === connection.id && fullOllamaTag(r.target) === fullOllamaTag(tag) && r.finished === null,
    );
    if (live) return;
    await pullModel(tag, connection.id);
  };

  return (
    <section>
      <SectionHeading
        title={connection.name}
        count={models.length}
        action={
          <Button size="sm" variant="outline" onClick={() => setPullOpen((v) => !v)}>
            <Plus />
            Pull model
          </Button>
        }
      />
      {/* Below the heading so the flow stays visible without a modal. Enter
          to confirm, Esc to cancel. */}
      {pullOpen && (
        <div className="mb-4 rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-4">
          <label htmlFor="ollama-pull-tag" className="eyebrow text-foreground/45">
            Model tag
          </label>
          <div className="mt-1.5 flex gap-2">
            <Input
              autoFocus
              value={pullTag}
              onChange={(e) => setPullTag(e.target.value)}
              onKeyDown={(e) => {
                // The Enter that confirms an IME candidate isn't a pull.
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === "Enter") void handleStartPull();
                if (e.key === "Escape") close();
              }}
              id="ollama-pull-tag"
              placeholder="llama3.1:8b"
              className="h-9 rounded-lg text-sm"
            />
            <Button className="h-9 rounded-lg px-4" disabled={!pullTag.trim()} onClick={() => void handleStartPull()}>
              Pull
            </Button>
            <Button variant="ghost" className="h-9 rounded-lg px-3" onClick={close}>
              Cancel
            </Button>
          </div>
          <p className="mt-2 text-xs text-foreground/45">
            Browse tags at <span className="font-mono">ollama.com/library</span>
          </p>
        </div>
      )}
      <RunList runs={runs} />
      {failed ? (
        <ListFailed connection={connection} error={failed} />
      ) : models.length === 0 && !loading ? (
        <EmptyState
          compact
          icon={<Cpu className="h-5 w-5 text-foreground/45" />}
          title="No Ollama models installed"
          description="Pull a tag from the Ollama library to run it on this computer."
          action={
            <Button onClick={() => setPullOpen(true)}>
              <Plus />
              Pull model
            </Button>
          }
        />
      ) : (
        <ModelGrid models={models} deletable />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// OpenAI-compatible connections
// ---------------------------------------------------------------------------

function CatalogSection({ connection }: { connection: ProviderConnection }) {
  const { models, failed } = useConnection(connection);
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  if (failed) {
    return (
      <section>
        <SectionHeading title={connection.name} />
        <ListFailed connection={connection} error={failed} />
      </section>
    );
  }
  if (models.length === 0) return null;
  return (
    <section>
      <SectionHeading title={connection.name} count={models.length} hint="Models this endpoint lists" />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {models.map((m) => (
          <button
            key={`${connection.id}-${m.id}`}
            type="button"
            onClick={() => setViewingModel({ provider: m.provider, model: m.id })}
            className="flex items-center gap-2 rounded-xl border border-foreground/[0.06] bg-foreground/[0.02] px-3 py-2 text-left text-sm text-foreground/75 transition-colors hover:border-foreground/15 hover:bg-foreground/[0.04]"
            title="Model settings"
          >
            <Cpu className="h-3.5 w-3.5 shrink-0 text-foreground/40" />
            <span className="min-w-0 flex-1 truncate">{m.label}</span>
            <Sliders className="h-3.5 w-3.5 shrink-0 text-foreground/30" />
          </button>
        ))}
      </div>
    </section>
  );
}
