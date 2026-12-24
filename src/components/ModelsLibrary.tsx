import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  CircleAlert,
  Cpu,
  Download,
  Loader2,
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
import { EmptyState, Page, PageHeader, PageToolbar, SectionHeading } from "@/components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useConfirm } from "@/components/ConfirmDialog";
import { FitBadge } from "@/components/FitBadge";
import { ConnTestResult } from "@/components/settings/ConnTest";
import { useChatStore } from "@/stores/chatStore";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import type { AdminProgress } from "@/stores/modelsStore";
import { isLocalKind, rankedModels, useProvidersStore } from "@/stores/providersStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { BUILTIN_CATALOG, BUILTIN_VARIANTS, hfDownloadName, parseHfRepo } from "@/lib/builtinCatalog";
import {
  bytesToGb,
  classifyFit,
  formatGb,
  fullOllamaTag,
  isEmbeddingModel,
  recommendVariant,
  type HostCapacity,
} from "@/lib/modelChoice";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { pullPercent } from "@/lib/usePullRuns";
import { builtinDownloadRemove, builtinDownloads, builtinVariants, openExternal } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { cn } from "@/lib/utils";
import type { BuiltinDownload, HfVariants, ModelInfo, ProviderConnection, ProviderId } from "@/types";
import { PullProgress } from "./PullProgress";

const BYTES_PER_GIB = 1024 ** 3;

/** How many of a cloud connection's models are listed before "Show all":
 *  OpenRouter alone lists hundreds. */
const CLOUD_ROWS = 8;

/** A list of models: one bordered card, a row each. */
const LIST = "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]";

/** The downloads `LeftoverDownloads` last saw running, kept while the page is
 *  closed: one gone since has finished, and the models are listed again. */
let leftRunning: string[] = [];

type ModelsTab = "yours" | "add";

/**
 * The Models page, one tab for each thing it's opened for.
 *
 * - "Your models": every model there is to chat with, a group per connection
 *   in connection order, all as the same row: New chat, Model settings
 *   (`ModelSettingsView`), and Delete for one on this computer.
 * - "Add models": the built-in engine's curated catalog
 *   (`lib/builtinCatalog.ts`), a Hugging Face repo, an Ollama tag, and where
 *   cloud models come from.
 *
 * A download shows on both: where it was started, and with the models it
 * will join.
 */
export function ModelsLibrary() {
  const loading = useModelsStore((s) => s.loading);
  const hydrate = useModelsStore((s) => s.hydrate);
  const refresh = useModelsStore((s) => s.refresh);
  const hasModels = useModelsStore((s) => s.models.length > 0);
  const [query, setQuery] = useState("");
  // With no model yet, adding one is what the page was opened for.
  const [tab, setTab] = useState<ModelsTab>(() => {
    const s = useModelsStore.getState();
    return s.models.length === 0 && !s.loading ? "add" : "yours";
  });

  // Lazy hydrate on first mount.
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  return (
    <Page>
      <PageHeader
        icon={Cpu}
        title="Models"
        description="The models you can chat with. Open one to set its system prompt and defaults."
        actions={
          <Button variant="outline" onClick={() => void refresh()} disabled={loading} title="Refresh model list">
            <RefreshCw className={cn(loading && "animate-spin")} />
            Refresh
          </Button>
        }
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as ModelsTab)}>
        <PageToolbar>
          <TabsList>
            <TabsTrigger value="yours">Your models</TabsTrigger>
            <TabsTrigger value="add">Add models</TabsTrigger>
          </TabsList>
          {tab === "yours" && hasModels && (
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-foreground/40" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search your models by name"
                placeholder="Search by name…"
                className="h-9 rounded-xl border-foreground/10 bg-foreground/[0.03] pl-9"
              />
            </div>
          )}
        </PageToolbar>
        <TabsContent value="yours" className="mt-0">
          <YourModels query={hasModels ? query.trim() : ""} onAdd={() => setTab("add")} />
        </TabsContent>
        <TabsContent value="add" className="mt-0">
          <AddModels />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Your models
