import { presentableDiff } from "@codemirror/merge";
import { TEXT_LANGUAGE } from "@/lib/writer";
import { sharedIndent, withoutIndent, type Passage } from "@/lib/writerPrompts";

/*
 * What a model answered, as text for the document. Small models put a code
 * fence around it, repeat what stands before and after the passage, and lose
 * the indentation: each of that is undone here.
 */

/** How far from the passage a repeated line is looked for, in characters. */
const NEAR = 4_000;

/** `raw`, the reply to a request on `passage` of `doc`, as the text that goes
 *  there. */
export function cleanReply(raw: string, p: { doc: string; passage: Passage; language: string; marker: string }): string {
  const { doc, passage } = p;
  const before = doc.slice(Math.max(0, passage.from - NEAR), passage.from);
  const after = doc.slice(passage.to, passage.to + NEAR);
  const old = doc.slice(passage.from, passage.to);
  let text = raw.replace(/\r\n?/g, "\n").replaceAll(`<${p.marker}>`, "").replaceAll(`</${p.marker}>`, "");
  text = withoutFence(text, old, p.language);
  text = withoutRepeated(text, before, after, old);
  if (passage.from === passage.to) return joined(withoutStart(text, before), before, after, p.language);
  text = withoutStart(withoutBlankEnds(text), before);
  // The indentation the passage was sent without. One in the middle of a
  // line has none.
  const indent = sharedIndent(old);
  return indented(withoutIndent(text, sharedIndent(text)), indent).trimEnd();
}

/** What `raw`, a whole sentence, adds to `begun`, the beginning of it that
 *  `before` ends with. Empty while there's no more than that, and when it's
 *  another sentence. */
