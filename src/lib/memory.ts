import { listMessages, makeRequestId, startChatStream } from "@/lib/tauri";
import { stripInlinedAttachments } from "@/lib/files";
import { logger } from "@/lib/logger";
import { profileStorageKey } from "@/lib/profiles";
import {
  MAX_MEMORY_CHARS,
  buildExtractorSystemPrompt,
  clip,
  describesRequest,
  isDuplicate,
  looksLikeSecret,
  normalize,
  parseExtractionJson,
  selectMemoriesForPrompt,
} from "@/lib/memoryRules";
import { useGlobalMemoryStore } from "@/stores/globalMemoryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { isLocalProvider } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import type { GenerationParams, MemoryRow, Message, ProviderId, Session } from "@/types";

/** Where an extraction run reads and writes: one Space's memory, or the
 *  global list. Decided by the chat store when the message is sent — Space
 *  chats go to their Space, space-less chats go global. */
export type MemoryScope =
  | { kind: "space"; spaceId: string }
  | { kind: "global" };

/** One finished user/assistant exchange the extractor should read. */
export interface MemoryTurn {
  userText: string;
  assistantText: string;
  userMessageId: string;
  assistantMessageId: string;
}

export interface MemoryExtractionArgs {
  scope: MemoryScope;
  sessionId: string;
  provider: ProviderId;
  model: string;
  turn: MemoryTurn;
}

/** Ollama's runner options as a send in the chat would set them. The
 *  extractor runs on the chat's model, and a request whose `num_ctx`,
 *  `num_gpu` or `num_thread` differs from the loaded runner's makes Ollama
 *  reload the model — once for the extractor, then again for the chat's next
 *  message. */
export type RunnerOptions = Pick<GenerationParams, "num_ctx" | "num_gpu" | "num_thread">;

/** One chat's turns waiting for a run, with where that run saves. */
interface PendingRun extends Omit<MemoryExtractionArgs, "turn"> {
  turns: MemoryTurn[];
}

/**
 * Most turns one extraction run reads. Every finished turn is parked in
 * `pendingTurns` until nothing else wants the model, and a chat's parked
 * turns are read together — so a fast back-and-forth, or a run aborted by
 * the next send, no longer loses every fact but the last one. Small so the
 * prompt stays within tiny local contexts.
 */
const MAX_TURNS_PER_RUN = 3;

/**
 * Most existing memories one run may remove or rewrite, together. A turn
 * rarely invalidates more than a fact or two; the cap bounds what one
 * hallucinated (or injected) `remove` list can wipe, and keeps every such
 * change's Undo toast on screen — see the announcement order below.
 */
const MAX_EDITS_PER_RUN = 3;

/**
 * Most new memories one run may save. Even a turn full of introductions
 * rarely states more; without a cap one hallucinated (or injected) list of
 * forty "facts" pushed the user's older memories out of the prompt window
 * and evicted most of its own Undo toasts before anyone could read them.
 */
const MAX_ADDS_PER_RUN = 5;

/**
 * Cap on how much user + assistant text a run feeds the extractor, per
 * side, split across the turns in the run. Large code blocks etc. eat the
 * model's context and the durable facts that warrant memory rarely come
 * from the tail of a long answer. Still generous enough to handle a
 * typical multi-paragraph reply.
 */
const TURN_CHAR_BUDGET = 8_000;

/** Turn text as the extractor reads it, its `<user>`/`<assistant>` tags
 *  defused: text inside a turn — a fetched page, a tool's output — could
 *  close the turn and write lines that read as the prompt's own. */
function quoted(text: string): string {
  return text.replace(/<(\/?)(user|assistant)>/gi, "‹$1$2›");
}

/** How long an Undo-bearing memory toast stays up. Matches the archive
 *  undo — long enough to read the fact and decide. */
const UNDO_TOAST_MS = 7000;

