// What an import changed on its way in, said to the user after the reload
// that follows it: items left out, MCP servers, connections and routines
// brought back switched off, servers renamed, and connection URLs kept over
// the backup's. Without this it reached only the backend's log, and a success
// line said "Imported 3 MCP servers" while all three came back off.

import { useToastStore } from "@/stores/toastStore";
import type { ImportStats } from "@/types";

/** sessionStorage: it survives the reload, and nothing else. */
const KEY = "loach:import-notice";

/** The notice for `stats`, or null when the import changed nothing. */
export function importNoticeText(stats: ImportStats): string | null {
  const lines: string[] = [];
  const left = stats.left_out;
  if (left > 0) {
    lines.push(
      `${left === 1 ? "1 item in the backup wasn't restored: it's" : `${left} items in the backup weren't restored: they're`} damaged, or the chat, Space or other item ${left === 1 ? "it belongs" : "they belong"} to is missing.`,
    );
  }
  const off = stats.mcp_disabled;
  if (off.length > 0) {
    lines.push(
      `${off.length === 1 ? "1 MCP server was" : `${off.length} MCP servers were`} imported switched off (${off.join(", ")}). Turn ${off.length === 1 ? "it" : "them"} on in Settings → MCP.`,
    );
  }
  if (stats.mcp_renamed.length > 0) {
    lines.push(`Renamed to fit the naming rule: ${stats.mcp_renamed.join(", ")}.`);
  }
  const kept = stats.provider_urls_kept;
  if (kept.length > 0) {
    lines.push(
      `The server address of ${kept.join(", ")} was kept: an API key is stored for ${kept.length === 1 ? "it" : "them"}.`,
    );
  }
  const unfilled = stats.connections_disabled;
  if (unfilled.length > 0) {
    lines.push(
      `${unfilled.join(", ")} came back switched off: the backup leaves out the password and other private parts of ${unfilled.length === 1 ? "its" : "their"} address. Fill ${unfilled.length === 1 ? "it" : "them"} in where it says REDACTED in Settings → Providers, then switch ${unfilled.length === 1 ? "it" : "them"} on.`,
    );
  }
  const routines = stats.routines_disabled;
  if (routines.length > 0) {
    lines.push(
      `${routines.length === 1 ? "1 routine was" : `${routines.length} routines were`} imported switched off (${routines.join(", ")}). Turn ${routines.length === 1 ? "it" : "them"} on in Routines.`,
    );
  }
  return lines.length > 0 ? lines.join(" ") : null;
}

/** Leave `stats`' notice for the page that loads after the reload. */
export function stashImportNotice(stats: ImportStats): void {
  const text = importNoticeText(stats);
  if (!text) return;
  try {
    sessionStorage.setItem(KEY, text);
  } catch {
    /* storage unavailable: nothing to carry */
  }
}

/** Show the notice a pre-reload import left, once. */
export function showImportNotice(): void {
  let text: string | null = null;
  try {
    text = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
  } catch {
    return;
  }
  if (!text) return;
  useToastStore.getState().push({
    kind: "info",
    title: "Imported, with changes",
    body: text,
    durationMs: 60_000,
  });
}
