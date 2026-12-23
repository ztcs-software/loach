// One damaged tool record in a restored backup threw while its reply
// rendered, and the chat couldn't be opened again.

import { describe, expect, it } from "vitest";
import { parseToolCalls } from "./Message";

describe("parseToolCalls", () => {
  it("leaves out only the records the cards can't show", () => {
    const good = { id: "1", server_id: "s", server_name: "S", tool: "s__find", arguments: {}, result: "ok", is_error: false };
    const running = { ...good, id: "2", result: null };
    const stored = [null, 7, "x", {}, { tool: 5 }, good, { ...good, result: { text: "ok" } }, running];
    expect(parseToolCalls(JSON.stringify(stored))).toEqual([good, running]);
  });

  it("takes anything but a list as none", () => {
    for (const json of [null, "", "null", "{}", '"[]"', "["]) expect(parseToolCalls(json)).toEqual([]);
  });
});
