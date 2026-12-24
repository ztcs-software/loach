import type { HistoryToolCall, Message, ToolCallRecord } from "@/types";
import { cutText } from "./files";
import { NOTICE_TOOL, PAUSED_TOOL } from "./notices";
import { PLAN_TOOL } from "./plan";

/**
 * Earlier replies' tool calls and results, sent back with them.
 *
 * Without them the model remembered only what it had said about its tools'
 * results, never the results: asked a follow-up, it ran the same tools again
 * or guessed — and a reply paused at the round limit couldn't pick up where
 * it stopped. So each reply's calls go back with it, capped: the latest
 * reply's results nearly whole, older ones cut short, and the oldest not at
 * all — dropped a few at a time, as a local model reads everything after a
 * change again. The backend sends them as tool turns, or as text when a request
 * offers no tools (`src-tauri/src/agent/history.rs`), and trims older ones
 * further to fit the model's context window.
 */

/** What a stored tool result keeps. The model never saw more than 32 KB of
 *  one (`MAX_TOOL_RESULT_BYTES`); kept whole, an MCP result could hold
 *  256 KB of the chat's row and go through every send. */
export const STORED_RESULT_CHARS = 32 * 1024;
/** What the latest reply that used tools sends back of each result. */
export const LATEST_RESULT_CHARS = 8000;
/** What an earlier one sends back of each. */
export const OLDER_RESULT_CHARS = 600;
/** How many replies that used tools send them back, newest first. Up to
 *  twice as many, less one, before the older ones are dropped together: one
 *  dropped per turn changed the conversation far back on every turn. */
export const REPLAYED_REPLIES = 4;
/** Calls one reply sends back at most — the last ones it made. */
const CALLS_PER_REPLY = 24;
/** A string in a call's arguments past this is cut: a `write_file`'s whole
 *  file needn't go back with every later message. */
const ARGUMENT_STRING_CHARS = 400;

/** Records Loach adds to a reply's tool list that the model never called.
 *  `library_sources` and `web_fetch` are spelled out rather than imported:
 *  `lib/sources.ts` pulls in stores, and this runs inside the context bar's
 *  estimate. (`toolReplay.test.ts` checks the names still agree.) */
export const NOT_MODEL_CALLS: ReadonlySet<string> = new Set([
  NOTICE_TOOL,
  PAUSED_TOOL,
  PLAN_TOOL,
  "library_sources",
  "web_fetch",
  "(unknown)",
]);

/** A call the model made, with a result to send back. Not a sub-agent's
 *  (`via`): keeping its exploring out of the conversation is the point of
 *  delegating, and its answer goes back as the `delegate` call's result. */
export function isModelToolCall(c: ToolCallRecord): boolean {
  return !NOT_MODEL_CALLS.has(c.tool) && typeof c.result === "string" && !c.via;
}

/** `text` cut to `max` characters, saying how much was left out. Never
 *  through an emoji (`cutText`): half of one fails the IPC that sends it,
 *  and a reply's calls go back with every later message in the chat. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = cutText(text, max);
  return `${kept}\n[… ${text.length - kept.length} more characters not kept]`;
}

/** Arguments with long strings cut, keeping their shape — Ollama wants an
 *  object back where the model sent one. */
function shrinkArguments(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return shorten(v, ARGUMENT_STRING_CHARS);
  if (depth > 4 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => shrinkArguments(x, depth + 1));
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shrinkArguments(x, depth + 1)]),
  );
}

function callsOf(m: Message): ToolCallRecord[] {
  if (m.role !== "assistant" || !m.tool_calls_json) return [];
  try {
    const calls = JSON.parse(m.tool_calls_json) as ToolCallRecord[];
    return Array.isArray(calls) ? calls.filter(isModelToolCall) : [];
  } catch {
    return [];
  }
}

/** A replayed call's id: the message's place, then the call's, as nine
 *  letters and digits — the only shape Mistral's API (and servers that
 *  follow it) takes a tool call id in. */
function replayId(message: number, call: number): string {
  return `h${message.toString(36).padStart(6, "0")}${call.toString(36).padStart(2, "0")}`;
}

/** The tool calls each of `messages` sends back, by message id: the newest
 *  replies that made any ({@link REPLAYED_REPLIES}), the newest of all with
 *  {@link LATEST_RESULT_CHARS} of each result, the rest with
 *  {@link OLDER_RESULT_CHARS}. Ids are unique across the request. */
export function replayToolCalls(messages: readonly Message[]): Map<string, HistoryToolCall[]> {
  const out = new Map<string, HistoryToolCall[]>();
  const used = messages.map((m, i) => ({ m, i, calls: callsOf(m).slice(-CALLS_PER_REPLY) })).filter((u) => u.calls.length > 0);
  const dropped = Math.max(0, Math.floor(used.length / REPLAYED_REPLIES) - 1) * REPLAYED_REPLIES;
  for (const { m, i, calls } of used.slice(dropped).reverse()) {
    const max = out.size === 0 ? LATEST_RESULT_CHARS : OLDER_RESULT_CHARS;
    out.set(
      m.id,
      calls.map((c, j) => ({
        id: replayId(i, j),
        name: c.tool,
        arguments: shrinkArguments(c.arguments ?? {}),
        result: shorten(c.result ?? "", max),
      })),
    );
  }
  return out;
}

/** Characters the replayed calls add to a request, for the context bar. */
export function replayedChars(messages: readonly Message[]): number {
  let chars = 0;
  for (const calls of replayToolCalls(messages).values()) {
    for (const c of calls) chars += c.name.length + JSON.stringify(c.arguments).length + c.result.length;
  }
  return chars;
}
