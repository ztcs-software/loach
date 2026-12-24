import { useEffect, useMemo } from "react";
import { isEmbeddingModel } from "@/lib/modelChoice";
import { useModelsStore } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ModelInfo, ProviderConnection } from "@/types";

/** One connection's section in a model picker. */
export interface ProviderModelGroup {
  connection: ProviderConnection;
  models: ModelInfo[];
  /** Whether it answered the last listing; `null` before the first one, and
   *  for a connection not worth asking (OpenAI without a key). */
  up: boolean | null;
  keySet: boolean;
}

/**
 * The installed models of every switched-on connection, one group each in
 * connection order, for a model picker. Embedding models are left out: they
 * can't chat.
 *
 * Read from `modelsStore`, which lists each connection that's worth asking
 * (`isListable`: Ollama, a key, or a server of the user's own — local ones
 * like llama-server or LM Studio take no key). Lists them once the settings
 * and connections load, whenever a connection or key changes, and once more
 * when onboarding finishes, unless that was only just done (`ensureListed`).
 * The store's monotonic refresh id drops a
 * superseded listing on the floor, so two pickers refreshing at once can't
 * land the older list last.
 *
 * The store slices are narrow selectors rather than whole-store
 * subscriptions: those re-render every picker on each keystroke in the
 * Settings textareas.
 */
export function useProviderModels() {
  const connections = useProvidersStore((s) => s.connections);
  const keySet = useProvidersStore((s) => s.keySet);
  const providersHydrated = useProvidersStore((s) => s.hydrated);
  const settingsHydrated = useSettingsStore((s) => s.hydrated);
  const onboardingCompleted = useSettingsStore((s) => s.onboarding_completed);
  const models = useModelsStore((s) => s.models);
  const capabilities = useModelsStore((s) => s.modelCapabilities);
  const reachable = useModelsStore((s) => s.reachable);
  const loading = useModelsStore((s) => s.loading);
  const refresh = useModelsStore((s) => s.refresh);
  const ensureListed = useModelsStore((s) => s.ensureListed);

  // `onboardingCompleted` is a dependency even though it's not an input to the
  // listing: it's the signal that the world may have changed underneath us.
  // Every picker mounts behind the onboarding overlay at boot, so it lists
  // BEFORE the wizard runs — and the wizard is where the user installs Ollama,
  // or has Loach start it for them. Without this the chat header kept offering
  // "Start Ollama" for a daemon onboarding had just started.
  useEffect(() => {
    if (!settingsHydrated || !providersHydrated) return;
    ensureListed();
  }, [settingsHydrated, providersHydrated, ensureListed, onboardingCompleted, connections, keySet]);

  const groups = useMemo<ProviderModelGroup[]>(
    () =>
      connections
        .filter((c) => c.enabled)
        .map((c) => ({
          connection: c,
          models: models.filter(
            (m) => m.provider === c.id && !isEmbeddingModel(m.id, capabilities[m.id] ?? m.capabilities, c.id),
          ),
          up: reachable[c.id] ?? null,
          keySet: !!keySet[c.id],
        })),
    [connections, models, capabilities, reachable, keySet],
  );

  return { groups, loading, refresh };
}

/** What an OpenAI-compatible connection's empty section in a picker says. */
export function emptyConnectionLabel(g: ProviderModelGroup): string {
  // The built-in engine: started on demand, its models downloaded in Loach.
  if (g.connection.kind === "builtin") {
    return g.up === false ? "The built-in engine isn't running" : g.up ? "No chat models downloaded" : "Checking…";
  }
  if (g.up === false) return "Couldn't connect";
  return g.keySet || g.up ? "No chat models" : "Not connected";
}
