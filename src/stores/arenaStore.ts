import { create } from "zustand";
import { logger } from "@/lib/logger";
import { appendMessage, makeRequestId, startChatStream, updateMessage } from "@/lib/tauri";
import { imagesFromAttachments, inlineTextAttachments } from "@/lib/files";
import { cancelChatTitles, placeholderTitle } from "@/lib/autoTitle";
import { resolveImageScaling } from "@/lib/imageScaling";
import { cancelMemoryExtraction } from "@/lib/memory";
import { settingsKey } from "@/lib/modelSettings";
import { CUT_OFF_NOTE, contextFullNote, formatProviderError, replayableReply } from "@/lib/providerErrors";
import { modelSettingsLayer, resolveTurnParams, startParkedCalls, useChatStore } from "./chatStore";
import { useModelsStore } from "./modelsStore";
import { connectionOf, isLocalProvider, kindOf, labelOf } from "./providersStore";
import { useSettingsStore } from "./settingsStore";
import { useSpaceStore } from "./spaceStore";
import { useUIStore } from "./uiStore";
import type {
  Attachment,
  ChatMessageIn,
  ChatRequest,
  GenerationParams,
  Message,
  MessageMetrics,
  ProviderId,
} from "@/types";

/**
 * Arena: one message sent to two models (or one model set up two ways) side
 * by side, to compare their replies. Each side keeps its own conversation —
 * a later turn sees only that side's earlier replies — and its own model,
 * parameters and instructions. In memory only, like Private Chat: it lasts
 * while the app is open and Clear starts over; Continue as a chat copies a
 * side into a regular, saved chat.
 *
 * Replies go out with no tools and no MCP servers (`no_tools`, `private`),
 * and without a chat's extra layers (memory, Library sources, agents, the
 * app's custom instructions), so what's compared is the model itself.
 */

export type ArenaSideId = "a" | "b";
export const ARENA_SIDES: readonly ArenaSideId[] = ["a", "b"];

/** Which reply a round's vote picked. */
export type ArenaVote = "a" | "b" | "tie";

export interface ArenaMessage {
  id: string;
  role: "user" | "assistant";
  /** What the model gets: a user turn with its text attachments inlined. */
  content: string;
  /** A user turn as typed, for the transcript and a continued chat's title. */
  text?: string;
  thinking?: string;
  attachments?: Attachment[];
  /** The model that wrote a reply: a side's model can change between rounds. */
  provider?: ProviderId;
  model?: string;
  metrics?: MessageMetrics | null;
  /** Milliseconds from the request to the first token (or thinking). */
  firstTokenMs?: number | null;
  /** A note `content` ends on that tells which provider wrote it, and the one
   *  shown in its place while the models are hidden. */
  tellingNote?: { note: string; hidden: string };
}

const HIDDEN_ERROR_NOTE = "\n\n_⚠ This side's reply failed. Vote or reveal the models to see why._";
/** `contextFullNote`'s advice differs between local and other providers. */
const HIDDEN_CONTEXT_NOTE = "\n\n_⚠ Cut off: the context window is full._";

/** A reply as the transcript shows it: with the models `hidden`, without a
 *  note that would give its side away. */
export function shownContent({ content, tellingNote }: ArenaMessage, hidden: boolean): string {
  return hidden && tellingNote && content.endsWith(tellingNote.note)
    ? content.slice(0, -tellingNote.note.length) + tellingNote.hidden
    : content;
}

export interface ArenaSide {
  provider: ProviderId | null;
  model: string;
  /** The parameters set in Arena; the rest come from the model's own layers,
   *  as a new chat's would (`resolveTurnParams`). */
  params: Partial<GenerationParams>;
  /** This side's instructions, sent after the model's own system prompt. */
  systemPrompt: string;
  messages: ArenaMessage[];
  /** "waiting": in the round, but its request hasn't gone out yet (taking
   *  turns, or images and model details still loading). */
  phase: "idle" | "waiting" | "streaming";
  /** The reply this round is writing. */
  replyId: string | null;
  /** Which tab the side shows. */
  view: "chat" | "params";
}

interface ArenaState {
  sides: Record<ArenaSideId, ArenaSide>;
  /** A round in flight, from its send until both sides are done. */
  running: boolean;
  /** Answer one side at a time. `null` follows the models: on when both are
   *  local, so they don't compete for the GPU and their speeds compare. */
  takeTurns: boolean | null;
  /** The sides are shuffled at a comparison's first send and their models
   *  hidden until a vote or Reveal. */
  blind: boolean;
  revealed: boolean;
  /** Each round's vote, by the round's index. */
  votes: Record<number, ArenaVote>;

