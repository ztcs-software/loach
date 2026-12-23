// Stored parameter overrides the backend can't deserialize (F1-02).
//
// The backend reads `top_k`, `max_tokens`, `num_ctx` and `num_gpu` as `u32`
// and `seed` as `i64`. The guards on a chat's `params_json` (and a Space's
// `default_params_json`) only checked for a finite number, so `4096.5` or
// `-1` from an import or a hand edit reached `chat_stream`, failed its
// deserialization, and every send in the chat ended in an error. An invalid
// `seed` was also copied as `undefined`, spreading over a valid Space seed.

import { describe, it, expect, vi } from "vitest";
import { ANTHROPIC_MAX_TOKENS } from "@/lib/anthropic";
import { DEFAULT_PARAMS, OPENAI_COMPAT_NUM_CTX, type Session } from "@/types";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    getSpaceContext: vi.fn(async () => ({ space: SPACE, files: [], memories: [] })),
  };
});

import { modelCanThink } from "@/lib/modelSettings";
import { __testing, layerParams, modelSettingsLayer, parseOverrides } from "./chatStore";
import { useModelsStore } from "./modelsStore";
import { useSettingsStore } from "./settingsStore";
import { useSpaceStore } from "./spaceStore";

const SPACE = {
  id: "space-1",
  name: "Space",
  description: "",
  instructions: "",
  default_provider: null,
  default_model: null,
  default_params_json: JSON.stringify({ seed: 7 }),
  memory_enabled: false,
  created_at: 0,
  updated_at: 0,
};

function chat(params: Record<string, unknown>, spaceId: string | null = null): Session {
  return {
    id: "chat-1",
    title: "Chat",
    provider: "openai",
    model: "m",
    system_prompt: null,
    params_json: JSON.stringify(params),
    space_id: spaceId,
    pinned_at: null,
    archived_at: null,
    forked_from_session_id: null,
    label: null,
    folder_id: null,
    workspace_root: null,
    created_at: 0,
    updated_at: 0,
  } as Session;
}

async function paramsFor(session: Session) {
  useSettingsStore.setState({ global_memory_enabled: false, temporal_awareness: false });
  useSpaceStore.setState({ spaces: [SPACE] } as never);
  const { request } = await __testing.buildTaskRequest(session, session.id, [], "hi", []);
  return request.params;
}

describe("stored parameter overrides", () => {
  it("drop values the backend's integer fields can't hold", async () => {
    const params = await paramsFor(
      chat({ num_ctx: 4096.5, top_k: -1, max_tokens: -1, num_gpu: 2 ** 32, seed: 1.5, temperature: 0.3 }),
    );
    expect(params.num_ctx).toBe(OPENAI_COMPAT_NUM_CTX);
    expect(params.top_k).toBe(DEFAULT_PARAMS.top_k);
    expect(params.max_tokens).toBe(DEFAULT_PARAMS.max_tokens);
    expect(params.num_gpu).toBe(DEFAULT_PARAMS.num_gpu);
    expect(params.seed).toBe(DEFAULT_PARAMS.seed);
    expect(params.temperature).toBe(0.3);
  });

  it("keep valid ones, and `seed: null`", async () => {
    const params = await paramsFor(chat({ num_ctx: 8192, top_k: 20, max_tokens: 0, seed: null }));
    expect(params).toMatchObject({ num_ctx: 8192, top_k: 20, max_tokens: 0, seed: null });
  });

  it("let an invalid chat seed fall through to the Space's", async () => {
    expect((await paramsFor(chat({ seed: 1.5 }, "space-1"))).seed).toBe(7);
  });
});

