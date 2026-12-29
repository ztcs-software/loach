import { create } from "zustand";
import { ANTHROPIC_DEFAULT_MODELS, anthropicOptions } from "@/lib/anthropic";
import { logger } from "@/lib/logger";
import { rankChatModels } from "@/lib/modelChoice";
import { OPENAI_BASE_URL, presetOf } from "@/lib/providerPresets";
import {
  providerClearKey,
  providerDelete,
  providerSave,
  providerSetKey,
  providersKeyStatus,
  providersList,
} from "@/lib/tauri";
import {
  ANTHROPIC_ID,
  ENGINE_ID,
  DEFAULT_OLLAMA_BASE_URL,
  OLLAMA_ID,
  type ModelInfo,
  type ProviderConnection,
  type ProviderId,
  type ProviderInput,
  type ProviderKind,
} from "@/types";

/**
 * The provider registry as the renderer sees it: the named connections
 * (Settings → Providers) and which of them have an API key stored. The model
 * lists and whether each connection answers live in `modelsStore`, which
 * lists them per connection.
 */
interface ProvidersState {
  /** In the order the pickers show them: Ollama first, then as added. */
  connections: ProviderConnection[];
  /** Whether each connection that takes a key has one stored, by id. */
  keySet: Record<string, boolean>;
  hydrated: boolean;
  hydrate: () => Promise<void>;
  /** Ask the OS keyring which connections have a key (`keySet`). Kept out of
   *  `hydrate`: the read can sit behind an OS prompt — the macOS Keychain
   *  asks again after an update — or a slow Secret Service, and only the
   *  model listing and the Providers tab need the answer. */
  hydrateKeys: () => Promise<void>;
  /** Add (no `id`) or save a connection. Resolves with the stored row. */
  save: (input: ProviderInput) => Promise<ProviderConnection>;
  remove: (id: ProviderId) => Promise<void>;
  setKey: (id: ProviderId, key: string) => Promise<void>;
  clearKey: (id: ProviderId) => Promise<void>;
}

export const useProvidersStore = create<ProvidersState>((set, get) => ({
  connections: [],
  keySet: {},
  hydrated: false,

  hydrate: async () => {
    try {
      set({ connections: await providersList(), hydrated: true });
    } catch (e) {
      logger.error("provider connections hydrate failed", e);
      set({ hydrated: true });
    }
  },

  hydrateKeys: async () => {
    // A keyring that can't be read counts as no key stored.
    const keySet = await providersKeyStatus().catch(() => ({}));
    set({ keySet });
  },

  save: async (input) => {
    const saved = await providerSave(input);
    const before = get().connections.find((c) => c.id === saved.id);
    // The backend removes the key of a connection moved to another server.
    if (before && !sameServer(before.base_url, saved.base_url)) {
      set({ keySet: { ...get().keySet, [saved.id]: false } });
    }
    const rest = get().connections.filter((c) => c.id !== saved.id);
    // In place when it was there; a new one goes last, as the backend orders it.
    const at = get().connections.findIndex((c) => c.id === saved.id);
    set({ connections: at < 0 ? [...rest, saved] : [...rest.slice(0, at), saved, ...rest.slice(at)] });
    return saved;
  },

  remove: async (id) => {
    await providerDelete(id);
    const { [id]: _gone, ...keySet } = get().keySet;
    set({ connections: get().connections.filter((c) => c.id !== id), keySet });
  },

  setKey: async (id, key) => {
    await providerSetKey(id, key);
    set({ keySet: { ...get().keySet, [id]: true } });
  },

  clearKey: async (id) => {
    await providerClearKey(id);
    set({ keySet: { ...get().keySet, [id]: false } });
  },
}));

/** Whether two base URLs reach the same server: scheme, host and port. A
 *  connection's key stays with its server, so saving another server's URL
 *  removes it (`same_server` in `commands.rs` asks the same). */
