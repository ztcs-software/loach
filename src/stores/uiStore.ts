import { create } from "zustand";
import type { Attachment } from "@/types";

/** Which section of the sidebar's right column is visible. Swapped by the
 *  narrow icon rail on the far left. */
export type SidebarTab = "chats" | "spaces" | "library" | "snippets" | "agents" | "models" | "arena" | "writer" | "routines";

/** Deep-link target when opening the Settings dialog. "archive" is the new
 *  home for the chat archive (previously a dedicated full-page view). */
export type SettingsTab =
  | "general"
  | "providers"
  | "features"
  | "tools"
  | "library"
  | "appearance"
  | "mcp"
  | "archive"
  | "data"
  | "security"
  | "updates"
  | "about";

interface UIState {
  sidebarOpen: boolean;
  /** True while the sidebar is collapsed because a right panel opened on a
   *  narrow window (see App.tsx's squeeze effect), not because the user
   *  asked. Lets the panel-close path give the sidebar back, while a manual
   *  toggle takes ownership and cancels the pending restore. */
  sidebarAutoCollapsed: boolean;
  paramsOpen: boolean;
  settingsOpen: boolean;
  /** Visibility of the slash-command help dialog. Toggled by `/help` and
   *  by the dialog's close button. Lives on uiStore so the dispatcher
   *  can flip it without ChatInput having to own a local state. */
  helpOpen: boolean;
  /** The new-chat pill customizer: closed when null, else open and
   *  previewing this suggestion set (`SUGGESTION_SETS` index) — the welcome
   *  screen's own, when opened from there. */
  pillCustomizerSet: number | null;
  /** Which Settings tab to show when the dialog opens. Defaults to `general`
   *  so the cold-open lands on the user-personalisation surface. */
  settingsTab: SettingsTab;
  /** Which icon-rail tab is active on the sidebar. */
  sidebarTab: SidebarTab;
  /** Session ids in most-recently-opened order, newest first. Feeds the
   *  Ctrl/Cmd+K palette's zero-query suggestions, which otherwise fall back
   *  to `updated_at DESC` — that surfaces recently *written to*, not
   *  recently *read*, so a chat you keep opening to re-read never rises.
   *  In-memory on purpose: on a cold start the `updated_at` fallback is
   *  already the right answer, so there's nothing worth persisting. */
  recentSessionIds: string[];
  composerDraft: string;
  /** Files that should land in the composer when it next mounts / the primer
   *  seq bumps. Kept separate from `composerDraft` so suggestion chips (which
   *  only need text) don't have to touch attachments. */
  composerAttachments: Attachment[];
  composerInsertSeq: number;
  /** Agent picked for the next chat created (the welcome screen and a
   *  Space's page, where no chat exists yet when the user picks one).
   *  `null` = not picked, so the chat takes its Space's default agent;
   *  `{ id: null }` = picked "No agent". Consumed by chatStore.newSession. */
  pendingAgent: { id: string | null } | null;
  /** Per-chat tone override. When unset, the chat falls back to
   *  `settings.default_tone_id`. The tone fragment is composed into the
   *  effective system prompt at send time (chatStore), not stored on the
   *  session itself — that way the System-prompt textarea only ever shows the
   *  user-authored prompt and tones don't compete with manual edits. */
  toneIdBySession: Record<string, string>;
  /** One-shot flag: when true, the ChatHeader's model dropdown auto-opens on
   *  its next render with a session available, then clears itself. Used by
   *  the onboarding finish path so the user lands on a fresh chat with the
   *  model picker already expanded for selection. */
  pendingOpenModelPicker: boolean;
  /** One-shot flag: when true, the ChatHeader opens its "Export context"
   *  dialog on its next render with a session available, then clears itself.
   *  Set by the `/export` slash command, which can't reach the dialog's
   *  local state directly. Mirrors `pendingOpenModelPicker`. */
  pendingOpenExport: boolean;
  /** One-shot flag for the ChatHeader's "Import context" dialog, set by the
   *  `/import` slash command. Mirrors `pendingOpenExport`. */
  pendingOpenImport: boolean;
  /** One-shot: a message the transcript should scroll to and flash as soon as
   *  it's mounted. Set by the Cmd/Ctrl-K palette when the user picks a message
   *  result, consumed by ChatCanvas. It can't be a plain call because the
   *  chat is still being selected — its transcript may not even be loaded —
   *  when the palette commits, so the target has to wait somewhere until the
   *  row exists. */
  pendingJumpMessageId: string | null;
  toggleSidebar: () => void;
  toggleParams: () => void;
  setSettingsOpen: (open: boolean) => void;
  setHelpOpen: (open: boolean) => void;
  setPillCustomizerSet: (set: number | null) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  /** Open the Settings dialog on a specific tab in one call — used by
   *  "Archive" in the sidebar rail. */
  openSettingsTab: (tab: SettingsTab) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  /** Record that a chat was opened. Called by `chatStore.selectSession`. */
  noteSessionVisit: (sessionId: string) => void;
  insertComposerDraft: (text: string) => void;
  /** One-shot: seed both text and attachments into the composer. Used by
   *  Snippets' "Run" action. */
  primeComposer: (text: string, attachments: Attachment[]) => void;
  setPendingAgent: (pending: { id: string | null } | null) => void;
  consumePendingAgent: () => { id: string | null } | null;
  setSessionTone: (sessionId: string, toneId: string) => void;
  /** Drop a chat's own tone, so its agent's (else the default) applies. */
  clearSessionTone: (sessionId: string) => void;
  setPendingOpenModelPicker: (v: boolean) => void;
  consumePendingOpenModelPicker: () => boolean;
  setPendingOpenExport: (v: boolean) => void;
  consumePendingOpenExport: () => boolean;
  setPendingOpenImport: (v: boolean) => void;
  consumePendingOpenImport: () => boolean;
  setPendingJumpMessage: (messageId: string | null) => void;
  consumePendingJumpMessage: () => string | null;
}

