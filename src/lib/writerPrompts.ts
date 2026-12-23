import { charsPerToken, estimateTokens } from "@/lib/contextUsage";
import { languageLabel, TEXT_LANGUAGE } from "@/lib/writer";

/*
 * What Writer asks a model: the document, then the passage to rewrite on its
 * own (or the cursor marked in the document), then the instruction. Tested
 * with gemma4:e4b: with the passage only marked in the document, it rewrote
 * the next list item too, 8 times in 10. With the document first, a local
 * server also reuses what it has read of it, whatever is selected.
 */

/** What a model is asked to do to a selection, or at the cursor. */
export interface WriterAsk {
  instruction: string;
  /** Used whatever the model's own settings say. */
  temperature?: number;
  /** A much shorter result is what was asked for. */
  shortens?: boolean;
}

export interface WriterAction extends WriterAsk {
  label: string;
}

export const TEXT_ACTIONS: readonly WriterAction[] = [
  {
    label: "Improve",
    instruction: "Improve the writing: make it clear and easy to read. Keep the meaning, the tone and about the same length.",
  },
  {
    label: "Fix spelling & grammar",
    instruction: "Fix the spelling, grammar and punctuation mistakes. Change nothing else.",
    // Small models leave more of the correct words alone at a low one.
    temperature: 0.2,
  },
  { label: "Shorten", instruction: "Make it about half as long. Keep what matters most.", shortens: true },
  {
    label: "Expand",
    instruction: "Make it longer: explain more and add detail that fits the rest of the document. Don't make up facts, names or numbers.",
  },
];

export const TONES: readonly WriterAction[] = [
  { label: "Professional", instruction: "Rewrite it in a professional tone. Keep the meaning." },
  { label: "Friendly", instruction: "Rewrite it in a warm, friendly tone. Keep the meaning." },
  { label: "Confident", instruction: "Rewrite it in a confident, direct tone. Keep the meaning." },
  { label: "Plain", instruction: "Rewrite it in plain, simple words. Keep the meaning." },
];

export const TRANSLATIONS: readonly WriterAction[] = [
  "English",
  "Chinese (Simplified)",
  "French",
  "German",
  "Italian",
  "Japanese",
  "Polish",
  "Portuguese",
  "Spanish",
  "Ukrainian",
].map((label) => ({ label, instruction: `Translate it into ${label}. Keep the Markdown.` }));

export const CODE_ACTIONS: readonly WriterAction[] = [
  { label: "Fix", instruction: "Fix the bugs in this code. Leave what already works as it is." },
  { label: "Simplify", instruction: "Simplify this code. It must still do exactly the same." },
  { label: "Add comments", instruction: "Add short comments that explain what isn't obvious. Don't change the code itself." },
];

/** What Continue asks for. */
export function continueAsk(language: string): WriterAsk {
  return {
    instruction:
      language === TEXT_LANGUAGE
        ? "Continue writing from the cursor in the document's own voice: one paragraph at most."
        : "Continue the code from the cursor: finish what is being written there, and nothing more.",
  };
}

/** Where a request works: the passage it rewrites, or the cursor when `from`
 *  is `to`. */
export interface Passage {
  from: number;
  to: number;
}

/** The passage a selection means: without the blank space at its ends, but
 *  with its first line's indentation, which the rest is measured against. */
export function passageOf(doc: string, from: number, to: number): Passage {
  while (from < to && /\s/.test(doc[from])) from++;
  while (to > from && /\s/.test(doc[to - 1])) to--;
  if (from === to) return { from: to, to };
  const line = from && doc.lastIndexOf("\n", from - 1) + 1;
  return { from: doc.slice(line, from).trim() ? from : line, to };
}

/** The indentation every line of `text` starts with. Blank ones don't count. */
export function sharedIndent(text: string): string {
  let shared: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)![0];
    shared ??= indent;
    while (!indent.startsWith(shared)) shared = shared.slice(0, -1);
  }
  return shared ?? "";
}

export function withoutIndent(text: string, indent: string): string {
  if (!indent) return text;
  return text
    .split("\n")
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()))
    .join("\n");
}

/** A tag that marks the passage or the cursor, and isn't in the document. */
function markerFor(doc: string, name: string): string {
  let tag = name;
  for (let n = 2; doc.includes(`<${tag}>`) || doc.includes(`</${tag}>`); n++) tag = `${name}-${n}`;
  return tag;
}