export function sameServer(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** The connection `id` names, if it exists. */
export function connectionOf(id: ProviderId | null | undefined): ProviderConnection | undefined {
  return id ? useProvidersStore.getState().connections.find((c) => c.id === id) : undefined;
}

/** How `id` is talked to. One that isn't loaded (yet, or any more) reads as
 *  Ollama, Loach Engine or Anthropic only under their own ids — a
 *  singleton's id never changes. */
export function kindOf(id: ProviderId | null | undefined, connections?: ProviderConnection[]): ProviderKind {
  const c = (connections ?? useProvidersStore.getState().connections).find((x) => x.id === id);
  if (c) return c.kind;
  return id === OLLAMA_ID ? "ollama" : id === ENGINE_ID ? "engine" : id === ANTHROPIC_ID ? "anthropic" : "openai";
}

/** Whether models of this kind run on this machine, in its VRAM:
 *  Loach Engine and Ollama. Their models have details Loach reads (capabilities,
 *  context maximum), load and unload, and are all Private Chat accepts. */
export function isLocalKind(kind: ProviderKind): boolean {
  return kind === "engine" || kind === "ollama";
}

/** {@link isLocalKind} of the connection `id` names. */
export function isLocalProvider(id: ProviderId | null | undefined, connections?: ProviderConnection[]): boolean {
  return !!id && isLocalKind(kindOf(id, connections));
}

/** An Ollama cloud model (`gpt-oss:120b-cloud`, `glm-4.6:cloud`): listed
 *  beside the installed ones, but Ollama runs it on ollama.com. */
export function isCloudModel(id: string): boolean {
  return /:(?:.+-)?cloud$/i.test(id);
}

/** The name to show for `id`: the connection's own, else the id itself (a
 *  connection that was removed). */
export function labelOf(id: ProviderId | null | undefined, connections?: ProviderConnection[]): string {
  if (!id) return "";
  const c = (connections ?? useProvidersStore.getState().connections).find((x) => x.id === id);
  return c?.name ?? (id === OLLAMA_ID ? "Ollama" : id === ENGINE_ID ? "Loach Engine" : id === ANTHROPIC_ID ? "Anthropic" : id);
}

/** {@link labelOf} wherever a model is picked, grouped or tagged by where it
 *  comes from: a local connection's own name, "Cloud & API (OpenAI)" for any
 *  other. A message about one connection names it plainly. */
export function pickerLabel(id: ProviderId | null | undefined, connections?: ProviderConnection[]): string {
  const name = labelOf(id, connections);
  return !id || isLocalProvider(id, connections) ? name : `Cloud & API (${name})`;
}

/** Where models come from, as the Models page and its "Add model" group the
 *  connections. */
export type ModelSource = "engine" | "ollama" | "api";

export function sourceOf(kind: ProviderKind): ModelSource {
  return kind === "engine" || kind === "ollama" ? kind : "api";
}

/** Where a model of connection `id` comes from: "Loach Engine", "Ollama", or
 *  any other by its connection's name, "Cloud & API (OpenAI)". */
export function sourceLabel(id: ProviderId, connections?: ProviderConnection[]): string {
  const source = sourceOf(kindOf(id, connections));
  return source === "engine" ? "Loach Engine" : source === "ollama" ? "Ollama" : pickerLabel(id, connections);
}

/** The model a chat on connection `id` starts on when nothing else names
 *  one: its preset's first recommendation the connection lists (Anthropic's
 *  current Opus, for Anthropic), else its first plausible chat model
 *  (`rankChatModels`). */
export function suggestedModelFor(
  id: ProviderId,
  models: readonly ModelInfo[],
  connections?: ProviderConnection[],
): string | undefined {
  return rankedModels(id, models, connections)[0]?.id;
}

/** Connection `id`'s models: its preset's recommendations first, those that
 *  look like they can't chat last (`rankChatModels`). */
export function rankedModels(
  id: ProviderId,
  models: readonly ModelInfo[],
  connections?: ProviderConnection[],
): ModelInfo[] {
  const c = (connections ?? useProvidersStore.getState().connections).find((x) => x.id === id);
  const listed = models.filter((m) => m.provider === id);
  const hints = c?.kind === "anthropic" ? ANTHROPIC_DEFAULT_MODELS : presetOf(c)?.default_models;
  return rankChatModels(listed, hints);
}

/** The Ollama connection's server — what every Ollama-only call (pull,
 *  preload, start, …) goes to. Its default until the connections load. */
export function ollamaBaseUrl(): string {
  return connectionOf(OLLAMA_ID)?.base_url ?? DEFAULT_OLLAMA_BASE_URL;
}

/** {@link ollamaBaseUrl} for a component: re-renders when it changes. */
export function useOllamaBaseUrl(): string {
  return useProvidersStore(
    (s) => s.connections.find((c) => c.id === OLLAMA_ID)?.base_url ?? DEFAULT_OLLAMA_BASE_URL,
  );
}

/** Whether to ask `c` for its models: switched on, and either a local kind,
 *  or holding a key, or a server that takes none: local servers (llama-server,
 *  LM Studio, vLLM) don't, while a hosted one without a key can only answer
 *  401. Hosted means a preset that needs a key (OpenAI, Gemini, OpenRouter)
 *  still on that preset's URL; anything else is judged by its URL, where only
 *  OpenAI's own needs a key (1.8's rule). Anthropic: with a key, or with this
 *  computer's sign-in. */
export function isListable(c: ProviderConnection, keySet: Record<string, boolean>): boolean {
  if (!c.enabled) return false;
  if (c.kind === "anthropic") return !!keySet[c.id] || anthropicOptions(c).machine_auth;
  // Loach Engine's row exists only while an engine is installed;
  // listing starts it if it's stopped.
  if (isLocalKind(c.kind) || keySet[c.id]) return true;
  const url = c.base_url.trim().replace(/\/+$/, "");
  const preset = presetOf(c);
  const hosted = preset?.needs_key && url === preset.base_url.replace(/\/+$/, "");
  return !hosted && url !== OPENAI_BASE_URL;
}
