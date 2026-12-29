import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronDown,
  Citrus,
  Cloud,
  Cpu,
  Download,
  ExternalLink as ExternalLinkIcon,
  FileDown,
  Import,
  Info,
  Loader2,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { EmptyState, SectionHeading } from "@/components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MadeBy, MakerLogo, ModelIcon } from "@/components/ModelIcon";
import { QuantBadge } from "@/components/QuantBadge";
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
  quantOf,
  searchLemonade,
  type CatalogFamily,
  type CatalogModel,
} from "@/lib/builtinCatalog";
import { fullOllamaTag } from "@/lib/modelChoice";
import { OLLAMA_CATALOG } from "@/lib/ollamaCatalog";
import { pullPercent } from "@/lib/usePullRuns";
import { builtinCatalog, builtinImportGguf, builtinVariants, openExternal } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { cn } from "@/lib/utils";
import { OLLAMA_ID, type HfSource, type HfVariants, type LemonadeModel, type ProviderConnection } from "@/types";

const RECOMMENDED_HINT = "An up-to-date selection of smaller LLMs for personal hardware";

/** A list to download from: one bordered card, a row each. */
const LIST = "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]";

/**
 * "Add model" on the Models page, a tab for each kind of provider: the
 * built-in engine's recommended models (`lib/builtinCatalog.ts`), and "Import from…"
 * for any other; Ollama's (`lib/ollamaCatalog.ts`) or any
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
        <TabsTrigger value="api">Cloud & API</TabsTrigger>
      </TabsList>
      {/* One height for every tab, or the centred dialog would jump. The
          padding keeps focus rings from being cut off. */}
      <div className="-mx-1 mt-3 h-[440px] max-h-[60vh] overflow-y-auto p-1">
        <TabsContent value="builtin" className="mt-0">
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
            title="Connect a cloud or API provider"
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

function PageLink({ url, name, site }: { url: string; name: string; site: string }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(url)}
      aria-label={`${name} on ${site}`}
      title={`Open its page on ${site}`}
      className="-m-1 shrink-0 rounded-md p-1 text-foreground/40 transition-colors hover:bg-foreground/10 hover:text-foreground"
    >
      <ExternalLinkIcon className="h-3.5 w-3.5" />
    </button>
  );
}

