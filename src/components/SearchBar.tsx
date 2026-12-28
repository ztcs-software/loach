import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Search,
  Bot,
  CalendarClock,
  MessageSquare,
  Layers,
  Library,
  PenLine,
  SquareTerminal,
  Quote,
  Check,
  ChevronDown,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn, mouseMoved } from "@/lib/utils";
import { allAgents, type AgentView } from "@/lib/agents";
import { logger } from "@/lib/logger";
import { goToSection } from "@/lib/navigation";
import { matches, modalDialogOpen, SHORTCUTS } from "@/lib/shortcuts";
import { searchMessages } from "@/lib/tauri";
import { documentName, languageLabel } from "@/lib/writer";
import { useAgentStore } from "@/stores/agentStore";
import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { usePrivateChatStore } from "@/stores/privateChatStore";
import { useRoutineStore } from "@/stores/routineStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useSecurityStore } from "@/stores/securityStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { useWriterStore } from "@/stores/writerStore";
import { domainOf, mixLabel, typeLabel } from "@/components/library/libraryUi";
import { expandAndPrimeSnippet } from "@/lib/runSnippet";
import type {
  LibraryDataset,
  LibraryItemMeta,
  MessageHit,
  Routine,
  Session,
  Snippet,
  Space,
  WriterDocumentMeta,
} from "@/types";

/**
 * Floating command-palette-style search.
 *
 * Used to live as an in-place pill inside the TitleBar; now mounts as a
 * centred overlay (Linear / Raycast / ChatGPT "Search chats" pattern) so
 * the title bar stays minimal and the same surface is reachable from any
 * tab without competing with the in-app brand row for space.
 *
 * Trigger paths (any of):
 *   - Ctrl/Cmd + K (window-level listener)
 *   - Custom `loach:focus-search` event — fired by the title bar's search
 *     pill so non-keyboard surfaces share the same path
 *
 * Behaviour while open:
 *   - Empty query → "suggestions" mix of recent chats / spaces / snippets /
 *     Library items and datasets / Writer documents
 *   - Typing filters across those stores with case-insensitive substring
 *     match on the most-relevant fields, and searches inside chat transcripts
 *     (both prompts and responses) via the backend — see `messageHits`
 *   - An `in:<scope>` token narrows the search to one kind. The token is the
 *     ONLY scope state: the dropdown beside the input writes and removes it
 *     rather than tracking a scope of its own, so the menu's label and the
 *     text in the box can never disagree, and editing either is editing the
 *     same thing. See `parseQuery`.
 *   - ↑/↓ move the active row, Enter commits, Esc closes (clears query first
 *     if non-empty)
 *   - Click on the backdrop closes
 *
 * Picking a result navigates without duplicating logic already present in
 * the sidebar:
 *   chat    → select session, flip sidebar to "chats"
 *   space   → open SpaceView, flip sidebar to "spaces"
 *   snippet → open a fresh chat, in the Space on screen if there is one,
 *             and prime the composer (mirrors SnippetsLibrary.runSnippet)
 *   message → select the chat it lives in, then hand ChatCanvas the message
 *             id so it scrolls there and flashes the row
 *   library → an item opens its preview where the user is; a dataset opens
 *             its page in the Library
 *   document → open it in Writer
 *   routine, agent → open its editor on its own page
 */

type ResultKind = "chat" | "space" | "snippet" | "message" | "library" | "document" | "routine" | "agent";

type Result =
  | { kind: "chat"; id: string; label: string; sub?: string; session: Session }
  | { kind: "space"; id: string; label: string; sub?: string; space: Space }
  | {
      kind: "snippet";
      id: string;
      label: string;
      sub?: string;
      snippet: Snippet;
    }
  | { kind: "message"; id: string; label: string; sub?: string; hit: MessageHit }
  | {
      kind: "library";
      id: string;
      label: string;
      sub?: string;
      /** Set for a dataset; an item result leaves it undefined. */
      dataset?: LibraryDataset;
    }
  | { kind: "document"; id: string; label: string; sub?: string }
  | { kind: "routine"; id: string; label: string; sub?: string; routine: Routine }
  | { kind: "agent"; id: string; label: string; sub?: string; agent: AgentView };

/** What the search is currently pointed at. "everywhere" is the default and
 *  means "no filter"; every other value narrows the list to a single kind. */
const SCOPES = [
  "everywhere",
  "chats",
  "messages",
  "spaces",
  "snippets",
  "library",
  "documents",
  "routines",
  "agents",
] as const;
type Scope = (typeof SCOPES)[number];

/** The one result kind each narrowing scope admits. "everywhere" is absent
 *  because it admits all of them. */
