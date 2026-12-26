import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { cancelChatTitles, documentTitlePrompt, queueChatTitle } from "@/lib/autoTitle";
import { logger } from "@/lib/logger";
import { cancelMemoryExtraction } from "@/lib/memory";
import { decodeModelChoice } from "@/lib/modelChoice";
import { thinkingOff } from "@/lib/oneShot";
import { formatProviderError } from "@/lib/providerErrors";
import { makeRequestId, modelPreload, startChatStream } from "@/lib/tauri";
import { namesItself } from "@/lib/writer";
import { cleanReply, looksCut, placeEdits, readEdits, restOfSentence, withSpacesOf } from "@/lib/writerEdits";
import {
  editsPrompt,
  FINISH,
  nextParagraph,
  passageOf,
  PROOFREAD,
  proofreadPrompt,
  saysNoMistakes,
  sectionOf,
  SUGGEST,
  writerPrompt,
  type Passage,
  type WriterAsk,
} from "@/lib/writerPrompts";
import {
  addProposal,
  dropProposals,
  proposalOf,
  proposals,
  splitProposal,
  updateProposal,
  type Proposal,
} from "@/lib/writerProposals";
import { ARENA_SIDES, useArenaStore } from "@/stores/arenaStore";
import {
  installedIn,
  resolveDefaultModelChoice,
  resolveTurnParams,
  startParkedCalls,
  useChatStore,
  warmModelDefaults,
} from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { connectionOf, isCloudModel, isLocalProvider, labelOf, suggestedModelFor } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { dispatchTo, openedDocument, useWriterStore } from "@/stores/writerStore";
import type { ChatRequest, GenerationParams, ProviderId } from "@/types";

/*
 * Writer's requests, one at a time. Each works on the selection, at the
 * cursor, in a section or through the document, and writes into proposals
 * (`writerProposals`), never into the document. Like Arena's they go out with
 * no tools and without a chat's extra layers: custom instructions such as
 * "answer in bullet points" would break every rewrite.
 */

/** What each request was, for Try again. */
const asks = new Map<string, WriterAsk>();

/** Which connection has been sent which document since Loach started, as
 *  "connection document". */
const sent = new Set<string>();

/** The request under way. */
let running: AbortController | null = null;

/** A suggestion under way that the user didn't ask for. It's no reason to wait:
 *  whatever they do ask for stops it. */
let suggesting: AbortController | null = null;

/** The model Writer uses: the one picked there, else a new chat's. Its
 *  `model` is empty when there's none. */
export function writerModel(): { provider: ProviderId; model: string } {
  const s = useSettingsStore.getState();
  const picked = decodeModelChoice(s.writer_model);
  if (picked.kind === "model" && connectionOf(picked.provider)?.enabled) return picked;
  const { models } = useModelsStore.getState();
  return resolveDefaultModelChoice(
    s.default_model_choice,
    s.default_provider,
    s.default_model,
    useChatStore.getState().sessions,
    installedIn(models),
    (p) => suggestedModelFor(p, models),
  );
}

/** Whether what `model` is sent stays with a local connection. */
function runsLocally(provider: ProviderId, model: string): boolean {
  return isLocalProvider(provider) && !isCloudModel(model);
}

/** Start loading Writer's model, if it's a local one, before it's asked for
 *  anything: the first load takes seconds. */
export async function warmWriterModel(): Promise<void> {
  const { provider, model } = writerModel();
  if (!model || !isLocalProvider(provider) || running || localModelTaken()) return;
  await warmModelDefaults({ provider, model });
  const { num_ctx, num_gpu, num_thread } = resolveTurnParams(provider, model, {}, {});
  await modelPreload(provider, model, num_ctx, num_gpu, num_thread).catch(() => {});
}

/** Have the model give document `id` a title if it needs one, in the
 *  background and once nothing else wants the model, as a chat gets its own.
 *  A cloud model names only what it has been sent before: a text the user
 *  asked nothing about doesn't leave the computer for a title. */
