import { describe, expect, it } from "vitest";
import {
  DEFAULT_NAV_LAYOUT,
  moreEntries,
  moveNavEntry,
  NAV_IDS,
  parseNavLayout,
  railEntries,
  setOnRail,
} from "./sidebarNav";

describe("parseNavLayout", () => {
  it("falls back to the default when nothing usable is stored", () => {
    expect(parseNavLayout(null)).toEqual(DEFAULT_NAV_LAYOUT);
    expect(parseNavLayout("not json")).toEqual(DEFAULT_NAV_LAYOUT);
    expect(parseNavLayout("42")).toEqual(DEFAULT_NAV_LAYOUT);
  });

  it("keeps a valid layout as stored", () => {
    const layout = {
      order: ["models", "agents", "archive", "spaces", "library", "arena", "snippets"],
      more: ["agents", "library"],
    };
    // Writer and Routines came later: a layout saved before them gets them at
    // the end, under More, as the default has them.
    expect(parseNavLayout(JSON.stringify(layout))).toEqual({
      order: [...layout.order, "writer", "routines"],
      more: ["agents", "library", "writer", "routines"],
    });
  });

  it("drops unknown and repeated ids", () => {
    const parsed = parseNavLayout(
      JSON.stringify({ order: ["chats", "models", "models", 7, ...NAV_IDS], more: ["settings", "spaces"] }),
    );
    expect(parsed.order).toEqual(["models", "agents", "spaces", "library", "snippets", "arena", "writer", "routines", "archive"]);
    expect(parsed.more).toEqual(["spaces"]);
  });

  it("puts entries the stored layout doesn't name at the end, placed as the default has them", () => {
    const parsed = parseNavLayout(JSON.stringify({ order: ["library", "agents"], more: ["agents"] }));
    expect(parsed.order).toEqual(["library", "agents", "spaces", "models", "snippets", "arena", "writer", "routines", "archive"]);
    expect(parsed.more).toEqual(["agents", "snippets", "arena", "writer", "routines", "archive"]);
  });
});

describe("layout edits", () => {
  it("splits the order into the rail and More", () => {
    expect(railEntries(DEFAULT_NAV_LAYOUT)).toEqual(["agents", "spaces", "library", "models"]);
    expect(moreEntries(DEFAULT_NAV_LAYOUT)).toEqual(["snippets", "arena", "writer", "routines", "archive"]);
  });

  it("moves an entry to an index, clamped to the list", () => {
    expect(moveNavEntry(DEFAULT_NAV_LAYOUT, "models", 0).order).toEqual([
      "models", "agents", "spaces", "library", "snippets", "arena", "writer", "routines", "archive",
    ]);
    expect(moveNavEntry(DEFAULT_NAV_LAYOUT, "agents", 2).order).toEqual([
      "spaces", "library", "agents", "models", "snippets", "arena", "writer", "routines", "archive",
    ]);
    expect(moveNavEntry(DEFAULT_NAV_LAYOUT, "agents", 99).order.at(-1)).toBe("agents");
  });

  it("moves an entry on and off the rail", () => {
    const off = setOnRail(DEFAULT_NAV_LAYOUT, "spaces", false);
    expect(railEntries(off)).toEqual(["agents", "library", "models"]);
    expect(moreEntries(off)).toEqual(["spaces", "snippets", "arena", "writer", "routines", "archive"]);
    const on = setOnRail(off, "archive", true);
    expect(railEntries(on)).toEqual(["agents", "library", "models", "archive"]);
    expect(moreEntries(setOnRail(DEFAULT_NAV_LAYOUT, "snippets", false))).toEqual(["snippets", "arena", "writer", "routines", "archive"]);
  });
});