/** Turns awaiting extraction, keyed by chat and scope — a chat moved to
 *  another Space between two replies files each reply's facts where it was
 *  sent. In parking order, so the chat that has waited longest runs first. */
const pendingTurns = new Map<string, PendingRun>();

const runKey = (run: { sessionId: string; scope: MemoryScope }) =>
  `${run.sessionId}:${run.scope.kind === "space" ? run.scope.spaceId : "global"}`;

/** The run taken off the queue and not yet answered, so `dropMemoryTurns`
 *  reaches the turns it is reading as well as the parked ones. */
let extracting: PendingRun | null = null;

/** Bumped by `cancelMemoryExtraction`. A run that started before the bump
 *  saves nothing, and the queue behind it waits for the next idle moment. */
let cancelEpoch = 0;

/** One pass over the queue at a time: two would compete for the model. */
let draining = false;

/** Set by `haltMemoryExtraction` while the data is being erased or replaced:
 *  nothing more is written, not even by a run already past its model call. */
let halted = false;

/** localStorage key mirroring the queue, so a restart doesn't lose the turns
 *  waiting in it. References only — the chat, the turn's two messages and the
 *  scope picked at send time; the words are read back from the database by
 *  `restoreMemoryTurns`, never stored here. One per profile
 *  (`profileStorageKey`): another profile's chats aren't in this database. */
const QUEUE_KEY = "loach:memory-queue";

interface QueuedTurnRef {
  sessionId: string;
  scope: MemoryScope;
  userMessageId: string;
  assistantMessageId: string;
}

/** Rewrite the stored queue after any change to it: the run being read
 *  first (it was queued longest), then the parked ones in order. */
function saveQueue(): void {
  const runs = extracting ? [extracting, ...pendingTurns.values()] : [...pendingTurns.values()];
  const refs: QueuedTurnRef[] = runs.flatMap(({ sessionId, scope, turns }) =>
    turns.map((t) => ({
      sessionId,
      scope,
      userMessageId: t.userMessageId,
      assistantMessageId: t.assistantMessageId,
    })),
  );
  try {
    if (refs.length > 0) localStorage.setItem(profileStorageKey(QUEUE_KEY), JSON.stringify(refs));
    else localStorage.removeItem(profileStorageKey(QUEUE_KEY));
  } catch {
    // No storage: the queue still runs this launch, only a restart loses it.
  }
}

/** Park a finished turn until `extractMemories` next runs. Keeps only the
 *  newest turns of each chat so a run's prompt stays bounded. */
export function queueMemoryTurn({ turn, ...run }: MemoryExtractionArgs): void {
  const key = runKey(run);
  const turns = [...(pendingTurns.get(key)?.turns ?? []), turn];
  pendingTurns.set(key, { ...run, turns: turns.slice(-MAX_TURNS_PER_RUN) });
  saveQueue();
}

/**
 * Re-park the turns that were waiting when the app last quit, reading their
 * text back from the database. A turn whose chat or messages are gone, or
 * whose scope has memory switched off now, is dropped. Runs once chats,
 * Spaces and settings have loaded; the turns then wait, like any parked
 * turn, for a reply to end with the model idle. `findSession` reads the chat
 * store, which imports this module.
 */