  setModel: (side: ArenaSideId, provider: ProviderId, model: string) => void;
  setParams: (side: ArenaSideId, params: Partial<GenerationParams>) => void;
  setSystemPrompt: (side: ArenaSideId, text: string) => void;
  setView: (side: ArenaSideId, view: ArenaSide["view"]) => void;
  setTakeTurns: (on: boolean) => void;
  /** Only before a comparison's first send: blind is decided by its shuffle. */
  setBlind: (on: boolean) => void;
  /** Send to both sides. Throws without a model on each. */
  send: (rawContent: string, attachments: Attachment[]) => Promise<void>;
  /** Stop the round: both replies keep what they have. */
  stop: () => void;
  /** Start over: both conversations and the votes go, the setup stays. */
  clear: () => void;
  /** Vote on the latest round, which also reveals blind models. */
  vote: (choice: ArenaVote) => void;
  reveal: () => void;
  /** Copy a side's conversation, model and settings into a new regular chat
   *  and open it. */
  continueAsChat: (side: ArenaSideId) => Promise<void>;
}

/** Rounds so far: every send adds one user turn to each side. */
export function roundCount(s: Pick<ArenaState, "sides">): number {
  return s.sides.a.messages.filter((m) => m.role === "user").length;
}

/** Whether a round runs its sides one at a time. */
export function takesTurns(s: Pick<ArenaState, "sides" | "takeTurns">): boolean {
  return s.takeTurns ?? (isLocalProvider(s.sides.a.provider) && isLocalProvider(s.sides.b.provider));
}

/** Whether the models are hidden: a blind comparison that has started and
 *  isn't revealed yet. Before its first send the setup shows, to pick them. */
export function modelsHidden(s: Pick<ArenaState, "sides" | "blind" | "revealed">): boolean {
  return s.blind && !s.revealed && roundCount(s) > 0;
}

function emptySide(): ArenaSide {
  return {
    provider: null,
    model: "",
    params: {},
    systemPrompt: "",
    messages: [],
    phase: "idle",
    replyId: null,
    view: "chat",
  };
}

function newId(): string {
  return `am_${makeRequestId()}`;
}

function setSide(id: ArenaSideId, patch: Partial<ArenaSide>) {
  useArenaStore.setState((s) => ({ sides: { ...s.sides, [id]: { ...s.sides[id], ...patch } } }));
}

function patchMessage(id: ArenaSideId, messageId: string, patch: Partial<ArenaMessage>) {
  useArenaStore.setState((s) => ({
    sides: {
      ...s.sides,
      [id]: {
        ...s.sides[id],
        messages: s.sides[id].messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)),
      },
    },
  }));
}

/** Load what a send reads about a side's model: its Model settings, and a
 *  local model's defaults and capabilities. A failed load caches nothing,
 *  so the next send asks again. */
async function warmSide(provider: ProviderId, model: string): Promise<void> {
  const models = useModelsStore.getState();
  await models.ensureModelSettings();
  if (isLocalProvider(provider) && model) await models.loadModelDefaults(model, provider);
}

/** A side's request for this round: its earlier turns as history (a reply
 *  without Loach's notes, an empty one not at all, as a chat sends them),
 *  then the new user turn with its images. */
function sideRequest(
  side: ArenaSide,
  prior: ArenaMessage[],
  content: string,
  images: string[],
): Omit<ChatRequest, "stream_id"> {
  const provider = side.provider!;
  const messages: ChatMessageIn[] = prior
    .map((m) => ({
      role: m.role,
      content: m.role === "assistant" ? replayableReply(m.content) : m.content,
      images: [],
    }))
    .filter((m) => m.role !== "assistant" || m.content !== "");
  messages.push({ role: "user", content, images });
  // The model's own system prompt (Model settings) goes ahead of the side's,
  // as it goes ahead of a chat's.
  const own = modelSettingsLayer(
    useModelsStore.getState().modelSettings[settingsKey(provider, side.model)],
    kindOf(provider),
  );
  return {
    provider,
    model: side.model,
    system_prompt: [own.systemPrompt, side.systemPrompt.trim()].filter(Boolean).join("\n\n") || null,
    messages,
    params: resolveTurnParams(provider, side.model, {}, side.params),
    // No MCP servers and no built-in tools: Arena has nowhere to show a call
    // or ask for its approval, and compares the models themselves.
    private: true,
    no_tools: true,
  };
}

