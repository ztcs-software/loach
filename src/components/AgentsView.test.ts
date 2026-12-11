// What the agent editor's Save does to its Library sources: the edits are
// held in the editor, then turned into removals, switches and new links.

import { describe, expect, it } from "vitest";
import { sourceChanges, type SourceDraft } from "./AgentsView";
import type { LibrarySource } from "@/types";

const link = (id: string, ref: { item?: string; dataset?: string }, enabled = true): LibrarySource => ({
  id,
  owner_id: "agent-1",
  item_id: ref.item ?? null,
  dataset_id: ref.dataset ?? null,
  enabled,
  position: 0,
  created_at: 0,
});

const kept = (l: LibrarySource, enabled = l.enabled): SourceDraft => ({
  id: l.id,
  itemId: l.item_id,
  datasetId: l.dataset_id,
  enabled,
});

const fresh = (ref: { item?: string; dataset?: string }): SourceDraft => ({
  id: null,
  itemId: ref.item ?? null,
  datasetId: ref.dataset ?? null,
  enabled: true,
});

const NONE = { remove: [], toggle: [], add: { itemIds: [], datasetIds: [] } };

describe("sourceChanges", () => {
  const a = link("l-a", { item: "a" });
  const b = link("l-b", { dataset: "b" }, false);

  it("changes nothing while the draft matches what's saved", () => {
    expect(sourceChanges([a, b], [kept(a), kept(b)])).toEqual(NONE);
    expect(sourceChanges([], [])).toEqual(NONE);
  });

  it("removes links taken off and switches the ones flipped", () => {
    expect(sourceChanges([a, b], [kept(b, true)])).toEqual({
      ...NONE,
      remove: ["l-a"],
      toggle: [{ id: "l-b", enabled: true }],
    });
  });

  it("links new items and datasets, for a new agent too", () => {
    expect(sourceChanges([], [fresh({ dataset: "d" }), fresh({ item: "i" })])).toEqual({
      ...NONE,
      add: { itemIds: ["i"], datasetIds: ["d"] },
    });
  });

  it("removes and relinks an item taken off and added back", () => {
    expect(sourceChanges([a], [fresh({ item: "a" })])).toEqual({
      ...NONE,
      remove: ["l-a"],
      add: { itemIds: ["a"], datasetIds: [] },
    });
  });
});
