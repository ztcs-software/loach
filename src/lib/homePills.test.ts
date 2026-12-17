import { describe, expect, it } from "vitest";
import {
  DEFAULT_PILL_LAYOUT,
  livePillLayout,
  parsePillLayout,
  pickSuggestionSet,
  PILL_SLOTS,
  pinSnippet,
  resolvePills,
  serializePillLayout,
  SUGGESTION_SETS,
  swapSlots,
} from "./homePills";
import type { Snippet } from "@/types";

const snippet = (id: string): Snippet => ({
  id,
  title: `Title ${id}`,
  prompt: `Prompt ${id}`,
  attachments_json: null,
  provider: null,
  model: null,
  created_at: 0,
  updated_at: 0,
});

describe("suggestion sets", () => {
  it("fill every slot, with labels unique across sets", () => {
    for (const set of SUGGESTION_SETS) expect(set).toHaveLength(PILL_SLOTS);
    const labels = SUGGESTION_SETS.flat().map((s) => s.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("are picked within range", () => {
    expect(pickSuggestionSet(() => 0)).toBe(0);
    expect(pickSuggestionSet(() => 0.999999)).toBe(SUGGESTION_SETS.length - 1);
    expect(pickSuggestionSet(() => 1)).toBe(SUGGESTION_SETS.length - 1);
  });
});

describe("parsePillLayout", () => {
  it("reads empty or broken values as the default", () => {
    expect(parsePillLayout("")).toEqual(DEFAULT_PILL_LAYOUT);
    expect(parsePillLayout("{not json")).toEqual(DEFAULT_PILL_LAYOUT);
    expect(parsePillLayout("null")).toEqual(DEFAULT_PILL_LAYOUT);
    expect(parsePillLayout('"x"')).toEqual(DEFAULT_PILL_LAYOUT);
  });

  it("pads, truncates and drops what isn't an id or is pinned twice", () => {
    expect(parsePillLayout('{"slots":["a"]}').slots).toEqual(["a", null, null, null]);
    expect(parsePillLayout('{"slots":["a","b","c","d","e"]}').slots).toEqual(["a", "b", "c", "d"]);
    expect(parsePillLayout('{"slots":[1,"",null,"a"]}').slots).toEqual([null, null, null, "a"]);
    expect(parsePillLayout('{"slots":["a","a",null,"b"]}').slots).toEqual(["a", null, null, "b"]);
  });

  it("keeps suggestions on unless switched off", () => {
    expect(parsePillLayout('{"slots":[]}').suggestions).toBe(true);
    expect(parsePillLayout('{"slots":[],"suggestions":false}').suggestions).toBe(false);
  });

  it("keeps the pills shown unless switched off", () => {
    expect(parsePillLayout('{"slots":[]}').show).toBe(true);
    expect(parsePillLayout('{"slots":[],"show":false}').show).toBe(false);
  });
});

describe("serializePillLayout", () => {
  it("stores the default as empty and round-trips the rest", () => {
    expect(serializePillLayout(DEFAULT_PILL_LAYOUT)).toBe("");
    const layout = { show: true, slots: [null, "a", null, "b"], suggestions: false };
    expect(parsePillLayout(serializePillLayout(layout))).toEqual(layout);
    const noSuggestions = { ...DEFAULT_PILL_LAYOUT, suggestions: false };
    expect(parsePillLayout(serializePillLayout(noSuggestions))).toEqual(noSuggestions);
    const off = { ...DEFAULT_PILL_LAYOUT, show: false };
    expect(parsePillLayout(serializePillLayout(off))).toEqual(off);
  });
});

describe("editing a layout", () => {
  const layout = { show: true, slots: ["a", null, "b", null], suggestions: true };

  it("pins a snippet, moving it from its old slot", () => {
    expect(pinSnippet(layout, 1, "c").slots).toEqual(["a", "c", "b", null]);
    expect(pinSnippet(layout, 3, "a").slots).toEqual([null, null, "b", "a"]);
    expect(pinSnippet(layout, 2, null).slots).toEqual(["a", null, null, null]);
  });

  it("swaps two slots", () => {
    expect(swapSlots(layout, 0, 1).slots).toEqual([null, "a", "b", null]);
    expect(swapSlots(layout, 2, 3).slots).toEqual(["a", null, null, "b"]);
  });

  it("opens pins to deleted snippets", () => {
    expect(livePillLayout(layout, [snippet("b")]).slots).toEqual([null, null, "b", null]);
  });
});

describe("resolvePills", () => {
  const set = SUGGESTION_SETS[0]!;

  it("shows suggestions in open slots, snippets where pinned", () => {
    const pills = resolvePills({ show: true, slots: [null, "a", null, null], suggestions: true }, set, [snippet("a")]);
    expect(pills.map((p) => (p.kind === "snippet" ? p.snippet.id : p.label))).toEqual([
      set[0]!.label,
      "a",
      set[2]!.label,
      set[3]!.label,
    ]);
  });

  it("falls back to the suggestion for a deleted snippet", () => {
    const pills = resolvePills({ show: true, slots: ["gone", null, null, null], suggestions: true }, set, []);
    expect(pills[0]).toMatchObject({ kind: "suggestion", label: set[0]!.label });
  });

  it("leaves open slots out with suggestions off, keeping the pins' order", () => {
    const pills = resolvePills(
      { show: true, slots: [null, "b", "gone", "a"], suggestions: false },
      set,
      [snippet("a"), snippet("b")],
    );
    expect(pills.map((p) => (p.kind === "snippet" ? p.snippet.id : p.label))).toEqual(["b", "a"]);
  });

  it("shows none while the pills are switched off", () => {
    expect(resolvePills({ show: false, slots: ["a", null, null, null], suggestions: true }, set, [snippet("a")])).toEqual([]);
  });
});
