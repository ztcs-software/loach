import { describe, it, expect } from "vitest";
import { AGENT_ICONS } from "./agents";
import { ROUTINE_TEMPLATES, fillTemplate, findTemplate, missingFields, unmetNeeds } from "./routineTemplates";

/** The placeholders a run fills (`src/lib/temporal.ts`, `{{LAST_RUN}}` in
 *  the backend). */
const RUN_TIME = new Set(["LAST_RUN", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_WEEKDAY", "CURRENT_DATETIME", "CURRENT_TIMEZONE"]);

describe("routine templates", () => {
  it("are eight, each with a unique id and an icon the app has", () => {
    expect(ROUTINE_TEMPLATES).toHaveLength(8);
    expect(new Set(ROUTINE_TEMPLATES.map((t) => t.id)).size).toBe(8);
    for (const t of ROUTINE_TEMPLATES) expect(AGENT_ICONS[t.icon], t.id).toBeDefined();
  });

  it("use only their own fields and the run-time placeholders", () => {
    for (const t of ROUTINE_TEMPLATES) {
      const used = [...t.prompt.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1]);
      const own = new Set(t.fields.map((f) => f.key));
      for (const name of used) expect(own.has(name) || RUN_TIME.has(name), `${t.id}: {{${name}}}`).toBe(true);
      for (const f of t.fields) {
        expect(f.key, t.id).toMatch(/^[a-z_]+$/);
        expect(used, `${t.id} never uses {{${f.key}}}`).toContain(f.key);
      }
    }
  });

  it("have schedules the backend accepts", () => {
    for (const t of ROUTINE_TEMPLATES) {
      const s = t.schedule;
      if (s.kind === "times") {
        expect(s.times.length, t.id).toBeGreaterThan(0);
        for (const time of s.times) expect(time, t.id).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
        for (const d of s.days) expect(d >= 1 && d <= 7, t.id).toBe(true);
      } else if (s.kind === "interval") {
        expect(s.minutes >= 15 && s.minutes <= 1440, t.id).toBe(true);
      }
    }
  });
});

describe("fillTemplate", () => {
  const briefing = findTemplate("morning-briefing")!;

  it("fills the fields and leaves run-time placeholders alone", () => {
    const filled = fillTemplate(briefing.prompt, briefing.fields, { topics: "  Rust, WASM " });
    expect(filled).toContain("news from the last day about: Rust, WASM.");
    expect(filled).toContain("{{LAST_RUN}}");
    expect(filled).not.toContain("{{topics}}");
  });

  it("lists the fields still empty", () => {
    const lang = findTemplate("language-practice")!;
    expect(missingFields(lang.fields, { language: "Spanish", level: " " })).toEqual(["Level"]);
    expect(missingFields(lang.fields, { language: "Spanish", level: "beginner" })).toEqual([]);
  });
});

describe("unmetNeeds", () => {
  it("names what isn't set up", () => {
    const setup = { webSearch: false, workspaceTools: true, mcpServers: 0 };
    expect(unmetNeeds(["web_search", "folder", "mcp"], setup)).toEqual(["web_search", "mcp"]);
    expect(unmetNeeds(["web_search"], { ...setup, webSearch: true })).toEqual([]);
  });
});
