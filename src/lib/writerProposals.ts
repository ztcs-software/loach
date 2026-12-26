import { isolateHistory } from "@codemirror/commands";
import { searchPanelOpen } from "@codemirror/search";
import { EditorState, Prec, StateEffect, StateField, type Extension, type Range, type Transaction } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  showTooltip,
  tooltips,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type TooltipView,
  type ViewUpdate,
} from "@codemirror/view";
import { formatShortcut } from "@/lib/shortcuts";
import { finishSentence, retryProposal, stopSuggesting, stopWriter, suggestSentence } from "@/lib/writerAi";
import { wordChanges, type Edit, type WordChange } from "@/lib/writerEdits";
import { placeInParagraph } from "@/lib/writerFormat";
import { sectionOf, sentenceBegun, type Passage } from "@/lib/writerPrompts";
import { useSettingsStore } from "@/stores/settingsStore";
import { dispatchTo, openedDocument, useWriterStore, type WriterSection, type WriterTarget } from "@/stores/writerStore";

/*
 * What a model wrote, shown in the document without being in it: a proposal
 * the user accepts or discards. It lives in the editor's state, so it moves
 * along as the user types elsewhere and is still there after the app lock.
 * The passage it's for can't be edited meanwhile, so it always fits. Only one
 * that's still being proofread can: the user is writing somewhere in there.
 */

export interface Proposal {
  id: string;
  /** The request it came from. One about a longer text has several. */
  run: string;
  /** How it's asked for: the passage written again, as changes to parts of
   *  it, or proofread a paragraph at a time. These two say how it's going
   *  under the page (`ChangesBar`), not in the text. Or, with Tab or at a
   *  pause while typing, the sentence at the cursor finished: a suggestion
   *  that's gone as soon as the user writes something else, moves the cursor
   *  or asks for something. */
  how: "rewrite" | "edits" | "proofread" | "finish";
  /** The user didn't ask for it, so it isn't shown before it's ready. */
  quiet?: boolean;
  /** All of the text the request is about. */
  within: Passage;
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
  /** One of several changes from the same reply: they can only be asked for
   *  again together. */
  shared: boolean;
}

/** A change no single place was found for. */
export interface Unplaced extends Edit, Pick<Proposal, "id" | "run" | "within"> {}

/** Add one, in place of any that failed. */
export const addProposal = StateEffect.define<Pick<Proposal, "id" | "run" | "how" | "quiet" | "within" | "from" | "to">>();
export const updateProposal = StateEffect.define<Pick<Proposal, "id"> & Partial<Pick<Proposal, "text" | "phase" | "note">>>();
/** Put changes to parts of its passage in the place of a proposal. */
export const splitProposal = StateEffect.define<{
  id: string;
  parts: readonly (Passage & { text: string })[];
  unplaced: readonly Edit[];
  note: string;
}>();
/** Take away the ones with these ids, unplaced changes too. */
export const dropProposals = StateEffect.define<readonly string[]>();

/** Whether it's a paragraph being proofread, which can be edited. */
function open(p: Proposal): boolean {
  return p.how === "proofread" && p.phase === "working";
}

/** Whether a change reaches into the proposal's passage. Typing right before
 *  or after it doesn't. */
function reachesInto(tr: Transaction, p: Proposal): boolean {
  let hit = false;
  tr.changes.iterChangedRanges((from, to) => (hit ||= from < p.to && to > p.from));
  return hit;
}

/** What's left of a sentence's end after `tr`: the rest of it while the user
 *  types what it says, and nothing once they do something else. */
function leftOf(p: Proposal, tr: Transaction): Proposal[] {
  const { from, to } = tr.newSelection.main;
  const at = tr.changes.mapPos(p.from, 1);
  if (from !== at || to !== at) return [];
  if (!tr.docChanged) return [p];
  const typed = tr.newDoc.sliceString(p.from, at);
  const only = tr.changes.mapPos(p.from, -1) === p.from && tr.newDoc.length - tr.startState.doc.length === typed.length;
  if (!only || p.phase !== "ready" || !p.text.startsWith(typed) || p.text === typed) return [];
  const text = p.text.slice(typed.length);
  return [{ ...p, text, changes: wordChanges("", text) }];
}

