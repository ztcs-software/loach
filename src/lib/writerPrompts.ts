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
  /** How it's done on a long selection, if not as changes to parts of it:
   *  every line of it changes, or it's proofread. */
  long?: "rewrite" | "proofread";
  /** It's to finish the sentence at the cursor: the instruction is for when
   *  there's none to finish. */
  finishes?: boolean;
  /** The user didn't ask for it: it's shown once it's ready, and says nothing
   *  before that or when there's nothing to show. */
  quiet?: boolean;
}

export interface WriterAction extends WriterAsk {
  label: string;
}

export const TEXT_ACTIONS: readonly WriterAction[] = [
  {
    label: "Improve",
    instruction: "Improve the writing: make it clear and easy to read. Keep the meaning, the tone and about the same length.",
    long: "rewrite",
  },
  {
    label: "Fix spelling & grammar",
    instruction: "Fix the spelling, grammar and punctuation mistakes. Change nothing else.",
    // Small models leave more of the correct words alone at a low one.
    temperature: 0.2,
    long: "proofread",
  },
  { label: "Shorten", instruction: "Make it about half as long. Keep what matters most.", shortens: true, long: "rewrite" },
  {
    label: "Expand",
    instruction: "Make it longer: explain more and add detail that fits the rest of the document. Don't make up facts, names or numbers.",
    long: "rewrite",
  },
];

export const TONES: readonly WriterAction[] = [
  { label: "Professional", instruction: "Rewrite it in a professional tone. Keep the meaning.", long: "rewrite" },
  { label: "Friendly", instruction: "Rewrite it in a warm, friendly tone. Keep the meaning.", long: "rewrite" },
  { label: "Confident", instruction: "Rewrite it in a confident, direct tone. Keep the meaning.", long: "rewrite" },
  { label: "Plain", instruction: "Rewrite it in plain, simple words. Keep the meaning.", long: "rewrite" },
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
].map((label) => ({ label, instruction: `Translate it into ${label}. Keep the Markdown.`, long: "rewrite" }));

export const CODE_ACTIONS: readonly WriterAction[] = [
  { label: "Fix", instruction: "Fix the bugs in this code. Leave what already works as it is." },
  { label: "Simplify", instruction: "Simplify this code. It must still do exactly the same." },
  { label: "Add comments", instruction: "Add short comments that explain what isn't obvious. Don't change the code itself." },
];

/** What proofreading a longer text asks for, a paragraph at a time. Told to
 *  look at the grammar or the punctuation, small models change the style of
 *  most paragraphs too. */
export const PROOFREAD: WriterAsk = {
  instruction: "Fix the spelling mistakes and words in the wrong form. Change nothing else.",
  temperature: 0.2,
};

/** What Continue asks for. */
export function continueAsk(language: string): WriterAsk {
  return {
    instruction:
      language === TEXT_LANGUAGE
        ? "Continue writing from the cursor in the document's own voice: one paragraph at most."
        : "Continue the code from the cursor: finish what is being written there, and nothing more.",
  };
}

/** What Tab asks for. */
export const FINISH: WriterAsk = {
  instruction: "Write the next sentence from the cursor in the document's own voice: one sentence only.",
  temperature: 0.3,
  finishes: true,
};

/** The same while the user types: nobody asked for it. */
export const SUGGEST: WriterAsk = { ...FINISH, quiet: true };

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

/** Longest text without a heading that counts as one section, in characters:
 *  about 500 words. */
const MAX_PLAIN_SECTION = 3_500;

/** The section of a text that `pos` is in: from the heading above it to the
 *  next one. `null` when there's nothing under that heading yet, and in a long
 *  text without headings. */
