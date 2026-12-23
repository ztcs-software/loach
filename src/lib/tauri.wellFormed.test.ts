// Pasted text can hold half of a cut emoji, a lone surrogate. The IPC's JSON
// decode refuses it, so a message with one could never be sent.

import { describe, expect, it } from "vitest";
import { wellFormed } from "./tauri";

describe("wellFormed", () => {
  it("replaces half an emoji anywhere in the arguments", () => {
    expect(wellFormed({ req: { messages: [{ content: "a\ud83d b" }], n: 1 }, id: null })).toEqual({
      req: { messages: [{ content: "a\ufffd b" }], n: 1 },
      id: null,
    });
  });

  it("hands back what has none as it is", () => {
    const bytes = new Uint8Array([1, 2]);
    const args = { text: "whole 😀", bytes, list: ["x"], none: undefined };
    expect(wellFormed(args)).toBe(args);
  });
});
