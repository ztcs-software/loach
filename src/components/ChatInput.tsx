import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ClipboardCopy,
  ClipboardPaste,
  FileUp,
  FolderOpen,
  Library,
  Mic,
  Plus,
  Scissors,
  Square,
  TextCursorInput,
} from "lucide-react";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { FileChip, ReadingChip } from "./FileChip";
import { useConfirm } from "./ConfirmDialog";
import { CommandPalette } from "./CommandPalette";
import { CommandResultPanel } from "./CommandResultPanel";
import { ContextUsageBar } from "./ContextUsageBar";
import { ModelDownloadBanner } from "./ModelDownloadBanner";
import { readFiles, skipFile, type FileReadResult, type PendingFile } from "@/lib/fileReads";
import { isPreparingSend, useChatStore, warmModelForTyping } from "@/stores/chatStore";
import { useMcpStore } from "@/stores/mcpStore";
import { useModelNumCtx, useModelsStore } from "@/stores/modelsStore";
import { usePrivateChatStore } from "@/stores/privateChatStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSkillStore } from "@/stores/skillStore";
import { useToastStore } from "@/stores/toastStore";
import { cn } from "@/lib/utils";
import { logger } from "@/lib/logger";
import { formatShortcut, modalDialogOpen } from "@/lib/shortcuts";
import { openSessionWorkspace, readClipboardText, windowCutOff } from "@/lib/tauri";
import { agentSourcesId, chatRetrievalMode, SOURCES_TOOL } from "@/lib/sources";
import { NOTICE_TOOL } from "@/lib/notices";
import { ChipDivider, SkillChip, ToneChip } from "./ComposerChip";
import { AgentPalette, AgentSelector } from "./AgentPicker";
import { ThinkToggle } from "./ThinkToggle";
import { WorkspaceNotice } from "./WorkspaceNotice";
import { PlanChecklist } from "./PlanChecklist";
import { LibraryPicker, type LibrarySelection } from "./library/LibraryPicker";
import {
  ChatSourceChips,
  chatNumCtx,
  matchMentions,
  MentionPalette,
  mentionAt,
  useChatSources,
  useNewChatModelCtx,
  type MentionEntry,
} from "./library/ChatSources";
import { useLibraryStore } from "@/stores/libraryStore";
import {
  agentMentionAt,
  agentSkills,
  allAgents,
  agentToneOf,
  findAgent,
  matchAgents,
  type AgentView,
} from "@/lib/agents";
import { useAgentStore } from "@/stores/agentStore";
import { DEFAULT_TONE_ID, getTone } from "@/lib/tones";
import { dispatch as dispatchCommand } from "@/lib/commands/dispatch";
import {
  isCommandInput,
  matchCommands,
  modelArgValues,
  parseInput,
  type ArgSources,
  type PaletteEntry,
} from "@/lib/commands/parser";
import { orderByRecency, parseRecentCommands } from "@/lib/commands/recency";
import type { CommandResult } from "@/lib/commands/types";
import { type Attachment, type Message } from "@/types";

interface ChatInputProps {
  centered?: boolean;
  /** Fill the parent's width rather than the centred reading column: on a
   *  Space's page, whose column is the page's own. */
  fill?: boolean;
}

/** Composer drafts by chat — `space:<id>` for the composer on a Space's page
 *  — so text and files stay with the chat they were written in. The composer
 *  remounts for each chat (App keys the chat view by session), so a draft
 *  kept in component state would be lost on every switch — and before that
 *  keying, one composer's state followed the user, sending a file attached in
 *  one chat with the next chat's message. Kept out here, in memory only. */
const drafts = new Map<string, { text: string; attachments: Attachment[] }>();

/** The files being read for each draft, and what came of them until the
 *  composer showing that draft takes it. Out here for the same reason: read
 *  into component state, a file was lost when the user switched chats before
 *  it was done. */
const useDraftFiles = create<{
  reading: Record<string, PendingFile[]>;
  read: Record<string, FileReadResult[]>;
}>(() => ({ reading: {}, read: {} }));
const NO_FILES: PendingFile[] = [];

/** The slash-command, `#` and `@` palettes' listbox ids (see the textarea's
 *  `aria-activedescendant`). One composer is mounted at a time. */
const COMMAND_LIST_ID = "composer-commands";
const MENTION_LIST_ID = "composer-mentions";
const AGENT_LIST_ID = "composer-agents";

/** The `composerInsertSeq` last applied. One composer is mounted at a time,
 *  so a newer one at mount is a primer (a snippet's Run, a failed send put
 *  back) that landed while none was. */
let appliedInsertSeq = 0;

/** Records a reply carries before the model says anything: the chat's
 *  Library sources, the pages fetched for the message, notices. */
const PRE_REPLY_TOOLS = new Set([SOURCES_TOOL, "web_fetch", NOTICE_TOOL]);

/** Whether a streaming reply has started arriving: a word, a thought, or a
 *  tool call of the model's own. */
function replyStarted(reply: Message): boolean {
  if (reply.content !== "" || reply.thinking) return true;
  if (!reply.tool_calls_json) return false;
  try {
    const calls = JSON.parse(reply.tool_calls_json) as { tool: string }[];
    return calls.some((c) => !PRE_REPLY_TOOLS.has(c.tool));
  } catch {
    return false;
  }
}

// A deleted chat's draft goes with it: kept, it held the text and files (up
// to 20 MB each) until restart. A Space page's draft is keyed `space:<id>`.
useChatStore.subscribe((state, prev) => {
  if (state.sessions === prev.sessions) return;
  for (const key of drafts.keys()) {
    if (key && !key.startsWith("space:") && !state.sessions.some((s) => s.id === key)) {
      drafts.delete(key);
      useDraftFiles.getState().reading[key]?.forEach((f) => skipFile(f.id));
      useDraftFiles.setState((s) => ({ read: { ...s.read, [key]: [] } }));
    }
  }
});

