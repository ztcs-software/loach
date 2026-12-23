/** Argument names that say what a call was about, most telling first: a file
 *  search is known by its pattern rather than the folder it looked in. MCP
 *  servers mostly use the same ones. */
const TARGET_KEYS = ["query", "url", "pattern", "path", "script", "skill", "expression", "name"];

/** Past this a target is cut. */
const MAX_LENGTH = 80;

/** What a tool call was about, to show beside the tool's name: its search,
 *  link, file, script or skill, on one line. Null when its arguments name
 *  none. A long path loses its start, so the file's name stays. */
export function toolTarget(args: unknown): string | null {
  let value = args;
  if (typeof value === "string") {
    // Some models send the arguments as text.
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const text = (key: string) => {
    const v = (value as Record<string, unknown>)[key];
    return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  };
  const from = text("from");
  const to = text("to");
  if (from && to) return `${cutStart(from)} → ${cutStart(to)}`;
  const key = TARGET_KEYS.find(text);
  if (!key) return null;
  if (key === "path" || key === "script") return cutStart(text(key));
  const target = key === "url" ? text(key).replace(/^https?:\/\//i, "") : text(key);
  return target.length > MAX_LENGTH ? `${target.slice(0, MAX_LENGTH - 1)}…` : target;
}

function cutStart(path: string): string {
  return path.length > MAX_LENGTH ? `…${path.slice(1 - MAX_LENGTH)}` : path;
}
