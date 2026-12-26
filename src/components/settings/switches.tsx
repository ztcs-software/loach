//! Settings switches (Local models → keep-alive and default context length,
//! General → font size) that carry enough of their own state and copy to
//! be worth their own file.

import type { FontSize, OllamaKeepAlive } from "@/types";
import { cn } from "@/lib/utils";

/* ───────────────────────── Font-size switch ─────────────────────────
 *
 * Three-way segmented control for the global font scale. Each option
 * previews its own size in the label so users can eyeball the choice
 * without applying it. Selection writes the value to settings, where
 * `applyFontSize` flips a class on <html> and the CSS in globals.css
 * reads `--font-scale`.
 * ─────────────────────────────────────────────────────────────────── */

// Each preview is 16px times that option's `--font-scale` in globals.css
// (0.85 / 0.93 / 1.05), so the "Aa" shows the size the option really gives.
const FONT_SIZE_OPTIONS: { value: FontSize; label: string; previewPx: number }[] = [
  { value: "small",  label: "Small",  previewPx: 13.6 },
  { value: "normal", label: "Normal", previewPx: 14.9 },
  { value: "large",  label: "Large",  previewPx: 16.8 },
];

const KEEP_ALIVE_OPTIONS: { value: OllamaKeepAlive; label: string }[] = [
  { value: "5m", label: "5 min" },
  { value: "30m", label: "30 min" },
  { value: "1h", label: "1 hour" },
  { value: "-1", label: "Always" },
];



export function KeepAliveSwitch({
  value,
  onChange,
}: {
  value: OllamaKeepAlive;
  onChange: (next: OllamaKeepAlive) => void;
}) {
  return (
    // Toggle buttons in a group, not a radiogroup: that owes arrow-key roving
    // focus, which these never had (see ProviderStep's `ProviderSwitch`).
    <div
      role="group"
      aria-label="Keep model loaded"
      className="mt-3 grid grid-cols-4 gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-1"
    >
      {KEEP_ALIVE_OPTIONS.map((opt) => {
        const selected = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(opt.value)}
            className={cn(
              "flex items-center justify-center rounded-xl px-3 py-2 text-xs font-medium transition-colors",
              selected
                ? "bg-primary/10 text-foreground shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                : "text-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** The Parameters panel's context-length stops a default is likely to be;
 *  past 128K, few models and fewer GPUs keep up. */
const CONTEXT_LENGTH_OPTIONS = [4096, 8192, 16384, 32768, 65536, 131072];

export function ContextLengthSwitch({
  value,
  onChange,
}: {
  value: number;
  onChange: (next: number) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Default context length"
      className="mt-3 grid grid-cols-6 gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-1"
    >
      {CONTEXT_LENGTH_OPTIONS.map((opt) => {
        const selected = value === opt;
        return (
          <button
            key={opt}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(opt)}
            className={cn(
              "flex items-center justify-center rounded-xl px-2 py-2 text-xs font-medium tabular-nums transition-colors",
              selected
                ? "bg-primary/10 text-foreground shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                : "text-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            {opt / 1024}K
          </button>
        );
      })}
    </div>
  );
}

export function FontSizeSwitch({
  value,
  onChange,
}: {
  value: FontSize;
  onChange: (next: FontSize) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Font size"
      className="mt-3 grid grid-cols-3 gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-1"
    >
      {FONT_SIZE_OPTIONS.map((opt) => {
        const selected = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(opt.value)}
            className={cn(
              "flex flex-col items-center justify-center gap-1 rounded-xl px-3 py-2.5 transition-colors",
              selected
                ? "bg-primary/10 text-foreground shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                : "text-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            <span
              className="font-medium leading-none"
              style={{ fontSize: `${opt.previewPx}px` }}
            >
              Aa
            </span>
            <span className="text-xs text-foreground/65">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
