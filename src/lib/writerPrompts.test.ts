// What Writer sends a model, and what it makes of the reply. A mistake here
// ends up in the user's document: text lost from a long one without a word,
// or Python moved to the margin.

import { describe, expect, it } from "vitest";
import { cleanReply, looksCut, placeEdits, readEdits, restOfSentence, withSpacesOf, wordChanges } from "./writerEdits";
import {
  editsPrompt,
  FINISH,
  nextParagraph,
  passageOf,
  saysNoMistakes,
  sectionOf,
  sentenceBegun,
  writerPrompt,
  type Passage,
} from "./writerPrompts";

/** A document with its passage in `[[ ]]`, or its cursor at `|^|`. */
function at(marked: string): { doc: string; passage: Passage } {
  const start = marked.indexOf("[[");
  if (start < 0) {
    const cursor = marked.indexOf("|^|");
    return { doc: marked.replace("|^|", ""), passage: { from: cursor, to: cursor } };
  }
  const doc = marked.replace("[[", "").replace("]]", "");
  return { doc, passage: passageOf(doc, start, marked.indexOf("]]") - 2) };
}

const ask = { instruction: "Make it shorter." };
const prompt = (marked: string, over: Partial<Parameters<typeof writerPrompt>[0]> = {}) =>
  writerPrompt({ ...at(marked), language: "markdown", about: "", ask, context: 16_384, maxReply: 4_096, ...over });

/** What `raw` puts in the document at the passage or the cursor. */
const clean = (marked: string, raw: string, language = "markdown", marker = "selection") =>
  cleanReply(raw, { ...at(marked), language, marker });

describe("writerPrompt", () => {
  it("sends the document, then the passage without the blank space selected around it", () => {
    expect(prompt("One.\n[[\nTwo.\n]]\nThree.")!.user).toBe(
      "<document>\nOne.\n\nTwo.\n\nThree.\n</document>\n\n<selection>Two.</selection>\n\nInstruction: Make it shorter.",
    );
    expect(prompt("One. |^|Two.")!.user).toContain("One. <cursor>Two.");
  });

  it("sends code without the indentation its lines share", () => {
    const p = prompt("class A:\n    [[def f(self):\n        return 1]]\n", { language: "python" })!;
    expect(p.user).toContain("class A:\n    def f(self):\n        return 1\n");
    expect(p.user).toContain("<selection>def f(self):\n    return 1</selection>");
    expect(p.system).toContain("Python code");
  });

  it("picks another marker when the document has the usual one in it", () => {
    const p = prompt("About <selection> tags: [[they mark text]].")!;
    expect(p.user).toContain("<selection-2>they mark text</selection-2>");
    expect(p.system).toContain("<selection-2>");
  });

  it("adds what the author says about the document", () => {
    expect(prompt("[[Hi]]", { about: " For new customers. " })!.system).toMatch(/For new customers\.$/);
  });

  it("sends the headings and the text nearby of a document that doesn't fit", () => {
    const filler = Array.from({ length: 4_000 }, (_, i) => `Line ${i} of the document.`).join("\n");
    const p = prompt(`# Start\n\n${filler}\n\n## Middle\n\n[[The passage.]]\n\n${filler}\n\n## End\n`, { context: 8_192 })!;
    expect(p.partial).toBe(true);
    expect(p.user).toContain("# Start\n## Middle\n## End");
    expect(p.user).toContain("Line 3999 of the document.\n\n## Middle\n\nThe passage.\n\nLine 0 of the document.");
    expect(p.user).toContain("<selection>The passage.</selection>");
    // Fits, with room for the reply.
    expect(p.user.length / 4).toBeLessThan(8_192 * 0.8);
    // Cut between lines.
    expect(p.user).toMatch(/<document>\nLine \d+ of the document\.\n/);
  });

  it("refuses a passage too long to be written again, rather than cutting it", () => {
    const long = "word ".repeat(6_000);
    expect(prompt(`[[${long}]]`)).toBeNull();
    expect(prompt(`[[${long}]]`, { context: 128_000, maxReply: 32_000 })).not.toBeNull();
  });
});

