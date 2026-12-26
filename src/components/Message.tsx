import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Copy,
  File,
  FileText,
  GitFork,
  Loader2,
  MessageCircleQuestion,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Share2,
  ShieldAlert,
  TextSelect,
  Volume2,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "./ConfirmDialog";
import { AttachmentActions } from "./AttachmentActions";
import { BUILTIN_SERVER_ID, Revealed, workspaceApproval } from "./WorkspaceApproval";
import { Markdown, refersAcrossBlocks, StreamingMarkdown } from "./Markdown";
import { MarkdownSourceProvider } from "./markdownSource";
import { MessageTextItems } from "./MessageTextItems";
import { lastCodeBlock } from "@/lib/codeBlocks";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  Attachment,
  Message as ChatMessage,
  MessageMetrics,
  ToolApprovalDecision,
  ToolCallRecord,
} from "@/types";
import { cn } from "@/lib/utils";
import { hasReadableText, safeImageMime, stripInlinedAttachments } from "@/lib/files";
import { loadAttachments, parseAttachments } from "@/lib/messageAttachments";
import { logger } from "@/lib/logger";
import { BookmarkPlus } from "lucide-react";
import { chatTaken, useChatStore } from "@/stores/chatStore";
import { useShareStore } from "@/stores/shareStore";
import { useToastStore } from "@/stores/toastStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { speechAvailable, useSpeechStore } from "@/stores/speechStore";
import { SOURCES_TOOL } from "@/lib/sources";
import { NOTICE_TOOL, PAUSED_TOOL } from "@/lib/notices";
import { liveTail, nestCalls } from "@/lib/delegation";
import { PLAN_TOOL, UPDATE_PLAN_TOOL } from "@/lib/plan";
import { toolTarget } from "@/lib/toolTarget";
import { isQuestion, questionOf } from "@/lib/askUser";
import { SourcesUsedChip } from "./library/SourcesUsedChip";

interface MessageProps {
  message: ChatMessage;
  isStreaming?: boolean;
  metrics?: MessageMetrics | null;
  /** True when this assistant message is eligible for one-click
   *  regeneration — it's the last message in the chat and the chat
   *  isn't currently busy. Drives whether the kebab menu surfaces
   *  the Regenerate item. */
  canRegenerate?: boolean;
}

/**
 * Return the current selection's text if it is entirely contained inside
 * `el`, otherwise empty. Used by the right-click handler to decide whether
 * to surface a "Copy selection" item — a selection that starts in another
 * bubble or in the sidebar shouldn't trigger this bubble's menu item.
 */
function getSelectionWithin(el: Element): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
    return "";
  }
  return sel.toString();
}

/** An image attachment's 80 px thumbnail, or a same-size placeholder while
 *  its contents are still being fetched (`omitted`). */
function Thumbnail({ image }: { image: Attachment }) {
  if (image.omitted) {
    return <span aria-hidden className="block h-20 w-20 rounded-lg bg-foreground/[0.06]" />;
  }
  return (
    <img
      src={`data:${safeImageMime(image.mime)};base64,${image.data}`}
      alt={image.name}
      width={80}
      height={80}
      loading="lazy"
      decoding="async"
      className="h-20 w-20 rounded-lg object-cover"
    />
  );
}

/** A message's stored metrics, or `null` when they aren't the shape the footer
 *  reads. JSON of another shape — `{"eval_count":200}` from a hand-edited or
 *  third-party backup — made the footer's `.toFixed` throw, and the error
 *  boundary took the whole transcript with it, on every reopen. Same checks
 *  as `/stats` (`commands/dispatch.ts`). */
function parseMetrics(json: string | null): MessageMetrics | null {
  if (!json) return null;
  try {
    const m = JSON.parse(json) as Partial<MessageMetrics> | null;
    return typeof m?.tokens === "number" &&
      typeof m.elapsed_ms === "number" &&
      typeof m.tokens_per_second === "number"
      ? (m as MessageMetrics)
      : null;
  } catch {
    return null;
  }
}

/** A message's stored tool calls, without any the cards can't show: one
 *  damaged record in a restored backup took the whole transcript with it, as
 *  metrics did (see `parseMetrics`). */
export function parseToolCalls(json: string | null): ToolCallRecord[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as (Partial<ToolCallRecord> | null)[];
    return v.filter(
      (c): c is ToolCallRecord =>
        typeof c?.tool === "string" && (c.result == null || typeof c.result === "string"),
    );
  } catch {
    return [];
  }
}

/** Pretty-print a call's arguments. The model sometimes ships a string
 *  instead of an object — try to parse it for nicer display, fall back to
 *  raw. */
