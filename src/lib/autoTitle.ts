import { cutText } from "@/lib/files";
import { logger } from "@/lib/logger";
import type { RunnerOptions } from "@/lib/memory";
import { clip } from "@/lib/memoryRules";
import { oneShotCap, runOneShot, thinkingOff } from "@/lib/oneShot";
import { isLocalProvider } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ProviderId } from "@/types";

// A chat is titled twice. When its first message is sent it takes that
// message, cut short (`placeholderTitle`), so the sidebar never waits. Once a
// reply has ended with the model idle, the model that wrote it is asked for a
// short title in the background — the memory extractor's slot: same model,
// same runner options (no reload), no thinking, a small token cap — and the
// placeholder is swapped for it. Any send cancels the call; the chat is asked
// again after the next reply.
//
// A document in Writer without a title waits in the same line (`titleDocument`
// in `lib/writerAi`): its placeholder is the empty title, shown as its first
// line.

/** Longest title kept from the model. */
const MAX_TITLE_CHARS = 60;

/** A longer answer is a sentence, not a title. */
const MAX_TITLE_WORDS = 10;

/** Answers that gave nothing usable (empty, a sentence, an error, a timeout)
 *  before a chat keeps its placeholder for the rest of the launch. A cancelled
 *  call doesn't count. */
const MAX_TRIES = 2;

/** Generous: a large model run mostly from RAM reads the prompt at tens of
 *  tokens a second, and a cloud one may reason first. */
const TITLE_TIMEOUT_MS = 60_000;

// The language asked for twice, in these words: with "in the language the
// user wrote in", gemma4:e4b titled an English chat about headphones in
// Spanish, five times out of five.
const TITLE_SYSTEM_PROMPT =
  "You name conversations. Reply with a short title for the conversation below: 2 to 6 words that say what it is about. " +
  "Write it in the same language as the user's message. No quotes, no emoji, no punctuation at the end, nothing but the title.";

const DOCUMENT_SYSTEM_PROMPT =
  "You name documents. Reply with a short title for the document below: 2 to 6 words that say what it is about. " +
  "Write it in the same language as the document. No quotes, no emoji, no punctuation at the end, nothing but the title.";

/** The title a chat takes the moment its first message is sent: that
 *  message, cut short. Also how a chat still wearing it is told from one the
 *  user named. `cutText`, not `slice`: half an emoji fails the rename's IPC
 *  decode. */
export function placeholderTitle(text: string): string {
  const raw = text.trim();
  return raw.length > 28 ? cutText(raw, 28).trimEnd() + "…" : raw;
}

/** Whether a chat still has the title Loach gave it — none yet, or its first
 *  message's placeholder — rather than one the user chose. */
export function wantsTitle(title: string, firstUserText: string): boolean {
  const t = title.trim();
  return t === "" || t === "New chat" || t === placeholderTitle(firstUserText);
}

/** The model's answer as a title, or `null` when it isn't one. Small models
 *  wrap it in quotes, markdown, a "Title:" label or a line of preamble. */