// ---------------------------------------------------------------------------

function matches(m: ModelInfo, query: string): boolean {
  const q = query.toLowerCase();
  return m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q);
}

function YourModels({ query, onAdd }: { query: string; onAdd: () => void }) {
  const connections = useProvidersStore((s) => s.connections);
  const models = useModelsStore((s) => s.models);
  const failed = useModelsStore((s) => s.failed);
  // A cloud connection with nothing to show (no key yet) has no group; where
  // its models come from is on "Add models".
  const groups = connections.filter(
    (c) => c.enabled && (isLocalKind(c.kind) || c.id in failed || models.some((m) => m.provider === c.id)),
  );
  if (groups.length === 0) {
    return (
      <EmptyState
        icon={<Cpu className="h-7 w-7 text-foreground/45" />}
        title="No models yet"
        description="Download one to run on this computer, or connect a provider."
        action={<AddButton onClick={onAdd} />}
      />
    );
  }
  if (query && !models.some((m) => matches(m, query))) {
    return <p className="text-sm text-foreground/55">No model is called “{query}”.</p>;
  }
  return (
    <div className="space-y-10">
      {groups.map((c) => (
        <ModelGroup key={c.id} connection={c} query={query} onAdd={onAdd} />
      ))}
    </div>
  );
}

function AddButton({ onClick }: { onClick: () => void }) {
  return (
    <Button onClick={onClick}>
      <Plus />
      Add models
    </Button>
  );
}

