// Model settings: a model's own system prompt and parameters, stored in Loach
// per connection and model (the `model_settings` table), for every kind of
// connection. They replace 1.8's Modelfile "Save as" and the per-model
// Thinking default it kept in localStorage. The send layers them between the
// provider's own defaults and the Space's (`chatStore.layerParams`).

import type { GenerationParams, ModelSettings, ProviderId, ProviderKind } from "@/types";

/** The groups of fields the Model settings editor offers. */
export type ModelSettingsField =
  | "system_prompt"
  | "sampling"
  | "max_tokens"
  | "num_ctx"
  | "think"
  | "num_gpu"
  | "num_thread";

/** Which fields each kind of connection takes, and so which of a model's
 *  settings a send applies. GPU layers and threads are Ollama's; Thinking
 *  goes only to the local kinds (an OpenAI-compatible server isn't sent it).
 *  Anthropic's models take no sampling settings, always think, and report
 *  their own context window. */
export const MODEL_SETTINGS_FIELDS: Record<ProviderKind, readonly ModelSettingsField[]> = {
  builtin: ["system_prompt", "sampling", "max_tokens", "num_ctx", "think"],
  ollama: ["system_prompt", "sampling", "max_tokens", "num_ctx", "think", "num_gpu", "num_thread"],
  openai: ["system_prompt", "sampling", "max_tokens", "num_ctx"],
  anthropic: ["system_prompt", "max_tokens"],
};

/** The parameters each field group covers. */
const FIELD_PARAMS: Record<Exclude<ModelSettingsField, "system_prompt">, readonly (keyof GenerationParams)[]> = {
  sampling: ["temperature", "top_p", "top_k", "min_p", "repeat_penalty", "frequency_penalty", "presence_penalty", "seed"],
  max_tokens: ["max_tokens"],
  num_ctx: ["num_ctx"],
  think: ["think"],
  num_gpu: ["num_gpu"],
  num_thread: ["num_thread"],
};

export function hasField(kind: ProviderKind | undefined, field: ModelSettingsField): boolean {
  return !!kind && MODEL_SETTINGS_FIELDS[kind].includes(field);
}

/** Only the parameters `kind` takes: a row saved under another kind's rules
 *  (a restored backup) applies nothing it can't use. */
export function paramsForKind(
  params: Partial<GenerationParams>,
  kind: ProviderKind | undefined,
): Partial<GenerationParams> {
  if (!kind) return {};
  const allowed = new Set(
    MODEL_SETTINGS_FIELDS[kind].flatMap((f) => (f === "system_prompt" ? [] : FIELD_PARAMS[f])),
  );
  return Object.fromEntries(
    Object.entries(params).filter(([k]) => allowed.has(k as keyof GenerationParams)),
  ) as Partial<GenerationParams>;
}

/** The store's key for a model's settings: connection ids have no `/`. */
export function settingsKey(provider: ProviderId, model: string): string {
  return `${provider}/${model}`;
}

/** A row's parameters as an object: `{}` for none, or for JSON that isn't
 *  an object (the send then guards each value, `chatStore.parseOverrides`). */
export function rawSettingsParams(row: Pick<ModelSettings, "params_json"> | undefined): Record<string, unknown> {
  if (!row?.params_json) return {};
  try {
    const v: unknown = JSON.parse(row.params_json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Whether a local model takes the Thinking switch: its capabilities list
 *  "thinking", or its Model settings set a Thinking default — what lets one
 *  that reasons without its capabilities saying so be switched at all. */
export function modelCanThink(
  capabilities: string[] | undefined,
  modelSettings: Partial<GenerationParams>,
): boolean {
  return (capabilities?.includes("thinking") ?? false) || modelSettings.think !== undefined;
}

/** localStorage key of the per-model Thinking defaults kept before Model
 *  settings, folded into them on the first hydrate and then removed. */
export const THINK_PREFS_KEY = "loach:model-think-prefs";

/** One save `planThinkPrefsFold` asks for. */
export interface ModelSettingsSave {
  provider: ProviderId;
  model: string;
  system_prompt: string | null;
  params_json: string | null;
}

/** The saves that fold the old per-model Thinking defaults into Model
 *  settings. Keyed by model id only, they were all set on Ollama models (the
 *  Models page edited only those), so each becomes `think` in that model's
 *  Ollama row — kept with the rest of the row, and skipped where the row
 *  already sets a Thinking default of its own. Non-boolean entries (a
 *  corrupt value) are dropped. */
export function planThinkPrefsFold(raw: unknown, rows: ModelSettings[]): ModelSettingsSave[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: ModelSettingsSave[] = [];
  for (const [model, think] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof think !== "boolean" || !model) continue;
    const row = rows.find((r) => r.provider_id === "ollama" && r.model_id === model);
    const params = rawSettingsParams(row);
    if ("think" in params) continue;
    out.push({
      provider: "ollama",
      model,
      system_prompt: row?.system_prompt ?? null,
      params_json: JSON.stringify({ ...params, think }),
    });
  }
  return out;
}
