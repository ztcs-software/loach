// The provider registry as the renderer holds it (`providersStore`):
//
//   - The connections load without asking the keyring. Inside the settings
//     hydrate, the OpenAI-key read held back the theme, onboarding and the
//     model preload for as long as the OS keyring took — a macOS Keychain
//     prompt after an update; the same goes for every connection's key now.
//   - Saving keeps the list in the backend's order; removing drops the key
//     flag with the row.
//   - Which connections the model listing asks, and how an id reads when its
//     connection isn't loaded.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ModelInfo, ProviderConnection } from "@/types";

const conn = (id: string, fields: Partial<ProviderConnection> = {}): ProviderConnection => ({
  id,
  kind: id === "ollama" ? "ollama" : "openai",
  preset: null,
  name: id.toUpperCase(),
  base_url: `http://${id}.lan/v1`,
  enabled: true,
  sort_order: 0,
  options_json: null,
  created_at: 0,
  updated_at: 0,
  ...fields,
});

const mocks = vi.hoisted(() => ({
  providersList: vi.fn<() => Promise<ProviderConnection[]>>(),
  providersKeyStatus: vi.fn<() => Promise<Record<string, boolean>>>(),
  providerSave: vi.fn(),
  providerDelete: vi.fn(() => Promise.resolve()),
  providerSetKey: vi.fn(() => Promise.resolve()),
  providerClearKey: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, ...mocks };
});

import {
  isListable,
  kindOf,
  labelOf,
  ollamaBaseUrl,
  pickerLabel,
  sourceLabel,
  suggestedModelFor,
  useProvidersStore,
} from "./providersStore";

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.providerDelete.mockResolvedValue(undefined);
  mocks.providerSetKey.mockResolvedValue(undefined);
  mocks.providerClearKey.mockResolvedValue(undefined);
  useProvidersStore.setState({ connections: [], keySet: {}, hydrated: false });
});

describe("hydrating the connections", () => {
  it("loads them without asking the keyring", async () => {
    mocks.providersList.mockResolvedValue([conn("ollama"), conn("openai")]);
    mocks.providersKeyStatus.mockReturnValue(new Promise(() => {})); // a prompt nobody answers
    await useProvidersStore.getState().hydrate();
    const s = useProvidersStore.getState();
    expect(s.hydrated).toBe(true);
    expect(s.connections.map((c) => c.id)).toEqual(["ollama", "openai"]);
    expect(mocks.providersKeyStatus).not.toHaveBeenCalled();
  });

  it("reads the key flags from the keyring, and an unreadable keyring as none", async () => {
    mocks.providersKeyStatus.mockResolvedValue({ openai: true, gemini: false });
    await useProvidersStore.getState().hydrateKeys();
    expect(useProvidersStore.getState().keySet).toEqual({ openai: true, gemini: false });

    mocks.providersKeyStatus.mockRejectedValue(new Error("Secret Service unavailable"));
    await useProvidersStore.getState().hydrateKeys();
    expect(useProvidersStore.getState().keySet).toEqual({});
  });

  it("still finishes when the list can't be read", async () => {
    mocks.providersList.mockRejectedValue(new Error("db locked"));
    await useProvidersStore.getState().hydrate();
    expect(useProvidersStore.getState().hydrated).toBe(true);
  });
});

