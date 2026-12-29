import { useMemo, useState } from "react";
import { ArrowLeft, Cloud, Cpu, Download, ExternalLink as ExternalLinkIcon, FileDown, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { EmptyState, MetaChip, SectionHeading } from "@/components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConnTestResult } from "@/components/settings/ConnTest";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import type { AdminProgress } from "@/stores/modelsStore";
import { useProvidersStore, type ModelSource } from "@/stores/providersStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import {
  BUILTIN_CATALOG,
  hfDownloadName,
  parseHfRepo,
  type CatalogFamily,
  type CatalogModel,
} from "@/lib/builtinCatalog";
import { fullOllamaTag } from "@/lib/modelChoice";
import { OLLAMA_CATALOG } from "@/lib/ollamaCatalog";
import { pullPercent } from "@/lib/usePullRuns";
import { builtinImportGguf, builtinVariants, openExternal } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { OLLAMA_ID, type HfSource, type HfVariants, type ProviderConnection } from "@/types";

/** A list to download from: one bordered card, a row each. */
const LIST = "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]";

/**
 * "Add model" on the Models page, a tab for each kind of provider: the
 * built-in engine's recommended models (`lib/builtinCatalog.ts`), any
 * Hugging Face repo or a GGUF file; Ollama's (`lib/ollamaCatalog.ts`) or any
 * tag of its library; and the way to an API provider's setup.
 *
 * Starting a download closes it: the page behind shows how far it is.
 */