function formatArgs(args: unknown): string {
  if (typeof args === "string") {
    try {
      return JSON.stringify(JSON.parse(args), null, 2);
    } catch {
      return args;
    }
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/** The name the user recognises: the tool's own, sent with the call. A
 *  record saved before it was takes the piece after `<serverSlug>__`, which
 *  a slugged, cut or hashed name doesn't give back exactly. */
function toolNameOf(call: Pick<ToolCallRecord, "tool" | "tool_name">): string {
  if (call.tool_name) return call.tool_name;
  return call.tool.includes("__") ? call.tool.slice(call.tool.indexOf("__") + 2) : call.tool;
}

/** The agent a `delegate` call hands work to, or null for any other call. */
function delegatedTo(call: ToolCallRecord): string | null {
  if (call.server_id !== BUILTIN_SERVER_ID || call.tool !== "delegate") return null;
  const agent = (call.arguments as { agent?: unknown } | null)?.agent;
  return typeof agent === "string" && agent ? agent : null;
}

/**
 * Per-call consent prompt. Rendered below the reply's text (not inside the
 * collapsed tool block) while the backend is parked waiting for an answer,
 * so the decision is never hidden behind a disclosure toggle and comes after
 * what the model said about it. The three answers
 * mirror what LM Studio / Jan / Claude Desktop offer: run it this once,
 * run it and stop asking for this tool, or refuse — the model is told
 * about a refusal and continues without the result.
 */
function ApprovalCard({ call }: { call: ToolCallRecord }) {
  const respond = useChatStore((s) => s.respondToolApproval);
  const [sent, setSent] = useState(false);
  const decide = (decision: ToolApprovalDecision) => {
    setSent(true);
    // A failed send is toasted and the card restored by the store, so re-arm
    // the buttons once it settles. On success the card goes away, and a late
    // click on an answered call is dropped by the store.
    void respond(call.id, decision).finally(() => setSent(false));
  };
  const tool = toolNameOf(call);
  // Workspace file tools get a readable preview — the file, the diff, the
  // move, the deletion — instead of the arguments as JSON. Deletions are
  // painted red so they never blend in with the amber of an edit.
  const builtin = call.server_id === BUILTIN_SERVER_ID;
  const preview = builtin
    ? workspaceApproval(tool, call.arguments, call.existing_bytes, call.script_run, call.link_target)
    : null;
  const destructive = preview?.destructive === true;
  // A script or an unfamiliar link is asked about every time: a standing yes
  // for the tool would cover any script with any arguments, or any link a page
  // got the model to make up (see `execute_tool_call`).
  const everyTime = builtin && ["run_skill_script", "run_script", "fetch_page"].includes(tool);
  return (
    <div
      role="group"
      aria-label={`Approve tool call ${tool}`}
      className={cn(
        "mb-2 rounded-xl border p-3 text-xs",
        destructive
          ? "border-red-500/40 bg-red-500/[0.07]"
          : "border-amber-500/35 bg-amber-500/[0.07]",
      )}
    >
      <div className="flex items-start gap-1.5 font-medium text-foreground/85">
        <ShieldAlert
          className={cn("mt-px h-3.5 w-3.5 shrink-0", destructive ? "text-red-500" : "text-amber-500")}
        />
        {/* Wraps rather than truncates: for a write or an edit the path is
            here, and a cut-off path hides exactly the file name. An alert,
            so a screen reader announces the question when the card
            appears — the reply is stalled until it is answered. */}
        <span role="alert" className="min-w-0 [overflow-wrap:anywhere]">
          {preview ? (
            call.via ? (
              <>
                Allow the <span className="font-semibold">{call.via}</span> agent to {preview.title}?
              </>
            ) : (
              <>Allow the model to {preview.title}?</>
            )
          ) : (
            <>
              Allow <span className="font-semibold">{call.server_name}</span> to run{" "}
              <span className="font-mono">{tool}</span>
              {call.via && (
                <>
                  {" "}for the <span className="font-semibold">{call.via}</span> agent
                </>
              )}
              ?
            </>
          )}
        </span>
      </div>
      {preview ? (
        preview.body
      ) : (
        // Revealed: this card is the only consent for an MCP tool, and a
        // payload hidden in invisible characters (tag characters, bidi
        // controls) read here as text that looks harmless.
        <pre className="mt-2 max-h-40 overflow-auto rounded border border-foreground/10 bg-foreground/[0.04] px-2 py-1.5 font-mono text-xs leading-snug text-foreground/80 whitespace-pre-wrap break-words">
          <Revealed text={formatArgs(call.arguments) || "{}"} />
        </pre>
      )}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" className="h-7 px-3 text-xs" disabled={sent} onClick={() => decide("allow_once")}>
          Allow once
        </Button>
        {/* A built-in's standing grant lives in memory for this chat only
            (see `ApprovalRegistry::grant`); an MCP tool's is written to the
            server's allow-list and outlives the app. Say which. */}
        {!everyTime && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-3 text-xs"
            disabled={sent}
            onClick={() => decide("allow_always")}
          >
            {builtin ? `Allow ${tool} for this chat` : `Always allow ${tool}`}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-3 text-xs text-foreground/70 hover:text-destructive"
          disabled={sent}
          onClick={() => decide("deny")}
        >
          Deny
        </Button>
      </div>
    </div>
  );
}

/**
 * An `ask_user` question, below the reply's text while the reply
 * waits for the answer — the question, a button for each answer the model
 * offered, a box for the user's own, and Skip, which tells the model to go
 * on without one. Rendered as plain text: the question is the model's, and
 * may carry anything it read.
 */
function QuestionCard({ call }: { call: ToolCallRecord }) {
  const respond = useChatStore((s) => s.respondToolQuestion);
  const [sent, setSent] = useState(false);
  const [text, setText] = useState("");
  const q = questionOf(call.arguments);
  const answer = (value: string) => {
    setSent(true);
    // As on the approval card: a failed send is toasted and the card put
    // back by the store, so the buttons re-arm once it settles.
    void respond(call.id, value).finally(() => setSent(false));
  };
  return (
    <div role="group" aria-label="Question from the model" className="mb-2 rounded-xl border border-primary/35 bg-primary/[0.06] p-3 text-xs">
      <div className="flex items-start gap-1.5 font-medium text-foreground/85">
        <MessageCircleQuestion className="mt-px h-3.5 w-3.5 shrink-0 text-primary" />
        {/* An alert, so a screen reader announces the question when the
            card appears — the reply is stalled until it's answered. */}
        <span role="alert" className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
          <Revealed text={q?.question ?? "The model has a question."} />
        </span>
      </div>
      {q && q.options.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {q.options.map((option) => (
            <Button
              key={option}
              size="sm"
              variant="outline"
              className="h-auto min-h-7 whitespace-normal px-3 py-1 text-left text-xs"
              disabled={sent}
              onClick={() => answer(option)}
            >
              <Revealed text={option} />
            </Button>
          ))}
        </div>
      )}
      <form
        className="mt-2.5 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) answer(text.trim());
        }}
      >
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={q && q.options.length > 0 ? "Or write your own answer…" : "Your answer…"}
          aria-label="Your answer"
          maxLength={2000}
          disabled={sent}
          className="h-7 min-w-0 flex-1 rounded-lg px-2.5 text-xs"
        />
        <Button type="submit" size="sm" className="h-7 px-3 text-xs" disabled={sent || !text.trim()}>
          Send
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-3 text-xs text-foreground/70"
          disabled={sent}
          onClick={() => answer("")}
        >
          Skip
        </Button>
      </form>
    </div>
  );
}

/** What a sub-agent is writing — or thinking — as it works, on its
 *  `delegate` card. `folded`: only the last lines, under the tool block's
 *  header. */
function LiveText({ live, folded }: { live: NonNullable<ToolCallRecord["live"]>; folded?: boolean }) {
  const text = folded ? liveTail(live.text) : live.text;
  if (!text.trim()) return null;
  return (
    <p
      className={cn(
        "whitespace-pre-wrap text-xs leading-snug text-foreground/55 [overflow-wrap:anywhere]",
        folded && "ml-5 mt-1",
        !folded && "max-h-40 overflow-auto",
        live.thinking && "italic",
      )}
    >
      {live.thinking && <span className="not-italic text-foreground/40">Thinking… </span>}
      {text}
    </p>
  );
}

/** What a call was about — its search, file or link — after its tool's name.
 *  Its text is the model's, so invisible characters are shown. */
