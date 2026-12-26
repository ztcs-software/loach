// Formatting a Writer document. Every button is a toggle: what it puts in, a
// second press takes out again. Marks have to come out as Markdown that means
// what the page shows, whatever the selection cuts through.

import { history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState, type StateCommand } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { formatOf, linkAddress, placeInParagraph, setLines, setLink, toggleMark, toggleQuote } from "./writerFormat";

/** A state of `text`, where `[` and `]` (or one `|`) are the selection. */
function stateOf(text: string): EditorState {
  const cursor = text.indexOf("|");
  const [anchor, head] = cursor >= 0 ? [cursor, cursor] : [text.indexOf("["), text.indexOf("]") - 1];
  return EditorState.create({
    doc: text.replace(cursor >= 0 ? "|" : /[[\]]/g, ""),
    selection: { anchor, head },
    extensions: [markdown({ base: markdownLanguage }), history()],
  });
}

function shown(state: EditorState): string {
  const { from, to } = state.selection.main;
  const text = state.doc.toString();
  return from === to ? `${text.slice(0, from)}|${text.slice(from)}` : `${text.slice(0, from)}[${text.slice(from, to)}]${text.slice(to)}`;
}

function run(state: EditorState, ...commands: StateCommand[]): EditorState {
  for (const command of commands) command({ state, dispatch: (tr) => (state = tr.state) });
  return state;
}

const after = (text: string, ...commands: StateCommand[]) => shown(run(stateOf(text), ...commands));

/** The text alone, for one with brackets or a table in it. */
const text = (doc: string, from: number, to: number, ...commands: StateCommand[]) =>
  run(
    EditorState.create({ doc, selection: { anchor: from, head: to }, extensions: [markdown({ base: markdownLanguage })] }),
    ...commands,
  ).doc.toString();

const bold = toggleMark("bold");
const italic = toggleMark("italic");

describe("toggleMark", () => {
  it("goes around the selected words and comes off again", () => {
    expect(after("one [two] three", bold)).toBe("one **[two]** three");
    expect(after("one [two] three", bold, bold)).toBe("one [two] three");
    expect(after("one [two] three", bold, italic, bold)).toBe("one *[two]* three");
    expect(after("a [**b**] c", bold)).toBe("a [b] c");
    expect(after("a [_b_] c", italic)).toBe("a [b] c");
    expect(after("[one] two", toggleMark("strike"), toggleMark("code"))).toBe("~~`[one]`~~ two");
  });

  it("leaves out the spaces at the ends, where it wouldn't be bold", () => {
    expect(after("one[ two ]three", bold)).toBe("one[ **two** ]three");
  });

  it("goes around each line, after what it starts with", () => {
    expect(after("[# One\n\n- two\n  1. three\n> four]", bold)).toBe("[# **One**\n\n- **two**\n  1. **three**\n> **four]**");
    expect(after("[# One\n\n- two]", bold, bold)).toBe("[# One\n\n- two]");
    expect(text("- [ ] one", 0, 9, bold)).toBe("- [ ] **one**");
  });

  it("leaves code and the lines of a table alone", () => {
    expect(text("one\n\n```\ntwo\n```\n\nthree", 0, 23, bold)).toBe("**one**\n\n```\ntwo\n```\n\n**three**");
    expect(after("```\nt|wo\n```", bold)).toBe("```\nt|wo\n```");
    expect(text("| a | b |\n|---|---|\n| c | d |", 0, 29, bold)).toBe("| **a** | **b** |\n|---|---|\n| **c** | **d** |");
  });

  it("takes in what's marked already, and doesn't cut through other marks", () => {
    expect(after("[one **two** three]", bold)).toBe("**[one two three]**");
    expect(after("one **t[wo** thr]ee", bold).replace(/[[\]]/g, "")).toBe("one **two thr**ee");
    expect(after("one *t[wo* thr]ee", bold).replace(/[[\]]/g, "")).toBe("one ***two* thr**ee");
    expect(after("one `t[w]o`", bold).replace(/[[\]]/g, "")).toBe("one **`two`**");
    expect(after("**one**[two]", bold)).toBe("**one[two]**");
    expect(text("a [b c](http://d.e) f", 5, 14, bold)).toBe("a **[b c](http://d.e)** f");
    expect(text("a [b c](http://d.e) f", 3, 4, bold)).toBe("a [**b** c](http://d.e) f");
  });

  it("doesn't mind marks and punctuation at the ends of what's selected", () => {
    expect(after("a [**b]** c", bold)).toBe("a [b] c");
    expect(after("[*it*] a", bold, bold)).toBe("[*it*] a");
    // `one**, two**` and `**it'**s` aren't bold.
    expect(after("one[, two]", bold)).toBe("one[, **two]**");
    expect(after("[it']s", bold)).toBe("**[it**']s");
    expect(after("[it']s", bold, bold)).toBe("[it']s");
  });

  it("leaves alone the line that makes a heading of the one above", () => {
    expect(after("[One\n---\ntwo]", bold)).toBe("**[One**\n---\n**two]**");
  });

  it("takes the word the cursor is in", () => {
    expect(after("one tw|o three", bold)).toBe("one **tw|o** three");
    expect(after("one tw|o three", bold, bold)).toBe("one tw|o three");
  });

  it("starts and ends what's typed next", () => {
    const type = (words: string): StateCommand => ({ state, dispatch }) => {
      dispatch(state.update(state.replaceSelection(words)));
      return true;
    };
    expect(after("one |", bold)).toBe("one **|**");
    expect(after("one |", bold, bold)).toBe("one |");
    expect(after("one |", bold, type("two"), bold, type(" three"))).toBe("one **two** three|");
    // The space typed before ending it.
    expect(after("one |", bold, type("two "), bold, type("three"))).toBe("one **two** three|");
    // Out of the bold, and still in the italic around it.
    expect(after("|", bold, italic, type("one"), bold, type(" two"))).toBe("***one** two|*");
    expect(after("|- one", bold)).toBe("- **|**one");
  });

  it("is one step to undo", () => {
    expect(after("[one\ntwo]", bold, undo)).toBe("[one\ntwo]");
  });
});

