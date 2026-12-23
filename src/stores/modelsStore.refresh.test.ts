// Each connection that can't list its models says why, by itself.
//
// Only the first failure was kept: with Ollama stopped, a revoked cloud key's
// error showed nowhere, and its section left the Models page.

import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    providerModels: vi.fn(async (id: string) => {
      if (id === "ollama") throw new Error("connection refused");
      if (id === "cloud") throw "HTTP 401";
      return [{ id: "m", label: "m", provider: id }];
    }),
  };
});

import { useModelsStore } from "./modelsStore";
import { useProvidersStore } from "./providersStore";

const connection = (id: string, kind: "ollama" | "openai") => ({
  id, kind, preset: null, name: id, base_url: `http://${id}`,
  enabled: true, sort_order: 0, options_json: null, created_at: 0, updated_at: 0,
});

describe("listing models", () => {
  it("keeps every connection's own error, and the lists that came", async () => {
    useProvidersStore.setState({
      connections: [connection("ollama", "ollama"), connection("cloud", "openai"), connection("fine", "openai")],
      keySet: { cloud: true, fine: true },
    });
    await useModelsStore.getState().refresh();
    const s = useModelsStore.getState();
    expect(s.failed).toEqual({ ollama: "connection refused", cloud: "HTTP 401" });
    expect(s.models.map((m) => m.provider)).toEqual(["fine"]);
  });
});