export function titleDocument(id: string): void {
  const doc = useWriterStore.getState().documents.find((d) => d.id === id);
  const text = openedDocument(id)?.state?.sliceDoc(0, 2_000);
  if (!doc || !text || doc.title.trim() || namesItself(text, doc.language)) return;
  const { provider, model } = writerModel();
  if (!model || !useSettingsStore.getState().auto_title_enabled) return;
  if (!runsLocally(provider, model) && !sent.has(`${provider} ${id}`)) return;
  if (!queueChatTitle({ id, provider, model, placeholder: doc.title, prompt: documentTitlePrompt(text) })) return;
  // It goes again after the title.
  cancelMemoryExtraction();
  startParkedCalls();
}

/** Whether a chat or an Arena round is writing with a local model: a second
 *  request would slow it down, or push its model out of memory. */
function localModelTaken(): boolean {
  const { running: round, sides } = useArenaStore.getState();
  return (
    isLocalProvider(useChatStore.getState().runningTask?.request.provider) ||
    (round && ARENA_SIDES.some((id) => isLocalProvider(sides[id].provider)))
  );
}

/** Resolves once that's over, or `signal` is aborted. */
function localModelFree(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!signal.aborted && localModelTaken()) return;
      unsubscribe.forEach((off) => off());
      resolve();
    };
    const unsubscribe = [useChatStore.subscribe(check), useArenaStore.subscribe(check)];
    signal.addEventListener("abort", check);
  });
}

/** How much of a model's context a suggestion while typing takes: the text
 *  around the cursor. In a document of 2,000 words that's twice as fast as all
 *  of it. */
const SUGGEST_CONTEXT = 2_048;

/** From how many characters a selection is changed in parts or proofread
 *  rather than written again: given 300 words or more, a small model often
 *  answers with only the paragraph it changed. */
const LONG_PASSAGE = 1_800;

/** Ask for a change to what's selected in document `docId`, or for text at
 *  its cursor; for changes to the section the cursor is in; or to have the
 *  whole document proofread. */
export function askWriter(docId: string, ask: WriterAsk, where: "here" | "section" | "document" = "here"): void {
  const state = openedDocument(docId)?.state;
  if (!state || running) return;
  const doc = state.doc.toString();
  const { from, to, head } = state.selection.main;
  const within =
    where === "document" ? { from: 0, to: doc.length } : where === "section" ? sectionOf(doc, head) : passageOf(doc, from, to);
  if (!within) return;
  const long = within.to - within.from >= LONG_PASSAGE;
  const run = makeRequestId();
  if (where === "document" || (long && ask.long === "proofread")) {
    const first = unproofread(state, within.from, within.to);
    if (!first) {
      useToastStore.getState().push({ kind: "info", title: "There's no text here to proofread" });
      return;
    }
    asks.set(run, PROOFREAD);
    dispatchTo(docId, { effects: addProposal.of({ id: run, run, how: "proofread", within, ...first }) });
  } else {
    asks.set(run, ask);
    const how = ask.finishes ? "finish" : where === "section" || (long && ask.long !== "rewrite") ? "edits" : "rewrite";
    const add = addProposal.of({ id: run, run, how, quiet: ask.quiet, within, ...within });
    if (how === "edits" || ask.quiet) dispatchTo(docId, { effects: add });
    else {
      dispatchTo(docId, {
        selection: { anchor: within.to },
        // With room for the line under it.
        effects: [add, EditorView.scrollIntoView(within.to, { yMargin: 80 })],
      });
    }
  }
  void work(docId, run);
}

/** Have the sentence at the cursor of document `docId` finished, or the next
 *  one written: what Tab does. A key is easily pressed out of habit, so a cloud
 *  model gets only a document it was already asked about. */
