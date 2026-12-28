import { useEffect, useState } from "react";
import { ShortcutListDialog } from "@/components/ShortcutListDialog";
import { useConfirm } from "@/components/ConfirmDialog";
import { useChatStore } from "@/stores/chatStore";
import { useUIStore } from "@/stores/uiStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useModelsStore } from "@/stores/modelsStore";
import { usePrivateChatStore } from "@/stores/privateChatStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSecurityStore } from "@/stores/securityStore";
import { deleteChatConfirm } from "@/lib/confirmations";
import { stepPage, trackPages } from "@/lib/pageHistory";
import {
  IS_MAC,
  matches,
  modalDialogOpen,
  SHORTCUTS,
  type ShortcutAction,
} from "@/lib/shortcuts";

/**
 * App-wide keyboard shortcut handler. Mounts once near the root and owns a
 * single window-level keydown listener that dispatches every shortcut
 * declared in `SHORTCUTS`. Co-located logic keeps the shortcut table
 * (`src/lib/shortcuts.ts`) as the single source of truth — adding a new
 * binding means adding an entry there + a case below, nothing else.
 *
 * Gated surfaces — shortcuts are suppressed when any of these own the
 * screen, mirroring the same gates `TitleBar` uses:
 *   - the security probe still pending (App renders only the background)
 *   - lock screen (security configured + still locked)
 *   - onboarding (not yet completed)
 *   - private chat (owns the whole UI below the title bar)
 *   - a modal dialog, the Ctrl/Cmd+K palette included
 *
 * `lock-now` is the one exception: it runs through the last three, since the
 * point of a panic key is that it works wherever you are.
 *
 * The Cmd/Ctrl-K palette has its OWN listener inside `SearchBar` that
 * predates this component; we intentionally don't double-handle it here.
 * Same for `loach:open-chat-search` (the existing in-chat finder), which
 * we just dispatch via the global handler instead of re-implementing the
 * overlay.
 *
 * The mouse's back and forward buttons are here too, behind the same gates.
 */

/** Is the chat view what's on screen? A Space's page, a model's page or
 *  another sidebar tab (Library, say) hides the open chat. */
function chatOnScreen(): boolean {
  return (
    !useSpaceStore.getState().viewingSpaceId &&
    !useModelsStore.getState().viewingModel &&
    useUIStore.getState().sidebarTab === "chats"
  );
}

/** Does a surface above own the screen? `panic` is for `lock-now`. Reads
 *  store state directly so we never get stale snapshots and don't have to
 *  re-bind the listeners on every gate-state change. */
function gated(panic = false): boolean {
  const sec = useSecurityStore.getState();
  const settings = useSettingsStore.getState();
  const priv = usePrivateChatStore.getState();
  const onboardingActive =
    settings.hydrated && !settings.loadError && !settings.onboarding_completed;
  // Until the security probe lands the lock isn't known: a configured
  // lock still reads as unlocked, and Ctrl+N made a chat behind the blank
  // screen App shows meanwhile. Nothing to lock yet either.
  const probing = !sec.hydrated;
  const locked = sec.status.configured && !sec.unlocked;
  // `lock-now` deliberately survives the onboarding / private-chat gates:
  // a panic key that goes dead on the most sensitive surface in the app
  // (an off-the-record chat) is worse than not shipping one. It stays
  // gated on `locked` because re-locking a locked app does nothing.
  //
  // The rest wait for an open dialog to close: they acted on the app
  // behind it — Ctrl+Shift+Backspace under the Ctrl+K palette opened the
  // delete confirm beneath it, with focus on its Delete button for the
  // next Enter.
  return probing || locked || ((onboardingActive || priv.open || modalDialogOpen()) && !panic);
}

