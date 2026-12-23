import { isolateHistory } from "@codemirror/commands";
import { searchPanelOpen } from "@codemirror/search";
import { EditorState, Prec, StateEffect, StateField, type Extension, type Range, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, keymap, showTooltip, tooltips, WidgetType, type DecorationSet, type TooltipView } from "@codemirror/view";
import { formatShortcut } from "@/lib/shortcuts";
import { retryProposal, stopWriter } from "@/lib/writerAi";
import { wordChanges, type WordChange } from "@/lib/writerEdits";
import { dispatchTo, openedDocument, useWriterStore, type WriterTarget } from "@/stores/writerStore";

/*
 * What a model wrote, shown in the document without being in it: a proposal
 * the user accepts or discards. It lives in the editor's state, so it moves
 * along as the user types elsewhere and is still there after the app lock.
 * The passage it's for can't be edited meanwhile, so it always fits.
 */

export interface Proposal {
  id: string;
  /** The passage it replaces; empty when it's to be put at the cursor. */
  from: number;
  to: number;
  text: string;
  phase: "working" | "ready" | "failed";
  /** What the line under it says: what's going on, something to check before
   *  accepting, or what went wrong. */
  note: string;
  /** What it changes, once it's ready. */
  changes: WordChange[];
}

/** Add one, in place of any that failed. */
export const addProposal = StateEffect.define<Pick<Proposal, "id" | "from" | "to">>();
export const updateProposal = StateEffect.define<Pick<Proposal, "id"> & Partial<Pick<Proposal, "text" | "phase" | "note">>>();
const dropProposal = StateEffect.define<string>();

/** Whether a change reaches into the proposal's passage. Typing right before
 *  or after it doesn't. */
function reachesInto(tr: Transaction, p: Proposal): boolean {
  let hit = false;
  tr.changes.iterChangedRanges((from, to) => (hit ||= from < p.to && to > p.from));
  return hit;
}

export const proposals = StateField.define<{ list: readonly Proposal[]; shown: DecorationSet }>({
  create: () => ({ list: [], shown: Decoration.none }),
  update(value, tr) {
    let list = value.list;
    if (tr.docChanged && list.length > 0) {
      // Undo and a restored version do change a passage; its proposal goes.
      list = list
        .filter((p) => !reachesInto(tr, p))
        .map((p) => ({ ...p, from: tr.changes.mapPos(p.from, 1), to: tr.changes.mapPos(p.to, p.from === p.to ? 1 : -1) }));
    }
    for (const e of tr.effects) {
      if (e.is(addProposal))
        list = [...list.filter((p) => p.phase !== "failed"), { ...e.value, text: "", phase: "working", note: "", changes: [] }];
      else if (e.is(dropProposal)) list = list.filter((p) => p.id !== e.value);
      else if (e.is(updateProposal)) {
        list = list.map((p) => {
          if (p.id !== e.value.id) return p;
          const next = { ...p, ...e.value };
          next.changes = next.phase === "ready" ? wordChanges(tr.newDoc.sliceString(p.from, p.to), next.text) : [];
          return next;
        });
      }
    }
    return list === value.list ? value : { list, shown: show(tr.state, list) };
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.shown),
});

export function proposalOf(state: EditorState | undefined, id: string): Proposal | undefined {
  return state?.field(proposals, false)?.list.find((p) => p.id === id);
}

/** Whether the new text goes under the passage rather than between its words:
 *  while it's being written, and when it replaces all of a longer one. */
function below(p: Proposal): boolean {
  if (p.from === p.to) return false;
  const [only, more] = p.changes;
  return p.phase === "working" || (!!only && !more && only.from === 0 && only.to === p.to - p.from && only.to > 60);
}

function show(state: EditorState, list: readonly Proposal[]): DecorationSet {
  const out: Range<Decoration>[] = [];
  for (const p of list) {
    if (p.phase === "working" && p.to > p.from) out.push(Decoration.mark({ class: "opacity-50" }).range(p.from, p.to));
    if (p.from === p.to && p.text) out.push(Decoration.widget({ widget: new Added(p.text), side: 1 }).range(p.to));
    for (const c of p.from === p.to ? [] : p.changes) {
      if (c.to > c.from) out.push(removed.range(p.from + c.from, p.from + c.to));
      if (c.insert && !below(p)) out.push(Decoration.widget({ widget: new Added(c.insert), side: 1 }).range(p.from + c.to));
    }
    out.push(Decoration.widget({ widget: new Bar(p), side: 2, block: true }).range(state.doc.lineAt(p.to).to));
  }
  return Decoration.set(out, true);
}

const removed = Decoration.mark({ tagName: "del", class: "rounded-[3px] bg-red-500/15 text-foreground/60 decoration-foreground/40" });

