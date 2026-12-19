// The Anthropic connection (`src-tauri/src/providers/anthropic.rs`): its
// options, the model a chat on it starts on, and the pages its card links to.

import type { ProviderConnection } from "@/types";

/** The Anthropic connection's options. Mirrors `providers/anthropic.rs`'s
 *  `Options`; a connection without them has the defaults. */
export interface AnthropicOptions {
  /** A request Claude declines is retried on the model Anthropic recommends
   *  for that kind of refusal, in the same reply (D8). */
  fallbacks: boolean;
  /** Use this computer's Anthropic sign-in (`ant auth login`, or
   *  `ANTHROPIC_API_KEY` in the environment) instead of the stored key. */
  machine_auth: boolean;
}

export const DEFAULT_ANTHROPIC_OPTIONS: AnthropicOptions = { fallbacks: true, machine_auth: false };

/** `c`'s options: what its row stores, over the defaults. */
export function anthropicOptions(c: Pick<ProviderConnection, "options_json"> | undefined): AnthropicOptions {
  let stored: unknown = null;
  try {
    stored = c?.options_json ? JSON.parse(c.options_json) : null;
  } catch {
    stored = null;
  }
  const o = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  return {
    fallbacks: typeof o.fallbacks === "boolean" ? o.fallbacks : DEFAULT_ANTHROPIC_OPTIONS.fallbacks,
    machine_auth: typeof o.machine_auth === "boolean" ? o.machine_auth : DEFAULT_ANTHROPIC_OPTIONS.machine_auth,
  };
}

/** The models a chat on Anthropic starts on, best first, when nothing else
 *  names one (`rankChatModels`): the current Opus. */
export const ANTHROPIC_DEFAULT_MODELS: readonly string[] = ["claude-opus-5-5"];

/** Max Tokens on an Anthropic chat that sets none: room for the thinking as
 *  well as the reply. The backend caps it at the model's own. */
export const ANTHROPIC_MAX_TOKENS = 64000;

/** Where an API key is created (the Claude Console). */
export const ANTHROPIC_KEY_URL = "https://platform.claude.com/keys/api-keys";
/** The `ant` command-line tool's sign-in, which the card's switch uses. */
export const ANTHROPIC_SIGN_IN_URL = "https://platform.claude.com/docs/en/cli-sdks-libraries/cli/authentication";
/** How refusal fallbacks work and are billed. */
export const ANTHROPIC_FALLBACKS_URL = "https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback";