describe("changing connections", () => {
  beforeEach(() => {
    useProvidersStore.setState({
      connections: [conn("ollama"), conn("openai"), conn("gemini")],
      keySet: { openai: true, gemini: true },
    });
  });

  it("saves a connection in place, and adds a new one last", async () => {
    mocks.providerSave.mockResolvedValueOnce(conn("openai", { name: "OpenRouter" }));
    await useProvidersStore.getState().save({ id: "openai", name: "OpenRouter", base_url: "x", enabled: true });
    expect(useProvidersStore.getState().connections.map((c) => c.name)).toEqual(["OLLAMA", "OpenRouter", "GEMINI"]);

    mocks.providerSave.mockResolvedValueOnce(conn("lm-studio"));
    const added = await useProvidersStore
      .getState()
      .save({ kind: "openai", preset: "lmstudio", name: "LM Studio", base_url: "x", enabled: true });
    expect(added.id).toBe("lm-studio");
    expect(useProvidersStore.getState().connections.map((c) => c.id)).toEqual(["ollama", "openai", "gemini", "lm-studio"]);
  });

  it("forgets the key of a connection moved to another server, and only then", async () => {
    const save = (id: string, base_url: string) => {
      mocks.providerSave.mockResolvedValueOnce(conn(id, { base_url }));
      return useProvidersStore.getState().save({ id, name: id, base_url, enabled: true });
    };
    await save("openai", "http://openai.lan/api/v2");
    expect(useProvidersStore.getState().keySet).toEqual({ openai: true, gemini: true });
    await save("openai", "http://openai.lan:8080/api/v2");
    expect(useProvidersStore.getState().keySet).toEqual({ openai: false, gemini: true });
  });

  it("leaves the list as it was when a save is refused", async () => {
    mocks.providerSave.mockRejectedValueOnce(new Error("Enter a full base URL"));
    await expect(
      useProvidersStore.getState().save({ id: "openai", name: "x", base_url: "nope", enabled: true }),
    ).rejects.toThrow("base URL");
    expect(useProvidersStore.getState().connections.map((c) => c.name)).toEqual(["OLLAMA", "OPENAI", "GEMINI"]);
  });

  it("removes a connection with its key flag", async () => {
    await useProvidersStore.getState().remove("gemini");
    const s = useProvidersStore.getState();
    expect(s.connections.map((c) => c.id)).toEqual(["ollama", "openai"]);
    expect(s.keySet).toEqual({ openai: true });
    expect(mocks.providerDelete).toHaveBeenCalledWith("gemini");
  });

  it("flips a key flag only once the keyring took the change", async () => {
    mocks.providerSetKey.mockRejectedValueOnce(new Error("keyring locked"));
    await expect(useProvidersStore.getState().setKey("ollama", "k")).rejects.toThrow();
    expect(useProvidersStore.getState().keySet.ollama).toBeUndefined();
    await useProvidersStore.getState().clearKey("openai");
    expect(useProvidersStore.getState().keySet.openai).toBe(false);
  });
});

describe("reading a connection by id", () => {
  it("names and types a loaded one by its row", () => {
    useProvidersStore.setState({ connections: [conn("ollama", { base_url: "http://gpu:11434" }), conn("lm-studio", { name: "LM Studio" })] });
    expect(labelOf("lm-studio")).toBe("LM Studio");
    expect(kindOf("lm-studio")).toBe("openai");
    expect(kindOf("ollama")).toBe("ollama");
    expect(ollamaBaseUrl()).toBe("http://gpu:11434");
  });

  it("falls back sensibly for one that isn't loaded (yet, or any more)", () => {
    expect(labelOf("ollama")).toBe("Ollama");
    expect(labelOf("gone")).toBe("gone");
    expect(labelOf(null)).toBe("");
    // Only Ollama's own id reads as Ollama.
    expect(kindOf("ollama")).toBe("ollama");
    expect(kindOf("gone")).toBe("openai");
    expect(ollamaBaseUrl()).toBe("http://localhost:11434");
    // Anthropic's fixed id reads as Anthropic.
    expect(kindOf("anthropic")).toBe("anthropic");
    expect(labelOf("anthropic")).toBe("Anthropic");
  });
});

