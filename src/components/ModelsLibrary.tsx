import { useEffect, useMemo, useState } from "react";
import { Cpu, MoreHorizontal, Pause, Play, Plus, RefreshCw, Sliders, SquarePen, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  EmptyState,
  LoadingGrid,
  PAGE_GRID,
  Page,
  PageHeader,
  PageToolbar,
  SectionHeading,
} from "@/components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AddModelDialog } from "@/components/AddModelDialog";
import { MadeBy, ModelIcon } from "@/components/ModelIcon";
import { QuantBadge } from "@/components/QuantBadge";
import { useConfirm } from "@/components/ConfirmDialog";
import { ConnTestResult } from "@/components/settings/ConnTest";
import { useChatStore } from "@/stores/chatStore";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import type { AdminProgress } from "@/stores/modelsStore";
import {
  isCloudModel,
  isLocalKind,
  kindOf,
  pickerLabel,
  rankedModels,
  sourceLabel,
  sourceOf,
  useProvidersStore,
  type ModelSource,
} from "@/stores/providersStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { notifyOnFail } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { formatTokens } from "@/lib/contextUsage";
import { quantOf } from "@/lib/engineCatalog";
import { deleteModelPrompt } from "@/lib/deleteModelPrompt";
import { isEmbeddingModel } from "@/lib/modelChoice";
import { pullPercent } from "@/lib/usePullRuns";
import { engineDownloadRemove, engineDownloads } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { cn } from "@/lib/utils";
import { OLLAMA_ID, type EngineDownload, type ModelInfo, type ProviderConnection, type ProviderId } from "@/types";
import { PullProgress } from "./PullProgress";

/** How many of a cloud connection's models are shown before "Show all":
 *  OpenRouter alone lists hundreds. Fills the grid's rows at two columns and
 *  at three. */
const CLOUD_TILES = 6;

const TAB_KEY = "loach.models.tab";

type ModelsTab = "all" | ModelSource;

/** The tab the user last picked, else every provider's. */
function readTab(): ModelsTab {
  try {
    const t = localStorage.getItem(TAB_KEY);
    return t === "engine" || t === "ollama" || t === "api" ? t : "all";
  } catch {
    return "all";
  }
}

/** What a tab without models says. */
const EMPTY: Record<ModelsTab, { title: string; description: string }> = {
  all: {
    title: "No models yet",
    description: "Download one to run on this computer, or connect a cloud provider with your API key.",
  },
  engine: {
    title: "No Loach Engine models yet",
    description: "Download one, and Loach Engine (llama.cpp + Lemonade) runs it on this computer.",
  },
  ollama: { title: "No Ollama models yet", description: "Models you download with Ollama appear here." },
  api: {
    title: "No cloud or API models yet",
    description: "Connect OpenAI, Anthropic, Gemini or another provider with your API key.",
  },
};

const TILE = "group relative flex h-full flex-col rounded-2xl border p-5 transition-colors";

/** The downloads `useLeftoverDownloads` last saw running, kept while the page
 *  is closed: one gone since has finished, and the models are listed again. */
let leftRunning: string[] = [];

/**
 * The Models page: every model there is to chat with, as tiles, a group per
 * connection in connection order, or one kind of provider's alone by the
 * switch at the top. A tile opens the model's settings (`ModelSettingsView`).
 * What's downloading comes first, a tile each, until the model is there. "Add
 * model" (`AddModelDialog`) is every way to get another.
 */
