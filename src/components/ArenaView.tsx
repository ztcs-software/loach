import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  Swords,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ArenaParams } from "@/components/ArenaParams";
import { FileChip, ReadingChip } from "@/components/FileChip";
import { Markdown, StreamingMarkdown } from "@/components/Markdown";
import { MessageTextItems } from "@/components/MessageTextItems";
import { readFiles, type PendingFile } from "@/lib/fileReads";
import { logger } from "@/lib/logger";
import { emptyConnectionLabel, useProviderModels } from "@/lib/useProviderModels";
import { cn } from "@/lib/utils";
import {
  modelsHidden,
  roundCount,
  shownContent,
  takesTurns,
  useArenaStore,
  type ArenaMessage,
  type ArenaSideId,
  type ArenaVote,
} from "@/stores/arenaStore";
import { pickerLabel, useProvidersStore } from "@/stores/providersStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import type { Attachment } from "@/types";

const SIDE_LABEL: Record<ArenaSideId, string> = { a: "A", b: "B" };

/**
 * Arena: two chats side by side under one message box, each with its own
 * model and parameters, to compare replies — different models, or one model
 * set up two ways. State lives in `arenaStore` (in memory only).
 */
export function ArenaView() {
  return (
    <main className="relative isolate flex min-w-0 flex-1 flex-col">
      <ArenaHeader />
      <div className="flex min-h-0 flex-1">
        <ArenaColumn side="a" />
        <div aria-hidden className="my-3 w-px shrink-0 bg-foreground/[0.08]" />
        <ArenaColumn side="b" />
      </div>
      <VoteBar />
      <ArenaComposer />
    </main>
  );
}