export async function restoreMemoryTurns(
  findSession: (id: string) => Session | undefined,
): Promise<void> {
  let saved: unknown;
  try {
    saved = JSON.parse(localStorage.getItem(profileStorageKey(QUEUE_KEY)) ?? "[]");
  } catch {
    return;
  }
  if (!Array.isArray(saved)) return;
  // Well-formed entries only: one `null` (a hand edit, a partial write)
  // threw here and lost every queued turn from the last session.
  const wellFormed = (r: unknown): r is QueuedTurnRef => {
    const q = r as Partial<QueuedTurnRef> | null;
    return (
      typeof q?.sessionId === "string" &&
      typeof q.userMessageId === "string" &&
      typeof q.assistantMessageId === "string" &&
      (q.scope?.kind === "global" || (q.scope?.kind === "space" && typeof q.scope.spaceId === "string"))
    );
  };
  const refs = saved.filter(wellFormed).filter((r) => findSession(r.sessionId) && rememberingIn(r.scope));
  const transcripts = new Map<string, Message[]>();
  await Promise.all(
    [...new Set(refs.map((r) => r.sessionId))].map(async (id) => {
      try {
        transcripts.set(id, await listMessages(id));
      } catch (e) {
        logger.warn("couldn't read a chat's queued memory turns", e);
      }
    }),
  );

  const restored = new Map<string, PendingRun>();
  for (const ref of refs) {
    // Looked up again: the chat may have been deleted during the reads.
    const session = findSession(ref.sessionId);
    const messages = transcripts.get(ref.sessionId) ?? [];
    const user = messages.find((m) => m.id === ref.userMessageId);
    const reply = messages.find((m) => m.id === ref.assistantMessageId);
    if (!session || !user || !reply) continue;
    const run = {
      scope: ref.scope,
      sessionId: ref.sessionId,
      provider: session.provider,
      model: session.model,
    };
    const key = runKey(run);
    const turn: MemoryTurn = {
      // As `finishTask` reads it: what the user typed, not what was inlined.
      userText: stripInlinedAttachments(user.content),
      assistantText: reply.content,
      userMessageId: user.id,
      assistantMessageId: reply.id,
    };
    restored.set(key, { ...run, turns: [...(restored.get(key)?.turns ?? []), turn] });
  }
  // Ahead of anything parked since launch: these have waited longer.
  for (const [key, run] of pendingTurns) {
    restored.set(key, { ...run, turns: [...(restored.get(key)?.turns ?? []), ...run.turns] });
  }
  pendingTurns.clear();
  for (const [key, run] of restored) {
    pendingTurns.set(key, { ...run, turns: run.turns.slice(-MAX_TURNS_PER_RUN) });
  }
  saveQueue();
}

/** Forget turns parked for a chat: all of them when the chat is deleted,
 *  or the one whose reply is being replaced by Regenerate. A parked turn is
 *  read by a later run, and those words are no longer in the chat. A run
 *  already reading one saves nothing (see `extractRun`). */
export function dropMemoryTurns(sessionId: string, assistantMessageId?: string): void {
  const kept = (t: MemoryTurn) =>
    assistantMessageId !== undefined && t.assistantMessageId !== assistantMessageId;
  for (const [key, run] of pendingTurns) {
    if (run.sessionId !== sessionId) continue;
    run.turns = run.turns.filter(kept);
    if (run.turns.length === 0) pendingTurns.delete(key);
  }
  if (extracting?.sessionId === sessionId) extracting.turns = extracting.turns.filter(kept);
  saveQueue();
}

/** Store-agnostic view of one memory scope's CRUD, so the extractor body
 *  reads the same for a Space and for the global list. */
interface MemoryOps {
  list: () => Promise<MemoryRow[]>;
  /** `restore` puts a removed row back under its old id and date. */
  add: (
    content: string,
    sourceSessionId: string | null,
    sourceMessageId: string | null,
    restore?: { id: string; created_at: number },
  ) => Promise<MemoryRow>;
  /** `false` when the row was already gone. */
  update: (id: string, content: string) => Promise<boolean>;
  /** `false` when the row was already gone. */
  remove: (id: string) => Promise<boolean>;
}

/** Whether `scope` still has memory switched on — its Space's toggle, or
 *  the global setting. The chat store checks it when a reply ends; a run
 *  reads it again when it starts and before it writes, since the user can
 *  switch memory off while a turn waits or the model reads it. */
function rememberingIn(scope: MemoryScope): boolean {
  if (scope.kind === "global") return useSettingsStore.getState().global_memory_enabled;
  return !!useSpaceStore.getState().spaces.find((s) => s.id === scope.spaceId)?.memory_enabled;
}