const ADDED = "whitespace-pre-wrap break-words rounded-[3px] bg-emerald-500/20 no-underline";

class Added extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: Added) {
    return other.text === this.text;
  }
  override toDOM() {
    const el = document.createElement("ins");
    el.className = ADDED;
    el.textContent = this.text;
    return el;
  }
  override updateDOM(el: HTMLElement) {
    el.textContent = this.text;
    return true;
  }
}

/** The line under a proposal: how it's going, and what can be done with it. */
class Bar extends WidgetType {
  constructor(readonly p: Proposal) {
    super();
  }
  override eq({ p }: Bar) {
    return p.id === this.p.id && p.phase === this.p.phase && p.note === this.p.note && p.text === this.p.text;
  }
  override toDOM(view: EditorView) {
    const el = document.createElement("div");
    // In line with the text (`.cm-line`).
    el.className = "my-1.5 pl-1.5";
    el.dataset.proposal = this.p.id;
    el.dataset.phase = this.p.phase;
    const text = document.createElement("div");
    const row = document.createElement("div");
    row.className = "flex flex-wrap items-center gap-1.5 py-1 font-sans text-xs";
    const note = document.createElement("span");
    row.append(...this.buttons(view), note);
    el.append(text, row);
    this.fill(el);
    return el;
  }
  // The text arrives many times a second: its buttons must stay the same ones
  // to be clicked.
  override updateDOM(el: HTMLElement) {
    if (el.dataset.proposal !== this.p.id || el.dataset.phase !== this.p.phase || this.p.phase === "ready") return false;
    this.fill(el);
    return true;
  }
  override ignoreEvent() {
    return true;
  }

  private fill(el: HTMLElement) {
    const { p } = this;
    const [text, row] = el.children as unknown as [HTMLElement, HTMLElement];
    text.textContent = below(p) ? p.text : "";
    text.className = text.textContent ? `${ADDED} -ml-1.5 px-1.5 py-1` : "hidden";
    const note = row.lastElementChild as HTMLElement;
    note.textContent = p.note;
    note.className = p.phase === "failed" ? "text-destructive dark:text-red-400" : `text-foreground/60 ${p.phase === "working" ? "animate-pulse" : ""}`;
  }

  private buttons(view: EditorView): HTMLElement[] {
    const { p } = this;
    const button = (label: string, keys: string, run: () => void, look = "border-foreground/15 hover:bg-foreground/10") => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `rounded-lg border px-2.5 py-1 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${look}`;
      el.textContent = label;
      if (keys) {
        const hint = document.createElement("span");
        hint.className = "ml-1.5 font-normal opacity-60";
        hint.textContent = keys;
        el.append(hint);
      }
      // The editor keeps the keyboard and its selection.
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", () => {
        run();
        view.focus();
      });
      return el;
    };
    const discard = (label: string) => button(label, "Esc", () => discardProposal(view, p.id));
    const again = () => button("Try again", "", () => retryProposal(p.id));
    if (p.phase === "working") return [discard("Stop")];
    if (p.phase === "failed") return [again(), discard("Close")];
    if (p.changes.length === 0) return [discard("Close"), again()];
    return [
      button(
        "Accept",
        formatShortcut({ mod: true, keys: ["Enter"] }),
        () => acceptProposal(p.id),
        "border-transparent bg-primary text-primary-foreground hover:bg-primary/90",
      ),
      discard("Discard"),
      again(),
    ];
  }
}

/** Put a proposal into the open document, as one step to undo. */
export function acceptProposal(id: string) {
  const { openId } = useWriterStore.getState();
  const doc = openId && openedDocument(openId);
  const p = doc ? proposalOf(doc.state, id) : undefined;
  if (!openId || !doc || p?.phase !== "ready") return;
  // The text before it stays in the version history.
  doc.keep = "ai";
  dispatchTo(openId, {
    changes: p.changes.map((c) => ({ from: p.from + c.from, to: p.from + c.to, insert: c.insert })),
    selection: { anchor: p.from + p.text.length },
    effects: dropProposal.of(id),
    annotations: isolateHistory.of("full"),
    userEvent: "input.complete",
    // Past the lock on its own passage.
    filter: false,
    scrollIntoView: true,
  });
}

function discardProposal(view: EditorView, id: string) {
  if (proposalOf(view.state, id)?.phase === "working") stopWriter();
  else view.dispatch({ effects: dropProposal.of(id) });
}

/** Take a proposal away from `state`'s document. */
export function dropping(id: string) {
  return { effects: dropProposal.of(id) };
}

/** The proposal on the lines the cursor is in. */
function proposalHere(state: EditorState): Proposal | undefined {
  const { from, to } = state.selection.main;
  return state
    .field(proposals)
    .list.find((p) => to >= state.doc.lineAt(p.from).from && from <= state.doc.lineAt(p.to).to);
}

