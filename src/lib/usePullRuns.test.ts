// The send guard's view of downloads (`getLivePullFor` / `getFailedPullFor`):
// a chat on a model still downloading — or whose download failed, was
// cancelled or paused — is told so instead of sending into a 404. Pulls run
// on two connections now, the built-in engine and Ollama, so a run counts
// only for its own connection, and only Ollama's names compare with
// `:latest` filled in.

import { describe, it, expect, beforeEach } from "vitest";
import { getFailedPullFor, getLivePullFor } from "./usePullRuns";
import { useModelsStore, type AdminProgress } from "@/stores/modelsStore";
import type { ModelInfo } from "@/types";

const run = (provider: string, target: string, finished: AdminProgress["finished"]): AdminProgress => ({
  kind: "pull",
  provider,
  target,
  status: finished ?? "downloading",
  total: 100,
  completed: 40,
  finished,
  error: null,
});

const installed = (provider: string, id: string): ModelInfo => ({ id, label: id, provider });

beforeEach(() => {
  useModelsStore.setState({ runs: {}, models: [] });
});

describe("the pull guard", () => {
  it("holds a built-in chat while its model downloads, and lets it go once installed", () => {
    useModelsStore.setState({ runs: { a: run("builtin", "Qwen3.5-2B-GGUF", null) } });
    expect(getLivePullFor("builtin", "Qwen3.5-2B-GGUF")?.target).toBe("Qwen3.5-2B-GGUF");
    useModelsStore.setState({ models: [installed("builtin", "Qwen3.5-2B-GGUF")] });
    expect(getLivePullFor("builtin", "Qwen3.5-2B-GGUF")).toBeNull();
  });

  it("counts a run only for its own connection", () => {
    useModelsStore.setState({ runs: { a: run("ollama", "qwen3:8b", null), b: run("builtin", "Qwen3-0.6B-GGUF", "error") } });
    // An Ollama pull doesn't hold a built-in chat on a model of that name…
    expect(getLivePullFor("builtin", "qwen3:8b")).toBeNull();
    // …nor a built-in failure an Ollama chat, nor an OpenAI-compatible one.
    expect(getFailedPullFor("ollama", "Qwen3-0.6B-GGUF")).toBeNull();
    expect(getFailedPullFor("lm-studio", "Qwen3-0.6B-GGUF")).toBeNull();
    expect(getFailedPullFor("builtin", "Qwen3-0.6B-GGUF")?.finished).toBe("error");
    // Installed under the other connection isn't installed here.
    useModelsStore.setState({ models: [installed("ollama", "Qwen3-0.6B-GGUF")] });
    expect(getFailedPullFor("builtin", "Qwen3-0.6B-GGUF")?.finished).toBe("error");
  });

  it("fills in :latest for Ollama only", () => {
    useModelsStore.setState({ runs: { a: run("ollama", "llama3", null), b: run("builtin", "Phi:latest", null) } });
    expect(getLivePullFor("ollama", "llama3:latest")).not.toBeNull();
    expect(getLivePullFor("builtin", "Phi")).toBeNull();
  });

  it("treats a paused download as not finished — and the latest attempt wins", () => {
    useModelsStore.setState({ runs: { a: run("builtin", "Qwen3.5-2B-GGUF", "paused") } });
    expect(getLivePullFor("builtin", "Qwen3.5-2B-GGUF")).toBeNull();
    expect(getFailedPullFor("builtin", "Qwen3.5-2B-GGUF")?.finished).toBe("paused");
    // Resumed: a new run, live again, and nothing failed.
    useModelsStore.setState((s) => ({ runs: { ...s.runs, b: run("builtin", "Qwen3.5-2B-GGUF", null) } }));
    expect(getLivePullFor("builtin", "Qwen3.5-2B-GGUF")).not.toBeNull();
    expect(getFailedPullFor("builtin", "Qwen3.5-2B-GGUF")).toBeNull();
  });
});
