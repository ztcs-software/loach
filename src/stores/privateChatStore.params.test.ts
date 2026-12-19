// Private Chat sends the parameters its panel shows.
//
// It used to send only what the user had changed, leaving everything else to Ollama's own defaults, while the panel showed
// the merged values — an 8K context, the global Thinking default, the
// model's Modelfile defaults — that the request never carried.
//
// And it sends nothing anywhere else: the request is marked private (no MCP,
// no workspace) and offers no tools, and no other backend call — no message,
// session or setting written — happens on the way.

import { beforeEach, describe, it, expect, vi } from "vitest";
import type { ChatRequest } from "@/types";

const startChatStream = vi.hoisted(() =>
  vi.fn((request: { stream_id: string }) =>
    Promise.resolve({
      streamId: request.stream_id,
      stop: () => Promise.resolve(),
      unlisten: () => undefined,
    }),
  ),
);
/** Every other `@/lib/tauri` call a send makes, by name. */
const otherIpc = vi.hoisted(() => [] as string[]);

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  const recorded = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function"
        ? (...args: unknown[]) => {
            otherIpc.push(name);
            return (value as (...a: unknown[]) => unknown)(...args);
          }
        : value,
    ]),
  );
  return { ...recorded, startChatStream, makeRequestId: actual.makeRequestId };
});

import { usePrivateChatStore } from "./privateChatStore";
import { useModelsStore } from "./modelsStore";
import { useSettingsStore } from "./settingsStore";

async function sentRequest(): Promise<ChatRequest> {
  await usePrivateChatStore.getState().send("hi", []);
  return startChatStream.mock.calls.at(-1)![0] as ChatRequest;
}

async function sentParams(): Promise<ChatRequest["params"]> {
  return (await sentRequest()).params;
}

describe("Private Chat request params", () => {
  beforeEach(() => {
    startChatStream.mockClear();
    otherIpc.length = 0;
    usePrivateChatStore.getState().wipe();
    usePrivateChatStore.setState({ model: "m" });
    // A warm cache, as the send finds it once the model was looked at: a
    // cold one is read first (see the Modelfile-wait test). Model settings
    // as the app loaded them at launch: none for this model.
    useModelsStore.setState({
      modelDefaults: { m: {} },
      modelCapabilities: { m: ["thinking"] },
      modelSettings: {},
      ensureModelSettings: () => Promise.resolve(),
    });
    useSettingsStore.setState({ thinking_default: false });
  });

  // A model's settings describe the model, so they follow it into Private
  // Chat as they did when 1.8's "Save as" baked them into a model of its own.
  it("applies the model's Model settings: over the Modelfile, under the panel, its prompt first", async () => {
    useModelsStore.setState({
      modelDefaults: { m: { num_ctx: 4096, temperature: 0.2, top_k: 20 } },
      modelSettings: {
        "ollama/m": {
          provider_id: "ollama",
          model_id: "m",
          system_prompt: "Answer in French.",
          params_json: JSON.stringify({ temperature: 0.5, num_ctx: 8192 }),
          updated_at: 0,
        },
      },
    });
    usePrivateChatStore.getState().setParams({ num_ctx: 16384 });
    usePrivateChatStore.getState().setAdditionalSystemPrompt("Be brief.");
    const request = await sentRequest();
    expect(request.params.temperature).toBe(0.5);
    expect(request.params.top_k).toBe(20);
    expect(request.params.num_ctx).toBe(16384);
    expect(request.system_prompt).toMatch(/^Answer in French\.\n\n/);
    expect(request.system_prompt).toContain("Be brief.");
  });

  // Qwen3.5 reasons without the `reasoning` label: a Thinking default in its
  // settings is what makes it switchable, here as in a regular chat.
  it("sends `think` to a model without the capability when its Model settings set a Thinking default", async () => {
    useModelsStore.setState({
      modelCapabilities: { m: ["completion"] },
      modelSettings: {
        "ollama/m": { provider_id: "ollama", model_id: "m", system_prompt: null, params_json: '{"think":true}', updated_at: 0 },
      },
    });
    expect((await sentParams()).think).toBe(true);
  });

  it("sends the app defaults and the global Thinking default when nothing was changed", async () => {
    const params = await sentParams();
    expect(params.num_ctx).toBe(16384);
    expect(params.temperature).toBe(0.7);
    expect(params.think).toBe(false);
  });

  // Ollama answers `think` on such a model with a 400, and the retry
  // without it cost a second request on every message.
  it("leaves `think` out for a model that can't think, or whose capabilities aren't known", async () => {
    useModelsStore.setState({ modelCapabilities: { m: ["completion"] } });
    expect(await sentParams()).not.toHaveProperty("think");
    usePrivateChatStore.setState({ isStreaming: false });
    useModelsStore.setState({ modelCapabilities: {} });
    expect(await sentParams()).not.toHaveProperty("think");
  });

  it("layers Modelfile defaults under the panel's overrides", async () => {
    useModelsStore.setState({ modelDefaults: { m: { num_ctx: 4096, temperature: 0.2 } } });
    usePrivateChatStore.getState().setParams({ num_ctx: 16384 });
    const params = await sentParams();
    expect(params.num_ctx).toBe(16384);
    expect(params.temperature).toBe(0.2);
  });

  // Read straight from the cache, a cold one sent the app's 8K context and
  // no `think`, whatever the Modelfile said.
  it("waits for the model's Modelfile defaults when they aren't cached yet", async () => {
    const original = useModelsStore.getState().loadModelDefaults;
    useModelsStore.setState({
      modelDefaults: {},
      modelCapabilities: {},
      loadModelDefaults: async () => {
        await Promise.resolve();
        useModelsStore.setState({ modelDefaults: { m: { num_ctx: 4096 } }, modelCapabilities: { m: ["thinking"] } });
        return { num_ctx: 4096 };
      },
    });
    try {
      const params = await sentParams();
      expect(params.num_ctx).toBe(4096);
      expect(params.think).toBe(false);
    } finally {
      useModelsStore.setState({ loadModelDefaults: original });
    }
  });

  it("is marked private, offers no tools and persists nothing", async () => {
    const request = await sentRequest();
    expect(request.private).toBe(true);
    expect(request.no_tools).toBe(true);
    expect(request.session_id).toBeUndefined();
    expect(otherIpc).toEqual([]);
  });
});