describe("cleanReply, for a passage", () => {
  const prose = "# Plan\n\nBefore it.\n\n[[The old text.]]\n\nAfter it.\n";

  it("takes a code fence, the marker and blank space off", () => {
    expect(clean(prose, "```markdown\nThe new text.\n```")).toBe("The new text.");
    expect(clean(prose, "\n<selection>The new text.</selection>\n")).toBe("The new text.");
  });

  it("keeps a code block that was asked for", () => {
    expect(clean(prose, "```js\nlet a;\n```")).toBe("```js\nlet a;\n```");
    expect(clean("[[```\nold\n```]]", "```\nnew\n```")).toBe("```\nnew\n```");
  });

  it("drops the lines around the passage when the reply repeats them", () => {
    expect(clean(prose, "Before it.\n\nThe new text.\n\nAfter it.")).toBe("The new text.");
    expect(clean(prose, "# Plan\n\nBefore it.\n\nThe new text.")).toBe("The new text.");
  });

  it("doesn't take the passage's own last line for the one after it", () => {
    const js = "if (a) {\n  [[if (b) {\n    x();\n  }]]\n}\n";
    expect(clean(js, "if (b) {\n  y();\n}", "javascript")).toBe("  if (b) {\n    y();\n  }");
    // Nor a new block's own.
    expect(clean("if (a) {\n  [[x();]]\n}\n", "if (b) {\n  x();\n}", "javascript")).toBe("  if (b) {\n    x();\n  }");
    expect(clean("if (a) {\n  [[x();]]\n}\n", "  y();\n}", "javascript")).toBe("  y();");
  });

  it("puts indentation back, lost or doubled", () => {
    const py = "class A:\n    [[def f(self):\n        return 1]]\n";
    const want = "    def f(self):\n        return 2";
    expect(clean(py, "def f(self):\n    return 2", "python")).toBe(want);
    expect(clean(py, "    def f(self):\n        return 2", "python")).toBe(want);
    expect(clean(py, "Here it is:\n\n```python\ndef f(self):\n    return 2\n```\nIt returns 2.", "python")).toBe(want);
  });

  it("doesn't double the mark of the list item the passage starts in", () => {
    const list = "What's left:\n\n- [[docs\n- installer]]\n";
    expect(clean(list, "What's left:\n\n- The docs\n- The installer")).toBe("The docs\n- The installer");
    expect(clean(list, "The docs\n- The installer")).toBe("The docs\n- The installer");
  });

  it("keeps `$&` as it is", () => {
    expect(clean("[[old]]", "costs $& and $1")).toBe("costs $& and $1");
  });
});

describe("cleanReply, at the cursor", () => {
  const insert = (marked: string, raw: string, language = "markdown") => clean(marked, raw, language, "cursor");

  it("sets the text apart from the words on both sides", () => {
    expect(insert("It went better because|^|", "it was fast.")).toBe(" it was fast.");
    expect(insert("It went better because |^|", " it was fast.")).toBe("it was fast.");
    expect(insert("Fast|^|", ", and small.")).toBe(", and small.");
    expect(insert("|^|The end.", "Almost there.")).toBe("Almost there. ");
    expect(insert("今日は|^|", "晴れです。")).toBe("晴れです。");
  });

  it("drops the sentence the reply starts again", () => {
    expect(insert("The second went better because|^|", "The second went better because it was fast.")).toBe(" it was fast.");
    expect(insert("const add = (a, b) => |^|", "(a, b) => a + b;", "javascript")).toBe("a + b;");
    expect(insert("Hello. The second went better because|^|", "The second went better because it was fast.")).toBe(" it was fast.");
  });

  it("starts a paragraph on the line the cursor is in", () => {
    expect(insert("One.\n\n|^|\n\nTwo.", "\nBetween.\n")).toBe("Between.");
    expect(insert("One.|^|", "\n\nNext.")).toBe("\n\nNext.");
  });

  it("indents code as the cursor's line is", () => {
    const body = "def f():\n    |^|\n";
    const want = "if a:\n        return 1\n    return 2";
    expect(insert(body, "if a:\n    return 1\nreturn 2", "python")).toBe(want);
    expect(insert(body, "    if a:\n        return 1\n    return 2", "python")).toBe(want);
    expect(insert(body, "if a:\n        return 1\n    return 2", "python")).toBe(want);
    expect(insert("def f():|^|", "    return 1", "python")).toBe("\n    return 1");
  });

  it("is empty for an empty reply", () => {
    expect(insert("One.|^|", " \n")).toBe("");
  });
});

