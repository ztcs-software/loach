// Coverage for the palette's `in:<scope>` parser.
//
// It's the seam the whole scoping feature hangs off: three separate consumers
// read its output — the result filter, the backend message search, and the
// highlight overlay, which indexes the RAW query with the character offsets
// this returns. An off-by-one there draws the box around the wrong word, which
// no type-check would catch.

import { describe, it, expect } from "vitest";
import type { Session } from "@/types";
import { useChatStore } from "@/stores/chatStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { __testing } from "./SearchBar";

const { parseQuery, followActive, shareRoom, spaceOnScreen } = __testing;

describe("parseQuery", () => {
  it("defaults to searching everywhere", () => {
    expect(parseQuery("mitochondria")).toEqual({
      scope: "everywhere",
      terms: "mitochondria",
      token: null,
    });
  });

  it("reads a leading token and lifts it out of the terms", () => {
    const p = parseQuery("in:messages powerhouse");
    expect(p.scope).toBe("messages");
    expect(p.terms).toBe("powerhouse");
    expect(p.token).toEqual({ start: 0, end: 11 });
  });

  it("accepts the token after the terms too", () => {
    const p = parseQuery("powerhouse in:chats");
    expect(p.scope).toBe("chats");
    expect(p.terms).toBe("powerhouse");
    // Offsets index the RAW query — that's what the overlay renders.
    expect("powerhouse in:chats".slice(p.token!.start, p.token!.end)).toBe(
      "in:chats",
    );
  });

  it("closes the gap a mid-query token leaves behind", () => {
    // A plain `.trim()` would leave "alpha  beta" with a double space here.
    expect(parseQuery("alpha in:spaces beta").terms).toBe("alpha beta");
  });

  it("is case-insensitive but reports the scope in lower case", () => {
    const p = parseQuery("IN:Snippets Fix");
    expect(p.scope).toBe("snippets");
    expect(p.terms).toBe("Fix");
    expect("IN:Snippets Fix".slice(p.token!.start, p.token!.end)).toBe(
      "IN:Snippets",
    );
  });

  it("leaves an unknown scope as ordinary search text", () => {
    // No silent narrowing, and no box drawn around something inert.
    expect(parseQuery("in:bogus alpha")).toEqual({
      scope: "everywhere",
      terms: "in:bogus alpha",
      token: null,
    });
  });

  it("ignores `in:` glued to other text", () => {
    // Only a standalone word is a filter — otherwise searching for a URL like
    // "domain.in:chats" would silently scope the query.
    expect(parseQuery("domain.in:chats").scope).toBe("everywhere");
    expect(parseQuery("in:chatsx").scope).toBe("everywhere");
  });

  it("treats a bare token as a scope with nothing to match yet", () => {
    // The trailing space the dropdown leaves behind must parse the same as
    // the token on its own.
    for (const q of ["in:messages", "in:messages "]) {
      const p = parseQuery(q);
      expect(p.scope).toBe("messages");
      expect(p.terms).toBe("");
    }
  });

  it("narrows to the Library", () => {
    const p = parseQuery("brand in:library");
    expect(p.scope).toBe("library");
    expect(p.terms).toBe("brand");
  });

  it("narrows to Writer documents, routines and agents", () => {
    for (const scope of ["documents", "routines", "agents"]) {
      expect(parseQuery(`in:${scope} weekly`)).toMatchObject({ scope, terms: "weekly" });
    }
  });

  it("does not accept in:everywhere — that scope is the absence of a token", () => {
    expect(parseQuery("in:everywhere alpha").scope).toBe("everywhere");
    expect(parseQuery("in:everywhere alpha").token).toBeNull();
  });
});

// A snippet picked in a Space started a chat outside it.
describe("spaceOnScreen", () => {
  const at = (viewingSpaceId: string | null, sidebarTab: "chats" | "library" | "spaces") => {
    useSpaceStore.setState({ viewingSpaceId });
    useUIStore.setState({ sidebarTab });
    useChatStore.setState({ sessions: [{ id: "c1", space_id: "space-1" } as Session], activeSessionId: "c1" });
    return spaceOnScreen();
  };

  it("is the Space whose page is open, over the open chat's", () => {
    expect(at("space-2", "spaces")).toBe("space-2");
  });

  it("is the open chat's Space while the chat is on screen, not behind another page", () => {
    expect(at(null, "chats")).toBe("space-1");
    expect(at(null, "library")).toBeNull();
  });
});

// Transcript hits land after the debounce, under a user who may already have
// arrowed down the title matches. Resetting the highlight to the top then
// made Enter open a different result than the one highlighted a moment ago.
describe("followActive", () => {
  const titles = [
    { kind: "chat", id: "a" },
    { kind: "chat", id: "b" },
    { kind: "space", id: "b" },
  ] as const;

  it("keeps the highlight on the same result when the list grows", () => {
    const grown = [...titles, { kind: "message", id: "m1" }] as const;
    expect(followActive(titles, grown, 2)).toBe(2);
  });

  it("follows the result when it moves", () => {
    const moved = [{ kind: "message", id: "m1" }, ...titles] as const;
    expect(followActive(titles, moved, 1)).toBe(2);
  });

  it("goes back to the top when the result is gone", () => {
    expect(followActive(titles, titles.slice(0, 2), 2)).toBe(0);
    expect(followActive([], titles, 0)).toBe(0);
  });
});

// The Library has no search box of its own, and its matches are listed after
// chats, Spaces and snippets — a query matching many chat titles cut them all.
describe("shareRoom", () => {
  const of = (kind: "chat" | "space" | "library", n: number) =>
    Array.from({ length: n }, (_, i) => ({ kind, id: `${kind}-${i}` }));

  it("keeps a slot for each kind that matched", () => {
    const out = shareRoom([...of("chat", 30), ...of("library", 2)], 12);
    expect(out).toHaveLength(12);
    expect(out.filter((r) => r.kind === "library").map((r) => r.id)).toEqual([
      "library-0",
      "library-1",
    ]);
  });

  it("hands a kind's unused share to the others and keeps the order", () => {
    const out = shareRoom([...of("chat", 5), ...of("space", 1), ...of("library", 5)], 8);
    expect(out.map((r) => r.id)).toEqual([
      "chat-0",
      "chat-1",
      "chat-2",
      "chat-3",
      "space-0",
      "library-0",
      "library-1",
      "library-2",
    ]);
  });

  it("leaves a list that fits untouched", () => {
    const all = [...of("chat", 2), ...of("library", 2)];
    expect(shareRoom(all, 20)).toEqual(all);
  });
});
