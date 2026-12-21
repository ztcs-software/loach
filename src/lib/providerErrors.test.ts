// `formatProviderError` classifies raw Rust error strings by ordered
// substring rules. The regression-prone parts: rule ORDER (first match wins),
// the digit-boundary guard on bare status codes (a port or byte count must
// not read as an HTTP status), and never losing information on the
// fallthrough path.

import { describe, it, expect } from "vitest";
import { contextFullNote, formatProviderError, replayableReply } from "./providerErrors";
import type { ProviderId } from "@/types";

describe("formatProviderError", () => {
  it("formats the connection-refused family with provider label and URL", () => {
    const out = formatProviderError({
      provider: "ollama", label: "Ollama",
      baseUrl: "http://localhost:11434",
      raw: "tcp connect error: Connection refused (os error 10061)",
    });
    expect(out).toBe(
      "Ollama (http://localhost:11434) — could not reach the endpoint. Is it running and the URL correct?",
    );
  });

  it("omits the parenthesised URL when none is supplied", () => {
    const out = formatProviderError({ provider: "openai", label: "OpenAI", raw: "401 Unauthorized" });
    expect(out).toBe("OpenAI — API key invalid or expired. Re-enter your key in Settings.");
  });

  it("matches bare status codes only as standalone tokens", () => {
    // ":5000" contains "500" but digit-adjacent — must NOT classify as a
    // server error; with no other rule matching, the raw text passes through.
    const raw = "listening on :5000 went wrong somehow";
    const out = formatProviderError({ provider: "ollama", label: "Ollama", raw });
    expect(out).toBe(`Ollama — ${raw}`);

    // The same code as a standalone token DOES classify.
    expect(
      formatProviderError({ provider: "ollama", label: "Ollama", raw: "HTTP status 500 from upstream" }),
    ).toContain("the upstream server returned an error");
  });

  it("applies the first matching rule when several could fire", () => {
    // Both "timed out" and "429" appear; the timeout rule is declared first.
    const out = formatProviderError({
      provider: "openai", label: "OpenAI",
      raw: "request timed out after 429 ms",
    });
    expect(out).toContain("the request timed out");
    expect(out).not.toContain("rate limited");
  });

  it("keeps the withheld-key hint instead of reading as a wrong key", () => {
    const out = formatProviderError({
      provider: "openai", label: "OpenAI",
      baseUrl: "http://192.168.1.20:8000/v1",
      raw:
        'OpenAI HTTP 401 Unauthorized: {"error":"missing key"} (API key withheld because the ' +
        "base URL is http:// to a non-loopback host — switch to https:// to authenticate)",
    });
    expect(out).toContain("API key withheld");
    expect(out).toContain("https://");
    expect(out).not.toContain("invalid or expired");
  });

  it("says the connection has no key instead of calling it invalid", () => {
    const out = formatProviderError({
      provider: "openai", label: "OpenAI",
      raw:
        'OpenAI HTTP 401 Unauthorized: {"error":"missing key"} (Loach has no API key for this ' +
        "connection — add one in Settings → Providers)",
    });
    expect(out).toBe("OpenAI — Loach has no API key for this connection. Add one in Settings → Providers.");
  });

  it("classifies out-of-memory errors ahead of the generic 5xx rule", () => {
    for (const body of [
      "llama runner process has terminated: cudaMalloc failed: out of memory",
      "model requires more system memory (5.6 GiB) than is available (3.2 GiB)",
      "llama runner process has terminated: error loading model: unable to allocate CUDA0 buffer",
    ]) {
      const out = formatProviderError({
        provider: "ollama", label: "Ollama",
        raw: `Ollama HTTP 500 Internal Server Error: {"error":"${body}"}`,
      });
      expect(out, body).toContain("ran out of memory");
      expect(out, body).not.toContain("upstream server");
    }
  });

  it("classifies context-window overflows", () => {
    const out = formatProviderError({
      provider: "openai", label: "OpenAI",
      raw: "This model's maximum context length is 8192 tokens",
    });
    expect(out).toContain("too long for this model's context window");
  });

  it("says so when the server went away mid-reply", () => {
    // What a reply read when the built-in engine was killed during it.
    const out = formatProviderError({
      provider: "builtin", label: "Built-in",
      raw: "stream error: error decoding response body",
    });
    expect(out).toBe("Built-in — the connection dropped during the reply. Send again to retry.");
  });

  it("keeps the raw message on fallthrough, stripping a leading 'Error: '", () => {
    const out = formatProviderError({ provider: "ollama", label: "Ollama", raw: "Error: kaboom xyz" });
    expect(out).toBe("Ollama — kaboom xyz");
  });

  it("names the connection by its own name", () => {
    const out = formatProviderError({ provider: "lm-studio", label: "LM Studio", raw: "anything" });
    expect(out).toBe("LM Studio — anything");
  });

  it("falls back to the provider id without a name (a removed connection)", () => {
    const out = formatProviderError({
      provider: "lmstudio" as ProviderId,
      raw: "anything",
    });
    expect(out).toBe("lmstudio — anything");
  });
});

// F1-03: error lines were replayed to the model as its own last answer.
describe("replayableReply", () => {
  it("drops Loach's trailing notes and keeps what the model wrote", () => {
    expect(replayableReply("_⚠ Ollama (http://localhost:11434) — could not reach the endpoint._")).toBe("");
    expect(replayableReply("Partial answer\n\n_⚠ OpenAI — rate limited_")).toBe("Partial answer");
    expect(replayableReply("Text\n\n_⚠ Reply interrupted_\n\n_⚠ second_")).toBe("Text");
    expect(replayableReply("")).toBe("");
  });
  it("leaves a reply alone that only mentions a warning", () => {
    expect(replayableReply("Use _⚠ markers_ sparingly.")).toBe("Use _⚠ markers_ sparingly.");
    expect(replayableReply("Answer\n_⚠ not a note_\nmore")).toBe("Answer\n_⚠ not a note_\nmore");
  });
});

// A full context window was reported as the Max Tokens limit.
describe("contextFullNote", () => {
  it("points at the setting that applies, and at tools only where some went out", () => {
    expect(contextFullNote({ provider: "ollama", tools: true })).toBe(
      "_⚠ Cut off: the context window is full — raise Context Length in Parameters, or turn off tools you don't use in Settings → Tools._",
    );
    // Loach's Context Length isn't sent to an OpenAI-compatible server.
    expect(contextFullNote({ provider: "openai", tools: false })).toBe(
      "_⚠ Cut off: the context window is full — raise the model's context length on its server._",
    );
  });
  it("is a note the replay drops", () => {
    const note = contextFullNote({ provider: "ollama", tools: true });
    expect(replayableReply(`Partial\n\n${note}`)).toBe("Partial");
  });
});