// The streaming replies, batched to one store write per animation frame as
// the chat's and Private Chat's are: a provider sends 100+ tokens a second.
// Every way a reply ends flushes first, so its last tokens stay.

interface ReplyBuffer {
  replyId: string;
  content: string;
  thinking: string;
  dirty: boolean;
}

/** Bumped by every send, Stop and Clear: a stream whose round it no longer
 *  is drops what it still sends, and is stopped when its handle arrives. */
let roundToken = 0;
const buffers: Partial<Record<ArenaSideId, ReplyBuffer>> = {};
let frame: number | null = null;

/** A side's stream in flight: its handle once connected, and how to end it. */
interface LiveReply {
  handle: { stop: () => Promise<void>; unlisten: () => void } | null;
  end: () => void;
}
const live: Partial<Record<ArenaSideId, LiveReply>> = {};

function flush() {
  if (frame !== null) {
    cancelAnimationFrame(frame);
    frame = null;
  }
  const dirty = ARENA_SIDES.flatMap((id) => {
    const buf = buffers[id];
    if (!buf?.dirty) return [];
    buf.dirty = false;
    return [{ id, replyId: buf.replyId, content: buf.content, thinking: buf.thinking }];
  });
  if (dirty.length === 0) return;
  useArenaStore.setState((s) => {
    const sides = { ...s.sides };
    for (const d of dirty) {
      sides[d.id] = {
        ...sides[d.id],
        messages: sides[d.id].messages.map((m) =>
          m.id === d.replyId ? { ...m, content: d.content, thinking: d.thinking } : m,
        ),
      };
    }
    return { sides };
  });
}

function schedule() {
  if (frame !== null) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    flush();
  });
}

/** End every stream in flight: what they wrote so far stays. */
function abortLive() {
  for (const id of ARENA_SIDES) {
    const run = live[id];
    if (!run) continue;
    const handle = run.handle;
    run.end();
    if (handle) void handle.stop().catch((e) => logger.error("arena stop failed", e));
  }
}

/** Stream one side's reply. Resolves when it ends however it ends — done,
 *  an error, Stop or Clear — so a round taking turns can start the next. */
function runSide(id: ArenaSideId, token: number, request: Omit<ChatRequest, "stream_id">): Promise<void> {
  const replyId = useArenaStore.getState().sides[id].replyId;
  if (roundToken !== token || !replyId) return Promise.resolve();
  const provider = request.provider;
  const friendly = (raw: string) =>
    formatProviderError({ provider, label: labelOf(provider), baseUrl: connectionOf(provider)?.base_url, raw });
  setSide(id, { phase: "streaming" });
  return new Promise<void>((resolve) => {
    const buf: ReplyBuffer = { replyId, content: "", thinking: "", dirty: false };
    buffers[id] = buf;
    const startedAt = performance.now();
    let first = true;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      flush();
      delete buffers[id];
      const run = live[id];
      delete live[id];
      try {
        run?.handle?.unlisten();
      } catch {
        /* already torn down */
      }
      setSide(id, { phase: "idle", replyId: null });
      resolve();
    };
    live[id] = { handle: null, end };
    const noteFirst = () => {
      if (!first) return;
      first = false;
      patchMessage(id, replyId, { firstTokenMs: Math.round(performance.now() - startedAt) });
    };
    const append = (text: string) => {
      buf.content += text;
      buf.dirty = true;
    };
    const appendTelling = (note: string, hidden: string) => {
      append(note);
      patchMessage(id, replyId, { tellingNote: { note, hidden } });
    };

    startChatStream({ ...request, stream_id: makeRequestId() }, (ev) => {
      if (roundToken !== token || ended) return;
      if (ev.kind === "token") {
        noteFirst();
        append(ev.delta);
        schedule();
      } else if (ev.kind === "thinking") {
        noteFirst();
        buf.thinking += ev.delta;
        buf.dirty = true;
        schedule();
      } else if (ev.kind === "metrics") {
        patchMessage(id, replyId, {
          metrics: { tokens: ev.tokens, elapsed_ms: ev.elapsed_ms, tokens_per_second: ev.tokens_per_second },
        });
      } else if (ev.kind === "error") {
        appendTelling(`\n\n_⚠ ${friendly(ev.message)}_`, HIDDEN_ERROR_NOTE);
        end();
      } else if (ev.kind === "done" || ev.kind === "cancelled") {
        // Stopped at a limit: say so, as a chat does. No tools go out from
        // here, so there are none to turn off.
        if (ev.kind === "done" && ev.cut_off === "context") {
          appendTelling(`\n\n${contextFullNote({ provider, tools: false })}`, HIDDEN_CONTEXT_NOTE);
        } else if (ev.kind === "done" && ev.cut_off) {
          append(`\n\n${CUT_OFF_NOTE}`);
        }
        end();
      }
    })
      .then((handle) => {
        // Stopped, cleared or already over while connecting: not adopted.
        if (roundToken !== token || ended) {
          try {
            handle.unlisten();
          } catch {
            /* already torn down */
          }
          void handle.stop().catch(() => {});
          return;
        }
        const run = live[id];
        if (run) run.handle = handle;
      })
      .catch((e) => {
        if (roundToken !== token || ended) return;
        logger.error("arena stream failed", e);
        appendTelling(`_⚠ ${friendly(e instanceof Error ? e.message : String(e))}_`, HIDDEN_ERROR_NOTE);
        end();
      });
  });
}