export function finishSentence(docId: string): void {
  const { provider, model } = writerModel();
  if (model && !runsLocally(provider, model) && !sent.has(`${provider} ${docId}`)) {
    useToastStore.getState().push({
      kind: "info",
      title: `Tab didn't send this to ${labelOf(provider)}`,
      body: "Ask it for something here first, such as Continue writing. Then Tab works too.",
      durationMs: 8_000,
    });
    return;
  }
  // On its own, so that it goes on when the user writes on: stopped with the
  // request, loading would start over at every Tab.
  void warmWriterModel();
  askWriter(docId, FINISH);
}

/** Suggest the rest of the sentence at the cursor of document `docId`, as the
 *  user pauses in it. Not with a cloud model: that would send the text out, and
 *  could cost money, at every pause. */
export function suggestSentence(docId: string): void {
  const { provider, model } = writerModel();
  if (!model || !runsLocally(provider, model) || localModelTaken()) return;
  void warmWriterModel();
  askWriter(docId, SUGGEST);
}

/** Stop a suggestion under way that the user didn't ask for. */
export function stopSuggesting(): void {
  suggesting?.abort();
}

/** Ask again for a proposal in the open document. For one of several changes
 *  from one reply, or one no place was found for, that's all of them. */
export function retryProposal(id: string): void {
  const docId = useWriterStore.getState().openId;
  const state = docId && openedDocument(docId)?.state?.field(proposals, false);
  const p = state && [...state.list, ...state.unplaced].find((x) => x.id === id);
  if (!p || running) return;
  if ("how" in p && p.how !== "edits") {
    void work(docId, id);
    return;
  }
  const { run, within } = p;
  const old = [...state.list, ...state.unplaced].filter((x) => x.run === run).map((x) => x.id);
  dispatchTo(docId, { effects: [dropProposals.of(old), addProposal.of({ id: run, run, how: "edits", within, ...within })] });
  void work(docId, run);
}

/** Stop the request under way. */
export function stopWriter(): void {
  (running ?? suggesting)?.abort();
}

/** The first paragraph in `from`–`to` to proofread: not one that has a change
 *  waiting for the user. */
function unproofread(state: EditorState, from: number, to: number): Passage | null {
  const doc = state.doc.toString();
  const waiting = state.field(proposals).list.filter((p) => p.phase === "ready");
  for (let next = nextParagraph(doc, from, to); next; next = nextParagraph(doc, next.to, to)) {
    const { from: start, to: end } = next;
    if (!waiting.some((p) => p.from <= end && p.to >= start)) return next;
  }
  return null;
}

/** A request under way, as the ways to carry it out see it. */
interface Work {
  docId: string;
  ask: WriterAsk;
  language: string;
  params: GenerationParams;
  signal: AbortSignal;
  /** The proposal being worked on, as it is now: the user can be typing above
   *  it. Gone when undo took its passage away. */
  now: () => Proposal | undefined;
  say: (patch: Partial<Pick<Proposal, "text" | "phase" | "note">>, aloud?: string) => void;
  /** Send a prompt. `onText` gets the reply so far. */
  send: (
    prompt: { system: string; user: string },
    onText: (soFar: string) => void,
  ) => Promise<{ raw: string; cutOff?: string }>;
  /** Resolves once no chat or Arena round needs the local model. */
  turn: () => Promise<void>;
  /** Go on with another proposal, or with none. */
  goOn: (id: string | null) => void;
}

