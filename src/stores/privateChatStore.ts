import { create } from "zustand";
import { logger } from "@/lib/logger";
import {
  makeRequestId,
  startChatStream,
} from "@/lib/tauri";
import {
  imagesFromAttachments,
  inlineTextAttachments,
} from "@/lib/files";
import { resolveImageScaling } from "@/lib/imageScaling";
import { cancelMemoryExtraction } from "@/lib/memory";
import { defaultNumCtx } from "@/lib/modelParams";
import { getPersona } from "@/lib/personas";
import {
  CUT_OFF_NOTE,
  contextFullNote,
  formatProviderError,
  replayableReply,
} from "@/lib/providerErrors";
import { getTone } from "@/lib/tones";
import { modelCanThink, settingsKey } from "@/lib/modelSettings";
import { modelSettingsLayer } from "./chatStore";
import { useModelsStore } from "./modelsStore";
import { useSettingsStore } from "./settingsStore";
import {
  DEFAULT_PARAMS,
  OLLAMA_ID,
  type Attachment,
  type ChatMessageIn,
  type GenerationParams,
  type MessageMetrics,
  type ProviderId,
} from "@/types";
import { kindOf, labelOf, ollamaBaseUrl } from "./providersStore";

/** Ephemeral message used inside Private Chat. NOT a DB-backed `Message` —
 *  this never gets persisted, and the schema is deliberately a subset so a
 *  mistake elsewhere can't accidentally pipe a private message through the
 *  same persistence helpers as a regular chat. */
export interface PrivateMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  attachments?: Attachment[];
  metrics?: MessageMetrics | null;
}

interface ActiveStream {
  stop: () => Promise<void>;
  unlisten: () => void;
}

interface PrivateChatState {
  open: boolean;
  messages: PrivateMessage[];
  isStreaming: boolean;
  /** Model id picked for this private session, on `provider`. Lives in
   *  memory only for the lifetime of the overlay — closing the overlay wipes
   *  it along with everything else. Reopens start blank and re-pick a
   *  default in `ModelPicker.refresh`. */
  model: string;
  /** The local connection `model` is on: the built-in engine or Ollama, the
   *  only two Private Chat talks to (models on this machine). */
  provider: ProviderId;
  params: Partial<GenerationParams>;
  /** Whether the right-side parameters sidebar is visible. Wiped on close
   *  along with the rest of the state — reopening starts with the sidebar
   *  collapsed regardless of what the user had last time. */
  paramsOpen: boolean;
  /** Selected persona id, or `null` to skip the persona layer. */
  personaId: string | null;
  /** Selected tone id, or `null` to fall back to settings.default_tone_id. */
  toneId: string | null;
  /** Free-form per-chat instructions, layered between persona prefix and
   *  tone suffix at send time. Reset by wipe(). */
  additionalSystemPrompt: string;
  /** Tracks the in-flight stream so closing the overlay (or sending a new
   *  message — but the UI gates that off) can tear it down cleanly. */
  activeStream: ActiveStream | null;
  /** The assistant placeholder currently being filled by the stream, if any.
   *  We mutate this message in place on each token event. */
  streamingMessageId: string | null;

  /** Open the overlay. Caller (PrivateChat trigger in TitleBar) is
   *  responsible for cancelling any running regular chat first; this store
   *  is intentionally agnostic of the regular chatStore so the two
   *  surfaces stay decoupled. */
  setOpen: (open: boolean) => void;
  setModel: (model: string, provider: ProviderId) => void;
  setParams: (params: Partial<GenerationParams>) => void;
  setParamsOpen: (open: boolean) => void;
  setPersona: (id: string | null) => void;
  setTone: (id: string | null) => void;
  setAdditionalSystemPrompt: (text: string) => void;
  send: (rawContent: string, attachments: Attachment[]) => Promise<void>;
  cancel: () => Promise<void>;
  /** Hard reset — wipes messages, params, persona/tone/prompt, model, and
   *  aborts any stream. Called on close so nothing about the conversation
   *  (or the prompt-shaping choices that produced it) survives. */
  wipe: () => void;
}

