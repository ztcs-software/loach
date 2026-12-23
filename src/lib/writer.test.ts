import { describe, expect, it } from "vitest";
import { documentName, exportName } from "./writer";

const doc = (excerpt: string, title = "", language = "markdown") => ({ excerpt, title, language });

describe("documentName", () => {
  it("is the title, or the first line until there is one", () => {
    expect(documentName(doc("# One\ntext", " Plan "))).toBe("Plan");
    expect(documentName(doc("\n\n## **Moving** to `loach`\n\ntext"))).toBe("Moving to loach");
    expect(documentName(doc("- milk\n- eggs"))).toBe("milk");
    expect(documentName(doc("# a comment", "", "python"))).toBe("# a comment");
    expect(documentName(doc("  \n"))).toBe("Untitled");
  });
});

describe("exportName", () => {
  it("adds the extension of the document's language, once", () => {
    expect(exportName(doc("# Release: 2.0"))).toBe("Release 2.0.md");
    expect(exportName(doc("", "notes.txt"))).toBe("notes.txt");
    expect(exportName(doc("", "parse", "python"))).toBe("parse.py");
    expect(exportName(doc("", "main.hs", "haskell"))).toBe("main.hs");
    expect(exportName(doc("", 'a/b\\c:"d"...', "text"))).toBe("a b c d.txt");
  });
});