describe("setLines", () => {
  it("makes a heading of the line, and plain text again", () => {
    expect(after("on|e", setLines(1))).toBe("# on|e");
    expect(after("# on|e", setLines(2))).toBe("## on|e");
    expect(after("## on|e", setLines("text"))).toBe("on|e");
    expect(after("  - on|e", setLines(1))).toBe("# on|e");
    expect(after("> on|e", setLines(1))).toBe("> # on|e");
    expect(after("|", setLines(1))).toBe("# |");
    expect(after("#on|e", setLines(1))).toBe("# #on|e");
  });

  it("makes a list of the lines, and plain text again", () => {
    expect(after("[one\n\ntwo]", setLines("bullet"))).toBe("- [one\n\n- two]");
    expect(after("[one\n\ntwo]", setLines("bullet"), setLines("bullet"))).toBe("[one\n\ntwo]");
    expect(after("- [one\ntwo]", setLines("bullet"))).toBe("- [one\n- two]");
    expect(after("|", setLines("bullet"))).toBe("- |");
    // Selected up to the start of the next line, as a triple click does.
    expect(after("[one\n]two", setLines("bullet"))).toBe("- [one\n]two");
  });

  it("changes one kind of list into another", () => {
    expect(after("[- one\n- two]", setLines("number"))).toBe("[1. one\n2. two]");
    expect(text("- [x] one\n- two", 0, 15, setLines("check"))).toBe("- [x] one\n- [ ] two");
    expect(text("- [x] one", 9, 9, setLines("bullet"))).toBe("- one");
  });

  it("numbers on from the list above, and each level by itself", () => {
    expect(after("1. one\n2. two\nth|ree", setLines("number"))).toBe("1. one\n2. two\n3. th|ree");
    expect(after("[- a\n  - b\n  - c\n- d\n  - e]", setLines("number"))).toBe("[1. a\n   1. b\n   2. c\n2. d\n   1. e]");
  });

  it("sets plain text apart from the list it was in", () => {
    expect(after("- one\n- t|wo\n- three", setLines("bullet"))).toBe("- one\n\nt|wo\n\n- three");
    // A quote starts by itself, and one above goes on.
    expect(after("- t|wo\n> - three", setLines("bullet"))).toBe("t|wo\n> - three");
    expect(after("> - one\n- t|wo", setLines("bullet"))).toBe("> - one\n\nt|wo");
  });

  it("leaves code, tables and rules alone", () => {
    expect(after("```\non|e\n```", setLines("bullet"))).toBe("```\non|e\n```");
    expect(text("one\n\n---\n\n| a |\n|---|\n\ntwo", 0, 26, setLines("bullet"))).toBe("- one\n\n---\n\n| a |\n|---|\n\n- two");
  });
});

