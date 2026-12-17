/**
 * The pills under the message box on a new chat's welcome screen: a set of
 * suggestions picked at random per visit (as the greeting above it is), and
 * the user's own layout — snippets pinned to slots — stored as JSON in the
 * `home_pills` setting.
 */

import type { Snippet } from "@/types";

/** A pill that seeds the composer with a starter prompt. */
export interface Suggestion {
  label: string;
  prompt: string;
}

/** How many pills the welcome screen shows. */
export const PILL_SLOTS = 4;

/** The sets a visit picks from. Each mixes the same four kinds, in the same
 *  order — learning, writing, code, thinking — so whichever comes up has
 *  something for most people. Prompts stop where the user's own words go:
 *  at a space to type on, or a blank line to paste under. */
export const SUGGESTION_SETS: readonly (readonly Suggestion[])[] = [
  [
    { label: "Explain a concept", prompt: "Explain this concept in plain language, with one concrete example: " },
    { label: "Summarize text", prompt: "Summarize this in 5 bullet points, then add a one-line takeaway:\n\n" },
    { label: "Write code", prompt: "Write clean, commented code that " },
    { label: "Brainstorm ideas", prompt: "Brainstorm 10 varied ideas for " },
  ],
  [
    { label: "Teach me step by step", prompt: "Teach me this step by step, checking that I follow before moving on: " },
    { label: "Draft an email", prompt: "Draft a short, friendly email that " },
    { label: "Debug an error", prompt: "Help me debug this. Explain the likely cause, then the fix:\n\n" },
    { label: "Weigh pros and cons", prompt: "Lay out the pros and cons of each option, then recommend one: " },
  ],
  [
    { label: "Quiz me", prompt: "Quiz me with 5 questions on this topic, one at a time, with feedback on each answer: " },
    { label: "Proofread", prompt: "Proofread this. Fix grammar, spelling and clarity, then list what you changed:\n\n" },
    { label: "Explain code", prompt: "Explain what this code does and point out anything risky:\n\n" },
    { label: "Make a plan", prompt: "Turn this goal into a step-by-step plan with rough time estimates: " },
  ],
  [
    { label: "Explain like I'm five", prompt: "Explain this like I'm five, using a simple analogy: " },
    { label: "Make it concise", prompt: "Rewrite this to be clearer and more concise, keeping my voice:\n\n" },
    { label: "Write a regex", prompt: "Write a regular expression, explain each part and show a few matches. It should match: " },
    { label: "Challenge my idea", prompt: "Play devil's advocate: find the weak spots in this idea and suggest how to fix them:\n\n" },
  ],
  [
    { label: "Translate", prompt: "Translate the following into " },
    { label: "Extract action items", prompt: "Turn these notes into a short summary and a list of action items with owners:\n\n" },
    { label: "Write unit tests", prompt: "Write unit tests for this code, covering the edge cases:\n\n" },
    { label: "Help me decide", prompt: "Help me make a decision. Ask me a few clarifying questions first. The decision: " },
  ],
];

/** Index of a random suggestion set. */
export function pickSuggestionSet(random: () => number = Math.random): number {
  return Math.min(SUGGESTION_SETS.length - 1, Math.floor(random() * SUGGESTION_SETS.length));
}

/** The user's pill layout. */
export interface PillLayout {
  /** Whether the welcome screen shows the pills at all. */
  show: boolean;
  /** One entry per slot, left to right: a pinned snippet's id, or null for
   *  an open slot. */
  slots: (string | null)[];
  /** Whether open slots show the visit's suggestions, or are left out. */
  suggestions: boolean;
}

export const DEFAULT_PILL_LAYOUT: PillLayout = {
  show: true,
  slots: Array<string | null>(PILL_SLOTS).fill(null),
  suggestions: true,
};

/** Read the `home_pills` setting. Anything unreadable is the default layout;
 *  a snippet pinned twice keeps only its first slot. */
export function parsePillLayout(json: string): PillLayout {
  if (!json) return DEFAULT_PILL_LAYOUT;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return DEFAULT_PILL_LAYOUT;
  }
  if (!v || typeof v !== "object") return DEFAULT_PILL_LAYOUT;
  const raw = (v as { slots?: unknown }).slots;
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const slots = Array.from({ length: PILL_SLOTS }, (_, i) => {
    const id = list[i];
    if (typeof id !== "string" || !id || seen.has(id)) return null;
    seen.add(id);
    return id;
  });
  return {
    show: (v as { show?: unknown }).show !== false,
    slots,
    suggestions: (v as { suggestions?: unknown }).suggestions !== false,
  };
}

/** The `home_pills` value for `layout`: `""` for the default one. */
export function serializePillLayout(layout: PillLayout): string {
  if (layout.show && layout.suggestions && layout.slots.every((s) => s === null)) return "";
  return JSON.stringify({ show: layout.show, slots: layout.slots, suggestions: layout.suggestions });
}

/** Pin `snippetId` to `slot` (moving it from any other slot), or open the
 *  slot with `null`. */
export function pinSnippet(layout: PillLayout, slot: number, snippetId: string | null): PillLayout {
  const slots = layout.slots.map((id, i) =>
    i === slot ? snippetId : snippetId !== null && id === snippetId ? null : id,
  );
  return { ...layout, slots };
}

/** Swap what two slots hold. */
export function swapSlots(layout: PillLayout, a: number, b: number): PillLayout {
  const slots = [...layout.slots];
  [slots[a], slots[b]] = [slots[b] ?? null, slots[a] ?? null];
  return { ...layout, slots };
}

/** `layout` with pins to snippets that no longer exist opened up. */
export function livePillLayout(layout: PillLayout, snippets: readonly Snippet[]): PillLayout {
  const ids = new Set(snippets.map((s) => s.id));
  return { ...layout, slots: layout.slots.map((id) => (id && ids.has(id) ? id : null)) };
}

export type Pill =
  | ({ kind: "suggestion" } & Suggestion)
  | { kind: "snippet"; snippet: Snippet };

/** The pills to show, left to right: each slot's snippet, else (with
 *  suggestions on) the set's suggestion for that slot. A pin to a deleted
 *  snippet counts as an open slot. None while the pills are switched off. */
export function resolvePills(
  layout: PillLayout,
  set: readonly Suggestion[],
  snippets: readonly Snippet[],
): Pill[] {
  const pills: Pill[] = [];
  if (!layout.show) return pills;
  layout.slots.forEach((id, i) => {
    const snippet = id ? snippets.find((s) => s.id === id) : undefined;
    if (snippet) pills.push({ kind: "snippet", snippet });
    else if (layout.suggestions && set[i]) pills.push({ kind: "suggestion", ...set[i] });
  });
  return pills;
}