export const proposals = StateField.define<{ list: readonly Proposal[]; unplaced: readonly Unplaced[]; shown: DecorationSet }>({
  create: () => ({ list: [], unplaced: [], shown: Decoration.none }),
  update(value, tr) {
    let { list, unplaced } = value;
    if ((tr.docChanged || tr.selection) && list.some((p) => p.how === "finish")) {
      list = list.flatMap((p) => (p.how === "finish" ? leftOf(p, tr) : [p]));
    }
    if (tr.docChanged && list.length + unplaced.length > 0) {
      const within = (w: Passage) => ({ from: tr.changes.mapPos(w.from, -1), to: tr.changes.mapPos(w.to, 1) });
      // Undo and a restored version do change a passage; its proposal goes.
      list = list
        .filter((p) => open(p) || !reachesInto(tr, p))
        .map((p) => {
          const from = tr.changes.mapPos(p.from, 1);
          // Before `from` where all of it was written over.
          const to = Math.max(from, tr.changes.mapPos(p.to, p.from === p.to ? 1 : -1));
          return { ...p, within: within(p.within), from, to };
        });
      unplaced = unplaced.map((u) => ({ ...u, within: within(u.within) }));
    }
    for (const e of tr.effects) {
      if (e.is(addProposal)) {
        const added: Proposal = { ...e.value, text: "", phase: "working", note: "", changes: [], shared: false };
        list = [...list.filter((p) => p.phase !== "failed" && p.how !== "finish"), added];
      } else if (e.is(dropProposals)) {
        list = list.filter((p) => !e.value.includes(p.id));
        unplaced = unplaced.filter((u) => !e.value.includes(u.id));
      } else if (e.is(splitProposal)) {
        const { id, parts, note } = e.value;
        const whole = list.find((p) => p.id === id);
        if (!whole) continue;
        const shared = parts.length + e.value.unplaced.length > 1;
        const split = parts.map(({ from, to, text }, i): Proposal => {
          const at = { from: whole.from + from, to: whole.from + to };
          const changes = wordChanges(tr.newDoc.sliceString(at.from, at.to), text);
          return { ...whole, ...at, id: `${id}-${i}`, text, phase: "ready", note, changes, shared };
        });
        list = list.flatMap((p) => (p === whole ? split : [p]));
        const { run, within } = whole;
        unplaced = [...unplaced, ...e.value.unplaced.map((u, i) => ({ ...u, id: `${id}-u${i}`, run, within }))];
      } else if (e.is(updateProposal)) {
        list = list.map((p) => {
          if (p.id !== e.value.id) return p;
          const next = { ...p, ...e.value };
          next.changes = next.phase === "ready" ? wordChanges(tr.newDoc.sliceString(p.from, p.to), next.text) : [];
          return next;
        });
      }
    }
    // Which one the cursor is at is shown too.
    if (list === value.list && !(tr.selection && list.length > 0)) return unplaced === value.unplaced ? value : { ...value, unplaced };
    return { list, unplaced, shown: show(tr.state, list) };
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
  const here = hereIn(state, list);
  for (const p of list) {
    if (p.how === "finish" && p.phase !== "failed") {
      if (p.quiet && p.phase === "working") continue;
      out.push(Decoration.widget({ widget: new Suggested(p.text, p.phase === "ready"), side: 1 }).range(p.to));
      continue;
    }
    if (p.phase === "working" && p.to > p.from && !open(p)) out.push(Decoration.mark({ class: "opacity-50" }).range(p.from, p.to));
    if (p.from === p.to && p.text) out.push(Decoration.widget({ widget: new Added(p.text), side: 1 }).range(p.to));
    for (const c of p.from === p.to ? [] : p.changes) {
      if (c.to > c.from) out.push(removed.range(p.from + c.from, p.from + c.to));
      if (c.insert && !below(p)) out.push(Decoration.widget({ widget: new Added(c.insert), side: 1 }).range(p.from + c.to));
    }
    if ((p.how === "edits" || p.how === "proofread") && p.changes.length === 0) continue;
    // A section can't be worked on again while another change waits in it.
    const again = p.how !== "edits" || !list.some((o) => o !== p && o.phase !== "failed" && o.from <= p.within.to && o.to >= p.within.from);
    out.push(Decoration.widget({ widget: new Bar(p, p === here, again && !p.shared), side: 2, block: true }).range(state.doc.lineAt(p.to).to));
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

/** How the sentence at the cursor could end, and the key that keeps it. */
class Suggested extends WidgetType {
  constructor(
    readonly text: string,
    readonly ready: boolean,
  ) {
    super();
  }
  override eq(other: Suggested) {
    return other.text === this.text && other.ready === this.ready;
  }
  override toDOM() {
    const el = document.createElement("span");
    el.className = `whitespace-pre-wrap break-words text-foreground/55 ${this.text ? "" : "animate-pulse"}`;
    el.textContent = this.text || "…";
    if (this.ready) {
      const key = document.createElement("kbd");
      key.className = "ml-1.5 rounded border border-foreground/20 px-1 py-px align-middle font-sans text-[0.65rem] text-foreground/65";
      key.textContent = "Tab";
      el.append(key);
    }
    return el;
  }
}

/** The line under a proposal: how it's going, and what can be done with it. */
class Bar extends WidgetType {
  constructor(
    readonly p: Proposal,
    /** The cursor is at it, so its keys work. */
    readonly here: boolean,
    readonly canRetry: boolean,
  ) {
    super();
  }
  override eq({ p, here, canRetry }: Bar) {
    return here === this.here && canRetry === this.canRetry && p.id === this.p.id && p.phase === this.p.phase && p.note === this.p.note && p.text === this.p.text;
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
      if (keys && this.here) {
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
        () => acceptProposals([p.id]),
        this.here ? "border-transparent bg-primary text-primary-foreground hover:bg-primary/90" : undefined,
      ),
      discard("Discard"),
      ...(this.canRetry ? [again()] : []),
    ];
  }
}

/** Put proposals into the open document, as one step to undo. */
export function acceptProposals(ids: readonly string[]) {
  const { openId } = useWriterStore.getState();
  const doc = openId && openedDocument(openId);
  if (!openId || !doc) return;
  const accepted = decidable(doc.state).filter((p) => ids.includes(p.id));
  if (accepted.length === 0) return;
  // The text before it stays in the version history. Not for the end of a
  // sentence: there are many of those, and room for only some versions.
  if (accepted.some((p) => p.how !== "finish")) doc.keep = "ai";
  dispatchTo(openId, {
    changes: accepted.flatMap((p) => p.changes.map((c) => ({ from: p.from + c.from, to: p.from + c.to, insert: c.insert }))),
    ...(accepted.length === 1 && { selection: { anchor: accepted[0].from + accepted[0].text.length }, scrollIntoView: true }),
    effects: dropProposals.of(accepted.map((p) => p.id)),
    annotations: isolateHistory.of("full"),
    userEvent: "input.complete",
    // Past the lock on their own passages.
    filter: false,
  });
}

function discardProposal(view: EditorView, id: string) {
  if (proposalOf(view.state, id)?.phase === "working") stopWriter();
  else view.dispatch({ effects: dropProposals.of([id]) });
}

/** The proposals there's something to accept in, in the order of the text. */
function decidable(state: EditorState | undefined): Proposal[] {
  const list = state?.field(proposals, false)?.list ?? [];
  return list.filter((p) => p.phase === "ready" && p.changes.length > 0).sort((a, b) => a.from - b.from);
}

/** Go to the next proposal from the cursor on, or to the one before it, and
 *  round to the other end of the text. */
export function goToProposal(view: EditorView, step: 1 | -1) {
  const all = decidable(view.state);
  if (all.length === 0) return;
  const { head } = view.state.selection.main;
  const here = all.indexOf(proposalHere(view.state)!);
  const near = step > 0 ? all.findIndex((p) => p.from > head) : all.filter((p) => p.to < head).length - 1;
  const at = here >= 0 ? here + step : near >= 0 ? near : step > 0 ? 0 : -1;
  const { to } = all[(at + all.length) % all.length];
  view.dispatch({ selection: { anchor: to }, effects: EditorView.scrollIntoView(to, { y: "center" }) });
}

/** The proposal on the lines the cursor is in. */
function proposalHere(state: EditorState): Proposal | undefined {
  return hereIn(state, state.field(proposals).list);
}

function hereIn(state: EditorState, list: readonly Proposal[]): Proposal | undefined {
  const { from, to } = state.selection.main;
  // A sentence's end is always right at the cursor.
  const finish = list.find((p) => p.how === "finish");
  if (finish) return finish;
  return list.find((p) => to >= state.doc.lineAt(p.from).from && from <= state.doc.lineAt(p.to).to);
}

const keys = keymap.of([
  {
    key: "Mod-Enter",
    run: (view) => {
      const p = proposalHere(view.state);
      if (p && p.changes.length > 0) acceptProposals([p.id]);
      // One the user can't be looking at is shown first.
      else goToProposal(view, 1);
      return view.state.field(proposals).list.length > 0 || !!p;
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

/** Tab in a text: keep what's suggested at the cursor, or have the sentence
 *  there finished. In lists, code and the like it indents, but not a plain
 *  paragraph: that would make it a block of code. */
export function finishOnTab(view: EditorView): boolean {
  const { state } = view;
  const suggested = state.field(proposals).list.find((p) => p.how === "finish" && p.phase === "ready");
  if (suggested) {
    acceptProposals([suggested.id]);
    return true;
  }
  const place = placeInParagraph(state);
  const { openId } = useWriterStore.getState();
  if (place === "end" && openId && targetOf(state) === "cursor") finishSentence(openId);
  return place !== null;
}

/** How long the user stops typing before the rest of the sentence is
 *  suggested, and how many words of it there must be to go on. */
const PAUSE_MS = 500;
const MIN_WORDS = 3;

/** Suggests the rest of the sentence when the user pauses while typing it, if
 *  that's switched on. */
export class TypingPause {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly view: EditorView) {}

  update(u: ViewUpdate) {
    if (!u.docChanged && !u.selectionSet && !u.focusChanged) return;
    clearTimeout(this.timer);
    if (!u.view.hasFocus) stopSuggesting();
    else if (u.transactions.some((tr) => tr.isUserEvent("input.type"))) this.wait();
  }

  destroy() {
    clearTimeout(this.timer);
    stopSuggesting();
  }

  private wait() {
    this.timer = setTimeout(() => {
      const { state, composing } = this.view;
      const { openId } = useWriterStore.getState();
      if (!openId || !useSettingsStore.getState().writer_suggestions) return;
      // Still choosing a character, as in Chinese or Japanese.
      if (composing) this.wait();
      else if (placeInParagraph(state) === "end" && !proposalHere(state)) {
        const begun = sentenceBegun(state.doc.toString(), state.selection.main.head);
        // Chinese and Japanese put no spaces between words.
        const words = begun.match(/\p{Ideographic}|[\p{L}\p{M}\p{N}]+/gu);
        if (words && words.length >= MIN_WORDS) suggestSentence(openId);
      }
    }, PAUSE_MS);
  }
}

export const suggestWhileTyping = ViewPlugin.fromClass(TypingPause);

const lock = EditorState.changeFilter.of((tr) => {
  const held = tr.startState.field(proposals).list.filter((p) => p.to > p.from && p.phase !== "failed" && !open(p));
  // Marks around a text are put in both or not at all.
  if (tr.isUserEvent("format")) return !held.some((p) => reachesInto(tr, p));
  return held.length === 0 || [...held].sort((a, b) => a.from - b.from).flatMap((p) => [p.from, p.to]);
});

/** Whether nothing else can be asked for its passage. The next request
 *  replaces one that failed, with nothing to decide on, and a sentence's end. */
function waits(p: Proposal): boolean {
  return p.phase !== "failed" && p.how !== "finish";
}

function targetOf(state: EditorState): WriterTarget {
  const { from, to } = state.selection.main;
  if (state.field(proposals).list.some((p) => waits(p) && from <= p.to && to >= p.from)) return "taken";
  return from < to && /\S/.test(state.sliceDoc(from, to)) ? "selection" : "cursor";
}

/** What the ask bar can do with the section the cursor is in. */
function sectionTarget(state: EditorState): WriterSection {
  const section = sectionOf(state.doc.toString(), state.selection.main.head);
  if (!section) return "none";
  const taken = state.field(proposals).list.some((p) => waits(p) && p.from < section.to && p.to > section.from);
  return taken ? "taken" : "free";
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
    const { list, unplaced } = u.state.field(proposals);
    const here = proposalHere(u.state);
    const next = { target: targetOf(u.state), section: sectionTarget(u.state), proposals: list, unplaced, proposalHere: here?.id ?? null };
    const now = useWriterStore.getState();
    if (Object.entries(next).some(([key, value]) => now[key as keyof typeof next] !== value)) useWriterStore.setState(next);
    if (here && here !== proposalHere(u.startState)) follow(u.view, here.id);
  }),
];
