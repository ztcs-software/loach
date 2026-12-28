// Helpers for picking a model, all pure so they can be unit-tested without a
// Tauri runtime:
//
//   1. Ranking a remote provider's model list, so the "default model" picker
//      pre-selects something chat-shaped rather than whatever the endpoint
//      happened to return first (`/v1/models` on api.openai.com is not sorted
//      in any useful order, and its first entry is routinely an embedding or
//      audio model).
//   2. Comparing a typed Ollama tag with the ones being pulled or installed.

import { OLLAMA_ID, type ModelInfo, type ProviderId } from "@/types";

const BYTES_PER_GB = 1024 ** 3;

/** Model ids that are served by an OpenAI-compatible `/v1/models` listing but
 *  aren't chat models. Matched case-insensitively against the id. Kept narrow
 *  on purpose: a false positive demotes a model the user may actually want,
 *  and the list is a ranking hint, not a filter — nothing is ever hidden. */
const NON_CHAT_PATTERN =
  /(embed|whisper|tts|text-to-speech|speech|transcrib|audio|dall-?e|moderation|rerank|guard|^clip|image|lyria|veo|robotics|genie|-live\b)/i;

/**
 * Sort a provider's models so the most plausible chat model comes first,
 * preserving the endpoint's own order within each group. Nothing is removed —
 * a self-hosted proxy may serve exactly one model whose name trips the
 * pattern, and hiding it would leave the picker empty.
 *
 * `preferred` (a preset's `default_models`) goes first, in its own order,
 * for the ids the endpoint lists. A listed id is compared without a leading
 * `models/`: whether Gemini's `/models` lists its ids that way is
 * undocumented (spike S5 hasn't run).
 */
export function rankChatModels(models: ModelInfo[], preferred: readonly string[] = []): ModelInfo[] {
  const hinted: ModelInfo[] = [];
  for (const id of preferred) {
    const hit = models.find((m) => m.id.replace(/^models\//, "") === id);
    if (hit && !hinted.includes(hit)) hinted.push(hit);
  }
  const chat: ModelInfo[] = [];
  const rest: ModelInfo[] = [];
  for (const m of models) {
    if (hinted.includes(m)) continue;
    (NON_CHAT_PATTERN.test(m.id) ? rest : chat).push(m);
  }
  return [...hinted, ...chat, ...rest];
}

/** An embedding-only model (EmbeddingGemma, nomic-embed-text, …), which
 *  can't chat: its capabilities say "embedding" — or, from Ollama's
 *  `/api/show`, lack "completion" — or, before they're known (or when they
 *  came back empty), its name says so (`bge-m3`, which the Library offers,
 *  and `all-minilm` don't say "embed"). The built-in engine's never list
 *  "completion": they say what else a model can do. */
export function isEmbeddingModel(id: string, capabilities: string[] | undefined, provider: ProviderId = OLLAMA_ID): boolean {
  if (capabilities?.includes("embedding")) return true;
  if (capabilities && capabilities.length > 0) return provider === OLLAMA_ID && !capabilities.includes("completion");
  return /embed|\bbge-|minilm/i.test(id);
}

/** Whether "Use most recent" has no model to start a new chat on: no model
 *  recorded yet, or one on a connection that's gone or switched off. A pin
 *  ("provider:" / "model:") is a default of its own. */
export function needsDefaultModel(
  choice: string,
  recentProvider: ProviderId,
  recentModel: string,
  connections: readonly { id: ProviderId; enabled: boolean }[],
): boolean {
  if (decodeModelChoice(choice).kind !== "recent") return false;
  return !recentModel || !connections.some((c) => c.id === recentProvider && c.enabled);
}

/** An Ollama tag as the daemon lists it: a bare name means its `:latest`, so
 *  `llama3` and `llama3:latest` compare equal — one is already installed, or
 *  already downloading, when the other is. Only the last path segment counts:
 *  a registry host's `:port` isn't a tag. */
/** A well-formed connection id, as `registry::is_valid_id` checks it: it sits
 *  inside `model:<id>:<model>` and `<id>/<model>`, so no `:` or `/`. */
export function isProviderId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(id);
}

/** The default-model setting (Settings → Chats) decoded: "recent",
 *  "provider:<id>" or "model:<provider>:<id>", where the provider is any
 *  connection's id. One decoder for the picker that writes it and the new
 *  chat that reads it, which each had a copy; `preload.rs` mirrors it. */
export function decodeModelChoice(
  choice: string,
):
  | { kind: "recent" }
  | { kind: "provider"; provider: ProviderId }
  | { kind: "model"; provider: ProviderId; model: string } {
  if (choice.startsWith("model:")) {
    const rest = choice.slice("model:".length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const p = rest.slice(0, sep);
      const m = rest.slice(sep + 1);
      if (isProviderId(p) && m) {
        return { kind: "model", provider: p, model: m };
      }
    }
  }
  if (choice.startsWith("provider:")) {
    const p = choice.slice("provider:".length);
    if (isProviderId(p)) {
      return { kind: "provider", provider: p };
    }
  }
  return { kind: "recent" };
}

export function fullOllamaTag(tag: string): string {
  const t = tag.trim();
  return t.slice(t.lastIndexOf("/") + 1).includes(":") ? t : `${t}:latest`;
}

/** Format a GB figure for display: one decimal under 10 GB, whole numbers
 *  above. */
export function formatGb(gb: number): string {
  return gb < 10 ? `${gb.toFixed(1)} GB` : `${Math.round(gb)} GB`;
}

/** Bytes → GB for display of a host figure (RAM, free disk). */
export function bytesToGb(bytes: number): number {
  return bytes / BYTES_PER_GB;
}
