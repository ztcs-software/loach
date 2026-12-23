import { EditorView } from "@codemirror/view";
import { cancelChatTitles } from "@/lib/autoTitle";
import { logger } from "@/lib/logger";
import { cancelMemoryExtraction } from "@/lib/memory";
import { decodeModelChoice } from "@/lib/modelChoice";
import { thinkingOff } from "@/lib/oneShot";
import { formatProviderError } from "@/lib/providerErrors";
import { makeRequestId, modelPreload, startChatStream } from "@/lib/tauri";
import { cleanReply, looksCut } from "@/lib/writerEdits";
import { passageOf, writerPrompt, type WriterAsk } from "@/lib/writerPrompts";
import { addProposal, dropping, proposalOf, updateProposal, type Proposal } from "@/lib/writerProposals";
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
import { connectionOf, isLocalProvider, labelOf, suggestedModelFor } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { dispatchTo, openedDocument, useWriterStore } from "@/stores/writerStore";
import type { ChatRequest, ProviderId } from "@/types";

/*
 * Writer's requests, one at a time. Each works on the selection or at the
 * cursor and writes into a proposal (`writerProposals`), never into the
 * document. Like Arena's they go out with no tools and without a chat's extra
 * layers: custom instructions such as "answer in bullet points" would break
 * every rewrite.
 */

/** What each proposal was asked for with, for Try again. */
const asks = new Map<string, { docId: string; ask: WriterAsk }>();

/** The request under way. */
let running: AbortController | null = null;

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

/** Start loading Writer's model, if it's a local one, before it's asked for
 *  anything: the first load takes seconds. */
export async function warmWriterModel(): Promise<void> {
  const { provider, model } = writerModel();
  if (!model || !isLocalProvider(provider) || running || localModelTaken()) return;
  await warmModelDefaults({ provider, model });
  const { num_ctx, num_gpu, num_thread } = resolveTurnParams(provider, model, {}, {});
  await modelPreload(provider, model, num_ctx, num_gpu, num_thread).catch(() => {});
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

/** Ask for a change to what's selected in document `docId`, or for text at
 *  its cursor. */
export function askWriter(docId: string, ask: WriterAsk): void {
  const state = openedDocument(docId)?.state;
  if (!state || running) return;
  const { from, to } = state.selection.main;
  const passage = passageOf(state.doc.toString(), from, to);
  const id = makeRequestId();
  asks.set(id, { docId, ask });
  dispatchTo(docId, {
    selection: { anchor: passage.to },
    // With room for the line under it.
    effects: [addProposal.of({ id, ...passage }), EditorView.scrollIntoView(passage.to, { yMargin: 80 })],
  });
  void work(id);
}

export function retryProposal(id: string): void {
  if (!running) void work(id);
}

/** Stop the request under way. */
export function stopWriter(): void {
  running?.abort();
}

async function work(id: string): Promise<void> {
  const { docId, ask } = asks.get(id)!;
  const abort = new AbortController();
  const { signal } = abort;
  running = abort;
  useWriterStore.setState({ asking: docId });
  // A chat's title or a memory extraction would compete for the model; they
  // go again when this is done.
  cancelChatTitles();
  cancelMemoryExtraction();

  const now = () => proposalOf(openedDocument(docId)?.state, id);
  const say = (patch: Partial<Pick<Proposal, "text" | "phase" | "note">>, aloud?: string) =>
    dispatchTo(docId, {
      effects: [updateProposal.of({ id, ...patch }), ...(aloud ? [EditorView.announce.of(aloud)] : [])],
    });
  const opened = openedDocument(docId)!;
  // Undo took the passage away, or the document was deleted.
  opened.onChange = () => {
    if (!now()) abort.abort();
  };

  let written = "";
  const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  try {
    const { provider, model } = writerModel();
    if (!model) throw new Error("There's no model to ask yet. Pick one at the top of the page.");
    say({ text: "", phase: "working", note: `Asking ${model}…` }, "Asking the model.");
    if (isLocalProvider(provider) && localModelTaken()) {
      say({ note: "Waiting for another reply to finish…" });
      await localModelFree(signal);
      if (!signal.aborted) say({ note: `Asking ${model}…` });
    }
    await Promise.race([warmModelDefaults({ provider, model }), stopped]);
    const target = now();
    if (signal.aborted || !target) return;

    const language = useWriterStore.getState().documents.find((d) => d.id === docId)?.language ?? "text";
    const doc = opened.state!.doc.toString();
    const passage = { from: target.from, to: target.to };
    const params = {
      ...resolveTurnParams(provider, model, {}, ask.temperature === undefined ? {} : { temperature: ask.temperature }),
      ...thinkingOff(provider, model),
    };
    const prompt = writerPrompt({
      doc,
      passage,
      language,
      about: opened.about,
      ask,
      context: params.num_ctx!,
      maxReply: params.max_tokens,
    });
    if (!prompt) throw new Error("This is too long for the model to rewrite in one go. Select a smaller part.");

    const clean = (raw: string) => cleanReply(raw, { doc, passage, language, marker: prompt.marker });
    const { raw, cutOff } = await stream(
      {
        provider,
        model,
        system_prompt: prompt.system,
        messages: [{ role: "user", content: prompt.user, images: [] }],
        params,
        private: true,
        no_tools: true,
      },
      signal,
      (soFar) => {
        written = clean(soFar);
        say(soFar ? { text: written, note: "Writing…" } : { note: "Thinking…" });
      },
    );
    if (signal.aborted) return;

    const text = clean(raw);
    const old = doc.slice(passage.from, passage.to);
    if (!text) throw new Error("The model answered with no text.");
    say(
      {
        text,
        phase: "ready",
        note:
          text === old
            ? "The model would change nothing."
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
      text === old ? "The model would change nothing." : "The change is ready to be accepted or discarded.",
    );
  } catch (e) {
    if (signal.aborted) return;
    logger.warn("writer request failed", e);
    const why = e instanceof Error ? e.message : String(e);
    say({ text: "", phase: "failed", note: why }, why);
  } finally {
    opened.onChange = undefined;
    const left = signal.aborted ? now() : undefined;
    // Stopped: half a rewrite is of no use, but text at the cursor is.
    if (left && left.from === left.to && written) say({ text: written, phase: "ready", note: "Stopped before it was done." });
    else if (left) dispatchTo(docId, dropping(id));
    running = null;
    useWriterStore.setState({ asking: null });
    startParkedCalls();
  }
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
