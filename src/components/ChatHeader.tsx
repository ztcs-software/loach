import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { deleteChatConfirm } from "@/lib/confirmations";
import { logger } from "@/lib/logger";
import { goToSection } from "@/lib/navigation";
import {
  Archive,
  ArchiveRestore,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  ClipboardPaste,
  Copy,
  FileText,
  GitFork,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Search,
  Sliders,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChatLabelSubmenu } from "@/components/ChatLabelMenu";
import { ChatSpaceSubmenu } from "@/components/ChatSpaceMenu";
import { useConfirm } from "@/components/ConfirmDialog";
import { isPreparingSend, MAX_TITLE_LENGTH, useChatStore } from "@/stores/chatStore";
import { useToastStore } from "@/stores/toastStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useRoutineStore } from "@/stores/routineStore";
import { useUIStore } from "@/stores/uiStore";
import { emptyConnectionLabel, useProviderModels } from "@/lib/useProviderModels";
import { ollamaBaseUrl, pickerLabel, useProvidersStore } from "@/stores/providersStore";
import { cn } from "@/lib/utils";
import { exportSession, ollamaStart } from "@/lib/tauri";
import { EyeOff, Layers } from "lucide-react";
import { parseImportContext, type ParsedImport } from "@/lib/importContext";
import type { ModelInfo, ProviderId, Session } from "@/types";