/** The models a tab recommends: a row per family, which opens to its sizes, each
 *  with a link to its page. */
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
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return (
    <ul className={LIST}>
      {families.map(({ family, models }) => {
        // What the closed row would hide.
        const here = models.filter((m) => installed.has(m.tag)).length;
        const coming = models.filter((m) => busy.has(m.tag)).length;
        const facts = [
          here > 0 && `${here} installed`,
          coming > 0 && `${coming} in progress`,
          `${models.length} ${models.length === 1 ? "variant" : "variants"}`,
        ].filter(Boolean);
        return (
          <li key={family}>
            <h4>
              <button
                type="button"
                aria-expanded={!!open[family]}
                onClick={() => setOpen((o) => ({ ...o, [family]: !o[family] }))}
                className="flex min-h-12 w-full items-center gap-2 px-4 py-2 text-left text-sm font-medium text-foreground/90 transition-colors hover:bg-foreground/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronDown
                  className={cn("h-3.5 w-3.5 shrink-0 text-foreground/45 transition-transform", !open[family] && "-rotate-90")}
                />
                <ModelIcon name={family} className="h-4 w-4 text-foreground/70" />
                <span className="min-w-0 flex-1">
                  {family} <MadeBy name={family} />
                </span>
                <span className="shrink-0 text-xs font-normal text-foreground/50">{facts.join(" · ")}</span>
              </button>
            </h4>
            {open[family] && (
              // Their labels start under the family's name.
              <ul className="divide-y divide-foreground/[0.06] border-t border-foreground/[0.06]">
                {models.map((m) => {
                  const size = formatBytes(m.sizeGb * 1e9);
                  return (
                    <li key={m.tag} className="flex min-h-12 items-center gap-3 py-2 pl-[3.875rem] pr-4">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="truncate text-sm text-foreground/80" title={m.tag}>
                          {m.label}
                        </span>
                        <PageLink url={m.url} name={`${family} ${m.label}`} site={site} />
                        <QuantBadge quant={m.quant} />
                      </div>
                      <span className="w-16 shrink-0 text-right text-xs tabular-nums text-foreground/50">{size}</span>
                      <div className="flex w-32 shrink-0 justify-end">
                        <DownloadAction
                          installed={installed.has(m.tag)}
                          run={busy.get(m.tag)}
                          title={`Download ${m.tag} (${size})`}
                          onDownload={() => onDownload(m)}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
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

/** The bar under a recommended list: where to get what it doesn't have. */
function MissingModel({ children }: { children: ReactNode }) {
  return (
    <div className="mt-3 flex items-center gap-3 rounded-2xl border border-foreground/10 bg-foreground/[0.03] px-4 py-3 text-xs text-foreground/70">
      <Info className="h-4 w-4 shrink-0 text-foreground/45" />
      <p>Model or quantization missing? {children}</p>
    </div>
  );
}

function MissingLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-foreground/90 underline underline-offset-2 hover:text-foreground"
    >
      {children}
    </button>
  );
}

type ImportKind = "hf" | "lemonade" | "gguf";

/** What "Import from…" offers, each in a pop-up of its own. */
const IMPORTS: Record<ImportKind, { label: string; description: string; icon: ComponentType<{ className?: string }> }> = {
  hf: {
    label: "Hugging Face",
    description: "Paste a repo's link and pick which of its versions to download.",
    icon: (props) => <MakerLogo logo="huggingface" {...props} />,
  },
  lemonade: {
    label: "Lemonade catalog",
    description: "Download any model from the catalog of the engine Loach runs on.",
    icon: Citrus,
  },
  gguf: {
    label: "GGUF file",
    description: "Run a model file that's already on this computer.",
    icon: FileDown,
  },
};

function Builtin({ connection, onClose }: { connection: ProviderConnection; onClose: () => void }) {
  const pullModel = useModelsStore((s) => s.pullModel);
  const { installed, busy, checkpoints } = useLocalModels(connection.id);
  // Which pop-up; it keeps its contents while it fades out.
  const [kind, setKind] = useState<ImportKind>("hf");
  const [importing, setImporting] = useState(false);

  const openImport = (k: ImportKind) => {
    setKind(k);
    setImporting(true);
  };
  const close = () => {
    setImporting(false);
    onClose();
  };
  const download = (name: string, hf?: HfSource) => {
    void pullModel(name, connection.id, hf);
    close();
  };

  return (
    <>
      <SectionHeading
        level={3}
        title="Recommended"
        hint={RECOMMENDED_HINT}
        action={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm">
                <Import />
                Import from…
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {(Object.keys(IMPORTS) as ImportKind[]).map((k) => {
                const { label, icon: Icon } = IMPORTS[k];
                return (
                  <DropdownMenuItem key={k} onSelect={() => openImport(k)}>
                    <Icon className="h-4 w-4" /> {label}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <Recommended
        families={BUILTIN_CATALOG}
        installed={installed}
        busy={busy}
        site="Hugging Face"
        onDownload={(m) => download(m.tag, m.hf)}
      />
      <MissingModel>
        Download it from <MissingLink onClick={() => openImport("hf")}>Hugging Face</MissingLink> or{" "}
        <MissingLink onClick={() => openImport("lemonade")}>Lemonade's catalog</MissingLink>, or{" "}
        <MissingLink onClick={() => openImport("gguf")}>import a GGUF file</MissingLink>.
      </MissingModel>
      <Dialog open={importing} onOpenChange={setImporting}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Import from {IMPORTS[kind].label}</DialogTitle>
            <DialogDescription>{IMPORTS[kind].description}</DialogDescription>
          </DialogHeader>
          {/* Or a long name would widen the dialog's grid past its edge. */}
          <div className="min-w-0">
            {kind === "hf" ? (
              <HuggingFace installed={installed} checkpoints={checkpoints} busy={busy} onDownload={download} />
            ) : kind === "lemonade" ? (
              <Lemonade installed={installed} busy={busy} onDownload={download} />
            ) : (
              <GgufFile onImported={close} />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Lemonade's catalog: the models it can download by name, found by one or
 *  by a link. */
function Lemonade({
  installed,
  busy,
  onDownload,
}: {
  installed: Set<string>;
  busy: Map<string, AdminProgress>;
  onDownload: (name: string) => void;
}) {
  const [input, setInput] = useState("");
  const [models, setModels] = useState<LemonadeModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    builtinCatalog().then(setModels, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  const found = useMemo(() => searchLemonade(models ?? [], input), [models, input]);

  return (
    <>
      <Input
        autoFocus
        value={input}
        onChange={(e) => setInput(e.target.value)}
        placeholder="Link, lemonade pull command or name"
        aria-label="Lemonade model"
        className="h-9 rounded-lg text-sm"
      />
      <p className="mt-2 text-xs leading-relaxed text-foreground/50">
        Copy a model's link or its command from{" "}
        <ExternalLink url="https://lemonade-server.ai/models.html">lemonade-server.ai</ExternalLink>, or type part of its name.
      </p>
      {/* One height, or the centred dialog would jump as the user types. */}
      <div className="mt-4 h-[340px] max-h-[45vh]">
        {error ? (
          <p role="alert" className="text-xs leading-relaxed text-destructive">
            {error}
          </p>
        ) : !models ? (
          <Loader2 aria-label="Loading the catalog" className="mx-auto mt-10 h-5 w-5 animate-spin text-foreground/45" />
        ) : found.length === 0 ? (
          <p className="text-xs leading-relaxed text-foreground/55">
            Nothing in this engine's catalog matches. The site may list newer models: try Import from Hugging Face.
          </p>
        ) : (
          <ul className={cn(LIST, "max-h-full overflow-y-auto")}>
            {found.map((m) => (
              <li key={m.id} className="flex min-h-12 items-center gap-3 px-4 py-2">
                <ModelIcon name={m.id} className="h-5 w-5 text-foreground/70" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm text-foreground/80" title={`${m.id}\n${m.checkpoint}`}>
                      {m.id}
                    </span>
                    <MadeBy name={m.id} className="text-sm" />
                    {m.source === "modelscope" ? (
                      <PageLink url={`https://modelscope.cn/models/${m.checkpoint.split(":")[0]}`} name={m.id} site="ModelScope" />
                    ) : (
                      <PageLink url={`https://huggingface.co/${m.checkpoint.split(":")[0]}`} name={m.id} site="Hugging Face" />
                    )}
                    <QuantBadge quant={quantOf(m.checkpoint)} />
                  </div>
                </div>
                <span className="w-16 shrink-0 text-right text-xs tabular-nums text-foreground/50">
                  {m.size ? formatBytes(m.size) : "—"}
                </span>
                <div className="flex w-32 shrink-0 justify-end">
                  <DownloadAction
                    installed={installed.has(m.id)}
                    run={busy.get(m.id)}
                    title={`Download ${m.id}`}
                    onDownload={() => onDownload(m.id)}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

/** A GGUF file on this computer, run from where it is. */
function GgufFile({ onImported }: { onImported: () => void }) {
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async () => {
    setImporting(true);
    setError(null);
    try {
      const name = await builtinImportGguf();
      if (!name) return;
      onImported();
      await useModelsStore.getState().refresh();
      useToastStore.getState().push({ kind: "info", title: `Added “${name}”`, body: "It runs from the file you picked: keep it where it is." });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <Button autoFocus disabled={importing} onClick={() => void pick()}>
        {importing ? <Loader2 className="animate-spin" /> : <FileDown />}
        Choose file
      </Button>
      <p className="mt-3 text-xs leading-relaxed text-foreground/50">
        It runs from where it is, so keep the file there: nothing is copied. For a split model, pick any of its parts. A
        vision projector (mmproj) in the same folder is added with it.
      </p>
      {error && (
        <p role="alert" className="mt-3 text-xs leading-relaxed text-destructive">
          {error}
        </p>
      )}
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
          placeholder="huggingface.co link or owner/name, e.g. unsloth/Qwen3-8B-GGUF"
          aria-label="Hugging Face repo"
          className="h-9 rounded-lg text-sm"
        />
        <Button className="h-9 gap-1.5 rounded-lg px-4" disabled={!input.trim() || looking} onClick={() => void lookUp()}>
          {looking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          Look up
        </Button>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/50">
        The built-in engine runs GGUF models; find a repo on{" "}
        <ExternalLink url="https://huggingface.co/models?library=gguf">huggingface.co</ExternalLink>.
      </p>
      {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
      {found && (
        <div className="mt-4">
          <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-foreground/60">
            <span className="font-medium text-foreground/80">{found.checkpoint}</span>
            <MadeBy name={found.checkpoint} />
            <span>· {found.variants.length} variant{found.variants.length === 1 ? "" : "s"}</span>
          </div>
          {found.variants.length === 0 ? (
            <p className="text-xs text-foreground/55">This repo has no variant the built-in engine can run.</p>
          ) : (
            <ul className={cn(LIST, "max-h-[45vh] overflow-y-auto")}>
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
            hint={RECOMMENDED_HINT}
            action={
              <Button size="sm" onClick={() => setByTag(true)}>
                <MakerLogo logo="ollama" />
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
          <MissingModel>
            Download any tag from the <MissingLink onClick={() => setByTag(true)}>Ollama Library</MissingLink>.
          </MissingModel>
        </>
      )}
    </>
  );
}