export function restOfSentence(raw: string, begun: string, before: string): string {
  const wordsOf = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].map((m) => ({ word: m[0].toLowerCase(), from: m.index }));
  const had = wordsOf(begun);
  // The sentences before it are sometimes repeated too.
  raw = raw.slice(Math.max(0, raw.indexOf(begun)));
  const got = wordsOf(raw);
  const end = had.at(-1)!;
  const last = got[had.length - 1];
  const spaced = /\s$/.test(before);
  // The last word may go on, unless there's a space after it.
  if (!last || !(spaced ? last.word === end.word : last.word.startsWith(end.word))) return "";
  // A model corrects a typing mistake in the ones before it.
  if (had.slice(0, -1).filter(({ word }, i) => word !== got[i].word).length > had.length / 4) return "";

  let rest = raw.slice(last.from + end.word.length).trimEnd();
  if (/^\s*["“]/.test(raw) && !/^["“]/.test(begun)) rest = rest.replace(/["”]$/, "");
  // The comma or the mark after it that's there already.
  if (begun.length > end.from + end.word.length) rest = rest.replace(/^\s*[^\s\p{L}\p{N}]+/u, "");
  return spaced ? rest.replace(/^[,;:.!?]+/, "").trimStart() : rest;
}

/** `text`, a proofread `old`, with the blank space at both ends of each of its
 *  lines as it was: models drop the indentation of a list's longer items. */
export function withSpacesOf(old: string, text: string): string {
  const was = old.split("\n");
  const lines = text.split("\n");
  if (lines.length !== was.length) return text;
  return lines.map((line, i) => (was[i].trim() ? was[i].replace(/\S(.*\S)?/, () => line.trim()) : was[i])).join("\n");
}

function indented(text: string, indent: string): string {
  if (!indent) return text;
  return text
    .split("\n")
    .map((line) => (line.trim() ? indent + line : line))
    .join("\n");
}

/** Without the empty lines at its start and all blank space at its end. */
function withoutBlankEnds(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/** Without the code fence the reply is in, when the passage had none. */
function withoutFence(text: string, old: string, language: string): string {
  if (/^\s*(```|~~~)/m.test(old)) return text;
  const block = /^[ \t]*(```|~~~)([^\n`]*)\n([\s\S]*?)(?:\n?[ \t]*\1[ \t]*$|$(?![\s\S]))/m.exec(text);
  if (!block) return text;
  // In code a fence is never meant, and what's around it is talk.
  if (language !== TEXT_LANGUAGE) return block[3];
  // In text a block of code can be what was asked for: only one the whole
  // reply is in goes, and not one of a programming language.
  const whole = !text.slice(0, block.index).trim() && !text.slice(block.index + block[0].length).trim();
  return whole && /^\s*(markdown|md|text|txt|plaintext)?\s*$/i.test(block[2]) ? block[3] : text;
}

/** Without the lines around the passage, when the reply starts with those
 *  before it or ends with those after it. */
function withoutRepeated(text: string, before: string, after: string, old: string): string {
  let lines = text.split("\n");
  const known = (around: string) => around.split("\n").map((l) => l.trim()).filter(Boolean);
  // The line the passage starts in is only begun there (`withoutStart`).
  const above = known(before.slice(0, before.lastIndexOf("\n") + 1));
  const below = known(after);
  const own = known(old);
  // A `}` or a `---` is as likely the reply's own: it's a repeated one only
  // when the reply's brackets don't add up as the passage's do.
  const repeated = (line: string | undefined, ownLine: string | undefined) =>
    !!line && line !== ownLine && (/[\p{L}\p{N}]/u.test(line) || balance(text) !== balance(old));

  const last = above.at(-1);
  const top = repeated(last, own[0]) ? lines.findIndex((l) => l.trim() === last) : -1;
  if (top >= 0 && lines.slice(0, top).every((l) => !l.trim() || above.includes(l.trim()))) lines = lines.slice(top + 1);
  const first = below[0];
  const end = repeated(first, own.at(-1)) ? lines.map((l) => l.trim()).lastIndexOf(first) : -1;
  if (end > 0 && lines.slice(end).every((l) => !l.trim() || below.includes(l.trim()))) lines = lines.slice(0, end);
  return lines.join("\n");
}

/** How many brackets `text` opens without closing them. */
function balance(text: string): number {
  return (text.match(/[([{]/g)?.length ?? 0) - (text.match(/[)\]}]/g)?.length ?? 0);
}

/** The mark a line of Markdown starts with: a list item's, a quote's or a
 *  heading's. */
const LINE_MARK = /^\s*(?:[-*+>]|\d+[.)]|#{1,6})(?: \[[ xX]\])? +$/;

/** Least that counts as the reply repeating the line it starts in. */
const REPEATED_CHARS = 8;

/** Without the start of the line the passage or the cursor is in, when the
 *  reply writes the whole line again. */
function withoutStart(text: string, before: string): string {
  const begun = before.slice(before.lastIndexOf("\n") + 1);
  const line = begun.trim();
  const start = text.trimStart();
  if (LINE_MARK.test(begun)) return start.startsWith(`${line} `) ? start.slice(line.length + 1) : text;
  // Its last words are enough: a long line is often repeated from halfway.
  for (let from = 0; line.length - from >= REPEATED_CHARS; ) {
    if (start.startsWith(line.slice(from))) return start.slice(line.length - from);
    const space = line.indexOf(" ", from);
    if (space < 0) break;
    from = space + 1;
  }
  return text;
}

/** Scripts written without spaces between words. */
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** Text for the cursor, set apart from what's on both sides of it as it
 *  should be. */
function joined(text: string, before: string, after: string, language: string): string {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  let out = text.trimEnd();
  if (!out.trim()) return "";
  if (!line.trim()) {
    // On a line of its own, perhaps indented: the other lines get that too.
    out = withoutBlankEnds(out);
    const [first, ...rest] = out.split("\n");
    const others = sharedIndent(rest.join("\n"));
    if (line && /^\S/.test(first) && others.startsWith(line)) {
      // Indented as in the document, all but the line the cursor is in.
      out = [first, ...rest].join("\n");
    } else {
      out = indented(withoutIndent(out, sharedIndent(out)), line).slice(line.length);
    }
  } else if (/^\s*\n/.test(out)) {
    // It starts on the next line.
    out = `${/^\s*?\n[ \t]*\n/.test(out) ? "\n\n" : "\n"}${withoutBlankEnds(out)}`;
  } else if (language !== TEXT_LANGUAGE && /^[ \t]{2,}\S/.test(out)) {
    // Indented code after a line of code belongs under it.
    out = `\n${out}`;
  } else {
    const [left, right] = [line.at(-1)!, out.trimStart()[0]];
    const word = /[\p{L}\p{N}]/u;
    if (/\s/.test(left)) out = out.trimStart();
    else if (!/^\s/.test(out) && /[\p{L}\p{N}.,;:!?)\]"”’»*_`]/u.test(left) && word.test(right) && !NO_SPACES.test(left + right)) {
      if (language === TEXT_LANGUAGE) out = ` ${out}`;
    }
  }
  // A word right after the cursor.
  if (language === TEXT_LANGUAGE && /^[\p{L}\p{N}]/u.test(after) && /[^\s]$/.test(out) && !NO_SPACES.test(after[0] + out.at(-1))) out += " ";
  return out;
}

/** A change to a part of a longer text: what to find in it, and what that
 *  becomes. */
export interface Edit {
  find: string;
  text: string;
}

/** The changes in a reply to `editsPrompt`. The last one's end mark may be
 *  missing, unless the reply was cut off. */
export function readEdits(raw: string, cutOff: boolean): Edit[] {
  const edits: Edit[] = [];
  let find: string[] | null = null;
  let text: string[] | null = null;
  const close = () => {
    if (find && text) edits.push({ find: withoutBlankEnds(find.join("\n")), text: withoutBlankEnds(text.join("\n")) });
    find = text = null;
  };
  for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*<{5,}\s*\w*\s*$/.test(line)) {
      close();
      find = [];
    } else if (find && !text && /^\s*={5,}\s*$/.test(line)) text = [];
    else if (text && /^\s*>{5,}\s*\w*\s*$/.test(line)) close();
    else (text ?? find)?.push(line);
  }
  if (!cutOff) close();
  return edits;
}

