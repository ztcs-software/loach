import { redoDepth, undoDepth } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Line, StateCommand, TransactionSpec } from "@codemirror/state";
import type { KeyBinding } from "@codemirror/view";
import type { Passage } from "@/lib/writerPrompts";
import { useWriterStore, type WriterFormat, type WriterLine } from "@/stores/writerStore";

/*
 * Formatting a text document: its Markdown marks put in and taken out, for the
 * toolbar and the keys. What's bold or a link already is read from the
 * editor's own parse of the text, so it's what the page shows.
 */

type Tree = ReturnType<typeof syntaxTree>;
type Node = ReturnType<Tree["resolveInner"]>;

export type Mark = "bold" | "italic" | "strike" | "code";

const MARKS: Record<Mark, { node: string; text: string }> = {
  bold: { node: "StrongEmphasis", text: "**" },
  italic: { node: "Emphasis", text: "*" },
  strike: { node: "Strikethrough", text: "~~" },
  code: { node: "InlineCode", text: "`" },
};

const CODE = /^(FencedCode|CodeBlock)$/;
/** Blocks whose lines can't be made a heading or a list. */
const NOT_LINES = /^(FencedCode|CodeBlock|Table|HorizontalRule|HTMLBlock)$/;
const TEXT_BLOCK = /^(Paragraph|ATXHeading\d|SetextHeading\d|Task|TableCell)$/;
const INLINE = /^(StrongEmphasis|Emphasis|Strikethrough|Link|InlineCode|Image|Autolink|URL|HTMLTag|Escape|Entity)$/;

/** The parsed text, up to `to` at least where that doesn't take long. */
function treeTo(state: EditorState, to: number): Tree {
  return ensureSyntaxTree(state, to, 200) ?? syntaxTree(state);
}

/** The node called `name` that a passage is in; a cursor right before or after
 *  one isn't in it. */
function around(tree: Tree, name: string, { from, to }: Passage): Node | null {
  let node: Node | null = tree.resolveInner(from, from < to ? 1 : 0);
  while (node && !(node.name === name && node.to >= to)) node = node.parent;
  return node;
}

/** What a mark's node says, without the marks. */
function textOf(node: Node): Passage {
  const close = node.name === "Link" ? node.getChildren("LinkMark")[1] : node.lastChild;
  return { from: node.firstChild!.to, to: close!.from };
}