it("looksCut tells a long passage that came back short", () => {
  const long = "A paragraph of it. ".repeat(40);
  expect(looksCut(long, long.slice(0, 200))).toBe(true);
  expect(looksCut(long, long.slice(0, 600))).toBe(false);
  expect(looksCut("Short one.", "One.")).toBe(false);
});

describe("wordChanges", () => {
  /** `old` with its changes as they're shown: ~what goes~ and +what comes+. */
  const shown = (old: string, text: string) => {
    let out = "";
    let at = 0;
    for (const c of wordChanges(old, text)) {
      out += old.slice(at, c.from) + (c.to > c.from ? `~${old.slice(c.from, c.to)}~` : "") + (c.insert ? `+${c.insert}+` : "");
      at = c.to;
    }
    return out + old.slice(at);
  };

  it("marks whole words, and neighbours as one", () => {
    expect(shown("The meating went well and all agreed.", "The meeting went well and all agreed.")).toBe(
      "The ~meating~+meeting+ went well and all agreed.",
    );
    expect(shown("People did not like to use it at all in March.", "People disliked it at all in March.")).toBe(
      "People ~did not like to use~+disliked+ it at all in March.",
    );
    expect(shown("Poszłem do biura wczoraj rano.", "Poszedłem do biura wczoraj rano.")).toBe(
      "~Poszłem~+Poszedłem+ do biura wczoraj rano.",
    );
  });

  it("gives the new text when every change is made", () => {
    const pairs = [
      ["one two three four", "one 2 three four five"],
      ["a b c", ""],
      ["", "new"],
      ["def f(a):\n    return a", "def f(a, b):\n    # adds\n    return a + b"],
      ["The end of it is here now.", "The end is here now, and it's good."],
    ];
    for (const [old, text] of pairs) {
      let out = old;
      for (const c of wordChanges(old, text).reverse()) out = out.slice(0, c.from) + c.insert + out.slice(c.to);
      expect(out).toBe(text);
    }
  });

  it("replaces a passage whole when little of it stays", () => {
    const old = "Our team tried three setups last month.";
    const text = "Nasz zespół wypróbował trzy konfiguracje w zeszłym miesiącu.";
    expect(wordChanges(old, text)).toEqual([{ from: 0, to: old.length, insert: text }]);
  });
});

describe("the section the cursor is in", () => {
  /** The section at `|` in `marked`. */
  const at = (marked: string) => {
    const pos = marked.indexOf("|");
    const doc = marked.replace("|", "");
    const s = sectionOf(doc, pos);
    return s && doc.slice(s.from, s.to);
  };

  it("goes from the heading above the cursor to the next one", () => {
    expect(at("Intro.\n\n# One\n\nFi|rst.\n\n## Two\n\nSecond.\n")).toBe("# One\n\nFirst.");
    expect(at("Intro.\n\n# One\n\nFirst.\n\n|## Two\n\nSecond.\n")).toBe("## Two\n\nSecond.");
    expect(at("In|tro.\n\n# One\n\nFirst.\n")).toBe("Intro.");
  });

  it("doesn't take a comment in a block of code for a heading", () => {
    const doc = "# Setup\n\n```sh\n# Install\nnpm i\n```\n\nThen |start.\n\n# Next\n\nMore.";
    expect(at(doc)).toBe("# Setup\n\n```sh\n# Install\nnpm i\n```\n\nThen start.");
  });

  it("is a whole short text without headings, but not a long one", () => {
    expect(at("One.\n\nT|wo.\n")).toBe("One.\n\nTwo.");
    expect(at(`|${"Some words in a line.\n\n".repeat(300)}`)).toBeNull();
  });

  it("is none where there's nothing to change yet", () => {
    expect(at("|")).toBeNull();
    expect(at("# One\n\nFirst.\n\n## Two\n\n|")).toBeNull();
  });
});

