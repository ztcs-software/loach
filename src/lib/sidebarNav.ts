/**
 * The icon rail's layout: which sections sit on the rail and which under its
 * More menu, and in what order. Chats is always first on the rail and
 * Settings always at its foot, so neither is listed. Kept per device in
 * localStorage, as the sidebar's other layout state is.
 */

export type NavId = "agents" | "spaces" | "library" | "models" | "snippets" | "arena" | "writer" | "routines" | "archive";

/** Every entry that can be moved, in the default order. */
export const NAV_IDS: readonly NavId[] = ["agents", "spaces", "library", "models", "snippets", "arena", "writer", "routines", "archive"];

export interface NavLayout {
  /** Every entry, once each, in display order: the rail shows the ones not
   *  in `more` in this order, the More menu the rest. */
  order: NavId[];
  /** The entries under More. */
  more: NavId[];
}

export const DEFAULT_NAV_LAYOUT: NavLayout = { order: [...NAV_IDS], more: ["snippets", "arena", "writer", "routines", "archive"] };

export const NAV_LAYOUT_KEY = "loach:sidebar-layout";

/** The stored layout, repaired: unknown and repeated ids dropped, and an
 *  entry it doesn't name (one added since it was saved) put at the end, on
 *  the rail or under More as the default has it. */
export function parseNavLayout(raw: string | null): NavLayout {
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    // Corrupt or hand-edited value: the default rather than a broken rail.
  }
  if (!parsed || typeof parsed !== "object") return DEFAULT_NAV_LAYOUT;
  const known = (v: unknown): NavId[] =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is NavId => NAV_IDS.includes(x as NavId)))] : [];
  const { order: storedOrder, more: storedMore } = parsed as Record<string, unknown>;
  const kept = known(storedOrder);
  const missing = NAV_IDS.filter((id) => !kept.includes(id));
  const inMore = known(storedMore);
  const order = [...kept, ...missing];
  return {
    order,
    more: order.filter((id) => (missing.includes(id) ? DEFAULT_NAV_LAYOUT.more : inMore).includes(id)),
  };
}

/** The entries on the rail, in order. */
export function railEntries(layout: NavLayout): NavId[] {
  return layout.order.filter((id) => !layout.more.includes(id));
}

/** The entries under More, in order. */
export function moreEntries(layout: NavLayout): NavId[] {
  return layout.order.filter((id) => layout.more.includes(id));
}

/** `layout` with `id` moved to `index` of the order. */
export function moveNavEntry(layout: NavLayout, id: NavId, index: number): NavLayout {
  const order = layout.order.filter((x) => x !== id);
  order.splice(Math.max(0, Math.min(index, order.length)), 0, id);
  return { ...layout, order };
}

/** `layout` with `id` on the rail, or under More. */
export function setOnRail(layout: NavLayout, id: NavId, onRail: boolean): NavLayout {
  const more = layout.more.filter((x) => x !== id);
  return { ...layout, more: onRail ? more : [...more, id] };
}