function unwrap(node: Node): ChangeSpec[] {
  const text = textOf(node);
  return [
    { from: node.from, to: text.from },
    { from: text.to, to: node.to },
  ];
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** What a line starts with: `> `, spaces, and a heading's or a list's mark. */
const LINE_START =
  /^((?:[ \t]*>[ \t]?)*)([ \t]*)((?:#{1,6}|[-*+][ \t]+\[[ xX]\]|[-*+]|\d{1,9}[.)])(?:[ \t]+|$))?/;

interface Row {
  from: number;
  quote: string;
  indent: string;
  mark: string;
  kind: Exclude<WriterLine, "code">;
  /** Nothing on it, other than a quote's mark. */
  blank: boolean;
}

function rowOf(line: Line): Row {
  const [start, quote, indent, mark = ""] = LINE_START.exec(line.text)!;
  const kind = mark.startsWith("#")
    ? mark.trim().length
    : /\d/.test(mark)
      ? "number"
      : mark.includes("[")
        ? "check"
        : mark
          ? "bullet"
          : "text";
  return { from: line.from, quote, indent, mark, kind, blank: !mark && start.length === line.length };
}

/** Where the text of a line starts. */
function textStart(row: Row): number {
  return row.from + row.quote.length + row.indent.length + row.mark.length;
}

function isList({ kind }: Row): boolean {
  return kind === "bullet" || kind === "number" || kind === "check";
}

/** How many quotes a line is in. */
function depth(row: Row): number {
  return row.quote.split(">").length - 1;
}

/** The block called one of `names` that a line is in. */
function blockAt(tree: Tree, row: Row, names: RegExp): Node | null {
  let node: Node | null = tree.resolveInner(row.from + row.quote.length + row.indent.length, 1);
  while (node && !names.test(node.name)) node = node.parent;
  return node;
}

function rowsOf(state: EditorState, { from, to }: Passage): Row[] {
  const last = state.doc.lineAt(to);
  // One that's selected up to its start only isn't meant.
  const end = from < to && to === last.from ? last.number - 1 : last.number;
  const rows: Row[] = [];
  for (let n = state.doc.lineAt(from).number; n <= end; n++) rows.push(rowOf(state.doc.line(n)));
  return rows;
}

function rowAt(state: EditorState, line: number): Row | null {
  return line >= 1 && line <= state.doc.lines ? rowOf(state.doc.line(line)) : null;
}

/** Make the selected lines headings of a level, a list, or plain text. Lines
 *  that are all in such a list already become plain text. */
export function setLines(kind: Row["kind"]): StateCommand {
  return ({ state, dispatch }) => {
    const tree = treeTo(state, state.selection.main.to);
    const all = rowsOf(state, state.selection.main);
    const rows = all.filter((r) => (all.length === 1 || !r.blank) && !blockAt(tree, r, NOT_LINES));
    if (rows.length === 0) return true;
    const to = typeof kind === "string" && rows.every((r) => r.kind === kind) ? "text" : kind;

    const first = rows[0];
    const last = rows[rows.length - 1];
    const above = rowAt(state, state.doc.lineAt(first.from).number - 1);
    const below = rowAt(state, state.doc.lineAt(last.from).number + 1);
    const changes: ChangeSpec[] = [];
    // Right under a list, Markdown takes plain text for more of its last item,
    // and right above one for more of that text.
    if (to === "text" && isList(first) && above && isList(above) && depth(above) >= depth(first)) {
      changes.push({ from: first.from, insert: `${first.quote}\n` });
    }
    // The last number at each indent. A list right above is carried on.
    const numbers: number[] = [];
    if (above?.kind === "number") numbers[above.indent.length] = parseInt(above.mark, 10);
    for (const row of rows) {
      if (row.kind === to && to !== "number") continue;
      let { indent } = row;
      let mark = "";
      if (typeof to === "number") {
        indent = "";
        mark = `${"#".repeat(to)} `;
      } else if (to === "text") {
        indent = "";
      } else if (to === "number") {
        // What's under a numbered item is indented by three, not two.
        if (isList(row) && row.kind !== "number") indent = " ".repeat(Math.ceil(indent.length / 2) * 3);
        numbers.length = Math.min(numbers.length, indent.length + 1);
        numbers[indent.length] = (numbers[indent.length] ?? 0) + 1;
        mark = `${numbers[indent.length]}. `;
      } else {
        mark = to === "check" ? "- [ ] " : "- ";
      }
      if (indent + mark !== row.indent + row.mark) {
        changes.push({ from: row.from + row.quote.length, to: textStart(row), insert: indent + mark });
      }
    }
    if (to === "text" && isList(last) && below && isList(below) && depth(below) <= depth(last)) {
      changes.push({ from: below.from, insert: `${below.quote}\n` });
    }
    return put(state, dispatch, changes);
  };
}

/** Put the selected lines in a quote, or take them out of one. */
export const toggleQuote: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  const tree = treeTo(state, main.to);
  // A code block goes in or out as a whole.
  const code = (pos: number) => blockAt(tree, rowOf(state.doc.lineAt(pos)), CODE);
  const rows = rowsOf(state, { from: code(main.from)?.from ?? main.from, to: code(main.to)?.to ?? main.to });
  if (!rows.every((r) => r.quote || r.blank) || !rows.some((r) => r.quote)) {
    const plain = rows.filter((r) => !r.quote);
    return put(state, dispatch, plain.map((r) => ({ from: r.from, insert: r.blank && rows.length > 1 ? ">" : "> " })));
  }
  const changes: ChangeSpec[] = rows.map((r) => ({ from: r.from, to: r.from + /^(?:[ \t]*>[ \t]?)?/.exec(r.quote)![0].length }));
  // Right under a quote, Markdown takes plain text for more of it.
  const above = rowAt(state, state.doc.lineAt(rows[0].from).number - 1);
  if (above && !above.blank && depth(above) >= depth(rows[0])) {
    changes.unshift({ from: rows[0].from, insert: `${rows[0].quote.replace(/^[ \t]*>[ \t]?/, "")}\n` });
  }
  return put(state, dispatch, changes);
};

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** A passage without the spaces and marks at its ends. Also without punctuation
 *  there that's against a word outside it, which Markdown minds for every mark
 *  but code: `one**, two**` isn't bold, `one, **two**` is. */
function trim(state: EditorState, tree: Tree, { from, to }: Passage, mark: Mark | "link"): Passage {
  const word = /[\p{L}\p{N}]/u;
  const at = (pos: number) => state.sliceDoc(pos, pos + 1);
  const edge = (pos: number, outside: number) =>
    /\s/.test(at(pos)) || (mark !== "code" && mark !== "link" && !word.test(at(pos)) && word.test(at(outside)));
  for (let was = -1; from < to && was !== to - from; ) {
    was = to - from;
    const first = tree.resolveInner(from, 1);
    if (first.name.endsWith("Mark")) from = Math.min(first.to, to);
    const last = tree.resolveInner(to, -1);
    if (last.name.endsWith("Mark")) to = Math.max(last.from, from);
    if (from < to && edge(from, from - 1)) from++;
    if (from < to && edge(to - 1, to)) to--;
  }
  return { from, to };
}

/** The parts of a passage that `mark` can go around: a line or a table's cell
 *  at a time, without what the line starts with. Of a cursor, the word it's
 *  in, or else the cursor itself. */
function partsOf(state: EditorState, tree: Tree, { from, to }: Passage, mark: Mark | "link"): Passage[] {
  if (from === to) {
    const row = rowOf(state.doc.lineAt(from));
    if (blockAt(tree, row, CODE)) return [];
    const at = Math.max(from, textStart(row));
    const word = state.wordAt(at);
    return [word && word.from < at && at < word.to ? word : { from: at, to: at }];
  }
  const parts: Passage[] = [];
  tree.iterate({
    from,
    to,
    enter: (block) => {
      if (CODE.test(block.name)) return false;
      if (!TEXT_BLOCK.test(block.name)) return;
      // Not the line under a heading that makes it one.
      const end = Math.min(to, block.name.startsWith("Setext") ? block.node.lastChild!.from - 1 : block.to);
      for (let at = Math.max(from, block.from); at <= end; ) {
        const line = state.doc.lineAt(at);
        const part = trim(state, tree, { from: Math.max(at, textStart(rowOf(line))), to: Math.min(end, line.to) }, mark);
        if (part.from < part.to) parts.push(part);
        at = line.to + 1;
      }
      return false;
    },
  });
  return parts;
}

/** A passage made longer where marks around it would break others: across the
 *  end of one, or in code or a link's address. */
function grow(tree: Tree, { from, to }: Passage): Passage {
  for (let grown = true; grown; ) {
    grown = false;
    tree.iterate({
      from,
      to,
      enter: ({ node }) => {
        if (!INLINE.test(node.name) || node.from >= to || node.to <= from || (from <= node.from && to >= node.to)) return;
        if (/^(StrongEmphasis|Emphasis|Strikethrough|Link)$/.test(node.name)) {
          const text = textOf(node);
          if (from >= text.from && to <= text.to) return;
        }
        from = Math.min(from, node.from);
        to = Math.max(to, node.to);
        grown = true;
      },
    });
  }
  return { from, to };
}

/** Put marks around the parts that don't have them, in the place of any that
 *  only some of a part has. */
function wrap(tree: Tree, parts: readonly Passage[], name: string, open: string, close: string): ChangeSpec[] {
  const whole: Passage[] = [];
  for (const part of parts) {
    if (around(tree, name, part)) continue;
    const p = grow(tree, part);
    // The same marks right beside these would run together with them.
    if (open === close) {
      tree.iterate({
        ...p,
        enter: (node) => {
          if (node.name === name) Object.assign(p, { from: Math.min(p.from, node.from), to: Math.max(p.to, node.to) });
        },
      });
    }
    const last = whole[whole.length - 1];
    if (last && p.from < last.to) Object.assign(last, { from: Math.min(last.from, p.from), to: Math.max(last.to, p.to) });
    else whole.push(p);
  }
  return whole.flatMap((p) => {
    const inner: ChangeSpec[] = [];
    tree.iterate({
      ...p,
      enter: ({ node }) => {
        if (node.name === name && node.from >= p.from && node.to <= p.to) inner.push(...unwrap(node));
      },
    });
    return [{ from: p.from, insert: open }, ...inner, { from: p.to, insert: close }];
  });
}

/** Whether a mark is among the characters right after a position, or before
 *  it. `***` is bold and italic, `**` isn't italic. */
function beside(state: EditorState, mark: Mark, pos: number, step: 1 | -1): boolean {
  const { text } = MARKS[mark];
  let n = 0;
  for (let at = step > 0 ? pos : pos - 1; state.sliceDoc(at, at + 1) === text[0]; at += step) n++;
  return text.length === 2 ? n >= 2 : n % 2 === 1;
}

/** Whether the cursor is between marks with nothing in them yet, which
 *  Markdown doesn't take for marks. */
function inEmptyPair(state: EditorState, mark: Mark, pos: number): boolean {
  return beside(state, mark, pos, -1) && beside(state, mark, pos, 1);
}

/** How to go on without a mark from the end of what has it, `null` where the
 *  cursor isn't there. A space typed last goes outside: `**so far |**` isn't
 *  bold until there's a word after it. */
function leave(state: EditorState, tree: Tree, mark: Mark, pos: number): TransactionSpec | null {
  const { node, text } = MARKS[mark];
  const here = around(tree, node, { from: pos, to: pos });
  if (here) return /^[*_~`]+$/.test(state.sliceDoc(pos, here.to)) ? { selection: { anchor: here.to } } : null;
  const line = state.doc.lineAt(pos);
  const spaces = /[ \t]*$/.exec(line.text.slice(0, pos - line.from))![0];
  if (!spaces || !beside(state, mark, pos, 1)) return null;
  const end = pos - spaces.length;
  const moved: TransactionSpec = {
    changes: [
      { from: end, to: pos },
      { from: pos + text.length, insert: spaces },
    ],
    selection: { anchor: pos + text.length },
  };
  return around(syntaxTree(state.update(moved).state), node, { from: end, to: end }) ? moved : null;
}

/** Put a mark around the selected text or the word the cursor is in, or take
 *  it away; between words, start or end one for what's typed next. */
export function toggleMark(mark: Mark): StateCommand {
  const { node, text } = MARKS[mark];
  return ({ state, dispatch }) => {
    const { main } = state.selection;
    const tree = treeTo(state, main.to);
    const parts = partsOf(state, tree, main, mark);
    if (parts.length === 0) return true;
    if (main.empty) {
      const done = leave(state, tree, mark, main.head);
      if (done) return put(state, dispatch, done.changes ?? [], done.selection);
      if (inEmptyPair(state, mark, main.head)) {
        return put(state, dispatch, { from: main.head - text.length, to: main.head + text.length });
      }
    }
    const marked = parts.map((p) => around(tree, node, p));
    if (marked.every((n) => n !== null)) {
      return put(state, dispatch, [...new Map(marked.map((n) => [n.from, n])).values()].flatMap(unwrap));
    }
    const { from, to } = grow(tree, parts[0]);
    if (from === to) return put(state, dispatch, { from, insert: text + text }, { anchor: from + text.length });
    return put(state, dispatch, wrap(tree, parts, node, text, text));
  };
}

function linkAt(state: EditorState, tree: Tree, passage: Passage = state.selection.main): Node | null {
  const [part] = partsOf(state, tree, passage, "link");
  return part ? around(tree, "Link", part) : null;
}

/** The address of the link the cursor or the selected text is in, or "". */
export function linkAddress(state: EditorState): string {
  const url = linkAt(state, treeTo(state, state.selection.main.to))?.getChild("URL");
  return url ? state.sliceDoc(url.from, url.to).replace(/^<|>$/g, "") : "";
}

/** Make the selected text or the word the cursor is in a link, or change the
 *  address of the link that's there. Without an address, it's a link no more. */
export function setLink(typed: string): StateCommand {
  const url = /^[a-z][a-z\d+.-]*:|^[#/]/i.test(typed) ? typed : `https://${typed}`;
  const address = /[\s()]/.test(url) ? `<${url}>` : url;
  return ({ state, dispatch }) => {
    const tree = treeTo(state, state.selection.main.to);
    const link = linkAt(state, tree);
    if (link) {
      const old = link.getChild("URL");
      if (!typed) return put(state, dispatch, unwrap(link));
      if (old) return put(state, dispatch, { from: old.from, to: old.to, insert: address });
      return put(state, dispatch, { from: textOf(link).to, to: link.to, insert: `](${address})` });
    }
    const parts = partsOf(state, tree, state.selection.main, "link");
    if (!typed || parts.length === 0) return true;
    const { from, to } = grow(tree, parts[0]);
    if (from === to) return put(state, dispatch, { from, insert: `[${typed}](${address})` });
    return put(state, dispatch, wrap(tree, parts, "Link", "[", `](${address})`));
  };
}

// ---------------------------------------------------------------------------

/** Make a change, with what was selected still selected. */
function put(
  state: EditorState,
  dispatch: Parameters<StateCommand>[0]["dispatch"],
  changes: ChangeSpec,
  selection?: TransactionSpec["selection"],
): true {
  const set = state.changes(changes);
  if (!set.empty || selection) {
    // `format`: into a passage a change is proposed for, all of it or nothing
    // (`writerProposals`).
    dispatch(state.update({ changes: set, selection: selection ?? state.selection.map(set, 1), scrollIntoView: true, userEvent: "format" }));
  }
  return true;
}

export const formatKeys: readonly KeyBinding[] = [
  { key: "Mod-b", run: toggleMark("bold") },
  { key: "Mod-i", run: toggleMark("italic") },
];

/** How the text at the cursor, or where the selection starts, is formatted. */
export function formatOf(state: EditorState): WriterFormat {
  const { main } = state.selection;
  const tree = syntaxTree(state);
  const line = state.doc.lineAt(main.from);
  const row = rowOf(line);
  const here = { from: main.from, to: Math.min(main.to, line.to) };
  const has = (mark: Mark) => {
    const [part] = partsOf(state, tree, here, mark);
    if (!part) return false;
    if (around(tree, MARKS[mark].node, part)) return true;
    return main.empty && (inEmptyPair(state, mark, main.head) || !!leave(state, tree, mark, main.head));
  };
  return {
    undo: undoDepth(state) > 0,
    redo: redoDepth(state) > 0,
    line: blockAt(tree, row, CODE) ? "code" : row.kind,
    quote: row.quote !== "",
    bold: has("bold"),
    italic: has("italic"),
    strike: has("strike"),
    code: has("code"),
    link: !!linkAt(state, tree, here),
  };
}

/** Where the cursor is in a plain paragraph: at its end, where nothing of it
 *  follows, or inside. `null` in a list, a heading, a table or code, on an
 *  empty line, and with text selected. */
export function placeInParagraph(state: EditorState): "end" | "inside" | null {
  const { main } = state.selection;
  const line = state.doc.lineAt(main.head);
  if (!main.empty || !line.text.trim()) return null;
  const paragraph = blockAt(treeTo(state, line.to), rowOf(line), /^Paragraph$/);
  for (let node = paragraph; node; node = node.parent) if (node.name === "ListItem") return null;
  if (!paragraph) return null;
  return main.head >= paragraph.to || !state.sliceDoc(main.head, paragraph.to).trim() ? "end" : "inside";
}

/** Tell the toolbar, where that changed. */
export function showFormat(state: EditorState) {
  const next = formatOf(state);
  const now = useWriterStore.getState().format;
  if (Object.entries(next).some(([key, value]) => now[key as keyof WriterFormat] !== value)) useWriterStore.setState({ format: next });
}