function Target({ call }: { call: ToolCallRecord }) {
  const target = toolTarget(call.arguments);
  if (!target) return null;
  return (
    <span className="font-sans opacity-75">
      {" · "}
      <Revealed text={target} />
    </span>
  );
}

/** `subCalls`: a `delegate` call's — the calls its sub-agent made, shown
 *  inside its card. `nested`: one of those. */
function ToolCallItem({
  call,
  subCalls,
  nested,
}: {
  call: ToolCallRecord;
  subCalls?: ToolCallRecord[];
  nested?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const pending = call.result === null;
  const denied = !pending && call.denied === true;
  const interrupted = !pending && call.interrupted === true;
  const failed = !pending && call.is_error && !denied;
  const argsText = formatArgs(call.arguments);
  const rawTool = toolNameOf(call);
  // Same readable preview the approval card used, so the diff that was
  // approved can still be seen after the fact.
  const preview =
    call.server_id === BUILTIN_SERVER_ID
      ? workspaceApproval(rawTool, call.arguments, call.existing_bytes, call.script_run, call.link_target)
      : null;
  return (
    <div
      className={cn(
        "rounded-lg border px-2.5 py-1.5 text-xs",
        failed
          ? "border-red-500/30 bg-red-500/5"
          : "border-foreground/10 bg-foreground/[0.03]",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left text-foreground/70 transition-colors hover:text-foreground"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        {pending && call.awaiting_approval ? (
          isQuestion(call) ? (
            <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-primary" />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          )
        ) : pending ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-foreground/55" />
        ) : denied ? (
          <Ban className="h-3.5 w-3.5 shrink-0 text-foreground/45" />
        ) : interrupted ? (
          <CircleStop className="h-3.5 w-3.5 shrink-0 text-foreground/45" />
        ) : failed ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
        ) : (
          <Wrench className="h-3.5 w-3.5 shrink-0 text-foreground/55" />
        )}
        <span className="min-w-0 truncate font-mono text-foreground/80">
          {rawTool}
          {delegatedTo(call) && <span className="font-sans text-foreground/60"> → {delegatedTo(call)}</span>}
          <Target call={call} />
        </span>
        {call.via && !nested && (
          <span
            className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-px text-2xs text-foreground/55"
            title={`Called by the ${call.via} agent, working on a task handed to it`}
          >
            via {call.via}
          </span>
        )}
        {(denied || interrupted) && (
          <span
            className="ml-auto shrink-0 eyebrow text-foreground/45"
            title={call.unattended ? "A routine ran this reply unattended, so a call that needs approval wasn't run" : undefined}
          >
            {denied ? (call.unattended ? "Skipped" : call.timed_out ? "No answer" : "Denied") : "Interrupted"}
          </span>
        )}
      </button>
      {open && (
        <div className="mt-2 space-y-2 pl-5">
          {preview ? (
            <div>
              {/* Not uppercased: the title carries a path, and `README.md`
                  and `readme.md` are different files on a case-sensitive
                  filesystem. */}
              <div className="text-xs text-foreground/45 [overflow-wrap:anywhere]">
                {preview.title}
              </div>
              {preview.body}
            </div>
          ) : (
            <div>
              <div className="mb-0.5 eyebrow text-foreground/40">
                Arguments
              </div>
              <pre className="max-h-40 overflow-auto rounded border border-foreground/10 bg-foreground/[0.04] px-2 py-1.5 font-mono text-xs leading-snug text-foreground/80 whitespace-pre-wrap break-words">
                <Revealed text={argsText || "{}"} />
              </pre>
            </div>
          )}
          {subCalls && subCalls.length > 0 && (
            <div>
              <div className="mb-0.5 eyebrow text-foreground/40">
                {delegatedTo(call) ? `${delegatedTo(call)}'s tool calls` : "Tool calls"}
              </div>
              <div className="space-y-1.5">
                {subCalls.map((c) => (
                  <ToolCallItem key={c.id} call={c} nested />
                ))}
              </div>
            </div>
          )}
          {pending && call.live && <LiveText live={call.live} />}
          {!pending && (
            <div>
              <div className="mb-0.5 eyebrow text-foreground/40">
                {denied ? "Not run" : interrupted ? "Interrupted" : failed ? "Error" : "Result"}
              </div>
              <pre
                className={cn(
                  "max-h-64 overflow-auto rounded border px-2 py-1.5 font-mono text-xs leading-snug whitespace-pre-wrap break-words",
                  failed
                    ? "border-red-500/30 bg-red-500/[0.06] text-red-700 dark:text-red-200"
                    : "border-foreground/10 bg-foreground/[0.04] text-foreground/80",
                )}
              >
                {call.result ?? ""}
              </pre>
            </div>
          )}
          {pending && (
            <div className="text-xs italic text-foreground/50">
              {call.awaiting_approval
                ? isQuestion(call)
                  ? "Waiting for your answer…"
                  : "Waiting for your approval…"
                : "Running…"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The calls waiting for the user's yes or answer, a sub-agent's included. */
const awaitingUser = (calls: ToolCallRecord[]) => calls.filter((c) => c.result === null && c.awaiting_approval);

/**
 * `interactive` is true only for the message currently streaming: that is
 * the only time an `awaiting_approval` record has a backend parked behind
 * it, so it is the only time the consent card can render. A persisted
 * record that somehow still carries the flag renders as an ordinary
 * pending row instead of a dead prompt.
 */
function ToolCallsBlock({
  calls,
  interactive,
}: {
  calls: ToolCallRecord[];
  interactive?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (calls.length === 0) return null;

  // Every call can ask for approval, a sub-agent's too; the block counts
  // the reply's own, with a sub-agent's inside its `delegate` card.
  const awaiting = interactive ? awaitingUser(calls) : [];
  const { top, children } = nestCalls(calls);
  const anyPending = top.some((c) => c.result === null);
  const anyFailed = top.some((c) => c.result !== null && c.is_error && !c.denied);

  const working = top.find((c) => c.result === null && delegatedTo(c));
  const asking = awaiting.length > 0 && awaiting.every(isQuestion);
  let label: string;
  if (awaiting.length > 0) {
    label = asking ? "Waiting for your answer…" : "Waiting for your approval…";
  } else if (working) {
    label = `Working with ${delegatedTo(working)}…`;
  } else if (anyPending) {
    label =
      top.length === 1
        ? `Calling ${toolNameOf(top[0])} tool…`
        : "Calling tools…";
  } else if (top.length === 1) {
    label = `Called ${toolNameOf(top[0])} tool`;
  } else {
    label = `Called ${top.length} tools`;
  }

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex max-w-full items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground/70 transition-colors"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        {asking ? (
          <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-primary" />
        ) : awaiting.length > 0 ? (
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        ) : anyPending ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : anyFailed ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
        ) : (
          <Wrench className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate">
          {label}
          {top.length === 1 && awaiting.length === 0 && !working && <Target call={top[0]} />}
        </span>
      </button>
      {!open && awaiting.length === 0 && working?.live && <LiveText live={working.live} folded />}
      {open && (
        <div className="mt-1.5 ml-5 space-y-1.5">
          {top.map((c) => (
            <ToolCallItem key={c.id} call={c} subCalls={children.get(c.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * User prompts are rendered verbatim with `whitespace-pre-wrap`, which means
 * a long paste (a stack trace, a dumped article, a multi-paragraph spec)
 * fills the whole bubble and pushes the assistant reply down past the fold.
 *
 * This wrapper clamps the prompt to ~10 lines and surfaces a "Show more"
 * toggle when it actually overflows. We measure post-render via a layout
 * effect (cheaper than counting newlines, also handles soft-wrapped lines
 * that exceed the bubble's max-width) and skip the toggle entirely for
 * short prompts so the UI stays quiet for the common case.
 */
function ExpandableUserText({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Compare the natural height (no clamp) against what the user would see
    // when clamped. If they differ, there's content to reveal. We measure
    // whatever's currently rendered and trust the clamp class to land us
    // back in the right spot — `scrollHeight` ignores the line-clamp visual
    // truncation but reflects the height the element WOULD take.
    const measure = () => setOverflowing(el.scrollHeight - el.clientHeight > 1);
    measure();
    // And again whenever its width changes: the code canvas opening or the
    // window narrowing wraps the lines further, and a prompt measured as
    // short got clamped with no toggle to expand it.
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, expanded]);

  return (
    <div>
      <p
        ref={ref}
        data-prompt-text
        className={cn(
          "whitespace-pre-wrap text-md leading-relaxed",
          // `line-clamp-[10]` falls back gracefully when the content is
          // shorter than the limit (no visible clamp, no toggle rendered).
          !expanded && "line-clamp-[10]",
        )}
      >
        {content}
      </p>
      {(overflowing || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-foreground/55 transition-colors hover:text-foreground"
        >
          {expanded ? (
            <>
              <ChevronDown className="h-3 w-3 rotate-180 transition-transform" />
              Show less
            </>
          ) : (
            <>
              <ChevronDown className="h-3 w-3 transition-transform" />
              Show more
            </>
          )}
        </button>
      )}
    </div>
  );
}

function ThinkingBlock({ text, isStreaming }: { text: string; isStreaming?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground/70 transition-colors"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
        <Brain className="h-3.5 w-3.5" />
        <span>{isStreaming && !open ? "Thinking…" : "Thinking"}</span>
      </button>
      {open && (
        <div className="mt-1.5 ml-5 rounded-lg border border-foreground/[0.06] bg-foreground/[0.03] px-3 py-2 text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap">
          {text}
        </div>
      )}
    </div>
  );
}

/** Whether the chat has a reply on the way, or is being compacted. */
function useChatTaken(sessionId: string): boolean {
  return useChatStore((s) => chatTaken(s, sessionId));
}

/** The user bubble's **Edit and resubmit**. Its own component, so only an
 *  open menu follows whether the chat is busy, not every bubble. */
function EditItem({ sessionId, onSelect }: { sessionId: string; onSelect: () => void }) {
  const busy = useChatTaken(sessionId);
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      disabled={busy}
      title={busy ? "Wait for the reply to finish" : undefined}
      className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
    >
      <Pencil className="h-4 w-4 text-foreground/60" />
      Edit and resubmit
    </DropdownMenuItem>
  );
}

/** The user's prompt open for editing in its bubble. Sent, it takes the place
 *  of the message and everything after it; the row, and this with it, is gone
 *  then. */
function PromptEditor({
  message,
  prompt,
  hasAttachments,
  onClose,
}: {
  message: ChatMessage;
  prompt: string;
  hasAttachments: boolean;
  onClose: () => void;
}) {
  const { id, session_id: sessionId } = message;
  const editAndResubmit = useChatStore((s) => s.editAndResubmit);
  const busy = useChatTaken(sessionId);
  const { confirm } = useConfirm();
  const [text, setText] = useState(prompt);
  const ref = useRef<HTMLTextAreaElement>(null);

  // A frame late: the menu this was opened from gives the focus back to its
  // button as it closes.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = ref.current;
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    // `scrollHeight` leaves the border out: without it, a scrollbar showed.
    el.style.height = `${Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, 320)}px`;
  }, [text]);

  const blocked = busy || (!text.trim() && !hasAttachments);

  const resubmit = async () => {
    if (blocked) return;
    const messages = useChatStore.getState().messages[sessionId] ?? [];
    const after = messages.length - 1 - messages.findIndex((m) => m.id === id);
    // Its own reply is expected to go; more of the chat than that isn't.
    if (
      after > 1 &&
      !(await confirm({
        title: "Resubmit from here?",
        body: `The ${after} messages after this one will be removed permanently. To keep them, use “Fork from here” on a reply first.`,
        confirmLabel: "Resubmit",
        destructive: true,
      }))
    ) {
      return;
    }
    try {
      await editAndResubmit(sessionId, id, text.trim());
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't resubmit",
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };

  return (
    <div>
      <Textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // As in the composer: the Enter that confirms an IME candidate
          // doesn't send.
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void resubmit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        aria-label="Edit your message"
        className="min-h-[40px] rounded-xl px-3 py-2 text-md leading-relaxed"
      />
      <div className="mt-2 flex justify-end gap-2">
        <Button size="sm" variant="ghost" className="h-7 px-3 text-xs text-foreground/70" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="sm"
          className="h-7 px-3 text-xs"
          disabled={blocked}
          title={busy ? "Wait for the reply to finish" : undefined}
          onClick={() => void resubmit()}
        >
          Resubmit
        </Button>
      </div>
    </div>
  );
}

function MessageItemImpl({ message, isStreaming, metrics, canRegenerate }: MessageProps) {
  const regenerateLast = useChatStore((s) => s.regenerateLast);
  const continueReply = useChatStore((s) => s.continueReply);
  const forkChat = useChatStore((s) => s.fork);
  const pinMessage = useChatStore((s) => s.pinMessage);
  const [menuOpen, setMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  // Separate state for the keyboard-accessible kebab below the user
  // bubble. The kebab carries the full-content actions (Copy message,
  // Save as Snippet) that the right-click menu omits, so keyboard users
  // who can't open the cursor-anchored right-click menu still have a
  // discoverable, tab-reachable path to them.
  const [userKebabOpen, setUserKebabOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  // Coordinates (relative to the bubble) where the user right-clicked. We pin
  // a hidden trigger to that point so the dropdown opens next to the cursor
  // instead of way down at the "..." button — a long assistant reply otherwise
  // makes the menu appear far from where the user clicked.
  const [assistantMenuOpen, setAssistantMenuOpen] = useState(false);
  const [assistantMenuPos, setAssistantMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [userMenuPos, setUserMenuPos] = useState<{ x: number; y: number } | null>(null);
  // Selection text captured at the moment of right-click, scoped to this
  // bubble. Captured eagerly because opening the dropdown shifts focus and
  // can collapse the live selection before the menu item's handler runs.
  const [contextSelection, setContextSelection] = useState("");
  // Ref to the message body wrapper. Used by the right-click "Select all"
  // item to programmatically select the body text — and only the body, so
  // metrics and the "Show more" toggle stay outside the highlight.
  const bodyRef = useRef<HTMLDivElement>(null);
  // Streamed in here, so its text is already drawn block by block.
  const [streamed, setStreamed] = useState(false);
  if (isStreaming && !streamed) setStreamed(true);
  const openShareDialog = useShareStore((s) => s.open);
  const speaking = useSpeechStore((s) => s.speakingId === message.id);
  const speak = useSpeechStore((s) => s.speak);
  const stopSpeaking = useSpeechStore((s) => s.stop);
  // Reading stops with the bubble: switching chats, regenerating or locking
  // the app shouldn't leave a voice going with nothing on screen to stop it.
  useEffect(() => () => useSpeechStore.getState().stop(message.id), [message.id]);

  // Single funnel for every clipboard write the message component does.
  // The Tauri webview can refuse `navigator.clipboard.writeText` in narrow
  // cases (focus loss mid-action, permission-policy edge cases on Linux,
  // remote-debugger contexts), and previously every caller swallowed the
  // failure silently — the user pressed Copy, nothing happened, no
  // feedback. Surface a one-shot error toast instead so the failure is at
  // least visible. Returns whether the write actually succeeded so callers
  // that toggle a "Copied" tick can skip the affirmative state on failure.
  const writeClipboard = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't copy",
        body: "Clipboard isn't available in this window.",
      });
      return false;
    }
  };

  /** An action's failure as a toast: rejected with nothing to catch it, the
   *  click did nothing and only the console heard why. */
  const failed = (title: string) => (e: unknown) =>
    useToastStore.getState().push({
      kind: "error",
      title,
      body: e instanceof Error ? e.message : String(e),
    });

  // Copy the raw assistant content — full markdown, untouched — so pasting
  // into a code editor keeps fences / tables / headings intact.
  const copyContent = async () => {
    if (!(await writeClipboard(message.content))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const copyUserContent = async (text: string) => {
    await writeClipboard(text);
  };

  // Right-click "Copy" handler. Copies the bubble-scoped selection captured
  // at right-click time, or the full message body when nothing was selected.
  // Kept separate from `copyContent` so the kebab's "Copied" tick state isn't
  // affected by right-click copies.
  const copyFromContextMenu = async () => {
    const fullText =
      message.role === "user"
        ? stripInlinedAttachments(message.content)
        : message.content;
    const text = contextSelection || fullText;
    if (!text) return;
    await writeClipboard(text);
  };

  // Ctrl+C / Cmd+C copies the current selection, and the browser's serializer
  // adds a newline at every block boundary it crosses. The user bubble nests
  // the prompt inside several wrapper divs and sits next to a hidden
  // right-click trigger plus an absolutely-positioned kebab, so a full-bubble
  // selection ends up with blank lines bracketing the actual text.
  //
  // Intercept the copy event for the user bubble and write exactly the
  // selected slice of the prompt — the text in the DOM, not the browser's
  // selection serialization. The kebab's "Copy message"
  // and the right-click "Copy" already go through navigator.clipboard
  // directly and aren't affected by this handler; only the Ctrl+C / Cmd+C
  // path needs the interception. Falls through to the default behaviour when
  // the selection doesn't intersect the prompt.
  const handleUserCopy = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const bubble = e.currentTarget;
    if (
      !bubble.contains(range.startContainer) ||
      !bubble.contains(range.endContainer)
    )
      return;
    const p = bubble.querySelector<HTMLParagraphElement>("[data-prompt-text]");
    if (!p || !range.intersectsNode(p)) return;
    // By range, not by text node: the finder's marks split the prompt into
    // several, and only the text before the first match was copied.
    const part = document.createRange();
    part.selectNodeContents(p);
    if (p.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
    if (p.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
    const text = part.toString();
    if (!text) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
  };

  // Programmatically highlight the entire message body. Deferred to the next
  // frame because Radix's dropdown close-on-select would otherwise collapse
  // the new selection a beat after we set it.
  const selectAllBody = () => {
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    });
  };

  const isUser = message.role === "user";
  const hasText = message.content.length > 0;
  const isPinned = message.pinned_at != null;
  const togglePin = () =>
    void pinMessage(message.session_id, message.id, !isPinned).catch(
      failed(isPinned ? "Couldn't unpin the response" : "Couldn't pin the response"),
    );
  // Memoise the JSON parses on their source strings. chatStore only swaps these
  // strings when their dirty flags fire, so during a content-only streaming
  // flush they stay reference-equal and the parse is skipped — otherwise the
  // streaming bubble re-ran all three JSON.parse calls every animation frame.
  const persistedMetrics = useMemo(
    () => parseMetrics(message.metrics_json),
    [message.metrics_json],
  );
  const showMetrics = metrics ?? persistedMetrics;
  const allToolCalls = useMemo(
    () => (!isUser ? parseToolCalls(message.tool_calls_json) : []),
    [isUser, message.tool_calls_json],
  );
  // The Library sources record and any notices render as their own chips,
  // not as tool calls. The plan shows as the checklist above the message
  // box, so neither its record nor a plan update the model got through
  // shows here (a refused one does, so its error is seen); the pause marker
  // shows as Continue.
  const sourcesRecord = allToolCalls.find((c) => c.tool === SOURCES_TOOL) ?? null;
  const notices = useMemo(() => allToolCalls.filter((c) => c.tool === NOTICE_TOOL), [allToolCalls]);
  const paused = allToolCalls.some((c) => c.tool === PAUSED_TOOL);
  const toolCalls = useMemo(
    () =>
      allToolCalls.filter(
        (c) =>
          c.tool !== SOURCES_TOOL &&
          c.tool !== NOTICE_TOOL &&
          c.tool !== PLAN_TOOL &&
          c.tool !== PAUSED_TOOL &&
          !(c.tool === UPDATE_PLAN_TOOL && !c.is_error),
      ),
    [allToolCalls],
  );
  const saveToLibrary = useLibraryStore((s) => s.saveToLibrary);
  const saveAttachmentsToLibrary = async () => {
    const unreadable: string[] = [];
    for (const a of await loadAttachments(message)) {
      if (a.kind === "file") continue;
      // As in the Library's own upload (`prepareFiles`): a scanned PDF or an
      // empty document is only the shared "no text" note — stored, it'd be a
      // source with nothing in it, and the next one would look like a duplicate.
      if (a.kind === "text" && !hasReadableText(a.data)) {
        unreadable.push(a.name);
        continue;
      }
      await saveToLibrary({
        kind: "file",
        title: a.name,
        mime: a.mime,
        media: a.kind === "image" ? "image" : "text",
        content: a.data,
        size: a.kind === "image" ? Math.round((a.data.length * 3) / 4) : new TextEncoder().encode(a.data).length,
        truncated: a.truncated,
      });
    }
    if (unreadable.length > 0) {
      useToastStore.getState().push({
        kind: "error",
        title: unreadable.length === 1 ? `Couldn't save ${unreadable[0]}` : `Couldn't save ${unreadable.length} files`,
        body: "No readable text — it may be a scanned PDF. Add its pages as images, or a text version, instead.",
      });
    }
  };
  const listedAttachments = useMemo(
    () => parseAttachments(message.attachments_json),
    [message.attachments_json],
  );
  // A chat loaded from disk lists attachments without their contents. This
  // row fetches its own and holds them itself, not in the store, so they
  // leave memory with the row instead of staying for every chat opened.
  const [loadedAttachments, setLoadedAttachments] = useState<{
    from: string | null;
    list: Attachment[];
  } | null>(null);
  const needsContents = listedAttachments.some((a) => a.omitted);
  const { id: messageId, session_id: messageSessionId, attachments_json: attachmentsJson } = message;
  useEffect(() => {
    if (!needsContents) return;
    let live = true;
    loadAttachments({ id: messageId, session_id: messageSessionId, attachments_json: attachmentsJson })
      .then((list) => {
        if (live) setLoadedAttachments({ from: attachmentsJson, list });
      })
      .catch((e) => logger.warn("couldn't load a message's attachments", e));
    return () => {
      live = false;
    };
  }, [needsContents, messageId, messageSessionId, attachmentsJson]);
  const attachments =
    loadedAttachments?.from === attachmentsJson ? loadedAttachments.list : listedAttachments;
  // Images can come from a user upload or, on an assistant turn, from an
  // MCP tool result (mapped to an image attachment in mcp/client.rs).
  const images = attachments.filter((a) => a.kind === "image");
  const files = attachments.filter((a) => a.kind === "text" || a.kind === "file");
  // Attachment bodies are inlined into the stored user content for the model;
  // strip that tail when rendering so the user sees just their typed prompt.
  const displayContent = isUser ? stripInlinedAttachments(message.content) : message.content;
  // Not an imported row, which is part of its card, nor a compacted one: the
  // summary that stands in for it also covers messages after it.
  const canEdit = isUser && message.import_group == null && message.compacted_at == null;

  // Source binding for the Code Canvas. We only need the LAST fenced block's
  // raw text (the one that grows mid-stream) so "Open in canvas" can tell
  // whether the clicked block is the streaming tail. Extracted verbatim —
  // `CodeBlock`'s `raw` is verbatim too (the TeX fallback never touches code),
  // so the comparison still matches. Skipped entirely for user bubbles and
  // once streaming stops (there's nothing live to track then).
  const lastBlockRaw = useMemo(() => {
    if (isUser || !isStreaming) return null;
    return lastCodeBlock(message.content)?.code ?? null;
  }, [isUser, isStreaming, message.content]);
  // One object per change, not per render: a fresh literal re-rendered every
  // finished code block of the streaming reply on each flush — context gets
  // past their `memo`.
  const markdownSource = useMemo(
    () => ({
      sessionId: message.session_id,
      messageId: message.id,
      streaming: !!isStreaming,
      lastBlockRaw,
    }),
    [message.session_id, message.id, isStreaming, lastBlockRaw],
  );

  // Below every hook, deliberately. This used to sit above four `useMemo`
  // calls, which breaks the rules of hooks — safe only because a row's role
  // never changes under its `key`, and a trap for any future refactor that
  // reuses an instance across roles.
  if (message.role === "system") {
    return (
      <div className="mx-auto my-3 max-w-2xl rounded-md border border-dashed border-border/60 bg-muted/30 px-3 py-2 text-center text-xs text-muted-foreground">
        {message.content}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group flex py-4",
        isUser ? "justify-end" : "justify-start",
      )}
    >
      <div
        className={cn(
          "relative min-w-0 max-w-[88%]",
          editing && "w-full",
          isUser
            ? "rounded-3xl rounded-tr-lg border border-foreground/10 bg-foreground/[0.08] px-4 py-2.5 text-foreground backdrop-blur-xl"
            : "rounded-3xl rounded-tl-lg text-foreground/95",
        )}
        onCopy={isUser ? handleUserCopy : undefined}
        onContextMenu={(e) => {
          // The text box keeps the system's own menu, with Paste.
          if (editing) return;
          e.preventDefault();
          const bubbleEl = e.currentTarget;
          const rect = bubbleEl.getBoundingClientRect();
          const pos = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          setContextSelection(getSelectionWithin(bubbleEl));
          if (isUser) {
            setUserMenuPos(pos);
            setUserMenuOpen(true);
          } else if (message.content.length > 0) {
            setAssistantMenuPos(pos);
            setAssistantMenuOpen(true);
          }
        }}
      >
        {isUser && (
          <DropdownMenu
            open={userMenuOpen}
            onOpenChange={(open) => {
              setUserMenuOpen(open);
              // Clear the snapshotted selection when the menu closes so a
              // later right-click that lands on the bubble without an
              // active selection doesn't copy the previous one.
              if (!open) setContextSelection("");
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-hidden
                tabIndex={-1}
                className="pointer-events-none absolute h-0 w-0 opacity-0"
                style={{
                  left: userMenuPos?.x ?? 0,
                  top: userMenuPos?.y ?? 0,
                }}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              // Radix flips / shifts the menu automatically (`avoidCollisions`
              // is on by default) but only respects this padding when we
              // give it room — without `collisionPadding` a right-click
              // near the viewport edge can land the menu right against
              // the window chrome and clip the action icons.
              collisionPadding={8}
              className="min-w-[160px]"
            >
              <DropdownMenuItem
                onSelect={() => void copyFromContextMenu()}
                className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
              >
                <Copy className="h-4 w-4 text-foreground/60" />
                Copy
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={selectAllBody}
                className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
              >
                <TextSelect className="h-4 w-4 text-foreground/60" />
                Select all
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!isUser && message.content.length > 0 && (
          <DropdownMenu
            open={assistantMenuOpen}
            onOpenChange={(open) => {
              setAssistantMenuOpen(open);
              if (!open) setContextSelection("");
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-hidden
                tabIndex={-1}
                className="pointer-events-none absolute h-0 w-0 opacity-0"
                style={{
                  left: assistantMenuPos?.x ?? 0,
                  top: assistantMenuPos?.y ?? 0,
                }}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              collisionPadding={8}
              className="min-w-[160px]"
            >
              <DropdownMenuItem
                onSelect={() => void copyFromContextMenu()}
                className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
              >
                <Copy className="h-4 w-4 text-foreground/60" />
                Copy
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={selectAllBody}
                className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
              >
                <TextSelect className="h-4 w-4 text-foreground/60" />
                Select all
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {isUser && images.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {images.map((img, i) => (
              // Thumbnail uses the same lazy-decode hints as before; click /
              // right-click routing now lives in AttachmentActions so the
              // image preview, the placeholder dialog, and the Code Canvas
              // path all share one dispatcher.
              <AttachmentActions
                key={`${img.name}-${i}`}
                attachment={img}
                className="rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Thumbnail image={img} />
              </AttachmentActions>
            ))}
          </div>
        )}
        {isUser && files.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {files.map((f, i) => (
              <AttachmentActions
                key={`${f.name}-${i}`}
                attachment={f}
                className="gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.05] px-2.5 py-1 text-xs text-foreground/70"
              >
                {f.kind === "text" ? (
                  <FileText className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <File className="h-3.5 w-3.5 shrink-0" />
                )}
                {f.name}
              </AttachmentActions>
            ))}
          </div>
        )}
        {!isUser && message.thinking && (
          <ThinkingBlock
            text={message.thinking}
            isStreaming={isStreaming && message.content.length === 0}
          />
        )}
        {!isUser &&
          notices.map((n) => (
            <p key={n.id} className="mb-2 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="[overflow-wrap:anywhere]">{n.result}</span>
            </p>
          ))}
        {!isUser && sourcesRecord && <SourcesUsedChip record={sourcesRecord} />}
        {!isUser && toolCalls.length > 0 && (
          <ToolCallsBlock calls={toolCalls} interactive={!!isStreaming} />
        )}
        {message.content.length === 0 && isStreaming && !message.thinking && toolCalls.length === 0 ? (
          <div className="reply-in flex items-center gap-1.5 py-1 text-muted-foreground">
            <span className="inline-block h-1.5 w-1.5 animate-blink rounded-full bg-current" />
            <span className="inline-block h-1.5 w-1.5 animate-blink rounded-full bg-current [animation-delay:200ms]" />
            <span className="inline-block h-1.5 w-1.5 animate-blink rounded-full bg-current [animation-delay:400ms]" />
          </div>
        ) : editing ? (
          <PromptEditor
            message={message}
            prompt={displayContent}
            hasAttachments={attachments.length > 0}
            onClose={() => setEditing(false)}
          />
        ) : isUser ? (
          displayContent.length > 0 && (
            <div ref={bodyRef} data-search-root>
              <ExpandableUserText content={displayContent} />
            </div>
          )
        ) : !hasText && !isStreaming && !message.thinking && toolCalls.length === 0 ? (
          // Nothing arrived: say so, not an empty gap. Only a reply that ran
          // to its end has metrics.
          <p className="py-1 text-xs italic text-muted-foreground">
            {showMetrics ? "The model sent an empty reply." : "Stopped before replying."}
          </p>
        ) : (
          // Mounts as the reply's text takes over from the waiting dots: fade
          // it in then. A settled reply (an opened chat) mounts without it.
          <div ref={bodyRef} data-search-root className={cn(isStreaming && "reply-in")}>
            <MarkdownSourceProvider value={markdownSource}>
              {/* While streaming, only the trailing block re-parses per flush
                  (and skips highlighting) — completed blocks render once, and
                  stay once it's done. */}
              {isStreaming || (streamed && !refersAcrossBlocks(message.content)) ? (
                <StreamingMarkdown content={message.content} math className="text-md" settled={!isStreaming} />
              ) : (
                <Markdown content={message.content} math className="text-md" />
              )}
            </MarkdownSourceProvider>
          </div>
        )}
        {!isUser && isStreaming && awaitingUser(toolCalls).length > 0 && (
          <div className="mt-2">
            {awaitingUser(toolCalls).map((c) =>
              isQuestion(c) ? <QuestionCard key={c.id} call={c} /> : <ApprovalCard key={c.id} call={c} />,
            )}
          </div>
        )}
        {!isUser && images.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {images.map((img, i) => (
              <AttachmentActions
                key={`${img.name}-${i}`}
                attachment={img}
                className="rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Thumbnail image={img} />
              </AttachmentActions>
            ))}
          </div>
        )}
        {/* Paused at the round limit, and still the chat's last reply: carry
            it on. `canRegenerate` says it's the last one and nothing is
            running in the chat. */}
        {!isUser && paused && canRegenerate && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void continueReply(message.session_id)}
            className="mt-3 h-8 gap-1.5 rounded-lg px-3 text-xs"
            title="Let the model carry on — its tool calls and results so far go back with the message"
          >
            <Play className="h-3 w-3 fill-current" />
            Continue
          </Button>
        )}
        {!isUser && files.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {files.map((f, i) => (
              <AttachmentActions
                key={`${f.name}-${i}`}
                attachment={f}
                className="gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.05] px-2.5 py-1 text-xs text-foreground/70"
              >
                {f.kind === "text" ? (
                  <FileText className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <File className="h-3.5 w-3.5 shrink-0" />
                )}
                {f.name}
              </AttachmentActions>
            ))}
          </div>
        )}
        {/* Keyboard-accessible action menu for user messages — the
            full-content actions (Copy message, Edit and resubmit, Save as
            Snippet) that the right-click menu intentionally omits. Hidden until hover/focus
            to keep the outgoing-message look clean, but tab-reachable so
            keyboard users have a discoverable path to these actions. A
            prompt that's only attachments keeps the menu for editing and
            its attachment action; the text actions need text. */}
        {isUser && !editing && (canEdit || displayContent.length > 0 || attachments.some((a) => a.kind !== "file")) && (
          <div className="absolute -bottom-1 right-2 translate-y-full">
            <DropdownMenu open={userKebabOpen} onOpenChange={setUserKebabOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  // Not a generic "Message actions": the assistant's menu
                  // has other actions, and a screen reader should tell the
                  // two apart.
                  aria-label="Your message's actions"
                  className={cn(
                    "inline-flex h-7 w-7 items-center justify-center rounded-full text-foreground/55 transition-opacity hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    userKebabOpen
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="min-w-[180px]"
              >
                {canEdit && <EditItem sessionId={message.session_id} onSelect={() => setEditing(true)} />}
                {displayContent.length > 0 && (
                  <>
                    <DropdownMenuItem
                      onSelect={() => void copyUserContent(displayContent)}
                      className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                    >
                      <Copy className="h-4 w-4 text-foreground/60" />
                      Copy message
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        openShareDialog({ role: "user", content: displayContent })
                      }
                      className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                    >
                      <Share2 className="h-4 w-4 text-foreground/60" />
                      Share
                    </DropdownMenuItem>
                    <MessageTextItems text={displayContent} />
                  </>
                )}
                {attachments.some((a) => a.kind !== "file") && (
                  <DropdownMenuItem
                    onSelect={() =>
                      void saveAttachmentsToLibrary().catch(failed("Couldn't save to Library"))
                    }
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    <BookmarkPlus className="h-4 w-4 text-foreground/60" />
                    Save {attachments.filter((a) => a.kind !== "file").length === 1 ? "attachment" : "attachments"} to Library
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {/* Every finished reply gets its actions — one with no text too (a
            Stop before the first token or at an approval card, a reply of
            tool calls only), which used to show none, Regenerate included.
            The items that need text are left out for it. */}
        {!isUser && (hasText || !isStreaming) && (
          <div className="mt-1.5 flex items-center gap-2">
            {isPinned && (
              <span
                title="Pinned — unpin from the ⋯ menu"
                className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-2xs font-medium text-foreground/60"
              >
                <Pin className="h-3 w-3" />
                Pinned
              </span>
            )}
            {showMetrics && (
              <span className="text-2xs font-mono text-muted-foreground">
                ⏱ {showMetrics.tokens_per_second.toFixed(1)} tok/s ·{" "}
                {showMetrics.tokens} tok ·{" "}
                {(showMetrics.elapsed_ms / 1000).toFixed(2)}s
              </span>
            )}
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  // Distinct label from the user kebab so screen-reader
                  // users know whose message is being acted on. Noun-led
                  // because the menu carries multiple actions (Copy,
                  // Regenerate when eligible).
                  aria-label="Assistant message actions"
                  className={cn(
                    "inline-flex h-7 w-7 items-center justify-center rounded-full text-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground",
                    menuOpen && "bg-foreground/10 text-foreground",
                  )}
                >
                  {copied ? (
                    <Check className="h-4 w-4 text-emerald-400" />
                  ) : speaking ? (
                    // Marks the reply being read; Stop reading is in this menu.
                    <Volume2 className="h-4 w-4 animate-pulse" />
                  ) : (
                    <MoreHorizontal className="h-4 w-4" />
                  )}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="min-w-[140px]"
              >
                {hasText && (
                  <DropdownMenuItem
                    onSelect={() => void copyContent()}
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    <Copy className="h-4 w-4 text-foreground/60" />
                    Copy message
                  </DropdownMenuItem>
                )}
                {/* Not while this reply streams: it would read only what has
                    arrived so far. */}
                {speechAvailable && hasText && (
                  <DropdownMenuItem
                    onSelect={() =>
                      speaking
                        ? stopSpeaking(message.id)
                        : speak(message.id, message.content)
                    }
                    disabled={isStreaming}
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    {speaking ? (
                      <>
                        <CircleStop className="h-4 w-4 text-foreground/60" />
                        Stop reading
                      </>
                    ) : (
                      <>
                        <Volume2 className="h-4 w-4 text-foreground/60" />
                        Read aloud
                      </>
                    )}
                  </DropdownMenuItem>
                )}
                {/* Nor this: it would share what has arrived so far. */}
                {hasText && (
                  <DropdownMenuItem
                    onSelect={() =>
                      openShareDialog({
                        role: "assistant",
                        content: message.content,
                      })
                    }
                    disabled={isStreaming}
                    title={isStreaming ? "Wait for the reply to finish" : undefined}
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    <Share2 className="h-4 w-4 text-foreground/60" />
                    Share
                  </DropdownMenuItem>
                )}
                {hasText && <MessageTextItems text={message.content} streaming={isStreaming} />}
                {/* Not offered for hidden imported rows: they render inside a
                    collapsed card, so a pin chip for one would scroll nowhere
                    when the card is shut. */}
                {!message.import_hidden && (
                  <DropdownMenuItem
                    onSelect={togglePin}
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    {isPinned ? (
                      <>
                        <PinOff className="h-4 w-4 text-foreground/60" />
                        Unpin this response
                      </>
                    ) : (
                      <>
                        <Pin className="h-4 w-4 text-foreground/60" />
                        Pin this response
                      </>
                    )}
                  </DropdownMenuItem>
                )}
                {canRegenerate && (
                  <DropdownMenuItem
                    onSelect={() => void regenerateLast(message.session_id)}
                    className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                  >
                    <RefreshCw className="h-4 w-4 text-foreground/60" />
                    Regenerate
                  </DropdownMenuItem>
                )}
                {/* Not while this reply streams: a fork copies its row on
                    disk, which holds only the text so far and the note that
                    the reply was interrupted. */}
                <DropdownMenuItem
                  onSelect={() =>
                    void forkChat(message.session_id, message.id).catch(failed("Couldn't fork the chat"))
                  }
                  disabled={isStreaming}
                  title={isStreaming ? "Wait for the reply to finish" : undefined}
                  className="gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground"
                >
                  <GitFork className="h-4 w-4 text-foreground/60" />
                  Fork from here
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
    </div>
  );
}

// Stable identity for the message prop is guaranteed by chatStore: only the
// currently-streaming row gets a new object per token; all other rows keep
// their refs. Shallow ref equality therefore lets every non-streaming bubble
// skip re-render while tokens stream in.
export const MessageItem = memo(MessageItemImpl, (prev, next) =>
  prev.message === next.message &&
  prev.isStreaming === next.isStreaming &&
  prev.metrics === next.metrics &&
  prev.canRegenerate === next.canRegenerate,
);