/** Work on the proposal `id`, which has been added. */
async function work(docId: string, id: string): Promise<void> {
  const opened = openedDocument(docId)!;
  const { run, phase } = proposalOf(opened.state, id)!;
  const ask = asks.get(run)!;
  const abort = new AbortController();
  const { signal } = abort;
  suggesting?.abort();
  if (ask.quiet) suggesting = abort;
  else {
    running = abort;
    useWriterStore.setState({ asking: docId });
  }
  // A chat's title or a memory extraction would compete for the model; they
  // go again when this is done.
  cancelChatTitles();
  cancelMemoryExtraction();

  let current: string | null = id;
  const now = () => (current === null ? undefined : proposalOf(openedDocument(docId)?.state, current));
  const say: Work["say"] = (patch, aloud) => {
    if (current === null) return;
    dispatchTo(docId, {
      effects: [updateProposal.of({ id: current, ...patch }), ...(aloud ? [EditorView.announce.of(aloud)] : [])],
    });
  };
  // Undo took the passage away, or the document was deleted.
  const onChange = () => {
    if (current !== null && !now()) abort.abort();
  };
  opened.onChange = onChange;

  const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  try {
    const { provider, model } = writerModel();
    if (!model) throw new Error("There's no model to ask yet. Pick one at the top of the page.");
    say({ text: "", phase: "working", note: `Asking ${model}…` }, ask.quiet ? undefined : "Asking the model.");
    const turn = async () => {
      if (!isLocalProvider(provider) || !localModelTaken()) return;
      const { note } = now()!;
      say({ note: "Waiting for another reply to finish…" });
      await localModelFree(signal);
      if (!signal.aborted) say({ note });
    };
    await turn();
    await Promise.race([warmModelDefaults({ provider, model }), stopped]);
    const target = now();
    if (signal.aborted || !target) return;

    const params = {
      ...resolveTurnParams(provider, model, {}, ask.temperature === undefined ? {} : { temperature: ask.temperature }),
      ...thinkingOff(provider, model),
    };
    const send: Work["send"] = ({ system, user }, onText) => {
      sent.add(`${provider} ${docId}`);
      return stream(
        {
          provider,
          model,
          system_prompt: system,
          messages: [{ role: "user", content: user, images: [] }],
          params,
          private: true,
          no_tools: true,
        },
        signal,
        onText,
      );
    };
    const language = useWriterStore.getState().documents.find((d) => d.id === docId)?.language ?? "text";
    const goOn = (next: string | null) => (current = next);
    const job = { docId, ask, language, params, signal, now, say, send, turn, goOn };
    if (target.how === "rewrite" || target.how === "finish") await rewrite(job);
    else if (target.how === "edits") await edit(job);
    // A paragraph asked for again is the only one, unless it's where
    // proofreading failed.
    else await proofread(job, phase === "ready");
  } catch (e) {
    if (signal.aborted) return;
    logger.warn("writer request failed", e);
    if (ask.quiet) {
      abort.abort();
      return;
    }
    const why = e instanceof Error ? e.message : String(e);
    say({ text: "", phase: "failed", note: why }, why);
  } finally {
    // Another request may have taken a suggestion's place.
    if (opened.onChange === onChange) opened.onChange = undefined;
    const left = signal.aborted ? now() : undefined;
    // Stopped: half a rewrite is of no use, but text at the cursor is.
    if (left && left.from === left.to && left.text && left.how !== "finish") say({ phase: "ready", note: "Stopped before it was done." });
    else if (left) dispatchTo(docId, { effects: dropProposals.of([left.id]) });
    if (suggesting === abort) suggesting = null;
    if (running === abort) {
      running = null;
      useWriterStore.setState({ asking: null });
    }
    startParkedCalls();
  }
}

