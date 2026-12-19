// Coverage for the guard that refuses a send while the session's model is
// still downloading.
//
// The guard exists because onboarding pins a model at pull *start* and lets the
// user carry on, so their first message can land before the tag exists; Ollama
// answers 404 and the UI renders "endpoint or model not found. Check the model
// name and URL", which sends a brand-new user off to debug a correct URL.
//
// It has to be narrow, though. A run's `target` is only a string, so matching
// on it alone also blocked two cases where the model answers perfectly well:
// re-pulling an already-installed tag (the normal way to update one — Ollama
// serves the resident copy until the new manifest lands), and an OpenAI-
// compatible session whose model id happens to equal a tag being pulled.
//
// Pulls run on the built-in engine too: a run counts only for its own
// connection, and a paused download holds the send like a failed one.

import { describe, it, expect, beforeEach } from "vitest";
import { useChatStore, __testing } from "./chatStore";
import { useModelsStore, type AdminProgress } from "./modelsStore";
import type { ModelInfo, Session } from "@/types";

const session = (over: Partial<Session>): Session =>
  ({
    id: "sess-A",
    title: "A",
    provider: "ollama",
    model: "llama3:8b",
    system_prompt: null,
    params_json: null,
    space_id: null,
    pinned_at: null,
    archived_at: null,
    forked_from_session_id: null,
    label: null,
    folder_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  }) as Session;

const livePull = (target: string, provider = "ollama"): AdminProgress =>
  ({
    kind: "pull",
    provider,
    target,
    status: "downloading",
    total: 100,
    completed: 42,
    finished: null,
    error: null,
  }) as AdminProgress;

const installed = (id: string, provider = "ollama"): ModelInfo => ({
  id,
  label: id,
  provider,
});

function setup(over: Partial<Session>, models: ModelInfo[] = []) {
  __testing.resetForTests();
  useModelsStore.setState({
    runs: { "run-1": livePull("llama3:8b") },
    models,
  } as never);
  useChatStore.setState({
    sessions: [session(over)],
    activeSessionId: "sess-A",
    messages: { "sess-A": [] },
    runningTask: null,
    queue: [],
  } as never);
}

/** Whatever the send ends up doing past the guard (there's no Tauri backend
 *  under vitest), all these cases care about is whether it was the guard that
 *  stopped it. */
const sendError = () =>
  useChatStore
    .getState()
    .sendUserMessage("hi", [])
    .then(
      () => "",
      (e: unknown) => String(e),
    );

describe("sendUserMessage model-download guard", () => {
  beforeEach(() => {
    useModelsStore.setState({ runs: {}, models: [] } as never);
  });

  it("blocks the send while the pinned tag is downloading for the first time", async () => {
    setup({});
    await expect(useChatStore.getState().sendUserMessage("hi", [])).rejects.toThrow(
      /still downloading \(42%\)/,
    );
  });

  it("allows the send when the tag is already installed (a re-pull to update)", async () => {
    setup({}, [installed("llama3:8b")]);
    expect(await sendError()).not.toMatch(/still downloading/);
  });

  it("allows the send for a non-Ollama session whose model id collides", async () => {
    setup({ provider: "openai", model: "llama3:8b" });
    expect(await sendError()).not.toMatch(/still downloading/);
  });

  // Ollama lists a bare tag as `<name>:latest`, and a pull's target is
  // spelled however it was typed.
  it("reads a bare tag and its :latest as one model", async () => {
    setup({ model: "llama3" }, [installed("llama3:latest")]);
    useModelsStore.setState({ runs: { "run-1": livePull("llama3") } } as never);
    expect(await sendError()).not.toMatch(/still downloading/);

    setup({ model: "llama3:latest" });
    useModelsStore.setState({ runs: { "run-1": livePull("llama3") } } as never);
    expect(await sendError()).toMatch(/still downloading/);
  });

  // F7-06: a pull that failed (or was cancelled) left the chat on a tag that
  // never landed, and the send went on to Ollama's 404.
  describe("after the download failed", () => {
    const failed: AdminProgress = { ...livePull("llama3:8b"), finished: "error", error: "disk full" };

    it("blocks the send and says why", async () => {
      setup({});
      useModelsStore.setState({ runs: { "run-1": failed } } as never);
      expect(await sendError()).toMatch(/didn't finish downloading \(disk full\)/);
    });

    it("reports a retry still running as downloading", async () => {
      setup({});
      useModelsStore.setState({ runs: { "run-1": failed, "run-2": livePull("llama3:8b") } } as never);
      expect(await sendError()).toMatch(/still downloading/);
    });

    it("lets the send through once the model is installed after all", async () => {
      setup({}, [installed("llama3:8b")]);
      useModelsStore.setState({ runs: { "run-1": failed } } as never);
      expect(await sendError()).not.toMatch(/didn't finish|still downloading/);
    });
  });
});

describe("the guard on the built-in engine", () => {
  const model = "Qwen3.5-2B-GGUF";

  it("blocks a built-in chat while its model downloads, and not an Ollama one of that name", async () => {
    setup({ provider: "builtin", model });
    useModelsStore.setState({ runs: { "run-1": livePull(model, "builtin") } } as never);
    expect(await sendError()).toMatch(/still downloading \(42%\)/);

    setup({ provider: "ollama", model });
    useModelsStore.setState({ runs: { "run-1": livePull(model, "builtin") } } as never);
    expect(await sendError()).not.toMatch(/still downloading/);
  });

  it("says a paused download needs resuming", async () => {
    setup({ provider: "builtin", model });
    useModelsStore.setState({ runs: { "run-1": { ...livePull(model, "builtin"), finished: "paused" } } } as never);
    expect(await sendError()).toMatch(/paused partway through downloading/);
  });

  it("lets the send through once the engine lists the model", async () => {
    setup({ provider: "builtin", model }, [installed(model, "builtin")]);
    useModelsStore.setState({ runs: { "run-1": livePull(model, "builtin") } } as never);
    expect(await sendError()).not.toMatch(/still downloading|paused/);
  });
});