function ArenaHeader() {
  const blindId = useId();
  const turnsId = useId();
  const rounds = useArenaStore(roundCount);
  const running = useArenaStore((s) => s.running);
  const blind = useArenaStore((s) => s.blind);
  const hidden = useArenaStore(modelsHidden);
  const turns = useArenaStore(takesTurns);
  const votes = useArenaStore((s) => s.votes);
  const { setBlind, setTakeTurns, clear, reveal } = useArenaStore.getState();

  const tally = Object.values(votes);
  const count = (v: ArenaVote) => tally.filter((x) => x === v).length;

  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 px-4">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Swords aria-hidden className="h-4 w-4 shrink-0 text-foreground/55" />
        <span className="font-medium text-foreground/85">Arena</span>
        {tally.length > 0 && (
          <span
            className="truncate text-xs tabular-nums text-foreground/55"
            title="Votes in this comparison"
          >
            A {count("a")} · Tie {count("tie")} · B {count("b")}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-4">
        {hidden && (
          <Button
            variant="ghost"
            size="sm"
            onClick={reveal}
            className="h-8 gap-1.5 rounded-full text-xs text-foreground/70 hover:bg-foreground/10 hover:text-foreground"
          >
            <Eye className="h-3.5 w-3.5" />
            Reveal models
          </Button>
        )}
        <div
          className="flex items-center gap-2"
          title={
            rounds > 0
              ? "Start a new comparison to change this."
              : "Shuffle the sides when you send, and hide the models until you vote."
          }
        >
          <Switch id={blindId} checked={blind} disabled={rounds > 0} onCheckedChange={setBlind} />
          <Label htmlFor={blindId} className="text-xs font-medium normal-case tracking-normal text-foreground/70">
            Blind
          </Label>
        </div>
        <div
          className="flex items-center gap-2"
          title="Answer one side at a time, so two local models don't compete for the GPU and their speeds compare. On by default when both sides are local."
        >
          <Switch id={turnsId} checked={turns} disabled={running} onCheckedChange={setTakeTurns} />
          <Label htmlFor={turnsId} className="text-xs font-medium normal-case tracking-normal text-foreground/70">
            Take turns
          </Label>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={clear}
          disabled={rounds === 0}
          title="Clear both conversations and the votes; the models and settings stay"
          className="h-8 gap-1.5 rounded-full text-xs text-foreground/70 hover:bg-foreground/10 hover:text-foreground"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          New comparison
        </Button>
      </div>
    </div>
  );
}

function ArenaColumn({ side: id }: { side: ArenaSideId }) {
  const view = useArenaStore((s) => s.sides[id].view);
  const hidden = useArenaStore(modelsHidden);
  const setView = useArenaStore((s) => s.setView);
  // The Parameters tab would name the model, so a blind side shows its chat.
  const shown = hidden ? "chat" : view;

  return (
    <section aria-label={`Side ${SIDE_LABEL[id]}`} className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 px-3">
        <span
          aria-hidden
          className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-foreground/[0.08] text-xs font-semibold text-foreground/80"
        >
          {SIDE_LABEL[id]}
        </span>
        <ArenaModelPicker side={id} />
        <div className="flex-1" />
        <Tabs value={shown} onValueChange={(v) => setView(id, v as "chat" | "params")}>
          <TabsList className="h-7 rounded-lg p-0.5 text-xs">
            <TabsTrigger value="chat" className="rounded-md px-2 py-0.5 text-xs font-medium">
              Chat
            </TabsTrigger>
            <TabsTrigger value="params" disabled={hidden} className="rounded-md px-2 py-0.5 text-xs font-medium">
              Parameters
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <ContinueButton side={id} />
      </div>
      {shown === "params" ? <ArenaParams side={id} /> : <ArenaTranscript side={id} />}
    </section>
  );
}

/** Every switched-on connection's models, as the chat header lists them. */
function ArenaModelPicker({ side: id }: { side: ArenaSideId }) {
  const provider = useArenaStore((s) => s.sides[id].provider);
  const model = useArenaStore((s) => s.sides[id].model);
  const running = useArenaStore((s) => s.running);
  const hidden = useArenaStore(modelsHidden);
  const setModel = useArenaStore((s) => s.setModel);
  const providerName = useProvidersStore((s) => pickerLabel(provider, s.connections));
  const openSettingsTab = useUIStore((s) => s.openSettingsTab);
  const { groups, loading, refresh } = useProviderModels();

  if (hidden) {
    return (
      <span className="flex min-w-0 items-center gap-1.5 px-1 text-sm text-foreground/60">
        <EyeOff aria-hidden className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">Model hidden</span>
      </span>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={running}>
        <Button
          variant="ghost"
          className="h-8 min-w-0 max-w-[260px] gap-1.5 rounded-full border border-foreground/15 px-3 text-foreground/80 hover:border-foreground/25 hover:bg-foreground/10 hover:text-foreground"
        >
          {model ? (
            <>
              <span className="truncate">{model}</span>
              {/* Cut short before the model's name is. */}
              <span className="min-w-0 shrink-[9999] truncate text-xs text-foreground/45">{providerName}</span>
            </>
          ) : (
            <span className="text-foreground/55">Pick a model</span>
          )}
          <ChevronDown className="h-4 w-4 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[260px]">
        <div className="flex items-center justify-between px-2 py-1.5">
          <DropdownMenuLabel className="p-0">Models</DropdownMenuLabel>
          <DropdownMenuItem
            className="rounded p-1"
            onSelect={(e) => {
              e.preventDefault();
              refresh();
            }}
            aria-label="Refresh models"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </DropdownMenuItem>
        </div>
        {groups.map((g) => (
          <Fragment key={g.connection.id}>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{pickerLabel(g.connection.id)}</DropdownMenuLabel>
            {g.models.length === 0 && (
              <DropdownMenuItem disabled>
                {g.connection.kind === "ollama"
                  ? g.up
                    ? "No chat models installed"
                    : "Not running"
                  : emptyConnectionLabel(g)}
              </DropdownMenuItem>
            )}
            {g.models.map((m) => {
              const current = provider === g.connection.id && model === m.id;
              return (
                <DropdownMenuItem
                  key={`${g.connection.id}:${m.id}`}
                  onSelect={() => setModel(id, g.connection.id, m.id)}
                  className="justify-between gap-3"
                >
                  <span className="truncate">{m.label}</span>
                  {current && <Check className="h-3.5 w-3.5 shrink-0" />}
                </DropdownMenuItem>
              );
            })}
          </Fragment>
        ))}
        {groups.every((g) => g.models.length === 0) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => openSettingsTab("providers")}>Configure providers…</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Copies the side into a regular chat and opens it. */
function ContinueButton({ side: id }: { side: ArenaSideId }) {
  const hasMessages = useArenaStore((s) => s.sides[id].messages.length > 0);
  const running = useArenaStore((s) => s.running);
  const hidden = useArenaStore(modelsHidden);
  const continueAsChat = useArenaStore((s) => s.continueAsChat);
  const [busy, setBusy] = useState(false);
  // Continuing would name the model.
  if (hidden) return null;

  const go = async () => {
    setBusy(true);
    try {
      await continueAsChat(id);
    } catch (e) {
      logger.error("continue Arena side as a chat failed", e);
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't continue as a chat",
        body: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={() => void go()}
      disabled={!hasMessages || running || busy}
      aria-label={`Continue side ${SIDE_LABEL[id]} as a chat`}
      title="Continue as a chat — copy this side's conversation, model and settings into a new chat"
      className="h-7 w-7 shrink-0 rounded-full text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
    >
      <MessageSquarePlus className="h-4 w-4" />
    </Button>
  );
}

function ArenaTranscript({ side: id }: { side: ArenaSideId }) {
  const messages = useArenaStore((s) => s.sides[id].messages);
  const phase = useArenaStore((s) => s.sides[id].phase);
  const replyId = useArenaStore((s) => s.sides[id].replyId);
  const model = useArenaStore((s) => s.sides[id].model);
  const blind = useArenaStore((s) => s.blind);
  const hidden = useArenaStore(modelsHidden);
  // Side B taking its turn after A.
  const afterA = useArenaStore((s) => id === "b" && s.sides.a.phase !== "idle" && takesTurns(s));
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // As Private Chat's transcript: follow the reply while the user is at the
  // bottom, and stop following once they scroll up. The scroller only exists
  // once there's a message, hence the re-attach when emptiness flips.
  const isEmpty = messages.length === 0;
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = () => {
      stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [isEmpty]);
  useEffect(() => {
    if (!stickToBottom.current) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, phase]);

  if (isEmpty) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center">
        <p className="max-w-xs text-sm leading-relaxed text-foreground/50">
          {!model
            ? `Pick a model for side ${SIDE_LABEL[id]}.`
            : blind
              ? "Blind: the sides are shuffled when you send, and the models stay hidden until you vote."
              : `${model} is ready. Your message goes to both sides.`}
        </p>
      </div>
    );
  }

  return (
    <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto">
      <div className="px-4 py-4">
        {messages.map((m) =>
          m.role === "user" ? (
            <UserTurn key={m.id} message={m} />
          ) : (
            <Reply
              key={m.id}
              message={m}
              streaming={m.id === replyId && phase === "streaming"}
              waiting={m.id === replyId && phase === "waiting"}
              afterA={afterA}
              hidden={hidden}
            />
          ),
        )}
      </div>
    </div>
  );
}

function UserTurn({ message }: { message: ArenaMessage }) {
  return (
    <div className="mb-4 flex justify-end">
      <div className="max-w-[85%] rounded-3xl rounded-tr-lg border border-foreground/10 bg-foreground/[0.08] px-4 py-2.5 text-md text-foreground">
        {message.text && <div className="whitespace-pre-wrap break-words">{message.text}</div>}
        {message.attachments && message.attachments.length > 0 && (
          <div className={cn("flex flex-wrap gap-1.5", message.text && "mt-2")}>
            {message.attachments.map((a, i) => (
              <span
                key={`${a.name}-${i}`}
                className="inline-flex items-center rounded-md border border-foreground/10 bg-foreground/[0.04] px-1.5 py-0.5 text-2xs text-foreground/70"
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

function seconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

function Reply({
  message,
  streaming,
  waiting,
  afterA,
  hidden,
}: {
  message: ArenaMessage;
  streaming: boolean;
  waiting: boolean;
  afterA: boolean;
  hidden: boolean;
}) {
  const busy = streaming || waiting;
  const content = shownContent(message, hidden);
  const stats = [
    !hidden && message.model,
    message.firstTokenMs != null && `${seconds(message.firstTokenMs)} to first token`,
    message.metrics && `${message.metrics.tokens} tokens`,
    message.metrics && `${Math.round(message.metrics.tokens_per_second)} tok/s`,
    message.metrics && seconds(message.metrics.elapsed_ms),
  ].filter(Boolean);

  return (
    <div className="mb-6 min-w-0">
      {message.thinking && <ThinkingBlock text={message.thinking} streaming={streaming} />}
      {waiting && afterA ? (
        <p className="text-sm text-foreground/45">Waiting for side A to finish…</p>
      ) : busy && !content && !message.thinking ? (
        <div className="inline-flex items-center gap-1.5 rounded-full bg-foreground/[0.05] px-3 py-2" aria-label="Replying">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-foreground/45" />
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-foreground/45 [animation-delay:160ms]" />
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-foreground/45 [animation-delay:320ms]" />
        </div>
      ) : streaming ? (
        // The whole reply re-renders every frame while it streams:
        // `StreamingMarkdown` keeps the settled part from re-parsing.
        <StreamingMarkdown content={content} math className="text-md" />
      ) : content ? (
        <Markdown content={content} math className="text-md" />
      ) : (
        !busy && <p className="text-sm italic text-foreground/45">No reply</p>
      )}
      {!busy && (stats.length > 0 || content) && (
        <div className="mt-1.5 flex items-center gap-2 text-2xs tabular-nums text-foreground/50">
          {stats.length > 0 && <span>{stats.join(" · ")}</span>}
          {content && <ReplyMenu content={content} />}
        </div>
      )}
    </div>
  );
}

/** What a reply can be used for elsewhere, as in a chat. `content` is what the
 *  transcript shows, so a blind side's model isn't given away. */
function ReplyMenu({ content }: { content: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      useToastStore.getState().push({ kind: "info", title: "Copied the reply" });
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't copy",
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Reply actions"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground data-[state=open]:bg-foreground/10 data-[state=open]:text-foreground"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[140px]">
        <DropdownMenuItem
          onSelect={() => void copy()}
          className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
        >
          <Copy className="h-4 w-4 text-foreground/60" />
          Copy message
        </DropdownMenuItem>
        <MessageTextItems text={content} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThinkingBlock({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground/70"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3.5 w-3.5" />
        <span>{streaming && !open ? "Thinking…" : "Thinking"}</span>
      </button>
      {open && (
        <div className="ml-5 mt-1.5 whitespace-pre-wrap rounded-lg border border-foreground/[0.06] bg-foreground/[0.03] px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {text}
        </div>
      )}
    </div>
  );
}

/** The latest round's vote, once both of its replies are in. */
function VoteBar() {
  const rounds = useArenaStore(roundCount);
  const running = useArenaStore((s) => s.running);
  const current = useArenaStore((s) => s.votes[roundCount(s) - 1]);
  const vote = useArenaStore((s) => s.vote);
  if (rounds === 0 || running) return null;

  const choices: { value: ArenaVote; label: React.ReactNode }[] = [
    {
      value: "a",
      label: (
        <>
          <ChevronLeft className="h-3.5 w-3.5" />A is better
        </>
      ),
    },
    { value: "tie", label: "Tie" },
    {
      value: "b",
      label: (
        <>
          B is better
          <ChevronRight className="h-3.5 w-3.5" />
        </>
      ),
    },
  ];

  return (
    <div role="group" aria-label="Vote" className="flex shrink-0 items-center justify-center gap-2 px-4 pt-2 text-xs">
      <span className="text-foreground/55">{current ? "Your pick:" : "Which reply was better?"}</span>
      {choices.map((c) => (
        <button
          key={c.value}
          type="button"
          aria-pressed={current === c.value}
          onClick={() => vote(c.value)}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition-colors",
            current === c.value
              ? "border-primary/50 bg-primary/10 text-foreground"
              : "border-foreground/10 bg-foreground/[0.04] text-foreground/75 hover:border-foreground/25 hover:bg-foreground/[0.08] hover:text-foreground",
          )}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

function ArenaComposer() {
  const send = useArenaStore((s) => s.send);
  const stop = useArenaStore((s) => s.stop);
  const running = useArenaStore((s) => s.running);
  const ready = useArenaStore((s) => !!s.sides.a.model && !!s.sides.b.model);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [reading, setReading] = useState<PendingFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const ingest = (files: File[]) => {
    setError(null);
    void readFiles(
      files,
      (started) => setReading((r) => [...r, ...started]),
      (id, { attachment, error }) => {
        setReading((r) => r.filter((f) => f.id !== id));
        if (attachment) setAttachments((a) => [...a, attachment]);
        if (error) setError(error);
      },
    );
  };

  const submit = async () => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || running || !ready || reading.length > 0) return;
    setError(null);
    setText("");
    const toSend = attachments;
    setAttachments([]);
    try {
      await send(trimmed, toSend);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const disabled = running ? false : !ready || (!text.trim() && attachments.length === 0) || reading.length > 0;
  const placeholder = !ready
    ? "Pick a model on both sides to start…"
    : running
      ? "Replying — press Stop to cancel…"
      : "Ask both sides…";

  return (
    <div data-docked-composer className="relative px-4 pb-5 pt-3">
      <div className="mx-auto w-full max-w-3xl">
        {(attachments.length > 0 || reading.length > 0) && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {attachments.map((a, i) => (
              <FileChip
                key={`${a.name}-${i}`}
                attachment={a}
                onRemove={() => setAttachments((arr) => arr.filter((_, j) => j !== i))}
              />
            ))}
            {reading.map((f) => (
              <ReadingChip key={f.id} file={f} />
            ))}
          </div>
        )}
        <div className="glass-prompt composer-ring relative flex items-end gap-2 rounded-[28px] px-4 py-3">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Attach files"
            title="Attach files — both sides get them"
            className="h-10 w-10 shrink-0 rounded-full text-foreground/65 hover:bg-foreground/10 hover:text-foreground"
          >
            <Plus className="h-4 w-4" />
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) ingest(Array.from(e.target.files));
              e.target.value = "";
            }}
          />
          <Textarea
            ref={textareaRef}
            aria-label="Message to both sides"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // keyCode 229: the Enter that confirms an IME candidate.
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={placeholder}
            rows={1}
            className="min-h-[28px] max-h-[220px] flex-1 resize-none rounded-none border-none bg-transparent px-1 py-2 text-md leading-relaxed text-foreground shadow-none outline-none ring-0 backdrop-blur-none placeholder:text-foreground/65 focus-visible:border-none focus-visible:bg-transparent focus-visible:outline-none focus-visible:ring-0 scrollbar-hidden"
          />
          <button
            type="button"
            onClick={() => (running ? stop() : void submit())}
            disabled={disabled}
            aria-label={running ? "Stop both replies" : "Send to both sides"}
            title={running ? "Stop" : "Send"}
            className={cn(
              "relative grid h-10 w-10 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-all duration-200",
              "shadow-[0_6px_24px_-4px_rgb(var(--primary-glow)/0.75)] hover:bg-primary/90",
              "disabled:cursor-not-allowed disabled:bg-foreground/10 disabled:text-foreground/40 disabled:shadow-none",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            )}
          >
            {running ? (
              <Square aria-hidden className="h-3 w-3 fill-current" />
            ) : (
              <ArrowUp aria-hidden strokeWidth={2.5} className="h-5 w-5" />
            )}
          </button>
        </div>
        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      </div>
    </div>
  );
}
