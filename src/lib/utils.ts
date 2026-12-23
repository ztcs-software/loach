import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** A file's size, in 1024s as Windows shows it. A model's is `engineSetup`'s
 *  `formatBytes`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function relativeDay(ts: number): "today" | "yesterday" | "week" | "older" {
  const now = new Date();
  const then = new Date(ts);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfWeek = startOfToday - 7 * 86_400_000;
  const t = then.getTime();
  if (t >= startOfToday) return "today";
  if (t >= startOfYesterday) return "yesterday";
  if (t >= startOfWeek) return "week";
  return "older";
}

/** Compact "time ago" string for tile metadata. Buckets to keep the label
 *  short ("3d", "2w", "5mo") so it never wraps inside a card footer. Falls
 *  back to "just now" for sub-minute timestamps. */
export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

/** Arrow keys for a `role="radiogroup"` of buttons: they pick the next or
 *  previous one, as in a native group. Only the picked one takes Tab
 *  (`tabIndex`). */
export function radioGroupKeys(e: React.KeyboardEvent<HTMLElement>) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const at = radios.indexOf(e.target as HTMLElement);
  if (at < 0) return;
  e.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

/** For a list whose highlight follows both the mouse and the arrow keys: did
 *  the mouse itself move? The browser also reports a resting one when rows
 *  scroll or appear under it, which took the highlight from the keyboard. */
export function mouseMoved(e: { movementX: number; movementY: number }): boolean {
  return e.movementX !== 0 || e.movementY !== 0;
}

/** True when the OS "reduce motion" accessibility setting is on. Use it to
 *  swap `behavior: "smooth"` for `"auto"` on programmatic scrolls — the CSS
 *  reduced-motion reset (globals.css) can't reach JS-specified scroll
 *  behaviors. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}
