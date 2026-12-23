// The model list onboarding offers for a local provider: one recommendation
// sized for this machine, then the catalog by family, each download with its
// fit badge and progress. The built-in engine's path (`BUILTIN_CATALOG`) and
// Ollama's (`OLLAMA_CATALOG`, with a custom-tag box) share it.

import { useMemo, useRef, useState } from "react";
import { Check, ChevronDown, CircleDot, Download, ExternalLink, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FitBadge } from "@/components/FitBadge";
import { openExternal } from "@/lib/tauri";
import {
  bytesToGb,
  capacityBasis,
  classifyFit,
  formatGb,
  fullOllamaTag,
  recommendVariant,
  type FitVerdict,
  type HostCapacity,
  type SizedVariant,
} from "@/lib/modelChoice";
import { cn, prefersReducedMotion } from "@/lib/utils";
import { useModelsStore, type AdminProgress } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { OLLAMA_ID, type ProviderId } from "@/types";
import { ProgressBar, fmtPct } from "./shared";

/** `SizedVariant` (download / resident / MoE semantics documented there)
 *  plus what the rows need to render and pull. */
export interface CatalogVariant extends SizedVariant {
  tag: string;
  label: string;
  /** The download in decimal GB, to show, when `sizeGb` is in GiB (the
   *  built-in engine's catalog). */
  catalogGb?: number;
}

export interface CatalogFamily {
  family: string;
  /** The family's page, for a link on its row. */
  url?: string;
  variants: CatalogVariant[];
}

export function ModelCatalog({
  provider,
  families,
  host,
  gpuName,
  onPulled,
}: {
  /** Where the downloads go: the built-in engine or Ollama. */
  provider: ProviderId;
  families: CatalogFamily[];
  host: HostCapacity | null;
  gpuName: string | null;
  onPulled: () => void;
}) {
  const ollama = provider === OLLAMA_ID;
  // Ollama's `llama3` is `llama3:latest`; the built-in engine's names are as
  // they are.
  const same = (a: string, b: string) => (ollama ? fullOllamaTag(a) === fullOllamaTag(b) : a === b);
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
    () => (host ? recommendVariant(families.flatMap((f) => f.variants), host) : null),
    [host, families],
  );

  const startPull = async (tag: string) => {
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
    void pullModel(tag, provider);
    // The store generates a stream id internally, so we can't pre-bind it.
    // Instead, after a tick, find this tag's run and remember its id for
    // progress display.
    //
    // Crucially this looks for an UNFINISHED run. A plain `find` once
    // returned an earlier, already errored run of the tag — Retry re-bound
    // the row to the dead run and appeared to do nothing while the new pull
    // streamed invisibly.
    window.setTimeout(() => {
      const all = useModelsStore.getState().runs;
      const match = Object.entries(all).find(
        ([, r]) => r.kind === "pull" && r.provider === provider && r.target === tag && r.finished === null,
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
          verb={ollama ? "Pull" : "Download"}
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
                className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-foreground/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                {fam.url && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (fam.url) void openExternal(fam.url);
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-foreground/45 hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <ExternalLink className="h-3 w-3" />
                    ollama.com
                  </button>
                )}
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
                          sizeGb={v.catalogGb ?? v.sizeGb}
                          residentGb={v.residentGb}
                          tag={v.tag}
                          run={run}
                          fit={fit}
                          verb={ollama ? "Pull" : "Download"}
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
      </div>}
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
  verb,
  onPull,
}: {
  variant: CatalogVariant;
  host: HostCapacity;
  gpuName: string | null;
  run: AdminProgress | undefined;
  /** "Pull" for Ollama, "Download" for the built-in engine. */
  verb: string;
  onPull: () => void;
}) {
  const fit = classifyFit(variant, host);
  const basis = capacityBasis(host);
  const diskGb = host.freeDiskBytes === null ? null : bytesToGb(host.freeDiskBytes);
  const downloading = run && !run.finished;
  const done = run?.finished === "ok";

  return (
    <div className="rounded-xl border border-primary/25 bg-primary/[0.05] p-3.5">
      <div className="flex items-center gap-1.5 eyebrow text-primary-text">
        <Sparkles className="h-3 w-3" />
        Recommended for this machine
      </div>
      <div className="mt-2 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-sm font-medium">{variant.tag}</p>
          <p className="mt-0.5 text-xs text-foreground/60">
            ~{formatGb(variant.catalogGb ?? variant.sizeGb)} download ·{" "}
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
            {verb} this one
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
  verb,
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
          {verb}
        </Button>
      )}
    </div>
  );
}