export const useUIStore = create<UIState>((set, get) => ({
  sidebarOpen: true,
  sidebarAutoCollapsed: false,
  paramsOpen: false,
  settingsOpen: false,
  helpOpen: false,
  pillCustomizerSet: null,
  settingsTab: "general",
  sidebarTab: "chats",
  recentSessionIds: [],
  composerDraft: "",
  composerAttachments: [],
  composerInsertSeq: 0,
  pendingAgent: null,
  pendingJumpMessageId: null,
  toneIdBySession: {},
  pendingOpenModelPicker: false,
  pendingOpenExport: false,
  pendingOpenImport: false,
  toggleSidebar: () =>
    set((s) => ({ sidebarOpen: !s.sidebarOpen, sidebarAutoCollapsed: false })),
  toggleParams: () => set((s) => ({ paramsOpen: !s.paramsOpen })),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setHelpOpen: (helpOpen) => set({ helpOpen }),
  setPillCustomizerSet: (pillCustomizerSet) => set({ pillCustomizerSet }),
  setSettingsTab: (settingsTab) => set({ settingsTab }),
  openSettingsTab: (settingsTab) => set({ settingsTab, settingsOpen: true }),
  setSidebarTab: (sidebarTab) => set({ sidebarTab }),
  noteSessionVisit: (sessionId) =>
    set((s) => {
      // Re-opening the chat that's already at the head is the common case
      // (selectSession fires on every open); bail without a new array so
      // subscribers don't re-render for a no-op. Capped — this is a
      // suggestion hint, not a history.
      if (s.recentSessionIds[0] === sessionId) return s;
      return {
        recentSessionIds: [
          sessionId,
          ...s.recentSessionIds.filter((id) => id !== sessionId),
        ].slice(0, 10),
      };
    }),
  insertComposerDraft: (text) =>
    set((s) => ({
      composerDraft: text,
      composerAttachments: [],
      composerInsertSeq: s.composerInsertSeq + 1,
    })),
  primeComposer: (text, attachments) =>
    set((s) => ({
      composerDraft: text,
      composerAttachments: attachments,
      composerInsertSeq: s.composerInsertSeq + 1,
    })),
  setPendingAgent: (pendingAgent) => set({ pendingAgent }),
  consumePendingAgent: () => {
    const pending = get().pendingAgent;
    if (pending) set({ pendingAgent: null });
    return pending;
  },
  setSessionTone: (sessionId, toneId) =>
    set((s) => ({
      toneIdBySession: { ...s.toneIdBySession, [sessionId]: toneId },
    })),
  clearSessionTone: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.toneIdBySession)) return s;
      const { [sessionId]: _gone, ...rest } = s.toneIdBySession;
      return { toneIdBySession: rest };
    }),
  setPendingOpenModelPicker: (v) => set({ pendingOpenModelPicker: v }),
  consumePendingOpenModelPicker: (): boolean => {
    const v = get().pendingOpenModelPicker;
    if (v) set({ pendingOpenModelPicker: false });
    return v;
  },
  setPendingOpenExport: (v) => set({ pendingOpenExport: v }),
  consumePendingOpenExport: (): boolean => {
    const v = get().pendingOpenExport;
    if (v) set({ pendingOpenExport: false });
    return v;
  },
  setPendingOpenImport: (v) => set({ pendingOpenImport: v }),
  consumePendingOpenImport: (): boolean => {
    const v = get().pendingOpenImport;
    if (v) set({ pendingOpenImport: false });
    return v;
  },
  setPendingJumpMessage: (pendingJumpMessageId) => set({ pendingJumpMessageId }),
  consumePendingJumpMessage: (): string | null => {
    const id = get().pendingJumpMessageId;
    if (id) set({ pendingJumpMessageId: null });
    return id;
  },
}));