// F7-01 / F7-03: the Parameters panel had its own merge and parse. It now
// uses these, so it shows (and saves) what a send uses.
describe("the panel's merge", () => {
  const base = { defaultNumCtx: 8192, modelDefaults: undefined, thinkingDefault: true, modelSettings: {}, spaceLayer: {}, overrides: {} };
  it("gives an OpenAI chat the window a send assumes, not the app's 8K", async () => {
    expect(layerParams({ ...base, provider: "openai" }).num_ctx).toBe(OPENAI_COMPAT_NUM_CTX);
    expect((await paramsFor(chat({}))).num_ctx).toBe(OPENAI_COMPAT_NUM_CTX);
  });
  // The assumed 32k window is the kind's, not the one connection's: a chat on
  // a second OpenAI-compatible connection gets it too, Ollama never does.
  it("gives every OpenAI-compatible connection that window, and Ollama the app's", () => {
    expect(layerParams({ ...base, provider: "lm-studio" }).num_ctx).toBe(OPENAI_COMPAT_NUM_CTX);
    expect(layerParams({ ...base, provider: "ollama" }).num_ctx).toBe(8192);
  });
  // The built-in engine reports its model's real window, so it never takes
  // the assumed 32k; like Ollama, it takes the Thinking default.
  it("gives a built-in model the app's window and the Thinking default, not the assumed window", () => {
    const p = layerParams({ ...base, provider: "builtin", modelDefaults: {} });
    expect(p.num_ctx).toBe(8192);
    expect(p.think).toBe(true);
  });
  it("sends a built-in chat its model's window, Thinking only when it can think, and no GPU layers", async () => {
    useModelsStore.setState({
      modelDefaults: { "Qwen3-0.6B-GGUF": {}, "Qwen3.5-2B-GGUF": {} },
      modelCapabilities: { "Qwen3-0.6B-GGUF": ["thinking"], "Qwen3.5-2B-GGUF": ["vision", "tools"] },
      modelContextMax: { "Qwen3-0.6B-GGUF": 4096 },
    });
    useSettingsStore.setState({ default_num_ctx: 16384, thinking_default: false });
    const thinker = await paramsFor({ ...chat({ num_gpu: 20 }), provider: "builtin", model: "Qwen3-0.6B-GGUF" });
    expect(thinker.num_ctx).toBe(4096);
    expect(thinker.think).toBe(false);
    expect(thinker).not.toHaveProperty("num_gpu");
    const other = await paramsFor({ ...chat({}), provider: "builtin", model: "Qwen3.5-2B-GGUF" });
    expect(other.num_ctx).toBe(16384);
    expect(other).not.toHaveProperty("think");
  });
  // Anthropic reports each model's window and takes no Thinking switch;
  // its replies get room for thinking as well (Phase 6b).
  it("gives an Anthropic chat its model's window and room for thinking, never the Thinking default", async () => {
    const p = layerParams({ ...base, provider: "anthropic", defaultNumCtx: 1_000_000 });
    expect(p.num_ctx).toBe(1_000_000);
    expect(p.max_tokens).toBe(ANTHROPIC_MAX_TOKENS);
    expect(p).not.toHaveProperty("think");
    useModelsStore.setState({ modelContextMax: { "claude-opus-5-5": 1_000_000 } });
    useSettingsStore.setState({ default_num_ctx: 16384 });
    const sent = await paramsFor({ ...chat({}), provider: "anthropic", model: "claude-opus-5-5" });
    expect(sent.num_ctx).toBe(1_000_000);
    expect(sent.max_tokens).toBe(ANTHROPIC_MAX_TOKENS);
    // Before its listing loads: the window assumed for any hosted model.
    const unlisted = await paramsFor({ ...chat({ max_tokens: 8000 }), provider: "anthropic", model: "claude-new" });
    expect(unlisted.num_ctx).toBe(OPENAI_COMPAT_NUM_CTX);
    expect(unlisted.max_tokens).toBe(8000);
  });
  it("drops wrong-typed stored values instead of handing them to a slider", () => {
    expect(parseOverrides(JSON.stringify({ temperature: "0.7", top_k: 20 }))).toEqual({ top_k: 20 });
    expect(parseOverrides("null")).toEqual({});
  });
});

