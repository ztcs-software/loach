import type { Agent, ToolCallRecord, UserDelegation } from "@/types";

/** The id of a delegation the user started (`delegate::USER_CALL_ID`). */
export const USER_CALL_ID = "call_user";

/** The delegation the user started in a reply — its first tool call — to
 *  run again when it's regenerated; null when the model answered alone. */
export function userDelegationOf(calls: readonly ToolCallRecord[]): UserDelegation | null {
  const call = calls.find((c) => c.id === USER_CALL_ID && c.tool === "delegate");
  const args = call?.arguments as { agent?: unknown; task?: unknown } | undefined;
  return typeof args?.agent === "string" && typeof args.task === "string"
    ? { agent: args.agent, task: args.task }
    : null;
}

/** The names `delegate` offers `subAgents` under, as the backend makes them
 *  (`Delegation::new`): each its own, or with " (2)", " (3)"… when one
 *  before it — by name, then by age, as the backend lists them — has that
 *  name already. `/delegate` matches these, so two agents of one name can
 *  both be reached, and by the names the model is shown. */
export function delegationNames<A extends Pick<Agent, "name" | "created_at">>(
  subAgents: readonly A[],
): { agent: A; name: string }[] {
  // SQLite's NOCASE, which the list is ordered by, folds ASCII only.
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const ordered = [...subAgents].sort((a, b) => {
    const [x, y] = [fold(a.name), fold(b.name)];
    return x < y ? -1 : x > y ? 1 : a.created_at - b.created_at;
  });
  const taken = new Set<string>();
  return ordered.map((agent) => {
    const own = agent.name.trim();
    let name = own;
    for (let n = 2; taken.has(fold(name)); n++) name = `${own} (${n})`;
    taken.add(fold(name));
    return { agent, name };
  });
}

/** `/delegate <agent> <task>`: the sub-agent whose name the text starts with
 *  — the longest such name, so "Code Reader" wins over "Code" — and the task
 *  after it (a colon after the name is fine). An error to show otherwise. */
export function parseDelegation(
  rest: string,
  subAgents: readonly Pick<Agent, "name">[],
): UserDelegation | { error: string } {
  const text = rest.trim();
  const names = subAgents.map((a) => a.name.trim()).filter(Boolean);
  if (names.length === 0) {
    return {
      error:
        "None of your agents is a sub-agent yet. Switch on Sub-agent in an agent's editor (Agents & Skills → Agents).",
    };
  }
  const lower = text.toLowerCase();
  const name = names
    .filter((n) => lower.startsWith(n.toLowerCase()) && /^(\s|:|$)/.test(text.slice(n.length)))
    .sort((a, b) => b.length - a.length)[0];
  if (!name) return { error: `Start with a sub-agent's name: ${names.join(", ")}.` };
  const task = text.slice(name.length).replace(/^\s*:?\s*/, "");
  if (!task) return { error: `Say what ${name} should do: /delegate ${name} <task>` };
  return { agent: name, task };
}

/** Most of a sub-agent's live text a `delegate` card keeps: the tail. */
export const LIVE_TEXT_CHARS = 2000;

type Live = NonNullable<ToolCallRecord["live"]>;

/** `live` with `delta` added — started afresh when the sub-agent switches
 *  between thinking and writing — and cut to its last `LIVE_TEXT_CHARS`,
 *  never mid-character: a lone surrogate fails the IPC that saves it. */
export function withLive(live: Live | undefined, delta: string, thinking: boolean): Live {
  let text = (live && live.thinking === thinking ? live.text : "") + delta;
  if (text.length > LIVE_TEXT_CHARS) {
    text = text.slice(-LIVE_TEXT_CHARS);
    const first = text.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) text = text.slice(1);
  }
  return { text, thinking };
}

/** A reply's calls as its tool block shows them: its own, and under each
 *  `delegate` call the calls its sub-agent made (`parent`). A call whose
 *  parent isn't among them stays at the top. */
export function nestCalls(calls: readonly ToolCallRecord[]): {
  top: ToolCallRecord[];
  children: Map<string, ToolCallRecord[]>;
} {
  const ids = new Set(calls.map((c) => c.id));
  const top: ToolCallRecord[] = [];
  const children = new Map<string, ToolCallRecord[]>();
  for (const c of calls) {
    if (c.parent && ids.has(c.parent) && c.parent !== c.id) {
      children.set(c.parent, [...(children.get(c.parent) ?? []), c]);
    } else {
      top.push(c);
    }
  }
  return { top, children };
}

/** The last couple of lines of a sub-agent's live text, for the collapsed
 *  tool block. */
export function liveTail(text: string, lines = 2, chars = 240): string {
  const tail = text.trimEnd().split("\n").filter((l) => l.trim()).slice(-lines).join("\n");
  return tail.length > chars ? `…${tail.slice(-chars)}` : tail;
}