describe("the paragraphs that are proofread", () => {
  const all = (doc: string, from = 0, to = doc.length) => {
    const out: string[] = [];
    for (let at = from, p; (p = nextParagraph(doc, at, to)); at = p.to) out.push(doc.slice(p.from, p.to));
    return out;
  };

  it("go one at a time, a heading with the one under it", () => {
    expect(all("# Title\n\nOne.\nStill one.\n\nTwo.\n## Next\nThree.\n")).toEqual([
      "# Title\n\nOne.\nStill one.",
      "Two.",
      "## Next\nThree.",
    ]);
  });

  it("leave out code and lines without words", () => {
    expect(all("One.\n\n---\n\n```js\nconst teh = 1;\n\nteh();\n```\n\nTwo.\n")).toEqual(["One.", "Two."]);
  });

  it("are the items of a long list, never half of one", () => {
    const item = `- ${"some words ".repeat(20).trim()}\n  that go on here`;
    const parts = all(Array(8).fill(item).join("\n"));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("\n")).toBe(Array(8).fill(item).join("\n"));
    for (const p of parts) expect(p.startsWith("- ") && p.endsWith("go on here")).toBe(true);
  });

  it("stay within the part asked for", () => {
    const doc = "One.\n\nTwo and more.\n\nThree.";
    expect(all(doc, doc.indexOf("Two"), doc.indexOf(" and"))).toEqual(["Two"]);
  });
});

