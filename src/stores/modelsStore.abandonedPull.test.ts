// A failed or cancelled pull that held the default model (F7-09).
//
// Onboarding pins every pull it starts. Pull a small model, then a bigger one
// (now the default), and stop the bigger one after the small one has landed:
// the default was cleared to nothing, though a model had downloaded fine.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ModelInfo } from "@/types";

const listed = vi.hoisted(() => ({ models: [] as ModelInfo[], end: { kind: "error", message: "disk full" } as unknown }));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    providerModels: vi.fn(async () => listed.models),
    // Fails at once, the way a dropped connection or a full disk ends a pull
    // (or ends as `listed.end` says).
    modelPull: vi.fn(async (args: { stream_id: string }, onEvent: (ev: unknown) => void) => {
      onEvent(listed.end);
      return { streamId: args.stream_id, stop: async () => {}, pause: async () => {}, unlisten: () => {} };
    }),
  };
});

import { useModelsStore, type AdminProgress } from "./modelsStore";
import { useProvidersStore } from "./providersStore";
import { useSettingsStore } from "./settingsStore";

const pull = (target: string, finished: AdminProgress["finished"], provider = "ollama"): AdminProgress => ({
  kind: "pull",
  provider,
  target,
  status: finished ?? "downloading",
  total: 0,
  completed: 0,
  finished,
  error: null,
});

beforeEach(() => {
  listed.end = { kind: "error", message: "disk full" };
  useSettingsStore.setState({ default_provider: "ollama", default_model: "qwen3.5:27b" });
  // The connection the refresh after the pull lists.
  useProvidersStore.setState({
    connections: [
      {
        id: "builtin", kind: "builtin", preset: null, name: "Built-in", base_url: "",
        enabled: true, sort_order: -1, options_json: null, created_at: 0, updated_at: 0,
      },
      {
        id: "ollama", kind: "ollama", preset: null, name: "Ollama", base_url: "http://localhost:11434",
        enabled: true, sort_order: 0, options_json: null, created_at: 0, updated_at: 0,
      },
    ],
  });
});

describe("a pull that held the default and failed", () => {
  it("hands the default back to a model pulled before it", async () => {
    listed.models = [{ id: "qwen3.5:4b", label: "qwen3.5:4b", provider: "ollama" }];
    useModelsStore.setState({ runs: { first: pull("qwen3.5:4b", "ok") } });

    await useModelsStore.getState().pullModel("qwen3.5:27b");

    expect(useSettingsStore.getState().default_model).toBe("qwen3.5:4b");
  });

  it("or to one still downloading", async () => {
    listed.models = [];
    useModelsStore.setState({ runs: { first: pull("qwen3.5:4b", null) } });

    await useModelsStore.getState().pullModel("qwen3.5:27b");

    expect(useSettingsStore.getState().default_model).toBe("qwen3.5:4b");
  });

  it("clears it when no other pull has a model to offer", async () => {
    listed.models = [];
    useModelsStore.setState({ runs: { first: pull("qwen3.5:4b", "error") } });

    await useModelsStore.getState().pullModel("qwen3.5:27b");

    expect(useSettingsStore.getState().default_model).toBe("");
  });
});

describe("a built-in engine pull that held the default", () => {
  beforeEach(() => {
    useSettingsStore.setState({ default_provider: "builtin", default_model: "Qwen3.5-2B-GGUF" });
  });

  it("hands the default back to a built-in model pulled before it — not an Ollama one", async () => {
    listed.models = [
      { id: "Qwen3-0.6B-GGUF", label: "Qwen3-0.6B-GGUF", provider: "builtin" },
      { id: "qwen3.5:4b", label: "qwen3.5:4b", provider: "ollama" },
    ];
    useModelsStore.setState({
      runs: { first: pull("Qwen3-0.6B-GGUF", "ok", "builtin"), other: pull("qwen3.5:4b", "ok") },
    });

    await useModelsStore.getState().pullModel("Qwen3.5-2B-GGUF", "builtin");

    expect(useSettingsStore.getState().default_model).toBe("Qwen3-0.6B-GGUF");
    expect(useSettingsStore.getState().default_provider).toBe("builtin");
  });

  it("keeps the default while the download is only paused", async () => {
    listed.models = [];
    listed.end = { kind: "paused" };
    useModelsStore.setState({ runs: {} });

    await useModelsStore.getState().pullModel("Qwen3.5-2B-GGUF", "builtin");

    const run = Object.values(useModelsStore.getState().runs)[0];
    expect(run).toMatchObject({ provider: "builtin", target: "Qwen3.5-2B-GGUF", finished: "paused" });
    expect(useSettingsStore.getState().default_model).toBe("Qwen3.5-2B-GGUF");
  });
});
