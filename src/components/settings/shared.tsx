//! Small pieces every Settings tab reaches for: the section heading and the
//! buffered-text-setting hook that keeps typing out of the store until the
//! user pauses, blurs, or closes the dialog.

import type { Settings } from "@/types";
import { estimateTokens, formatTokens } from "@/lib/contextUsage";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";
import { useCallback, useEffect, useRef, useState } from "react";


/** How long a text setting sits in local state before it's persisted. */
const SETTING_DEBOUNCE_MS = 400;

/** Why a provider base URL can't be used, or null. Stored as typed, a stray
 *  space (`http://localhost:11434 `) or a missing scheme broke every request
 *  with reqwest's bare "builder error". */
export function baseUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Enter a full URL, starting with http:// or https://.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Use an http:// or https:// URL.";
  }
  return null;
}

/**
 * Buffer a free-text setting locally and persist it on a pause, on blur, and
 * on unmount.
 *
 * These fields used to call `settings.update` on EVERY keystroke, so typing
 * meant an IPC round-trip plus a SQLite write per character — and every
 * consumer keyed on that value re-ran against each half-typed prefix. It also
 * meant a crash mid-typing persisted a partial value as if the user had
 * chosen it.
 *
 * `dialogOpen` is what makes "type, then immediately hit Escape" safe:
 * watching the open flag flip to false is the event that actually
 * corresponds to the user leaving, whatever Radix keeps mounted. Blur covers
 * "type, then click elsewhere"; the store's optimistic `set` is synchronous,
 * so what reads it next sees the new value.
 */
export function useBufferedSetting(
  key: "user_name" | "global_system_prompt",
  committed: string,
  update: <K extends keyof Settings>(k: K, v: Settings[K]) => Promise<void>,
  dialogOpen: boolean,
) {
  const [draft, setDraft] = useState(committed);
  const dirty = useRef(false);
  const latest = useRef(committed);
  const timer = useRef<number | null>(null);

  // Adopt external changes (hydration, a reset) — but never while the user
  // has unsaved keystrokes in flight, or we'd yank the caret's text away.
  useEffect(() => {
    if (!dirty.current) {
      latest.current = committed;
      setDraft(committed);
    }
  }, [committed]);

  /** Save what's pending. */
  const flush = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (!dirty.current) return;
    dirty.current = false;
    void update(key, latest.current);
  }, [key, update]);

  // Closing the dialog commits whatever is pending.
  const wasOpen = useRef(dialogOpen);
  useEffect(() => {
    if (wasOpen.current && !dialogOpen) flush();
    wasOpen.current = dialogOpen;
  }, [dialogOpen, flush]);

  // Backstop for a real unmount (hot reload, an ErrorBoundary reset).
  useEffect(() => () => void flush(), [flush]);

  const onChange = (next: string) => {
    latest.current = next;
    dirty.current = true;
    setDraft(next);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SETTING_DEBOUNCE_MS);
  };

  return { value: draft, onChange, onBlur: () => void flush() };
}

/** The size of the custom instructions, with a warning once they take half of
 *  the default context length. They go out with every message: a book pasted
 *  in made every chat fail, a new one too. */
export function InstructionsSize({ text }: { text: string }) {
  const contextLength = useSettingsStore((s) => s.default_num_ctx);
  const tokens = estimateTokens(text.trim());
  if (tokens === 0) return null;
  const tooLong = tokens > contextLength / 2;
  return (
    <p
      role="status"
      className={cn("mt-1.5 text-xs", tooLong ? "text-amber-700 dark:text-amber-300" : "text-foreground/50")}
    >
      ~{formatTokens(tokens)} tokens
      {tooLong &&
        ` of the default context length of ${formatTokens(contextLength)}. That leaves little or no room for the chat itself; shorten them.`}
    </p>
  );
}

export function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-lg font-semibold tracking-tight">{children}</h3>
  );
}