export function ModelsLibrary() {
  const loading = useModelsStore((s) => s.loading);
  const hydrate = useModelsStore((s) => s.hydrate);
  const refresh = useModelsStore((s) => s.refresh);
  const models = useModelsStore((s) => s.models);
  const failed = useModelsStore((s) => s.failed);
  const runs = useModelsStore((s) => s.runs);
  const connections = useProvidersStore((s) => s.connections);
  const [tab, setTabState] = useState<ModelsTab>(readTab);
  // The dialog, while it's open: on `source`'s tab when it names one.
  const [adding, setAdding] = useState<{ source?: ModelSource } | null>(null);
  const setTab = (t: ModelsTab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      // Not remembered, then.
    }
  };

  // Lazy hydrate on first mount.
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const inTab = (id: ProviderId) => tab === "all" || sourceOf(kindOf(id, connections)) === tab;
  // One that finished is the model's own tile by now.
  const downloads = Object.entries(runs).filter(([, r]) => r.finished !== "ok" && inTab(r.provider));
  const downloadingInto = (id: ProviderId) => downloads.some(([, r]) => r.provider === id);
  const has = (id: ProviderId) => models.some((m) => m.provider === id);
  // A cloud connection with nothing to show (no key yet) has no group, nor
  // has a local one whose first model is on its way.
  const groups = connections.filter(
    (c) => c.enabled && inTab(c.id) && (has(c.id) || c.id in failed || (isLocalKind(c.kind) && !downloadingInto(c.id))),
  );
  const nothing = tab === "all" ? models.length === 0 && Object.keys(failed).length === 0 : groups.length === 0;
  const add = (source?: ModelSource) => setAdding({ source });
  const addHere = () => add(tab === "all" ? undefined : tab);

  return (
    <Page
      after={
        <AddModelDialog open={adding !== null} source={adding?.source} onOpenChange={(open) => !open && setAdding(null)} />
      }
    >
      <PageHeader
        icon={Cpu}
        title="Models"
        description="The models you can chat with. Open one to set its system prompt and defaults."
        actions={
          <>
            <Button variant="outline" onClick={() => void refresh()} disabled={loading} title="Refresh model list">
              <RefreshCw className={cn(loading && "animate-spin")} />
              Refresh
            </Button>
            <Button onClick={addHere}>
              <Plus />
              Add model
            </Button>
          </>
        }
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as ModelsTab)}>
        <PageToolbar>
          <TabsList>
            <TabsTrigger value="all">All Providers</TabsTrigger>
            <TabsTrigger value="engine">Loach Engine</TabsTrigger>
            <TabsTrigger value="ollama">Ollama</TabsTrigger>
            <TabsTrigger value="api">Cloud & API</TabsTrigger>
          </TabsList>
        </PageToolbar>
        <TabsContent value={tab} className="mt-0 space-y-10">
          <Downloads
            runs={downloads}
            engine={connections.find((c) => c.enabled && c.kind === "engine" && inTab(c.id))}
          />
          {!nothing ? (
            groups.map((c) => <ModelGroup key={c.id} connection={c} onAdd={() => add(sourceOf(c.kind))} />)
          ) : loading ? (
            <LoadingGrid count={3} />
          ) : (
            downloads.length === 0 && (
              <EmptyState
                icon={<Cpu className="h-7 w-7 text-foreground/45" />}
                {...EMPTY[tab]}
                action={
                  <Button onClick={addHere}>
                    <Plus />
                    Add your first model
                  </Button>
                }
              />
            )
          )}
        </TabsContent>
      </Tabs>
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** One connection's models, under its name. */
function ModelGroup({ connection, onAdd }: { connection: ProviderConnection; onAdd: () => void }) {
  const all = useModelsStore((s) => s.models);
  const failed = useModelsStore((s) => s.failed[connection.id]);
  const loading = useModelsStore((s) => s.loading);
  const [showAll, setShowAll] = useState(false);
  const local = isLocalKind(connection.kind);
  // As the server lists them, a cloud connection's first few were whatever
  // came first: old, or image and speech models.
  const models = useMemo(
    () => (local ? all.filter((m) => m.provider === connection.id) : rankedModels(connection.id, all)),
    [local, all, connection.id],
  );

  return (
    <section>
      <SectionHeading
        title={pickerLabel(connection.id)}
        count={models.length}
        hint={connection.kind === "engine" ? "Runs on this computer" : undefined}
      />
      {models.length > 0 ? (
        <>
          <div className={PAGE_GRID}>
            {(local || showAll ? models : models.slice(0, CLOUD_TILES)).map((m) => (
              <ModelTile key={m.id} model={m} deletable={local} />
            ))}
          </div>
          {!local && models.length > CLOUD_TILES && (
            <Button variant="ghost" size="sm" className="mt-3" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${models.length}`}
            </Button>
          )}
        </>
      ) : failed && connection.kind !== "engine" ? (
        // Why there are none, as the connection's test says it.
        <ConnTestResult result={{ kind: "error", error: failed }} kind={connection.kind} providerLabel={connection.name} />
      ) : (
        !loading && (
          <EmptyState
            compact
            icon={<Cpu className="h-5 w-5 text-foreground/45" />}
            title={failed ? "Loach Engine couldn't list its models" : "No models downloaded yet"}
            description={failed ?? "Download one to run it on this computer."}
            action={
              failed ? undefined : (
                <Button variant="outline" onClick={onAdd}>
                  <Plus />
                  Add model
                </Button>
              )
            }
          />
        )
      )}
    </section>
  );
}

/** "262k", or "1M" for a million and up. */
function contextLabel(tokens: number): string {
  return tokens < 1_000_000 ? formatTokens(tokens) : `${Number((tokens / 1_000_000).toFixed(1))}M`;
}

function TileIcon({ name }: { name: string }) {
  return (
    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-foreground/[0.06] text-foreground/70">
      <ModelIcon name={name} className="h-[18px] w-[18px]" />
    </span>
  );
}

function ModelTile({ model, deletable }: { model: ModelInfo; deletable: boolean }) {
  const { confirm } = useConfirm();
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const deleteModel = useModelsStore((s) => s.deleteModel);
  const source = useProvidersStore((s) => sourceLabel(model.provider, s.connections));
  // An Ollama model's come with its details, once something has asked.
  const capabilities = useModelsStore((s) => s.modelCapabilities[model.id]) ?? model.capabilities;
  const context = useModelsStore((s) => s.modelContextMax[model.id]) ?? model.context_max;
  const embedding = isEmbeddingModel(model.id, capabilities, model.provider);
  // A cloud model's size is only that of the stub Ollama keeps for it.
  const cloud = model.provider === OLLAMA_ID && isCloudModel(model.id);
  const facts = [!cloud && model.size && formatBytes(model.size), context && `${contextLabel(context)} context`].filter(Boolean);

  const open = () => setViewingModel({ provider: model.provider, model: model.id });
  // From the chats canvas, outside any Space.
  const newChat = () => {
    useSpaceStore.getState().setViewingSpace(null);
    useUIStore.getState().setSidebarTab("chats");
    void useChatStore.getState().newSession({ spaceId: null, provider: model.provider as ProviderId, model: model.id });
  };
  const remove = async () => {
    if (await confirm(deleteModelPrompt(model.id, model.checkpoint))) void deleteModel(model.id, model.provider);
  };

  return (
    <article
      className={cn(TILE, "border-foreground/10 bg-foreground/[0.025] hover:border-foreground/20 hover:bg-foreground/[0.04]")}
    >
      {/* Opening the model is a button stretched over the tile, under its
          New chat and ⋯ buttons, as on a snippet's. */}
      <button
        type="button"
        onClick={open}
        aria-label={`Model settings: ${model.id}`}
        title={model.id}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <header className="flex items-start gap-3">
        <TileIcon name={model.id} />
        {/* Two lines: a name often ends in what tells it from the next one
            (its size, its quantization). */}
        <div className="min-w-0 flex-1 self-center">
          <h3 className="line-clamp-2 break-words text-md font-semibold leading-snug text-foreground/90">{model.label}</h3>
          <MadeBy name={model.id} className="block text-xs" />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Actions for ${model.id}`}
              className="relative -m-1 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!embedding && (
              <DropdownMenuItem onSelect={newChat}>
                <SquarePen className="h-4 w-4" /> New chat
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={open}>
              <Sliders className="h-4 w-4" /> Model settings
            </DropdownMenuItem>
            {deletable && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void remove()} className="text-destructive focus:text-destructive">
                  <Trash2 className="h-4 w-4" /> Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <p className="mt-2 text-[13px] tabular-nums text-foreground/60">
        <span className="font-medium text-foreground/80">{source}</span>
        {facts.map((f) => ` · ${f}`)}
      </p>

      <div className="flex-1" />

      <footer className="mt-4 flex min-h-11 items-center justify-between gap-2 border-t border-foreground/[0.06] pt-3">
        <div>
          <QuantBadge quant={model.quantization ?? quantOf(model.checkpoint)} />
        </div>
        {embedding ? (
          <span
            className="relative shrink-0 text-xs text-foreground/50"
            title="An embedding model: it can't chat. The Library uses one to search by meaning."
          >
            For Library search
          </span>
        ) : (
          <Button size="sm" variant="outline" onClick={newChat} className="relative h-8 shrink-0 gap-1 rounded-lg px-3 text-xs">
            <SquarePen className="h-3 w-3" />
            New chat
          </Button>
        )}
      </footer>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/** What's downloading, or stopped on the way. */
function Downloads({ runs, engine }: { runs: [string, AdminProgress][]; engine: ProviderConnection | undefined }) {
  const leftovers = useLeftoverDownloads(engine?.id);
  const count = runs.length + leftovers.jobs.length;
  if (count === 0) return null;
  return (
    <section>
      <SectionHeading title="Downloads" count={count} />
      <div className={PAGE_GRID}>
        {runs.map(([id, run]) => (
          <RunTile key={id} id={id} run={run} />
        ))}
        {engine &&
          leftovers.jobs.map((j) => (
            <LeftoverTile key={j.model} job={j} provider={engine.id} onRemoved={leftovers.reread} />
          ))}
      </div>
    </section>
  );
}

function RunTile({ id, run }: { id: string; run: AdminProgress }) {
  const cancelRun = useModelsStore((s) => s.cancelRun);
  const pauseRun = useModelsStore((s) => s.pauseRun);
  const resumeRun = useModelsStore((s) => s.resumeRun);
  const dismissRun = useModelsStore((s) => s.dismissRun);
  const running = run.finished === null;
  const paused = run.finished === "paused";
  return (
    <DownloadTile
      name={run.target}
      provider={run.provider}
      status={
        run.finished === "error"
          ? (run.error ?? "Couldn't download it")
          : run.finished === "cancelled"
            ? "Cancelled"
            : paused
              ? "Paused — what it downloaded is kept"
              : run.total > 0
                ? "Downloading"
                : run.status
      }
      failed={run.finished === "error"}
      // How far it is, once the size is known.
      amount={(running || paused) && run.total > 0 ? amountOf(run) : null}
      progress={(running || paused) && <PullProgress run={run} />}
      close={
        <TileButton
          label={`${running ? "Cancel" : "Dismiss"} ${run.target}`}
          onClick={() => (running ? void cancelRun(id) : dismissRun(id))}
        >
          <X className="h-4 w-4" />
        </TileButton>
      }
      action={
        running ? (
          <TileAction verb="Pause" name={run.target} icon={<Pause className="h-3 w-3" />} onClick={() => void pauseRun(id)} />
        ) : (
          <TileAction
            verb={paused ? "Resume" : "Retry"}
            name={run.target}
            icon={<Play className="h-3 w-3" />}
            onClick={() => void resumeRun(id)}
          />
        )
      }
    />
  );
}

/** A download the engine holds that no run here tracks (`useLeftoverDownloads`).
 *  A stopped one can be resumed, or removed with its partial files. */
function LeftoverTile({ job, provider, onRemoved }: { job: EngineDownload; provider: ProviderId; onRemoved: () => void }) {
  const { confirm } = useConfirm();
  const pullModel = useModelsStore((s) => s.pullModel);
  const remove = async () => {
    const ok = await confirm({
      title: `Remove the download of “${job.model}”?`,
      body: "Its partial files are deleted; downloading it again starts from the beginning.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (ok) notifyOnFail(engineDownloadRemove(job.model).finally(onRemoved), "remove the download");
  };
  return (
    <DownloadTile
      name={job.model}
      provider={provider}
      status={
        job.running
          ? "Downloading — started before this window reloaded"
          : job.status === "paused"
            ? "Paused"
            : job.status === "error"
              ? "Failed"
              : "Stopped"
      }
      amount={job.total > 0 ? amountOf(job) : null}
      progress={
        job.total > 0 && <PullProgress run={{ target: job.model, total: job.total, completed: job.completed }} />
      }
      close={
        !job.running && (
          <TileButton label={`Remove the download of ${job.model}`} onClick={() => void remove()} destructive>
            <Trash2 className="h-4 w-4" />
          </TileButton>
        )
      }
      action={
        !job.running && (
          <TileAction
            verb="Resume"
            name={job.model}
            icon={<Play className="h-3 w-3" />}
            onClick={() => void pullModel(job.model, provider)}
          />
        )
      }
    />
  );
}

/** "1.2 GB of 5.9 GB · 20%". */
function amountOf(d: { completed: number; total: number }): string {
  return `${formatBytes(d.completed)} of ${formatBytes(d.total)} · ${pullPercent(d)}%`;
}

/** Drawn dashed, as a model that isn't there yet. */
function DownloadTile({
  name,
  provider,
  status,
  failed = false,
  amount,
  progress,
  close,
  action,
}: {
  name: string;
  provider: ProviderId;
  status: string;
  failed?: boolean;
  amount: string | null;
  progress: React.ReactNode;
  close: React.ReactNode;
  action: React.ReactNode;
}) {
  const source = useProvidersStore((s) => sourceLabel(provider, s.connections));
  return (
    <article className={cn(TILE, "border-dashed", failed ? "border-destructive/40 bg-destructive/[0.04]" : "border-foreground/15")}>
      <header className="flex items-start gap-3">
        <TileIcon name={name} />
        <div className="min-w-0 flex-1 self-center">
          <h3 title={name} className="line-clamp-2 break-words text-md font-semibold leading-snug text-foreground/90">
            {name}
          </h3>
          <MadeBy name={name} className="block text-xs" />
        </div>
        {close}
      </header>
      {/* Cut to three lines: the whole of a long error on hover. */}
      <p
        title={failed ? status : undefined}
        className={cn("mt-2 line-clamp-3 break-words text-[13px]", failed ? "text-destructive" : "text-foreground/60")}
      >
        <span className="font-medium text-foreground/80">{source}</span> · {status}
      </p>
      <div className="flex-1" />
      {progress && <div className="mt-4">{progress}</div>}
      <footer className="mt-3 flex min-h-8 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-2xs tabular-nums text-foreground/50">{amount}</span>
        {action}
      </footer>
    </article>
  );
}

function TileButton({
  label,
  onClick,
  destructive = false,
  children,
}: {
  label: string;
  onClick: () => void;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cn(
        "-m-1 shrink-0 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10",
        destructive ? "hover:text-destructive" : "hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** A tile's button; `name` tells a screen reader which download it's for. */
function TileAction({ verb, name, icon, onClick }: { verb: string; name: string; icon: React.ReactNode; onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={onClick}
      aria-label={`${verb} ${name}`}
      className="h-8 shrink-0 gap-1 rounded-lg px-3 text-xs"
    >
      {icon}
      {verb}
    </Button>
  );
}

/** Downloads the engine holds that no run in the store tracks: paused ones
 *  whose tile was dismissed, and ones a reload of the window lost (it keeps
 *  them while it runs; a restart of the engine forgets them, and their
 *  partial files stay for a later download to resume from). Not a stopped one
 *  whose model is installed after all. `provider`: Loach Engine's
 *  connection, while it has one. */
function useLeftoverDownloads(provider: ProviderId | undefined): { jobs: EngineDownload[]; reread: () => void } {
  const models = useModelsStore((s) => s.models);
  const runs = useModelsStore((s) => s.runs);
  const tracked = new Set(Object.values(runs).flatMap((r) => (r.provider === provider ? [r.target] : [])));
  const [jobs, setJobs] = useState<EngineDownload[]>([]);
  const [tick, setTick] = useState(0);
  // Read again at once when a run comes or goes: one dismissed hands its
  // download to this list, which would otherwise show the last poll's state.
  const trackedKey = [...tracked].sort().join("\n");

  useEffect(() => {
    if (!provider) return;
    let cancelled = false;
    const read = () =>
      engineDownloads()
        .then((list) => {
          if (cancelled) return;
          const finished = leftRunning.some((m) => !list.some((j) => j.model === m));
          leftRunning = list.filter((j) => j.running && !tracked.has(j.model)).map((j) => j.model);
          // A stopped engine lists none either, and asking it for its models
          // would start it.
          if (finished && useEngineStore.getState().status?.state === "ready") void useModelsStore.getState().refresh();
          setJobs(list);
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
  }, [provider, tick, trackedKey]);

  const installed = new Set(models.flatMap((m) => (m.provider === provider ? [m.id] : [])));
  return {
    jobs: provider ? jobs.filter((j) => !tracked.has(j.model) && (j.running || !installed.has(j.model))) : [],
    reread: () => setTick((t) => t + 1),
  };
}