export interface WriterPrompt {
  system: string;
  user: string;
  /** The tag in it, for the reply to be cleaned of. */
  marker: string;
  /** The document didn't fit: only its headings and the text near the
   *  passage are in it. */
  partial: boolean;
}

/** Least room kept for what's written at the cursor, in tokens. */
const INSERT_ROOM = 1_000;

/**
 * The request for `ask` on `passage` of `doc`, or `null` when the passage is
 * too long for the model to read and write again. `context` is the model's
 * window and `maxReply` its longest reply, in tokens.
 */
export function writerPrompt(p: {
  doc: string;
  passage: Passage;
  language: string;
  about: string;
  ask: WriterAsk;
  context: number;
  maxReply?: number;
}): WriterPrompt | null {
  const { doc, passage, language, ask } = p;
  const inserts = passage.from === passage.to;
  const text = doc.slice(passage.from, passage.to);
  const marker = markerFor(doc, inserts ? "cursor" : "selection");
  const system = [
    inserts
      ? `You are the writing assistant inside a text editor. You get a document with the cursor marked by <${marker}>, and an instruction. ` +
        `Reply with the text to insert at the cursor only: no introduction, no explanation, no quotes or code fence around it, no <${marker}> tag. ` +
        "Never repeat what is already in the document. Keep the document's language, Markdown and indentation unless the instruction says otherwise."
      : `You are the writing assistant inside a text editor. You get a document, one passage of it in <${marker}> tags, and an instruction. ` +
        `Reply with the new text for that passage only: no introduction, no explanation, no quotes or code fence around it, no <${marker}> tags. ` +
        "Keep the passage's language, Markdown and indentation unless the instruction says otherwise.",
    language === TEXT_LANGUAGE || language === "text" ? "" : `The document is ${languageLabel(language)} code.`,
    p.about.trim() && `What its author says about the document:\n${p.about.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const cursor = inserts ? `<${marker}>` : text;
  const passageAlone = inserts ? "" : `\n\n<${marker}>${withoutIndent(text, sharedIndent(text))}</${marker}>`;
  const rest = `${passageAlone}\n\nInstruction: ${ask.instruction.trim()}`;

  // The estimate runs low for code and for many languages, so a fifth of the
  // window stays free.
  const reply = inserts ? Math.min(INSERT_ROOM, p.context / 4) : estimateTokens(text) * 1.25;
  const left = p.context * 0.8 - reply - estimateTokens(system + cursor + rest);
  if (left < 0 || (p.maxReply && !inserts && reply > p.maxReply)) return null;

  const before = doc.slice(0, passage.from);
  const after = doc.slice(passage.to);
  const room = Math.floor(left * charsPerToken(doc));
  if (before.length + after.length <= room) {
    return { system, user: `<document>\n${before}${cursor}${after}\n</document>${rest}`, marker, partial: false };
  }
  const near = around(before, after, Math.floor(room * 0.8));
  const outline = language === TEXT_LANGUAGE ? headings(doc, Math.floor(room * 0.2)) : "";
  return {
    system,
    user:
      `${outline && `The headings of the document:\n${outline}\n\n`}The document is long. This is a part of it:\n\n` +
      `<document>\n${near.before}${cursor}${near.after}\n</document>${rest}`,
    marker,
    partial: true,
  };
}

/** The end of `before` and the start of `after`, whole lines and `room`
 *  characters of them together: more of what comes before. */
function around(before: string, after: string, room: number): { before: string; after: string } {
  const back = Math.max(Math.floor(room * 0.65), room - after.length);
  const ahead = room - Math.min(back, before.length);
  const start = before.length > back ? before.indexOf("\n", before.length - back) + 1 : 0;
  const end = after.length > ahead ? after.lastIndexOf("\n", ahead) : after.length;
  return {
    // A line longer than all of the room is cut in the middle.
    before: before.slice(start === 0 && before.length > back ? before.length - back : start).toWellFormed(),
    after: after.slice(0, end < 0 ? ahead : end).toWellFormed(),
  };
}

/** A text's headings, a line each, as many as fit in `room` characters. */
function headings(doc: string, room: number): string {
  let out = "";
  for (const [line] of doc.matchAll(/^#{1,6} .*$/gm)) {
    if (out.length + line.length + 1 > room) break;
    out += (out && "\n") + line;
  }
  return out;
}