export const useArenaStore = create<ArenaState>((set, get) => ({
  sides: { a: emptySide(), b: emptySide() },
  running: false,
  takeTurns: null,
  blind: false,
  revealed: false,
  votes: {},

  setModel: (side, provider, model) => {
    if (get().running) return;
    setSide(side, { provider, model });
    // So the Parameters tab shows the model's own values, as a chat's does.
    void warmSide(provider, model);
  },
  setParams: (side, params) => setSide(side, { params }),
  setSystemPrompt: (side, systemPrompt) => setSide(side, { systemPrompt }),
  setView: (side, view) => setSide(side, { view }),
  setTakeTurns: (takeTurns) => set({ takeTurns }),
  setBlind: (blind) => {
    if (roundCount(get()) > 0) return;
    set({ blind });
  },

  send: async (rawContent, attachments) => {
    const state = get();
    if (state.running) return;
    const { a, b } = state.sides;
    if (!a.provider || !a.model || !b.provider || !b.model) {
      throw new Error("Pick a model on both sides.");
    }
    // A title call or a memory extraction running for a chat would compete
    // for the model and skew the speeds; its chats and turns stay queued.
    cancelChatTitles();
    cancelMemoryExtraction();
    // A blind comparison shuffles its sides once, at the start, so which
    // side is which model is a coin toss the user didn't see.
    if (state.blind && roundCount(state) === 0 && Math.random() < 0.5) {
      const setup = (x: ArenaSide) => ({
        provider: x.provider,
        model: x.model,
        params: x.params,
        systemPrompt: x.systemPrompt,
      });
      set((s) => ({
        sides: { a: { ...s.sides.a, ...setup(s.sides.b) }, b: { ...s.sides.b, ...setup(s.sides.a) } },
      }));
    }

    const token = ++roundToken;
    const turns = takesTurns(get());
    const content = inlineTextAttachments(rawContent, attachments);
    const prior = { a: get().sides.a.messages, b: get().sides.b.messages };
    const replyIds = { a: newId(), b: newId() };
    set((s) => {
      const sides = { ...s.sides };
      for (const id of ARENA_SIDES) {
        const side = s.sides[id];
        sides[id] = {
          ...side,
          phase: "waiting",
          replyId: replyIds[id],
          messages: [
            ...side.messages,
            {
              id: newId(),
              role: "user",
              content,
              text: rawContent,
              attachments: attachments.length > 0 ? attachments : undefined,
            },
            {
              id: replyIds[id],
              role: "assistant",
              content: "",
              thinking: "",
              provider: side.provider!,
              model: side.model,
              metrics: null,
              firstTokenMs: null,
            },
          ],
        };
      }
      return { sides, running: true };
    });

    let requests: Record<ArenaSideId, Omit<ChatRequest, "stream_id">>;
    try {
      // Arena has no per-chat or Space setting: the app's image scaling.
      const images = await imagesFromAttachments(
        attachments,
        resolveImageScaling(useSettingsStore.getState().image_scaling),
      );
      if (roundToken !== token) return;
      const sides = get().sides;
      await Promise.all(ARENA_SIDES.map((id) => warmSide(sides[id].provider!, sides[id].model)));
      if (roundToken !== token) return;
      requests = {
        a: sideRequest(get().sides.a, prior.a, content, images),
        b: sideRequest(get().sides.b, prior.b, content, images),
      };
    } catch (e) {
      if (roundToken !== token) return;
      logger.error("arena send failed", e);
      const note = `_⚠ ${e instanceof Error ? e.message : String(e)}_`;
      for (const id of ARENA_SIDES) patchMessage(id, replyIds[id], { content: note });
      set((s) => ({
        running: false,
        sides: {
          a: { ...s.sides.a, phase: "idle", replyId: null },
          b: { ...s.sides.b, phase: "idle", replyId: null },
        },
      }));
      return;
    }

    if (turns) {
      await runSide("a", token, requests.a);
      await runSide("b", token, requests.b);
    } else {
      await Promise.all(ARENA_SIDES.map((id) => runSide(id, token, requests[id])));
    }
    if (roundToken === token) set({ running: false });
  },

  stop: () => {
    if (!get().running) return;
    roundToken++;
    abortLive();
    set((s) => ({
      running: false,
      sides: {
        a: { ...s.sides.a, phase: "idle", replyId: null },
        b: { ...s.sides.b, phase: "idle", replyId: null },
      },
    }));
  },

  clear: () => {
    roundToken++;
    abortLive();
    set((s) => ({
      running: false,
      revealed: false,
      votes: {},
      sides: {
        a: { ...s.sides.a, messages: [], phase: "idle", replyId: null },
        b: { ...s.sides.b, messages: [], phase: "idle", replyId: null },
      },
    }));
  },

  vote: (choice) => {
    const s = get();
    const round = roundCount(s) - 1;
    if (s.running || round < 0) return;
    set({ votes: { ...s.votes, [round]: choice }, revealed: true });
  },

  reveal: () => set({ revealed: true }),

  continueAsChat: async (id) => {
    const state = get();
    if (state.running) return;
    const side = state.sides[id];
    // The model that wrote the latest reply: the side's own may have changed since.
    const last = [...side.messages].reverse().find((m) => m.role === "assistant" && m.provider && m.model);
    const provider = last?.provider ?? side.provider;
    const model = last?.model ?? side.model;
    if (!provider || !model || side.messages.length === 0) return;

    // "No agent": the chat carries on as this side, not as an agent picked
    // on the welcome screen meanwhile.
    useUIStore.getState().setPendingAgent({ id: null });
    const chat = useChatStore.getState();
    const session = await chat.newSession({ provider, model, spaceId: null });
    try {
      const rows: Message[] = [];
      for (const m of side.messages) {
        // A reply with nothing in it (a Stop before its first token) has
        // nothing to carry over.
        if (m.role === "assistant" && !m.content.trim()) continue;
        const row = await appendMessage({
          session_id: session.id,
          role: m.role,
          content: m.content,
          attachments_json: m.attachments?.length ? JSON.stringify(m.attachments) : null,
        });
        if (m.role === "assistant" && (m.thinking || m.metrics)) {
          const thinking = m.thinking || null;
          const metrics_json = m.metrics ? JSON.stringify(m.metrics) : null;
          await updateMessage({ id: row.id, session_id: session.id, content: m.content, thinking, metrics_json });
          rows.push({ ...row, thinking, metrics_json });
        } else {
          rows.push(row);
        }
      }
      useChatStore.setState((s) => ({ messages: { ...s.messages, [session.id]: rows } }));
      // The side's instructions and parameters become the chat's own.
      if (side.systemPrompt.trim()) await chat.setSessionSystemPrompt(session.id, side.systemPrompt.trim());
      if (Object.keys(side.params).length > 0) await chat.setSessionParams(session.id, side.params);
    } catch (e) {
      // Part of a conversation would pass for all of it.
      await chat.remove(session.id).catch((err) => logger.warn("couldn't remove a half-copied chat", err));
      throw e;
    }
    const first = side.messages.find((m) => m.role === "user");
    // A chat's own first-message title, which the model replaces after the
    // chat's next reply.
    const title = placeholderTitle(first?.text ?? first?.content ?? "");
    if (title) {
      // Best-effort, as a chat's own first-message title is.
      await chat
        .rename(session.id, title)
        .catch((e) => logger.warn("couldn't title the chat continued from Arena", e));
    }
    useSpaceStore.getState().setViewingSpace(null);
    useModelsStore.getState().setViewingModel(null);
    useUIStore.getState().setSidebarTab("chats");
  },
}));

// However a round ends, the chats and turns that waited for it go next.
useArenaStore.subscribe((s, prev) => {
  if (prev.running && !s.running) startParkedCalls();
});
