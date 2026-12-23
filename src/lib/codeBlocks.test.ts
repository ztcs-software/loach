// The canvas follows a streaming code block by its position among the
// message's fenced blocks, so the scan has to agree with the renderer on where
// each block ends.

import { describe, it, expect } from "vitest";
import { codeBlocks, lastCodeBlock } from "./codeBlocks";

describe("codeBlocks", () => {
  it("lists every block in order, the unterminated one last", () => {
    const md = "```html\n<p>hi</p>\n```\n\ntext\n\n~~~bash\necho hi";
    expect(codeBlocks(md)).toEqual([
      { code: "<p>hi</p>", language: "html" },
      { code: "echo hi", language: "bash" },
    ]);
    expect(lastCodeBlock(md)).toEqual({ code: "echo hi", language: "bash" });
  });

  it("keeps a quoted fence inside the block that quotes it", () => {
    const md = "````markdown\n```js\nlet a;\n```\n````";
    expect(codeBlocks(md)).toEqual([
      { code: "```js\nlet a;\n```", language: "markdown" },
    ]);
  });

  it("doesn't take a one-line code span in three backticks for an open block", () => {
    expect(codeBlocks("Run:\n```npm install x```\nthen\n```js\nlet a;\n```")).toEqual([
      { code: "let a;", language: "js" },
    ]);
    // A tilde fence may have backticks after it.
    expect(codeBlocks("~~~ `x`\na\n~~~")).toHaveLength(1);
  });

  // The renderer takes a list item's indent off its code; left on here, a
  // block opened in the canvas mid-stream never matched and stayed a snapshot.
  it("reads code in a list as the renderer shows it", () => {
    expect(codeBlocks("1. Run:\n\n   ```js\n   if (a) {\n     b();\n\n   }\n   ```")).toEqual([
      { code: "if (a) {\n  b();\n\n}", language: "js" },
    ]);
    // Opened on the item's own line: its end was taken for a new block.
    expect(codeBlocks("- ```sh\n  ls\n  ```\n\nafter")).toEqual([{ code: "ls", language: "sh" }]);
    // Less indented than its fence: only what's there comes off.
    expect(codeBlocks("  ```\n a\n    b\n  ```")).toEqual([{ code: "a\n  b", language: null }]);
  });

  it("has nothing for prose", () => {
    expect(codeBlocks("no code here")).toEqual([]);
    expect(lastCodeBlock("no code here")).toBeNull();
  });
});