describe("changes to parts of a longer text", () => {
  const block = (find: string, text: string) => `<<<<<<< FIND\n${find}\n=======\n${text}\n>>>>>>> END`;
  /** `doc` with the changes in `raw`, and what couldn't be placed. */
  const change = (doc: string, raw: string, cutOff = false) => {
    const { placed, unplaced } = placeEdits(doc, readEdits(raw, cutOff));
    let text = doc;
    for (const c of [...placed].reverse()) text = text.slice(0, c.from) + c.text + text.slice(c.to);
    return { text, changes: placed.length, unplaced };
  };

  it("are put where their text is", () => {
    const doc = "# Prices\n\nSolo costs 9.\n\nTeam costs 29.\n";
    const raw = `Here are the edits:\n\n${block("Team costs 29.", "Team costs 35.")}\n\n${block("Solo costs 9.", "Solo costs $&.")}`;
    expect(change(doc, raw)).toEqual({ text: "# Prices\n\nSolo costs $&.\n\nTeam costs 35.\n", changes: 2, unplaced: [] });
  });

  it("are found when only the line breaks differ", () => {
    expect(change("It needs (about)\nten minutes.", block("needs (about) ten minutes.", "needs an hour.")).text).toBe("It needs an hour.");
  });

  it("aren't put anywhere when their text is there twice, or not at all", () => {
    const doc = "Monday\nOpen from 9\n\nTuesday\nOpen from 9\n\nWednesday\nClosed";
    const raw = [block("Open from 9", "Open from 12"), block("Thursday", "Friday"), block("Closed", "Open")].join("\n");
    expect(change(doc, raw)).toEqual({
      text: doc.replace("Closed", "Open"),
      changes: 1,
      unplaced: [
        { find: "Open from 9", text: "Open from 12" },
        { find: "Thursday", text: "Friday" },
      ],
    });
  });

  it("are dropped when they change nothing", () => {
    expect(change("One.\n\nTwo.", block("One.", "One."))).toMatchObject({ changes: 0, unplaced: [] });
    expect(change("One\nline.", block("One line.", "One\nline."))).toMatchObject({ changes: 0, unplaced: [] });
  });

  it("may lack the last end mark, unless the reply was cut off", () => {
    const raw = `${block("One.", "1.")}\n<<<<<<< FIND\nTwo.\n=======\n2.`;
    expect(change("One.\n\nTwo.", raw).text).toBe("1.\n\n2.");
    expect(change("One.\n\nTwo.", raw, true).text).toBe("1.\n\nTwo.");
  });

  it("don't lose the others to a broken one", () => {
    const raw = `<<<<<<< FIND\nOne.\n${block("Two.", "2.")}`;
    expect(change("One.\n\nTwo.", raw)).toMatchObject({ text: "One.\n\n2.", unplaced: [] });
  });

  it("take whole lines away without leaving an empty one", () => {
    expect(change("- one\n- two\n- three", block("- two", "")).text).toBe("- one\n- three");
    expect(change("- one\n- two", block("- two", "")).text).toBe("- one");
    expect(change("- one\n- two", block("- one", "")).text).toBe("- two");
    expect(change("One.\n\nTwo.\n\nThree.", block("Two.", "")).text).toBe("One.\n\nThree.");
    expect(change("One.\n\nTwo.", block("Two.", "")).text).toBe("One.");
    expect(change("One. Two. Three.", block("Two. ", "")).text).toBe("One. Three.");
    expect(change("One. Two. Three.", block("One.", "")).text).toBe("Two. Three.");
    expect(change("One. Two. Three.", block("Three.", "")).text).toBe("One. Two.");
  });

  it("are one change when they're in the same line", () => {
    const { text, changes } = change("It takes 5 minutes and 3 steps.", `${block("5 minutes", "an hour")}\n${block("3 steps", "9 steps")}`);
    expect([text, changes]).toEqual(["It takes an hour and 9 steps.", 1]);
  });

  it("are decided on apart, even when the model puts them in one", () => {
    const doc = "Solo costs 9.\n\nTeam costs 29.\n\n- Updates\n- Support\n- A refund in 14 days";
    const now = "Solo costs 12.\n\nTeam costs 29.\n\n- Updates\n- Support by phone\n- A refund in 30 days\n- A mug";
    const { placed } = placeEdits(doc, readEdits(block(doc, now), false));
    expect(placed.map((p) => [doc.slice(p.from, p.to), p.text])).toEqual([
      ["Solo costs 9.", "Solo costs 12."],
      ["- Support", "- Support by phone"],
      ["- A refund in 14 days", "- A refund in 30 days\n- A mug"],
    ]);
    expect(change(doc, block(doc, now)).text).toBe(now);
    // Text put in where there's an empty line, and one taken away.
    for (const [from, to] of [
      ["One is here.\n\nTwo is here.\n\nThree is here.", "One is there.\n\nNew.\n\nTwo is here.\n\nThree is there."],
      ["One is here.\n\n\nTwo is here.\nThree is here.", "One is here.\n\nX\n\nTwo is here.\nThree is there."],
      ["One is here.\nTwo is here.\nThree is here.\nFour is here.", "One is there.\nThree is here.\nFour is there."],
    ]) {
      expect(change(from, block(from, to)).text).toBe(to);
    }
  });

  it("keep the indentation the model left out", () => {
    const doc = "def f(x):\n    y = x\n    return y\n";
    expect(change(doc, block("y = x\nreturn y", "if x:\n    return x\nreturn 0")).text).toBe("def f(x):\n    if x:\n        return x\n    return 0\n");
  });

  it("aren't asked for in a text too long for the model", () => {
    const p = { language: "markdown", about: "", ask: { instruction: "Shorten it." }, context: 4096 };
    expect(editsPrompt({ ...p, text: "Some words. ".repeat(100) })?.user).toMatch(/^<document>\n[^]*\n<\/document>\n\nInstruction: Shorten it\.$/);
    expect(editsPrompt({ ...p, text: "Some words. ".repeat(3000) })).toBeNull();
  });
});

