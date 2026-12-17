import { describe, expect, it } from "vitest";
import type { ToolCallRecord } from "@/types";
import {
  LIVE_TEXT_CHARS,
  USER_CALL_ID,
  delegationNames,
  liveTail,
  nestCalls,
  parseDelegation,
  userDelegationOf,
  withLive,
} from "./delegation";

const call = (id: string, parent?: string): ToolCallRecord => ({
  id,
  server_id: "builtin",
  server_name: "Built-in",
  tool: id,
  arguments: {},
  result: null,
  is_error: false,
  ...(parent ? { parent } : {}),
});

describe("a sub-agent's live text", () => {
  it("grows while it keeps writing, and starts afresh between thinking and writing", () => {
    let live = withLive(undefined, "Let me ", false);
    live = withLive(live, "look.", false);
    expect(live).toEqual({ text: "Let me look.", thinking: false });
    live = withLive(live, "Hmm", true);
    expect(live).toEqual({ text: "Hmm", thinking: true });
  });

  it("keeps only its tail, never half a character", () => {
    const long = withLive(undefined, "x".repeat(LIVE_TEXT_CHARS + 10), false);
    expect(long.text.length).toBe(LIVE_TEXT_CHARS);
    // An emoji straddling the cut: its low half would start the tail.
    const split = withLive(undefined, `a😀${"y".repeat(LIVE_TEXT_CHARS - 1)}`, false);
    expect(split.text).toBe("y".repeat(LIVE_TEXT_CHARS - 1));
  });

  it("shows its last lines when the block is folded", () => {
    expect(liveTail("one\n\ntwo\nthree\n")).toBe("two\nthree");
    expect(liveTail("z".repeat(300))).toBe(`…${"z".repeat(240)}`);
  });
});

describe("/delegate", () => {
  const agents = [{ name: "Code" }, { name: "Code Reader" }, { name: "Writer" }];

  it("takes the longest sub-agent name the text starts with, and the task after it", () => {
    expect(parseDelegation("code reader: find the parser", agents)).toEqual({
      agent: "Code Reader",
      task: "find the parser",
    });
    expect(parseDelegation("Code fix it", agents)).toEqual({ agent: "Code", task: "fix it" });
  });

  it("says what's missing", () => {
    expect(parseDelegation("Coder fix it", agents)).toMatchObject({ error: expect.stringContaining("Writer") });
    expect(parseDelegation("Writer", agents)).toMatchObject({ error: expect.stringContaining("should do") });
    expect(parseDelegation("Writer go", [])).toMatchObject({ error: expect.stringContaining("Sub-agent") });
  });

  // The backend offers two agents of one name as "Reader" and "Reader (2)"
  // (`Delegation::new`). Matched by their own names, the second couldn't be
  // typed, and a third agent really called "Reader (2)" got its task.
  it("goes by the names the model is shown, so agents sharing one can each be reached", () => {
    const named = delegationNames([
      { name: "Reader", created_at: 2 },
      { name: "reader", created_at: 1 },
      { name: "Reader (2)", created_at: 3 },
      { name: "Writer", created_at: 4 },
    ]);
    expect(named.map((n) => n.name)).toEqual(["reader", "Reader (2)", "Reader (2) (2)", "Writer"]);
    expect(named[1]!.agent.created_at).toBe(2);
    expect(parseDelegation("Reader (2) find the parser", named)).toEqual({
      agent: "Reader (2)",
      task: "find the parser",
    });
  });

  it("is run again when its reply is regenerated", () => {
    const started = {
      ...call(USER_CALL_ID),
      tool: "delegate",
      arguments: { agent: "Writer", task: "tighten this" },
    };
    expect(userDelegationOf([started, call("call_0_0")])).toEqual({ agent: "Writer", task: "tighten this" });
    expect(userDelegationOf([{ ...call("call_0_0"), tool: "delegate", arguments: started.arguments }])).toBeNull();
  });
});

describe("a reply's tool calls", () => {
  it("nest a sub-agent's under the delegate call it worked for", () => {
    const { top, children } = nestCalls([
      call("call_0_0"),
      call("call_1_0", "call_0_0"),
      call("call_2_0", "call_0_0"),
      call("call_3_0", "gone"),
    ]);
    expect(top.map((c) => c.id)).toEqual(["call_0_0", "call_3_0"]);
    expect(children.get("call_0_0")?.map((c) => c.id)).toEqual(["call_1_0", "call_2_0"]);
  });
});
