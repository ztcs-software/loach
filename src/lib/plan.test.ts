// The plan checklist's record on a reply: replaced as it changes, read back
// safely, and found among the chat's last few messages only.

import { describe, expect, it } from "vitest";
import { PLAN_TOOL, latestPlanMessage, planIn, withPlan } from "./plan";
import type { Message, PlanStep, ToolCallRecord } from "@/types";

const steps = (status: PlanStep["status"]): PlanStep[] => [{ step: "Do it", status }];

describe("withPlan", () => {
  it("adds the plan once and then replaces it", () => {
    const other: ToolCallRecord = { id: "c", server_id: "s", server_name: "S", tool: "t", arguments: {}, result: "x", is_error: false };
    const once = withPlan([other], steps("pending"));
    const twice = withPlan(once, steps("completed"));
    expect(twice.filter((c) => c.tool === PLAN_TOOL)).toHaveLength(1);
    expect(twice[0]).toBe(other);
    expect(planIn(JSON.stringify(twice))).toEqual(steps("completed"));
  });
});

describe("planIn", () => {
  it("reads nothing from a reply without a plan, or a broken one", () => {
    expect(planIn(null)).toBeNull();
    expect(planIn("[]")).toBeNull();
    expect(planIn(`[{"tool":"${PLAN_TOOL}","arguments":{"steps":"no"}}]`)).toBeNull();
    expect(planIn(`not json ${PLAN_TOOL}`)).toBeNull();
    // Steps it can't show are left out.
    expect(planIn(`[{"tool":"${PLAN_TOOL}","arguments":{"steps":[{"step":"a","status":"pending"},{"step":"b","status":"odd"}]}}]`)).toEqual([
      { step: "a", status: "pending" },
    ]);
  });
});

describe("latestPlanMessage", () => {
  const msg = (id: string, plan: boolean): Message =>
    ({
      id,
      role: "assistant",
      content: "",
      tool_calls_json: plan ? JSON.stringify(withPlan([], steps("pending"))) : null,
    }) as Message;

  it("finds the newest plan among the last few messages", () => {
    const list = [msg("a", true), msg("b", false), msg("c", true), msg("d", false)];
    expect(latestPlanMessage(list)?.id).toBe("c");
  });

  it("lets a plan from an earlier task go", () => {
    const list = [msg("old", true), ...Array.from({ length: 6 }, (_, i) => msg(`n${i}`, false))];
    expect(latestPlanMessage(list)).toBeNull();
  });
});