const keys = keymap.of([
  {
    key: "Mod-Enter",
    run: (view) => {
      const p = proposalHere(view.state) ?? view.state.field(proposals).list[0];
      if (!p) return false;
      // One the user can't be looking at is shown first.
      if (p !== proposalHere(view.state)) view.dispatch({ selection: { anchor: p.to }, scrollIntoView: true });
      else if (p.changes.length > 0) acceptProposal(p.id);
      return true;
    },
  },
  {
    key: "Escape",
    run: (view) => {
      const p = proposalHere(view.state);
      // The find bar closes first.
      if (!p || searchPanelOpen(view.state)) return false;
      discardProposal(view, p.id);
      return true;
    },
  },
]);

const lock = EditorState.changeFilter.of((tr) => {
  const held = tr.startState.field(proposals).list.filter((p) => p.to > p.from && p.phase !== "failed");
  return held.length === 0 || [...held].sort((a, b) => a.from - b.from).flatMap((p) => [p.from, p.to]);
});

function targetOf(state: EditorState): WriterTarget {
  const { from, to } = state.selection.main;
  // One that failed has nothing to decide on: the next request replaces it.
  if (state.field(proposals).list.some((p) => p.phase !== "failed" && from <= p.to && to >= p.from)) return "taken";
  return from < to && /\S/.test(state.sliceDoc(from, to)) ? "selection" : "cursor";
}

/** Where `WriterView` puts the menu of what can be done with a selection. */
function menuHost(view: EditorView): TooltipView {
  const dom = document.createElement("div");
  useWriterStore.setState({ menuHost: dom });
  return {
    dom,
    offset: { x: 0, y: 6 },
    // At the edge of the page while the end the user dragged to is past it,
    // as after Ctrl+A.
    getCoords: (pos) => {
      const page = view.scrollDOM.getBoundingClientRect();
      const { from, to } = view.state.selection.main;
      const top = view.documentTop + view.lineBlockAt(from).top;
      const bottom = view.documentTop + view.lineBlockAt(to).bottom;
      const at = view.coordsAtPos(pos);
      if (at && at.bottom > page.top && at.top < page.bottom) return at;
      const left = view.contentDOM.querySelector(".cm-line")?.getBoundingClientRect().left ?? page.left;
      const inView = bottom > page.top && top < page.bottom;
      const y = !inView ? -10_000 : pos === from ? page.top + 1 : page.bottom - 1;
      return { left, right: left, top: y, bottom: y };
    },
    destroy: () => {
      if (useWriterStore.getState().menuHost === dom) useWriterStore.setState({ menuHost: null });
    },
  };
}

const selectionMenu = showTooltip.compute(["selection", "doc", proposals], (state) => {
  if (targetOf(state) !== "selection") return null;
  const { from, head } = state.selection.main;
  // At the end the user dragged to, away from what's selected.
  return { pos: head, above: head === from, create: menuHost };
});

/** Not while the mouse is still selecting: it would run into the menu. */
const whileSelecting = EditorView.domEventHandlers({
  mousedown: (_, view) => {
    view.dom.dataset.selecting = "";
    window.addEventListener("mouseup", () => delete view.dom.dataset.selecting, { once: true });
  },
});

const theme = EditorView.theme({
  ".cm-tooltip": { border: "none", backgroundColor: "transparent", zIndex: "20" },
  "&[data-selecting] .cm-tooltip": { visibility: "hidden" },
});

/** Scroll along as a proposal grows, so its buttons stay on the page; not
 *  while the user works elsewhere in the text, or has scrolled away. */
function follow(view: EditorView, id: string) {
  view.requestMeasure({
    read: () => {
      const bar = view.contentDOM.querySelector(`[data-proposal="${id}"]`)?.getBoundingClientRect();
      const page = view.scrollDOM.getBoundingClientRect();
      return bar && bar.top < page.bottom + page.height / 2 ? bar.bottom + 8 - page.bottom : 0;
    },
    write: (hidden) => {
      if (hidden > 0) view.scrollDOM.scrollTop += hidden;
    },
  });
}

export const proposalExtensions: Extension = [
  proposals,
  lock,
  Prec.highest(keys),
  selectionMenu,
  // Within the text, clear of the ask bar under it.
  tooltips({ tooltipSpace: (view) => view.scrollDOM.getBoundingClientRect() }),
  whileSelecting,
  theme,
  EditorView.updateListener.of((u) => {
    const target = targetOf(u.state);
    if (useWriterStore.getState().target !== target) useWriterStore.setState({ target });
    const here = proposalHere(u.state);
    if (here && here !== proposalHere(u.startState)) follow(u.view, here.id);
  }),
];
