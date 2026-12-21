/** The tool the model asks the user a question with, partway through a reply
 *  (`src-tauri/src/tools/ask_user.rs`). Its call waits on the user the way
 *  an approval prompt does (`awaiting_approval`), but its card asks the
 *  question, and the answer goes back through `tool_question_respond`. */
export const ASK_USER_TOOL = "ask_user";

/** Whether a call — or the `tool_call` event that starts one — is an
 *  `ask_user` question. */
export function isQuestion(call: { server_id: string; tool: string }): boolean {
  return call.server_id === "__builtin__" && call.tool === ASK_USER_TOOL;
}

/** An `ask_user` call's question and the answers it offers, or null when its
 *  arguments aren't that shape. The backend sends them checked; this only
 *  guards the card against a record edited by hand. */
export function questionOf(args: unknown): { question: string; options: string[] } | null {
  if (!args || typeof args !== "object") return null;
  const { question, options } = args as Record<string, unknown>;
  if (typeof question !== "string" || !question.trim()) return null;
  return {
    question,
    options: Array.isArray(options) ? options.filter((o): o is string => typeof o === "string" && o.trim() !== "") : [],
  };
}