const SCOPE_KIND: Record<Exclude<Scope, "everywhere">, ResultKind> = {
  chats: "chat",
  messages: "message",
  spaces: "space",
  snippets: "snippet",
  library: "library",
  documents: "document",
  routines: "routine",
  agents: "agent",
};

/** The `in:<scope>` filter, matched as a standalone word anywhere in the query
 *  rather than only at the front — `notes in:messages` is as natural to type as
 *  the other order. `in:everywhere` is deliberately not accepted: "everywhere"
 *  is the *absence* of a filter, spelled by deleting the token. */
const SCOPE_TOKEN = /(^|\s)(in:(?:chats|messages|spaces|snippets|library|documents|routines|agents))(?=\s|$)/i;

/** A Library dataset as a result row, sub-lined like its card ("2 texts ·
 *  1 link"). */
function datasetResult(
  d: LibraryDataset,
  byId: Map<string, LibraryItemMeta>,
): Result {
  const members = d.item_ids
    .map((id) => byId.get(id))
    .filter((i): i is LibraryItemMeta => !!i);
  return {
    kind: "library",
    id: d.id,
    label: d.name,
    sub: `Dataset · ${mixLabel(members)}`,
    dataset: d,
  };
}

/** A Library item as a result row: its type, then the link's site or the
 *  start of its text. */
function itemResult(i: LibraryItemMeta): Result {
  const detail = i.kind === "link" ? domainOf(i.url) : i.preview;
  return {
    kind: "library",
    id: i.id,
    label: i.title,
    sub: [typeLabel(i), detail].filter(Boolean).join(" · "),
  };
}

/** A Writer document as a result row: its language, then the start of its
 *  text, unless that is what it's called. */
function documentResult(d: WriterDocumentMeta): Result {
  return {
    kind: "document",
    id: d.id,
    label: documentName(d),
    sub: [languageLabel(d.language), d.title.trim() && d.excerpt.trim()].filter(Boolean).join(" · "),
  };
}

function routineResult(r: Routine): Result {
  return { kind: "routine", id: r.id, label: r.name, sub: r.prompt, routine: r };
}

function agentResult(a: AgentView): Result {
  return { kind: "agent", id: a.id, label: a.name, sub: a.description || undefined, agent: a };
}

/** The Space the user is in: the one whose page is open, else that of the
 *  chat on screen. */
function spaceOnScreen(): string | null {
  const viewing = useSpaceStore.getState().viewingSpaceId;
  if (viewing || useUIStore.getState().sidebarTab !== "chats") return viewing;
  const { sessions, activeSessionId } = useChatStore.getState();
  return sessions.find((s) => s.id === activeSessionId)?.space_id ?? null;
}

interface ParsedQuery {
  scope: Scope;
  /** The query with the filter token lifted out — what actually gets matched.
   *  Everything downstream searches on this, never on the raw query. */
  terms: string;
  /** Where the token sits in the raw query, so the overlay can draw a box
   *  around exactly those characters. Null when there's no token. */
  token: { start: number; end: number } | null;
}

function parseQuery(raw: string): ParsedQuery {
  const m = SCOPE_TOKEN.exec(raw);
  if (!m) return { scope: "everywhere", terms: raw.trim(), token: null };
  // m[1] is the leading boundary (start-of-string or a space) — the token
  // itself is m[2], and only that should be boxed.
  const start = m.index + m[1].length;
  const end = start + m[2].length;
  return {
    scope: m[2].slice("in:".length).toLowerCase() as Scope,
    // Trim each side before rejoining rather than collapsing whitespace
    // globally: lifting a token out of the middle leaves a double space that
    // a plain `.trim()` wouldn't touch.
    terms: [raw.slice(0, start).trim(), raw.slice(end).trim()]
      .filter(Boolean)
      .join(" "),
    token: { start, end },
  };
}

/** Where the highlight goes when the list changes under an unchanged query:
 *  onto the same result if it's still listed, else back to the top. */
function followActive(
  prev: readonly Pick<Result, "kind" | "id">[],
  next: readonly Pick<Result, "kind" | "id">[],
  index: number,
): number {
  const was = prev[index];
  if (!was) return 0;
  const at = next.findIndex((r) => r.kind === was.kind && r.id === was.id);
  return at >= 0 ? at : 0;
}

/** Cut the name matches down to `room` by sharing it out between their kinds,
 *  a slot each in turn, rather than first come first served: chats are listed
 *  first, and a query matching many of them pushed every Library hit off the
 *  end — and this is the Library's only search. A kind with fewer matches
 *  than its share leaves the rest to the others. Each kind keeps its order,
 *  and the kinds keep theirs. */