function opsFor(scope: MemoryScope): MemoryOps {
  if (scope.kind === "global") {
    const s = () => useGlobalMemoryStore.getState();
    return {
      list: () => s().ensureLoaded(),
      add: (content, source_session_id, source_message_id, restore) =>
        s().addMemory({
          content,
          source_session_id,
          source_message_id,
          restore_id: restore?.id,
          restore_created_at: restore?.created_at,
        }),
      update: (id, content) => s().updateMemory(id, content),
      remove: (id) => s().removeMemory(id),
    };
  }
  const { spaceId } = scope;
  const s = () => useSpaceStore.getState();
  return {
    list: async () =>
      s().spaceMemories[spaceId] ?? (await s().loadSpaceMemories(spaceId)),
    add: (content, source_session_id, source_message_id, restore) =>
      s().addMemory({
        space_id: spaceId,
        content,
        source_session_id,
        source_message_id,
        restore_id: restore?.id,
        restore_created_at: restore?.created_at,
      }),
    update: (id, content) => s().updateMemory(id, spaceId, content),
    remove: (id) => s().removeMemory(id, spaceId),
  };
}

/**
 * Extract every parked turn, one chat (and scope) at a time, longest-waiting
 * first. The chat store calls this whenever a reply ends with nothing else
 * waiting for the model — in whichever chat — so turns a send elsewhere cut
 * short no longer wait for their own chat's next reply. A
 * `cancelMemoryExtraction` stops the pass; what it hadn't reached stays
 * parked for the next one. `runnerOptions` gives a chat's `RunnerOptions`
 * for the model its turns ran on (the chat may have switched since), read
 * when its run starts; without it an Ollama run sends none.
 */
export async function extractMemories(
  runnerOptions?: (sessionId: string, model: string, provider: ProviderId) => Promise<RunnerOptions>,
): Promise<void> {
  if (draining) return;
  draining = true;
  const epoch = cancelEpoch;
  try {
    while (epoch === cancelEpoch) {
      const next = pendingTurns.entries().next();
      if (next.done) break;
      const [key, run] = next.value;
      pendingTurns.delete(key);
      extracting = run;
      try {
        await extractRun(run, epoch, runnerOptions);
      } finally {
        extracting = null;
        // Its turns are read, dropped or parked again by now.
        saveQueue();
      }
    }
  } finally {
    draining = false;
  }
}

/**
 * One end-to-end run of the memory extractor over one chat's parked turns.
 *
 * Flow:
 *   1. Build a tight extractor prompt that numbers the existing memories so
 *      the model can dedupe, correct, or retire them at the LLM level.
 *   2. Fire a non-displayed chat stream against the same connection and
 *      model the user is chatting with (the backend resolves its server).
 *   3. Parse the model's JSON output. Tolerant of fenced code blocks and
 *      stray prose around the JSON object.
 *   4. Apply removals and updates by number, then drop additions that only
 *      report what the user asked for and run a local string-similarity
 *      dedupe on the rest against the (now corrected) existing memories —
 *      belt-and-suspenders for when the model ignores those instructions.
 *   5. Persist through the scope's store, then push one toast per change,
 *      each with an Undo.
 *
 * Errors are caught at the boundary — extraction is best-effort and must
 * never disrupt the user's chat flow.
 */
