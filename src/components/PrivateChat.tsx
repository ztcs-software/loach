import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Ghost,
  Info,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Sliders,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Slider } from "@/components/ui/slider";
import { ErrorBoundary } from "./ErrorBoundary";
import { FileChip } from "./FileChip";
import { ChipDivider, PersonaChip, ToneChip } from "./ComposerChip";
import { Markdown, StreamingMarkdown } from "./Markdown";
import { fileToAttachment, FileTooLargeError } from "@/lib/files";
import { logger } from "@/lib/logger";
import { providerModels } from "@/lib/tauri";
import { kindOf, labelOf, useOllamaBaseUrl, useProvidersStore } from "@/stores/providersStore";
import { settingsKey } from "@/lib/modelSettings";
import {
  DEFAULT_PERSONA_ID,
  getPersona,
  PERSONAS,
  type Persona,
} from "@/lib/personas";
import { DEFAULT_TONE_ID, getTone, TONES, type Tone } from "@/lib/tones";
import { modelCanThink, modelSettingsLayer, useChatStore } from "@/stores/chatStore";
import { useDefaultNumCtx, useModelsStore } from "@/stores/modelsStore";
import {
  effectivePrivateParams,
  usePrivateChatStore,
  type PrivateMessage,
} from "@/stores/privateChatStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpeechStore } from "@/stores/speechStore";
import {
  BUILTIN_ID,
  DEFAULT_PARAMS,
  OLLAMA_ID,
  type Attachment,
  type GenerationParams,
  type ModelInfo,
  type ProviderId,
} from "@/types";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// PrivateChat overlay
//
// A 90% viewport, dark-only surface for ephemeral conversations. Bypasses
// SQLite entirely (no createSession / appendMessage / updateMessage calls).
// Only local models (the built-in engine's and Ollama's) are allowed. On close, all messages, attachments, and any
// persona / tone / instructions the user picked are wiped.
//
// Layout (when params sidebar is open):
//   ┌────────────────────────────────────────────┐
//   │ Header (title + model + params + close)    │
//   ├────────────────────────────────┬───────────┤
//   │ Body (transcript / empty hero) │ Params    │
//   │                                │ sidebar   │
//   │ Composer                       │           │
//   └────────────────────────────────┴───────────┘
// ---------------------------------------------------------------------------