/** One connection's models, under its name. */
function ModelGroup({
  connection,
  query,
  onAdd,
}: {
  connection: ProviderConnection;
  query: string;
  onAdd: () => void;
}) {
  const { models, failed } = useConnection(connection);
  const loading = useModelsStore((s) => s.loading);
  const [showAll, setShowAll] = useState(false);
  const local = isLocalKind(connection.kind);
  // As the server lists them, a cloud connection's first few were whatever
  // came first: old, or image and speech models.
  const ordered = useMemo(() => (local ? models : rankedModels(connection.id, models)), [local, models, connection.id]);
  const found = query ? ordered.filter((m) => matches(m, query)) : ordered;
  if (query && found.length === 0) return null;
  const rows = local || query || showAll ? found : found.slice(0, CLOUD_ROWS);

  return (
    <section>
      <SectionHeading
        title={connection.name}
        count={models.length}
        hint={connection.kind === "builtin" ? "Runs on this computer" : undefined}
      />
      {local && !query && <ConnectionDownloads connection={connection} />}
      {rows.length > 0 ? (
        <>
          <ModelList models={rows} deletable={local} />
          {!query && found.length > CLOUD_ROWS && !local && (
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${found.length}`}
            </Button>
          )}
        </>
      ) : failed && connection.kind !== "builtin" ? (
        <ListFailed connection={connection} error={failed} />
      ) : (
        !loading && (
          <EmptyState
            compact
            icon={<Cpu className="h-5 w-5 text-foreground/45" />}
            title={failed ? "The built-in engine couldn't list its models" : "No models downloaded yet"}
            description={failed ?? "Download one to run it on this computer."}
            action={failed ? undefined : <AddButton onClick={onAdd} />}
          />
        )
      )}
    </section>
  );
}

/** Why a connection has no models to show, as its test says it. */
function ListFailed({ connection, error }: { connection: ProviderConnection; error: string }) {
  return <ConnTestResult result={{ kind: "error", error }} kind={connection.kind} providerLabel={connection.name} />;
}

/** A connection's models, and its runs. */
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

function ModelList({ models, deletable }: { models: ModelInfo[]; deletable: boolean }) {
  const { confirm } = useConfirm();
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const deleteModel = useModelsStore((s) => s.deleteModel);
  const newChat = useNewChatWithModel();
  return (
    <ul className={LIST}>
      {models.map((m) => (
        <ModelRow
          key={m.id}
          model={m}
          onOpen={() => setViewingModel({ provider: m.provider, model: m.id })}
          onNewChat={() => newChat(m)}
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
    </ul>
  );
}

function ModelRow({
  model,
  onOpen,
  onNewChat,
  onDelete,
}: {
  model: ModelInfo;
  onOpen: () => void;
  onNewChat: () => void;
  onDelete?: () => void;
}) {
  // An Ollama model's come with its details, once something has asked.
  const capabilities = useModelsStore((s) => s.modelCapabilities[model.id]) ?? model.capabilities;
  const embedding = isEmbeddingModel(model.id, capabilities, model.provider);
  const chips = (capabilities ?? []).filter((c) => c === "thinking" || c === "vision" || c === "audio");
  return (
    <li className="relative flex items-center gap-3 px-4 py-2 transition-colors hover:bg-foreground/[0.04]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate text-sm font-medium text-foreground/90">{model.label}</span>
        {chips.map((c) => (
          <Chip key={c}>{c}</Chip>
        ))}
      </div>
      {!!model.size && (
        <span className="shrink-0 text-xs tabular-nums text-foreground/50">{formatBytes(model.size)}</span>
      )}
      <div className="flex w-28 shrink-0 justify-end">
        {embedding ? (
          <span
            className="relative z-10 text-xs text-foreground/50"
            title="An embedding model: it can't chat. The Library uses one to search by meaning."
          >
            For Library search
          </span>
        ) : (
          <Button size="sm" variant="outline" className="relative z-10" onClick={onNewChat}>
            <SquarePen />
            New chat
          </Button>
        )}
      </div>
      <div className="flex shrink-0 items-center">
        {/* Its click area, and so its tooltip, is the whole row under the
            row's other buttons. */}
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8 text-foreground/55 after:absolute after:inset-0"
          aria-label={`Model settings: ${model.id}`}
          title={`Model settings: ${model.id}`}
          onClick={onOpen}
        >
          <Sliders />
        </Button>
        {onDelete && (
          <Button
            size="icon"
            variant="ghost"
            className="relative z-10 h-8 w-8 text-foreground/55 hover:text-destructive"
            aria-label={`Delete ${model.id}`}
            title="Delete model"
            onClick={onDelete}
          >
            <Trash2 />
          </Button>
        )}
      </div>
    </li>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-2xs font-medium text-foreground/65">
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/** What's downloading into a connection, or stopped on the way. */
function ConnectionDownloads({ connection }: { connection: ProviderConnection }) {
  const { models, runs } = useConnection(connection);
  return (
    <>
      <RunList runs={runs} />
      {connection.kind === "builtin" && (
        <LeftoverDownloads
          provider={connection.id}
          tracked={new Set(runs.map(([, r]) => r.target))}
          installed={new Set(models.map((m) => m.id))}
        />
      )}
    </>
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
  // How far it is, once the size is known.
  const amount = run.total > 0 ? `${formatBytes(run.completed)} of ${formatBytes(run.total)}` : null;
  const status =
    terminal === "paused"
      ? `Paused${amount ? ` at ${amount}` : ""} — what it downloaded is kept`
      : terminal === "cancelled"
        ? "Cancelled"
        : terminal === "ok"
          ? "Downloaded"
          : terminal === "error"
            ? (run.error ?? "Couldn't download it")
            : (amount ?? run.status);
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

// ---------------------------------------------------------------------------
// Add models
// ---------------------------------------------------------------------------

function AddModels() {
  const connections = useProvidersStore((s) => s.connections);
  const builtin = connections.find((c) => c.enabled && c.kind === "builtin");
  const ollama = connections.find((c) => c.enabled && c.kind === "ollama");
  // The built-in engine has no connection until it's installed: say where
  // it's set up instead, where this system can run it.
  const engineOffer = useEngineStore((s) => s.status?.state === "not_installed");
  const openProviders = () => useUIStore.getState().openSettingsTab("providers");
  return (
    <div className="space-y-10">
      {engineOffer && (
        <EmptyState
          compact
          icon={<Cpu className="h-5 w-5 text-foreground/45" />}
          title="Run models on this computer"
          description="Loach's built-in engine needs no separate app. It's downloaded once you set it up."
          action={
            <Button variant="outline" onClick={openProviders}>
              Set it up in Settings
            </Button>
          }
        />
      )}
      {builtin && <AddToBuiltin connection={builtin} />}
      {ollama && <AddFromOllama connection={ollama} />}
      <section>
        <SectionHeading title="Cloud models" />
        <EmptyState
          compact
          title="Connect OpenAI, Anthropic, Gemini or another provider"
          description="Add it with your API key, and its models appear under Your models. Nothing is downloaded."
          action={
            <Button variant="outline" onClick={openProviders}>
              Open Settings
            </Button>
          }
        />
      </section>
    </div>
  );
}

/** The end of a row in "Add models": Download, how far it is, or that it's
 *  here already. */
function DownloadAction({
  installed,
  run,
  primary = false,
  title,
  onDownload,
}: {
  installed: boolean;
  /** Its download, while it runs or is paused. */
  run: AdminProgress | undefined;
  primary?: boolean;
  title: string;
  onDownload: () => void;
}) {
  if (run) {
    const pct = pullPercent(run);
    return (
      <span className="shrink-0 text-xs tabular-nums text-foreground/65">
        {run.finished === "paused" ? "Paused" : "Downloading"}
        {pct !== null && ` · ${pct}%`}
      </span>
    );
  }
  if (installed) return <span className="shrink-0 text-xs text-foreground/45">Installed</span>;
  return (
    <Button size="sm" variant={primary ? "default" : "outline"} className="shrink-0" title={title} onClick={onDownload}>
      <Download />
      Download
    </Button>
  );
}

function AddToBuiltin({ connection }: { connection: ProviderConnection }) {
  const { models, runs } = useConnection(connection);
  const { host } = useHostCapacity();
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
    () => new Map(runs.filter(([, r]) => r.finished === null || r.finished === "paused").map(([, r]) => [r.target, r])),
    [runs],
  );
  const start = (name: string, hf?: Parameters<typeof pullModel>[2]) => {
    if (busy.has(name)) return;
    void pullModel(name, connection.id, hf);
  };
  return (
    <>
      <section>
        <SectionHeading
          title="Recommended for this machine"
          hint={
            host
              ? `${host.vramBytes ? `${formatGb(bytesToGb(host.vramBytes))} of graphics memory, ` : ""}${formatGb(bytesToGb(host.totalRamBytes))} of RAM`
              : undefined
          }
        />
        <ConnectionDownloads connection={connection} />
        <Recommended host={host} installed={installed} busy={busy} onDownload={(tag) => start(tag)} />
      </section>
      <HuggingFaceAdd host={host} installed={installed} checkpoints={checkpoints} busy={busy} onDownload={start} />
    </>
  );
}

/** The curated catalog's models that run well enough here, the best one
 *  first; the others on request. */
function Recommended({
  host,
  installed,
  busy,
  onDownload,
}: {
  host: HostCapacity | null;
  installed: Set<string>;
  busy: Map<string, AdminProgress>;
  onDownload: (tag: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  // Over the whole catalog, installed ones too: with the best one here
  // already, the next best isn't a recommendation.
  const pick = useMemo(() => (host ? recommendVariant(BUILTIN_VARIANTS, host) : null), [host]);
  const all = BUILTIN_CATALOG.flatMap((fam) =>
    fam.variants.map((v) => ({ v, name: `${fam.family} ${v.label}`, fit: host && classifyFit(v, host) })),
  );
  const suits = all.filter(
    ({ v, fit }) =>
      !fit ||
      v === pick ||
      installed.has(v.tag) ||
      busy.has(v.tag) ||
      (!fit.insufficientDisk && (fit.tier === "comfortable" || fit.tier === "tight" || fit.moeSplit)),
  );
  const rows = [...(showAll ? all : suits)].sort((a, b) => Number(b.v === pick) - Number(a.v === pick));
  const others = all.length - suits.length;
  return (
    <>
      <ul className={LIST}>
        {rows.map(({ v, name, fit }) => (
          <li key={v.tag} className="flex min-h-12 items-center gap-3 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="w-64 shrink-0 truncate text-sm font-medium text-foreground/90" title={v.tag}>
                {name}
              </span>
              <FitBadge fit={fit} />
              {v === pick && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-2xs font-medium text-primary-text">
                  <Sparkles className="h-2.5 w-2.5" />
                  Best for this machine
                </span>
              )}
            </div>
            <span className="w-16 shrink-0 text-right text-xs tabular-nums text-foreground/50">
              {formatBytes(v.catalogGb * 1e9)}
            </span>
            <div className="flex w-32 shrink-0 justify-end">
              <DownloadAction
                installed={installed.has(v.tag)}
                run={busy.get(v.tag)}
                primary={v === pick}
                title={`Download ${v.tag} (${formatBytes(v.catalogGb * 1e9)}) from Hugging Face`}
                onDownload={() => onDownload(v.tag)}
              />
            </div>
          </li>
        ))}
      </ul>
      {others > 0 && (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show only what suits this machine" : `Show ${others} more that run slowly or don't fit`}
        </Button>
      )}
    </>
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
  busy: Map<string, AdminProgress>;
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
    <section>
      <SectionHeading title="From Hugging Face" hint="Any GGUF model, run by the built-in engine" />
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
          Lists the repo's versions, to download the one you pick. Find a repo on{" "}
          <ExternalLink url="https://huggingface.co/models?library=gguf">huggingface.co</ExternalLink>.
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
                      <DownloadAction
                        installed={installed.has(name)}
                        run={busy.get(name)}
                        title={`Download as ${name}`}
                        onDownload={() =>
                          onDownload(name, { checkpoint: `${found.checkpoint}:${v.name}`, mmproj, embedding })
                        }
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function ExternalLink({ url, children }: { url: string; children: string }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(url)}
      className="text-foreground/70 underline underline-offset-2 hover:text-foreground"
    >
      {children}
    </button>
  );
}

function AddFromOllama({ connection }: { connection: ProviderConnection }) {
  const { failed } = useConnection(connection);
  const pullModel = useModelsStore((s) => s.pullModel);
  const [tag, setTag] = useState("");

  const start = async () => {
    const name = tag.trim();
    if (!name) return;
    setTag("");
    // Not a second pull of a tag already downloading — its chip is right
    // below, and cancelling either would unpin the tag under the other. As
    // onboarding's `startPull` guards it.
    const live = Object.values(useModelsStore.getState().runs).some(
      (r) => r.provider === connection.id && fullOllamaTag(r.target) === fullOllamaTag(name) && r.finished === null,
    );
    if (live) return;
    await pullModel(name, connection.id);
  };

  return (
    <section>
      <SectionHeading title={`From ${connection.name}`} />
      {failed && (
        <div className="mb-4">
          <ListFailed connection={connection} error={failed} />
        </div>
      )}
      <div className="mb-4 rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-4">
        <div className="flex gap-2">
          <Input
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            onKeyDown={(e) => {
              // The Enter that confirms an IME candidate isn't a download.
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Enter") void start();
            }}
            placeholder="Model tag, e.g. llama3.1:8b"
            aria-label="Ollama model tag"
            className="h-9 rounded-lg text-sm"
          />
          <Button className="h-9 gap-1.5 rounded-lg px-4" disabled={!tag.trim()} onClick={() => void start()}>
            <Download className="h-3.5 w-3.5" />
            Download
          </Button>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-foreground/50">
          Any tag from <ExternalLink url="https://ollama.com/library">ollama.com/library</ExternalLink>.
        </p>
      </div>
      <ConnectionDownloads connection={connection} />
    </section>
  );
}