/** Write a passage again, or text at the cursor: any, or a sentence's end. */
async function rewrite({ docId, ask, language, params, signal, now, say, send }: Work): Promise<void> {
  const opened = openedDocument(docId)!;
  const doc = opened.state!.doc.toString();
  const { id, from, to } = now()!;
  const passage = { from, to };
  const prompt = writerPrompt({
    doc,
    passage,
    language,
    about: opened.about,
    ask,
    context: ask.quiet ? Math.min(params.num_ctx!, SUGGEST_CONTEXT) : params.num_ctx!,
    maxReply: params.max_tokens,
  });
  if (!prompt) throw new Error("This is too long for the model to rewrite in one go. Select a smaller part.");

  const clean = (raw: string) => {
    const reply = ask.finishes ? raw.trim().split("\n")[0] : raw;
    if (prompt.begun) return restOfSentence(reply.replaceAll(`<${prompt.marker}>`, ""), prompt.begun, doc.slice(0, from));
    return cleanReply(reply, { doc, passage, language, marker: prompt.marker });
  };
  const { raw, cutOff } = await send(prompt, (soFar) =>
    say(soFar ? { text: clean(soFar), note: "Writing…" } : { note: "Thinking…" }),
  );
  if (signal.aborted) return;

  const text = clean(raw);
  const old = doc.slice(from, to);
  if (ask.finishes) {
    if (text) say({ text, phase: "ready" }, `Suggested: ${text}. Tab keeps it.`);
    else {
      dispatchTo(docId, { effects: dropProposals.of([id]) });
      if (!ask.quiet) useToastStore.getState().push({ kind: "info", title: "The model couldn't finish this sentence" });
    }
    return;
  }
  if (!text) throw new Error("The model answered with no text.");
  say(
    {
      text,
      phase: "ready",
      note:
        text === old
          ? NO_CHANGE
          : cutOff === "context"
            ? "Cut off: the model's context is full. Check how it ends."
            : cutOff
              ? "Cut off at the model's Max Tokens limit. Check how it ends."
              : !ask.shortens && looksCut(old, text)
                ? "Much shorter than the text it replaces. Check that nothing is missing."
                : prompt.partial
                  ? "The document is long: the model saw only the part around this."
                  : "",
    },
    text === old ? NO_CHANGE : "The change is ready to be accepted or discarded.",
  );
}

const NO_CHANGE = "The model would change nothing.";

/** Change parts of a passage: a section, or a long selection. */
async function edit({ docId, ask, language, params, signal, now, say, send, goOn }: Work): Promise<void> {
  const opened = openedDocument(docId)!;
  const { id, from, to } = now()!;
  const text = opened.state!.sliceDoc(from, to);
  const prompt = editsPrompt({ text, language, about: opened.about, ask, context: params.num_ctx! });
  if (!prompt) throw new Error("This is too long for the model to work on in one go. Select a smaller part.");
  const { raw, cutOff } = await send(prompt, (soFar) => {
    const done = readEdits(soFar, true).length;
    say({ note: !soFar ? "Thinking…" : done ? `Writing… ${count(done, "change")} so far` : "Writing…" });
  });
  if (signal.aborted) return;

  const edits = readEdits(raw, !!cutOff);
  const { placed, unplaced } = placeEdits(text, edits);
  if (placed.length + unplaced.length === 0) {
    if (cutOff) throw new Error("The answer was cut off before there was a whole change in it. Select a smaller part.");
    if (edits.length === 0) throw new Error("The model didn't answer with changes that can be used. Try again, or select the part to change.");
    say({ text, phase: "ready", note: NO_CHANGE }, NO_CHANGE);
    return;
  }
  goOn(null);
  const { from: start, to: end } = opened.state!.selection.main;
  const at = opened.state!.field(proposals).list.find((p) => p.id === id)!;
  const first = placed[0] && at.from + placed[0].to;
  // Shown the first one, unless they have gone on to write elsewhere. What they
  // selected can be more than what was sent: the line break at the end isn't.
  const show = first !== undefined && start <= at.to && end >= at.from;
  dispatchTo(docId, {
    ...(show && { selection: { anchor: first } }),
    effects: [
      splitProposal.of({ id, parts: placed, unplaced, note: cutOff ? "The answer was cut off: more may be missing." : "" }),
      EditorView.announce.of(
        [placed.length > 0 && `${count(placed.length, "change")} ready`, unplaced.length > 0 && `${unplaced.length} couldn't be placed`]
          .filter(Boolean)
          .join(", "),
      ),
      ...(show ? [EditorView.scrollIntoView(first, { yMargin: 80 })] : []),
    ],
  });
}

/** Proofread from the proposal's paragraph to the end of what was asked for,
 *  or `only` that one. */