async function extractRun(
  run: PendingRun,
  epoch: number,
  runnerOptions?: (sessionId: string, model: string, provider: ProviderId) => Promise<RunnerOptions>,
): Promise<void> {
  const { scope, sessionId, provider, model } = run;
  if (!model || !rememberingIn(scope)) return;

  const ops = opsFor(scope);
  // Pull the latest cached memories — a stale cache would cause us to
  // re-add a row we just inserted earlier in the same session.
  let existing: MemoryRow[] = [];
  try {
    existing = await ops.list();
  } catch (e) {
    logger.warn("memory list failed before extraction", e);
  }

  // Inside a Space the global facts are shown as read-only context so the
  // model doesn't copy them into the Space; they're only editable through a
  // global run, so they aren't numbered.
  let alreadyKnown: string[] = [];
  if (scope.kind === "space" && useSettingsStore.getState().global_memory_enabled) {
    try {
      alreadyKnown = selectMemoriesForPrompt(
        await useGlobalMemoryStore.getState().ensureLoaded(),
      ).map((m) => m.content);
    } catch {
      /* best-effort context — extraction proceeds without it */
    }
  }

  // The extractor only numbers — and so can only rewrite or retire — what
  // an extraction wrote (the rows with a source message). A memory the user
  // added by hand, in the Memory tab or with /remember, is read-only
  // context: otherwise one turn, or a page it quoted, could talk the model
  // into "correcting" what the user said about themselves.
  const promptRows = selectMemoriesForPrompt(existing);
  const editable = promptRows.filter((m) => m.source_message_id !== null);
  const usersOwn = promptRows.filter((m) => m.source_message_id === null).map((m) => m.content);
  const systemPrompt = buildExtractorSystemPrompt(
    editable.map((m) => m.content),
    [...usersOwn, ...alreadyKnown],
  );

  // Sized like the chat's own requests to this model, so the local server
  // (Ollama, the built-in engine) keeps the model it loaded.
  const runner: RunnerOptions =
    isLocalProvider(provider) && runnerOptions ? await runnerOptions(sessionId, model, provider) : {};

  // Read after the awaits above: a turn dropped meanwhile never reaches the
  // prompt.
  const turns = run.turns;
  if (turns.length === 0) return;
  const perSide = Math.floor(TURN_CHAR_BUDGET / turns.length);
  const turnPrompt =
    turns
      .map(
        (t, i) =>
          `Conversation turn ${i + 1} of ${turns.length}:\n` +
          `<user>\n${quoted(clip(t.userText, perSide))}\n</user>\n\n` +
          `<assistant>\n${quoted(clip(t.assistantText, perSide))}\n</assistant>`,
      )
      .join("\n\n") +
    // The reminder sits last, where small models weigh instructions most;
    // without it they tend to save the request itself as a "fact".
    `\n\nReturn the JSON object now. Only durable facts about the user belong in it — never what they asked for in these turns.`;

  let raw: string | null;
  try {
    raw = await runOneShotStream(
      {
        provider,
        model,
        systemPrompt,
        userMessage: turnPrompt,
        runner,
      },
      epoch,
    );
  } catch (e) {
    logger.warn("memory extraction stream failed", e);
    return;
  }
  if (raw === null || run.turns.length < turns.length) {
    // Aborted by a new user send — or one of these turns was dropped while
    // the model read it (Regenerate replaced its reply, or the chat was
    // deleted), and nothing from a prompt that held those words may be
    // saved. Park what's still in the chat, ahead of anything parked since,
    // for the next run.
    const key = runKey(run);
    const newer = pendingTurns.get(key);
    const left = [...run.turns, ...(newer?.turns ?? [])].slice(-MAX_TURNS_PER_RUN);
    if (left.length > 0) pendingTurns.set(key, { ...run, ...newer, turns: left });
    return;
  }

  const parsed = parseExtractionJson(raw);
  if (!parsed) return;
  // Memory switched off while the model read the turns: nothing from them
  // may be added, rewritten or removed.
  if (!rememberingIn(scope)) return;

  const byNumber = (n: number): MemoryRow | undefined => editable[n - 1];
  const latestMessageId = turns[turns.length - 1].assistantMessageId;

  // Toasts go out once everything is applied, additions first: the toast
  // stack evicts its oldest entries, so the removals and rewrites — whose
  // Undo can't be redone by hand — are pushed last and stay on screen.
  const addToasts: (() => void)[] = [];
  const editToasts: (() => void)[] = [];
  let edits = 0;

  // Removals and updates first so the dedupe list below reflects the
  // model's corrections — otherwise a reversed preference would be rejected
  // as a duplicate of the very row it replaces.
  const removedIds = new Set<string>();
  for (const n of parsed.remove) {
    if (edits >= MAX_EDITS_PER_RUN) break;
    const row = byNumber(n);
    if (!row || removedIds.has(row.id)) continue;
    if (halted) return;
    try {
      // Gone already (the user deleted it while this run was out): there
      // is nothing to announce, or to put back.
      if (!(await ops.remove(row.id))) continue;
      removedIds.add(row.id);
      edits++;
      editToasts.push(() => announceRemoved(row, ops));
    } catch (e) {
      logger.warn("failed to remove memory", e);
    }
  }

  const updatedContent = new Map<string, string>();
  for (const u of parsed.update) {
    if (edits >= MAX_EDITS_PER_RUN) break;
    const row = byNumber(u.n);
    if (!row || removedIds.has(row.id) || updatedContent.has(row.id)) continue;
    const content = u.content.trim();
    if (!content || content.length > MAX_MEMORY_CHARS) continue;
    if (content === row.content) continue;
    if (looksLikeSecret(content)) continue;
    if (halted) return;
    try {
      if (!(await ops.update(row.id, content))) continue;
      updatedContent.set(row.id, content);
      edits++;
      editToasts.push(() => announceUpdated(row, content, ops));
    } catch (e) {
      logger.warn("failed to update memory", e);
    }
  }

  const existingNormalized = existing
    .filter((m) => !removedIds.has(m.id))
    .map((m) => normalize(updatedContent.get(m.id) ?? m.content))
    .concat(alreadyKnown.map(normalize));
  const seenInRun = new Set<string>();
  let adds = 0;

  for (const candidate of parsed.add) {
    if (adds >= MAX_ADDS_PER_RUN) break;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_MEMORY_CHARS) continue;
    // On the raw text: `normalize` strips the `-` and `_` a key is made of.
    if (looksLikeSecret(trimmed)) continue;

    const norm = normalize(trimmed);
    if (!norm) continue;
    if (describesRequest(norm)) continue;
    if (seenInRun.has(norm)) continue;
    if (isDuplicate(norm, existingNormalized)) continue;

    seenInRun.add(norm);
    if (halted) return;
    try {
      const saved = await ops.add(trimmed, sessionId, latestMessageId);
      adds++;
      existingNormalized.push(norm);
      addToasts.push(() => announceSaved(saved, ops));
    } catch (e) {
      logger.warn("failed to persist memory", e);
    }
  }

  for (const announce of [...addToasts, ...editToasts]) announce();
}