export function AddModelDialog({
  open,
  source,
  onOpenChange,
}: {
  open: boolean;
  /** The tab it opens on; the first local kind set up when it's not given. */
  source?: ModelSource;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Add model</DialogTitle>
          <DialogDescription>Download one to run on this computer, or connect a cloud provider.</DialogDescription>
        </DialogHeader>
        <Sources source={source} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function Sources({ source, onClose }: { source?: ModelSource; onClose: () => void }) {
  const connections = useProvidersStore((s) => s.connections);
  const builtin = connections.find((c) => c.enabled && c.kind === "builtin");
  const ollama = connections.find((c) => c.enabled && c.kind === "ollama");
  const engine = useEngineStore((s) => s.status);

  const openProviders = () => {
    onClose();
    useUIStore.getState().openSettingsTab("providers");
  };

  return (
    <Tabs defaultValue={source ?? (builtin || !ollama ? "builtin" : "ollama")}>
      <TabsList>
        <TabsTrigger value="builtin">Built-in</TabsTrigger>
        <TabsTrigger value="ollama">Ollama</TabsTrigger>
        <TabsTrigger value="api">API</TabsTrigger>
      </TabsList>
      {/* One height for every tab, or the centred dialog would jump. The
          padding keeps focus rings from being cut off. */}
      <div className="-mx-1 mt-3 h-[440px] max-h-[60vh] overflow-y-auto p-1">
        {/* Kept while another tab is open: a looked-up repo stays listed. */}
        <TabsContent value="builtin" forceMount className="mt-0 data-[state=inactive]:hidden">
          {builtin ? (
            <Builtin connection={builtin} onClose={onClose} />
          ) : engine?.state === "unsupported" ? (
            <EmptyState
              icon={<Cpu className="h-7 w-7 text-foreground/45" />}
              title="The built-in engine can't run here"
              description={engine.reason}
            />
          ) : (
            // It has no connection until it's installed, or one that's
            // switched off.
            <EmptyState
              icon={<Cpu className="h-7 w-7 text-foreground/45" />}
              title="Run models on this computer"
              description="Loach's built-in engine needs no separate app. Set it up, or switch it on, in Settings."
              action={<Button onClick={openProviders}>Open Settings</Button>}
            />
          )}
        </TabsContent>
        <TabsContent value="ollama" className="mt-0">
          {ollama ? (
            <Ollama connection={ollama} onClose={onClose} />
          ) : (
            <EmptyState
              icon={<Cpu className="h-7 w-7 text-foreground/45" />}
              title="Ollama is switched off"
              description="Switch it on in Settings to use and download its models here."
              action={<Button onClick={openProviders}>Open Settings</Button>}
            />
          )}
        </TabsContent>
        <TabsContent value="api" className="mt-0">
          <EmptyState
            icon={<Cloud className="h-7 w-7 text-foreground/45" />}
            title="Connect an API provider"
            description="OpenAI, Anthropic, Gemini or another: add it with your API key, and its models appear on the Models page. Nothing is downloaded."
            action={<Button onClick={openProviders}>Open Settings</Button>}
          />
        </TabsContent>
      </div>
    </Tabs>
  );
}

/** What a local connection has: the models installed, the ones downloading or
 *  paused (not offered again: a second pull would share its job), and what
 *  each was downloaded from. Ollama's go by their full tags. */
function useLocalModels(provider: string) {
  const models = useModelsStore((s) => s.models);
  const runs = useModelsStore((s) => s.runs);
  return useMemo(() => {
    const name = (id: string) => (provider === OLLAMA_ID ? fullOllamaTag(id) : id);
    const mine = models.filter((m) => m.provider === provider);
    const pulls = Object.values(runs).filter((r) => r.provider === provider);
    return {
      installed: new Set(mine.map((m) => name(m.id))),
      busy: new Map(pulls.filter((r) => r.finished === null || r.finished === "paused").map((r) => [name(r.target), r])),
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
  title,
  onDownload,
}: {
  installed: boolean;
  /** Its download, while it runs or is paused. */
  run: AdminProgress | undefined;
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
    <Button size="sm" variant="outline" className="shrink-0" title={title} onClick={onDownload}>
      <Download />
      Download
    </Button>
  );
}

/** The models a tab recommends, by family, a row each with a link to its page. */
function Recommended({
  families,
  installed,
  busy,
  site,
  onDownload,
}: {
  families: CatalogFamily[];
  installed: Set<string>;
  busy: Map<string, AdminProgress>;
  /** Where their pages are. */
  site: string;
  onDownload: (model: CatalogModel) => void;
}) {
  return (
    <div className="space-y-5">
      {families.map(({ family, models }) => (
        <section key={family} aria-label={family}>
          <h4 className="mb-2 text-sm font-medium text-foreground/90">{family}</h4>
          <ul className={LIST}>
            {models.map((m) => {
              const size = formatBytes(m.sizeGb * 1e9);
              return (
                <li key={m.tag} className="flex min-h-12 items-center gap-3 px-4 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm text-foreground/80" title={m.tag}>
                        {m.label}
                      </span>
                      <button
                        type="button"
                        onClick={() => void openExternal(m.url)}
                        aria-label={`${family} ${m.label} on ${site}`}
                        title={`Open its page on ${site}`}
                        className="-m-1 shrink-0 rounded-md p-1 text-foreground/40 transition-colors hover:bg-foreground/10 hover:text-foreground"
                      >
                        <ExternalLinkIcon className="h-3.5 w-3.5" />
                      </button>
                      {m.note && <MetaChip>{m.note}</MetaChip>}
                    </div>
                    {m.unavailable && <p className="mt-0.5 text-xs text-foreground/50">{m.unavailable}</p>}
                  </div>
                  <span className="w-16 shrink-0 text-right text-xs tabular-nums text-foreground/50">{size}</span>
                  <div className="flex w-32 shrink-0 justify-end">
                    {!m.unavailable && (
                      <DownloadAction
                        installed={installed.has(m.tag)}
                        run={busy.get(m.tag)}
                        title={`Download ${m.tag} (${size})`}
                        onDownload={() => onDownload(m)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Back from an import to the recommended models. */
function ImportHeading({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="mb-3 flex min-h-8 items-center gap-2">
      <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Back to the recommended models" onClick={onBack}>
        <ArrowLeft />
      </Button>
      <h3 className="text-sm font-medium text-foreground/85">{title}</h3>
    </div>
  );
}

function Builtin({ connection, onClose }: { connection: ProviderConnection; onClose: () => void }) {
  const pullModel = useModelsStore((s) => s.pullModel);
  const { installed, busy, checkpoints } = useLocalModels(connection.id);
  const [fromHf, setFromHf] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = (name: string, hf?: HfSource) => {
    void pullModel(name, connection.id, hf);
    onClose();
  };
  const importGguf = async () => {
    setImporting(true);
    setError(null);
    try {
      const name = await builtinImportGguf();
      if (!name) return;
      onClose();
      await useModelsStore.getState().refresh();
      useToastStore.getState().push({ kind: "info", title: `Added “${name}”`, body: "It runs from the file you picked: keep it where it is." });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  if (fromHf) {
    return (
      <>
        <ImportHeading title="Import from Hugging Face" onBack={() => setFromHf(false)} />
        <HuggingFace installed={installed} checkpoints={checkpoints} busy={busy} onDownload={download} />
      </>
    );
  }
  return (
    <>
      <SectionHeading
        level={3}
        title="Recommended"
        action={
          <>
            <Button variant="outline" size="sm" onClick={() => setFromHf(true)}>
              <Search />
              Import from Hugging Face
            </Button>
            <Button variant="outline" size="sm" disabled={importing} onClick={() => void importGguf()}>
              {importing ? <Loader2 className="animate-spin" /> : <FileDown />}
              Import GGUF
            </Button>
          </>
        }
      />
      {error && (
        <p role="alert" className="mb-3 text-xs leading-relaxed text-destructive">
          {error}
        </p>
      )}
      <Recommended
        families={BUILTIN_CATALOG}
        installed={installed}
        busy={busy}
        site="Hugging Face"
        onDownload={(m) => download(m.tag, m.hf)}
      />
    </>
  );
}

/** A Hugging Face GGUF repo: its quantizations with their sizes, any one
 *  downloaded and registered under its own name. */
function HuggingFace({
  installed,
  checkpoints,
  busy,
  onDownload,
}: {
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
          autoFocus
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
        Lists the repo's versions, to download the one you pick. The built-in engine runs GGUF models; find a repo on{" "}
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
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground/85" title={v.name}>
                      {v.name}
                    </span>
                    <span className="w-16 shrink-0 text-right text-xs tabular-nums text-foreground/50">
                      {v.size_bytes > 0 ? formatBytes(v.size_bytes) : "—"}
                    </span>
                    <div className="flex w-32 shrink-0 justify-end">
                      <DownloadAction
                        installed={installed.has(name)}
                        run={busy.get(name)}
                        title={`Download as ${name}`}
                        onDownload={() => onDownload(name, { checkpoint: `${found.checkpoint}:${v.name}`, mmproj, embedding })}
                      />
                    </div>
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
  const { installed, busy } = useLocalModels(connection.id);
  const [byTag, setByTag] = useState(false);
  const [tag, setTag] = useState("");

  const start = (typed: string) => {
    const name = typed.trim();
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
      {byTag ? (
        <>
          <ImportHeading title="Import from Ollama Library" onBack={() => setByTag(false)} />
          <div className="flex gap-2">
            <Input
              autoFocus
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              onKeyDown={(e) => {
                // The Enter that confirms an IME candidate isn't a download.
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === "Enter") start(tag);
              }}
              placeholder="Model tag, e.g. llama3.1:8b"
              aria-label="Ollama model tag"
              className="h-9 rounded-lg text-sm"
            />
            <Button className="h-9 gap-1.5 rounded-lg px-4" disabled={!tag.trim()} onClick={() => start(tag)}>
              <Download className="h-3.5 w-3.5" />
              Download
            </Button>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-foreground/50">
            Any tag from <ExternalLink url="https://ollama.com/library">ollama.com/library</ExternalLink>.
          </p>
        </>
      ) : (
        <>
          <SectionHeading
            level={3}
            title="Recommended"
            action={
              <Button variant="outline" size="sm" onClick={() => setByTag(true)}>
                <Search />
                Import from Ollama Library
              </Button>
            }
          />
          <Recommended
            families={OLLAMA_CATALOG}
            installed={installed}
            busy={busy}
            site="ollama.com"
            onDownload={(m) => start(m.tag)}
          />
        </>
      )}
    </>
  );
}
