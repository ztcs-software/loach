/** A starting point for a new OpenAI-compatible connection in Settings →
 *  Providers: a name and a base URL, both editable before it's saved. The id
 *  is also the connection's id when free (`registry::new_id`), so re-adding
 *  a preset brings back references to one that was removed. Mirrors
 *  `src-tauri/src/providers/registry.rs::PRESETS`. */
export interface ProviderPreset {
  id: string;
  label: string;
  base_url: string;
}

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "openai", label: "OpenAI", base_url: OPENAI_BASE_URL },
  { id: "gemini", label: "Google Gemini", base_url: "https://generativelanguage.googleapis.com/v1beta/openai/" },
  { id: "openrouter", label: "OpenRouter", base_url: "https://openrouter.ai/api/v1" },
  { id: "lmstudio", label: "LM Studio", base_url: "http://localhost:1234/v1" },
  { id: "llamacpp", label: "llama.cpp (llama-server)", base_url: "http://localhost:9931/v1" },
  { id: "vllm", label: "vLLM", base_url: "http://localhost:8000/v1" },
  { id: "litellm", label: "LiteLLM", base_url: "http://localhost:4000" },
  { id: "custom", label: "Custom", base_url: "" },
];