// Handle to the in-flight extractor stream's `stop()` (which routes through
// chat_cancel on the Rust side), or null when no extraction is running. Lets a
// new user send abort a still-running extractor so it stops competing for the
// model's generation slot. See `cancelMemoryExtraction`.
let memoryStopFn: (() => Promise<void>) | null = null;

/** Abort any in-flight memory extraction. Called when the user sends a new
 *  message so the extractor — a second full generation against the same model
 *  — doesn't keep hogging the generation slot and inflating the new turn's
 *  time-to-first-token. Best-effort: the Rust stream is told to cancel and
 *  the extractor re-parks its turns for the next run (its partial output is
 *  never parsed). Also stops a pass between runs, or a run whose stream
 *  hasn't connected yet, from starting a generation. */
/** Stop the extractor for an erase or an import (Settings → Data): its model
 *  call, as `cancelMemoryExtraction` does, and also the writes of a run past
 *  it — `global_memories` has no parent row to fail on, so a fact from an
 *  erased chat landed in the emptied database. Returns the way back, for an
 *  action that fails or is called off (the window reloads after one that
 *  went through). */
export function haltMemoryExtraction(): () => void {
  halted = true;
  cancelMemoryExtraction();
  return () => {
    halted = false;
  };
}

export function cancelMemoryExtraction(): void {
  cancelEpoch++;
  const stop = memoryStopFn;
  memoryStopFn = null;
  if (stop) void stop().catch(() => {});
}