export function sectionOf(doc: string, pos: number): Passage | null {
  let from = 0;
  let to = doc.length;
  let titled = false;
  let fence = "";
  for (const m of doc.matchAll(/^ {0,3}(?:(`{3,}|~{3,})([^`\n]*)|#{1,6}(?:[ \t].*)?)$/gm)) {
    // A `#` in a block of code is no heading.
    if (m[1]) {
      if (!fence) fence = m[1];
      else if (m[1].startsWith(fence) && !m[2].trim()) fence = "";
    } else if (!fence) {
      if (m.index > pos) {
        to = m.index;
        break;
      }
      from = m.index;
      titled = true;
    }
  }
  const section = passageOf(doc, from, to);
  const body = titled ? doc.slice(section.from, section.to).replace(/^.*\n?/, "") : doc.slice(section.from, section.to);
  if (!body.trim() || (!titled && body.length > MAX_PLAIN_SECTION)) return null;
  return section;
}

/** From how many characters a list or a table is proofread in parts. */
const LONG_PARAGRAPH = 800;

/** The first paragraph in `from`–`end` of a text: with the heading above it,
 *  or some of the items of a long list or table. Blocks of code are left out. */
export function nextParagraph(doc: string, from: number, end: number): Passage | null {
  let start = -1;
  let last = from;
  let begun = false;
  let fence = "";
  const found = () => (start >= 0 && /\p{L}/u.test(doc.slice(start, last)) ? passageOf(doc, start, last) : null);
  for (let at = from; at < end; ) {
    const newline = doc.indexOf("\n", at);
    const stop = newline < 0 || newline > end ? end : newline;
    const line = doc.slice(at, stop);
    const mark = /^\s*(`{3,}|~{3,})([^`]*)$/.exec(line);
    const heading = /^ {0,3}#{1,6}(\s|$)/.test(line);
    const item = /^\s*([-*+]|\d+[.)]|\|)/.test(line);
    if (mark || fence || (begun && (!line.trim() || heading || (item && stop - start > LONG_PARAGRAPH)))) {
      const passage = found();
      if (passage) return passage;
      start = -1;
      begun = false;
    }
    if (mark && !fence) fence = mark[1];
    else if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
    else if (!fence && line.trim()) {
      if (start < 0) start = at;
      last = stop;
      begun ||= !heading;
    }
    at = stop + 1;
  }
  return found();
}