export function KeyboardShortcuts() {
  const { confirm } = useConfirm();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Find the first spec that matches the event. `matches` is strict on
      // Shift/Alt so Ctrl+S and Ctrl+Shift+S can't collide. Resolved BEFORE
      // the gate below because `lock-now` is exempt from part of it.
      const spec = SHORTCUTS.find((s) => matches(s, e));
      if (!spec) return;

      // `global-search` is already owned by SearchBar's own listener —
      // skip it here so we don't fight that handler for `preventDefault`.
      if (spec.action === "global-search") return;

      // Nor the keys Writer's editor has a use of its own for: Ctrl+F finds
      // in the document, Ctrl+/ comments out a line of code, and ⌘[ and ⌘]
      // indent.
      const editor = (e.target as Element | null)?.closest?.(".cm-editor");
      if (editor && spec.action === "find-in-chat") return;
      if (editor?.querySelector("[data-code]") && spec.action === "show-shortcuts") return;
      if (editor && IS_MAC && (spec.action === "go-back" || spec.action === "go-forward")) return;

      if (gated(spec.action === "lock-now")) return;

      e.preventDefault();
      e.stopPropagation();
      // Held down, a key repeats: two seconds of Ctrl+N made ten chats.
      if (e.repeat) return;

      void run(spec.action);
    };

    const run = async (action: ShortcutAction) => {
      switch (action) {
        case "new-chat": {
          const chat = useChatStore.getState();
          useSpaceStore.getState().setViewingSpace(null);
          useModelsStore.getState().setViewingModel(null);
          useUIStore.getState().setSidebarTab("chats");
          await chat.newSession({ spaceId: null });
          return;
        }

        case "go-back": {
          stepPage(-1);
          return;
        }

        case "go-forward": {
          stepPage(1);
          return;
        }

        case "find-in-chat": {
          // No-op when no chat is open — the in-chat finder requires
          // messages to search. Mirrors the ChatHeader menu's behaviour.
          const chat = useChatStore.getState();
          if (!chat.activeSessionId || !chatOnScreen()) return;
          window.dispatchEvent(new CustomEvent("loach:open-chat-search"));
          return;
        }

        case "open-uploads": {
          // Only meaningful when the composer is mounted (i.e. a chat is
          // open). ChatInput owns its file-input ref, so we ask it to
          // open the picker via a custom event rather than reaching
          // across the tree for the ref.
          const chat = useChatStore.getState();
          if (!chat.activeSessionId) return;
          window.dispatchEvent(new CustomEvent("loach:open-file-picker"));
          return;
        }

        case "ask-writer": {
          // Its ask bar, while a document is open there.
          window.dispatchEvent(new CustomEvent("loach:ask-writer"));
          return;
        }

        case "toggle-sidebar": {
          useUIStore.getState().toggleSidebar();
          return;
        }

        case "toggle-params": {
          // Right slot is mutually exclusive with the code canvas. The
          // params panel itself only renders beside an open chat, so we
          // no-op otherwise to avoid toggling a flag the user can't see take
          // effect — on a Space's, the Library's or a model's page it opened
          // nothing, yet collapsed the sidebar on a narrow window to make
          // room for it.
          const chat = useChatStore.getState();
          if (!chat.activeSessionId || !chatOnScreen()) return;
          useUIStore.getState().toggleParams();
          return;
        }

        case "delete-current-chat": {
          const chat = useChatStore.getState();
          // Only a chat that's on screen. A Space's page, a model's page or
          // another sidebar tab (Library, say) hides the open chat, and the
          // shortcut used to delete it from behind them.
          const id = chatOnScreen() ? chat.activeSessionId : null;
          if (!id) return;
          const session = chat.sessions.find((s) => s.id === id);
          if (!session) return;
          const ok = await confirm(deleteChatConfirm(session.title));
          if (ok) void chat.remove(id);
          return;
        }

        case "lock-now": {
          // No-op unless a lock is configured — see `securityStore.lock`.
          useSecurityStore.getState().lock();
          return;
        }

        case "show-shortcuts": {
          setShortcutsOpen((v) => !v);
          return;
        }
      }
    };

    // Capture phase so we beat any inner handlers (textarea, contentEditable
    // inside markdown, etc.). The shortcuts are app-level, not field-level.
    window.addEventListener("keydown", onKey, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKey, { capture: true });
  }, [confirm]);

  useEffect(() => trackPages(), []);

  useEffect(() => {
    const isSide = (e: MouseEvent) => e.button === 3 || e.button === 4;
    // Asked at the press too: that closes an open dialog, as a click beside
    // it does, and the release then went back on the page behind it.
    let gatedAtPress = false;
    const onPress = (e: PointerEvent) => {
      if (isSide(e)) gatedAtPress = gated();
    };
    const onRelease = (e: MouseEvent) => {
      if (!isSide(e)) return;
      // The webview would step through its own history, which pages in the
      // canvas's preview add to.
      e.preventDefault();
      if (!gatedAtPress && !gated()) stepPage(e.button === 3 ? -1 : 1);
      gatedAtPress = false;
    };
    window.addEventListener("pointerdown", onPress, { capture: true });
    window.addEventListener("mouseup", onRelease, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPress, { capture: true });
      window.removeEventListener("mouseup", onRelease, { capture: true });
    };
  }, []);

  return (
    <ShortcutListDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
  );
}