/**
 * Issue a single non-streaming chat call against the user-selected model
 * and resolve to the concatenated assistant text — or `null` when the run
 * was cancelled. We re-use `startChatStream` so we don't have to duplicate
 * the per-provider request shaping in JS — we just buffer the tokens it
 * emits, ignore the rest, and resolve on `done`.
 *
 * Concurrent with the user's next chat: yes, but Ollama serialises
 * generation per-model and the extractor finishes quickly given the small
 * prompt + tight max_tokens. A new user send aborts it via
 * `cancelMemoryExtraction` so it never delays the visible turn.
 */
async function runOneShotStream(
  args: {
    provider: ProviderId;
    model: string;
    systemPrompt: string;
    userMessage: string;
    runner: RunnerOptions;
  },
  epoch: number,
): Promise<string | null> {
  const { provider, model, systemPrompt, userMessage, runner } = args;
  // A send landed while this run read the memory list.
  if (epoch !== cancelEpoch) return null;
  const streamId = makeRequestId();

  return new Promise<string | null>((resolve, reject) => {
    let buffer = "";
    let unlistenFn: (() => void) | null = null;
    // This run's own stop handle. Kept separately from the module-global
    // `memoryStopFn` so cleanup can tell "my handle" from "a newer run's".
    let stopFn: (() => Promise<unknown>) | null = null;
    // `settled` covers the races where the run ends before
    // `startChatStream` resolves: the timer fires first, or the stream's own
    // done / error / cancelled arrives first — either way `unlistenFn` is
    // still null because the `.then` hasn't run. Without this flag the
    // `.then` installed the listener and the module-global stop handle of a
    // run that was already over, and nothing would ever remove them.
    let settled = false;

    const cleanup = () => {
      settled = true;
      try {
        unlistenFn?.();
      } catch {
        /* already unlistened — harmless */
      }
      unlistenFn = null;
      // Only clear the module-global when it still points at THIS run. A
      // superseded run's late `cancelled` event would otherwise wipe the
      // handle a newer extraction had just installed, leaving that one with
      // no working `cancelMemoryExtraction`.
      if (memoryStopFn === stopFn) memoryStopFn = null;
      stopFn = null;
    };

    // Hard ceiling on extractor wall-clock. If a model goes off the rails
    // and never emits `done`, we'd otherwise leak a listener.
    const timeoutId = window.setTimeout(() => {
      // Stop the backend generation, don't just drop the listener: the model
      // would otherwise keep burning a generation slot with nobody reading
      // it, competing with the user's next visible turn — and since cleanup
      // clears the stop handle, no later `cancelMemoryExtraction()` could
      // reach it either. Same reasoning as `generateSummary`'s `finally`.
      const stop = stopFn;
      cleanup();
      if (stop) void stop().catch(() => {});
      reject(new Error("memory extraction timed out"));
    }, 60_000);

    startChatStream(
      {
        stream_id: streamId,
        provider,
        model,
        system_prompt: systemPrompt,
        messages: [
          { role: "user", content: userMessage, images: [] },
        ],
        params: {
          ...runner,
          // Small budget — a JSON object with a handful of one-line facts
          // shouldn't need more.
          max_tokens: 512,
          // Low temperature — we want deterministic-ish dedupe behaviour.
          temperature: 0.2,
          // Suppress chain-of-thought; we only care about the final JSON.
          // On a local model (Ollama's, the built-in engine's) only when it
          // lists the capability: Ollama answers any other with a 400, and
          // the retry without it made every run two requests
          // (`readSessionParams` avoids it the same way).
          ...(!isLocalProvider(provider) || useModelsStore.getState().modelCapabilities[model]?.includes("thinking")
            ? { think: false }
            : {}),
        },
        no_tools: true,
      },
      (ev) => {
        if (ev.kind === "token") {
          buffer += ev.delta;
        } else if (ev.kind === "done") {
          window.clearTimeout(timeoutId);
          cleanup();
          // A send that landed while the stream connected had no stop handle
          // to call, so this run may have finished anyway: its output is
          // still never used.
          resolve(epoch === cancelEpoch ? buffer : null);
        } else if (ev.kind === "error") {
          window.clearTimeout(timeoutId);
          cleanup();
          reject(new Error(ev.message));
        } else if (ev.kind === "cancelled") {
          // Aborted by a new user send (cancelMemoryExtraction). Resolve NULL
          // — never parse the partial output — so the caller saves nothing
          // and re-parks the turns instead of logging a failure.
          window.clearTimeout(timeoutId);
          cleanup();
          resolve(null);
        }
      },
    )
      .then((handle) => {
        // The run may already be over — timed out, or its stream ended. If
        // it is, the handle's unlisten is the only thing keeping the
        // Rust-side event listener alive — call it immediately rather
        // than stashing it.
        if (settled) {
          try {
            handle.unlisten();
          } catch {
            /* ignore */
          }
          // Stop the generation too — after a timeout nobody reads it any
          // more, so leaving it running would strand the model exactly as
          // the timeout path above describes. (A stream that ended on its
          // own just ignores the stop.)
          void handle.stop().catch(() => {});
          return;
        }
        if (epoch !== cancelEpoch) {
          // A send landed while this stream connected, before there was a
          // stop handle for `cancelMemoryExtraction` to call.
          window.clearTimeout(timeoutId);
          try {
            handle.unlisten();
          } catch {
            /* ignore */
          }
          void handle.stop().catch(() => {});
          resolve(null);
          return;
        }
        unlistenFn = handle.unlisten;
        stopFn = handle.stop;
        memoryStopFn = handle.stop;
      })
      .catch((e) => {
        window.clearTimeout(timeoutId);
        reject(e);
      });
  });
}

