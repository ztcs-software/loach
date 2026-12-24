// Each connection that can't list its models says why, by itself.
//
// Only the first failure was kept: with Ollama stopped, a revoked cloud key's
// error showed nowhere, and its section left the Models page.

import { describe, it, expect, vi } from "vitest";

const providerModels = vi.hoisted(() =>
  vi.fn(async (id: string) => {
    if (id === "ollama") throw new Error("connection refused");
    if (id === "cloud") throw "HTTP 401";
    return [{ id: "m", label: "m", provider: id }];
  }),
);
vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, providerModels };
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

  // One server that took its time to fail held every other list back.
  it("shows each list as it arrives, and keeps the old one of a server still asked", async () => {
    let answer = (_: { id: string; label: string; provider: string }[]) => {};
    useProvidersStore.setState({ connections: [connection("slow", "openai"), connection("fine", "openai")], keySet: { slow: true, fine: true } });
    useModelsStore.setState({ models: [{ id: "old", label: "old", provider: "slow" }] });
    providerModels.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const done = useModelsStore.getState().refresh();
    await vi.waitFor(() => expect(useModelsStore.getState().models.map((m) => m.id)).toEqual(["old", "m"]));
    expect(useModelsStore.getState().loading).toBe(true);
    answer([{ id: "new", label: "new", provider: "slow" }]);
    await done;
    expect(useModelsStore.getState().models.map((m) => m.id)).toEqual(["new", "m"]);
    expect(useModelsStore.getState().loading).toBe(false);
  });

  // Every chat opened mounts the header's model picker.
  it("isn't listed again for a picker until a connection changes", async () => {
    const { ensureListed } = useModelsStore.getState();
    useProvidersStore.setState({ connections: [connection("fine", "openai")] });
    providerModels.mockClear();
    ensureListed();
    ensureListed();
    await vi.waitFor(() => expect(useModelsStore.getState().loading).toBe(false));
    ensureListed();
    expect(providerModels).toHaveBeenCalledTimes(1);
    useProvidersStore.setState({ connections: [connection("fine", "openai")] });
    ensureListed();
    expect(providerModels).toHaveBeenCalledTimes(2);
  });
});
