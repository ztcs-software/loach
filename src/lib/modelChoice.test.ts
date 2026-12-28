import { describe, it, expect } from "vitest";
import {
  decodeModelChoice,
  formatGb,
  fullOllamaTag,
  isEmbeddingModel,
  needsDefaultModel,
  rankChatModels,
} from "./modelChoice";
import type { ModelInfo } from "@/types";

describe("rankChatModels", () => {
  const m = (id: string): ModelInfo =>
    ({ id, label: id, provider: "openai" }) as ModelInfo;

  it("moves embedding and audio models behind chat models", () => {
    const ranked = rankChatModels([
      m("text-embedding-3-large"),
      m("whisper-1"),
      m("gpt-4o"),
      m("dall-e-3"),
      m("gpt-4o-mini"),
    ]);
    expect(ranked.map((x) => x.id)).toEqual([
      "gpt-4o",
      "gpt-4o-mini",
      "text-embedding-3-large",
      "whisper-1",
      "dall-e-3",
    ]);
  });

  it("moves Gemini's music, video, robotics and live-audio models behind its chat models", () => {
    const ranked = rankChatModels([
      m("models/lyria-3"),
      m("models/veo-4.0-generate"),
      m("models/gemini-3.8-flash-live"),
      m("models/gemini-robotics-er-2"),
      m("models/genie-4"),
      m("models/gemini-3.8-flash"),
    ]);
    expect(ranked[0].id).toBe("models/gemini-3.8-flash");
  });

  it("preserves the endpoint's order within each group", () => {
    const ranked = rankChatModels([m("zeta"), m("alpha"), m("mid")]);
    expect(ranked.map((x) => x.id)).toEqual(["zeta", "alpha", "mid"]);
  });

  it("keeps a lone non-chat-looking model rather than emptying the list", () => {
    const ranked = rankChatModels([m("my-embedded-llm")]);
    expect(ranked).toHaveLength(1);
  });

  it("puts a preset's preferred models first, in the preset's order", () => {
    const ranked = rankChatModels(
      [m("text-embedding-3-large"), m("gpt-6-luna"), m("gpt-6.2-sol"), m("gpt-6.3-astra")],
      ["gpt-6.3-astra", "gpt-6.2-sol"],
    );
    expect(ranked.map((x) => x.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "text-embedding-3-large"]);
  });

  it("skips a preferred model the endpoint doesn't list, and matches ids listed under models/", () => {
    const ranked = rankChatModels(
      [m("models/gemini-embedding-2"), m("models/gemini-3.6-flash"), m("models/gemini-3.8-flash")],
      ["gemini-helium", "gemini-3.8-flash"],
    );
    expect(ranked.map((x) => x.id)).toEqual(["models/gemini-3.8-flash", "models/gemini-3.6-flash", "models/gemini-embedding-2"]);
    expect(rankChatModels([m("a"), m("b")], ["missing"]).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("never lists a model twice when the preferences repeat one", () => {
    expect(rankChatModels([m("a"), m("b")], ["b", "b"]).map((x) => x.id)).toEqual(["b", "a"]);
  });
});

// Private Chat's and onboarding's pick skips these: after pulling one for the Library it was
// the newest model, so the pick, and the first send failed.
describe("isEmbeddingModel", () => {
  it("goes by capabilities once they're known", () => {
    expect(isEmbeddingModel("embeddinggemma:latest", ["embedding"])).toBe(true);
    expect(isEmbeddingModel("my-model:latest", ["embedding"])).toBe(true);
    expect(isEmbeddingModel("qwen3:8b", ["completion", "tools"])).toBe(false);
    // A chat model whose name happens to mention it.
    expect(isEmbeddingModel("embed-chat:7b", ["completion"])).toBe(false);
  });

  it("falls back to the name while they aren't", () => {
    expect(isEmbeddingModel("nomic-embed-text:latest", undefined)).toBe(true);
    expect(isEmbeddingModel("EmbeddingGemma:300m", [])).toBe(true);
    expect(isEmbeddingModel("bge-m3:latest", undefined)).toBe(true);
    expect(isEmbeddingModel("all-minilm:l6-v2", undefined)).toBe(true);
    expect(isEmbeddingModel("llama3.2:latest", undefined)).toBe(false);
  });
});

describe("needsDefaultModel", () => {
  const conns = [
    { id: "ollama", enabled: true },
    { id: "gemini", enabled: true },
    { id: "old", enabled: false },
  ];

  it("asks for one while \"Use most recent\" has no usable model", () => {
    expect(needsDefaultModel("recent", "ollama", "", conns)).toBe(true);
    expect(needsDefaultModel("recent", "removed", "gpt-6.2-sol", conns)).toBe(true);
    expect(needsDefaultModel("recent", "old", "m", conns)).toBe(true);
    expect(needsDefaultModel("garbage", "ollama", "", conns)).toBe(true);
  });

  it("keeps a default the user already has", () => {
    expect(needsDefaultModel("recent", "ollama", "gemma4:e2b", conns)).toBe(false);
    expect(needsDefaultModel("provider:ollama", "ollama", "", conns)).toBe(false);
    expect(needsDefaultModel("model:gemini:gemini-helium", "ollama", "", conns)).toBe(false);
  });
});

describe("formatGb", () => {
  it("keeps a decimal under 10 GB and rounds above it", () => {
    expect(formatGb(3.4)).toBe("3.4 GB");
    expect(formatGb(18.2)).toBe("18 GB");
  });
});

// The duplicate-pull guards compared tags exactly, so `llama3` pulled again
// while `llama3:latest` was still downloading.
describe("fullOllamaTag", () => {
  it("gives a bare name its :latest tag", () => {
    expect(fullOllamaTag("llama3")).toBe("llama3:latest");
    expect(fullOllamaTag(" llama3 ")).toBe("llama3:latest");
    expect(fullOllamaTag("hf.co/user/repo")).toBe("hf.co/user/repo:latest");
  });

  it("keeps an explicit tag, and doesn't read a registry port as one", () => {
    expect(fullOllamaTag("llama3:8b")).toBe("llama3:8b");
    expect(fullOllamaTag("llama3:latest")).toBe("llama3:latest");
    expect(fullOllamaTag("hf.co/user/repo:Q4_K_M")).toBe("hf.co/user/repo:Q4_K_M");
    expect(fullOllamaTag("localhost:5000/team/model")).toBe("localhost:5000/team/model:latest");
  });
});

// The default-model setting names a connection by id: any connection's, not
// only the two 1.8 knew. `preload.rs` reads it the same way.
describe("decodeModelChoice", () => {
  it("reads a pinned model on any connection, keeping colons in the model id", () => {
    expect(decodeModelChoice("model:ollama:llama3:8b")).toEqual({ kind: "model", provider: "ollama", model: "llama3:8b" });
    expect(decodeModelChoice("model:lm-studio:qwen/qwen3-8b")).toEqual({
      kind: "model",
      provider: "lm-studio",
      model: "qwen/qwen3-8b",
    });
  });

  it("reads a pin to any connection's most recent model", () => {
    expect(decodeModelChoice("provider:openai")).toEqual({ kind: "provider", provider: "openai" });
    expect(decodeModelChoice("provider:gemini-2")).toEqual({ kind: "provider", provider: "gemini-2" });
  });

  it("falls back to the most recent for anything else", () => {
    for (const choice of ["recent", "", "model:ollama:", "model:Not An Id:x", "provider:a/b", "provider:", "nonsense"]) {
      expect(decodeModelChoice(choice), choice).toEqual({ kind: "recent" });
    }
  });
});