describe("a proofread paragraph", () => {
  it("keeps the blank space of its lines", () => {
    expect(withSpacesOf("- teh one\n  goes on  \n  - two", "- the one\ngoes on\n- two")).toBe("- the one\n  goes on  \n  - two");
    expect(withSpacesOf("a", "b")).toBe("b");
    expect(withSpacesOf("one\ntwo", "one two")).toBe("one two");
  });

  it("is known to have no mistakes", () => {
    expect(["NONE", "None.", "**NONE**\n"].every(saysNoMistakes)).toBe(true);
    expect(saysNoMistakes("None of them came.")).toBe(false);
  });
});

describe("a sentence to finish", () => {
  const begun = (text: string) => sentenceBegun(text, text.length);

  it("is what's written since the last one ended", () => {
    expect(begun("# One\n\nIt went well. The second went better because ")).toBe("The second went better because");
    expect(begun("# One\nThe second")).toBe("The second");
    expect(begun("We met Anna (at last!) and")).toBe("We met Anna (at last!) and");
    expect(begun("We use tools, e.g. an editor, for")).toBe("We use tools, e.g. an editor, for");
    expect(begun("It went well.\nThe second\nwent better")).toBe("The second went better");
    expect(begun("> It went well.\n> The second\n> went")).toBe("The second went");
    expect(begun("\u5929\u6c14\u5f88\u597d\u3002\u6211\u4eec")).toBe("\u6211\u4eec");
  });

  it("is none after a whole one", () => {
    for (const text of ["It went well.", "It went well. ", 'He said "well."', "**It went well!**", "One.\n\n\u2014", "\u5929\u6c14\u5f88\u597d\u3002"]) {
      expect(begun(text), text).toBe("");
    }
  });

  it("is sent after the document, to come back whole", () => {
    const p = prompt("One. The second went|^|\n\nThree.", { ask: FINISH })!;
    expect(p.user).toBe("<document>\nOne. The second went<cursor>\n\nThree.\n</document>\n\nUnfinished sentence: The second went");
    expect(p.begun).toBe("The second went");
    // After a whole one the next is asked for, as anything at the cursor is.
    const next = prompt("One.|^|\n\nThree.", { ask: FINISH })!;
    expect(next.begun).toBe("");
    expect(next.user).toContain("One.<cursor>\n\nThree.");
    expect(next.user).toContain(FINISH.instruction);
  });
});

describe("restOfSentence", () => {
  const rest = (before: string, raw: string) => restOfSentence(raw, sentenceBegun(before, before.length), before);

  it("is what comes after the beginning", () => {
    expect(rest("One. It went well because", "It went well because it was fast.")).toBe(" it was fast.");
    expect(rest("It went well because ", "It went well because it was fast.")).toBe("it was fast.");
    expect(rest("It went well", "It went well.")).toBe(".");
    expect(rest("It is still unte", "It is still untested.")).toBe("sted.");
    expect(rest("\u6211\u4eec\u53bb", "\u6211\u4eec\u53bb\u516c\u56ed\u3002")).toBe("\u516c\u56ed\u3002");
  });

  it("is found when the model corrected or restyled the beginning", () => {
    expect(rest("The secnd one went well because", "The second one went well because it was fast.")).toBe(" it was fast.");
    expect(rest("The **second** went", "The second went well.")).toBe(" well.");
    expect(rest("The **second**", "The **second** went well.")).toBe(" went well.");
    expect(rest("It\u2019s well,", '"It\'s well, but slow."')).toBe(" but slow.");
  });

  it("is found after the sentences before it", () => {
    expect(rest("One. It went well because", "One. It went well because it was fast.")).toBe(" it was fast.");
    expect(rest("天气很好。我们", "天气很好。我们去公园。")).toBe("去公园。");
  });

  it("doesn't put a comma after a space", () => {
    expect(rest("It went well ", "It went well, but slowly.")).toBe("but slowly.");
  });

  it("is nothing while only the beginning is there, or when it's another sentence", () => {
    expect(rest("It went well because", "It went we")).toBe("");
    expect(rest("It went well because", "It went well because")).toBe("");
    expect(rest("It went well because", "Sure! Here is the sentence, finished.")).toBe("");
    // A word the user has ended isn't made another one.
    expect(rest("It went on the ", "It went on then.")).toBe("");
  });
});