/** Where a sentence ends and another one starts. After an "e.g." none does. */
const NEXT_SENTENCE = /[.!?…]["”'’»)*_]*\s+(?=[^\s\p{Ll}])|[。！？]["”」』）]*(?=\S)/u;
const ENDED = /[.!?…。！？]["”'’»)*_」』）]*$/;

/** What there is of the sentence that `pos`, the end of a paragraph, is in, on
 *  one line. Empty when it's a whole one. */
export function sentenceBegun(doc: string, pos: number): string {
  const paragraph = doc
    .slice(Math.max(0, pos - 4_000), pos)
    // After the last empty line or heading, without the marks of a quote.
    .split(/^[ \t>]*(?:#{1,6}[ \t].*)?$/m)
    .at(-1)!
    .replace(/^[ \t>]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const begun = ENDED.test(paragraph) ? "" : paragraph.split(NEXT_SENTENCE).at(-1)!;
  return /[\p{L}\p{N}]/u.test(begun) ? begun : "";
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
  /** The sentence to finish, which the reply starts with, if it's for that. */
  begun: string;
  /** The document didn't fit: only its headings and the text near the
   *  passage are in it. */
  partial: boolean;
}

/** `system` with what a model should know about the document. */
function withNotes(system: string, language: string, about: string): string {
  return [
    system,
    language === TEXT_LANGUAGE || language === "text" ? "" : `The document is ${languageLabel(language)} code.`,
    about.trim() && `What its author says about the document:\n${about.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The request for changes to parts of `text`, a section or a long selection,
 * as blocks `readEdits` reads. Asked to write a long text again, a small model
 * often answers with only the paragraph it changed. `null` as for
 * `writerPrompt`.
 */
export function editsPrompt(p: { text: string; language: string; about: string; ask: WriterAsk; context: number }): {
  system: string;
  user: string;
} | null {
  const system = withNotes(
    "You edit the user's document. Reply with edits and nothing else. Make one edit for each place that changes; " +
      `never put two separate passages in one edit. Each edit has this exact form:
<<<<<<< FIND
one passage copied exactly from the document
=======
the new text
>>>>>>> END`,
    p.language,
    p.about,
  );
  const user = `<document>\n${p.text}\n</document>\n\nInstruction: ${p.ask.instruction.trim()}`;
  // Room for changing most of it.
  return estimateTokens(system + user) + estimateTokens(p.text) > p.context * 0.8 ? null : { system, user };
}

/** What a model answers about a paragraph without mistakes. */
const NO_MISTAKES = "NONE";

export function saysNoMistakes(reply: string): boolean {
  return reply.replace(/[^\p{L}]/gu, "").toUpperCase() === NO_MISTAKES;
}

/** The request to proofread one paragraph. It goes without the document:
 *  there's one for every paragraph of it. */
export function proofreadPrompt(p: { text: string; about: string }): { system: string; user: string; marker: string } {
  const marker = markerFor(p.text, "selection");
  return {
    marker,
    system: withNotes(
      `You are the writing assistant inside a text editor. You get a passage of a document in <${marker}> tags, and an instruction. ` +
        `Reply with the new text for that passage only: no introduction, no explanation, no quotes or code fence around it, no <${marker}> tags. ` +
        "Keep the passage's language, Markdown and indentation. Copy every part the instruction doesn't concern exactly as it is. " +
        `If nothing in the passage needs to change, reply with ${NO_MISTAKES}.`,
      TEXT_LANGUAGE,
      p.about,
    ),
    user: `<${marker}>${withoutIndent(p.text, sharedIndent(p.text))}</${marker}>\n\nInstruction: ${PROOFREAD.instruction}`,
  };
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
  // Asked for the rest alone, a small model often writes something that
  // doesn't fit the beginning. Without the cursor marked, it takes a list
  // under the sentence for the rest of it.
  const begun = ask.finishes ? sentenceBegun(doc, passage.to) : "";
  const system = withNotes(
    begun
      ? `You finish sentences inside a text editor. You get a document with an unfinished sentence, which ends at <${marker}>, then that sentence. ` +
        "Reply with that whole sentence, finished: first its beginning exactly as it is, then the rest. " +
        "One sentence only, in the document's language and voice: no introduction, no explanation, no quotes around it."
      : inserts
        ? `You are the writing assistant inside a text editor. You get a document with the cursor marked by <${marker}>, and an instruction. ` +
          `Reply with the text to insert at the cursor only: no introduction, no explanation, no quotes or code fence around it, no <${marker}> tag. ` +
          "Never repeat what is already in the document. Keep the document's language, Markdown and indentation unless the instruction says otherwise."
        : `You are the writing assistant inside a text editor. You get a document, one passage of it in <${marker}> tags, and an instruction. ` +
          `Reply with the new text for that passage only: no introduction, no explanation, no quotes or code fence around it, no <${marker}> tags. ` +
          "Keep the passage's language, Markdown and indentation unless the instruction says otherwise.",
    language,
    p.about,
  );
  const cursor = inserts ? `<${marker}>` : text;
  const passageAlone = inserts ? "" : `\n\n<${marker}>${withoutIndent(text, sharedIndent(text))}</${marker}>`;
  const rest = begun ? `\n\nUnfinished sentence: ${begun}` : `${passageAlone}\n\nInstruction: ${ask.instruction.trim()}`;

  // The estimate runs low for code and for many languages, so a fifth of the
  // window stays free.
  const reply = inserts ? Math.min(INSERT_ROOM, p.context / 4) : estimateTokens(text) * 1.25;
  const left = p.context * 0.8 - reply - estimateTokens(system + cursor + rest);
  if (left < 0 || (p.maxReply && !inserts && reply > p.maxReply)) return null;

  const before = doc.slice(0, passage.from);
  const after = doc.slice(passage.to);
  const room = Math.floor(left * charsPerToken(doc));
  if (before.length + after.length <= room) {
    return { system, user: `<document>\n${before}${cursor}${after}\n</document>${rest}`, marker, begun, partial: false };
  }
  const near = around(before, after, Math.floor(room * 0.8));
  const outline = language === TEXT_LANGUAGE ? headings(doc, Math.floor(room * 0.2)) : "";
  return {
    system,
    user:
      `${outline && `The headings of the document:\n${outline}\n\n`}The document is long. This is a part of it:\n\n` +
      `<document>\n${near.before}${cursor}${near.after}\n</document>${rest}`,
    marker,
    begun,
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