// Model settings: the layer between the provider's own defaults and the
// Space's (app defaults → provider-reported model defaults → Loach model
// settings → Space → chat).
describe("the model settings layer", () => {
  const row = (provider: string, model: string, params: Record<string, unknown>, system_prompt: string | null = null) => ({
    provider_id: provider,
    model_id: model,
    system_prompt,
    params_json: JSON.stringify(params),
    updated_at: 0,
  });

  it("sits over the model's own defaults and under the Space's and the chat's", () => {
    const p = layerParams({
      provider: "ollama",
      defaultNumCtx: 8192,
      thinkingDefault: true,
      modelDefaults: { temperature: 0.1, top_k: 5, num_ctx: 4096 },
      modelSettings: { temperature: 0.2, top_p: 0.5, think: false, num_ctx: 32768 },
      spaceLayer: { top_p: 0.6 },
      overrides: { num_ctx: 65536 },
    });
    expect(p).toMatchObject({ temperature: 0.2, top_k: 5, top_p: 0.6, think: false, num_ctx: 65536 });
    // On an OpenAI-compatible model, over the assumed window.
    const o = layerParams({
      provider: "lm-studio",
      defaultNumCtx: 8192,
      thinkingDefault: true,
      modelDefaults: undefined,
      modelSettings: { num_ctx: 131072 },
      spaceLayer: {},
      overrides: {},
    });
    expect(o.num_ctx).toBe(131072);
  });

  it("applies only what the connection's kind takes, each value through the chat's guard", () => {
    const r = row("x", "m", { temperature: 0.3, num_gpu: 20, num_thread: 8, think: true, top_k: "lots" }, "  Be brief.  ");
    expect(modelSettingsLayer(r, "ollama")).toEqual({
      params: { temperature: 0.3, num_gpu: 20, num_thread: 8, think: true },
      systemPrompt: "Be brief.",
    });
    expect(modelSettingsLayer(r, "builtin").params).toEqual({ temperature: 0.3, think: true });
    expect(modelSettingsLayer(r, "openai").params).toEqual({ temperature: 0.3 });
    expect(modelSettingsLayer(undefined, "ollama")).toEqual({ params: {}, systemPrompt: "" });
  });

  it("lets a Thinking default switch a model that doesn't list the capability", () => {
    expect(modelCanThink(["vision", "tools"], {})).toBe(false);
    expect(modelCanThink(["vision", "tools"], { think: true })).toBe(true);
    expect(modelCanThink(["thinking"], {})).toBe(true);
    expect(modelCanThink(undefined, { think: false })).toBe(true);
  });

  it("is sent: a built-in Qwen3.5 with a Thinking default thinks, threads stay Ollama's, the prompt joins", async () => {
    await useModelsStore.getState().ensureModelSettings();
    useModelsStore.setState({
      modelDefaults: { "Qwen3.5-2B-GGUF": {}, "qwen3:4b": {} },
      modelCapabilities: { "Qwen3.5-2B-GGUF": ["vision", "tools"], "qwen3:4b": ["thinking"] },
      modelContextMax: {},
      modelSettings: {
        "builtin/Qwen3.5-2B-GGUF": row("builtin", "Qwen3.5-2B-GGUF", { think: false, num_thread: 4, temperature: 0.4 }, "Answer in French."),
        "ollama/qwen3:4b": row("ollama", "qwen3:4b", { num_thread: 6, num_ctx: 12288 }),
      },
    });
    useSettingsStore.setState({ default_num_ctx: 16384, thinking_default: true, global_system_prompt: "Global." });
    const built = { ...chat({}), provider: "builtin", model: "Qwen3.5-2B-GGUF" };
    const { request } = await __testing.buildTaskRequest(built, built.id, [], "hi", []);
    expect(request.params.think).toBe(false);
    expect(request.params.temperature).toBe(0.4);
    expect(request.params).not.toHaveProperty("num_thread");
    expect(request.system_prompt).toBe("Answer in French.\n\nGlobal.");

    const ollama = await paramsFor({ ...chat({ temperature: 0.9 }), provider: "ollama", model: "qwen3:4b" });
    expect(ollama).toMatchObject({ num_thread: 6, num_ctx: 12288, temperature: 0.9, think: true });
    useSettingsStore.setState({ global_system_prompt: "" });
  });
});
