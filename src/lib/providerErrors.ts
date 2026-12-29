// Friendly formatting for provider error strings.
//
// Why this exists: when a chat stream fails, the user used to see the raw
// error message in their transcript, e.g. `_⚠ Connection refused (os error 61)_`.
// Useful in DevTools, useless to a non-developer trying to figure out what to
// do next. This module converts those into a sentence the user can act on:
//
//   _⚠ Ollama (http://localhost:11434) — could not reach the endpoint. Is it running?_
//   _⚠ OpenAI — API key invalid or expired. Re-enter your key in Settings._
//
// The mapping is heuristic on the raw error string because the providers
// don't surface structured error codes through our IPC layer — they ship a
// `format!("…")` from Rust. If we tighten the type later this module is the
// natural place for the upgrade. The fallthrough keeps the original message
// so we never lose information.

import { BUILTIN_ID, type ProviderId } from "@/types";

interface Mapping {
  /** Substrings searched in the raw error message (lowercased). The order of
   *  the rules matters — first match wins, so put the most specific ones
   *  first. */
  match: string[];
  /** Function building the friendly tail of the message. Receives the
   *  original raw message in case the rendition wants to splice in detail. */
  build: (raw: string) => string;
}

/** What the server itself said in an HTTP error (`Ollama HTTP 500 …: <body>`):
 *  its JSON body's message, or a plain-text body. `null` when there's none, or
 *  only an HTML page. */
function serverReason(raw: string): string | null {
  const body = /\bHTTP \d{3}\b[^:]*:\s*([\s\S]+)$/.exec(raw)?.[1];
  if (!body || body.startsWith("<")) return null;
  let reason: unknown = body;
  try {
    const json = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
    reason = json.error?.message ?? json.error ?? json.message ?? json.detail;
  } catch {
    // Plain text.
  }
  if (typeof reason !== "string") return null;
  // One line: the note it goes into is one.
  const line = reason.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line || null;
}

/** `advice`, then the server's own reason: a status code alone covers causes
 *  the advice doesn't fit. */
function withReason(advice: string): (raw: string) => string {
  return (raw) => {
    const reason = serverReason(raw);
    return reason ? `${advice} The server said: ${reason}` : advice;
  };
}

const CONTEXT_FULL: Mapping = {
  // Not "max_tokens": a model refusing that parameter, or a cap set above
  // its output limit, is not an over-long conversation.
  match: ["context length", "context window", "maximum context"],
  build: () => "the conversation is too long for this model's context window. Start a new chat or pick a model with a bigger window.",
};

const MAPPINGS: Mapping[] = [
  // The backend's refusal while Internet cutoff is on (`cutoff.rs`). First:
  // it names the host, which may hold any of the words below.
  {
    match: ["internet cutoff is on"],
    build: (raw) => raw,
  },
  // The built-in engine's errors are worded by the backend already, with a
  // hint per Lemonade error code (`providers/builtin.rs::describe_error`):
  // passed through, or `model_not_found` would read as a URL to check.
  {
    match: ["built-in engine"],
    build: (raw) => raw,
  },
  // Worded by the backend too, with Anthropic's own reason
  // (`providers/anthropic.rs::describe_api_error`).
  {
    match: ["anthropic's rate limit"],
    build: (raw) => raw,
  },
  // The backend's own hint on a 401/403 when it withheld the bearer over
  // cleartext to a non-loopback host (`providers/openai.rs`). Ahead of the
  // status rules, or it reads just like a wrong key.
  {
    match: ["api key withheld"],
    build: () =>
      "API key withheld because the base URL is http:// to another machine. Switch to https:// to authenticate.",
  },
  // The backend's hint on a 401/403 when the connection has no key to send
  // (`providers/openai.rs`, `missing_key_note`): a restored backup carries
  // none, and the status rule below read that as a wrong key.
  {
    match: ["has no api key for this connection"],
    build: () => "Loach has no API key for this connection. Add one in Settings → Providers.",
  },
  // Out of memory while loading or running the model. Ollama reports it as a
  // 500 whose body carries the runner's text ("cudaMalloc failed: out of
  // memory", "model requires more system memory … than is available",
  // "unable to allocate CUDA0 buffer"), so it must beat the generic 5xx rule.
  {
    match: ["out of memory", "requires more system memory", "cudamalloc", "unable to allocate"],
    build: () =>
      "ran out of memory loading or running the model. Lower the context length or pick a smaller model.",
  },
  // Network connectivity. `os error 61` is BSD/macOS ECONNREFUSED; `os error
  // 10061` is Windows WSAECONNREFUSED; the reqwest stringification always
  // includes the human "Connection refused" tail too. The TLS/cert family is
  // a separate bucket because the user-actionable fix is different.
  {
    match: [
      "connection refused",
      "econnrefused",
      "tcp connect error",
      "failed to connect",
      "could not connect",
    ],
    build: () => "could not reach the endpoint. Is it running and the URL correct?",
  },
  {
    match: ["dns", "name resolution", "name or service not known", "no such host"],
    build: () => "could not resolve the host name. Check the URL for typos.",
  },
  {
    match: ["timed out", "timeout", "deadline"],
    build: () => "the request timed out. Try again or pick a smaller request.",
  },
  {
    match: ["tls", "ssl", "certificate", "invalid peer", "x509"],
    build: () => "TLS/certificate error. The endpoint's HTTPS configuration may be broken.",
  },
  // The server went away mid-reply (the built-in engine or Ollama crashed or
  // was stopped): reqwest reports the cut-off body as a decoding error. The
  // built-in engine restarts on its own, so sending again is the fix.
  {
    match: ["error decoding response body"],
    build: () => "the connection dropped during the reply. Send again to retry.",
  },
  // HTTP status codes. Order matters: we want `429` to match before
  // `400-4xx` if we ever add a generic bucket. Currently each row is exact.
  {
    match: ["401", "unauthorized"],
    build: () => "API key invalid or expired. Re-enter your key in Settings.",
  },
  {
    match: ["403", "forbidden"],
    build: withReason("API key not authorized for this endpoint or model."),
  },
  {
    match: ["404", "not found"],
    build: withReason("endpoint or model not found. Check the model name and URL."),
  },
  // OpenAI's 429 for an account with nothing left to spend, which no wait
  // fixes; others send a 402.
  {
    match: ["insufficient_quota", "payment required"],
    build: withReason("the account is out of credit or over its spending limit. Check its billing with the provider."),
  },
  {
    match: ["429", "rate limit", "too many requests"],
    build: withReason("rate limited. Wait a moment and try again."),
  },
  {
    match: ["500", "502", "503", "504", "internal server error", "bad gateway", "service unavailable"],
    build: withReason("the upstream server returned an error. Try again later."),
  },
  CONTEXT_FULL,
];

