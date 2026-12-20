import type { ProviderConnection } from "@/types";

/** A starting point for a new OpenAI-compatible connection in Settings →
 *  Providers: a name and a base URL, both editable before it's saved. The id
 *  is also the connection's id when free (`registry::new_id`), so re-adding
 *  a preset brings back references to one that was removed. Mirrors
 *  `src-tauri/src/providers/registry.rs::PRESETS` (`providerPresets.test.ts`
 *  checks the two lists agree).
 *
 *  URLs and model ids were checked against each provider's docs on
 *  2026-12-19 and again on 2026-12-20; re-check them before a release. */
export interface ProviderPreset {
  id: string;
  label: string;
  base_url: string;
  /** Hosted services refuse a request without a key; the local servers take
   *  one only when their own auth is switched on. */
  needs_key: boolean;
  /** Where to create a key (hosted) or read about the server's keys (local). */
  key_url?: string;
  /** Model ids to start a new chat on, best first: the first one the
   *  connection lists wins (`rankChatModels`). Left out where the server
   *  serves whatever the user loaded into it. */
  default_models?: readonly string[];
}

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    base_url: OPENAI_BASE_URL,
    needs_key: true,
    key_url: "https://platform.openai.com/api-keys",
    // OpenAI's "start here" flagship, then its everyday model. GPT-6.1 Terra
    // and GPT-6 Luna are left out: their Chat Completions tool calling is
    // limited (Responses API only / reasoning_effort "none" only).
    default_models: ["gpt-6.3-astra", "gpt-6.2-sol"],
  },
  {
    id: "gemini",
    label: "Google Gemini",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai/",
    needs_key: true,
    key_url: "https://aistudio.google.com/apikey",
    // Google's default general-purpose model, then its stable Flash.
    default_models: ["gemini-helium", "gemini-3.8-flash"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    base_url: "https://openrouter.ai/api/v1",
    needs_key: true,
    key_url: "https://openrouter.ai/keys",
    // OpenRouter's own router, which picks a model per prompt.
    default_models: ["openrouter/auto"],
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    base_url: "http://localhost:1234/v1",
    needs_key: false,
    key_url: "https://lmstudio.ai/docs/developer/core/authentication",
  },
  {
    id: "llamacpp",
    label: "llama.cpp (llama-server)",
    base_url: "http://localhost:9931/v1",
    needs_key: false,
    key_url: "https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md",
  },
  {
    id: "vllm",
    label: "vLLM",
    base_url: "http://localhost:8000/v1",
    needs_key: false,
    key_url: "https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/",
  },
  {
    id: "litellm",
    label: "LiteLLM",
    base_url: "http://localhost:4000",
    needs_key: false,
    key_url: "https://docs.litellm.ai/docs/proxy/virtual_keys",
  },
  { id: "custom", label: "Custom", base_url: "", needs_key: false },
];

/** The preset a connection was added from, if it's one Loach knows. */
export function presetOf(c: Pick<ProviderConnection, "preset"> | undefined): ProviderPreset | undefined {
  return c?.preset ? PROVIDER_PRESETS.find((p) => p.id === c.preset) : undefined;
}
