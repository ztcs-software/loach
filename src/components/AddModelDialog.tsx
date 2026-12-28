import { useMemo, useState } from "react";
import { Cloud, Cpu, Download, Loader2, Search, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { EmptyState, MetaChip } from "@/components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FitBadge } from "@/components/FitBadge";
import { ConnTestResult } from "@/components/settings/ConnTest";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import type { AdminProgress } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useUIStore } from "@/stores/uiStore";
import { BUILTIN_CATALOG, BUILTIN_VARIANTS, hfDownloadName, parseHfRepo } from "@/lib/builtinCatalog";
import {
  bytesToGb,
  classifyFit,
  formatGb,
  fullOllamaTag,
  recommendVariant,
  type HostCapacity,
} from "@/lib/modelChoice";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { pullPercent } from "@/lib/usePullRuns";
import { builtinVariants, openExternal } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import type { HfSource, HfVariants, ProviderConnection } from "@/types";

const BYTES_PER_GIB = 1024 ** 3;

/** A list to download from: one bordered card, a row each. */
const LIST = "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]";

/**
 * "Add model" on the Models page, a tab for each place models come from: the
 * built-in engine's curated catalog (`lib/builtinCatalog.ts`), a Hugging Face
 * repo, an Ollama tag, and the way to a cloud provider's setup.
 *
 * Starting a download closes it: the page behind shows how far it is.
 */
export function AddModelDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Add model</DialogTitle>
          <DialogDescription>Download one to run on this computer, or connect a cloud provider.</DialogDescription>
        </DialogHeader>
        <Sources onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function Sources({ onClose }: { onClose: () => void }) {
  const connections = useProvidersStore((s) => s.connections);
  const builtin = connections.find((c) => c.enabled && c.kind === "builtin");
  const ollama = connections.find((c) => c.enabled && c.kind === "ollama");
  // The built-in engine has no connection until it's installed: say where
  // it's set up instead, where this system can run it.
  const engineOffer = useEngineStore((s) => s.status?.state === "not_installed");
  const pullModel = useModelsStore((s) => s.pullModel);
  const { host } = useHostCapacity();
  const { installed, busy, checkpoints } = useBuiltinModels(builtin?.id);

  const openProviders = () => {
    onClose();
    useUIStore.getState().openSettingsTab("providers");
  };
  const downloadBuiltin = (name: string, hf?: HfSource) => {
    if (!builtin) return;
    void pullModel(name, builtin.id, hf);
    onClose();
  };

  return (
    <Tabs defaultValue={builtin ? "recommended" : ollama ? "ollama" : engineOffer ? "recommended" : "cloud"}>
      <TabsList>
        {(builtin || engineOffer) && <TabsTrigger value="recommended">Recommended</TabsTrigger>}
        {builtin && <TabsTrigger value="huggingface">Hugging Face</TabsTrigger>}
        {ollama && <TabsTrigger value="ollama">{ollama.name}</TabsTrigger>}
        <TabsTrigger value="cloud">Cloud</TabsTrigger>
      </TabsList>
      {/* One height for every tab, or the centred dialog would jump. The
          padding keeps focus rings from being cut off. */}
      <div className="-mx-1 mt-3 h-[440px] max-h-[60vh] overflow-y-auto p-1">
        {(builtin || engineOffer) && (
          <TabsContent value="recommended" className="mt-0">
            {builtin ? (
              <Recommended host={host} installed={installed} busy={busy} onDownload={downloadBuiltin} />
            ) : (
              <EmptyState
                icon={<Cpu className="h-7 w-7 text-foreground/45" />}
                title="Run models on this computer"
                description="Loach's built-in engine needs no separate app. It's downloaded once you set it up."
                action={<Button onClick={openProviders}>Set it up in Settings</Button>}
              />
            )}
          </TabsContent>
        )}
        {builtin && (
          // Kept while another tab is open: a looked-up repo stays listed.
          <TabsContent value="huggingface" forceMount className="mt-0 data-[state=inactive]:hidden">
            <HuggingFace
              host={host}
              installed={installed}
              checkpoints={checkpoints}
              busy={busy}
              onDownload={downloadBuiltin}
            />
          </TabsContent>
        )}
        {ollama && (
          <TabsContent value="ollama" className="mt-0">
            <Ollama connection={ollama} onClose={onClose} />
          </TabsContent>
        )}
        <TabsContent value="cloud" className="mt-0">
          <EmptyState
            icon={<Cloud className="h-7 w-7 text-foreground/45" />}
            title="Connect a cloud provider"
            description="OpenAI, Anthropic, Gemini or another: add it with your API key, and its models appear on the Models page. Nothing is downloaded."
            action={<Button onClick={openProviders}>Open Settings</Button>}
          />
        </TabsContent>
      </div>
    </Tabs>
  );
}

/** What the built-in engine has: the models installed, the ones downloading
 *  or paused (not offered again: a second pull would share its job), and what
 *  each was downloaded from. */