export function PrivateChat() {
  const open = usePrivateChatStore((s) => s.open);
  const paramsOpen = usePrivateChatStore((s) => s.paramsOpen);

  // Hold the regular chat queue for as long as the overlay is up. The entry
  // points (TitleBar, the `/private` command) already cancel whichever chat is
  // *streaming*, but the queue would then promote the next waiter straight
  // into the gap and stream it into SQLite behind the overlay, competing for
  // the same model slot. Tied to the overlay's lifetime rather than to the
  // entry points so that every exit — the X button, an unmount into the lock
  // screen — releases the hold.
  useEffect(() => {
    if (!open) return;
    const { setQueueHeld } = useChatStore.getState();
    setQueueHeld(true);
    // A reply being read aloud stops too: its Stop is behind the overlay.
    useSpeechStore.getState().stop();
    return () => setQueueHeld(false);
  }, [open]);

  if (!open) return null;

  return (
    // The overlay starts BELOW the app's title bar (`top-9` = 36 px, the
    // TitleBar's `h-9`) instead of covering the full viewport. The real
    // TitleBar stays visible and interactive at the top, so the user can
    // still drag the OS window, minimize, maximize, and close exactly the
    // same way as anywhere else in the app.
    //
    // Deliberately NO backdrop-click and NO Escape close handler: the
    // overlay's wipe() is destructive (transcript is gone the moment it
    // runs), so the only way out is the explicit X button in the header.
    <div
      className="dark fixed inset-x-0 bottom-0 top-9 z-[80] flex items-center justify-center bg-black/55 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Private Chat"
    >
      <div className="dark flex h-[90vh] w-[90vw] max-w-[1280px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-zinc-900 text-zinc-100 shadow-2xl">
        <PrivateChatHeader />
        {/* Its own boundary: a render crash in a reply or the composer would
            otherwise reach the root and take the whole app down with it. The
            header stays outside it, so the X still closes and wipes. */}
        <ErrorBoundary name="Private Chat">
          <div className="flex min-h-0 flex-1">
            <div className="flex min-w-0 flex-1 flex-col">
              <PrivateChatBody />
              <PrivateChatComposer />
            </div>
            {paramsOpen && <PrivateParamsPanel />}
          </div>
        </ErrorBoundary>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Header — immutable title left, model picker + params toggle + close right
// ---------------------------------------------------------------------------

function PrivateChatHeader() {
  const wipe = usePrivateChatStore((s) => s.wipe);
  const paramsOpen = usePrivateChatStore((s) => s.paramsOpen);
  const setParamsOpen = usePrivateChatStore((s) => s.setParamsOpen);
  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 px-4">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Ghost className="h-4 w-4 shrink-0 text-zinc-400" aria-hidden />
        <span className="font-medium text-zinc-100">Private Chat</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <ModelPicker />
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setParamsOpen(!paramsOpen)}
          aria-label="Toggle parameters"
          aria-pressed={paramsOpen}
          title="Parameters"
          className={cn(
            "rounded-xl text-zinc-300 hover:bg-white/10 hover:text-zinc-50",
            paramsOpen && "bg-white/10 text-zinc-50",
          )}
        >
          <Sliders className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={wipe}
          aria-label="Close Private Chat"
          title="Close — wipes the conversation"
          className="rounded-xl text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Model picker — local models only: the built-in engine's and Ollama's
// ---------------------------------------------------------------------------

/** An Ollama cloud model (`gpt-oss:120b-cloud`, `glm-4.6:cloud`): listed
 *  beside the installed ones, but Ollama runs it on ollama.com. */
function isCloudModel(id: string): boolean {
  return /:(?:.+-)?cloud$/i.test(id);
}

/** An embedding-only model (EmbeddingGemma, nomic-embed-text, …), which
 *  can't chat: its capabilities say "embedding" — or, from Ollama's
 *  `/api/show`, lack "completion" — or, before they're known (or when they
 *  came back empty), its name says "embed". The built-in engine's never list
 *  "completion": they say what else a model can do. */
function isEmbeddingModel(id: string, capabilities: string[] | undefined, provider: ProviderId = OLLAMA_ID): boolean {
  if (capabilities?.includes("embedding")) return true;
  if (capabilities && capabilities.length > 0) return provider === OLLAMA_ID && !capabilities.includes("completion");
  return /embed/i.test(id);
}

/** One section of the picker: a local connection and what it lists. */
interface PickerGroup {
  id: ProviderId;
  /** It answered; `false` is down (or switched off), `null` not asked yet. */
  up: boolean;
  models: ModelInfo[];
}

/** Does this base URL name this machine? Mirrors the backend's
 *  `ollama_launch::is_loopback_host`, so `0.0.0.0` counts as local. */
function isLoopbackUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  // `hostname` keeps the brackets on IPv6 literals and normalises them, so
  // any spelling of ::1 arrives as `[::1]`.
  return (
    host === "localhost" ||
    host === "ip6-localhost" ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "[::]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

function ModelPicker() {
  const model = usePrivateChatStore((s) => s.model);
  const provider = usePrivateChatStore((s) => s.provider);
  const setModel = usePrivateChatStore((s) => s.setModel);
  const ollamaBaseUrl = useOllamaBaseUrl();
  // The built-in engine's section, while it's installed (its row exists)
  // and switched on.
  const builtinOn = useProvidersStore((s) => s.connections.some((c) => c.id === BUILTIN_ID && c.enabled));

  const [groups, setGroups] = useState<PickerGroup[]>([]);
  const [loading, setLoading] = useState(false);

  const reqId = useRef(0);
  const refresh = useMemo(
    () => async () => {
      const id = ++reqId.current;
      setLoading(true);
      try {
        const ids: ProviderId[] = builtinOn ? [BUILTIN_ID, OLLAMA_ID] : [OLLAMA_ID];
        // A listing that fails is a server that's down (or switched off).
        const listed = await Promise.all(ids.map((p) => providerModels(p).catch(() => null)));
        if (id !== reqId.current) return;
        const next: PickerGroup[] = ids.map((p, i) => ({
          id: p,
          up: listed[i] !== null,
          models: (listed[i] ?? []).filter((x) =>
            // Cloud tags are left out: Ollama forwards them to ollama.com,
            // and nothing typed here should leave this machine's servers.
            // The built-in engine's embedding models can't chat at all.
            p === OLLAMA_ID ? !isCloudModel(x.id) : !isEmbeddingModel(x.id, x.capabilities, p),
          ),
        }));
        setGroups(next);
        // Auto-pick a default model if none chosen yet — the user shouldn't
        // have to open the dropdown just to send their first message. Prefer
        // their most-recent local model from regular sessions, falling back
        // to the first installed one that can chat: Ollama's list is newest
        // first, so after pulling an embedding model for the Library that
        // was the pick, and the first send failed.
        if (!usePrivateChatStore.getState().model) {
          const sessions = useChatStore.getState().sessions;
          const caps = useModelsStore.getState().modelCapabilities;
          const chatModels = next.flatMap((g) =>
            g.models.filter((x) => !isEmbeddingModel(x.id, caps[x.id] ?? x.capabilities, g.id)).map((x) => ({ p: g.id, m: x.id })),
          );
          const recent = sessions
            .filter((s) => ids.includes(s.provider) && s.model)
            .sort((a, b) => b.updated_at - a.updated_at)
            .find((s) => chatModels.some((c) => c.p === s.provider && c.m === s.model));
          const preferred = recent ? { p: recent.provider, m: recent.model } : chatModels[0];
          if (preferred) setModel(preferred.m, preferred.p);
        }
      } finally {
        setLoading(false);
      }
    },
    [setModel, builtinOn],
  );

  // Again whenever the Ollama connection's server changes.
  useEffect(() => {
    refresh();
  }, [refresh, ollamaBaseUrl]);

  // Warm modelDefaults + modelCapabilities for the picked model so the
  // sidebar's source-info banner and the Thinking row can read them
  // without waiting on a round-trip the first time the user opens the
  // panel. Mirrors the regular chat's newSession / setSessionModel paths.
  const loadModelDefaults = useModelsStore((s) => s.loadModelDefaults);
  useEffect(() => {
    if (model) void loadModelDefaults(model, provider);
  }, [model, provider, loadModelDefaults]);

  // Same shape as the regular ChatHeader's picker label: "<model> · <provider>".
  const label = model ? `${model} · ${labelOf(provider)}` : "Pick a model";

  return (
    // Refresh on every open as a safety net — if the user just `ollama pull`ed
    // a new model, the list will be current the next time they open the
    // picker without needing to click the explicit Refresh button.
    <DropdownMenu
      onOpenChange={(openNow) => {
        if (openNow) void refresh();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          className="h-8 max-w-[260px] rounded-full border border-white/15 bg-white/[0.03] text-zinc-200 hover:border-white/25 hover:bg-white/10 hover:text-zinc-50"
        >
          <span className="truncate">{label}</span>
          <ChevronDown className="h-4 w-4 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      {/* Two overrides to the shared `glass-menu`-based DropdownMenuContent:
          1. `z-[90]` lifts us above the overlay's `z-[80]` so the menu
             doesn't render behind the backdrop.
          2. The inline `style` kills the wash + backdrop blur from
             `glass-menu` so the menu is a flat dark surface regardless of
             theme (Aurora vs Solid). Private Chat is always dark — and the
             user explicitly asked for no glass effect here.

          Layout mirrors the regular ChatHeader's picker: a header row with
          a "Models" label + Refresh icon button on the right, then a
          section per local connection. No API section — Private Chat takes
          only models on this machine. */}
      <DropdownMenuContent
        align="end"
        // `dark` is essential here — DropdownMenuContent is portaled to
        // `<body>`, so it sits OUTSIDE the Private Chat overlay's `dark`
        // class scope. Every child (DropdownMenuLabel, DropdownMenuItem)
        // uses `text-foreground/X` classes that resolve `--foreground`
        // against the document root's active theme. In Solid Light mode
        // `--foreground` is dark — meaning the model names and "MODELS"
        // / "OLLAMA" labels rendered as dark-on-dark and were invisible.
        // Scoping `dark` here re-points those vars to the dark-theme
        // values (light text) regardless of the app's active theme.
        className="dark z-[90] min-w-[260px]"
        // The shared DropdownMenuContent carries a `glass-menu` class that
        // sets FOUR properties: background (wash), backdrop-filter,
        // border, AND box-shadow (an inset top highlight + theme-aware
        // outer shadow). All four must be neutralised here or the residual
        // properties keep the "glass" feel — most visibly the 1 px white
        // inset line along the top edge of the menu in the previous screenshot.
        style={{
          // zinc-800 — one step lighter than the panel's zinc-900 surface
          // so the dropdown reads as an elevated popover.
          background: "rgb(39 39 42)",
          backgroundImage: "none",
          backdropFilter: "none",
          WebkitBackdropFilter: "none",
          border: "1px solid rgb(255 255 255 / 0.10)",
          // Flat, neutral drop shadow for elevation. No inset highlight, no
          // theme-tinted glow. This is the property the previous override
          // missed; without `boxShadow: none` the glass-panel's `inset` and
          // `--glass-shadow` rules survived and the dropdown still looked
          // glassy along the top edge.
          boxShadow: "0 10px 30px -10px rgba(0, 0, 0, 0.6)",
        }}
      >
        <div className="flex items-center justify-between px-2 py-1.5">
          <DropdownMenuLabel className="p-0">Models</DropdownMenuLabel>
          <button
            type="button"
            className="rounded p-1 text-zinc-300 hover:bg-white/10 hover:text-zinc-50"
            onClick={(e) => {
              e.preventDefault();
              void refresh();
            }}
            aria-label="Refresh models"
            title="Refresh"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
          </button>
        </div>
        {groups.map((g) => (
          <div key={g.id}>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center gap-1.5">
              {g.up ? (
                <CircleCheck className="h-3 w-3 text-emerald-500" />
              ) : (
                <CircleAlert className="h-3 w-3 text-amber-500" />
              )}
              {labelOf(g.id)}
            </DropdownMenuLabel>
            {g.models.length === 0 && (
              <DropdownMenuItem disabled>
                {g.up ? "No models installed" : g.id === OLLAMA_ID ? "Ollama not running" : "Not available"}
              </DropdownMenuItem>
            )}
            {g.models.map((m) => (
              <DropdownMenuItem key={m.id} onSelect={() => setModel(m.id, g.id)}>
                {m.label}
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// Body — empty state OR scrollable transcript
// ---------------------------------------------------------------------------

function PrivateChatBody() {
  const messages = usePrivateChatStore((s) => s.messages);
  const isStreaming = usePrivateChatStore((s) => s.isStreaming);
  const streamingId = usePrivateChatStore((s) => s.streamingMessageId);
  const ollamaBaseUrl = useOllamaBaseUrl();
  const builtinOn = useProvidersStore((s) => s.connections.some((c) => c.id === BUILTIN_ID && c.enabled));
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // The scroller div only exists once there's a message to render (the
  // empty-state branch below has no `scrollerRef`), so attach the scroll
  // listener when emptiness flips rather than on mount — an empty-deps effect
  // would attach it never, leaving `stickToBottom` pinned true so every token
  // yanks the view to the bottom and the user can't scroll up mid-reply.
  const isEmpty = messages.length === 0;
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickToBottom.current = distance < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [isEmpty]);

  useEffect(() => {
    if (!stickToBottom.current) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, isStreaming]);

  if (isEmpty) {
    return (
      <div className="flex flex-1 items-center justify-center px-6">
        <div className="max-w-md text-center">
          <div className="mx-auto mb-4 inline-flex h-12 w-12 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04]">
            <ShieldCheck className="h-6 w-6 text-zinc-300" />
          </div>
          <h2 className="text-2xl font-medium tracking-tight text-zinc-100">
            This chat isn't saved
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-zinc-400">
            {/* What Loach keeps, not a promise for the model server too: an
                Ollama run with debug logging can still log prompts. */}
            Loach keeps nothing after you close it.
            <br />
            {/* Sends go to whatever Ollama server is configured, so "local"
                is only true when that's this machine. */}
            {builtinOn
              ? isLoopbackUrl(ollamaBaseUrl)
                ? "Only models on this machine can be used here: the built-in engine's and Ollama's."
                : `Only the built-in engine's models and Ollama's can be used here; messages to Ollama go to its server at ${ollamaBaseUrl}.`
              : isLoopbackUrl(ollamaBaseUrl)
                ? "Only models on this machine can be used here: Ollama's, or the built-in engine's once it's set up in Settings → Providers."
                : `Only Ollama's models can be used here, and messages go to its server at ${ollamaBaseUrl}. The built-in engine's can too, once it's set up in Settings → Providers.`}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div ref={scrollerRef} className="flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-4">
        {messages.map((m) => (
          <PrivateMessageBubble
            key={m.id}
            message={m}
            isStreaming={m.id === streamingId && isStreaming}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Per-message bubble. Slim renderer compared to the regular Message
// component: no kebab menus, no Save-as-Snippet, no Regenerate, no Bookmark.
// ---------------------------------------------------------------------------

function PrivateMessageBubble({
  message,
  isStreaming,
}: {
  message: PrivateMessage;
  isStreaming: boolean;
}) {
  if (message.role === "user") {
    return (
      <div className="mb-4 flex justify-end">
        <div className="max-w-[78%] rounded-3xl rounded-tr-lg border border-white/[0.06] bg-white/[0.06] px-4 py-2.5 text-md text-zinc-100">
          <div className="whitespace-pre-wrap break-words">{message.content}</div>
          {message.attachments && message.attachments.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {message.attachments.map((a, i) => (
                <span
                  key={`${a.name}-${i}`}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-2xs text-zinc-300"
                >
                  {a.name}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const showThinkingBlock =
    message.thinking && message.thinking.length > 0;
  const showStreamingDots = isStreaming && message.content.length === 0;
  return (
    <div className="mb-6 flex justify-start">
      <div className="min-w-0 max-w-full flex-1">
        {showThinkingBlock && (
          <ThinkingBlock text={message.thinking ?? ""} streaming={isStreaming} />
        )}
        {showStreamingDots ? (
          <div className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.05] px-3 py-2 text-zinc-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-400" />
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-400 [animation-delay:160ms]" />
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-400 [animation-delay:320ms]" />
          </div>
        ) : isStreaming ? (
          // Same treatment the regular transcript gets: the store hands us a
          // new message object every animation frame, so rendering the full
          // `Markdown` here re-ran remark and re-highlighted the whole growing
          // reply on each flush. `StreamingMarkdown` memoizes the stable prefix
          // and leaves the tail unhighlighted until the block settles.
          <StreamingMarkdown
            content={message.content}
            math
            className="prose prose-invert prose-sm max-w-none text-md text-zinc-100"
          />
        ) : (
          <Markdown
            content={message.content}
            math
            className="prose prose-invert prose-sm max-w-none text-md text-zinc-100"
          />
        )}
        {message.metrics && !isStreaming && (
          <div className="mt-1 text-2xs text-zinc-400">
            {message.metrics.tokens} tokens ·{" "}
            {Math.round(message.metrics.tokens_per_second)} tok/s
          </div>
        )}
      </div>
    </div>
  );
}

function ThinkingBlock({
  text,
  streaming,
}: {
  text: string;
  streaming: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-200"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
        <Brain className="h-3.5 w-3.5" />
        <span>{streaming && !open ? "Thinking…" : "Thinking"}</span>
      </button>
      {open && (
        <div className="mt-1.5 ml-5 whitespace-pre-wrap rounded-lg border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-xs leading-relaxed text-zinc-400">
          {text}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parameters sidebar — Simple-view contents
//
// Replicates the right-hand surface from the regular ParameterPanel's
// "Simple" tab: source info banner, Thinking toggle, Temperature slider,
// Context Length slider, Reset button, Persona pills, Tone pills, and
// per-chat Additional instructions. Every write goes to the in-memory
// privateChatStore — never to SQLite — so nothing about the user's
// prompt-shaping choices survives the overlay close.
// ---------------------------------------------------------------------------

const CTX_STOPS = [
  4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576,
];

function formatK(n: number) {
  if (n >= 1024 * 1024) {
    const m = n / 1024 / 1024;
    return `${m % 1 === 0 ? m : m.toFixed(1)}M`;
  }
  if (n >= 1024) return `${Math.round(n / 1024)}K`;
  return String(n);
}

function PrivateParamsPanel() {
  const setParamsOpen = usePrivateChatStore((s) => s.setParamsOpen);
  const model = usePrivateChatStore((s) => s.model);
  const provider = usePrivateChatStore((s) => s.provider);
  const params = usePrivateChatStore((s) => s.params);
  const setParams = usePrivateChatStore((s) => s.setParams);
  const personaId = usePrivateChatStore((s) => s.personaId);
  const setPersona = usePrivateChatStore((s) => s.setPersona);
  const toneId = usePrivateChatStore((s) => s.toneId);
  const setTone = usePrivateChatStore((s) => s.setTone);
  const additional = usePrivateChatStore((s) => s.additionalSystemPrompt);
  const setAdditional = usePrivateChatStore((s) => s.setAdditionalSystemPrompt);

  // Model defaults / capabilities power the source-info banner and the
  // Thinking-row enabled state. Read straight from modelsStore — they're
  // warmed when the model is picked (see ModelPicker's useEffect).
  const modelDefaults = useModelsStore((s) =>
    model ? s.modelDefaults[model] : undefined,
  );
  const modelCapabilities = useModelsStore((s) =>
    model ? s.modelCapabilities[model] : undefined,
  );
  // The model's Model settings, layered as `send` layers them.
  const settingsRow = useModelsStore((s) =>
    model ? s.modelSettings[settingsKey(provider, model)] : undefined,
  );
  const own = modelSettingsLayer(settingsRow, kindOf(provider));
  const supportsThinking = modelCanThink(modelCapabilities, own.params);

  // Settings-level defaults that feed the merge — same as
  // chatStore.readSessionParams. Private Chat takes only local models, so
  // there's no OpenAI branch.
  const thinkingDefault = useSettingsStore((s) => s.thinking_default);
  const appNumCtx = useDefaultNumCtx(provider, model);
  const defaultToneId = useSettingsStore((s) => s.default_tone_id);
  const effectiveToneId = toneId ?? defaultToneId ?? DEFAULT_TONE_ID;

  const hasOverrides = Object.keys(params).length > 0;
  const hasModelDefaults =
    !!modelDefaults && Object.keys(modelDefaults).length > 0;
  const sourceLabel = hasOverrides
    ? "Custom — adjusted for this session."
    : Object.keys(own.params).length > 0
      ? `Using ${model}'s Model settings.`
      : hasModelDefaults
        ? `Using ${model}'s Modelfile defaults.`
        : modelDefaults === undefined && model
          ? "Loading model defaults…"
          : !model
            ? "Using app defaults — no model selected yet."
            : "Using app defaults — this model lists no overrides.";

  // Effective values shown on each row come from the same merge `send` uses,
  // so the panel shows exactly what the request carries.
  const effective = effectivePrivateParams(
    params,
    modelDefaults,
    own.params,
    { thinking_default: thinkingDefault },
    appNumCtx,
  );
  const effectiveContext = effective.num_ctx ?? DEFAULT_PARAMS.num_ctx ?? 8192;
  const effectiveThinking = effective.think;

  const update = (patch: Partial<GenerationParams>) =>
    setParams({ ...params, ...patch });

  const resetParams = () => setParams({});

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col overflow-hidden border-l border-white/[0.07] bg-zinc-900">
      <div className="flex h-12 shrink-0 items-center justify-between px-4">
        <span className="text-sm font-semibold tracking-tight">Parameters</span>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setParamsOpen(false)}
          aria-label="Close parameters panel"
          className="h-7 w-7 rounded-full text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      <div className="scrollbar-hidden relative flex-1 overflow-y-auto px-4 pb-6 pt-1">
        <div className="space-y-6">
          <div className="flex items-start gap-1.5 rounded-lg bg-white/[0.04] px-2.5 py-2 text-xs text-zinc-300">
            <Info className="mt-0.5 h-3 w-3 shrink-0 text-zinc-500" />
            <span className="leading-snug">{sourceLabel}</span>
          </div>

          <Section title="Thinking">
            <ThinkingRow
              // Disabled rows always read OFF, so the switch never shows an "on"
              // state next to a "doesn't support a thinking step" caption. The
              // regular ParameterPanel does the same; this surface disagreed.
              checked={supportsThinking && (effectiveThinking ?? true)}
              disabled={!supportsThinking}
              disabledHint={
                modelCapabilities === undefined && model
                  ? "Loading model capabilities…"
                  : !model
                    ? "Pick a model to see whether it supports a thinking step."
                    : "This model doesn't support a thinking step."
              }
              onChange={(next) => update({ think: next })}
            />
          </Section>

          <Section title="Length">
            <SliderRow
              label="Context Length"
              value={effectiveContext}
              stops={CTX_STOPS}
              format={formatK}
              onChange={(v) => update({ num_ctx: Math.round(v) })}
              hint="How much conversation history the model can see at once. Larger windows remember more but use more VRAM."
            />
          </Section>

          <div className="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={resetParams}
              disabled={!hasOverrides}
              className="h-8 w-full gap-1.5 rounded-lg border-white/15 bg-white/[0.04] px-3 text-xs font-semibold text-zinc-200 hover:border-white/25 hover:bg-white/10 hover:text-zinc-50 disabled:opacity-40"
              title={
                hasModelDefaults
                  ? "Drop overrides and follow this model's Modelfile defaults."
                  : "Drop overrides and follow the app defaults."
              }
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {hasModelDefaults ? "Reset to model defaults" : "Reset to defaults"}
            </Button>
          </div>

          <div className="h-px bg-white/[0.08]" />

          <div>
            <Label className="text-sm font-semibold normal-case tracking-normal text-zinc-200">
              Persona
            </Label>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {PERSONAS.map((p) => (
                <PersonaPill
                  key={p.id}
                  persona={p}
                  active={
                    personaId
                      ? personaId === p.id
                      : p.id === DEFAULT_PERSONA_ID
                  }
                  onClick={() =>
                    setPersona(p.id === DEFAULT_PERSONA_ID ? null : p.id)
                  }
                />
              ))}
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
              Defines the assistant's role. Layered into the system prompt at send time.
            </p>
          </div>

          <div>
            <Label className="text-sm font-semibold normal-case tracking-normal text-zinc-200">
              Tone
            </Label>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {TONES.map((t) => (
                <TonePill
                  key={t.id}
                  tone={t}
                  active={effectiveToneId === t.id}
                  // Write the literal id, "default" included. Mapping it back
                  // to `null` would fall through to the global default again,
                  // so picking Default (or clearing the composer's tone chip)
                  // could never turn off an inherited tone.
                  onClick={() => setTone(t.id)}
                />
              ))}
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
              Style modifier appended after the system prompt. Falls back to your global default in Settings → General when not set here.
            </p>
          </div>

          <div>
            <Label
              htmlFor="private-system-prompt"
              className="text-sm font-semibold normal-case tracking-normal text-zinc-200"
            >
              Additional instructions (this chat)
            </Label>
            <Textarea
              id="private-system-prompt"
              rows={5}
              placeholder="Extra instructions for this chat — sit between the persona and the tone…"
              className="mt-2 resize-none border-white/10 bg-white/[0.04] text-sm focus-visible:border-white/25"
              value={additional}
              onChange={(e) => setAdditional(e.target.value)}
            />
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
              Free-form per-chat instructions. Wiped along with everything else when the chat closes.
            </p>
          </div>
        </div>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Sidebar helpers — small primitives duplicated from ParameterPanel.tsx
// rather than imported. The originals are tightly coupled to chatStore /
// session shape; replicating the markup keeps the private surface
// independent and means a change in the regular panel can't accidentally
// leak persistence behaviour into here.
// ---------------------------------------------------------------------------

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-4">
      <h4 className="text-sm font-semibold text-zinc-200">
        {title}
      </h4>
      <div className="space-y-4">{children}</div>
    </div>
  );
}

function ThinkingRow({
  checked,
  disabled,
  disabledHint,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  disabledHint: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className={disabled ? "opacity-55" : undefined}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Brain className="h-3.5 w-3.5 shrink-0 text-zinc-300" />
          <Label className="text-zinc-300">
            Thinking
          </Label>
        </div>
        <Switch
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label="Thinking"
        />
      </div>
      <p className="mt-1.5 text-xs leading-snug text-zinc-400">
        {disabled
          ? disabledHint
          : "Let the model reason step-by-step before replying. Adds latency for long answers but may improve quality on complex prompts."}
      </p>
    </div>
  );
}

/** Stops-only slider. The private params panel has exactly one slider
 *  (Context Length) and it snaps to `CTX_STOPS`, so the continuous
 *  min/max/step variant this started life with was never reachable here. */
function SliderRow({
  label,
  value,
  onChange,
  hint,
  stops,
  format,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  hint?: string;
  stops: number[];
  format?: (v: number) => string;
}) {
  let stopIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const d = Math.abs(stops[i] - value);
    if (d < bestDiff) {
      bestDiff = d;
      stopIdx = i;
    }
  }
  // The readout is the real value — a Modelfile's num_ctx 2048 sits below
  // the first stop — while the thumb can only sit on the nearest stop.
  const displayText = format ? format(value) : String(value);

  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <Label className="text-zinc-300">
          {label}
        </Label>
        <span className="font-mono text-xs tabular-nums text-zinc-100">
          {displayText}
        </span>
      </div>
      <Slider
        thumbLabel={label}
        thumbValueText={displayText}
        value={[stopIdx]}
        min={0}
        max={stops.length - 1}
        step={1}
        onValueChange={(v) => onChange(stops[v[0]])}
      />
      {hint && (
        <p className="mt-1.5 text-xs leading-snug text-zinc-400">
          {hint}
        </p>
      )}
    </div>
  );
}

function PersonaPill({
  persona,
  active,
  onClick,
}: {
  persona: Persona;
  active: boolean;
  onClick: () => void;
}) {
  const Icon = persona.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      title={persona.description}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs transition-colors",
        active
          ? "border-primary/50 bg-primary/10 font-semibold text-zinc-50"
          : "border-white/10 bg-white/[0.04] font-medium text-zinc-300 hover:border-white/25 hover:bg-white/10 hover:text-zinc-50",
      )}
    >
      <Icon className="h-3 w-3" />
      {persona.label}
    </button>
  );
}

function TonePill({
  tone,
  active,
  onClick,
}: {
  tone: Tone;
  active: boolean;
  onClick: () => void;
}) {
  const Icon = tone.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      title={tone.description}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs transition-colors",
        active
          ? "border-primary/50 bg-primary/10 font-semibold text-zinc-50"
          : "border-white/10 bg-white/[0.04] font-medium text-zinc-300 hover:border-white/25 hover:bg-white/10 hover:text-zinc-50",
      )}
    >
      <Icon className="h-3 w-3" />
      {tone.label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

function PrivateChatComposer() {
  const send = usePrivateChatStore((s) => s.send);
  const cancel = usePrivateChatStore((s) => s.cancel);
  const isStreaming = usePrivateChatStore((s) => s.isStreaming);
  const model = usePrivateChatStore((s) => s.model);
  // Same config chips as the main composer. Private Chat's persona / tone
  // live on its own store (both nullable, both wiped on close) rather than
  // keyed by session id, but the chip row reads identically.
  const personaId = usePrivateChatStore((s) => s.personaId);
  const setPersona = usePrivateChatStore((s) => s.setPersona);
  const toneId = usePrivateChatStore((s) => s.toneId);
  const setTone = usePrivateChatStore((s) => s.setTone);
  const defaultToneId = useSettingsStore((s) => s.default_tone_id);
  const activePersona =
    personaId && personaId !== DEFAULT_PERSONA_ID ? getPersona(personaId) : null;
  const effectiveToneId = toneId ?? defaultToneId ?? DEFAULT_TONE_ID;
  const activeTone =
    effectiveToneId !== DEFAULT_TONE_ID ? getTone(effectiveToneId) : null;
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  // Move focus into the composer when Private Chat opens (the whole overlay
  // subtree mounts on open). Otherwise focus stays on whatever opened the
  // overlay, leaving keyboard / screen-reader users outside the modal. We
  // focus rather than trap — the OS TitleBar is intentionally kept reachable.
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const ingest = async (files: File[]) => {
    setError(null);
    const next: Attachment[] = [];
    for (const f of files) {
      try {
        next.push(await fileToAttachment(f));
      } catch (e) {
        if (e instanceof FileTooLargeError) {
          setError(`${e.name} is larger than 20 MB.`);
        } else {
          // Named, with the reason, as the main composer has it: a bare
          // "Failed to read file" read the same for a corrupt upload and a
          // pdfjs fault that needs a different fix.
          logger.error("attachment read failed", f.name, e);
          const reason = e instanceof Error ? e.message : String(e);
          setError(`Couldn't read ${f.name}: ${reason}`);
        }
      }
    }
    if (next.length) setAttachments((a) => [...a, ...next]);
  };

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    await ingest(Array.from(e.target.files));
    e.target.value = "";
  };

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    if (isStreaming) return;
    // The Send button is disabled without a model, but Enter reaches here
    // too — and `send` throws before appending anything, so without this
    // guard the clear below would destroy the user's text and attachments
    // to show an error. The placeholder already explains the state.
    if (!model) return;
    setError(null);
    setText("");
    const toSend = attachments;
    setAttachments([]);
    try {
      await send(trimmed, toSend);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to send message");
    }
  };

  const onPrimary = () => {
    if (isStreaming) {
      void cancel();
      return;
    }
    void submit();
  };

  const disabled =
    (!isStreaming && !text.trim() && attachments.length === 0) || !model;

  const placeholder = !model
    ? "Pick an Ollama model to start the conversation…"
    : isStreaming
      ? "Replying — press Stop to cancel…"
      : "Type a private message…";

  return (
    // Outer padding matches the regular ChatInput's non-centered mode
    // (`px-4 pb-5 pt-3`) so the composer sits at the same offset from the
    // panel edge as it does in a normal chat.
    <div className="relative px-4 pb-5 pt-3">
      <div className="mx-auto w-full max-w-3xl">
        {(attachments.length > 0 || activePersona || activeTone) && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {activePersona && (
              <PersonaChip persona={activePersona} onRemove={() => setPersona(null)} />
            )}
            {activeTone && (
              <ToneChip
                tone={activeTone}
                source={toneId ? "chat" : "global"}
                onRemove={() => setTone(DEFAULT_TONE_ID)}
              />
            )}
            {(activePersona || activeTone) && attachments.length > 0 && (
              <ChipDivider />
            )}
            {attachments.map((a, i) => (
              <FileChip
                key={`${a.name}-${i}`}
                attachment={a}
                onRemove={() =>
                  setAttachments((arr) => arr.filter((_, j) => j !== i))
                }
              />
            ))}
          </div>
        )}
        {/* Flat pill: same shape and padding as the regular composer
            (`rounded-[28px] px-4 py-3`) but with a single solid fill
            instead of `glass-prompt`'s gradient + inset highlight +
            theme-accent glow. No gradients, no inset 3D edge, no
            colored glow — just a flat surface with a hairline border.
            Focus only nudges the border, never the fill. */}
        <div className="relative flex items-end gap-2 rounded-[28px] border border-white/[0.14] bg-white/[0.04] px-4 py-3 transition-colors focus-within:border-white/[0.24]">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Attach files"
            title="Attach files"
            className="rounded-full text-zinc-300/80 hover:bg-white/10 hover:text-zinc-100"
          >
            <Plus className="h-4 w-4" />
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="*/*"
            className="hidden"
            onChange={onPick}
          />
          <Textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                // WebKit's IME-confirming Enter arrives after compositionend.
                e.nativeEvent.keyCode !== 229
              ) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={placeholder}
            // The Textarea primitive ships with `bg-foreground/[0.05]`,
            // `focus-visible:bg-foreground/[0.07]`, and `backdrop-blur-xl`
            // as defaults. tailwind-merge collapses `bg-foreground/[0.05]`
            // to our `bg-transparent`, but the FOCUS-variant background
            // and the backdrop-blur are independent classes that survive
            // unless explicitly nulled. Without these overrides, focusing
            // the field flashed a translucent inner panel inside our
            // flat pill. Mirrors the regular ChatInput's overrides.
            className="min-h-[28px] max-h-[220px] flex-1 resize-none border-none bg-transparent backdrop-blur-none px-1 py-1.5 text-md leading-relaxed text-zinc-100 placeholder:text-zinc-400 shadow-none outline-none focus-visible:ring-0 focus-visible:border-none focus-visible:bg-transparent focus-visible:outline-none"
            rows={1}
          />
          {/* No voice-dictation button here, deliberately: the regular
              composer's dictation rides the Web Speech API, which sends
              audio to an online recognition service in Chromium/WebView2.
              Private Chat promises nothing leaves the machine, so the mic
              stays out — don't re-add it for parity with ChatInput. */}
          <button
            type="button"
            onClick={onPrimary}
            disabled={disabled}
            aria-label={isStreaming ? "Stop generating" : "Send message"}
            title={isStreaming ? "Stop generating" : "Send"}
            className={cn(
              // h-10 w-10 matches the regular PrimaryButton's footprint.
              "relative h-10 w-10 shrink-0 rounded-full transition-colors",
              // Dimmed equivalent of the regular bg-primary fill: a soft
              // off-white for the active state, a muted zinc for hover,
              // and a dark zinc for disabled. No colored glow shadow —
              // a plain dark drop shadow keeps the visual quiet.
              "bg-zinc-200 text-zinc-900 shadow-[0_6px_24px_-4px_rgb(0_0_0/0.55)]",
              "hover:bg-white",
              "disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-400 disabled:shadow-[0_4px_18px_-6px_rgb(0_0_0/0.4)]",
            )}
          >
            <span className="relative grid h-5 w-5 place-items-center mx-auto">
              <ArrowUp
                aria-hidden
                strokeWidth={2.5}
                className={cn(
                  "absolute h-5 w-5 transition-all duration-200 ease-out",
                  isStreaming
                    ? "scale-50 rotate-90 opacity-0"
                    : "scale-100 rotate-0 opacity-100",
                )}
              />
              <Square
                aria-hidden
                className={cn(
                  "absolute h-3 w-3 fill-current transition-all duration-200 ease-out",
                  isStreaming
                    ? "scale-100 rotate-0 opacity-100"
                    : "scale-50 -rotate-90 opacity-0",
                )}
              />
            </span>
          </button>
        </div>
        {error && <p className="mt-2 text-xs text-rose-300">{error}</p>}
      </div>
    </div>
  );
}

export const __testing = { isCloudModel, isEmbeddingModel, isLoopbackUrl };
