// The recommended models onboarding offers for a local provider, by family,
// each download with its size and progress. The built-in engine's path
// (`BUILTIN_CATALOG`) and Ollama's (`OLLAMA_CATALOG`, with a custom-tag box)
// share it.

import { useRef, useState } from "react";
import { Check, ChevronDown, CircleDot, Download, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { MadeBy, ModelIcon } from "@/components/ModelIcon";
import { QuantBadge } from "@/components/QuantBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { openExternal } from "@/lib/tauri";
import type { CatalogFamily, CatalogModel } from "@/lib/builtinCatalog";
import { formatBytes } from "@/lib/engineSetup";
import { fullOllamaTag } from "@/lib/modelChoice";
import { cn, prefersReducedMotion } from "@/lib/utils";
import { useModelsStore, type AdminProgress } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { OLLAMA_ID, type HfSource, type ProviderId } from "@/types";
import { ProgressBar, fmtPct } from "./shared";

export function ModelCatalog({
  provider,
  families,
  onPulled,
}: {
  /** Where the downloads go: the built-in engine or Ollama. */
  provider: ProviderId;
  families: CatalogFamily[];
  onPulled: () => void;
}) {
  const ollama = provider === OLLAMA_ID;
  // Ollama's `llama3` is `llama3:latest`; the built-in engine's names are as
  // they are.
  const same = (a: string, b: string) => (ollama ? fullOllamaTag(a) === fullOllamaTag(b) : a === b);
  const pullModel = useModelsStore((s) => s.pullModel);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);
  const runs = useModelsStore((s) => s.runs);

  // Track which family rows are expanded. All start collapsed: an
  // auto-opened first family just pushed everything else below the fold.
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

  const startPull = async (tag: string, hf?: HfSource) => {
    if (!tag.trim()) return;
    // Don't stack a second pull of the same tag on top of a live one — the
    // Retry button is reachable while the previous attempt is still running.
    const live = Object.values(useModelsStore.getState().runs).some(
      (r) => r.kind === "pull" && r.provider === provider && same(r.target, tag) && r.finished === null,
    );
    if (live) return;
    // Pin as default and unblock Continue immediately — the pull
    // streams in the background, and the user can keep onboarding
    // while it finishes. Progress remains visible on the Models tab
    // via the existing run-tracker; in-card progress here updates
    // live too.
    await setProviderDefault(provider, tag);
    onPulled();
    void pullModel(tag, provider, hf);
  };

  // A tag's running download, else its last one: read from the store, so a
  // row still has it after the user left this step and came back.
  const runOf = (tag: string): AdminProgress | undefined => {
    const own = Object.values(runs).filter((r) => r.provider === provider && same(r.target, tag));
    return own.find((r) => r.finished === null) ?? own.at(-1);
  };
  const customRun = customTag.trim() ? runOf(customTag.trim()) : undefined;

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-[13px] font-medium">Recommended models</h3>
        <p className="mt-0.5 text-xs text-foreground/50">Sizes are approximate download.</p>
        {ollama && (
          <button
            type="button"
            onClick={jumpToCustomTag}
            className="mt-1 text-xs text-primary-text underline underline-offset-2 hover:text-primary-text/80"
          >
            Have a specific tag in mind?
          </button>
        )}
      </div>

      <ul className="overflow-hidden rounded-xl border border-foreground/[0.08] bg-foreground/[0.015]">
        {families.map((fam, idx) => {
          const open = expanded[fam.family];
          return (
            <li
              key={fam.family}
              className={cn(
                "transition-colors",
                idx > 0 && "border-t border-foreground/[0.06]",
              )}
            >
              <button
                type="button"
                aria-expanded={!!open}
                onClick={() => toggle(fam.family)}
                className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left hover:bg-foreground/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 shrink-0 text-foreground/45 transition-transform",
                    open ? "rotate-0" : "-rotate-90",
                  )}
                />
                <ModelIcon name={fam.family} className="h-4 w-4 text-foreground/70" />
                <span className="text-[13px] font-medium">
                  {fam.family} <MadeBy name={fam.family} />
                </span>
                <span className="text-xs text-foreground/45">
                  {fam.models.length} {fam.models.length === 1 ? "variant" : "variants"}
                </span>
              </button>
              {open && (
                <div className="border-t border-foreground/[0.05] bg-background/40">
                  {fam.models.map((m) => (
                    <VariantRow
                      key={m.tag}
                      model={m}
                      run={runOf(m.tag)}
                      verb={ollama ? "Pull" : "Download"}
                      onPull={() => void startPull(m.tag, m.hf)}
                    />
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {ollama && <div className="rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-3">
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
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void startPull(customTag.trim());
          }}
          className="mt-2 flex gap-2"
        >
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
            type="submit"
            disabled={!customTag.trim()}
            className="gap-1.5"
          >
            <Download className="h-3.5 w-3.5" />
            Pull
          </Button>
        </form>
        {customRun && (
          <div className="mt-2">
            <ProgressBar run={customRun} />
          </div>
        )}
      </div>}
    </div>
  );
}

function VariantRow({
  model,
  run,
  verb,
  onPull,
}: {
  model: CatalogModel;
  run: AdminProgress | undefined;
  /** "Pull" for Ollama, "Download" for the built-in engine. */
  verb: string;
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
          <span className="font-medium">{model.label}</span>
          <span className="text-xs text-foreground/45">
            ~{formatBytes(model.sizeGb * 1e9)}
          </span>
          <QuantBadge quant={model.quant} />
        </div>
        <button
          type="button"
          onClick={() => void openExternal(model.url)}
          title={model.url}
          className="inline-flex max-w-full items-center gap-1 text-foreground/40 hover:text-foreground"
        >
          <span className="truncate font-mono text-xs">{model.tag}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </button>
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
          onClick={onPull}
          className="gap-1.5"
        >
          <Download className="h-3.5 w-3.5" />
          {verb}
        </Button>
      )}
    </div>
  );
}