export function cleanTitle(raw: string): string | null {
  // Reasoning printed as text despite `think: false` — closed, or cut off by
  // the token cap.
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "");
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // "Sure! Here's a title:" on a line of its own, the title under it.
  const line = lines.find((l, i) => !(l.endsWith(":") && i < lines.length - 1)) ?? "";
  const trailing = /[\s.,;:…。、]+$/u;
  const title = line
    .replace(/^#+\s*/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[*_\s]+|[*_\s]+$/g, "")
    .replace(/^title\s*[:：-]\s*/i, "")
    .replace(trailing, "")
    .replace(/^["'“”„«»‘’「『]+|["'“”«»‘’」』]+$/g, "")
    .replace(trailing, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title || title.split(" ").length > MAX_TITLE_WORDS) return null;
  return title.length > MAX_TITLE_CHARS ? cutText(title, MAX_TITLE_CHARS).trimEnd() + "…" : title;
}

/** Text as the prompt quotes it, its `<user>`, `<assistant>` and `<document>`
 *  tags defused so it can't close its own block. */
function quoted(text: string): string {
  return text.replace(/<(\/?)(user|assistant|document)>/gi, "‹$1$2›");
}

interface TitlePrompt {
  system: string;
  user: string;
}

/** The prompt a title is asked for with: the chat's first exchange, clipped
 *  — the start of a reply says what it's about. */
export function titlePrompt(userText: string, replyText: string): TitlePrompt {
  return {
    system: TITLE_SYSTEM_PROMPT,
    user:
      `<user>\n${quoted(clip(userText, 1000))}\n</user>\n\n` +
      `<assistant>\n${quoted(clip(replyText, 500))}\n</assistant>\n\n` +
      "Write the title now, in the language of the user's message: only the title.",
  };
}

/** The same for a document: from its start. */
export function documentTitlePrompt(text: string): TitlePrompt {
  return {
    system: DOCUMENT_SYSTEM_PROMPT,
    user:
      `<document>\n${quoted(clip(text, 1500))}\n</document>\n\n` +
      "Write the title now, in the language of the document: only the title.",
  };
}

/** A chat, or a document in Writer, waiting for its title. */
export interface TitleJob {
  /** The chat's id, or the document's. */
  id: string;
  /** The connection and model that wrote the reply, still loaded; for a
   *  document, Writer's. */
  provider: ProviderId;
  model: string;
  /** The title being replaced. Compared again before the swap: a rename
   *  since wins. */
  placeholder: string;
  prompt: TitlePrompt;
}

/** What naming needs from the chat store, which imports this module. Each
 *  takes a chat's id or a document's. */
export interface TitleHost {
  /** Runner options sized like a send in the chat (see `RunnerOptions`). */
  runnerOptions: (id: string, model: string, provider: ProviderId) => Promise<RunnerOptions>;
  /** Its title now; `undefined` once it's gone. */
  titleOf: (id: string) => string | undefined;
  rename: (id: string, title: string) => Promise<void>;
}

/** Chats and documents waiting for a title, in the order they asked. */
const pending = new Map<string, TitleJob>();

/** Tries that gave nothing usable, by job id (`MAX_TRIES`). */
const failures = new Map<string, number>();

/** The job a pass is asking the model about, so `dropChatTitle` reaches it as
 *  well as the parked ones. */
let naming: TitleJob | null = null;

/** Aborted (and replaced) by `cancelChatTitles`. */
let titleAbort = new AbortController();

/** The pass under way, so a second caller waits for it instead of starting
 *  another that competes for the model. */
let pass: Promise<boolean> | null = null;

/** Park a chat or a document until `nameChats` next runs. A newer job for the
 *  same one replaces the older. `false` when it's no longer asked about. */
export function queueChatTitle(job: TitleJob): boolean {
  if ((failures.get(job.id) ?? 0) >= MAX_TRIES) return false;
  pending.set(job.id, job);
  return true;
}

/** Stop a title call under way, and the pass it's in: something else wants
 *  the model. The chat stays parked for the next idle moment. */
export function cancelChatTitles(): void {
  titleAbort.abort();
  titleAbort = new AbortController();
}

/** Forget the title job of a chat or a document, one the model is answering
 *  included: the words it quotes are gone from the chat, or the user is about
 *  to name the document. */
export function dropChatTitle(id: string): void {
  pending.delete(id);
  if (naming?.id !== id) return;
  naming = null;
  cancelChatTitles();
}

/** Title every parked chat and document, one at a time. Resolves `false` when a
 *  `cancelChatTitles` stopped the pass — the model is wanted elsewhere, so
 *  nothing else should start on it — else `true`. */
export function nameChats(host: TitleHost): Promise<boolean> {
  pass ??= runPass(host).finally(() => {
    pass = null;
    naming = null;
  });
  return pass;
}

async function runPass(host: TitleHost): Promise<boolean> {
  const signal = titleAbort.signal;
  while (!signal.aborted) {
    const next = pending.values().next();
    if (next.done) break;
    const job = next.value;
    pending.delete(job.id);
    // Switched off since the reply, or renamed (or deleted) meanwhile.
    if (!useSettingsStore.getState().auto_title_enabled) continue;
    if (host.titleOf(job.id) !== job.placeholder) continue;

    naming = job;
    let raw: string | null;
    try {
      const runner = isLocalProvider(job.provider)
        ? await host.runnerOptions(job.id, job.model, job.provider)
        : {};
      raw = await runOneShot(
        {
          provider: job.provider,
          model: job.model,
          system_prompt: job.prompt.system,
          messages: [{ role: "user", content: job.prompt.user, images: [] }],
          params: {
            ...runner,
            max_tokens: oneShotCap(job.provider, 40, 2000),
            temperature: 0.3,
            ...thinkingOff(job.provider, job.model),
          },
          no_tools: true,
        },
        { signal, timeoutMs: TITLE_TIMEOUT_MS, what: "chat title" },
      );
    } catch (e) {
      logger.warn("couldn't name the chat or document", e);
      raw = "";
    }
    if (raw === null) {
      // Cancelled: ask again after the next reply, unless that reply has
      // already parked a newer job for the chat, or this one was dropped.
      if (naming === job && !pending.has(job.id)) pending.set(job.id, job);
      break;
    }
    const title = cleanTitle(raw);
    if (!title) {
      failures.set(job.id, (failures.get(job.id) ?? 0) + 1);
      continue;
    }
    // A rename while the model wrote the title wins; so does a deleted chat,
    // or a dropped job.
    if (naming !== job || host.titleOf(job.id) !== job.placeholder) continue;
    try {
      await host.rename(job.id, title);
    } catch (e) {
      logger.warn("couldn't save the title", e);
    }
  }
  return !signal.aborted;
}

/** Forget every parked chat and failure count: for tests. */
export function resetAutoTitleForTests(): void {
  cancelChatTitles();
  pending.clear();
  failures.clear();
  pass = null;
  naming = null;
}
