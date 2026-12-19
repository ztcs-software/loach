// What onboarding's provider paths share: the default-model picker, a
// download's progress line, the choice cards and the path switch.

import { Check, ChevronDown, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PullProgress } from "@/components/PullProgress";
import { pullPercent } from "@/lib/usePullRuns";
import { cn } from "@/lib/utils";
import type { AdminProgress } from "@/stores/modelsStore";
import type { ModelInfo } from "@/types";

export { StatusPanel } from "@/components/StatusPanel";

/**
 * Shows — and lets the user change — which model this install will start new
 * chats with. Both provider paths used to pin `list[0]` and say nothing,
 * which on api.openai.com means the first reply can come from whatever
 * `/v1/models` happened to return first. The pick is now visible even when
 * the user accepts it unchanged.
 */
export function OnboardingDefaultPicker({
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

export function ProgressBar({ run }: { run: AdminProgress }) {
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

export function fmtPct(run: AdminProgress) {
  const pct = pullPercent(run);
  return pct === null ? "starting…" : `${pct}%`;
}

/** A big choice card on the provider step's first screen. */
export function ProviderCard({
  title,
  tagline,
  description,
  icon,
  recommended,
  disabledReason,
  onClick,
}: {
  title: string;
  tagline: string;
  description: string;
  icon: React.ReactNode;
  recommended?: boolean;
  /** Why it can't be picked here, shown in place of a click. */
  disabledReason?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!!disabledReason}
      className={cn(
        "group relative flex flex-col items-start gap-2 rounded-2xl border-2 border-foreground/10 p-4 text-left transition-all",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
        disabledReason
          ? "cursor-not-allowed opacity-60"
          : "hover:border-primary/40 hover:bg-foreground/[0.02] hover:-translate-y-0.5",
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
      {disabledReason && <p className="text-xs text-amber-800 dark:text-amber-300">{disabledReason}</p>}
    </button>
  );
}


/**
 * A row of toggle buttons for which path (or which provider) is open: shows
 * every option, marks the active one visually and via `aria-pressed`, and
 * switches in one click. Toggle buttons rather than `role="radio"` on
 * purpose: a radiogroup owes the user arrow-key roving focus, and plain
 * `aria-pressed` buttons announce their state just as clearly without it.
 */
export function PathSwitch<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { id: T; label: string; icon?: React.ReactNode }[];
  onChange: (v: T) => void;
}) {
  const labelId = `path-switch-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span id={labelId} className="text-xs text-foreground/50">
        {label}
      </span>
      <div
        role="group"
        aria-labelledby={labelId}
        className="inline-flex flex-wrap gap-1 rounded-full border border-foreground/[0.08] bg-foreground/[0.03] p-0.5"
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
