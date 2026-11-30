import type { Message, PlanStep, ToolCallRecord } from "@/types";

/** The tool the model keeps its plan with (`src-tauri/src/tools/plan.rs`). */
export const UPDATE_PLAN_TOOL = "update_plan";

/** A reply's latest plan is kept as a record in its tool-call list, under
 *  this name — the backend's `plan` events, saved with the reply so the
 *  checklist above the message box comes back after a restart. One per
 *  reply, replaced as the plan changes. */
export const PLAN_TOOL = "loach_plan";

export function planRecord(steps: PlanStep[]): ToolCallRecord {
  return {
    id: `plan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    server_id: "__builtin__",
    server_name: "Loach",
    tool: PLAN_TOOL,
    arguments: { steps },
    // A string, not null: null marks a call still running, and the end of
    // the reply would "settle" it as interrupted (`settledCall`).
    result: "",
    is_error: false,
  };
}

/** Put `steps` on a reply's tool list, replacing the plan it had. */
export function withPlan(calls: ToolCallRecord[], steps: PlanStep[]): ToolCallRecord[] {
  const i = calls.findIndex((c) => c.tool === PLAN_TOOL);
  if (i < 0) return [...calls, planRecord(steps)];
  const next = [...calls];
  next[i] = { ...next[i]!, arguments: { steps } };
  return next;
}

function isStep(v: unknown): v is PlanStep {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.step === "string" &&
    (s.status === "pending" || s.status === "in_progress" || s.status === "completed")
  );
}

/** The plan in a reply's `tool_calls_json`, or null when it holds none. */
export function planIn(toolCallsJson: string | null | undefined): PlanStep[] | null {
  if (!toolCallsJson?.includes(PLAN_TOOL)) return null;
  try {
    const calls = JSON.parse(toolCallsJson) as ToolCallRecord[];
    const steps = (calls.find((c) => c.tool === PLAN_TOOL)?.arguments as { steps?: unknown } | undefined)
      ?.steps;
    if (!Array.isArray(steps)) return null;
    const valid = steps.filter(isStep);
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

/** How far back the checklist above the message box looks for a plan: a
 *  plan from an exchange longer ago than this belongs to an earlier task. */
const PLAN_LOOKBACK = 6;

/** The reply holding the chat's current plan: the newest among its last
 *  few messages with a plan record — the reply streaming now, or one that
 *  paused and was continued. Returns the message as the store holds it, so
 *  it's a stable store-selector result; it only checks for the record's
 *  name, so it stays cheap while a reply streams. */
export function latestPlanMessage(messages: readonly Message[] | undefined): Message | null {
  if (!messages) return null;
  const stop = Math.max(0, messages.length - PLAN_LOOKBACK);
  for (let i = messages.length - 1; i >= stop; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.tool_calls_json?.includes(PLAN_TOOL)) return m;
  }
  return null;
}