export function ChatHeader({ session }: { session: Session | undefined }) {
  const { confirm } = useConfirm();
  const setSessionModel = useChatStore((s) => s.setSessionModel);
  const importMessages = useChatStore((s) => s.importMessages);
  const streamingHere = useChatStore(
    (s) => !!s.activeSessionId && s.streamingSessionId === s.activeSessionId,
  );
  const exportCompactedContext = useChatStore((s) => s.exportCompactedContext);
  // Single-chat actions piped through chatStore. We deliberately don't keep
  // local mirrors of these — the store re-renders ChatHeader's `session`
  // prop when state flips, so labels (Pin/Unpin, Move/Restore) stay
  // truthful without our help.
  const renameSession = useChatStore((s) => s.rename);
  const pinSession = useChatStore((s) => s.pin);
  const setChatLabel = useChatStore((s) => s.setLabel);
  const archiveSession = useChatStore((s) => s.archive);
  const removeSession = useChatStore((s) => s.remove);
  const forkChat = useChatStore((s) => s.fork);
  const selectSession = useChatStore((s) => s.selectSession);
  // Subscribe to the source chat's title separately so the "Forked from X"
  // badge stays truthful when the source is renamed. Falls back to null
  // when the source no longer exists (deleted, or never loaded), in which
  // case we hide the badge entirely.
  const forkedFromTitle = useChatStore((s) => {
    const srcId = session?.forked_from_session_id;
    if (!srcId) return null;
    return s.sessions.find((x) => x.id === srcId)?.title ?? null;
  });
  const toggleParams = useUIStore((s) => s.toggleParams);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  const openSettingsTab = useUIStore((s) => s.openSettingsTab);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const { groups, loading, refresh } = useProviderModels();
  const providerLabel = useProvidersStore((s) => pickerLabel(session?.provider, s.connections));

  /** Controlled open state for the model picker. Mostly self-driven, but the
   *  onboarding-finish path sets a `pendingOpenModelPicker` flag on uiStore so
   *  the first thing a freshly-onboarded user sees is the model dropdown
   *  already expanded. */
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const pendingOpenModelPicker = useUIStore((s) => s.pendingOpenModelPicker);
  const consumePendingOpenModelPicker = useUIStore(
    (s) => s.consumePendingOpenModelPicker,
  );
  const pendingOpenExport = useUIStore((s) => s.pendingOpenExport);
  const consumePendingOpenExport = useUIStore(
    (s) => s.consumePendingOpenExport,
  );
  const pendingOpenImport = useUIStore((s) => s.pendingOpenImport);
  const consumePendingOpenImport = useUIStore(
    (s) => s.consumePendingOpenImport,
  );
  useEffect(() => {
    if (!pendingOpenModelPicker) return;
    if (!session) return;
    consumePendingOpenModelPicker();
    setModelMenuOpen(true);
  }, [pendingOpenModelPicker, session, consumePendingOpenModelPicker]);

  /** Export-context dialog state. The dialog offers two views via `exportMode`:
   *  the verbatim "full" export (fetched from Rust) and a "compacted" export
   *  that summarizes older messages first. Each view's text is cached
   *  separately so toggling back and forth doesn't re-fetch (and, for
   *  compacted, doesn't re-run the model). A null cache entry means that view
   *  is still loading; `exportError` surfaces any failure inline. */
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMode, setExportMode] = useState<"full" | "compacted">("full");
  const [fullText, setFullText] = useState<string | null>(null);
  // Keyed by chat: a compaction is a model round-trip that can outlive the
  // dialog, and its result used to land in — and stay cached for — whichever
  // chat's export was open by the time it finished.
  const [compacted, setCompacted] = useState<{ sessionId: string; text: string } | null>(
    null,
  );
  const compactedText =
    compacted && compacted.sessionId === session?.id ? compacted.text : null;
  const currentSessionId = useRef(session?.id);
  currentSessionId.current = session?.id;
  const [exportError, setExportError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const exportText = exportMode === "full" ? fullText : compactedText;
  /** The chat whose compacted export is being made: Compact switched off and
   *  on again while it ran started a second model run. */
  const compactingFor = useRef<string | null>(null);

  /** Marks the "Search in chat" path so we can skip Radix's
   *  `onCloseAutoFocus` for that one menu item. Without this, Radix
   *  restores keyboard focus to the trigger button after the menu closes,
   *  which steals focus from the search overlay's input that the
   *  ChatCanvas useEffect just placed there. Set right before dispatching
   *  the open event; consumed (and reset) by the auto-focus handler. */
  const skipMenuRefocus = useRef(false);

  /** Rename-chat dialog state. Local-only — committed to the store on Save
   *  so the user can back out of an in-progress edit by hitting Cancel /
   *  Esc without bumping the persisted title. */
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");

  /** Import-context dialog state. The textarea binds straight to `importText`;
   *  format detection runs on every keystroke via `parseImportContext` so the
   *  preview line below the textarea always reflects what an Import click
   *  would actually do. `importBusy` blocks the button while the per-message
   *  appendMessage round-trips are in flight. */
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  /** When on, the imported batch is folded out of the transcript (rendered as
   *  a single collapsed card) instead of shown inline as messages. Either way
   *  the content reaches the model — this only governs how it's displayed. */
  const [importHidden, setImportHidden] = useState(false);
  const importPreview: ParsedImport = useMemo(
    () => parseImportContext(importText),
    [importText],
  );

  // ChatCanvas listens for `loach:open-chat-search` and toggles its
  // top-bar finder overlay. Mirrors the global Cmd-K palette wiring —
  // event-driven so we don't need a ref or a shared store flag.
  //
  // Setting `skipMenuRefocus` before dispatch tells the DropdownMenu's
  // onCloseAutoFocus handler (below) to skip Radix's default behaviour of
  // returning focus to the trigger button. Without that flip, Radix
  // would steal the focus we're about to place on the search input.
  const openChatSearch = () => {
    if (!session) return;
    skipMenuRefocus.current = true;
    window.dispatchEvent(new CustomEvent("loach:open-chat-search"));
  };

  const togglePin = () => {
    if (!session) return;
    void pinSession(session.id, !session.pinned_at);
  };

  const startRename = () => {
    if (!session) return;
    setRenameDraft(session.title);
    setRenameOpen(true);
  };

  const commitRename = () => {
    if (!session) return;
    const next = renameDraft.trim();
    if (!next || next === session.title) {
      setRenameOpen(false);
      return;
    }
    void renameSession(session.id, next);
    setRenameOpen(false);
  };

  const toggleArchive = () => {
    if (!session) return;
    void archiveSession(session.id, session.archived_at == null);
  };

  const handleFork = async () => {
    if (!session) return;
    // The fork copies what's on disk, and a reply's row stays empty until its
    // stream finishes — so a fork taken mid-reply (or as a send starts one)
    // got an empty answer. The menu item is disabled while streaming; this
    // covers the send that's still being prepared, which isn't reactive.
    if (isPreparingSend(session.id)) return;
    try {
      await forkChat(session.id);
    } catch (e) {
      logger.warn("fork chat failed", e);
    }
  };

  // The routine a run's chat came from: its name once the list has loaded,
  // which a chat opened before the Routines page needs asking for.
  const routineId = session?.routine_id ?? null;
  const routine = useRoutineStore((s) => (routineId ? s.routines.find((r) => r.id === routineId) ?? null : null));
  useEffect(() => {
    if (routineId && !useRoutineStore.getState().loaded) {
      void useRoutineStore.getState().load().catch((e) => logger.warn("couldn't list the routines", e));
    }
  }, [routineId]);
  const openRoutine = () => {
    goToSection("routines");
    if (routine) useRoutineStore.getState().openEditor({ routine, tab: "runs" });
  };

  const openSourceChat = () => {
    if (!session?.forked_from_session_id) return;
    void selectSession(session.forked_from_session_id);
  };

  const handleDelete = async () => {
    if (!session) return;
    const ok = await confirm(deleteChatConfirm(session.title));
    if (ok) void removeSession(session.id);
  };

  const openExport = async () => {
    if (!session) return;
    setExportOpen(true);
    setExportMode("full");
    setFullText(null);
    setCompacted(null);
    setExportError(null);
    setCopied(false);
    try {
      const md = await exportSession(session.id, "md");
      setFullText(md);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    }
  };

  // `/export` can't reach this dialog's local state, so it flips a uiStore
  // flag that we consume here — opening the same dialog the menu item does.
  useEffect(() => {
    if (!pendingOpenExport || !session) return;
    consumePendingOpenExport();
    void openExport();
    // openExport is recreated each render; deps kept minimal for this one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpenExport, session]);

  const showFull = () => {
    setExportMode("full");
    setExportError(null);
    setCopied(false);
  };

  const showCompacted = async () => {
    setExportMode("compacted");
    setExportError(null);
    setCopied(false);
    // Already summarized once this dialog session — reuse the cached text
    // rather than spending another model round-trip.
    if (compactedText !== null || !session) return;
    const sessionId = session.id;
    if (compactingFor.current === sessionId) return;
    compactingFor.current = sessionId;
    try {
      const md = await exportCompactedContext(sessionId);
      if (currentSessionId.current !== sessionId) return;
      setCompacted({ sessionId, text: md });
    } catch (e) {
      if (currentSessionId.current !== sessionId) return;
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      if (compactingFor.current === sessionId) compactingFor.current = null;
    }
  };

  const openImport = () => {
    if (!session) return;
    setImportOpen(true);
    setImportText("");
    setImportError(null);
    setImportHidden(false);
  };

  // `/import` counterpart of the `/export` one-shot above.
  useEffect(() => {
    if (!pendingOpenImport || !session) return;
    consumePendingOpenImport();
    openImport();
    // openImport is recreated each render; deps kept minimal for this one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpenImport, session]);

  const doImport = async () => {
    if (!session) return;
    if (importPreview.messages.length === 0) {
      setImportError(
        "Nothing to import — paste an exported chat (JSON or Markdown) or any text to add as a user message.",
      );
      return;
    }
    setImportBusy(true);
    setImportError(null);
    try {
      await importMessages(session.id, importPreview.messages, importHidden);
      setImportOpen(false);
      setImportText("");
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setImportBusy(false);
    }
  };

  const copyExport = async () => {
    if (!exportText) return;
    try {
      await navigator.clipboard.writeText(exportText);
      setCopied(true);
      // Snap back to the default "Copy" label after a short beat so the user
      // can copy again if needed without reopening the dialog.
      window.setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      // Don't swallow it. The message kebab's `writeClipboard` was built to
      // toast on exactly this failure — "the user pressed Copy, nothing
      // happened, no feedback" — and this dialog quietly reintroduced the
      // pattern that fix removed.
      logger.warn("clipboard write failed", e);
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't copy",
        body: "Clipboard isn't available in this window.",
      });
    }
  };

  /** Launch a local Ollama from the picker. Independent of the
   *  `ollama_auto_launch` setting — that one only governs whether we do this
   *  unprompted at startup. `ollamaStart` resolves once the server actually
   *  answers, so by the time we re-`refresh()` the model list is there.
   *  Failures (no Ollama installed, remote base URL) land inline under the
   *  button rather than in a toast, since the menu is already open and open
   *  menus swallow the toast's z-order anyway. */
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const startOllama = async () => {
    setStarting(true);
    setStartError(null);
    try {
      await ollamaStart(ollamaBaseUrl());
      // The pickers and the Models panel share one catalog: this clears the
      // "Ollama unreachable" from before the launch for all of them.
      await refresh();
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  // `session.provider` is the connection's id.
  const currentLabel = session
    ? `${session.model || "(no model)"} · ${providerLabel}`
    : "Select a chat";

  const select = (provider: ProviderId, model: string) => {
    if (!session) return;
    setSessionModel(session.id, provider, model);
  };
  const modelItem = (provider: ProviderId, m: ModelInfo) => {
    const current = session?.provider === provider && session.model === m.id;
    return (
      <DropdownMenuItem
        key={`${provider}:${m.id}`}
        aria-current={current || undefined}
        onSelect={() => select(provider, m.id)}
        className="justify-between gap-3"
      >
        <span className="truncate">{m.label}</span>
        {current && <Check className="h-3.5 w-3.5 shrink-0" />}
      </DropdownMenuItem>
    );
  };

  const spaceName = useSpaceStore((s) => {
    if (!session?.space_id) return null;
    return s.spaces.find((sp) => sp.id === session.space_id)?.name ?? null;
  });

  const navigateToSpace = () => {
    if (!session?.space_id) return;
    setSidebarTab("spaces");
    setViewingSpace(session.space_id);
  };

  return (
    <div className="flex h-12 items-center justify-between gap-3 px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {session?.archived_at != null && (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-xs font-medium text-foreground/60">
            <Archive className="h-3 w-3" />
            Archived
          </span>
        )}
        {session?.forked_from_session_id && forkedFromTitle && (
          <button
            type="button"
            onClick={openSourceChat}
            title={`Open source chat "${forkedFromTitle}"`}
            className="flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-xs font-medium text-foreground/60 hover:bg-foreground/10 hover:text-foreground"
          >
            <GitFork className="h-3 w-3" />
            <span className="max-w-[140px] truncate">
              Forked from {forkedFromTitle}
            </span>
          </button>
        )}
        {routineId && (
          <button
            type="button"
            onClick={openRoutine}
            title={routine ? `A run of the routine "${routine.name}". Open its runs` : "A routine's run. Open Routines"}
            className="flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 py-0.5 text-xs font-medium text-foreground/60 hover:bg-foreground/10 hover:text-foreground"
          >
            <CalendarClock className="h-3 w-3" />
            <span className="max-w-[140px] truncate">{routine?.name ?? "Routine"}</span>
          </button>
        )}
        {session ? (
          <div className="flex min-w-0 items-center gap-1.5 text-sm">
            {spaceName && (
              <>
                <button
                  type="button"
                  onClick={navigateToSpace}
                  title={`Open Space "${spaceName}"`}
                  className="flex min-w-0 max-w-[180px] shrink items-center gap-1 rounded-md px-1.5 py-0.5 text-foreground/60 hover:bg-foreground/10 hover:text-foreground"
                >
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{spaceName}</span>
                </button>
                {/* Same chevron as the Space and dataset pages' breadcrumbs. */}
                <ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-foreground/35" />
              </>
            )}
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground/85">
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-foreground/55" />
              <span className="truncate">{session.title || "Untitled"}</span>
            </span>
          </div>
        ) : (
          <span className="text-sm text-foreground/60">Select a chat</span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <DropdownMenu open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
          <DropdownMenuTrigger asChild disabled={!session}>
            <Button
              variant="ghost"
              className={cn(
                "h-8 max-w-[280px] rounded-full border border-foreground/15 text-foreground/80 hover:border-foreground/25 hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              <span className="truncate">{currentLabel}</span>
              <ChevronDown className="h-4 w-4 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[280px]">
            <div className="flex items-center justify-between px-2 py-1.5">
              <DropdownMenuLabel className="p-0">Models</DropdownMenuLabel>
              {/* An item, not a bare button: the menu moves focus only between
                  its items and swallows Tab, so a button was mouse-only.
                  Kept open on select, as the button kept it. */}
              <DropdownMenuItem
                className="rounded p-1"
                onSelect={(e) => {
                  e.preventDefault();
                  refresh();
                }}
                aria-label="Refresh models"
              >
                <RefreshCw className={loading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
              </DropdownMenuItem>
            </div>
            {groups.map((g) =>
              g.connection.kind === "ollama" ? (
                <Fragment key={g.connection.id}>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="flex items-center gap-1.5">
                    {g.up ? (
                      <CircleCheck className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <CircleAlert className="h-3 w-3 text-amber-500" />
                    )}
                    {g.connection.name}
                  </DropdownMenuLabel>
                  {g.models.length === 0 && (
                    <DropdownMenuItem disabled>
                      {g.up ? "No chat models installed" : "Not running"}
                    </DropdownMenuItem>
                  )}
                  {/* `=== false` rather than `!g.up`: it starts as null and we
                      don't want the button flickering in before we know. */}
                  {g.up === false && (
                    <>
                      <DropdownMenuItem
                        disabled={starting}
                        // Keep the menu open across the launch so the user sees the
                        // spinner turn into their model list (or an error).
                        onSelect={(e) => {
                          e.preventDefault();
                          void startOllama();
                        }}
                        className="gap-1.5"
                      >
                        {starting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                        {starting ? "Starting Ollama…" : "Start Ollama"}
                      </DropdownMenuItem>
                      {startError && (
                        <p className="px-2 pb-1 text-xs text-destructive">
                          {startError}
                        </p>
                      )}
                    </>
                  )}
                  {g.models.map((m) => modelItem(g.connection.id, m))}
                </Fragment>
              ) : (
                <Fragment key={g.connection.id}>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{pickerLabel(g.connection.id)}</DropdownMenuLabel>
                  {g.models.length === 0 && (
                    <DropdownMenuItem disabled>{emptyConnectionLabel(g)}</DropdownMenuItem>
                  )}
                  {/* All of them: the menu scrolls, and typing a model's first
                      letters jumps to it. A cap at 30 left OpenRouter's and
                      OpenAI's later models with no way in. */}
                  {g.models.map((m) => modelItem(g.connection.id, m))}
                </Fragment>
              ),
            )}
            {groups.every((g) => g.models.length === 0) && !groups.some((g) => g.keySet) && (
              <>
                <DropdownMenuSeparator />
                <div className="px-2 py-1.5">
                  <p className="text-sm font-medium text-foreground/85">
                    No models yet
                  </p>
                  <p className="mt-0.5 text-xs text-foreground/55">
                    Pick how you want to run models.
                  </p>
                </div>
                <DropdownMenuItem onSelect={() => openSettingsTab("providers")}>
                  Configure providers…
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={!session}>
            <Button
              variant="ghost"
              size="icon"
              // "Current chat actions" disambiguates from each sidebar
              // row's "Actions for chat: <title>" kebab.
              aria-label="Current chat actions"
              className="rounded-xl text-foreground/70 hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[200px]"
            // When the user picked "Search in chat", we want focus to land on
            // the search overlay's input — not be yanked back to the trigger
            // button by Radix's default close-focus behaviour. The ref is
            // single-use: consume it here, then reset so other items
            // (Pin / Rename / Delete) keep the standard "return focus to
            // trigger" UX a keyboard user expects.
            onCloseAutoFocus={(e) => {
              if (skipMenuRefocus.current) {
                e.preventDefault();
                skipMenuRefocus.current = false;
              }
            }}
          >
            <DropdownMenuItem onSelect={openChatSearch}>
              <Search className="mr-2 h-4 w-4" />
              Search in chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={togglePin}>
              {session?.pinned_at ? (
                <>
                  <PinOff className="mr-2 h-4 w-4" />
                  Unpin
                </>
              ) : (
                <>
                  <Pin className="mr-2 h-4 w-4" />
                  Pin this chat
                </>
              )}
            </DropdownMenuItem>
            <ChatLabelSubmenu
              value={session?.label ?? null}
              onSelect={(label) => {
                if (session) void setChatLabel(session.id, label);
              }}
              iconClassName="mr-2 h-4 w-4"
            />
            {session && <ChatSpaceSubmenu session={session} iconClassName="mr-2 h-4 w-4" />}
            <DropdownMenuItem onSelect={startRename}>
              <Pencil className="mr-2 h-4 w-4" />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void handleFork()}
              disabled={streamingHere}
              title={streamingHere ? "Wait for the reply to finish" : undefined}
            >
              <GitFork className="mr-2 h-4 w-4" />
              Fork this chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void openExport()}>
              <FileText className="mr-2 h-4 w-4" />
              Export context
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => openImport()}
              disabled={streamingHere}
              title={streamingHere ? "Wait for the reply to finish" : undefined}
            >
              <ClipboardPaste className="mr-2 h-4 w-4" />
              Import context
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={toggleArchive}>
              {session?.archived_at != null ? (
                <>
                  <ArchiveRestore className="mr-2 h-4 w-4" />
                  Restore from archive
                </>
              ) : (
                <>
                  <Archive className="mr-2 h-4 w-4" />
                  Move to archive
                </>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={handleDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleParams}
          aria-label="Toggle parameters"
          className="rounded-xl text-foreground/70 hover:bg-foreground/10 hover:text-foreground"
        >
          <Sliders className="h-4 w-4" />
        </Button>
      </div>

      {/* Rename dialog — small surface, single Input + Save/Cancel.
          Committing on Enter mirrors the sidebar's inline-rename UX so the
          two paths feel consistent. The dialog stays a dialog (not inline
          editing) because the chat title isn't displayed in the header
          itself — there's no obvious place to flip to an editor in-place. */}
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
            <DialogDescription>
              The new title is saved to your local database; existing
              exports won't change retroactively.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-2">
            <input
              autoFocus
              maxLength={MAX_TITLE_LENGTH}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                // The Enter that confirms an IME candidate isn't the rename's.
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setRenameOpen(false);
                }
              }}
              placeholder="Untitled"
              className="h-9 w-full rounded-md border border-foreground/10 bg-background/60 px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => setRenameOpen(false)}
              className="rounded-lg"
            >
              Cancel
            </Button>
            <Button
              onClick={commitRename}
              disabled={!renameDraft.trim()}
              className="rounded-lg"
            >
              Save
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Not closed while an import runs (Esc, the overlay, the X): a
          failure then landed on a closed dialog, and the next open cleared it. */}
      <Dialog
        open={importOpen}
        onOpenChange={(next) => {
          if (!next && importBusy) return;
          setImportOpen(next);
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Import context</DialogTitle>
            <DialogDescription>
              Paste an exported chat context (JSON or Markdown) to bring its
              messages into this conversation, or paste any text to drop it in
              as a single user prompt. Imported messages append to the end of
              this chat.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-2">
            <textarea
              autoFocus
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value);
                if (importError) setImportError(null);
              }}
              placeholder={
                "Paste an exported chat or any text…\n\n" +
                "Examples we recognize:\n" +
                "  • JSON: { messages: [{ role: 'user', content: '…' }, …] }\n" +
                "  • Markdown: ## You / ## Assistant / ## System sections\n" +
                "  • Plain text: imported as one user message"
              }
              className="h-72 w-full resize-none rounded-md border border-foreground/10 bg-background/60 p-3 font-mono text-xs leading-relaxed text-foreground/85 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="mt-2 flex items-center justify-between text-xs text-foreground/55">
              <ImportFormatHint preview={importPreview} />
              {importError && (
                <span className="text-destructive">{importError}</span>
              )}
            </div>
          </div>
          <div className="mt-3 flex items-start justify-between gap-4 rounded-lg border border-foreground/10 bg-background/40 px-3 py-2.5">
            <div className="min-w-0">
              <Label
                htmlFor="import-hidden"
                className="flex items-center gap-1.5"
              >
                <EyeOff className="h-3.5 w-3.5 text-foreground/60" />
                Hide from transcript
              </Label>
              <p className="mt-1 text-xs text-foreground/50">
                Keep the imported messages folded into a collapsed card instead
                of showing them inline. Either way they're sent to the model.
              </p>
            </div>
            <Switch
              id="import-hidden"
              checked={importHidden}
              onCheckedChange={setImportHidden}
              disabled={importBusy}
            />
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => setImportOpen(false)}
              disabled={importBusy}
              className="rounded-lg"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void doImport()}
              disabled={
                importBusy || importPreview.messages.length === 0 || !session
              }
              className="rounded-lg"
            >
              {importBusy
                ? "Importing…"
                : importPreview.messages.length > 0
                  ? `Import ${importPreview.messages.length} message${importPreview.messages.length === 1 ? "" : "s"}`
                  : "Import"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={exportOpen} onOpenChange={setExportOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Export context</DialogTitle>
            <DialogDescription>
              The chat context in Markdown. Copy it to share or reuse
              elsewhere.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-3 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Label className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-foreground/60" />
                Compact context
              </Label>
              <p className="mt-1 text-xs text-foreground/50">
                Summarize older messages into a shorter export. Your chat isn't
                changed.
              </p>
            </div>
            <Switch
              checked={exportMode === "compacted"}
              onCheckedChange={(next) => {
                if (next) void showCompacted();
                else showFull();
              }}
              className="shrink-0"
              aria-label="Compact context"
            />
          </div>
          <div className="mt-2">
            {exportText !== null ? (
              <textarea
                readOnly
                value={exportText}
                className="h-64 w-full resize-none rounded-md border border-foreground/10 bg-background/60 p-3 font-mono text-xs leading-relaxed text-foreground/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onFocus={(e) => e.currentTarget.select()}
              />
            ) : exportError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-[13px] text-destructive">
                {exportError}
              </div>
            ) : (
              <div className="flex h-64 items-center justify-center rounded-md border border-foreground/10 text-sm text-foreground/60">
                {exportMode === "compacted"
                  ? `Summarizing earlier messages with ${session?.model || "the chat model"}…`
                  : "Loading…"}
              </div>
            )}
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => setExportOpen(false)}
              className="rounded-lg"
            >
              Close
            </Button>
            <Button
              onClick={copyExport}
              disabled={!exportText}
              className="rounded-lg"
            >
              {copied ? (
                <>
                  <Check className="mr-2 h-4 w-4" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="mr-2 h-4 w-4" />
                  Copy
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * One-line caption under the import textarea telling the user what format
 * the parser inferred. Stays out of the way when the textarea is empty so
 * a fresh dialog doesn't lead with "Empty — paste something".
 */
function ImportFormatHint({ preview }: { preview: ParsedImport }) {
  if (preview.format === "empty") {
    return <span className="opacity-60">Paste content above to begin.</span>;
  }
  const label =
    preview.format === "json"
      ? "JSON"
      : preview.format === "markdown"
        ? "Markdown"
        : "Plain text";
  const count = preview.messages.length;
  return (
    <span>
      Detected{" "}
      <span className="font-medium text-foreground/80">{label}</span>
      {" · "}
      {count} message{count === 1 ? "" : "s"} ready to import
    </span>
  );
}
