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

  it("says that Internet cutoff is on, whatever the host is called", () => {
    const raw =
      "Internet cutoff is on, so Loach isn't connecting to dns.timeout.example, which is outside your local network. You can turn it off in Settings → Security.";
    expect(formatProviderError({ provider: "openai", label: "OpenAI", raw })).toBe(`OpenAI — ${raw}`);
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

  it("names what doesn't fit when it isn't the conversation", () => {
    const says = (raw: string) =>
      formatProviderError({ provider: "ollama", label: "Ollama", raw, contextFull: "your instructions are too long." });
    expect(says("the input length exceeds the context length")).toBe("Ollama — your instructions are too long.");
    expect(says("connection refused")).not.toContain("instructions");
  });

  it("says so when the server went away mid-reply", () => {
    // What a reply read when Loach Engine was killed during it.
    const out = formatProviderError({
      provider: "engine", label: "Loach Engine",
      raw: "stream error: error decoding response body",
    });
    expect(out).toBe("Loach Engine — the connection dropped during the reply. Send again to retry.");
  });

  it("adds the server's own reason to a status code's advice", () => {
    const says = (raw: string) => formatProviderError({ provider: "openai", label: "X", raw });
    expect(says('OpenAI HTTP 404 Not Found: {"error":{"message":"No endpoints found that support tool use","code":404}}')).toBe(
      "X — endpoint or model not found. Check the model name and URL. The server said: No endpoints found that support tool use",
    );
    expect(says(`Ollama HTTP 500 Internal Server Error: ${JSON.stringify({ error: "llama runner process\n has terminated" })}`)).toBe(
      "X — the upstream server returned an error. Try again later. The server said: llama runner process has terminated",
    );
    // Gemini sends an array; others plain text, or a proxy's HTML page.
    expect(says('OpenAI HTTP 429 Too Many Requests: [{"error":{"message":"10 requests a minute"}}]')).toContain("said: 10 requests a minute");
    expect(says("OpenAI HTTP 503 Service Unavailable: loading model")).toContain("said: loading model");
    expect(says("OpenAI HTTP 502 Bad Gateway: <html><h1>502</h1></html>")).toBe("X — the upstream server returned an error. Try again later.");
    expect(says(`OpenAI HTTP 500 Internal Server Error: ${"x".repeat(5000)}`).length).toBeLessThan(450);
  });

  it("doesn't call an account without credit rate limited", () => {
    const out = formatProviderError({
      provider: "openai", label: "OpenAI",
      raw: 'OpenAI HTTP 429 Too Many Requests: {"error":{"message":"You exceeded your current quota.","type":"insufficient_quota","code":"insufficient_quota"}}',
    });
    expect(out).toContain("the account is out of credit");
    expect(out).not.toContain("Wait a moment");
  });

  it("keeps the reason in Anthropic's rate limit message", () => {
    const raw = "Anthropic's rate limit was reached. Wait a moment and try again (50 requests per minute)";
    expect(formatProviderError({ provider: "anthropic", label: "Anthropic", raw })).toBe(`Anthropic — ${raw}`);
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
