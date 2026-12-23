// What Writer sends a model, and what it makes of the reply. A mistake here
// ends up in the user's document: text lost from a long one without a word,
// or Python moved to the margin.

import { describe, expect, it } from "vitest";
import { cleanReply, looksCut, wordChanges } from "./writerEdits";
import { passageOf, writerPrompt, type Passage } from "./writerPrompts";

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
