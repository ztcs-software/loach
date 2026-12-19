// Model defaults that outlive a model, and per-model settings that outlive
// a launch.
//
//   - Deleting a model left the Settings default and any Space's default
//     pinned to it, so every new chat there started on a tag Ollama no
//     longer had.
//   - The per-model Thinking default, kept in localStorage before Model
//     settings, is folded into them on the first load and then removed.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ModelSettings, Space } from "@/types";

/** The backend's `model_settings` rows, as the mocked commands keep them. */
const rows = new Map<string, ModelSettings>();
const failSave = { on: false };

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    modelDelete: vi.fn(async () => undefined),
    providerModels: vi.fn(async () => []),
    modelSettingsList: vi.fn(async () => [...rows.values()]),
    modelSettingsSave: vi.fn(
      async (a: { provider: string; model: string; system_prompt: string | null; params_json: string | null }) => {
        if (failSave.on) throw new Error("database is locked");
        if (!a.system_prompt && !a.params_json) {
          rows.delete(`${a.provider}/${a.model}`);
          return null;
        }
        const row = { provider_id: a.provider, model_id: a.model, system_prompt: a.system_prompt, params_json: a.params_json, updated_at: 1 };
        rows.set(`${a.provider}/${a.model}`, row);
        return row;
      },
    ),
  };
});

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
  removeItem: (k: string) => void saved.delete(k),
});

const space = (id: string, provider: Space["default_provider"], model: string | null) =>
  ({
    id,
    name: id,
    description: "",
    instructions: "",
    default_provider: provider,
    default_model: model,
    default_params_json: null,
    memory_enabled: true,
    retrieval_mode: "auto",
    image_scaling_json: null,
    default_agent_id: null,
    created_at: 0,
    updated_at: 0,
  }) satisfies Space;

beforeEach(() => {
  saved.clear();
  rows.clear();
  failSave.on = false;
  vi.resetModules();
});

describe("deleting a model", () => {
  it("unpins the global default and every Space default aimed at it", async () => {
    const { useModelsStore } = await import("./modelsStore");
    const { useSettingsStore } = await import("./settingsStore");
    const { useSpaceStore } = await import("./spaceStore");
    useSettingsStore.setState({
      default_model_choice: "model:ollama:llama3:8b",
      default_provider: "ollama",
      default_model: "llama3:8b",
    });
    useSpaceStore.setState({
      spaces: [space("pinned", "ollama", "llama3:8b"), space("remote", "openai", "llama3:8b"), space("other", "ollama", "qwen3:4b")],
    });

    await useModelsStore.getState().deleteModel("llama3:8b");

    const settings = useSettingsStore.getState();
    expect(settings.default_model_choice).toBe("recent");
    expect(settings.default_model).toBe("");
    expect(useSpaceStore.getState().spaces.map((s) => [s.default_provider, s.default_model])).toEqual([
      [null, null],
      ["openai", "llama3:8b"],
      ["ollama", "qwen3:4b"],
    ]);
  });

  // X5-01 / X5-02: a pin typed bare (`llama3.2`, as onboarding allows) is the
  // listed `llama3.2:latest`, and a chat that picked it from a list cached
  // its defaults under the full tag.
  it("matches pins and cached defaults whichever way the tag was spelled", async () => {
    const { useModelsStore } = await import("./modelsStore");
    const { useSettingsStore } = await import("./settingsStore");
    const { useSpaceStore } = await import("./spaceStore");
    useSettingsStore.setState({
      default_model_choice: "model:ollama:llama3.2",
      default_provider: "ollama",
      default_model: "llama3.2",
    });
    useSpaceStore.setState({ spaces: [space("pinned", "ollama", "llama3.2")] });
    useModelsStore.setState({
      modelDefaults: { "llama3.2": {}, "llama3.2:latest": {}, "qwen3:4b": {} },
      modelCapabilities: { "llama3.2": [], "llama3.2:latest": [] },
    });

    await useModelsStore.getState().deleteModel("llama3.2:latest");

    const settings = useSettingsStore.getState();
    expect(settings.default_model_choice).toBe("recent");
    expect(settings.default_model).toBe("");
    expect(useSpaceStore.getState().spaces[0]!.default_model).toBeNull();
    expect(Object.keys(useModelsStore.getState().modelDefaults)).toEqual(["qwen3:4b"]);
    expect(useModelsStore.getState().modelCapabilities).toEqual({});
  });
});

describe("the old per-model Thinking defaults", () => {
  it("are folded into the Ollama models' settings once, then removed", async () => {
    saved.set("loach:model-think-prefs", JSON.stringify({ "qwen3:4b": false, "deepseek-r1:latest": true, broken: "yes" }));
    // A row with a Thinking default of its own keeps it; one with other
    // settings gains `think` beside them.
    rows.set("ollama/deepseek-r1:latest", {
      provider_id: "ollama",
      model_id: "deepseek-r1:latest",
      system_prompt: "Be brief.",
      params_json: JSON.stringify({ think: false }),
      updated_at: 0,
    });
    rows.set("ollama/qwen3:4b", {
      provider_id: "ollama",
      model_id: "qwen3:4b",
      system_prompt: null,
      params_json: JSON.stringify({ temperature: 0.6 }),
      updated_at: 0,
    });

    const { useModelsStore } = await import("./modelsStore");
    await useModelsStore.getState().ensureModelSettings();

    const settings = useModelsStore.getState().modelSettings;
    expect(JSON.parse(settings["ollama/qwen3:4b"]!.params_json!)).toEqual({ temperature: 0.6, think: false });
    expect(JSON.parse(settings["ollama/deepseek-r1:latest"]!.params_json!)).toEqual({ think: false });
    expect(settings["ollama/deepseek-r1:latest"]!.system_prompt).toBe("Be brief.");
    expect(Object.keys(settings)).toHaveLength(2);
    expect(saved.has("loach:model-think-prefs")).toBe(false);

    // Loaded once: a second call reads nothing again.
    rows.clear();
    await useModelsStore.getState().ensureModelSettings();
    expect(Object.keys(useModelsStore.getState().modelSettings)).toHaveLength(2);
  });

  it("stay in localStorage when a save fails, for the next launch to fold", async () => {
    saved.set("loach:model-think-prefs", JSON.stringify({ "gemma4:e4b": true }));
    failSave.on = true;
    const { useModelsStore } = await import("./modelsStore");
    await useModelsStore.getState().ensureModelSettings();
    expect(saved.has("loach:model-think-prefs")).toBe(true);
    expect(useModelsStore.getState().modelSettings).toEqual({});

    failSave.on = false;
    vi.resetModules();
    const next = await import("./modelsStore");
    await next.useModelsStore.getState().ensureModelSettings();
    expect(JSON.parse(next.useModelsStore.getState().modelSettings["ollama/gemma4:e4b"]!.params_json!)).toEqual({ think: true });
    expect(saved.has("loach:model-think-prefs")).toBe(false);
  });

  it("save only what's set, and drop the row when nothing is", async () => {
    const { useModelsStore } = await import("./modelsStore");
    await useModelsStore.getState().saveModelSettings("builtin", "Qwen3.5-2B-GGUF", "  ", { think: true });
    expect(rows.get("builtin/Qwen3.5-2B-GGUF")).toMatchObject({ system_prompt: null, params_json: '{"think":true}' });
    await useModelsStore.getState().saveModelSettings("builtin", "Qwen3.5-2B-GGUF", "", {});
    expect(useModelsStore.getState().modelSettings["builtin/Qwen3.5-2B-GGUF"]).toBeUndefined();
  });
});