function randomId(): string {
  return `pm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/** The params a Private Chat request sends — and, from the same call, the
 *  values its parameters panel shows. `chatStore.readSessionParams`' merge
 *  minus the layer Private Chat doesn't use (Space defaults): DEFAULT_PARAMS
 *  (with `appNumCtx`, Settings' default context length capped at the model's
 *  maximum) < global Thinking default < Modelfile defaults < the model's
 *  Model settings < panel overrides. Sending only the overrides left the rest to Ollama's
 *  own defaults, which didn't match the panel (it showed an 8K context
 *  while Ollama used its own). */
export function effectivePrivateParams(
  overrides: Partial<GenerationParams>,
  modelDefaults: Partial<GenerationParams> | undefined,
  modelSettings: Partial<GenerationParams>,
  settings: { thinking_default: boolean },
  appNumCtx: number,
): GenerationParams {
  return {
    ...DEFAULT_PARAMS,
    num_ctx: appNumCtx,
    think: settings.thinking_default,
    ...modelDefaults,
    ...modelSettings,
    ...overrides,
  };
}

/** Compose the effective system prompt the model should see, layering in
 *  the same order chatStore.buildTaskRequest does for the regular chat:
 *  persona prefix → user-authored instructions → tone suffix. Returns null
 *  when every layer is empty so the request stays clean.
 *
 *  Intentionally simpler than buildTaskRequest: no Space context, no
 *  USER_NAME substitution, no temporal preamble. Those layers exist for
 *  persistent chats and don't belong in an ephemeral surface. */
function composeSystemPrompt(args: {
  personaId: string | null;
  toneId: string | null;
  additional: string;
  fallbackToneId: string | null | undefined;
}): string | null {
  const persona = getPersona(args.personaId);
  const tone = getTone(args.toneId ?? args.fallbackToneId);
  const base = args.additional.trim();

  let out = base.length > 0 ? base : "";
  if (persona && persona.systemPrompt.length > 0) {
    out = out ? `${persona.systemPrompt}\n\n${out}` : persona.systemPrompt;
  }
  if (tone && tone.systemPrompt.length > 0) {
    out = out ? `${out}\n\n${tone.systemPrompt}` : tone.systemPrompt;
  }
  return out.length > 0 ? out : null;
}

// rAF-batched flush for the streaming assistant message, mirroring chatStore:
// the provider emits 100+ token events/sec and a per-event `set()` + full
// `messages.map()` re-renders the whole overlay each time. We accumulate deltas
// into this module-level buffer and write to the store at most once per frame.
//
// Invariants (privacy-load-bearing for the overlay):
//   - Terminal paths (done / cancelled / error / user cancel) MUST sync-flush
//     before teardown so the last tokens stay visible.
//   - `pcReset` clears the pending frame AND the buffer — every teardown and
//     `wipe()` calls it so a stale rAF can never write into a torn-down (or
//     wiped) overlay, which would otherwise resurrect private content.
/** Monotonic token identifying the newest send. Bumped on each `send`, on
 *  `cancel` and on `wipe`, so a stream — its events, and its handle when the
 *  connect resolves — can tell whether it still belongs to the overlay. */
let pcSendToken = 0;
let pcPendingFrame: number | null = null;
let pcBuffer:
  | {
      id: string;
      content: string;
      thinking: string;
      contentDirty: boolean;
      thinkingDirty: boolean;
    }
  | null = null;

function pcFlush() {
  if (pcPendingFrame !== null) {
    cancelAnimationFrame(pcPendingFrame);
    pcPendingFrame = null;
  }
  const buf = pcBuffer;
  if (!buf || (!buf.contentDirty && !buf.thinkingDirty)) return;
  const { id, content, thinking, contentDirty, thinkingDirty } = buf;
  buf.contentDirty = false;
  buf.thinkingDirty = false;
  usePrivateChatStore.setState((s) => ({
    messages: s.messages.map((m) =>
      m.id === id
        ? {
            ...m,
            ...(contentDirty ? { content } : {}),
            ...(thinkingDirty ? { thinking } : {}),
          }
        : m,
    ),
  }));
}

function pcSchedule() {
  if (pcPendingFrame !== null) return;
  pcPendingFrame = requestAnimationFrame(() => {
    pcPendingFrame = null;
    pcFlush();
  });
}

function pcReset() {
  if (pcPendingFrame !== null) {
    cancelAnimationFrame(pcPendingFrame);
    pcPendingFrame = null;
  }
  pcBuffer = null;
}

export const usePrivateChatStore = create<PrivateChatState>((set, get) => ({
  open: false,
  messages: [],
  isStreaming: false,
  model: "",
  provider: OLLAMA_ID,
  params: {},
  paramsOpen: false,
  personaId: null,
  toneId: null,
  additionalSystemPrompt: "",
  activeStream: null,
  streamingMessageId: null,

  setOpen: (open) => set({ open }),
  setModel: (model, provider) => set({ model, provider }),
  setParams: (params) => set({ params }),
  setParamsOpen: (paramsOpen) => set({ paramsOpen }),
  setPersona: (personaId) => set({ personaId }),
  setTone: (toneId) => set({ toneId }),
  setAdditionalSystemPrompt: (additionalSystemPrompt) =>
    set({ additionalSystemPrompt }),

  send: async (rawContent, attachments) => {
    const state = get();
    if (state.isStreaming) return;
    if (!state.model) {
      throw new Error("Pick a local model to start the conversation.");
    }
    // The regular queue is held while this overlay is open, but a memory
    // extraction already running for a regular chat isn't part of it and
    // would compete for the model. Stop it; its turns stay queued.
    cancelMemoryExtraction();

    // Ollama's URL, for error messages: the backend resolves where the
    // request goes itself. The built-in engine has none worth showing.
    const settings = useSettingsStore.getState();
    const provider = state.provider;
    const baseUrl = provider === OLLAMA_ID ? ollamaBaseUrl() : undefined;

    const systemPrompt = composeSystemPrompt({
      personaId: state.personaId,
      toneId: state.toneId,
      additional: state.additionalSystemPrompt,
      fallbackToneId: settings.default_tone_id,
    });

    const inlinedContent = inlineTextAttachments(rawContent, attachments);

    const userMsg: PrivateMessage = {
      id: randomId(),
      role: "user",
      content: inlinedContent,
      attachments: attachments.length > 0 ? attachments : undefined,
    };
    const assistantMsg: PrivateMessage = {
      id: randomId(),
      role: "assistant",
      content: "",
      thinking: "",
      metrics: null,
    };

    set((s) => ({
      messages: [...s.messages, userMsg, assistantMsg],
      isStreaming: true,
      streamingMessageId: assistantMsg.id,
    }));

    // Taken before the images are scaled, so a Stop or a close while they
    // are retires this send (see `cancel` / `wipe`). Private Chat has no
    // per-chat or Space setting: the app's image scaling applies.
    const myToken = ++pcSendToken;
    const images = await imagesFromAttachments(
      attachments,
      resolveImageScaling(settings.image_scaling),
    );
    if (pcSendToken !== myToken) return;

    // The Modelfile's defaults and capabilities, awaited as a regular send
    // awaits them (`warmModelDefaults`): read straight from the cache, a cold
    // or failed load sent the app's 8K context and no `think` — and a failed
    // one was never asked again for this overlay. De-duplicated, `{}` on a
    // failure (which caches nothing, so the next send retries). The model's
    // Model settings too, as `warmModelDefaults` loads them.
    await useModelsStore.getState().ensureModelSettings();
    await useModelsStore.getState().loadModelDefaults(state.model, provider);
    if (pcSendToken !== myToken) return;

    // Build the chat history snapshot from in-memory messages only. The user
    // turn we just appended is the trailing entry with images attached; all
    // prior turns flow in as plain text.
    // A reply goes back without Loach's notes (an error), and an empty one
    // not at all — as in the regular chat's `chatHistory`.
    const history: ChatMessageIn[] = get()
      .messages.filter((m) => m.id !== userMsg.id && m.id !== assistantMsg.id)
      .map((m) => ({
        role: m.role,
        content: m.role === "assistant" ? replayableReply(m.content) : m.content,
        images: [],
      }))
      .filter((m) => m.role !== "assistant" || m.content !== "");
    history.push({ role: "user", content: inlinedContent, images });

    const streamId = makeRequestId();
    const assistantId = assistantMsg.id;

    // Start a fresh rAF-batched buffer for this assistant message (drop any
    // stale one from a prior stream first).
    pcReset();
    pcBuffer = {
      id: assistantId,
      content: "",
      thinking: "",
      contentDirty: false,
      thinkingDirty: false,
    };

    // Private Chat talks only to local models, so the local layers (Thinking
    // default, an Ollama model's Modelfile defaults) always apply, and so do
    // the model's own settings (Model settings), as in a regular chat.
    const models = useModelsStore.getState();
    const own = modelSettingsLayer(
      models.modelSettings[settingsKey(provider, state.model)],
      kindOf(provider),
    );
    const params = effectivePrivateParams(
      state.params,
      models.modelDefaults[state.model],
      own.params,
      settings,
      defaultNumCtx(settings.default_num_ctx, models.modelContextMax[state.model]),
    );
    // As in a regular chat (`chatStore.readSessionParams`): `think` only for
    // a model that can think (`modelCanThink`) — any other answers it with a
    // 400.
    if (!modelCanThink(models.modelCapabilities[state.model], own.params)) delete params.think;
    // GPU layers are Ollama's: the built-in engine offloads on its own.
    if (provider !== OLLAMA_ID) delete params.num_gpu;

    // Update helper that mutates only the assistant placeholder. Identity
    // stability matters less here than in the main chat (no global runner,
    // single open surface) so we do a simple map() per event.
    const patchAssistant = (
      patch: (m: PrivateMessage) => Partial<PrivateMessage>,
    ) => {
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === assistantId ? { ...m, ...patch(m) } : m,
        ),
      }));
    };

    // Set once this stream has ended, so a handle that arrives afterwards
    // isn't installed as if it were still running.
    let ended = false;
    const friendly = (raw: string) =>
      formatProviderError({ provider, label: labelOf(provider), baseUrl, raw });
    const teardown = () => {
      ended = true;
      // Drop any pending flush + buffer so a stale rAF can't write into the
      // torn-down overlay. Callers flush first when the final frame matters.
      pcReset();
      const handle = get().activeStream;
      if (handle) {
        try {
          handle.unlisten();
        } catch {
          /* already torn down */
        }
      }
      set({
        activeStream: null,
        isStreaming: false,
        streamingMessageId: null,
      });
    };

    try {
      const handle = await startChatStream(
        {
          stream_id: streamId,
          provider,
          model: state.model,
          // The model's own system prompt goes ahead of the overlay's, as
          // it goes ahead of a regular chat's (`baseSystemPrompt`).
          system_prompt: [own.systemPrompt, systemPrompt].filter(Boolean).join("\n\n") || null,
          messages: history,
          params,
          // Tell the backend to skip MCP tool aggregation. Without this
          // the model could autonomously call any enabled MCP server and
          // hand over prompt content as tool arguments — silently
          // breaking the "nothing leaves this box" promise the overlay
          // makes. See `commands::chat_stream`.
          private: true,
          // The built-in tools too: the overlay has nowhere to show a call,
          // its result or a file one makes, so the model would use them
          // unseen — and announce a PDF that never appears.
          no_tools: true,
        },
        (ev) => {
          // Only this send's own stream writes here. After a cancel, a wipe
          // or a newer send, its late events would land in the buffer —
          // and the conversation — of whatever came next.
          if (pcSendToken !== myToken) return;
          if (ev.kind === "token") {
            if (pcBuffer) {
              pcBuffer.content += ev.delta;
              pcBuffer.contentDirty = true;
              pcSchedule();
            }
          } else if (ev.kind === "thinking") {
            if (pcBuffer) {
              pcBuffer.thinking += ev.delta;
              pcBuffer.thinkingDirty = true;
              pcSchedule();
            }
          } else if (ev.kind === "metrics") {
            // Metrics arrive once near the end — apply immediately. They don't
            // touch content, so they don't race the content buffer.
            patchAssistant(() => ({
              metrics: {
                tokens: ev.tokens,
                elapsed_ms: ev.elapsed_ms,
                tokens_per_second: ev.tokens_per_second,
              },
            }));
          } else if (ev.kind === "error") {
            // Fold the notice into the buffered content and flush once so the
            // partial reply + error land together before teardown.
            if (pcBuffer) {
              pcBuffer.content += `\n\n_⚠ ${friendly(ev.message)}_`;
              pcBuffer.contentDirty = true;
            }
            pcFlush();
            teardown();
          } else if (ev.kind === "cancelled" || ev.kind === "done") {
            // Stopped at a limit: say so, as the regular chat does. No tools
            // go out from here (`no_tools`), so none to turn off.
            if (ev.kind === "done" && ev.cut_off && pcBuffer) {
              const note =
                ev.cut_off === "context"
                  ? contextFullNote({ provider, tools: false })
                  : CUT_OFF_NOTE;
              pcBuffer.content += `\n\n${note}`;
              pcBuffer.contentDirty = true;
            }
            // Sync-flush the last buffered tokens before tearing down so the
            // final frame of the reply doesn't vanish.
            pcFlush();
            teardown();
          }
        },
      );
      // Only adopt the handle if this send still owns the overlay and its
      // stream is still running. `wipe()` and `cancel()` read `activeStream`,
      // which is still null for the whole duration of the `await` above — so
      // a close or Stop landing in that window couldn't stop this run, and
      // installing the handle afterwards parked a live stream on a closed
      // overlay. A stream that already ended in that window (a fast error)
      // has been torn down; installed, its handle would sit there stale with
      // its listener attached. Same guard `chatStore` applies to its own
      // connect window.
      if (pcSendToken !== myToken || ended) {
        try {
          handle.unlisten();
        } catch {
          /* already torn down */
        }
        void handle.stop().catch(() => {});
        return;
      }
      set({ activeStream: { stop: handle.stop, unlisten: handle.unlisten } });
    } catch (e) {
      // Retired meanwhile: the overlay may hold a newer send by now.
      if (pcSendToken !== myToken) return;
      const detail = e instanceof Error ? e.message : String(e);
      logger.error("private chat stream failed", e);
      patchAssistant(() => ({ content: `_⚠ ${friendly(detail)}_` }));
      teardown();
    }
  },

  cancel: async () => {
    const stream = get().activeStream;
    // No handle yet while the stream connects, but a Stop then must still
    // work: retiring the send makes `send` stop the stream once its handle
    // arrives, and drops its events from here on.
    if (!stream && !get().isStreaming) return;
    pcSendToken++;
    // Land any buffered tokens so the partial reply stays visible, then drop
    // the buffer — this send's handler ignores the stream from here on, so
    // its own Cancelled event never flushes for us.
    pcFlush();
    pcReset();
    if (stream) {
      try {
        stream.unlisten();
      } catch {
        /* ignore */
      }
      try {
        await stream.stop();
      } catch (e) {
        logger.error("private chat cancel failed", e);
      }
    }
    set({
      activeStream: null,
      isStreaming: false,
      streamingMessageId: null,
    });
  },

  wipe: () => {
    // Invalidate any send still inside its connect window — see the guard in
    // `send`. Without this the overlay could close, and a stream that hadn't
    // finished connecting would install itself moments later.
    pcSendToken++;
    // Drop any pending streaming flush + buffered tokens FIRST so a queued rAF
    // can't write private content back into the overlay we're about to clear.
    pcReset();
    const stream = get().activeStream;
    if (stream) {
      try {
        stream.unlisten();
      } catch {
        /* ignore */
      }
      // Fire the backend cancel without awaiting — close should feel
      // instant. The Rust side cleans up its registry entry regardless.
      void stream.stop().catch(() => {});
    }
    // Hydrogen-bomb wipe: every field listed in `PrivateChatState` resets
    // to its initial value. No "UI prefs survive" carve-outs — even the
    // picked model and the sidebar-open flag are erased so a reopen
    // betrays nothing about the prior session (not even which model the
    // user was talking to). `ModelPicker` re-derives a default the next
    // time the overlay opens.
    //
    // Caveat — the "wipe" boundary is GC, not zero-on-free. JS strings are
    // immutable, so we can drop the references but we can't overwrite the
    // base64 attachment bytes (or message contents) sitting in the V8 /
    // WebView2 heap. Once the runtime garbage-collects them the slots are
    // reusable, but until then a process-memory dump could still find the
    // strings. Acceptable for the documented threat model (single-user
    // desktop app, no remote attacker, no on-disk persistence) — if zero-
    // on-free becomes a requirement, attachments would need to be carried
    // as `Uint8Array` end-to-end so we could `fill(0)` them here.
    set({
      open: false,
      messages: [],
      isStreaming: false,
      activeStream: null,
      streamingMessageId: null,
      model: "",
  provider: OLLAMA_ID,
      params: {},
      paramsOpen: false,
      personaId: null,
      toneId: null,
      additionalSystemPrompt: "",
    });
  },
}));