/** The one place `find` is in `text`: as it stands, or else with any blank
 *  space between its words. `null` when there's none, or more than one. */
function placeOf(text: string, find: string): Passage | null {
  if (!find.trim()) return null;
  const at = text.indexOf(find);
  if (at >= 0) return text.includes(find, at + 1) ? null : { from: at, to: at + find.length };
  const words = find.trim().split(/\s+/).map((w) => w.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"));
  const [only, more] = text.matchAll(new RegExp(words.join("\\s+"), "g"));
  return only && !more ? { from: only.index, to: only.index + only[0].length } : null;
}

/** Where `edits` go in `text`, in the order they're in there: those on one
 *  line as one, and one that leaves lines between its changes as they are as
 *  several. And the ones no single place was found for. */
export function placeEdits(text: string, edits: readonly Edit[]): { placed: (Passage & { text: string })[]; unplaced: Edit[] } {
  const found: (Passage & { text: string })[] = [];
  const unplaced: Edit[] = [];
  for (const edit of edits) {
    if (edit.find === edit.text) continue;
    const at = placeOf(text, edit.find);
    const change = at && inPlace(text, at, edit);
    if (!change || found.some((f) => change.from < f.to && change.to > f.from)) unplaced.push(edit);
    else if (text.slice(change.from, change.to) !== change.text) found.push(change);
  }
  const placed: typeof found = [];
  for (const next of found.sort((a, b) => a.from - b.from)) {
    const last = placed.at(-1);
    const between = last && text.slice(last.to, next.from);
    if (between === undefined || between.includes("\n") || next.text === "" || last!.text === "") placed.push(next);
    else placed[placed.length - 1] = { from: last!.from, to: next.to, text: last!.text + between + next.text };
  }
  return { placed: placed.flatMap((p) => apart(text, p)), unplaced };
}

/** A change to several lines, as one for each group of lines that changes:
 *  models often put a whole section in one. */
function apart(text: string, change: Passage & { text: string }): (Passage & { text: string })[] {
  const old = text.slice(change.from, change.to);
  const groups: (Passage & { changes: WordChange[] })[] = [];
  for (const c of wordChanges(old, change.text)) {
    // Its whole lines. An empty one goes with the line before it.
    let from = old.lastIndexOf("\n", c.from - 1) + 1;
    const end = old.indexOf("\n", c.to);
    const to = end < 0 ? old.length : end;
    if (from === to) from = old.lastIndexOf("\n", from - 2) + 1;
    const last = groups.at(-1);
    if (last && from <= last.to) {
      last.changes.push(c);
      last.to = to;
    } else groups.push({ from, to, changes: [c] });
  }
  if (groups.length < 2) return [change];
  return groups.map(({ from, to, changes }) => {
    let now = "";
    let at = from;
    for (const c of changes) {
      now += old.slice(at, c.from) + c.insert;
      at = c.to;
    }
    return { from: change.from + from, to: change.from + to, text: now + old.slice(at, to) };
  });
}

/** `edit` at the place found for it: with the indentation the text has there,
 *  and without leaving an empty line where whole lines go. */
function inPlace(text: string, { from, to }: Passage, edit: Edit): Passage & { text: string } {
  const line = text.lastIndexOf("\n", from - 1) + 1;
  const lead = text.slice(line, from);
  const ownLine = !lead.trim();
  if (!edit.text) {
    const rest = /^[ \t]*(?=\n|$)/.exec(text.slice(to));
    if (!ownLine || !rest) {
      // A sentence goes with the space on one side of it.
      const spaces = /^[ \t]*/.exec(text.slice(to))![0].length;
      if (spaces && (ownLine || /[ \t]$/.test(lead))) return { from, to: to + spaces, text: "" };
      return { from: rest ? line + lead.trimEnd().length : from, to, text: "" };
    }
    const end = to + rest[0].length;
    // The line break before it goes too, and an empty line when there's
    // another after it.
    const before = /\n[ \t]*$/.exec(text.slice(0, line - 1));
    const alone = before && /^\n[ \t]*(\n|$)|^$/.test(text.slice(end));
    if (line > 0) return { from: alone ? before.index : line - 1, to: end, text: "" };
    return { from: 0, to: end + (/^\n+/.exec(text.slice(end))?.[0].length ?? 0), text: "" };
  }
  if (!ownLine) return { from, to, text: edit.text };
  const own = sharedIndent(text.slice(line, to));
  const sent = sharedIndent(edit.find);
  return { from: line, to, text: own === sent ? edit.text : indented(withoutIndent(edit.text, sent), own) };
}

/** Whether `text` is so much shorter than the passage it replaces that some
 *  of it may be missing: given a long one, a small model often answers with
 *  only the paragraph it changed. */
export function looksCut(old: string, text: string): boolean {
  return old.length >= 400 && text.length < old.length * 0.5;
}

/** Part of a passage that changes: `from`–`to` of the old text becomes
 *  `insert`. */
export interface WordChange {
  from: number;
  to: number;
  insert: string;
}

/** Longest passage whose changes are worked out word by word, old and new
 *  together, in characters. */
const MAX_COMPARED = 60_000;

/** What's between two changes shown as one: a single space. */
const SPACE = /^[ \t]$/;
const WORD = /[\p{L}\p{N}\p{M}_'’]/u;

/**
 * What changes from `old` to `text`, in whole words: on its own the comparison
 * marks letters ("dis" + "like"), which is hard to read. Changed words with
 * only a space between them are one change, and a passage of which less than
 * half stays is replaced whole.
 */
export function wordChanges(old: string, text: string): WordChange[] {
  if (old === text) return [];
  const whole = [{ from: 0, to: old.length, insert: text }];
  if (!old || old.length + text.length > MAX_COMPARED) return whole;
  const word = (s: string, at: number) => at >= 0 && at < s.length && WORD.test(s[at]);
  const merged: { a: number; b: number; c: number; d: number }[] = [];
  for (const { fromA, toA, fromB, toB } of presentableDiff(old, text, { timeout: 100 })) {
    let [a, b, c, d] = [fromA, toA, fromB, toB];
    // To the start and the end of the word it's in, on either side.
    while (word(old, a - 1) && (word(old, a) || word(text, c))) [a, c] = [a - 1, c - 1];
    while (word(old, b) && (word(old, b - 1) || word(text, d - 1))) [b, d] = [b + 1, d + 1];
    const last = merged.at(-1);
    if (last && (a <= last.b || SPACE.test(old.slice(last.b, a)))) [last.b, last.d] = [Math.max(last.b, b), Math.max(last.d, d)];
    else merged.push({ a, b, c, d });
  }
  const kept = old.length - merged.reduce((n, m) => n + m.b - m.a, 0);
  if (kept < Math.max(old.length, text.length) / 2) return whole;
  return merged.map((m) => ({ from: m.a, to: m.b, insert: text.slice(m.c, m.d) }));
}