function shareRoom<T extends Pick<Result, "kind">>(results: readonly T[], room: number): T[] {
  const byKind = new Map<ResultKind, T[]>();
  for (const r of results) {
    const list = byKind.get(r.kind);
    if (list) list.push(r);
    else byKind.set(r.kind, [r]);
  }
  const taken = new Map<ResultKind, number>();
  let left = Math.min(room, results.length);
  while (left > 0) {
    for (const [kind, list] of byKind) {
      const n = taken.get(kind) ?? 0;
      if (left > 0 && n < list.length) {
        taken.set(kind, n + 1);
        left -= 1;
      }
    }
  }
  return [...byKind].flatMap(([kind, list]) => list.slice(0, taken.get(kind) ?? 0));
}

const MAX_RESULTS = 20;

/** How many transcript hits the backend is asked for, and how many slots the
 *  combined list reserves for them. Without the reservation a query matching
 *  many chat titles would push every message hit past `MAX_RESULTS` — which
 *  is precisely the case where searching message text is most useful. */
const MAX_MESSAGE_RESULTS = 8;

/** Shortest query that goes to the backend. One character matches most of the
 *  database and tells the user nothing; title/space/snippet filtering still
 *  runs from the first keystroke because it's free and local. */
const MIN_MESSAGE_QUERY = 2;

/** Idle time before a keystroke turns into an IPC round trip. Long enough
 *  that typing a word is one query rather than five, short enough to feel
 *  like the local filtering happening beside it. */
const MESSAGE_SEARCH_DEBOUNCE_MS = 160;