// Match a single needle against the lowercased error string. Purely numeric
// needles (HTTP status codes) match only as standalone tokens, so a port
// (`:5000`), a model name (`gpt-4o-2024`), or a byte count can't be mistaken
// for a status code. Word needles keep plain substring matching. We avoid
// regex lookbehind for older-WebKit (macOS) compatibility.
function matchNeedle(hay: string, needle: string): boolean {
  if (/^\d+$/.test(needle)) {
    return new RegExp(`(^|\\D)${needle}(\\D|$)`).test(hay);
  }
  return hay.includes(needle);
}

/** A note Loach writes at the end of a reply for the user, in the line
 *  format below — an error, an interrupted or cut-off reply — alone or
 *  after a blank line. */
const TRAILING_NOTE = /(?:^|\n\n)_⚠ [^\n]*_\s*$/;

/** Appended to a reply the provider ended at the max-tokens limit (`done`
 *  with `cut_off`), which otherwise passed for a finished answer. */
export const CUT_OFF_NOTE =
  "_⚠ Cut off at the Max Tokens limit — raise it in Parameters (Advanced view) for a longer reply._";

/** Appended to a reply that paused at the chat's round limit (`done` with
 *  `cut_off: "rounds"`): its last round went out without tools, so the
 *  model may have stopped short of the task. The reply carries a Continue
 *  button. */
export const ROUNDS_NOTE =
  "_⚠ Paused at this chat's limit of tool rounds — press Continue to let it carry on (an agent can raise the limit)._";

/** Appended instead when the prompt and reply filled the context window
 *  first (`cut_off: "context"`). Ollama reports that as the same `length`
 *  stop, so it read as the Max Tokens note, and raising Max Tokens did
 *  nothing. `tools`: the chat sends tool definitions, which go out with
 *  every request and can take most of a small window on their own. An
 *  OpenAI-compatible server ignores Loach's Context Length. */
export function contextFullNote(opts: { provider: ProviderId; tools: boolean }): string {
  // Ollama and the built-in engine load the model with Loach's Context Length.
  const fix =
    opts.provider === "ollama" || opts.provider === BUILTIN_ID
      ? "raise Context Length in Parameters"
      : "raise the model's context length on its server";
  const tools = opts.tools ? ", or turn off tools you don't use in Settings → Tools" : "";
  return `_⚠ Cut off: the context window is full — ${fix}${tools}._`;
}

/**
 * An assistant turn as the model should get it back in the history: without
 * the notes Loach added for the user. Replayed, a "_⚠ Couldn't reach Ollama_"
 * read to the model as its own last answer, which it then apologised for, on
 * every later turn. `""` when nothing else is left; callers drop that turn.
 */
export function replayableReply(content: string): string {
  let out = content;
  while (TRAILING_NOTE.test(out)) out = out.replace(TRAILING_NOTE, "");
  return out.trimEnd();
}

/**
 * Build the `_⚠ … _` Markdown-italicised error line that ends up inside the
 * assistant message bubble. The line is always:
 *
 *   `_⚠ <Connection>[ (<url>)] — <friendly>_`
 *
 * named by the connection's own name (`label`; its id when the call site has
 * none), with an optional bracketed URL when the call site knows it. When no
 * rule matches, the friendly tail is just the original `raw` message — we
 * never blank out information the provider gave us.
 */
export function formatProviderError(opts: {
  provider: ProviderId;
  label?: string;
  baseUrl?: string;
  raw: string;
  /** Said instead when the context window overflowed: a new chat doesn't
   *  help when it's the instructions that don't fit. */
  contextFull?: string;
}): string {
  const { provider, baseUrl, raw } = opts;
  const label = opts.label || provider;
  const hay = raw.toLowerCase();
  const matched = MAPPINGS.find((m) =>
    m.match.some((needle) => matchNeedle(hay, needle)),
  );
  const friendly =
    matched === CONTEXT_FULL && opts.contextFull ? opts.contextFull : matched ? matched.build(raw) : raw;
  // Strip a leading "Error: " that the Rust side sometimes prepends —
  // looks odd next to our own "_⚠" prefix.
  const tidy = friendly.replace(/^error:\s*/i, "");
  // We only show the base URL when we have one; OpenAI's default endpoint
  // is well-known so the URL is mostly useful for self-hosted setups, but
  // it doesn't hurt to surface it consistently.
  const where = baseUrl ? ` (${baseUrl})` : "";
  return `${label}${where} — ${tidy}`;
}