describe("which connections the model listing asks", () => {
  it("asks Ollama, one with a key, and one on a server of its own", () => {
    expect(isListable(conn("ollama"), {})).toBe(true);
    expect(isListable(conn("lm-studio", { base_url: "http://localhost:1234/v1" }), {})).toBe(true);
    expect(isListable(conn("openai", { base_url: "https://api.openai.com/v1" }), { openai: true })).toBe(true);
  });

  it("skips OpenAI itself without a key, and anything switched off", () => {
    expect(isListable(conn("openai", { base_url: "https://api.openai.com/v1" }), {})).toBe(false);
    expect(isListable(conn("ollama", { enabled: false }), {})).toBe(false);
    expect(isListable(conn("openai", { enabled: false }), { openai: true })).toBe(false);
  });

  it("asks a hosted preset only with a key, unless it points somewhere else", () => {
    const gemini = conn("gemini", { preset: "gemini", base_url: "https://generativelanguage.googleapis.com/v1beta/openai/" });
    expect(isListable(gemini, {})).toBe(false);
    expect(isListable(gemini, { gemini: true })).toBe(true);
    const openrouter = conn("openrouter", { preset: "openrouter", base_url: "https://openrouter.ai/api/v1/" });
    expect(isListable(openrouter, {})).toBe(false);
    // A preset connection moved to a local server is judged by its URL.
    expect(isListable(conn("openai", { preset: "openai", base_url: "http://localhost:1234/v1" }), {})).toBe(true);
    expect(isListable(conn("lan", { preset: "lmstudio", base_url: "http://localhost:1234/v1" }), {})).toBe(true);
  });

  it("asks Anthropic once it has a key or this computer's sign-in", () => {
    const anthropic = (fields: Partial<ProviderConnection> = {}) =>
      conn("anthropic", { kind: "anthropic", base_url: "https://api.anthropic.com", ...fields });
    expect(isListable(anthropic(), {})).toBe(false);
    expect(isListable(anthropic(), { anthropic: true })).toBe(true);
    expect(isListable(anthropic({ options_json: '{"machine_auth":true}' }), {})).toBe(true);
    expect(isListable(anthropic({ enabled: false }), { anthropic: true })).toBe(false);
  });
});

describe("pickerLabel", () => {
  it("keeps a local connection's own name, and puts any other under Cloud & API", () => {
    const conns = [conn("ollama", { name: "Living room PC" }), conn("c1", { name: "OpenAI" })];
    expect(["ollama", "c1", null].map((id) => pickerLabel(id, conns))).toEqual(["Living room PC", "Cloud & API (OpenAI)", ""]);
  });
});

describe("sourceLabel", () => {
  it("names the local providers, and any other by its connection", () => {
    const conns = [
      conn("ollama", { name: "Ollama" }),
      conn("openai", { name: "OpenAI" }),
      conn("anthropic", { kind: "anthropic", name: "Anthropic" }),
      conn("engine", { kind: "engine", name: "Loach Engine" }),
    ];
    expect(conns.map((c) => sourceLabel(c.id, conns))).toEqual(["Ollama", "Cloud & API (OpenAI)", "Cloud & API (Anthropic)", "Loach Engine"]);
  });
});

describe("the model a connection's new chat starts on", () => {
  const model = (provider: string, id: string) => ({ id, label: id, provider }) as ModelInfo;
  const models = [
    model("gemini", "gemini-embedding-2"),
    model("gemini", "gemini-3.8-flash"),
    model("gemini", "gemini-helium"),
    model("lan", "text-embedding-nomic"),
    model("lan", "qwen3-8b"),
  ];
  const conns = [conn("gemini", { preset: "gemini" }), conn("lan", { preset: "lmstudio" })];

  it("takes the preset's first recommendation the connection lists", () => {
    expect(suggestedModelFor("gemini", models, conns)).toBe("gemini-helium");
    expect(suggestedModelFor("gemini", models.filter((m) => m.id !== "gemini-helium"), conns)).toBe("gemini-3.8-flash");
  });

  it("else its first chat model, and nothing while it lists none", () => {
    expect(suggestedModelFor("lan", models, conns)).toBe("qwen3-8b");
    expect(suggestedModelFor("gemini", [model("gemini", "gemini-embedding-2"), model("gemini", "gemini-3.6-flash")], [])).toBe(
      "gemini-3.6-flash",
    );
    expect(suggestedModelFor("vllm", models, conns)).toBeUndefined();
  });

  it("starts an Anthropic chat on the current Opus while it's listed", () => {
    const anthropic = [conn("anthropic", { kind: "anthropic" })];
    const claude = [model("anthropic", "claude-fable-5-2"), model("anthropic", "claude-opus-5-5"), model("anthropic", "claude-haiku-5-5")];
    expect(suggestedModelFor("anthropic", claude, anthropic)).toBe("claude-opus-5-5");
    expect(suggestedModelFor("anthropic", claude.filter((m) => m.id !== "claude-opus-5-5"), anthropic)).toBe("claude-fable-5-2");
  });
});