function useBuiltinModels(provider: string | undefined) {
  const models = useModelsStore((s) => s.models);
  const runs = useModelsStore((s) => s.runs);
  return useMemo(() => {
    const mine = models.filter((m) => m.provider === provider);
    const pulls = Object.values(runs).filter((r) => r.provider === provider);
    return {
      installed: new Set(mine.map((m) => m.id)),
      busy: new Map(pulls.filter((r) => r.finished === null || r.finished === "paused").map((r) => [r.target, r])),
      checkpoints: new Map([
        ...mine.flatMap((m) => (m.checkpoint ? [[m.id, m.checkpoint] as const] : [])),
        ...pulls.flatMap((r) => (r.hf ? [[r.target, r.hf.checkpoint] as const] : [])),
      ]),
    };
  }, [models, runs, provider]);
}

/** The end of a row: Download, how far it is, or that it's here already. */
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
      {host && (
        <p className="mb-3 text-xs text-foreground/50">
          Sized for this machine: {host.vramBytes ? `${formatGb(bytesToGb(host.vramBytes))} of graphics memory, ` : ""}
          {formatGb(bytesToGb(host.totalRamBytes))} of RAM.
        </p>
      )}
      <ul className={LIST}>
        {rows.map(({ v, name, fit }) => (
          <li key={v.tag} className="flex min-h-12 items-center gap-3 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="w-60 shrink-0 truncate text-sm font-medium text-foreground/90" title={v.tag}>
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
            <span className="w-14 shrink-0 text-right text-xs tabular-nums text-foreground/50">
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
function HuggingFace({
  host,
  installed,
  checkpoints,
  busy,
  onDownload,
}: {
  host: HostCapacity | null;
  installed: Set<string>;
  checkpoints: Map<string, string>;
  busy: Map<string, AdminProgress>;
  onDownload: (name: string, hf: HfSource) => void;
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
    <>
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
        Lists the repo's versions, to download the one you pick. The built-in engine runs any GGUF model; find a repo on{" "}
        <ExternalLink url="https://huggingface.co/models?library=gguf">huggingface.co</ExternalLink>.
      </p>
      {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
      {found && (
        <div className="mt-4">
          <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-foreground/60">
            <span className="font-medium text-foreground/80">{found.checkpoint}</span>
            {mmproj && <MetaChip>vision</MetaChip>}
            {embedding && <MetaChip>embedding</MetaChip>}
            <span>· {found.variants.length} variant{found.variants.length === 1 ? "" : "s"}</span>
          </div>
          {found.variants.length === 0 ? (
            <p className="text-xs text-foreground/55">This repo has no variant the built-in engine can run.</p>
          ) : (
            <ul className={LIST}>
              {found.variants.map((v) => {
                const name = hfDownloadName(found, v.name, checkpoints);
                return (
                  <li key={v.name} className="flex min-h-12 items-center gap-3 px-4 py-2">
                    <span className="w-32 shrink-0 truncate font-mono text-xs text-foreground/85" title={v.name}>
                      {v.name}
                    </span>
                    <span className="w-16 shrink-0 text-xs tabular-nums text-foreground/50">
                      {v.size_bytes > 0 ? formatBytes(v.size_bytes) : "—"}
                    </span>
                    <span className="min-w-0 flex-1">
                      {host && v.size_bytes > 0 && (
                        <FitBadge fit={classifyFit({ sizeGb: v.size_bytes / BYTES_PER_GIB }, host)} />
                      )}
                    </span>
                    <DownloadAction
                      installed={installed.has(name)}
                      run={busy.get(name)}
                      title={`Download as ${name}`}
                      onDownload={() => onDownload(name, { checkpoint: `${found.checkpoint}:${v.name}`, mmproj, embedding })}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </>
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

function Ollama({ connection, onClose }: { connection: ProviderConnection; onClose: () => void }) {
  const failed = useModelsStore((s) => s.failed[connection.id]);
  const pullModel = useModelsStore((s) => s.pullModel);
  const [tag, setTag] = useState("");

  const start = () => {
    const name = tag.trim();
    if (!name) return;
    // Not a second pull of a tag already downloading, whose tile the page
    // shows: cancelling either would unpin the tag under the other. As
    // onboarding's `startPull` guards it.
    const live = Object.values(useModelsStore.getState().runs).some(
      (r) => r.provider === connection.id && fullOllamaTag(r.target) === fullOllamaTag(name) && r.finished === null,
    );
    if (!live) void pullModel(name, connection.id);
    onClose();
  };

  return (
    <>
      {failed && (
        <div className="mb-4">
          <ConnTestResult result={{ kind: "error", error: failed }} kind={connection.kind} providerLabel={connection.name} />
        </div>
      )}
      <div className="flex gap-2">
        <Input
          value={tag}
          onChange={(e) => setTag(e.target.value)}
          onKeyDown={(e) => {
            // The Enter that confirms an IME candidate isn't a download.
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter") start();
          }}
          placeholder="Model tag, e.g. llama3.1:8b"
          aria-label="Ollama model tag"
          className="h-9 rounded-lg text-sm"
        />
        <Button className="h-9 gap-1.5 rounded-lg px-4" disabled={!tag.trim()} onClick={start}>
          <Download className="h-3.5 w-3.5" />
          Download
        </Button>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/50">
        Any tag from <ExternalLink url="https://ollama.com/library">ollama.com/library</ExternalLink>.
      </p>
    </>
  );
}