describe("toggleQuote", () => {
  it("puts the lines in one quote and takes them out", () => {
    expect(after("[one\n\n- two]", toggleQuote)).toBe("> [one\n>\n> - two]");
    expect(after("[one\n\n- two]", toggleQuote, toggleQuote)).toBe("[one\n\n- two]");
    expect(after("|", toggleQuote)).toBe("> |");
    expect(after("> one\n> t|wo", toggleQuote)).toBe("> one\n\nt|wo");
  });

  it("takes a code block as a whole", () => {
    expect(after("```\non|e\n```", toggleQuote)).toBe("> ```\n> on|e\n> ```");
    expect(after("```\non|e\n```", toggleQuote, toggleQuote)).toBe("```\non|e\n```");
  });
});

describe("setLink", () => {
  it("links the selected words, or puts the address in", () => {
    expect(text("see the docs", 8, 12, setLink("example.com"))).toBe("see the [docs](https://example.com)");
    expect(text("see ", 4, 4, setLink("https://a.b/c d"))).toBe("see [https://a.b/c d](<https://a.b/c d>)");
    expect(text("see ", 4, 4, setLink(""))).toBe("see ");
  });

  it("changes the link that's there, or takes it away", () => {
    const doc = 'see [docs](<https://a.b> "Docs") now';
    const at = EditorState.create({ doc, selection: { anchor: 7 }, extensions: [markdown({ base: markdownLanguage })] });
    expect(linkAddress(at)).toBe("https://a.b");
    expect(text(doc, 7, 7, setLink("#top"))).toBe('see [docs](#top "Docs") now');
    expect(text(doc, 7, 7, setLink(""))).toBe("see docs now");
    expect(text("a [b](c) d", 0, 10, setLink("#e"))).toBe("[a b d](#e)");
  });
});

describe("formatOf", () => {
  it("says what the text at the cursor is", () => {
    expect(formatOf(stateOf("> - ***on|e***"))).toMatchObject({ line: "bullet", quote: true, bold: true, italic: true, code: false });
    expect(formatOf(stateOf("### on|e")).line).toBe(3);
    expect(formatOf(stateOf("```\n# on|e\n```")).line).toBe("code");
    expect(formatOf(stateOf("**one**| two")).bold).toBe(false);
    expect(formatOf(stateOf("a [**b**] c")).bold).toBe(true);
  });

  it("goes on saying bold while bold text is being typed", () => {
    expect(formatOf(stateOf("a **|**"))).toMatchObject({ bold: true, italic: false });
    expect(formatOf(stateOf("a **b |**"))).toMatchObject({ bold: true, italic: false });
    expect(formatOf(stateOf("a ***b |***"))).toMatchObject({ bold: true, italic: true });
  });

  it("says whether there's something to undo and redo", () => {
    const changed = run(stateOf("[one]"), bold);
    expect(formatOf(changed)).toMatchObject({ undo: true, redo: false });
    expect(formatOf(run(changed, undo))).toMatchObject({ undo: false, redo: true });
  });
});

describe("the paragraph the cursor is in, for Tab", () => {
  const place = (text: string) => placeInParagraph(stateOf(text));

  it("is at its end where nothing of it follows", () => {
    expect(place("# One\n\nIt went well because|")).toBe("end");
    expect(place("It went well because  |\n\nMore.")).toBe("end");
    expect(place("It went |  \n- one")).toBe("end");
    expect(place("One line\nand **another**|")).toBe("end");
    expect(place("> It went|")).toBe("end");
  });

  it("isn't where some of it does, on this line or the next", () => {
    expect(place("It went| well.")).toBe("inside");
    expect(place("|It went well.")).toBe("inside");
    expect(place("It went|\nwell.")).toBe("inside");
    expect(place("> It went|\n> well.")).toBe("inside");
  });

  it("is none in a list, a heading, a table or code, on an empty line and with text selected", () => {
    for (const text of [
      "- one|",
      "1. one|",
      "- [ ] one|",
      "- one\n  two|",
      "# One|",
      "| a | b |\n|---|---|\n| c|",
      "```\nit went|\n```",
      "    it went|",
      "One.\n\n|",
      "|",
    ]) {
      const at = text.lastIndexOf("|");
      const state = EditorState.create({
        doc: text.slice(0, at) + text.slice(at + 1),
        selection: { anchor: at },
        extensions: [markdown({ base: markdownLanguage })],
      });
      expect(placeInParagraph(state), text).toBeNull();
    }
    expect(place("It [went]")).toBeNull();
  });
});