export function SearchBar() {
  const sessions = useChatStore((s) => s.sessions);
  const spaces = useSpaceStore((s) => s.spaces);
  const snippets = useSnippetStore((s) => s.snippets);
  const libraryItems = useLibraryStore((s) => s.items);
  const datasets = useLibraryStore((s) => s.datasets);
  const documents = useWriterStore((s) => s.documents);
  const routines = useRoutineStore((s) => s.routines);
  const savedAgents = useAgentStore((s) => s.agents);
  const openPreview = useLibraryStore((s) => s.openPreview);
  const setViewingDataset = useLibraryStore((s) => s.setViewingDataset);
  const select = useChatStore((s) => s.selectSession);
  const newSession = useChatStore((s) => s.newSession);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  const recentSessionIds = useUIStore((s) => s.recentSessionIds);
  const setPendingJumpMessage = useUIStore((s) => s.setPendingJumpMessage);

  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // Transcript hits for the current query. Unlike the other three sources
  // this can't be derived: only the ACTIVE chat's messages are resident in
  // the store, so matching the rest means asking SQLite. Kept with the terms
  // they were found for and shown only while those are the terms: through
  // the next query's debounce and round trip the list showed hits for the
  // old one, and Enter opened a "rust" hit when "rusty" was typed.
  const [messageHits, setMessageHits] = useState<{ terms: string; hits: MessageHit[] }>({
    terms: "",
    hits: [],
  });
  // True from the keystroke until that query's transcript search settles.
  // Only used to hold back the "no matches" line: asserting it while a
  // message-only query is still in flight contradicts itself a moment later.
  const [searching, setSearching] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);

  const { scope, terms, token } = useMemo(() => parseQuery(query), [query]);

  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Underlay that draws the box around the `in:` token. Kept in horizontal
  // sync with the input so the box doesn't drift once the query is long
  // enough for the input to scroll.
  const mirrorRef = useRef<HTMLDivElement>(null);
  // Whatever had focus when the palette opened, so closing can hand it back
  // instead of dropping the user at the top of the document.
  const restoreFocusTo = useRef<HTMLElement | null>(null);

  // Two open paths: Ctrl/Cmd+K and the `loach:focus-search` custom event the
  // title bar fires when its search pill is clicked. Both end up here so
  // there's a single source of truth for "show the palette".
  useEffect(() => {
    const focus = () => {
      // Private Chat owns the screen while it's open. The palette renders
      // *below* that overlay, so opening it here would steal focus from the
      // private composer into an invisible input and let Enter act on the
      // regular app behind it — including surfacing persisted chat titles,
      // which is exactly what the TitleBar's disabled search pill prevents.
      if (usePrivateChatStore.getState().open) return;
      // Nor before the security probe has said whether the app is locked:
      // App shows only its background until then, and the palette opened on
      // top of it, chat titles and all.
      const sec = useSecurityStore.getState();
      if (!sec.hydrated || (sec.status.configured && !sec.unlocked)) return;
      // Nor over another dialog (Settings, a confirm): the palette's
      // navigation would land behind it. Pressing it again with the palette
      // already open still just refocuses the input.
      if (!panelRef.current && modalDialogOpen()) return;
      // Only capture a restore target while the palette is closed. Pressing
      // Ctrl+K again with it already open used to overwrite the target with
      // whatever had focus inside the palette — the input, or an item of the
      // scope menu — which passes `close()`'s `isConnected` check while it's
      // still mounted, then unmounts before the deferred `focus()` runs,
      // dropping focus to <body> instead of returning it to the composer.
      // The panel only mounts while open, so its ref doubles as the open
      // flag; a DOM-containment check missed the scope menu, which portals
      // out of the panel.
      if (!panelRef.current) {
        restoreFocusTo.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      }
      setOpen(true);
      // Defer the focus call so the input has been mounted by the time we
      // try to grab focus.
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    };
    // Through `matches`, like every other shortcut, so it works on layouts
    // without Latin letters too.
    const spec = SHORTCUTS.find((s) => s.action === "global-search")!;
    const onKey = (e: KeyboardEvent) => {
      if (matches(spec, e)) {
        e.preventDefault();
        focus();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("loach:focus-search", focus);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("loach:focus-search", focus);
    };
  }, []);

  // Documents and routines load with their own pages, which the user may not
  // have opened yet.
  useEffect(() => {
    if (!open) return;
    for (const store of [useWriterStore.getState(), useRoutineStore.getState()]) {
      if (!store.loaded) store.load().catch((e) => logger.warn("couldn't list what to search", e));
    }
  }, [open]);

  // Transcript search. Debounced so a typed word is one round trip, and
  // sequence-guarded so a slow early query can't land on top of a later one
  // and show results for a prefix the user has already typed past.
  useEffect(() => {
    const wantsMessages = scope === "everywhere" || scope === "messages";
    if (!open || !wantsMessages || terms.length < MIN_MESSAGE_QUERY) {
      setMessageHits({ terms: "", hits: [] });
      setSearching(false);
      return;
    }
    let live = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      // Scoped to messages there's nothing to share the list with, so ask for
      // a full page instead of the slice reserved in the mixed view.
      searchMessages(terms, scope === "messages" ? MAX_RESULTS : MAX_MESSAGE_RESULTS)
        .then((hits) => {
          if (live) setMessageHits({ terms, hits });
        })
        .catch((e) => {
          // Non-fatal: the local title/space/snippet matches are still on
          // screen, so a failed transcript search degrades to the old
          // behaviour rather than emptying the palette.
          logger.error("message search failed", e);
          if (live) setMessageHits({ terms, hits: [] });
        })
        .finally(() => {
          if (live) setSearching(false);
        });
    }, MESSAGE_SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [terms, scope, open]);

  const results = useMemo<Result[]>(() => {
    const q = terms.toLowerCase();
    // Ternary rather than `scope === "everywhere" || …` so TS narrows `scope`
    // to the keys `SCOPE_KIND` actually has.
    const allows = (kind: ResultKind) =>
      scope === "everywhere" ? true : SCOPE_KIND[scope] === kind;
    const itemsById = new Map(libraryItems.map((i) => [i.id, i]));

    // Empty query → "suggestions": a small mixed slice of recent items. Under
    // a narrowed scope one kind has the list to itself, so it gets to show
    // more than its share of the mixed default.
    if (!q) {
      const out: Result[] = [];
      const room = scope === "everywhere" ? { chat: 4, other: 2 } : { chat: 8, other: 8 };
      // `sessions` arrives as `updated_at DESC` — recently *written to*.
      // Chats the user has actually opened this session come first, since
      // "the one I was just looking at" is the overwhelmingly likely
      // target when the palette is opened with an empty box. Everything
      // else keeps the updated_at order behind them.
      const visitRank = new Map(recentSessionIds.map((id, i) => [id, i]));
      if (allows("chat")) {
        const liveChats = sessions
          .filter((s) => !s.archived_at)
          .sort(
            (a, b) =>
              (visitRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
              (visitRank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
          )
          .slice(0, room.chat);
        for (const s of liveChats) {
          out.push({
            kind: "chat",
            id: s.id,
            label: s.title || "New chat",
            session: s,
          });
        }
      }
      if (allows("space")) {
        for (const sp of spaces.slice(0, room.other)) {
          out.push({
            kind: "space",
            id: sp.id,
            label: sp.name,
            sub: sp.description || undefined,
            space: sp,
          });
        }
      }
      if (allows("snippet")) {
        for (const sn of snippets.slice(0, room.other)) {
          out.push({
            kind: "snippet",
            id: sn.id,
            label: sn.title,
            sub: sn.prompt,
            snippet: sn,
          });
        }
      }
      if (allows("library")) {
        // Both lists arrive most recently updated first.
        const recent = [
          ...datasets.map((d) => datasetResult(d, itemsById)),
          ...libraryItems.map(itemResult),
        ];
        out.push(...recent.slice(0, room.other));
      }
      // The last one written in first.
      if (allows("document")) out.push(...documents.slice(0, room.other).map(documentResult));
      // Neither list says what was used last, so they wait to be asked for.
      if (scope === "routines") out.push(...routines.slice(0, room.other).map(routineResult));
      if (scope === "agents") out.push(...allAgents(savedAgents).slice(0, room.other).map(agentResult));
      return out;
    }

    const matches: Result[] = [];

    if (allows("chat")) {
      for (const s of sessions) {
        if (s.archived_at) continue;
        const title = (s.title || "New chat").toLowerCase();
        if (title.includes(q)) {
          matches.push({
            kind: "chat",
            id: s.id,
            label: s.title || "New chat",
            session: s,
          });
        }
      }
    }

    if (allows("space")) {
      for (const sp of spaces) {
        const name = sp.name.toLowerCase();
        const desc = (sp.description || "").toLowerCase();
        if (name.includes(q) || desc.includes(q)) {
          matches.push({
            kind: "space",
            id: sp.id,
            label: sp.name,
            sub: sp.description || undefined,
            space: sp,
          });
        }
      }
    }

    if (allows("snippet")) {
      for (const sn of snippets) {
        const title = sn.title.toLowerCase();
        const prompt = sn.prompt.toLowerCase();
        if (title.includes(q) || prompt.includes(q)) {
          matches.push({
            kind: "snippet",
            id: sn.id,
            label: sn.title,
            sub: sn.prompt,
            snippet: sn,
          });
        }
      }
    }

    // The Library's only search — its page has no box of its own: datasets
    // by name and description, items by title, opening text and link.
    if (allows("library")) {
      for (const d of datasets) {
        if (d.name.toLowerCase().includes(q) || d.description.toLowerCase().includes(q)) {
          matches.push(datasetResult(d, itemsById));
        }
      }
      for (const i of libraryItems) {
        if (
          i.title.toLowerCase().includes(q) ||
          i.preview.toLowerCase().includes(q) ||
          (i.url ?? "").toLowerCase().includes(q)
        ) {
          matches.push(itemResult(i));
        }
      }
    }

    // As the Library's items: by name and the start of the text.
    if (allows("document")) {
      for (const d of documents) {
        if (documentName(d).toLowerCase().includes(q) || d.excerpt.toLowerCase().includes(q)) {
          matches.push(documentResult(d));
        }
      }
    }

    if (allows("routine")) {
      for (const r of routines) {
        if (r.name.toLowerCase().includes(q) || r.prompt.toLowerCase().includes(q)) {
          matches.push(routineResult(r));
        }
      }
    }

    if (allows("agent")) {
      for (const a of allAgents(savedAgents)) {
        if (a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)) {
          matches.push(agentResult(a));
        }
      }
    }

    // Transcript hits go last: a chat whose *title* matches is a stronger
    // signal than a phrase buried in one of its turns. They still get a
    // guaranteed block of slots at the bottom, so a query that also matches
    // dozens of titles can't squeeze them out entirely — and under
    // `in:messages` that block is the whole list.
    const messageRoom = scope === "messages" ? MAX_RESULTS : MAX_MESSAGE_RESULTS;
    const messages: Result[] = allows("message")
      ? (messageHits.terms === terms ? messageHits.hits : []).map((hit) => ({
          kind: "message",
          id: hit.message_id,
          label: hit.session_title || "New chat",
          sub: hit.snippet,
          hit,
        }))
      : [];

    return [
      ...shareRoom(matches, MAX_RESULTS - Math.min(messages.length, messageRoom)),
      ...messages.slice(0, messageRoom),
    ];
  }, [
    terms,
    scope,
    sessions,
    spaces,
    snippets,
    libraryItems,
    datasets,
    documents,
    routines,
    savedAgents,
    recentSessionIds,
    messageHits,
  ]);

  // Keep the active row valid whenever the result set changes: back to the
  // top for a new query, but on the same result when the list changes under
  // the same one — transcript hits arrive after the debounce, and resetting
  // then moved the highlight off the row the user had already arrowed to.
  const shown = useRef({ query, results });
  useEffect(() => {
    const prev = shown.current;
    shown.current = { query, results };
    setActiveIndex((i) =>
      prev.query === query ? followActive(prev.results, results, i) : 0,
    );
  }, [query, results]);

  // Options are no longer focusable (see the listbox markup below), so the
  // browser won't scroll them into view the way it did when each row was a
  // real tab stop. Arrowing past the fold has to be driven manually now.
  useEffect(() => {
    if (!open) return;
    panelRef.current
      ?.querySelector(`#search-option-${activeIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const close = () => {
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
    // Hand focus back to the trigger. Deferred so it lands after the
    // palette has unmounted, otherwise React restores it into a node
    // that's about to disappear.
    const target = restoreFocusTo.current;
    restoreFocusTo.current = null;
    if (target?.isConnected) window.setTimeout(() => target.focus(), 0);
  };

  // The focus() guard above stops the palette OPENING under Private Chat;
  // this covers the reverse order — palette already open when Private Chat
  // takes the screen. Without it the palette lingers beneath the overlay
  // (Esc routes to Private Chat) and greets the user when the overlay
  // closes. Plain setters, not close(): restoring focus into the surface
  // Private Chat just covered would fight its own focus handling.
  const privateChatOpen = usePrivateChatStore((s) => s.open);
  useEffect(() => {
    if (privateChatOpen && open) {
      setOpen(false);
      setQuery("");
      setActiveIndex(0);
      restoreFocusTo.current = null;
    }
  }, [privateChatOpen, open]);

  /**
   * Keep Tab inside the palette while it's open.
   *
   * The overlay covers the app but doesn't stop focus reaching it, so
   * without this Tab walked straight out into the chat behind — and,
   * because Escape is bound to the input, a user who had tabbed away
   * could no longer close the palette from the keyboard at all. Escape is
   * repeated here as a backstop for the same reason: the input's own
   * handler only fires while the input holds focus.
   */
  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // The scope menu portals out of the DOM but stays inside this panel's
    // REACT tree, so its key events still bubble to this handler. While it's
    // open Radix owns Escape and Tab — handling them again here would close
    // the menu and wipe the query on a single keystroke.
    if (scopeMenuOpen) return;
    // The input's IME keys bubble up here too.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (query) setQuery("");
      else close();
      return;
    }
    if (e.key !== "Tab") return;
    // Tab stops only: the narrow-window "Close search" button is always
    // `display: none` at the app's minimum width, and counted as `last` it
    // let Tab walk out of the palette from the real last stop.
    const focusables = [
      ...(panelRef.current?.querySelectorAll<HTMLElement>(
        'input, button:not([tabindex="-1"]), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? []),
    ].filter((el) => el.getClientRects().length > 0 && !el.matches(":disabled"));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const activeEl = document.activeElement;
    if (e.shiftKey && activeEl === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && activeEl === last) {
      e.preventDefault();
      first.focus();
    }
  };

  /**
   * Point the search at `next` by rewriting the query's `in:` token — the
   * token is the scope, so the dropdown edits the same text the user can.
   * Picking "everywhere" deletes it.
   *
   * The trailing space on an otherwise-empty query means the token is already
   * terminated, so whatever the user types next lands beside it rather than
   * inside it.
   */
  const applyScope = (next: Scope) => {
    if (next === "everywhere") setQuery(terms);
    else setQuery(terms ? `in:${next} ${terms}` : `in:${next} `);
  };

  const commit = async (r: Result) => {
    close();

    // Every route below but an item preview leaves a model's page too: App
    // shows that page ahead of the sidebar tab, so it stayed on screen over
    // the chat that had just been picked.
    if (r.kind === "chat") {
      setViewingSpace(null);
      useModelsStore.getState().setViewingModel(null);
      setSidebarTab("chats");
      await select(r.id);
      return;
    }

    if (r.kind === "space") {
      useModelsStore.getState().setViewingModel(null);
      setSidebarTab("spaces");
      setViewingSpace(r.id);
      return;
    }

    if (r.kind === "message") {
      setViewingSpace(null);
      useModelsStore.getState().setViewingModel(null);
      setSidebarTab("chats");
      // Park the target BEFORE selecting, so it's already waiting whichever
      // way the race goes — ChatCanvas picks it up as soon as the row is in
      // the transcript, which for a cold chat is only after `select` has
      // loaded the messages.
      setPendingJumpMessage(r.hit.message_id);
      await select(r.hit.session_id);
      return;
    }

    if (r.kind === "library") {
      if (r.dataset) {
        // Same route as a dataset chip in the composer.
        setViewingDataset(r.id);
        setViewingSpace(null);
        useModelsStore.getState().setViewingModel(null);
        setSidebarTab("library");
      } else {
        openPreview(r.id);
      }
      return;
    }

    if (r.kind === "document") {
      setViewingSpace(null);
      useModelsStore.getState().setViewingModel(null);
      setSidebarTab("writer");
      try {
        await useWriterStore.getState().open(r.id);
      } catch (e) {
        useToastStore.getState().push({
          kind: "error",
          title: "Couldn't open the document",
          body: e instanceof Error ? e.message : String(e),
        });
      }
      return;
    }

    if (r.kind === "routine") {
      goToSection("routines");
      useRoutineStore.getState().openEditor({ routine: r.routine });
      return;
    }

    if (r.kind === "agent") {
      goToSection("agents");
      useAgentStore.getState().openEditor(r.agent);
      return;
    }

    // snippet — same handler as the Snippets page's "Run" action: the chat
    // is created once the variables are filled, not before. In the Space it
    // was picked in, as "Run in Space" there does.
    const spaceId = spaceOnScreen();
    await expandAndPrimeSnippet(r.snippet, async () => {
      setViewingSpace(null);
      useModelsStore.getState().setViewingModel(null);
      setSidebarTab("chats");
      await newSession({
        spaceId,
        provider: r.snippet.provider ?? undefined,
        model: r.snippet.model ?? undefined,
      });
    });
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // Keys confirming or cancelling an IME candidate belong to the IME: Enter
    // opened a result, Esc wiped the query. keyCode 229 too — see ChatInput.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) =>
        results.length === 0 ? 0 : Math.min(i + 1, results.length - 1),
      );
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      const r = results[activeIndex];
      if (r) {
        e.preventDefault();
        void commit(r);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      // First Esc clears the query, second closes — same pattern as
      // Linear / Raycast: lets the user keep the palette open while
      // refining the search.
      if (query) {
        setQuery("");
      } else {
        close();
      }
    }
  };

  if (!open) return null;

  // Driven by `terms`, not the raw query: "in:messages" on its own is a scope
  // with nothing to match yet, so what's below it is still suggestions.
  const headerLabel = terms ? "Results" : "Suggestions";

  return (
    <>
      {/* Backdrop — full-window, semi-opaque + backdrop blur. Clicking
          anywhere outside the palette card closes the overlay. We attach
          to mousedown rather than click so the input doesn't blur first
          (which would race the close handler on some browsers). */}
      <div
        className="fixed inset-0 z-[55] bg-background/55 backdrop-blur-sm"
        onMouseDown={close}
        aria-hidden
      />

      {/* Palette card — centred horizontally, ~15% from the top so the
          eye lands on it without it feeling like a modal dialog. Stops
          propagation so backdrop clicks INSIDE the card don't close. */}
      <div
        ref={panelRef}
        // The overlay behaves as a modal — it covers the app and swallows
        // outside clicks — so it has to say so. Without `role="dialog"` /
        // `aria-modal` a screen reader announced nothing on open and kept
        // reading the chat underneath as if it were still live.
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        onKeyDown={onPanelKeyDown}
        className="fixed left-1/2 top-[12%] z-[56] w-full max-w-xl -translate-x-1/2 px-4"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="glass-popup overflow-hidden rounded-2xl border border-foreground/10 bg-popover/95 shadow-2xl backdrop-blur-2xl">
          {/* Input row */}
          <div className="flex items-center gap-3 border-b border-foreground/[0.06] px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-foreground/45" aria-hidden />
            {/* Input + the underlay that boxes its `in:` token.

                A substring of an <input> can't be styled, so the underlay is
                a character-for-character copy of the query rendered in
                transparent text directly behind it: only the box around the
                token is visible, and the input's own glyphs land on top of it.
                Both are unpadded and share `text-sm`, so the copy lines up.

                `outline` rather than `border` because outlines take no part in
                layout — a border would push every character after the token
                2px right in the copy but not in the input, and the box would
                sit off the word it's meant to mark. */}
            <div className="relative min-w-0 flex-1">
              {token && (
                <div
                  ref={mirrorRef}
                  aria-hidden
                  // `-m-2 p-2` grows the clipping box 8px on every side while
                  // leaving the text exactly where the input puts it, so the
                  // token's padding has somewhere to go: `overflow-hidden`
                  // clips at the padding EDGE, and without the slack a token
                  // at either end of the query lost the outer half of its box.
                  className="pointer-events-none absolute inset-0 -m-2 overflow-hidden p-2 whitespace-pre text-sm text-transparent"
                >
                  {query.slice(0, token.start)}
                  {/* `-mx` cancels `px` in the advance width: the box grows
                      outwards into its neighbours' space, so the characters
                      after the token stay put and the copy keeps lining up
                      with the input. Vertical padding needs no such
                      compensation — an inline box's is ink, not layout. */}
                  <span className="-mx-1.5 rounded-md bg-primary/15 px-1.5 py-[3px] outline outline-1 outline-primary/50">
                    {query.slice(token.start, token.end)}
                  </span>
                  {query.slice(token.end)}
                </div>
              )}
              <input
                ref={inputRef}
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onKeyDown}
                // Keep the underlay pinned to the input once the query is long
                // enough to scroll, or the box drifts off its word.
                onScroll={(e) => {
                  if (mirrorRef.current)
                    mirrorRef.current.scrollLeft = e.currentTarget.scrollLeft;
                }}
                placeholder="Search chats, messages, Spaces, Library, Writer…"
                spellCheck={false}
                // Combobox-over-listbox: ↑/↓ already moved a visual highlight
                // that existed only as a background colour. `aria-activedescendant`
                // is what turns that into something announceable, and keeps
                // real focus in the input so typing never breaks.
                aria-label="Search chats, messages, Spaces, snippets, the Library, Writer documents, routines and agents"
                role="combobox"
                aria-expanded={results.length > 0}
                aria-controls="search-results"
                aria-autocomplete="list"
                aria-activedescendant={
                  results.length > 0 ? `search-option-${activeIndex}` : undefined
                }
                // `block` matters: an inline-block input leaves the wrapper a
                // line box ~4px taller than the field, and the underlay —
                // which is `inset-0` on that wrapper — would draw its box
                // that much above the text it's marking.
                className="relative block w-full bg-transparent text-sm text-foreground placeholder:text-foreground/65 focus:outline-none"
              />
            </div>

            {/* Scope picker. Selecting a scope rewrites the query's `in:`
                token, so this menu and the text box are two views of one
                value — there's no second piece of state to drift. */}
            <DropdownMenu open={scopeMenuOpen} onOpenChange={setScopeMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Search scope: ${scope}`}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-foreground/10 bg-foreground/[0.05] pl-2 pr-1 text-xs capitalize text-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground"
                >
                  {scope}
                  <ChevronDown className="h-3 w-3 opacity-70" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                // Above the palette card (z-56), which the menu portals out of.
                className="z-[60] min-w-[9rem]"
                // Radix returns focus to the trigger on close; the palette is
                // only usable with focus in the input, where every key it
                // handles is bound.
                onCloseAutoFocus={(e) => {
                  e.preventDefault();
                  inputRef.current?.focus();
                }}
              >
                {SCOPES.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onSelect={() => applyScope(s)}
                    className="justify-between gap-4 capitalize"
                  >
                    {s}
                    {s === scope && (
                      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <kbd className="hidden rounded border border-foreground/10 bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-2xs tracking-wider text-foreground/40 sm:inline">
              Esc
            </kbd>
            <button
              type="button"
              onClick={close}
              aria-label="Close search"
              className="-mr-1 inline-flex h-7 w-7 items-center justify-center rounded-md text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground sm:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex items-center justify-between border-b border-foreground/[0.04] px-4 py-1.5">
            <span className="eyebrow text-foreground/45">
              {headerLabel}
            </span>
            {results.length > 0 && (
              <span className="text-2xs text-foreground/35">
                {results.length}
                {results.length === MAX_RESULTS ? "+" : ""}
              </span>
            )}
          </div>

          {results.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-foreground/45">
              {!query.trim()
                ? "Nothing yet — start a chat, create a Space, or save a snippet."
                : searching
                  ? "Searching…"
                  : !terms
                    ? // A bare `in:` token — a scope with nothing to look for
                      // yet. Only reachable when scoped, since an unscoped
                      // query with no terms is caught by the first branch.
                      `Type to search ${scope}.`
                    : scope === "everywhere"
                      ? `No matches for "${terms}"`
                      : `No ${scope} matching "${terms}"`}
            </div>
          ) : (
            // Rows were <button>s, which put every result in the tab order:
            // Tab moved focus off the input onto a result, and since Escape
            // was bound to the input the palette then had no keyboard exit.
            // As listbox options they're driven by `aria-activedescendant`
            // instead — same click behaviour, no stolen tab stops.
            <ul
              id="search-results"
              role="listbox"
              aria-label="Search results"
              className="max-h-[60vh] overflow-y-auto py-1"
            >
              {results.map((r, i) => (
                <li
                  key={`${r.kind}-${r.id}`}
                  id={`search-option-${i}`}
                  role="option"
                  aria-selected={i === activeIndex}
                  onMouseMove={(e) => mouseMoved(e) && setActiveIndex(i)}
                  // preventDefault on mousedown so the input doesn't blur
                  // before our click handler runs.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void commit(r)}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2.5 px-4 py-2 text-left text-sm transition-colors",
                    i === activeIndex
                      ? "bg-foreground/10"
                      : "hover:bg-foreground/[0.06]",
                  )}
                >
                  <ResultIcon kind={r.kind} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-foreground">
                      {r.label || "Untitled"}
                    </div>
                    {r.sub && (
                      <div className="truncate text-xs text-foreground/45">
                        {r.sub}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 text-2xs uppercase tracking-wider text-foreground/35">
                    {r.kind}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}

function ResultIcon({ kind }: { kind: ResultKind }) {
  const cls = "h-4 w-4 shrink-0 text-foreground/55";
  if (kind === "chat") return <MessageSquare className={cls} />;
  if (kind === "space") return <Layers className={cls} />;
  if (kind === "message") return <Quote className={cls} />;
  if (kind === "library") return <Library className={cls} />;
  if (kind === "document") return <PenLine className={cls} />;
  if (kind === "routine") return <CalendarClock className={cls} />;
  if (kind === "agent") return <Bot className={cls} />;
  return <SquareTerminal className={cls} />;
}

export const __testing = { parseQuery, followActive, shareRoom, spaceOnScreen };