export function ChatInput({ centered = false, fill = false }: ChatInputProps) {
  // "Streaming in this chat" means the global runner is currently producing
  // tokens for the active session. "Waiting in this chat" means this chat
  // has a task parked in the cross-chat queue. Either state counts as "busy"
  // for the purposes of disabling the send button — one in-flight prompt per
  // chat, period. The streaming case additionally morphs the send button
  // into a stop button (see "Send/Stop morph" below).
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const viewingSpaceId = useSpaceStore((s) => s.viewingSpaceId);
  // From a Space's page the composer always starts a new chat in that Space
  // (see `sendUserMessage`), so the chat left open is neither its target nor
  // what its send button may stop or wait on.
  const composerSessionId = viewingSpaceId ? null : activeSessionId;
  const draftKey = viewingSpaceId ? `space:${viewingSpaceId}` : (activeSessionId ?? "");
  const streamingSessionId = useChatStore((s) => s.streamingSessionId);
  const waitingHere = useChatStore((s) =>
    !!composerSessionId &&
    s.queue.some((t) => t.sessionId === composerSessionId),
  );
  const streamingThisChat =
    !!composerSessionId && streamingSessionId === composerSessionId;
  // From the send until the reply starts arriving: while the send builds its
  // request, then while the reply waits on the model. Shows the composer's
  // sending outline. A boolean, so streaming flushes don't re-render this.
  const sendingHere = useChatStore((s) => {
    if (!composerSessionId) return false;
    if (s.preparingSends[composerSessionId]) return true;
    if (s.streamingSessionId !== composerSessionId) return false;
    const msgs = s.messages[composerSessionId];
    const reply = msgs?.[msgs.length - 1];
    return !!reply && reply.id in s.streamingByMessage && !replyStarted(reply);
  });
  const send = useChatStore((s) => s.sendUserMessage);
  const cancelForSession = useChatStore((s) => s.cancelForSession);
  // The chat's workspace directory, if it has one. Read off the session
  // rather than kept locally so it survives a remount and stays in step
  // with the row the backend reads when the next turn starts.
  const workspaceRoot = useChatStore(
    (s) => s.sessions.find((x) => x.id === composerSessionId)?.workspace_root ?? null,
  );
  const pickWorkspace = useChatStore((s) => s.pickWorkspace);
  const clearWorkspace = useChatStore((s) => s.clearWorkspace);
  // Whether the folder actually reaches the model: the notice warns when the
  // master switch in Settings → Tools has been turned off since.
  const workspaceToolsEnabled = useSettingsStore((s) => s.workspace_tool_enabled);
  const workspaceInstructions = useChatStore((s) =>
    composerSessionId ? (s.workspaceInstructions[composerSessionId] ?? null) : null,
  );
  const refreshWorkspaceInstructions = useChatStore(
    (s) => s.refreshWorkspaceInstructions,
  );
  // Keep the project-instructions badge honest (LOACHFILE.md, else
  // CLAUDE.md or AGENTS.md). The file can change under us — the
  // user edits it, or the model writes it mid-turn — so it is re-read when
  // this chat is opened or gets a folder, again once a turn in it ends, and
  // when the CLAUDE.md / AGENTS.md fallback is switched in Settings.
  // The backend reads its own copy every turn regardless; this only feeds
  // the workspace notice and the context usage row.
  const instructionsFallback = useSettingsStore((s) => s.workspace_instructions_fallback);
  useEffect(() => {
    if (!composerSessionId || !workspaceRoot || streamingThisChat) return;
    void refreshWorkspaceInstructions(composerSessionId);
  }, [
    composerSessionId,
    workspaceRoot,
    streamingThisChat,
    instructionsFallback,
    refreshWorkspaceInstructions,
  ]);
  const composerDraft = useUIStore((s) => s.composerDraft);
  const composerAttachments = useUIStore((s) => s.composerAttachments);
  const composerInsertSeq = useUIStore((s) => s.composerInsertSeq);
  const pendingAgent = useUIStore((s) => s.pendingAgent);
  const setPendingAgent = useUIStore((s) => s.setPendingAgent);
  const savedAgents = useAgentStore((s) => s.agents);
  const setSessionAgent = useChatStore((s) => s.setSessionAgent);
  const toneIdBySession = useUIStore((s) => s.toneIdBySession);
  const setSessionTone = useUIStore((s) => s.setSessionTone);
  const defaultToneId = useSettingsStore((s) => s.default_tone_id);
  const recentCommands = useSettingsStore((s) => s.recent_commands);
  const recordCommandUse = useSettingsStore((s) => s.recordCommandUse);
  // Imperative confirm for destructive slash commands (/clear, /delete). The
  // dispatcher isn't a component, so it can't call the hook itself — we inject
  // the resolver into dispatch().
  const { confirm } = useConfirm();

  // The agent resolves to whichever scope owns the picker right now: an open
  // chat's own; before a chat exists (the welcome screen, a Space's page),
  // the one picked here, else the Space's default — what
  // chatStore.newSession will start the chat as.
  const sessionAgentId = useChatStore((s) =>
    composerSessionId
      ? (s.sessions.find((x) => x.id === composerSessionId)?.agent_id ?? null)
      : null,
  );
  const newChatSpace = useSpaceStore((s) => {
    const id = s.viewingSpaceId ?? s.activeSpaceId;
    return id ? s.spaces.find((x) => x.id === id) : undefined;
  });
  const agentFromSpace =
    !composerSessionId && !pendingAgent && !!newChatSpace?.default_agent_id;
  const activeAgent = findAgent(
    composerSessionId
      ? sessionAgentId
      : pendingAgent
        ? pendingAgent.id
        : (newChatSpace?.default_agent_id ?? null),
    savedAgents,
  );

  // An agent picked here before a chat exists (`applyAgent`) is for the chat
  // this composer starts. When the composer turns to something else first —
  // a chat is opened, another Space's page — the pick goes with it: left
  // set, the next New chat anywhere started as that agent. Only this
  // composer's own pick: "Chat with it" sets one on its way to a new chat.
  const pickedHere = useRef<{ id: string | null } | null>(null);
  const newChatScope = composerSessionId ? null : (newChatSpace?.id ?? "");
  useEffect(
    () => () => {
      const ui = useUIStore.getState();
      if (pickedHere.current && ui.pendingAgent === pickedHere.current) ui.setPendingAgent(null);
      pickedHere.current = null;
    },
    [newChatScope],
  );

  // Tone chip. A tone can arrive from two places — a per-chat
  // override or the global `default_tone_id` — and the global case is the one
  // that used to run invisibly, so the chip keys off the *effective* tone and
  // says which scope it came from. Scoped to a real session: the welcome
  // composer has no chat to override yet (the agent parks in `pendingAgent`;
  // tone has no such slot), so the chip appears from the first send onward.
  const sessionToneId = composerSessionId
    ? toneIdBySession[composerSessionId]
    : undefined;
  // Between the two: the tone of the chat's agent, when it sets one.
  const agentToneId = composerSessionId ? agentToneOf(sessionAgentId, savedAgents) : null;
  const effectiveToneId = sessionToneId ?? agentToneId ?? defaultToneId ?? DEFAULT_TONE_ID;
  const activeTone =
    composerSessionId && effectiveToneId !== DEFAULT_TONE_ID
      ? getTone(effectiveToneId)
      : null;
  const toneSource = sessionToneId ? "chat" : agentToneId ? "agent" : "global";

  const [text, setText] = useState(() => drafts.get(draftKey)?.text ?? "");
  const [attachments, setAttachments] = useState<Attachment[]>(
    () => drafts.get(draftKey)?.attachments ?? [],
  );
  /** A slash command's text while it runs, and the files it sends
   *  (`/delegate`). They aren't kept as the draft: the command has them, even
   *  when it moves the composer to another chat (`/new`, `/space`) or
   *  remounts it (`/clear` empties the chat, a first message fills it).
   *  State, so the draft is written without them before either can happen. */
  const [runningCommand, setRunningCommand] = useState<{ text: string; files: Attachment[] } | null>(null);
  // Latest text, for what outlives the render it started in: a command still
  // running, a dictation result.
  const textRef = useRef(text);
  textRef.current = text;
  /** Whose draft is in the box. */
  const draftKeyRef = useRef(draftKey);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // File the draft as it changes, not when the composer unmounts: one that
  // mounts in the same commit — an emptied chat's hero, a first send's chat
  // view — reads it before this one's cleanup would run. Ahead of the swap
  // below, so a change landing with a switch is filed under its own chat.
  useEffect(() => {
    drafts.set(draftKeyRef.current, {
      text: text === runningCommand?.text ? "" : text,
      attachments: attachments.filter((a) => !runningCommand?.files.includes(a)),
    });
  }, [text, attachments, runningCommand]);
  // Swap drafts when the composer moves to another chat. Declared before the
  // primer effect below so a primer for the chat just opened wins.
  useEffect(() => {
    if (draftKeyRef.current === draftKey) return;
    draftKeyRef.current = draftKey;
    const saved = drafts.get(draftKey);
    setText(saved?.text ?? "");
    setAttachments(saved?.attachments ?? []);
  }, [draftKey]);
  const [error, setError] = useState<string | null>(null);
  const reading = useDraftFiles((s) => s.reading[draftKey] ?? NO_FILES);
  const read = useDraftFiles((s) => s.read[draftKey]);
  // Take in the files read for this draft, now or while another was open.
  // After the swap above, which sets the attachments these are added to.
  useEffect(() => {
    const results = useDraftFiles.getState().read[draftKey];
    if (!results?.length) return;
    useDraftFiles.setState((s) => ({ read: { ...s.read, [draftKey]: [] } }));
    for (const { attachment, error } of results) {
      if (attachment) setAttachments((a) => [...a, attachment]);
      if (error) setError(error);
    }
  }, [read, draftKey]);
  // An image needs the model's vision part, which the built-in engine loads
  // only then: started as the image comes in, not once it's sent.
  const hasImage = attachments.some((a) => a.kind === "image");
  useEffect(() => {
    if (hasImage && composerSessionId) void warmModelForTyping(composerSessionId, true);
  }, [hasImage, composerSessionId]);
  const [dragging, setDragging] = useState(false);
  // Guards the menu item while the native dialog is up. The dialog is modal
  // to the window, so a second click can't realistically land — but the
  // command is async and the disabled state also stops the keyboard from
  // re-triggering it.
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<
    { x: number; y: number; selStart: number; selEnd: number } | null
  >(null);
  // Slash-command palette state. `paletteDismissed` is sticky for the
  // current draft so Esc can hide the palette even while the user keeps
  // typing — it resets the next time the textarea clears or the leading
  // `/` disappears.
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [commandResult, setCommandResult] = useState<CommandResult | null>(null);
  // Library: the "+ → Add from Library" picker, and the `#` mention list. The
  // caret is tracked so the mention follows the token being typed, not the
  // end of the text.
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  // Enter only picks a mention once the user has moved through the list
  // with the arrows; until then it sends, so a message ending in `#tag`
  // isn't swallowed by a Library match. Tab always picks.
  const [mentionNavigated, setMentionNavigated] = useState(false);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  // The `@` agent list: the same rules as the `#` one above.
  const [agentIndex, setAgentIndex] = useState(0);
  const [agentNavigated, setAgentNavigated] = useState(false);
  const [agentDismissedAt, setAgentDismissedAt] = useState<number | null>(null);
  const activeSession = useChatStore((s) =>
    s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) : undefined,
  );
  // Library sources picked on a Space's page wait for the new chat
  // (`composerSessionId` is null there) instead of landing on whichever chat
  // happened to be open before.
  const sourcesSpaceId = viewingSpaceId ?? activeSession?.space_id ?? null;
  const sourcesSpace = useSpaceStore((s) =>
    sourcesSpaceId ? s.spaces.find((x) => x.id === sourcesSpaceId) : undefined,
  );
  const sourcesAgentId = agentSourcesId({ agent_id: activeAgent?.id ?? null });
  const chatSources = useChatSources(composerSessionId, sourcesSpaceId, sourcesAgentId);
  const hasChatSources =
    chatSources.chips.length > 0 || chatSources.spaceCount > 0 || chatSources.agentCount > 0;
  // Skills loaded in this chat, after those its agent preloads. Shown only
  // while skills are on, and only those still enabled once the catalogue is
  // known: the rest aren't sent.
  const skillsOn = useSettingsStore((s) => s.skills_enabled);
  const recordedSkills = useSkillStore((s) =>
    composerSessionId ? s.bySession[composerSessionId] : undefined,
  );
  const skillCatalog = useSkillStore((s) => s.catalog);
  const agentPreloads = agentSkills(activeAgent);
  const hasAgentSkills = agentPreloads.length > 0;
  useEffect(() => {
    if (!skillsOn || (!composerSessionId && !hasAgentSkills)) return;
    const skills = useSkillStore.getState();
    if (composerSessionId) void skills.loadSession(composerSessionId).catch(() => {});
    if (!skills.catalog) void skills.loadCatalog().catch(() => {});
  }, [skillsOn, composerSessionId, hasAgentSkills]);
  const sentSkill = (name: string) =>
    !skillCatalog || skillCatalog.skills.some((s) => s.name === name && s.enabled);
  const preloadedSkills = skillsOn ? agentPreloads.filter(sentSkill) : [];
  const chatSkills = !skillsOn
    ? []
    : (recordedSkills ?? []).filter((name) => !preloadedSkills.includes(name) && sentSkill(name));
  const removeSkill = (name: string) => {
    if (!composerSessionId) return;
    void useSkillStore
      .getState()
      .setActive(composerSessionId, name, false)
      .catch((e) =>
        useToastStore.getState().push({
          kind: "error",
          title: `Couldn't remove ${name}`,
          body: e instanceof Error ? e.message : String(e),
        }),
      );
  };
  // A Modelfile's own window, else Settings' default, which the send layers
  // under the chat's (for an OpenAI-compatible chat, the window Loach
  // assumes for it). Before the chat exists, the window of the model it
  // will start on.
  const sessionModelCtx = useModelNumCtx(activeSession?.provider, activeSession?.model);
  const newChatModelCtx = useNewChatModelCtx(sourcesSpace, activeAgent);
  const composerModelCtx = composerSessionId && activeSession ? sessionModelCtx : newChatModelCtx;
  const libraryItems = useLibraryStore((s) => s.items);
  const libraryDatasets = useLibraryStore((s) => s.datasets);
  const addLibrarySources = useLibraryStore((s) => s.addSources);
  const addPendingSources = useLibraryStore((s) => s.addPending);
  // Names the palette completes after `/model `, `/agent `, `/space ` and
  // `/snippet `.
  // They live in stores, which the commands layer doesn't import.
  const models = useModelsStore((s) => s.models);
  const spaces = useSpaceStore((s) => s.spaces);
  const snippets = useSnippetStore((s) => s.snippets);
  const argSources: ArgSources = useMemo(
    () => ({
      model: modelArgValues(models),
      agent: allAgents(savedAgents).map((a) => a.name),
      space: spaces.map((s) => s.name),
      snippet: snippets.map((s) => s.title),
    }),
    [models, savedAgents, spaces, snippets],
  );
  // Recency is applied HERE rather than inside the palette: `paletteIndex`
  // indexes into this array, and both the keyboard handler and the palette
  // must agree on the order or Enter would accept a different row than the
  // one highlighted.
  const paletteEntries: PaletteEntry[] = useMemo(
    () =>
      isCommandInput(text)
        ? orderByRecency(
            matchCommands(text.slice(1), argSources),
            parseRecentCommands(recentCommands),
          )
        : [],
    [text, recentCommands, argSources],
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);

  const paletteOpen =
    !paletteDismissed && isCommandInput(text) && paletteEntries.length > 0;

  const mention = paletteOpen ? null : mentionAt(text, caret);
  // Keyed on the query string, not the `mention` object, which is new on
  // every keystroke.
  const mentionQuery = mention?.query;
  const mentionEntries: MentionEntry[] = useMemo(() => {
    if (mentionQuery === undefined) return [];
    const linked = new Set(chatSources.chips.map((c) => `${c.kind}:${c.id}`));
    return matchMentions(mentionQuery, libraryItems, libraryDatasets, 12)
      .filter((e) => !linked.has(`${e.kind}:${e.id}`))
      .slice(0, 8);
  }, [mentionQuery, libraryItems, libraryDatasets, chatSources.chips]);
  const mentionOpen =
    !!mention && mentionEntries.length > 0 && mentionDismissedAt !== mention.start;

  useEffect(() => {
    setMentionIndex(0);
    setMentionNavigated(false);
  }, [mention?.query, mention?.start]);

  const agentMention = paletteOpen || mentionOpen ? null : agentMentionAt(text, caret);
  const agentQuery = agentMention?.query;
  const agentEntries: AgentView[] = useMemo(
    () => (agentQuery === undefined ? [] : matchAgents(agentQuery, allAgents(savedAgents))),
    [agentQuery, savedAgents],
  );
  const agentOpen =
    !!agentMention && agentEntries.length > 0 && agentDismissedAt !== agentMention.start;

  useEffect(() => {
    setAgentIndex(0);
    setAgentNavigated(false);
  }, [agentMention?.query, agentMention?.start]);

  /** Link Library items / datasets to this chat — or park them until the
   *  chat exists, when sending from the welcome screen. */
  const attachFromLibrary = async (sel: LibrarySelection) => {
    if (composerSessionId) await addLibrarySources("session", composerSessionId, sel);
    else addPendingSources(sel, sourcesSpaceId);
  };

  const acceptMention = (entry: MentionEntry) => {
    if (!mention) return;
    // Drop the `#query` token itself; the chip above says what was added.
    const before = text.slice(0, mention.start);
    const after = text.slice(caret).replace(/^ /, "");
    const next = before + after;
    setText(next);
    void attachFromLibrary(
      entry.kind === "dataset"
        ? { itemIds: [], datasetIds: [entry.id] }
        : { itemIds: [entry.id], datasetIds: [] },
    ).catch((e) => setError(e instanceof Error ? e.message : String(e)));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
      setCaret(before.length);
    });
  };

  const acceptAgent = (agent: AgentView) => {
    if (!agentMention) return;
    // Drop the `@query` token itself; the agent picker says which agent it is.
    const before = text.slice(0, agentMention.start);
    const after = text.slice(caret).replace(/^ /, "");
    setText(before + after);
    applyAgent(agent.id);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
      setCaret(before.length);
    });
  };

  // Reset the Esc-dismissed flag when the user clears the textarea or
  // removes the leading slash — otherwise the palette would stay hidden
  // forever once the user has dismissed it once per session.
  useEffect(() => {
    if (!isCommandInput(text) && paletteDismissed) setPaletteDismissed(false);
  }, [text, paletteDismissed]);

  // Back to the top row whenever the text changes, like the mention list: a
  // highlight left on row 2 of `/model ll` was still on row 2 once `llama3`
  // was typed out — `llama3:70b` — and Enter swapped that in.
  useEffect(() => {
    setPaletteIndex(0);
  }, [text]);

  // Clamp the highlight when the entry list shrinks under unchanged text
  // (the model list refreshing, say). An updater, not the rendered value:
  // when typing shrinks the list, the reset above runs in the same commit,
  // and clamping the stale index here overrode it.
  useEffect(() => {
    const last = Math.max(0, paletteEntries.length - 1);
    setPaletteIndex((i) => Math.min(i, last));
  }, [paletteEntries.length]);

  const acceptPaletteEntry = (entry: PaletteEntry) => {
    setText(entry.insertText);
    // Back to the top row, where the exact match for the accepted text
    // lands. A highlight left further down could point at a longer name
    // that also contains it (`llama3` → `llama3:70b`), and Enter would
    // swap that in instead of running the command.
    setPaletteIndex(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const caret = entry.insertText.length;
      el.setSelectionRange(caret, caret);
    });
  };

  // External insert (e.g. from suggestion chips or a Snippet "Run") bumps
  // the seq counter. Text always reseeds; attachments reseed only when the
  // primer supplied some (so plain suggestion-chip inserts don't wipe the
  // user's pending file picks). On mount only a primer not yet applied
  // counts. `newSession`'s reset (no text, no files) is passed over: the
  // composer moves on to the new chat's own empty draft, and applying it
  // here wiped the draft of whichever chat it was still showing.
  useEffect(() => {
    if (
      composerInsertSeq !== appliedInsertSeq &&
      (composerDraft || composerAttachments.length > 0)
    ) {
      setText(composerDraft);
      if (composerAttachments.length > 0) {
        setAttachments(composerAttachments);
      }
    }
    appliedInsertSeq = composerInsertSeq;
    const el = textareaRef.current;
    if (el) {
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerInsertSeq]);

  // Dismiss the right-click menu on any outside interaction. Bound globally
  // so a click elsewhere, a scroll, or pressing Escape closes it.
  useEffect(() => {
    if (!ctxMenu) return;
    const dismiss = (e: MouseEvent) => {
      const el = ctxMenuRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    // Only a scroll that moves the composer: the transcript's own scroll to
    // follow a streaming reply fired here too, and closed the menu on the
    // next token.
    const onScroll = (e: Event) => {
      const ta = textareaRef.current;
      if (e.target === document || (ta && e.target instanceof Node && e.target.contains(ta))) {
        setCtxMenu(null);
      }
    };
    // Use mousedown so we close before a focus-stealing click lands.
    window.addEventListener("mousedown", dismiss);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", dismiss);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [ctxMenu]);

  // Auto-grow textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    // This much fills the box at its tallest. Measuring laid the whole text
    // out again, twice, on every key press.
    if (text.length > 10_000) {
      el.style.height = "220px";
      return;
    }
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  // ------- Drag-and-drop from the OS file manager --------------------------
  //
  // Reliable enter/leave tracking needs a counter: browsers fire `dragenter`
  // on the new element AND `dragleave` on the old one each time the pointer
  // crosses a boundary, so a plain on/off flag flickers. We increment on
  // enter, decrement on leave, and only flip `dragging` when the counter
  // hits 0 or 1.
  //
  // Tauri requires `dragDropEnabled: false` in tauri.conf.json — otherwise
  // the native OS handler eats the drop before it reaches the webview and
  // these listeners never fire with real files.
  useEffect(() => {
    let depth = 0;

    const hasFiles = (e: DragEvent) =>
      !!e.dataTransfer && e.dataTransfer.types.includes("Files");

    // Private Chat covers this composer without unmounting it, and these
    // listeners are on the window — so a file dropped onto the overlay was
    // attached here, to the regular chat behind it, and saved (and read by
    // the memory extractor) with that chat's next send. The same went for a
    // modal dialog (Settings, the snippet editor, Import) open over it.
    // Refuse drops while either is; the events stay cancelled, as before, so
    // they never fall through to the webview's own file handling.
    const covered = () => usePrivateChatStore.getState().open || modalDialogOpen();

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (covered()) return;
      depth += 1;
      if (depth === 1) setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      // Must preventDefault on dragover for the subsequent `drop` event to
      // fire. Setting the dropEffect here also changes the OS cursor to the
      // "copy" affordance (or "not allowed" under Private Chat or a dialog).
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = covered() ? "none" : "copy";
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (covered()) return;
      const files = e.dataTransfer?.files;
      if (files && files.length) ingest(Array.from(files));
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  // Ctrl/Cmd+U bridge. The global shortcut handler dispatches this event;
  // ChatInput owns the file-input ref so we open the picker from here
  // instead of reaching across the tree for the DOM node.
  useEffect(() => {
    const openPicker = () => fileInputRef.current?.click();
    window.addEventListener("loach:open-file-picker", openPicker);
    return () =>
      window.removeEventListener("loach:open-file-picker", openPicker);
  }, []);

  // The code canvas's Add to message: the code the user changed there joins
  // the draft as a file.
  useEffect(() => {
    const attach = (e: Event) => {
      ingest((e as CustomEvent<File[]>).detail);
      textareaRef.current?.focus();
    };
    window.addEventListener("loach:attach-files", attach);
    return () => window.removeEventListener("loach:attach-files", attach);
  }, []);

  const ingest = (files: File[]) => {
    setError(null);
    // The ref: the drop listener keeps the first render's `ingest`.
    const key = draftKeyRef.current;
    void readFiles(
      files,
      (started) =>
        useDraftFiles.setState((s) => ({
          reading: { ...s.reading, [key]: [...(s.reading[key] ?? []), ...started] },
        })),
      (id, result) =>
        useDraftFiles.setState((s) => ({
          reading: { ...s.reading, [key]: (s.reading[key] ?? []).filter((f) => f.id !== id) },
          read: { ...s.read, [key]: [...(s.read[key] ?? []), result] },
        })),
    );
  };

  // Pick the agent (or none). Its instructions are layered into the system
  // prompt at send time (chatStore). With a chat, the id is stored on it and
  // the agent's model and settings applied (`setSessionAgent`); before one
  // exists it parks in `pendingAgent` until newSession adopts it — "No
  // agent" too, so it can override the Space's default.
  function applyAgent(agentId: string | null) {
    if (composerSessionId) {
      void setSessionAgent(composerSessionId, agentId);
    } else {
      pickedHere.current = { id: agentId };
      setPendingAgent(pickedHere.current);
    }
  }

  // Clearing writes "default" as a per-chat override rather than unsetting
  // the session entry — unsetting would fall straight back through to the
  // global `default_tone_id` and the chip would reappear. The user's global
  // setting is never touched from here.
  const clearTone = () => {
    if (composerSessionId) setSessionTone(composerSessionId, DEFAULT_TONE_ID);
  };

  // Why "+ → Work in directory" is greyed out, shown under it; null while
  // it's available.
  const workspaceBlockedReason = !composerSessionId
    ? "Send a message first to start this chat"
    : streamingThisChat && workspaceRoot
      ? "Wait for the reply to finish"
      : null;

  const chooseWorkspace = async () => {
    if (!composerSessionId) return;
    setError(null);
    setPickingWorkspace(true);
    try {
      await pickWorkspace(composerSessionId);
    } catch (e) {
      // Surfaced in the composer's own error line rather than a toast: the
      // user is looking here, having just used the menu right beside it.
      logger.error("workspace pick failed", e);
      setError(
        `Couldn't use that folder: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setPickingWorkspace(false);
    }
  };

  const openWorkspace = async () => {
    if (!composerSessionId) return;
    setError(null);
    try {
      await openSessionWorkspace(composerSessionId);
    } catch (e) {
      logger.error("workspace open failed", e);
      setError(
        `Couldn't open that folder: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  const removeWorkspace = async () => {
    if (!composerSessionId) return;
    setError(null);
    try {
      await clearWorkspace(composerSessionId);
    } catch (e) {
      logger.error("workspace remove failed", e);
      setError(
        `Couldn't remove the folder: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    ingest(Array.from(e.target.files));
    e.target.value = "";
  };

  // ------- Clipboard paste ------------------------------------------------
  //
  // Mirrors the file picker / drag-and-drop paths, but driven by Ctrl+V on
  // the textarea. The clipboard exposes pasted files (screenshots from
  // Win+Shift+S, an image copied off a web page, real files copied from
  // Explorer) via two related but slightly different surfaces:
  //
  //   - `clipboardData.files` — modern, always a `FileList`. Used first.
  //   - `clipboardData.items` — older but still shipped; some sources only
  //     populate `items[]` with `kind === "file"`. We fall back to it when
  //     `files` is empty so we don't miss a screenshot in browsers that
  //     route it through the items[] path.
  //
  // If we found ANY files we call `preventDefault()` so the textarea
  // doesn't also receive a stray "[object File]" / filename string. If the
  // clipboard only has text we let React's default behaviour handle it.
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;

    const fromFiles = Array.from(dt.files ?? []);
    let picked: File[] = fromFiles;

    if (picked.length === 0 && dt.items && dt.items.length > 0) {
      const fileItems: File[] = [];
      for (let i = 0; i < dt.items.length; i++) {
        const it = dt.items[i];
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) fileItems.push(f);
        }
      }
      picked = fileItems;
    }

    // Office apps put a picture of the selection beside its text: cells
    // copied from Excel or a paragraph from Word arrived as a PNG, and the
    // text was dropped. Text wins over images-only. Plain text, not HTML: a
    // browser's "Copy image" carries just an `<img>` tag in text/html, and
    // pasting that into the textarea would insert nothing.
    if (
      dt.getData("text/plain").trim() &&
      picked.every((f) => f.type.startsWith("image/"))
    ) {
      return;
    }

    if (picked.length > 0) {
      e.preventDefault();
      ingest(picked);
    }
    // No files? Let the default paste flow handle plain-text content.
  };

  // Triggered by the right-click "Paste" menu item. Reads plain text from the
  // OS clipboard and inserts it at the textarea's caret (replacing any current
  // selection), mirroring how Ctrl+V would behave for text. File paste stays
  // on Ctrl+V — the Clipboard API's `read()` for arbitrary file types is
  // permission-gated and inconsistent across WebView builds, so we keep this
  // entry point text-only and let the keyboard path handle the rest.
  //
  // The right-click menu captures the selection range at open time and passes
  // it back here, because by the time the menu item fires the textarea has
  // lost focus and its `selectionStart` has collapsed.
  const pasteFromClipboard = async (sel?: { start: number; end: number }) => {
    let clip = "";
    try {
      clip = await readClipboardText();
    } catch {
      setError("Clipboard access was blocked.");
      return;
    }
    if (!clip) return;
    const el = textareaRef.current;
    const start = sel?.start ?? el?.selectionStart ?? text.length;
    const end = sel?.end ?? el?.selectionEnd ?? text.length;
    const next = text.slice(0, start) + clip + text.slice(end);
    setText(next);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const caret = start + clip.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const cutSelection = async (sel: { start: number; end: number }) => {
    if (sel.start === sel.end) return;
    const slice = text.slice(sel.start, sel.end);
    try {
      await navigator.clipboard.writeText(slice);
    } catch {
      setError("Clipboard access was blocked.");
      return;
    }
    const next = text.slice(0, sel.start) + text.slice(sel.end);
    setText(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(sel.start, sel.start);
    });
  };

  const copySelection = async (sel: { start: number; end: number }) => {
    if (sel.start === sel.end) return;
    try {
      await navigator.clipboard.writeText(text.slice(sel.start, sel.end));
    } catch {
      setError("Clipboard access was blocked.");
    }
  };

  const selectAll = () => {
    const el = textareaRef.current;
    if (!el || text.length === 0) return;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(0, text.length);
    });
  };

  // ------- Voice dictation (Web Speech API) -------------------------------
  //
  // Available in Chromium / WebView2 (Windows) as `SpeechRecognition`,
  // and in older Chromium / Safari as `webkitSpeechRecognition`. Memoised
  // so feature-detection only runs once per mount, and so the mic button
  // is hidden entirely on platforms that don't ship the API (currently
  // most Linux WebKit builds — there's no stable polyfill that doesn't
  // ship audio off-device, which would violate Loach's offline-first
  // guarantee).
  const SR = useMemo(
    () =>
      typeof window !== "undefined"
        ? window.SpeechRecognition ?? window.webkitSpeechRecognition
        : undefined,
    [],
  );
  // The audio can leave this computer, so not with Internet cutoff on, nor in
  // a window that was opened with it on, which can't reach the service.
  const cutoff = useSettingsStore((s) => s.internet_cutoff) || windowCutOff;
  const speechSupported = !!SR && !cutoff;

  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const [listening, setListening] = useState(false);
  // Anchor the dictation against the text that was already in the box when
  // the user pressed the mic. Each interim result is rendered as
  // `baseText + interim`; each final result is committed back into
  // `baseText`. `dictatedRef` is what the last result wrote: when the box
  // holds anything else by the next one, the user edited it meanwhile, and
  // that becomes the new base — writing `baseText + interim` regardless
  // erased whatever they typed while dictating.
  const baseTextRef = useRef("");
  const dictatedRef = useRef("");

  // Tear down recognition on unmount so we don't leave the mic hot.
  useEffect(
    () => () => {
      try {
        recognitionRef.current?.abort();
      } catch {
        /* no-op */
      }
    },
    [],
  );

  // Nor under Private Chat, which has no dictation of its own because the
  // audio can leave this computer.
  const privateChatOpen = usePrivateChatStore((s) => s.open);
  useEffect(() => {
    if (privateChatOpen || cutoff) recognitionRef.current?.abort();
  }, [privateChatOpen, cutoff]);

  const startDictation = () => {
    if (!SR || listening) return;
    setError(null);
    let recognition: SpeechRecognition;
    try {
      recognition = new SR();
    } catch {
      setError("Voice dictation isn't available on this device.");
      return;
    }
    recognition.lang = navigator.language || "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    baseTextRef.current = text;
    dictatedRef.current = text;

    const joinWithSpace = (a: string, b: string) =>
      a.length === 0 || /\s$/.test(a) || b.length === 0 ? a + b : `${a} ${b}`;

    // Stopped and started again, the old recogniser's last events come after
    // the new one's start: they turned the button off with the mic still on.
    const isCurrent = () => recognitionRef.current === recognition;

    recognition.onresult = (ev) => {
      if (!isCurrent()) return;
      if (textRef.current !== dictatedRef.current) {
        baseTextRef.current = textRef.current;
      }
      let interim = "";
      let appendedFinal = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const result = ev.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) {
          appendedFinal += transcript;
        } else {
          interim += transcript;
        }
      }
      if (appendedFinal) {
        baseTextRef.current = joinWithSpace(baseTextRef.current, appendedFinal);
      }
      const next = interim
        ? joinWithSpace(baseTextRef.current, interim)
        : baseTextRef.current;
      dictatedRef.current = next;
      // Ahead of the render, so a result landing before it isn't taken for
      // an edit.
      textRef.current = next;
      setText(next);
    };

    recognition.onerror = (ev) => {
      if (!isCurrent()) return;
      // `not-allowed` fires when the user denies the mic permission, and
      // `service-not-allowed` when the underlying network speech service
      // is unreachable (Chromium routes through Google's hosted ASR when
      // available; WebView2 falls back to the on-device engine).
      const code = ev.error;
      if (code === "no-speech" || code === "aborted") {
        // Benign — happens when the user stops without saying anything.
      } else if (code === "not-allowed" || code === "service-not-allowed") {
        setError(
          "Microphone access was blocked. Allow it in your system's privacy settings to dictate.",
        );
      } else {
        setError(`Dictation error: ${code}`);
      }
      setListening(false);
    };

    recognition.onend = () => {
      if (!isCurrent()) return;
      setListening(false);
      recognitionRef.current = null;
    };

    try {
      recognition.start();
      recognitionRef.current = recognition;
      setListening(true);
      // Keep focus in the textarea so the caret blinks where the words
      // will land — important affordance.
      textareaRef.current?.focus();
    } catch {
      setError("Couldn't start dictation. Try again.");
    }
  };

  const stopDictation = () => {
    try {
      recognitionRef.current?.stop();
    } catch {
      /* no-op */
    }
    setListening(false);
  };

  const filesPending = () => {
    const files = useDraftFiles.getState();
    return !!files.reading[draftKey]?.length || !!files.read[draftKey]?.length;
  };

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;

    // Slash-command path: parse + dispatch BEFORE the busy / send branches
    // so commands work even while another chat is streaming, and so they
    // don't get clobbered by the one-prompt-per-chat cap. Unknown commands
    // fall through to the normal send path so the user's literal text still
    // reaches the model (the "ignore unknown" rule).
    if (trimmed && isCommandInput(trimmed)) {
      // Its text stays in the box while it runs: a second Enter ran it
      // again (two fetches, two confirmations).
      if (runningCommand !== null) return;
      // `/delegate` sends the box's files: one still being read would be
      // left out, as below.
      const sendsFiles = parseInput(trimmed)?.name === "delegate";
      if (sendsFiles && filesPending()) return;
      const files = sendsFiles ? attachments : [];
      const insertSeq = useUIStore.getState().composerInsertSeq;
      const key = draftKey;
      setRunningCommand({ text, files });
      // Filed here too, not only by the effect: a command that leaves this
      // composer at once (`/space`, `/routine`) unmounts it in the same
      // render, and its text was back in the box on the way back.
      drafts.set(key, { text: "", attachments: attachments.filter((a) => !files.includes(a)) });
      const outcome = await dispatchCommand(trimmed, { confirm, attachments: files });
      setRunningCommand(null);
      if (outcome.kind === "handled") {
        // "Handled" covers the failed-command case too, and that's the
        // behaviour we want: reaching for a command is the signal recency
        // tracks, and a command that just errored is one you're likely to
        // retry. `passthrough` (unregistered text) is correctly excluded.
        const name = parseInput(trimmed)?.name;
        if (name) recordCommandUse(name);
        const result = outcome.result;
        // Clear the command once it's done, unless:
        // - it failed: its text stays, to be fixed and run again;
        // - it filled the composer itself (`/snippet` primes it with the
        //   snippet's text): clearing too wiped that before it ever showed;
        // - the box holds something else by now: anything typed while a slow
        //   one ran (`/fetch` can take 30 s) is the user's, not the command's.
        if (
          !(result.kind === "toast" && result.tone === "error") &&
          useUIStore.getState().composerInsertSeq === insertSeq &&
          draftKeyRef.current === key &&
          textRef.current === text
        ) {
          setText("");
        }
        if (sendsFiles) {
          if (result.kind === "noop") {
            setAttachments((curr) => curr.filter((a) => !files.includes(a)));
          } else if (!mountedRef.current) {
            // As a send that fails after leaving a Space's page.
            useUIStore.getState().primeComposer(text, files);
          } else if (draftKeyRef.current !== key) {
            drafts.set(key, { text, attachments: files });
          }
        }
        setError(null);
        setPaletteDismissed(false);
        if (result.kind === "toast") {
          useToastStore.getState().push({
            kind: result.tone === "error" ? "error" : "info",
            title: result.title,
            body: result.body,
          });
          setCommandResult(null);
        } else if (result.kind === "list") {
          setCommandResult(result);
        } else {
          setCommandResult(null);
        }
        return;
      }
      // Passthrough → fall through to send() with the literal text.
    }

    // Sending a real chat message clears any lingering command result so
    // it doesn't visually shadow the next assistant reply.
    setCommandResult(null);

    // Snapshot live store state so branching matches what sendUserMessage
    // will actually observe (the hook-bound selectors above could be a
    // render behind).
    const state = useChatStore.getState();
    // A Space's page sends to a chat it's about to create — nothing is busy.
    const activeId = useSpaceStore.getState().viewingSpaceId ? null : state.activeSessionId;
    const busyHere =
      !!activeId &&
      (state.streamingSessionId === activeId ||
        state.queue.some((t) => t.sessionId === activeId) ||
        isPreparingSend(activeId));

    // One-in-flight-per-chat cap: if this chat is already running, already
    // has a waiter, or is still preparing a send (resolving its sources can
    // take seconds), swallow the submit with the draft kept — the store
    // would drop it anyway. The send button is disabled while running or
    // queued too — this is belt-and-suspenders.
    if (busyHere) return;
    // A file still being read would be left out: wait for it, or for its ×.
    if (filesPending()) return;

    // Stop dictation before sending so the recogniser doesn't keep writing
    // into the now-empty textarea — and drop what it still delivers: `stop()`
    // hands over a last final result, which refilled the box with the
    // message just sent.
    if (listening) {
      if (recognitionRef.current) recognitionRef.current.onresult = null;
      stopDictation();
    }

    // Optimistic clear so the composer feels snappy. We snapshot what we're
    // sending so the catch branch can put it back — losing the user's draft
    // on a "No model selected" / network error is the worst kind of footgun.
    const sentText = trimmed;
    const sentAttachments = attachments;
    setText("");
    setAttachments([]);
    // Filed here, not by the effect: a send from a Space's page unmounts this
    // composer in this same render, before that could run, and the draft left
    // behind for the page mustn't be this message.
    drafts.set(draftKey, { text: "", attachments: [] });
    setError(null);

    try {
      // sendUserMessage decides internally whether to start immediately or
      // park in the global queue. If another chat is currently streaming,
      // this call will enqueue rather than run — the waiting banner in the
      // canvas tells the user that happened.
      await send(sentText, sentAttachments);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!mountedRef.current) {
        // Sent from a Space's page: `sendUserMessage` left the page, and so
        // this composer, before failing — its error line and state are gone.
        // Prime the composer on screen now (the new chat's) and say why.
        useUIStore.getState().primeComposer(sentText, sentAttachments);
        useToastStore.getState().push({
          kind: "error",
          title: "Couldn't send message",
          body: message,
        });
        return;
      }
      setError(message);
      // Restore the draft only if the user hasn't started a new one in the
      // meantime — failures are typically synchronous ("no model selected")
      // so this branch usually wins, but we don't want to clobber fresh
      // typing if the send took long enough to lose to.
      setText((curr) => (curr === "" ? sentText : curr));
      setAttachments((curr) => (curr.length === 0 ? sentAttachments : curr));
    }
  };

  // ------- Send/Stop morph -------------------------------------------------
  //
  // Single hit-target. The same circular button at bottom-right serves
  // three states:
  //
  //   - idle + has content → enabled "Send" (ArrowUp icon)
  //   - idle + empty       → disabled "Send"
  //   - this chat streaming → enabled "Stop" (square fill icon)
  //
  // The waiting-in-queue case still disables the button: that chat already
  // has a pending prompt, and the canvas's waiting banner exposes a
  // dedicated Cancel for the queued task.
  const onPrimaryClick = () => {
    if (streamingThisChat && composerSessionId) {
      void cancelForSession(composerSessionId);
      return;
    }
    void submit();
  };

  const primaryDisabled =
    !streamingThisChat &&
    ((!text.trim() && attachments.length === 0) || waitingHere || reading.length > 0);

  // Placeholder / disabled-title tracks the three states the user can be in:
  // busy-running, busy-waiting, or idle.
  let placeholder = "What's on your mind?";
  let disabledTitle: string | null = null;
  if (streamingThisChat) {
    placeholder = "Replying — press the Stop button to cancel and ask again…";
  } else if (waitingHere) {
    placeholder = "This chat is waiting in the queue…";
    disabledTitle =
      "This chat already has a prompt waiting. Cancel it or wait for it to run before sending another.";
  } else if (reading.length > 0) {
    disabledTitle = "You can send once the files are read";
  } else if (!text.trim() && attachments.length === 0) {
    disabledTitle = "Type a message to send";
  }

  const primaryAriaLabel = streamingThisChat
    ? "Stop generating"
    : "Send message";
  const primaryTitle = streamingThisChat
    ? "Stop generating"
    : (disabledTitle ?? "Send");

  return (
    <div
      data-docked-composer={!centered || undefined}
      className={cn(
        "relative",
        !fill && "px-4",
        centered ? "py-0" : "pb-5 pt-3",
      )}
    >
      <div className={cn("relative mx-auto w-full", !fill && "max-w-3xl")}>
        <ModelDownloadBanner />
        {composerSessionId && <PlanChecklist sessionId={composerSessionId} />}
        {commandResult && commandResult.kind === "list" && (
          <CommandResultPanel
            result={commandResult}
            onDismiss={() => setCommandResult(null)}
          />
        )}
        {(attachments.length > 0 || reading.length > 0 || preloadedSkills.length > 0 || activeTone || hasChatSources || chatSkills.length > 0) && (
          // Config chips first, then payload. The divider marks the lifetime
          // boundary — everything left of it survives the send, everything
          // right of it goes with the message. The agent has no chip: the
          // toolbar's agent picker names it.
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {activeTone && (
              <ToneChip
                tone={activeTone}
                source={toneSource}
                onRemove={clearTone}
              />
            )}
            {activeAgent &&
              preloadedSkills.map((name) => <SkillChip key={`agent:${name}`} name={name} agent={activeAgent.name} />)}
            {chatSkills.map((name) => (
              <SkillChip key={name} name={name} onRemove={() => removeSkill(name)} />
            ))}
            <ChatSourceChips sessionId={composerSessionId} spaceId={sourcesSpaceId} agentId={sourcesAgentId} />
            {(preloadedSkills.length > 0 || activeTone || hasChatSources || chatSkills.length > 0) &&
              (attachments.length > 0 || reading.length > 0) && <ChipDivider />}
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
        {agentOpen && (
          <AgentPalette
            entries={agentEntries}
            highlightIndex={agentIndex}
            onHighlightChange={setAgentIndex}
            onSelect={acceptAgent}
            listId={AGENT_LIST_ID}
          />
        )}
        {mentionOpen && (
          <MentionPalette
            entries={mentionEntries}
            highlightIndex={mentionIndex}
            onHighlightChange={setMentionIndex}
            onSelect={acceptMention}
            listId={MENTION_LIST_ID}
          />
        )}
        {paletteOpen && (
          <CommandPalette
            entries={paletteEntries}
            highlightIndex={paletteIndex}
            onHighlightChange={setPaletteIndex}
            onSelect={acceptPaletteEntry}
            listId={COMMAND_LIST_ID}
          />
        )}
        <div
          className={cn(
            "glass-prompt composer-ring relative flex flex-col rounded-[28px] px-4 py-3 transition-all",
            dragging && "drop-zone-target",
          )}
          data-sending={sendingHere || undefined}
        >
          {/* Drag hint — rendered only while the user is dragging files.
              Sits over the textarea row with `pointer-events-none` so the
              window-level `drop` handler still sees the event. Colors are
              theme-aware: deep orange on light (contrasts white glass),
              pale orange on dark (contrasts dark glass). */}
          {dragging && (
            <div className="drop-zone-hint pointer-events-none absolute inset-0 flex items-center justify-center gap-2 rounded-[28px] text-sm font-semibold text-orange-700 dark:text-orange-100">
              <FileUp className="h-4 w-4" strokeWidth={2.25} />
              <span>Drop files here to attach</span>
            </div>
          )}

          {/* The chat's folder, named inside the bar right above the text
              it scopes. Clearing it waits for a running reply to end — see
              WorkspaceNotice's `locked`. */}
          {workspaceRoot && composerSessionId && (
            <WorkspaceNotice
              root={workspaceRoot}
              toolsEnabled={workspaceToolsEnabled}
              // With the switch off the backend sends no instructions either.
              instructions={workspaceToolsEnabled ? workspaceInstructions : null}
              locked={streamingThisChat}
              hidden={dragging}
              onOpen={() => void openWorkspace()}
              onRemove={() => void removeWorkspace()}
            />
          )}

          <Textarea
            ref={textareaRef}
            // Where the chat finder hands focus back when it closes.
            data-composer=""
            // Not left to the placeholder: it is the only thing naming this
            // control, and it swaps to "Replying — press the Stop button…"
            // mid-stream, so the composer's accessible name would change
            // under the user. A fixed label keeps it stable; the placeholder
            // stays as the visible status hint.
            aria-label="Message"
            // The open palette and its highlighted entry, for screen
            // readers: arrowing through it said nothing. The caret stays
            // here, so the entry is named through the textbox.
            aria-autocomplete={paletteOpen || mentionOpen || agentOpen ? "list" : undefined}
            aria-controls={
              paletteOpen
                ? COMMAND_LIST_ID
                : mentionOpen
                  ? MENTION_LIST_ID
                  : agentOpen
                    ? AGENT_LIST_ID
                    : undefined
            }
            aria-activedescendant={
              paletteOpen
                ? `${COMMAND_LIST_ID}-${paletteIndex}`
                : mentionOpen
                  ? `${MENTION_LIST_ID}-${mentionIndex}`
                  : agentOpen
                    ? `${AGENT_LIST_ID}-${agentIndex}`
                    : undefined
            }
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              if (composerSessionId) void warmModelForTyping(composerSessionId, hasImage);
              useMcpStore.getState().warmTools();
            }}
            // A click in the box, not its focus: opening a chat focuses it,
            // and looking through old chats would load each one's model.
            onPointerDown={() => {
              if (composerSessionId) void warmModelForTyping(composerSessionId, hasImage);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={(e) => {
              // keyCode 229 too: WebKit (macOS, Linux) fires the Enter that
              // confirms an IME candidate after `compositionend`, so
              // `isComposing` is already false and the message would send.
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (mentionOpen && mention) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % mentionEntries.length);
                  setMentionNavigated(true);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIndex((i) => (i - 1 + mentionEntries.length) % mentionEntries.length);
                  setMentionNavigated(true);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && mentionNavigated)) {
                  e.preventDefault();
                  const entry = mentionEntries[mentionIndex];
                  if (entry) acceptMention(entry);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMentionDismissedAt(mention.start);
                  return;
                }
              }
              // The `@` list, by the `#` list's rules: Enter picks only once
              // the arrows have moved, so a message ending in `@name` sends.
              if (agentOpen && agentMention) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setAgentIndex((i) => (i + 1) % agentEntries.length);
                  setAgentNavigated(true);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAgentIndex((i) => (i - 1 + agentEntries.length) % agentEntries.length);
                  setAgentNavigated(true);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && agentNavigated)) {
                  e.preventDefault();
                  const entry = agentEntries[agentIndex];
                  if (entry) acceptAgent(entry);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setAgentDismissedAt(agentMention.start);
                  return;
                }
              }
              // Palette navigation. Order matters: Tab/Enter accept the
              // highlighted entry into the textarea (no message send);
              // Enter without an open palette still sends, so unknown
              // commands fall through to submit() and the "ignore
              // unknown" rule kicks in inside there.
              if (paletteOpen) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setPaletteIndex((i) => (i + 1) % paletteEntries.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setPaletteIndex(
                    (i) => (i - 1 + paletteEntries.length) % paletteEntries.length,
                  );
                  return;
                }
                // Tab always autocompletes the highlighted entry. Enter only
                // autocompletes when doing so would change the text — i.e. it
                // completes a partial command (`/he` → `/help`) or steps into
                // a subcommand. Once the typed text already equals the entry
                // (a complete command such as `/new`), Enter falls through to
                // `submit()` so the command actually dispatches. Without that
                // fall-through, fully-typed no-arg commands could never run:
                // every Enter re-selected the same text and never reached
                // `submit()`. Shift+Enter still inserts a newline (handled
                // by the Enter branch below, which leaves Shift+Enter alone).
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  const entry = paletteEntries[paletteIndex];
                  if (e.key === "Tab" || (entry && entry.insertText !== text)) {
                    e.preventDefault();
                    if (entry) acceptPaletteEntry(entry);
                    return;
                  }
                  // Enter on an already-complete command → fall through.
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setPaletteDismissed(true);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            onPaste={(e) => void onPaste(e)}
            onContextMenu={(e) => {
              // Opened from the keyboard (the Menu key, Shift+F10), the
              // native menu stays: this one is for the mouse — its items
              // act on mousedown, and nothing moves focus into it.
              if (e.button !== 2) return;
              e.preventDefault();
              e.stopPropagation();
              const el = textareaRef.current;
              setCtxMenu({
                x: e.clientX,
                y: e.clientY,
                selStart: el?.selectionStart ?? 0,
                selEnd: el?.selectionEnd ?? 0,
              });
            }}
            placeholder={placeholder}
            className={cn(
              "min-h-[28px] max-h-[220px] resize-none border-none bg-transparent backdrop-blur-none px-1 py-1.5 text-md leading-relaxed text-foreground placeholder:text-foreground/65 shadow-none ring-0 outline-none focus-visible:ring-0 focus-visible:border-none focus-visible:outline-none focus-visible:bg-transparent rounded-none scrollbar-hidden transition-opacity",
              dragging && "opacity-0",
            )}
            rows={1}
          />

          {/* The toolbar under the text: what shapes the chat on the left,
              speak / send on the right. No rule between it and the text —
              the bar reads as one surface. Faded with the text while files
              are dragged in, so the drop hint has the bar to itself. */}
          <div
            className={cn(
              "-mx-1 mt-1 flex items-center gap-1 transition-opacity",
              dragging && "opacity-0",
            )}
          >
            {/* Composer "+" menu. Two ways to bring material into a chat, and
                they are not variants of each other: "Attach files" copies the
                contents into this one message, while "Work in directory"
                grants the model tools over a folder for the rest of the chat.
                The labels lean on that difference — picking the wrong one
                silently does something quite unlike what was intended. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Add files, Library sources or a directory"
                  title="Add files, Library sources or a directory"
                  className="h-7 w-7 rounded-full text-foreground/65 hover:bg-foreground/10 hover:text-foreground [&_svg]:size-3.5"
                >
                  <Plus />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-[248px]">
                <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
                  <FileUp className="mr-2 h-4 w-4" />
                  Attach files
                </DropdownMenuItem>
                {/* Changing the folder waits for a running reply to end: that
                    turn keeps the folder it started with (see WorkspaceNotice's
                    `locked`). Adding a first one mid-turn is harmless — it
                    simply applies from the next turn. */}
                <DropdownMenuItem
                  onSelect={() => void chooseWorkspace()}
                  disabled={!!workspaceBlockedReason || pickingWorkspace}
                >
                  <FolderOpen className="mr-2 h-4 w-4" />
                  <div className="min-w-0">
                    <div>{workspaceRoot ? "Change directory" : "Work in directory"}</div>
                    {workspaceBlockedReason && (
                      <p className="text-xs text-foreground/50">{workspaceBlockedReason}</p>
                    )}
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setLibraryPickerOpen(true)}>
                  <Library className="mr-2 h-4 w-4" />
                  Add from Library
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="*/*"
              className="hidden"
              onChange={onPick}
            />
            <AgentSelector
              activeId={activeAgent?.id ?? null}
              fromSpace={agentFromSpace}
              onPick={applyAgent}
            />
            <ThinkToggle sessionId={composerSessionId} />

            <div className="flex-1" />

            {/* Voice dictation — hidden entirely when the platform doesn't
                expose the Web Speech API (most Linux WebKit builds), or with
                Internet cutoff on. Sits
                immediately to the left of the primary send button so the
                two related actions (speak / send) are co-located on the
                right edge of the composer, mirroring the placement used by
                ChatGPT, Claude, and Gemini. When recording, the icon
                pulses and the button background tints rose to make the
                live state unmissable. */}
            {speechSupported && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={listening ? stopDictation : startDictation}
                aria-label={listening ? "Stop voice dictation" : "Start voice dictation"}
                aria-pressed={listening}
                title={listening ? "Stop dictation" : "Voice dictation"}
                className={cn(
                  "relative h-7 w-7 rounded-full transition-colors [&_svg]:size-3.5",
                  listening
                    ? "bg-rose-500/15 text-rose-700 hover:bg-rose-500/25 hover:text-rose-800 dark:text-rose-300 dark:hover:text-rose-200"
                    : "text-foreground/65 hover:bg-foreground/10 hover:text-foreground",
                )}
              >
                <Mic
                  className={cn(
                    "transition-transform",
                    listening && "animate-pulse",
                  )}
                />
                {listening && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-rose-500/40 ring-offset-0 animate-pulse"
                  />
                )}
              </Button>
            )}

            <PrimaryButton
              streaming={streamingThisChat}
              disabled={primaryDisabled}
              ariaLabel={primaryAriaLabel}
              title={primaryTitle}
              onClick={onPrimaryClick}
            />
          </div>

        </div>
        {error && (
          <p className="mt-2 text-xs text-rose-700 dark:text-rose-300">{error}</p>
        )}
        {!centered && <ContextUsageBar />}
      </div>
      <LibraryPicker
        open={libraryPickerOpen}
        onOpenChange={setLibraryPickerOpen}
        title="Add from Library"
        description="Attach datasets, texts, files and links to this chat. They're used on every message until you remove them."
        confirmLabel="Add to chat"
        linkedItemIds={chatSources.chips.filter((c) => c.kind === "item").map((c) => c.id)}
        linkedDatasetIds={chatSources.chips.filter((c) => c.kind === "dataset").map((c) => c.id)}
        numCtx={chatNumCtx(
          composerSessionId ? activeSession?.params_json : activeAgent?.params_json,
          sourcesSpace?.default_params_json,
          composerModelCtx,
        )}
        spaceId={sourcesSpaceId}
        agentId={sourcesAgentId}
        mode={
          composerSessionId && activeSession
            ? chatRetrievalMode(activeSession, sourcesSpace?.retrieval_mode)
            : (sourcesSpace?.retrieval_mode ?? "auto")
        }
        onConfirm={attachFromLibrary}
      />
      {ctxMenu && (
        <TextareaContextMenu
          ref={ctxMenuRef}
          x={ctxMenu.x}
          y={ctxMenu.y}
          hasSelection={ctxMenu.selStart !== ctxMenu.selEnd}
          hasText={text.length > 0}
          onCut={() => {
            setCtxMenu(null);
            void cutSelection({ start: ctxMenu.selStart, end: ctxMenu.selEnd });
          }}
          onCopy={() => {
            setCtxMenu(null);
            void copySelection({ start: ctxMenu.selStart, end: ctxMenu.selEnd });
          }}
          onPaste={() => {
            setCtxMenu(null);
            void pasteFromClipboard({ start: ctxMenu.selStart, end: ctxMenu.selEnd });
          }}
          onSelectAll={() => {
            setCtxMenu(null);
            selectAll();
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PrimaryButton — Send/Stop morph
//
// One circular button. Two stacked icons cross-fade with a gentle
// scale + rotate so the swap reads as a *transform* rather than a flicker.
// While streaming, a soft halo pulses outside the button so the morphed
// state is visible at a glance even from across the canvas. Visual style
// stays on the same warm gradient — semantics are carried by the icon and
// the halo, not by a colour shift, which keeps the composer's colour
// language consistent.
// ---------------------------------------------------------------------------

interface PrimaryButtonProps {
  streaming: boolean;
  disabled: boolean;
  ariaLabel: string;
  title: string;
  onClick: () => void;
}

function PrimaryButton({
  streaming,
  disabled,
  ariaLabel,
  title,
  onClick,
}: PrimaryButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      title={title}
      className={cn(
        "relative h-10 w-10 shrink-0 rounded-full",
        // Send button picks up the theme accent via `--primary` / `--primary-glow`,
        // so it flips orange (Aurora) ↔ azure (Solid) automatically.
        "bg-primary text-primary-foreground",
        "shadow-[0_6px_24px_-4px_rgb(var(--primary-glow)/0.75)]",
        "transition-all duration-200",
        "hover:bg-primary/90 hover:shadow-[0_8px_28px_-4px_rgb(var(--primary-glow)/0.90)]",
        // Plainly off: a dimmed orange still read as a button to press.
        "disabled:bg-foreground/10 disabled:text-foreground/40 disabled:shadow-none disabled:cursor-not-allowed",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
      )}
    >
      {/* Crossfading icon stack. Both icons live on top of each other in
          a fixed 20×20 grid cell; the transform-based fade keeps the
          centre stable so the morph reads as a single object changing
          shape, not two icons swapping places. */}
      <span className="relative grid h-5 w-5 place-items-center mx-auto">
        <ArrowUp
          aria-hidden
          strokeWidth={2.5}
          className={cn(
            "absolute h-5 w-5 transition-all duration-200 ease-out",
            streaming
              ? "scale-50 rotate-90 opacity-0"
              : "scale-100 rotate-0 opacity-100",
          )}
        />
        <Square
          aria-hidden
          className={cn(
            "absolute h-3 w-3 fill-current transition-all duration-200 ease-out",
            streaming
              ? "scale-100 rotate-0 opacity-100"
              : "scale-50 -rotate-90 opacity-0",
          )}
        />
      </span>

      {/* Streaming indicator — a calm 1 px breathing ring inside the
          button outline. The earlier `animate-ping` (radar pulse,
          175 % scale) read as too attention-grabbing for a "we're
          working in the background" cue once the stop icon was already
          visible. The icon swap carries the primary signal; this halo
          is the supporting hint. Pointer-events off so it never eats
          the click. */}
      {streaming && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-white/40 animate-pulse-soft"
        />
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// TextareaContextMenu — Cut / Copy / Paste / Select All
//
// Cursor-positioned menu shown on right-click in the prompt textarea. Cut and
// Copy disable when there is no selection at the moment the menu opened (the
// caller snapshots the textarea's `selectionStart` / `selectionEnd` because
// opening the menu would otherwise blur the textarea and collapse the range).
// Paste stays enabled unconditionally — checking the clipboard requires an
// async `readText()` and a permission round-trip, so an enabled item that
// no-ops on empty clipboards is friendlier than a flicker of disabled state.
// The key hints use the platform's modifier (⌘ on macOS), like the rest of
// the app's shortcut labels.
// ---------------------------------------------------------------------------

interface TextareaContextMenuProps {
  x: number;
  y: number;
  hasSelection: boolean;
  hasText: boolean;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
}

const TextareaContextMenu = React.forwardRef<HTMLDivElement, TextareaContextMenuProps>(
  function TextareaContextMenu(
    { x, y, hasSelection, hasText, onCut, onCopy, onPaste, onSelectAll },
    ref,
  ) {
    // Render off-screen first, then measure and clamp/flip so the menu
    // never spills past the viewport edges (most commonly the bottom edge,
    // since the composer lives near the bottom of the window).
    const innerRef = useRef<HTMLDivElement>(null);
    React.useImperativeHandle(ref, () => innerRef.current as HTMLDivElement);
    const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
    React.useLayoutEffect(() => {
      const el = innerRef.current;
      if (!el) return;
      const { offsetWidth: w, offsetHeight: h } = el;
      const margin = 8;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = x;
      let top = y;
      if (left + w > vw - margin) left = Math.max(margin, vw - margin - w);
      if (top + h > vh - margin) top = Math.max(margin, y - h);
      setPos({ left, top });
    }, [x, y]);
    return (
      <div
        ref={innerRef}
        role="menu"
        style={
          pos
            ? { left: pos.left, top: pos.top }
            : { left: 0, top: 0, visibility: "hidden" }
        }
        className="glass-popup fixed z-50 min-w-[200px] overflow-hidden rounded-md border border-foreground/10 bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl"
      >
        <CtxItem
          icon={<Scissors className="h-4 w-4" />}
          label="Cut"
          shortcut={formatShortcut({ mod: true, keys: ["x"] })}
          disabled={!hasSelection}
          onSelect={onCut}
        />
        <CtxItem
          icon={<ClipboardCopy className="h-4 w-4" />}
          label="Copy"
          shortcut={formatShortcut({ mod: true, keys: ["c"] })}
          disabled={!hasSelection}
          onSelect={onCopy}
        />
        <CtxItem
          icon={<ClipboardPaste className="h-4 w-4" />}
          label="Paste"
          shortcut={formatShortcut({ mod: true, keys: ["v"] })}
          onSelect={onPaste}
        />
        <div className="my-1 h-px bg-foreground/10" />
        <CtxItem
          icon={<TextCursorInput className="h-4 w-4" />}
          label="Select All"
          shortcut={formatShortcut({ mod: true, keys: ["a"] })}
          disabled={!hasText}
          onSelect={onSelectAll}
        />
      </div>
    );
  },
);

function CtxItem({
  icon,
  label,
  shortcut,
  disabled,
  onSelect,
}: {
  icon: React.ReactNode;
  label: string;
  shortcut: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      // mousedown rather than click so the action runs before the global
      // dismiss listener (also bound to mousedown) tears the menu down.
      onMouseDown={(e) => {
        if (disabled) return;
        e.preventDefault();
        onSelect();
      }}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-sm px-3 py-2 text-left text-sm transition-colors",
        disabled
          ? "cursor-default text-foreground/35"
          : "text-foreground/85 hover:bg-foreground/10 hover:text-foreground",
      )}
    >
      <span className={cn("shrink-0", disabled ? "text-foreground/30" : "text-foreground/60")}>
        {icon}
      </span>
      <span className="flex-1">{label}</span>
      <span className={cn("text-xs tabular-nums", disabled ? "text-foreground/30" : "text-foreground/45")}>
        {shortcut}
      </span>
    </button>
  );
}
