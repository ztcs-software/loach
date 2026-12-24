// Earlier replies' tool calls go back with them: the newest replies only,
// the latest with more of each result, Loach's own records never.

import { describe, expect, it } from "vitest";
import {
  LATEST_RESULT_CHARS,
  NOT_MODEL_CALLS,
  OLDER_RESULT_CHARS,
  REPLAYED_REPLIES,
  replayToolCalls,
  shorten,
} from "./toolReplay";
import { SOURCES_TOOL } from "./sources";
import { buildFetchToolRecords } from "./webFetch";
import type { Message, ToolCallRecord } from "@/types";

const call = (tool: string, result: string | null, args: unknown = {}): ToolCallRecord => ({
  id: `c_${tool}`,
  server_id: "s",
  server_name: "S",
  tool,
  arguments: args,
  result,
  is_error: false,
});

let n = 0;
const msg = (role: "user" | "assistant", calls: ToolCallRecord[] = []): Message =>
  ({
    id: `m${n++}`,
    session_id: "s",
    role,
    content: role === "user" ? "q" : "a",
    tool_calls_json: calls.length ? JSON.stringify(calls) : null,
    created_at: n,
  }) as Message;

describe("replayToolCalls", () => {
  it("sends the newest replies' calls, the latest with more of each result", () => {
    const big = "r".repeat(20_000);
    const msgs = [
      msg("user"),
      msg("assistant", [call("old", big)]),
      msg("user"),
      msg("assistant", [call("new", big)]),
      msg("user"),
    ];
    const out = replayToolCalls(msgs);
    const latest = out.get(msgs[3]!.id)!;
    const older = out.get(msgs[1]!.id)!;
    expect(latest[0]!.result.startsWith("r".repeat(LATEST_RESULT_CHARS))).toBe(true);
    expect(latest[0]!.result.length).toBeLessThan(LATEST_RESULT_CHARS + 60);
    expect(older[0]!.result.length).toBeLessThan(OLDER_RESULT_CHARS + 60);
    // Unique across the request: the message's place, then the call's.
    expect(latest[0]!.id).toBe("h00000300");
    expect(older[0]!.id).toBe("h00000100");
  });

  // Mistral's API answers 400 to a tool call id that isn't nine letters and
  // digits, and a reply's calls go back with every later message: one tool
  // use ended the chat there.
  it("gives each call an id of nine letters and digits", () => {
    const calls = Array.from({ length: 24 }, (_, j) => call(`t${j}`, "x"));
    const msgs = [...Array.from({ length: 40 }, () => msg("user")), msg("assistant", calls)];
    const ids = replayToolCalls(msgs).get(msgs.at(-1)!.id)!.map((c) => c.id);
    expect(ids.every((id) => /^[a-zA-Z0-9]{9}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(24);
  });

  // Half an emoji fails the IPC's JSON decode, and with it the send — and
  // every send after it, since a failed reply never pushes this one out.
  it("cuts a result or an argument beside an emoji, never through it", () => {
    const straddling = (at: number) => `${"x".repeat(at - 1)}😀${"y".repeat(50)}`;
    const msgs = [
      msg("assistant", [call("old", straddling(OLDER_RESULT_CHARS), { content: straddling(400) })]),
      msg("assistant", [call("new", straddling(LATEST_RESULT_CHARS))]),
    ];
    const sent = [...replayToolCalls(msgs).values()].flat();
    const texts = sent.flatMap((c) => [c.result, ...Object.values(c.arguments as Record<string, string>)]);
    expect(texts).toHaveLength(3);
    // `encodeURIComponent` throws on a lone surrogate.
    expect(() => texts.forEach((t) => encodeURIComponent(t))).not.toThrow();
    expect(texts.join("")).not.toContain("😀");
  });

  // Dropping one with every new reply changed the conversation at a point
  // that far back each turn, and a local model read all of it again.
  it("drops the oldest replies' calls a few at a time", () => {
    const msgs = Array.from({ length: 3 * REPLAYED_REPLIES }, () => msg("assistant", [call("t", "x")]));
    const sent = msgs.map((_, i) => replayToolCalls(msgs.slice(0, i + 1)));
    // Up to seven replies: all of them. The eighth drops the first four.
    expect(sent.map((s) => s.size)).toEqual([1, 2, 3, 4, 5, 6, 7, 4, 5, 6, 7, 4]);
    expect(sent.at(-1)!.has(msgs.at(-1)!.id)).toBe(true);
    expect(sent.at(-1)!.has(msgs[7]!.id)).toBe(false);
  });

  it("leaves out Loach's own records and calls without a result", () => {
    const msgs = [
      msg("assistant", [
        call("loach_notice", "MCP down"),
        call("library_sources", "2 sources"),
        call("web_fetch", "Fetched"),
        call("loach_plan", null),
        call("loach_paused", null),
        call("pending", null),
        call("calculate", "4"),
      ]),
    ];
    expect(replayToolCalls(msgs).get(msgs[0]!.id)!.map((c) => c.name)).toEqual(["calculate"]);
  });

  it("sends back a delegation's answer but not the sub-agent's own calls", () => {
    const msgs = [
      msg("assistant", [
        call("delegate", "The parser is in src/parse.rs.", { agent: "Explorer", task: "find the parser" }),
        { ...call("read_file", "fn parse() {}"), via: "Explorer" },
      ]),
    ];
    expect(replayToolCalls(msgs).get(msgs[0]!.id)!.map((c) => c.name)).toEqual(["delegate"]);
  });

  it("cuts long strings in the arguments, keeping their shape", () => {
    const msgs = [msg("assistant", [call("write_file", "ok", { path: "a.txt", content: "z".repeat(5000) })])];
    const args = replayToolCalls(msgs).get(msgs[0]!.id)![0]!.arguments as { path: string; content: string };
    expect(args.path).toBe("a.txt");
    expect(args.content.length).toBeLessThan(500);
  });

  it("names Loach's records as the code that writes them does", () => {
    expect(NOT_MODEL_CALLS.has(SOURCES_TOOL)).toBe(true);
    const fetched = buildFetchToolRecords([{ ok: false, url: "https://x", error: "no" }]);
    expect(NOT_MODEL_CALLS.has(fetched[0]!.tool)).toBe(true);
  });
});

describe("shorten", () => {
  it("leaves short text alone and says how much it cut", () => {
    expect(shorten("abc", 5)).toBe("abc");
    expect(shorten("abcdefgh", 3)).toBe("abc\n[… 5 more characters not kept]");
  });

  it("stops before an emoji the cut would split", () => {
    expect(shorten("ab😀cd", 3)).toBe("ab\n[… 4 more characters not kept]");
  });
});
