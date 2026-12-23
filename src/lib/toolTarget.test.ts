import { describe, expect, it } from "vitest";
import { toolTarget } from "./toolTarget";

describe("toolTarget", () => {
  it("names the search, link, file or script a call used", () => {
    expect(toolTarget({ query: "pierogi  recipe\n", count: 5 })).toBe("pierogi recipe");
    expect(toolTarget({ url: "https://example.com/a?b=1" })).toBe("example.com/a?b=1");
    expect(toolTarget({ path: "notes/todo.md", content: "…" })).toBe("notes/todo.md");
    expect(toolTarget({ skill: "pdf", script: "scripts/fill.py" })).toBe("scripts/fill.py");
    expect(toolTarget({ from: "a.txt", to: "b/a.txt" })).toBe("a.txt → b/a.txt");
  });

  it("shows a file search's pattern, not its folder", () => {
    expect(toolTarget({ path: "src", pattern: "*.rs" })).toBe("*.rs");
  });

  it("reads arguments sent as text", () => {
    expect(toolTarget('{"query":"weather"}')).toBe("weather");
    expect(toolTarget("not json")).toBeNull();
  });

  it("is null when the arguments name nothing", () => {
    expect(toolTarget({ code: "print(1)", language: "python" })).toBeNull();
    expect(toolTarget({ path: 3, query: " " })).toBeNull();
    expect(toolTarget(null)).toBeNull();
    expect(toolTarget([])).toBeNull();
  });

  it("cuts a long search at its end and a long path at its start", () => {
    const search = toolTarget({ query: "a".repeat(200) })!;
    expect(search).toHaveLength(80);
    expect(search.endsWith("a…")).toBe(true);
    const path = toolTarget({ path: `${"folder/".repeat(30)}report.md` })!;
    expect(path).toHaveLength(80);
    expect(path.startsWith("…")).toBe(true);
    expect(path.endsWith("/report.md")).toBe(true);
  });
});
