// A retried download replaces the runs of that model that ended without it.
//
// Onboarding never dismissed a failed pull, so each Retry of a download that
// failed (a full disk, a dropped connection) stacked another "Failed" row in
// its download strip above the new attempt.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    providerModels: vi.fn(async () => []),
    // Fails again at once.
    modelPull: vi.fn(async (args: { stream_id: string }, onEvent: (ev: unknown) => void) => {
      onEvent({ kind: "error", message: "disk full" });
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
  error: finished === "error" ? "disk full" : null,
});

beforeEach(() => {
  useSettingsStore.setState({ default_provider: "ollama", default_model: "" });
  useProvidersStore.setState({
    connections: [
      {
        id: "ollama", kind: "ollama", preset: null, name: "Ollama", base_url: "http://localhost:11434",
        enabled: true, sort_order: 0, options_json: null, created_at: 0, updated_at: 0,
      },
    ],
  });
});

describe("pulling a model again", () => {
  it("replaces its runs that failed, were cancelled or paused, and keeps every other run", async () => {
    useModelsStore.setState({
      runs: {
        // Ollama's `qwen3` is `qwen3:latest`, however each was typed.
        failed: pull("qwen3:latest", "error"),
        cancelled: pull("qwen3", "cancelled"),
        paused: pull("qwen3", "paused"),
        done: pull("qwen3", "ok"),
        otherTag: pull("qwen3:0.6b", "error"),
        otherConnection: pull("qwen3", "error", "builtin"),
      },
    });

    await useModelsStore.getState().pullModel("qwen3");

    const runs = useModelsStore.getState().runs;
    const ids = Object.keys(runs);
    expect(ids.slice(0, 3)).toEqual(["done", "otherTag", "otherConnection"]);
    expect(ids).toHaveLength(4);
    // The new attempt, which failed again: one "Failed" row, not four.
    expect(runs[ids[3]]).toMatchObject({ target: "qwen3", provider: "ollama", finished: "error" });
  });

  it("keeps a run of that model still going", async () => {
    useModelsStore.setState({ runs: { live: pull("qwen3:0.6b", null) } });

    await useModelsStore.getState().pullModel("qwen3:0.6b");

    expect(Object.keys(useModelsStore.getState().runs)).toContain("live");
    expect(Object.keys(useModelsStore.getState().runs)).toHaveLength(2);
  });
});
