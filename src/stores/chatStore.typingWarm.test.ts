// Typing into a chat's composer starts loading its local model — the built-in
// engine's or Ollama's (`warmModelForTyping`):
//
//   - sized with the context (and Ollama's runner options) the send will
//     carry, so the send doesn't reload it — and once per stretch of typing,
//     not per keystroke, also when the model's details can't be read;
//   - for a built-in model, at Settings' default context length capped at the
//     model's real maximum, and never with GPU layers (the engine offloads on
//     its own);
//   - never while a reply streams, nor for an OpenAI-compatible chat.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ProviderConnection, Session } from "@/types";

const mocks = vi.hoisted(() => ({
  preload: vi.fn<typeof import("@/lib/tauri").modelPreload>(() => Promise.resolve()),
  details: vi.fn<typeof import("@/lib/tauri").modelDetails>(() =>
    Promise.reject(new Error("connection refused")),
  ),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, modelPreload: mocks.preload, modelDetails: mocks.details };
});

import { useChatStore, warmModelForTyping, __testing } from "./chatStore";
import { useModelsStore } from "./modelsStore";
import { useProvidersStore } from "./providersStore";
import { useSettingsStore } from "./settingsStore";

const chat = (fields: Partial<Session>) =>
  ({
    id: "c1",
    provider: "ollama",
    model: "test-model",
    params_json: JSON.stringify({ num_gpu: 20 }),
    space_id: null,
    ...fields,
  }) as Session;

const connection = (id: string, kind: ProviderConnection["kind"], base_url: string): ProviderConnection => ({
  id, kind, preset: null, name: id, base_url, enabled: true, sort_order: 0, options_json: null, created_at: 0, updated_at: 0,
});

describe("warmModelForTyping", () => {
  beforeEach(() => {
    mocks.preload.mockClear();
    mocks.details.mockClear();
    __testing.resetForTests();
    // The Ollama connection's server, wherever it is, and the built-in engine.
    useProvidersStore.setState({
      connections: [connection("builtin", "builtin", ""), connection("ollama", "ollama", "http://gpu-box:11434")],
    });
    useModelsStore.setState({ modelDefaults: { "test-model": { num_ctx: 32768 } } });
    useChatStore.setState({ sessions: [chat({})], isStreaming: false });
  });

  it("loads the model the way the send will, once across keystrokes", async () => {
    await warmModelForTyping("c1");
    await warmModelForTyping("c1");
    expect(mocks.preload).toHaveBeenCalledTimes(1);
    expect(mocks.preload).toHaveBeenCalledWith("ollama", "test-model", 32768, 20, undefined);
  });

  // Model settings set runner options too (Ollama's threads among them):
  // warmed without them, the first send would load the model again.
  it("sizes it with the model's own settings", async () => {
    await useModelsStore.getState().ensureModelSettings();
    useModelsStore.setState({
      modelSettings: {
        "ollama/test-model": {
          provider_id: "ollama",
          model_id: "test-model",
          system_prompt: null,
          params_json: JSON.stringify({ num_ctx: 8192, num_thread: 6 }),
          updated_at: 0,
        },
      },
    });
    await warmModelForTyping("c1");
    expect(mocks.preload).toHaveBeenCalledWith("ollama", "test-model", 8192, 20, 6);
    useModelsStore.setState({ modelSettings: {} });
  });

  it("loads it again once the chat's runner options change", async () => {
    await warmModelForTyping("c1");
    useChatStore.setState({ sessions: [chat({ params_json: JSON.stringify({ num_ctx: 4096 }) })] });
    await warmModelForTyping("c1");
    expect(mocks.preload).toHaveBeenCalledTimes(2);
    expect(mocks.preload).toHaveBeenLastCalledWith("ollama", "test-model", 4096, undefined, undefined);
  });

  // That read caches nothing when it fails (Ollama down, the model removed):
  // throttled only after it, every keystroke sent another `/api/show`.
  it("asks for an unreadable Modelfile once across keystrokes", async () => {
    useModelsStore.setState({ modelDefaults: {} });
    await warmModelForTyping("c1");
    await warmModelForTyping("c1");
    await warmModelForTyping("c1");
    expect(mocks.details).toHaveBeenCalledTimes(1);
    expect(mocks.preload).toHaveBeenCalledTimes(1);
  });

  it("loads a built-in model at the default context capped at its maximum, without GPU layers", async () => {
    useSettingsStore.setState({ default_num_ctx: 65536 });
    // What the built-in engine's listing filled in (`modelsStore.refresh`).
    useModelsStore.setState({
      modelDefaults: { "Qwen3-0.6B-GGUF": {} },
      modelCapabilities: { "Qwen3-0.6B-GGUF": ["thinking"] },
      modelContextMax: { "Qwen3-0.6B-GGUF": 40960 },
    });
    useChatStore.setState({ sessions: [chat({ provider: "builtin", model: "Qwen3-0.6B-GGUF" })] });
    await warmModelForTyping("c1");
    await warmModelForTyping("c1");
    expect(mocks.preload).toHaveBeenCalledTimes(1);
    expect(mocks.preload).toHaveBeenCalledWith("builtin", "Qwen3-0.6B-GGUF", 40960, undefined, undefined);
    // Its details came from the listing: nothing asked for them.
    expect(mocks.details).not.toHaveBeenCalled();
  });

  it("does nothing while a reply streams", async () => {
    useChatStore.setState({ isStreaming: true });
    await warmModelForTyping("c1");
    expect(mocks.preload).not.toHaveBeenCalled();
  });

  it("does nothing for an OpenAI-compatible chat", async () => {
    useChatStore.setState({ sessions: [chat({ provider: "openai", model: "gpt-4o" })] });
    await warmModelForTyping("c1");
    expect(mocks.preload).not.toHaveBeenCalled();
  });
});