async function proofread({ docId, language, signal, now, say, send, turn, goOn }: Work, only: boolean): Promise<void> {
  const opened = openedDocument(docId)!;
  for (;;) {
    const p = now()!;
    const done = (p.from - p.within.from) / (p.within.to - p.within.from);
    say({ note: only ? "Proofreading…" : `Proofreading… ${Math.round(done * 100)}%` });
    await turn();
    if (signal.aborted) return;
    const text = opened.state!.sliceDoc(now()!.from, now()!.to);
    const prompt = proofreadPrompt({ text, about: opened.about });
    const { raw, cutOff } = await send(prompt, () => {});
    if (signal.aborted) return;
    if (!raw.trim()) throw new Error("The model answered with no text.");
    if (cutOff) throw new Error("The answer was cut off. Raise the model's Max Tokens, then try again.");
    const reply = { doc: text, passage: { from: 0, to: text.length }, language, marker: prompt.marker };
    const fixed = saysNoMistakes(raw) ? text : withSpacesOf(text, cleanReply(raw, reply));

    const { from, to, within, run } = now()!;
    const current = opened.state!.sliceDoc(from, to);
    // The user has been writing in it: again, as it is now.
    if (current !== text && current.trim()) continue;
    const change = current === text && fixed !== text;
    const next = only ? null : unproofread(opened.state!, to, within.to);
    const id = next && makeRequestId();
    if (change) say({ text: fixed, phase: "ready", note: "" });
    goOn(id);
    dispatchTo(docId, {
      effects: [
        ...(change ? [] : [dropProposals.of([p.id])]),
        ...(next && id ? [addProposal.of({ id, run, how: "proofread", within, ...next })] : []),
      ],
    });
    if (next) continue;
    const found = opened.state!.field(proposals).list.filter((x) => x.run === run).length;
    if (found) dispatchTo(docId, { effects: EditorView.announce.of(`Proofreading is done: ${count(found, "change")}.`) });
    else useToastStore.getState().push({ kind: "info", title: "The model found nothing to correct" });
    return;
  }
}

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** Stream one reply. `onText` gets all of it so far, once a frame; empty
 *  while the model only thinks. Resolves early when `signal` is aborted. */
function stream(
  request: Omit<ChatRequest, "stream_id">,
  signal: AbortSignal,
  onText: (soFar: string) => void,
): Promise<{ raw: string; cutOff?: string }> {
  return new Promise((resolve, reject) => {
    let raw = "";
    let frame: number | null = null;
    let ended = false;
    let handle: Awaited<ReturnType<typeof startChatStream>> | null = null;
    const release = () => {
      handle?.unlisten();
      if (signal.aborted) void handle?.stop().catch(() => {});
    };
    const end = (settle: () => void) => {
      if (ended) return;
      ended = true;
      if (frame !== null) cancelAnimationFrame(frame);
      release();
      settle();
    };
    const fail = (message: string) => {
      const { provider } = request;
      const text = formatProviderError({
        provider,
        label: labelOf(provider),
        baseUrl: connectionOf(provider)?.base_url,
        raw: message,
      });
      end(() => reject(new Error(text)));
    };
    signal.addEventListener("abort", () => end(() => resolve({ raw })));
    startChatStream({ ...request, stream_id: makeRequestId() }, (ev) => {
      if (ended) return;
      if (ev.kind === "token" || ev.kind === "thinking") {
        if (ev.kind === "token") raw += ev.delta;
        frame ??= requestAnimationFrame(() => {
          frame = null;
          onText(raw);
        });
      } else if (ev.kind === "error") fail(ev.message);
      else if (ev.kind === "done") end(() => resolve({ raw, cutOff: ev.cut_off ?? undefined }));
      else if (ev.kind === "cancelled") end(() => reject(new Error("The model was stopped.")));
    })
      .then((h) => {
        handle = h;
        // Over before it was connected.
        if (ended) release();
      })
      .catch((e) => fail(e instanceof Error ? e.message : String(e)));
  });
}