// ---------------------------------------------------------------------------
// Toasts. One per change, each with an Undo — the extractor writes silently
// on the user's behalf, so the chip is both the receipt and the way out
// when it saved something wrong (or something a fetched page planted).
// ---------------------------------------------------------------------------

function undoFailed(e: unknown) {
  logger.warn("memory undo failed", e);
  useToastStore.getState().push({
    kind: "error",
    title: "Couldn't undo",
    body: e instanceof Error ? e.message : String(e),
  });
}

/** "Saved to memory" pill with the saved text underneath so the user can
 *  verify what landed in long-term memory. Undo deletes the row. */
function announceSaved(memory: MemoryRow, ops: MemoryOps) {
  useToastStore.getState().push({
    kind: "memory",
    title: "Saved to memory",
    body: memory.content,
    durationMs: UNDO_TOAST_MS,
    action: {
      label: "Undo",
      onClick: () => void ops.remove(memory.id).catch(undoFailed),
    },
  });
}

/** Undo restores the previous wording. */
function announceUpdated(before: MemoryRow, content: string, ops: MemoryOps) {
  useToastStore.getState().push({
    kind: "memory",
    title: "Updated memory",
    body: content,
    durationMs: UNDO_TOAST_MS,
    action: {
      label: "Undo",
      onClick: () => void ops.update(before.id, before.content).catch(undoFailed),
    },
  });
}

/** Undo puts the row back as it was — its id, text, source pointers and
 *  creation date — so it returns to its place in the list. */
function announceRemoved(row: MemoryRow, ops: MemoryOps) {
  useToastStore.getState().push({
    kind: "memory",
    title: "Removed memory",
    body: row.content,
    durationMs: UNDO_TOAST_MS,
    action: {
      label: "Undo",
      onClick: () =>
        void ops
          .add(row.content, row.source_session_id, row.source_message_id, {
            id: row.id,
            created_at: row.created_at,
          })
          .catch(undoFailed),
    },
  });
}
