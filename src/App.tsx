import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { TitleBar } from "@/components/TitleBar";
import { ChatColumn, Sidebar } from "@/components/Sidebar";
import { ShellLight } from "@/components/ShellLight";
import { ChatHeader } from "@/components/ChatHeader";
import { ChatCanvas } from "@/components/ChatCanvas";
import { ChatInput } from "@/components/ChatInput";
import { ParameterPanel } from "@/components/ParameterPanel";
import { SettingsDialog } from "@/components/SettingsDialog";
import { HelpDialog } from "@/components/HelpDialog";
import { SwitchVariantProvider } from "@/components/ui/switch";
import { SpaceForm } from "@/components/SpaceForm";
// Lazily loaded surfaces — each renders only when the user navigates to it
// (a space/model view, a sidebar library, the code canvas, onboarding), so
// splitting them out keeps their code (and deps) out of the initial bundle
// that the chat path pays to parse on every cold start. They each already sit
// behind a render condition below, so the chunk loads exactly when first shown.
const SpaceView = lazy(() =>
  import("@/components/SpaceView").then((m) => ({ default: m.SpaceView })),
);
const SpacesLibrary = lazy(() =>
  import("@/components/SpacesLibrary").then((m) => ({ default: m.SpacesLibrary })),
);
const LibraryView = lazy(() =>
  import("@/components/library/LibraryView").then((m) => ({ default: m.LibraryView })),
);
import { ShareDialog } from "@/components/ShareDialog";
import { SnippetDialog } from "@/components/SnippetDialog";
import { ItemPreviewDialog, TextEditorDialog } from "@/components/library/LibraryDialogs";
import { SnippetVariableDialog } from "@/components/SnippetVariableDialog";
import { SnippetVariableFillDialog } from "@/components/SnippetVariableFillDialog";
import { PillCustomizerDialog } from "@/components/PillCustomizerDialog";
const SnippetsLibrary = lazy(() =>
  import("@/components/SnippetsLibrary").then((m) => ({ default: m.SnippetsLibrary })),
);
const AgentsView = lazy(() =>
  import("@/components/AgentsView").then((m) => ({ default: m.AgentsView })),
);
const ModelSettingsView = lazy(() =>
  import("@/components/ModelSettingsView").then((m) => ({ default: m.ModelSettingsView })),
);
const ModelsLibrary = lazy(() =>
  import("@/components/ModelsLibrary").then((m) => ({ default: m.ModelsLibrary })),
);
const ArenaView = lazy(() =>
  import("@/components/ArenaView").then((m) => ({ default: m.ArenaView })),
);
const WriterView = lazy(() =>
  import("@/components/WriterView").then((m) => ({ default: m.WriterView })),
);
const RoutinesView = lazy(() =>
  import("@/components/RoutinesView").then((m) => ({ default: m.RoutinesView })),
);
import { LockScreen } from "@/components/LockScreen";
const Onboarding = lazy(() =>
  import("@/components/Onboarding").then((m) => ({ default: m.Onboarding })),
);
const CodeCanvas = lazy(() =>
  import("@/components/CodeCanvas").then((m) => ({ default: m.CodeCanvas })),
);

// Pre-resolve those chunks once the app is idle. React 19 commits a Suspense
// fallback more eagerly than 18 did and then throttles the retry commit by
// ~300 ms, so a chunk that resolves from local disk in single-digit ms can
// still leave the panel blank for a third of a second on first navigation —
// and every boundary below uses `fallback={null}`, making that blank total.
// Resolving ahead of time means `lazy` is already settled when the user
// navigates, so no boundary suspends at all. Deliberately after first paint,
// so the cold-start win these were split out for is untouched.
function warmLazyChunks() {
  void import("@/components/SpaceView");
  void import("@/components/SpacesLibrary");
  void import("@/components/library/LibraryView");
  void import("@/components/SnippetsLibrary");
  void import("@/components/AgentsView");
  void import("@/components/ModelSettingsView");
  void import("@/components/ModelsLibrary");
  void import("@/components/ArenaView");
  void import("@/components/WriterView");
  void import("@/components/RoutinesView");
  void import("@/components/Onboarding");
  void import("@/components/CodeCanvas");
}
import { SearchBar } from "@/components/SearchBar";
import { UpdateAvailableDialog } from "@/components/UpdateAvailableDialog";
import { PrivateChat } from "@/components/PrivateChat";
import { KeyboardShortcuts } from "@/components/KeyboardShortcuts";
import { ToastHost } from "@/components/ToastHost";
import { ConfirmDialogHost } from "@/components/ConfirmDialog";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Button } from "@/components/ui/button";
import { Cpu, RefreshCw, SlidersHorizontal, SquarePen, SquareTerminal } from "lucide-react";
import { installedIn, modelSettingsLayer, resolveDefaultModelChoice, useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import {
  connectionOf,
  isLocalProvider,
  kindOf,
  ollamaBaseUrl,
  suggestedModelFor,
  useProvidersStore,
} from "@/stores/providersStore";
import { useMcpStore } from "@/stores/mcpStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { chatCancelAll, modelPreload, ollamaStart, onEngineStatus } from "@/lib/tauri";
import { useEngineStore } from "@/stores/engineStore";
import { showImportNotice } from "@/lib/importNotice";
import { logger } from "@/lib/logger";
import { restoreMemoryTurns } from "@/lib/memory";
import { useSnippetStore } from "@/stores/snippetStore";
import { useAgentStore } from "@/stores/agentStore";
import { agentStarters, findAgent } from "@/lib/agents";
import { greetsByName, timeGreeting } from "@/lib/greeting";
import { parsePillLayout, pickSuggestionSet, resolvePills, SUGGESTION_SETS } from "@/lib/homePills";
import { expandAndPrimeSnippet, switchToSnippetModel } from "@/lib/runSnippet";
import { BUILTIN_ID, OLLAMA_ID, type EngineStatus, type Snippet } from "@/types";
import { useLibraryStore } from "@/stores/libraryStore";
import { useSnippetVarStore } from "@/stores/snippetVarStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useSecurityStore, lockUntilHydrated } from "@/stores/securityStore";
import { useUIStore } from "@/stores/uiStore";
import { useAutoLock } from "@/lib/autoLock";
import { useRoutineRunner } from "@/lib/useRoutineRunner";
import { useCanvasStore } from "@/stores/canvasStore";
import { usePrivateChatStore } from "@/stores/privateChatStore";
import { useProfileStore } from "@/stores/profileStore";
import { useRoutineStore } from "@/stores/routineStore";
import { cn } from "@/lib/utils";
import { defaultNumCtx } from "@/lib/modelParams";
import { settingsKey } from "@/lib/modelSettings";

/** Set once the leftover-stream sweep has run for this page load. */
let staleStreamsStopped = false;

export default function App() {
  const hydrateSettings = useSettingsStore((s) => s.hydrate);
  const hydrateProviders = useProvidersStore((s) => s.hydrate);
  const hydrateProviderKeys = useProvidersStore((s) => s.hydrateKeys);
  const hydrateChats = useChatStore((s) => s.hydrate);
  const hydrateSpaces = useSpaceStore((s) => s.hydrate);
  const hydrateSnippets = useSnippetStore((s) => s.hydrate);
  const hydrateAgents = useAgentStore((s) => s.hydrate);
  const hydrateLibrary = useLibraryStore((s) => s.hydrate);
  const hydrateSnippetVars = useSnippetVarStore((s) => s.hydrate);
  const snippetVarsHydrated = useSnippetVarStore((s) => s.hydrated);
  const hydrateModels = useModelsStore((s) => s.hydrate);
  const hydrateMcp = useMcpStore((s) => s.hydrate);
  const hydrateSecurity = useSecurityStore((s) => s.hydrate);
  const securityHydrated = useSecurityStore((s) => s.hydrated);
  const securityConfigured = useSecurityStore((s) => s.status.configured);
  const unlocked = useSecurityStore((s) => s.unlocked);
  const backgroundStyle = useSettingsStore((s) => s.background_style);
  const settingsHydrated = useSettingsStore((s) => s.hydrated);
  // A failed settings read leaves the defaults in place — including
  // `onboarding_completed: false` — so it must not pass for a fresh install:
  // onboarding would overwrite the user's stored prompt and URLs.
  const settingsLoadError = useSettingsStore((s) => s.loadError);
  const onboardingCompleted = useSettingsStore(
    (s) => s.onboarding_completed,
  );
  const viewingSpaceId = useSpaceStore((s) => s.viewingSpaceId);
  const viewingModel = useModelsStore((s) => s.viewingModel);
  const sidebarTab = useUIStore((s) => s.sidebarTab);
  const canvasOpen = useCanvasStore((s) => s.isOpen);
  const paramsOpen = useUIStore((s) => s.paramsOpen);
  const privateChatOpen = usePrivateChatStore((s) => s.open);
  const session = useChatStore((s) =>
    s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) : undefined,
  );
  // Subscribe to a boolean, NOT the messages array: the array's identity
  // changes on every streaming flush, so selecting the array here re-rendered
  // the whole App shell ~60×/s mid-stream even though only `.length > 0` is
  // ever read. Returning the primitive lets zustand's Object.is bail.
  const hasMessages = useChatStore((s) =>
    s.activeSessionId
      ? (s.messages[s.activeSessionId]?.length ?? 0) > 0
      : false,
  );
  // "Not loaded yet" is NOT the same as "empty". Under lazy hydration a
  // chat's transcript is `undefined` until `selectSession` fetches it, and
  // collapsing that into `hasMessages === false` rendered the new-chat hero
  // over a conversation that has messages — for the whole load on an
  // attachment-heavy chat, and permanently whenever something activates a
  // session without loading it. A primitive again, so the selector still
  // bails on identity.
  const transcriptLoaded = useChatStore((s) =>
    s.activeSessionId ? s.messages[s.activeSessionId] !== undefined : true,
  );
  // True only during the post-unlock hydrate window. Lets us swap the
  // "No chat open" CTA for a loading skeleton so users with chats on disk
  // don't briefly see an empty-state message that tells them to create one.
  const chatsHydrated = useChatStore((s) => s.hydrated);
  const chatsLoadError = useChatStore((s) => s.loadError);

  // Phase 1 — security probe. Pessimistically lock (so the chat UI never
  // flashes) and ask the backend whether a lock is configured. The store's
  // hydrate() flips `unlocked` back to true when no lock exists.
  useEffect(() => {
    lockUntilHydrated();
    void hydrateSecurity();
  }, [hydrateSecurity]);

  // A window reload leaves the backend running whatever chat streams the
  // old page started, with nothing listening to them. Stop them before
  // this page starts any of its own — once per page load.
  useEffect(() => {
    if (staleStreamsStopped) return;
    staleStreamsStopped = true;
    chatCancelAll().catch((e) => logger.warn("couldn't stop leftover chat streams", e));
  }, []);

  // A file dropped where nothing accepts it (the Spaces or Snippets page, a
  // model's details, "No chat open", the lock screen) reached the webview's
  // default handling, which opens the file in place of the app — Tauri's
  // drag-drop is off, so nothing else catches it. Only cancel the default:
  // the composer's and the Library's own drop handlers still do the work.
  useEffect(() => {
    const guard = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);

  // Marks the page while the user is in another program: the background's
  // drift stops then (globals.css).
  useEffect(() => {
    const mark = () => document.documentElement.toggleAttribute("data-unfocused", !document.hasFocus());
    window.addEventListener("focus", mark);
    window.addEventListener("blur", mark);
    return () => {
      window.removeEventListener("focus", mark);
      window.removeEventListener("blur", mark);
    };
  }, []);

  // Re-lock triggers (idle timeout / minimize). Self-gating: does nothing
  // until a lock is configured AND the user has opted into a trigger, so
  // it costs nothing for the installs that never set a lock up.
  useAutoLock();

  // Routines: ask the backend for due runs and start them, once the chats
  // and settings a send reads have loaded, and the snippet variables a
  // prompt may name. Here, above the lock screen, so a lock re-engaged
  // mid-session doesn't stop them.
  useRoutineRunner(chatsHydrated && settingsHydrated && snippetVarsHydrated);

  // What an import just changed, from the page before its reload. Only once
  // unlocked: every launch starts locked, and that clears the toasts.
  useEffect(() => {
    if (securityHydrated && unlocked) showImportNotice();
  }, [securityHydrated, unlocked]);

  // Locking ends a Private Chat session the way closing it does. The
  // overlay unmounts behind the lock screen anyway; keeping its transcript
  // for whoever unlocks contradicted "nothing outlives the session", and its
  // stream kept running while the regular chat queue was released.
  useEffect(() => {
    if (!unlocked && usePrivateChatStore.getState().open) {
      usePrivateChatStore.getState().wipe();
    }
  }, [unlocked]);

  // See `warmLazyChunks`. `requestIdleCallback` is missing on the oldest
  // webviews we support (Safari gained it in 17.4), hence the timeout path.
  useEffect(() => {
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warmLazyChunks, { timeout: 3000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = window.setTimeout(warmLazyChunks, 1500);
    return () => window.clearTimeout(t);
  }, []);

  const phase2Started = useRef(false);
  // Phase 2 — once we're past the lock screen, hydrate the rest of the app.
  // Doing this after unlock keeps the lock surface snappy and avoids
  // shipping any chat data into memory while the user is still proving
  // they're allowed to see it.
  //
  // The hydrates are independent — except `hydrateModels`, whose listing
  // reads the provider URLs and the key flag from the settings store, so it
  // waits for both — and we fan the rest out in parallel. The prior
  // sequential await chain was the dominant chunk of post-unlock latency,
  // since IPC round-trips stack additively. Parallelising collapses them
  // to the slowest single call (typically `hydrateModels`, which is
  // network-bound to Ollama).
  //
  // Runs once per launch. Every later unlock (idle lock, lock-now, a macOS
  // window close) re-mounts the app over stores that are still loaded, and
  // re-running this used to re-cull empty chats, jump the selection and
  // repeat auto-launch and preload on each one.
  //
  // The Ollama preload only needs `settings` + `sessions` to resolve the
  // default model choice, so we kick it off as soon as those two land
  // rather than waiting for spaces/snippets/models. That shaves the
  // model's cold-load into VRAM (often the single biggest chunk of
  // time-to-first-token) off the path the user actually waits on.
  useEffect(() => {
    // Wait for BOTH the security probe to land AND the user to be unlocked.
    // Gating only on `unlocked` was a leak: this effect's closure captured the
    // store's optimistic initial `unlocked: true` from the first render
    // (phase 1's `lockUntilHydrated()` can't retroactively change an
    // already-captured closure value), so every store hydrated beneath the
    // lock screen. `hydrated` is false on first render and only flips true in
    // the same atomic update that sets the correct `unlocked`, so gating on it
    // closes that window.
    if (!securityHydrated || !unlocked) return;
    if (phase2Started.current) return;
    phase2Started.current = true;

    const settingsP = hydrateSettings();
    const providersP = hydrateProviders();
    // Apart from the settings and connections, which used to wait for it: a
    // keyring read can sit behind an OS prompt, and only the model listing
    // below needs it.
    const keyP = hydrateProviderKeys();
    // After the settings: which empty chats it may remove depends on the
    // Custom instructions.
    const chatsP = settingsP.then(hydrateChats);
    const spacesP = hydrateSpaces();
    // The title bar's switcher, and the profile `restoreMemoryTurns` reads
    // its queue for.
    const profilesP = useProfileStore
      .getState()
      .hydrate()
      .catch((e) => logger.warn("couldn't list the profiles", e));
    void hydrateSnippets();
    // The composer's agent chip and `@` list read these; a send waits for
    // them itself (`ensureLoaded`), so nothing needs to hold on this.
    void hydrateAgents();
    // The chat list tells the folders of routines from the user's by these.
    void useRoutineStore
      .getState()
      .load()
      .catch((e) => logger.warn("couldn't list the routines", e));
    void hydrateSnippetVars();
    void hydrateLibrary();
    // `/tools` and `/list mcp` read the server list from this store, which
    // used to load only when Settings → MCP mounted — so until then they
    // reported "No MCP servers" to anyone who had some.
    void hydrateMcp();
    // `hydrateModels` is network-bound (Ollama /api/tags) — fire-and-forget
    // so its latency never blocks anything the user sees. It lists the
    // connections it finds, asking OpenAI-compatible ones only with a key or
    // a server of their own, so it starts once both land: started alongside
    // them, it listed nothing, and stayed that way.
    let modelsP = Promise.all([settingsP, providersP, keyP]).then(() => hydrateModels());
    // Every model's own settings (Model settings), which a send layers in;
    // a send also waits for them itself (`ensureModelSettings`).
    const modelSettingsP = useModelsStore.getState().ensureModelSettings();
    // Memory-extraction turns still queued when the app last quit. Checked
    // against the chats and against each scope's memory switch — a Space's
    // or the global setting — so it waits for all three, and for the open
    // profile, whose queue it is.
    void Promise.all([settingsP, chatsP, spacesP, profilesP])
      .then(() =>
        restoreMemoryTurns((id) =>
          useChatStore.getState().sessions.find((s) => s.id === id),
        ),
      )
      .catch((e) => logger.warn("couldn't restore queued memory turns", e));

    // Optional Ollama auto-launch. Starts `ollama serve` if nothing is
    // answering, so a user who lives in Loach doesn't have to keep the
    // daemon running themselves. Resolves in the same tick when the setting
    // is off, so nobody who hasn't opted in pays for the extra probe.
    //
    // Failures stay in the log rather than a startup toast: the model picker
    // already shows "Not running" with a Start Ollama button that surfaces
    // the same error on demand, which is a better place to see it than a
    // banner over a cold app.
    const ollamaReady = Promise.all([settingsP, providersP]).then(async () => {
      const s = useSettingsStore.getState();
      // Not for an Ollama switched off in Settings → Providers.
      if (!s.ollama_auto_launch || connectionOf(OLLAMA_ID)?.enabled === false) return;
      try {
        await ollamaStart(ollamaBaseUrl());
      } catch (e) {
        logger.warn("ollama auto-launch failed", e);
        return;
      }
      // `hydrateModels` above raced the launch and listed an empty catalog.
      // Redo it now that there's a server to ask.
      modelsP = useModelsStore.getState().refresh();
    });

    // Optional default-model preload. Resolves the same encoded choice
    // that "New chat" would use, then loads the model into VRAM (the
    // built-in engine's or Ollama's) so the first real request skips the
    // cold load. Cloud providers have no local load step, so we only fire
    // for the two local kinds. Fully fire-and-forget — the server may be
    // unreachable or the model missing; we never want this to surface as an
    // error. Waits on `ollamaReady` so an auto-launched server is up before
    // we try to warm a model in it; that promise is a no-op when auto-launch
    // is off.
    void Promise.all([settingsP, chatsP, ollamaReady, modelSettingsP]).then(async () => {
      const s = useSettingsStore.getState();
      if (!s.default_model_preload) return;
      const resolve = () => {
        const { models } = useModelsStore.getState();
        return resolveDefaultModelChoice(
          s.default_model_choice,
          s.default_provider,
          s.default_model ?? "",
          useChatStore.getState().sessions,
          installedIn(models),
          (p) => suggestedModelFor(p, models),
        );
      };
      let resolved = resolve();
      // Pinned to a connection with no chats on it yet: a new chat starts on
      // the model its listing suggests, so that has to arrive first.
      if (!resolved.model) {
        await modelsP;
        resolved = resolve();
      }
      const provider = resolved.provider;
      if (provider && isLocalProvider(provider) && resolved.model && connectionOf(provider)?.enabled === true) {
        // Resolve the runner-affecting params a fresh chat with this model
        // would send (the model's Model settings, else its Modelfile
        // defaults, else the app default capped at the model's maximum) so
        // the warmed model isn't reloaded the instant the user sends their
        // first message.
        void useModelsStore
          .getState()
          .loadModelDefaults(resolved.model, provider)
          .then((md) => {
            const models = useModelsStore.getState();
            const own = modelSettingsLayer(
              models.modelSettings[settingsKey(provider, resolved.model)],
              kindOf(provider),
            ).params;
            void modelPreload(
              provider,
              resolved.model,
              own.num_ctx ??
                md.num_ctx ??
                defaultNumCtx(s.default_num_ctx, models.modelContextMax[resolved.model]),
              own.num_gpu ?? md.num_gpu,
              own.num_thread,
            ).catch(() => {});
          })
          .catch(() => {});
      }
    });
  }, [
    securityHydrated,
    unlocked,
    hydrateSettings,
    hydrateProviders,
    hydrateProviderKeys,
    hydrateSpaces,
    hydrateSnippets,
    hydrateAgents,
    hydrateSnippetVars,
    hydrateLibrary,
    hydrateChats,
    hydrateModels,
    hydrateMcp,
  ]);

  // The built-in engine's connection comes with an install and goes with an
  // uninstall (the backend adds and removes the row), so the connections and
  // model lists are read again when an engine appears or disappears — and the
  // models again once it's back up after a stop or a crash.
  useEffect(() => {
    if (!securityHydrated || !unlocked) return;
    let wasReady: boolean | null = null;
    const follow = (status: EngineStatus) => {
      // The backend adds or removes the row before it sends the status.
      if (status.state === "installing") return;
      const installed = status.version !== null;
      const hasRow = !!connectionOf(BUILTIN_ID);
      const ready = status.state === "ready";
      if (installed !== hasRow) {
        void useProvidersStore
          .getState()
          .hydrate()
          .then(() => useModelsStore.getState().refresh());
      } else if (ready && wasReady === false) {
        void useModelsStore.getState().refresh();
      }
      wasReady = ready;
    };
    const unlisten = onEngineStatus((status) => {
      useEngineStore.getState().setStatus(status);
      follow(status);
    });
    void useEngineStore
      .getState()
      .hydrate()
      .then(() => {
        const { status } = useEngineStore.getState();
        // An install or uninstall that ended behind the lock screen told
        // nobody. (At launch the connections are on their way already.)
        if (status && useProvidersStore.getState().hydrated) follow(status);
      });
    return () => {
      void unlisten.then((u) => u());
    };
  }, [securityHydrated, unlocked]);

  // Narrow-window squeeze relief. At the 900 px minimum, the icon rail
  // (72 px), the list column (256 px) and a right panel (~260 px) leave the
  // transcript a ~240 px ribbon — so when a right panel OPENS below the
  // breakpoint, borrow the chat list's width by hiding it, and give
  // it back when the right slot empties again. One-shot on the open/close
  // transition (not a continuous override) so the title-bar toggle always
  // wins: a manual toggle clears `sidebarAutoCollapsed`, which also cancels
  // the pending restore.
  const rightPanelOpen = canvasOpen || paramsOpen;
  const prevRightPanelOpen = useRef(rightPanelOpen);
  useEffect(() => {
    const was = prevRightPanelOpen.current;
    prevRightPanelOpen.current = rightPanelOpen;
    if (rightPanelOpen === was) return;
    const ui = useUIStore.getState();
    if (rightPanelOpen && window.innerWidth < 1152 && ui.sidebarOpen) {
      useUIStore.setState({ sidebarOpen: false, sidebarAutoCollapsed: true });
    } else if (!rightPanelOpen && ui.sidebarAutoCollapsed) {
      useUIStore.setState({ sidebarOpen: true, sidebarAutoCollapsed: false });
    }
  }, [rightPanelOpen]);

  // The chat card, which ShellLight leaves unlit.
  const cardRef = useRef<HTMLDivElement>(null);

  // While waiting for the security probe to land, render only the
  // background — no titlebar, no sidebar, no chat. Otherwise users would
  // see a brief flash of the unlocked UI before the lock screen mounts.
  const showLock = securityHydrated && securityConfigured && !unlocked;
  const probing = !securityHydrated;
  // Onboarding gate. Mounts only once the rest of the app has hydrated
  // (so we don't pop the wizard before settings load and then yank it
  // away when `onboarding_completed=true` arrives). Sits above the
  // chat surface but below the TitleBar so window controls keep
  // working — same pattern as LockScreen.
  const showOnboarding =
    !showLock && !probing && settingsHydrated && !settingsLoadError && !onboardingCompleted;

  // The chat is what the card shows (the last branch of its ternary). A new
  // one still waiting for its first message animates the background; any
  // other chat (one loading counts, so switching chats doesn't flicker) and
  // every other page settles it, dark at the top and warm at the bottom.
  const chatView = !showLock && !probing && !viewingSpaceId && !viewingModel && sidebarTab === "chats";
  const newChatOpen = chatView && !!session && transcriptLoaded && !hasMessages;
  const settled = !showLock && !probing && !newChatOpen;

  return (
    <>
      {/* SwitchVariantProvider tells the Switch primitive which visual
          style to use by default ("glassy" on the Aurora gradient,
          "flat" on the Solid background). Keeps the primitive
          store-agnostic — only this single read of `background_style`
          here is coupled to the settings store. */}
      <SwitchVariantProvider
        value={backgroundStyle === "gradient" ? "glassy" : "flat"}
      >
      {/* ConfirmDialogHost wraps everything below so any descendant can
          call `useConfirm()` to surface a styled confirm/prompt dialog.
          Replaces the native `window.confirm()` / `window.prompt()`
          modals, which look like browser chrome inside our Tauri shell. */}
      <ConfirmDialogHost>
      {/* Background layer — gradient mesh or solid, per settings */}
      <div
        className={cn(
          "fixed inset-0 -z-10 overflow-hidden",
          backgroundStyle === "gradient" ? "app-mesh" : "app-solid",
        )}
        data-live={newChatOpen || undefined}
        data-settled={settled || undefined}
        aria-hidden
      >
        {backgroundStyle === "gradient" && (
          <>
            {/* Keyed by chat, so each new chat gets a fresh drift that
                starts exactly on the still mesh (see `.app-mesh-drift`). */}
            <div key={session?.id ?? ""} className="app-mesh-drift" />
            <div className="app-mesh-settled" />
          </>
        )}
      </div>

      {/* Lock gate. While the security probe is in flight we render nothing
          past the background so the app boot doesn't briefly leak chat UI
          before the lock screen mounts. Once a lock is confirmed and the
          user is still locked, the LockScreen takes over. The TitleBar
          mounts above the LockScreen so the window controls (min/max/
          close-to-tray) keep working at the lock screen too. */}
      {probing ? null : showLock ? (
        <div className="relative flex h-full flex-col overflow-hidden text-foreground">
          <TitleBar />
          {/* `scope="app"` on the lock screen specifically — if the unlock UI
              crashes, "Try again" would leave the user stuck staring at a
              broken lock with no way through. Reload is the only safe out. */}
          <ErrorBoundary name="Lock screen" scope="app">
            <LockScreen />
          </ErrorBoundary>
        </div>
      ) : (
      <div className="relative flex h-full flex-col overflow-hidden text-foreground">
        <TitleBar />
        {/* Private Chat covers this area but leaves it mounted. Inert while
            it's open so Tab can't walk focus out of the overlay into the
            regular chat's composer behind it — text typed there, unseen,
            would be sent to that chat, saved, and read by its memory
            extractor. The same while onboarding is up: a message typed
            behind the wizard went out to a provider not yet set up. */}
        <div data-shell className="flex min-h-0 flex-1" inert={privateChatOpen || showOnboarding}>
          <Sidebar />
          {/* On the Chats view, the chat list: on the background with the
              rail, beside the card. */}
          {chatView && <ChatColumn />}
          {/* Two layers: the title bar, sidebar and Parameters panel sit on
              the app background, and whatever this slot shows is one card in
              front of it — no dividing lines between them. On dark Aurora
              the background around the card is darkened (`.shell-dim`). A
              page other than the chat veils what shows through the card
              (`.surface-page`). */}
          <div
            ref={cardRef}
            className={cn(
              "surface-card shell-dim relative mb-2 mr-2 flex min-w-0 flex-1 overflow-hidden rounded-xl",
              !chatView && "surface-page",
            )}
          >
          {/* Every boundary in this slot is keyed by what it shows. They all
              sit at the same position, so unkeyed React kept one instance
              across them and a crash's fallback stayed up on the next page,
              Space, model or chat the user moved to. */}
          {viewingSpaceId ? (
            <ErrorBoundary key={`space:${viewingSpaceId}`} name="Space">
              <Suspense fallback={<ViewLoading />}>
                <SpaceView />
              </Suspense>
            </ErrorBoundary>
          ) : viewingModel ? (
            <ErrorBoundary key={`model:${viewingModel.provider}/${viewingModel.model}`} name="Model settings">
              <Suspense fallback={<ViewLoading />}>
                <ModelSettingsView />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "spaces" ? (
            <ErrorBoundary key="spaces" name="Spaces library">
              <Suspense fallback={<ViewLoading />}>
                <SpacesLibrary />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "library" ? (
            <ErrorBoundary key="library" name="Library">
              <Suspense fallback={<ViewLoading />}>
                <LibraryView />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "snippets" ? (
            <ErrorBoundary key="snippets" name="Snippets library">
              <Suspense fallback={<ViewLoading />}>
                <SnippetsLibrary />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "agents" ? (
            <ErrorBoundary key="agents" name="Agents & Skills">
              <Suspense fallback={<ViewLoading />}>
                <AgentsView />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "models" ? (
            <ErrorBoundary key="models" name="Models library">
              <Suspense fallback={<ViewLoading />}>
                <ModelsLibrary />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "arena" ? (
            <ErrorBoundary key="arena" name="Arena">
              <Suspense fallback={<ViewLoading />}>
                <ArenaView />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "writer" ? (
            <ErrorBoundary key="writer" name="Writer">
              <Suspense fallback={<ViewLoading />}>
                <WriterView />
              </Suspense>
            </ErrorBoundary>
          ) : sidebarTab === "routines" ? (
            <ErrorBoundary key="routines" name="Routines">
              <Suspense fallback={<ViewLoading />}>
                <RoutinesView />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <>
              {/* Chat surface and right slot get their own boundaries so a
                  crash in markdown rendering or a parameter widget doesn't
                  take the whole pair down — the user still has the other
                  half to work with. The right slot is outside the card,
                  below. */}
              <ErrorBoundary key={`chat:${session?.id ?? ""}`} name="Chat">
                <main className="relative isolate flex min-w-0 flex-1 flex-col">
                  {/* Settles to a darker top once this chat has its first
                      message. */}
                  <div aria-hidden className="chat-backdrop" data-live={newChatOpen || undefined} />
                  <ChatHeader session={session} />
                  {!session ? (
                    // During the brief hydrate window we don't yet know
                    // whether the user has zero chats or just chats that
                    // haven't loaded yet. The skeleton avoids telling them
                    // they have no chats when they actually do.
                    !chatsHydrated ? (
                      <ChatLoadingSkeleton />
                    ) : chatsLoadError ? (
                      <ChatLoadError message={chatsLoadError} />
                    ) : (
                      <NoChatState />
                    )
                  ) : !transcriptLoaded ? (
                    // Session picked, transcript still in flight.
                    <ChatLoadingSkeleton />
                  ) : hasMessages ? (
                    <>
                      <ChatCanvas />
                      <ChatInput />
                    </>
                  ) : (
                    <HeroComposer />
                  )}
                </main>
              </ErrorBoundary>
            </>
          )}
          </div>
          {/* Between the card and the right slot on purpose: see ShellLight. */}
          <ShellLight cardRef={cardRef} />
          {/* Right slot: code canvas wins over parameters when both are
              open. Stacking them would need a tab UI we haven't designed
              yet; mutually exclusive matches ChatGPT's behaviour and
              keeps the layout legible. The canvas store survives across
              this swap, so the user's snippet is still there if they
              toggle params back. Only beside the chat, which is the last
              branch above. */}
          {chatView && (
            <ErrorBoundary
              key={canvasOpen ? "canvas" : `params:${session?.id ?? ""}`}
              name={canvasOpen ? "Code canvas" : "Parameters"}
            >
              {canvasOpen ? (
                <Suspense fallback={null}>
                  <CodeCanvas />
                </Suspense>
              ) : (
                <ParameterPanel session={session} />
              )}
            </ErrorBoundary>
          )}
        </div>
        {/* Dialogs each get their own boundary. They're mounted unconditionally
            (Radix decides visibility internally) so a render crash in any one
            would otherwise blank the whole app. */}
        <ErrorBoundary name="Settings">
          <SettingsDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Help">
          <HelpDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Space form">
          <SpaceForm />
        </ErrorBoundary>
        <ErrorBoundary name="Snippet editor">
          <SnippetDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Share message">
          <ShareDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Library text editor">
          <TextEditorDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Library preview">
          <ItemPreviewDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Snippet variable editor">
          <SnippetVariableDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Snippet variable fill">
          <SnippetVariableFillDialog />
        </ErrorBoundary>
        <ErrorBoundary name="Pill customizer">
          <PillCustomizerDialog />
        </ErrorBoundary>
        {showOnboarding && (
          <ErrorBoundary name="Onboarding">
            <Suspense fallback={null}>
              <Onboarding />
            </Suspense>
          </ErrorBoundary>
        )}
      </div>
      )}
      {/* Global Cmd-K search palette. Lives at the App root so it floats
          above every surface (chat / library / lock screen-adjacent) and
          isn't tied to whichever main view is currently rendered. The
          component renders nothing until the user opens it via Ctrl/Cmd+K
          or the `loach:focus-search` event the title bar fires. */}
      {/* Suppress the search palette while onboarding owns the screen — the
          wizard is modal and Cmd+K should stay inert until the user finishes
          or dismisses. */}
      {!showLock && !showOnboarding && <SearchBar />}
      {/* Global keyboard shortcuts. Deliberately NOT gated on onboarding:
          the handler re-checks every gate at the moment of keypress and
          exempts `lock-now` from the onboarding and private-chat ones, so
          gating the mount too made that panic key dead on the very surface
          it was written for. Nothing else leaks — every other action returns
          at the handler's onboarding check, and the ShortcutListDialog it
          renders stays closed because the shortcut that opens it is gated.
          Still behind `showLock`, where the handler refuses everything
          anyway (re-locking a locked app does nothing). */}
      {!showLock && <KeyboardShortcuts />}
      {/* Private Chat overlay. Suppressed during lock/onboarding for the
          same reason as the search palette — those gates own the screen.
          The component renders nothing until the user opens it from the
          title bar; opening it is also what cancels any running regular
          chat (see TitleBar.openPrivateChat). */}
      {!showLock && !showOnboarding && <PrivateChat />}
      {/* Launch-time "Update available" notice. Behind the same gates as the
          surfaces above — a modal about updates shouldn't land on top of the
          lock screen or interrupt first-run onboarding. Renders nothing
          unless the `auto_check_updates` setting is on AND the check finds a
          newer release. */}
      {!showLock && !showOnboarding && (
        <ErrorBoundary name="Update notice">
          <UpdateAvailableDialog />
        </ErrorBoundary>
      )}
      {/* Global toast host. Mounted unconditionally so messages from any
          surface land in a predictable spot. Renders nothing when no toasts
          are queued, and nothing while locked (it clears the stack on lock). */}
      <ToastHost />
      </ConfirmDialogHost>
      </SwitchVariantProvider>
    </>
  );
}

const HERO_GREETINGS = [
  "How can I help today?",
  "Where shall we begin?",
  "What are we working on?",
];

/** The main pane while a view's code loads (a cold start, a click before
 *  the idle prefetch): left blank, nothing said it was coming. */
function ViewLoading() {
  return (
    <main className="flex min-w-0 flex-1 px-8 py-8" aria-busy aria-label="Loading">
      <div className="mx-auto w-full max-w-6xl animate-pulse">
        <div className="h-8 w-48 rounded-lg bg-foreground/[0.06]" />
        <div className="mt-3 h-4 w-80 max-w-full rounded-full bg-foreground/[0.04]" />
      </div>
    </main>
  );
}

/**
 * Centered, low-contrast "still loading" placeholder for the chat surface.
 * Shown for the ~100–300 ms window between unlock and `chatStore.hydrate()`
 * completing. We intentionally don't use a spinner — most loads are too fast
 * for one to register as anything other than a flash, and the soft pulsing
 * card matches the rest of the app's quiet visual language.
 */
function ChatLoadingSkeleton() {
  return (
    <div
      className="flex flex-1 items-center justify-center px-6"
      aria-busy
      aria-label="Loading chats"
    >
      <div className="w-full max-w-md animate-pulse text-center">
        <div className="mx-auto h-4 w-32 rounded-full bg-foreground/[0.06]" />
        <div className="mx-auto mt-3 h-3 w-48 rounded-full bg-foreground/[0.04]" />
      </div>
    </div>
  );
}

/**
 * Shown when the user has no active chat — typically because they just
 * deleted or archived their last one. Unlike HeroComposer (which still has
 * a working composer because a fresh empty session is already open), there
 * is no session to send into here, so we surface a single "New chat" CTA
 * that calls into the same `newSession` the sidebar uses.
 */
function NoChatState() {
  const newSession = useChatStore((s) => s.newSession);
  const start = () => void newSession({ spaceId: null });
  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="-mt-10 max-w-md text-center">
        <h2 className="text-xl font-medium text-foreground/85">
          No chat open
        </h2>
        <p className="mt-2 text-sm text-foreground/55">
          Create a new chat to start a conversation.
        </p>
        <Button onClick={start} className="mt-5 gap-2 rounded-full px-5">
          <SquarePen className="h-4 w-4" />
          New chat
        </Button>
      </div>
    </div>
  );
}

/** In place of NoChatState when the chats couldn't be read. "No chat open"
 *  passed for an empty install: a user who took their history for gone
 *  started new chats on top of the failing database. */
function ChatLoadError({ message }: { message: string }) {
  const hydrate = useChatStore((s) => s.hydrate);
  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="-mt-10 max-w-md text-center">
        <h2 className="text-xl font-medium text-foreground/85">
          Couldn't load your chats
        </h2>
        <p className="mt-2 text-sm text-foreground/55">{message}</p>
        <Button onClick={() => void hydrate()} variant="outline" className="mt-5 gap-2 rounded-full px-5">
          <RefreshCw className="h-4 w-4" />
          Retry
        </Button>
      </div>
    </div>
  );
}

function HeroComposer() {
  const insertDraft = useUIStore((s) => s.insertComposerDraft);
  // No model to send to (setup skipped, nothing installed): say so and where
  // to get one — a greeting over a Send that did nothing was a dead end.
  const noModel = useChatStore((s) => !s.sessions.find((x) => x.id === s.activeSessionId)?.model);
  // A chat with an agent that offers starter prompts shows those instead of
  // the general suggestions.
  const agentId = useChatStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)?.agent_id ?? null);
  const startersJson = useAgentStore((s) => findAgent(agentId, s.agents)?.starters_json ?? null);
  const starters = useMemo(() => agentStarters({ starters_json: startersJson }), [startersJson]);
  const homePills = useSettingsStore((s) => s.home_pills);
  const snippets = useSnippetStore((s) => s.snippets);
  const snippetsHydrated = useSnippetStore((s) => s.hydrated);

  // Pick a greeting once per mount so it stays stable while this hero is
  // visible but re-rolls on every fresh empty-state visit (new chat etc.).
  const [headingText] = useState(
    () => HERO_GREETINGS[Math.floor(Math.random() * HERO_GREETINGS.length)],
  );
  // With a name set, the first new chat since the app started has the time of
  // day and the name instead. The hour is read again when the window gets
  // focus: a new chat can sit open overnight.
  const chatId = useChatStore((s) => s.activeSessionId);
  const userName = useSettingsStore((s) => s.user_name.trim());
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    const refresh = () => setHour(new Date().getHours());
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  // The suggestion set, picked the same way.
  const [suggestionSet] = useState(() => pickSuggestionSet());

  const chips = useMemo(() => {
    if (starters.length > 0) {
      return starters.map((p, i) => ({ key: `${i}:${p}`, label: p, title: p, snippet: false, run: () => insertDraft(p) }));
    }
    const layout = parsePillLayout(homePills);
    // A pinned slot would show its suggestion until the snippets load.
    if (!snippetsHydrated && layout.slots.some(Boolean)) return [];
    return resolvePills(layout, SUGGESTION_SETS[suggestionSet]!, snippets).map((pill, i) =>
      pill.kind === "snippet"
        ? {
            key: `${i}:${pill.snippet.id}`,
            label: pill.snippet.title,
            title: pill.snippet.prompt,
            snippet: true,
            run: () => runSnippetPill(pill.snippet),
          }
        : {
            key: `${i}:${pill.label}`,
            label: pill.label,
            title: pill.prompt,
            snippet: false,
            run: () => insertDraft(pill.prompt),
          },
    );
  }, [starters, homePills, snippets, snippetsHydrated, suggestionSet, insertDraft]);

  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="w-full max-w-3xl -mt-10">
        <div className="mb-8 text-center">
          <h1 className="text-balance break-words text-4xl/[1.12] font-medium tracking-tight text-[hsl(var(--greeting))] sm:text-5xl/[1.12]">
            {userName && chatId && greetsByName(chatId) ? `${timeGreeting(hour)}, ${userName}` : headingText}
          </h1>
          {noModel && (
            <div className="mt-3 flex flex-col items-center gap-3">
              <p className="text-sm text-foreground/65">
                No model yet — pick one above, download one, or connect a provider.
              </p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-full"
                  onClick={() => {
                    useSpaceStore.getState().setViewingSpace(null);
                    useModelsStore.getState().setViewingModel(null);
                    useUIStore.getState().setSidebarTab("models");
                  }}
                >
                  Get a model
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-full"
                  onClick={() => useUIStore.getState().openSettingsTab("providers")}
                >
                  Connect a provider
                </Button>
              </div>
            </div>
          )}
        </div>
        <ChatInput centered />
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {chips.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={s.run}
              title={s.title}
              className="chip-glass inline-flex max-w-xs items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium transition-colors"
            >
              {s.snippet && <SquareTerminal className="h-3 w-3 shrink-0 opacity-60" />}
              <span className="truncate">{s.label}</span>
            </button>
          ))}
        </div>
        <BuiltinOfferCard />
      </div>
      {/* In the chat pane's corner. An agent's starters are its own; there's
          nothing to customize. */}
      {starters.length === 0 && (
        <button
          type="button"
          onClick={() => useUIStore.getState().setPillCustomizerSet(suggestionSet)}
          className="absolute bottom-4 right-4 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs text-foreground/45 transition-colors hover:bg-foreground/[0.05] hover:text-foreground/80"
        >
          <SlidersHorizontal className="h-3 w-3" />
          Customize
        </button>
      )}
    </div>
  );
}

/**
 * The one-time "Built-in engine available" card (A4): installs that set up
 * another provider aren't moved onto the built-in engine, they're told about
 * it, once. Shown while the engine can run here and isn't installed; Set it
 * up opens the engine's setup in Settings → Providers, and either button
 * puts the card away for good (`builtin_offer_dismissed`).
 */
function BuiltinOfferCard() {
  const hydrated = useSettingsStore((s) => s.hydrated);
  const dismissed = useSettingsStore((s) => s.builtin_offer_dismissed);
  const notInstalled = useEngineStore((s) => s.status?.state === "not_installed");
  if (!hydrated || dismissed || !notInstalled) return null;
  const dismiss = () => void useSettingsStore.getState().update("builtin_offer_dismissed", true);
  return (
    <div className="mx-auto mt-8 flex max-w-xl items-start gap-3 rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-3.5 text-left">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <Cpu className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium">Built-in engine available</p>
        <p className="mt-0.5 text-xs leading-relaxed text-foreground/60">
          Loach can now run models on this computer by itself, without a separate app: it downloads its own engine
          (Lemonade with llama.cpp) once you say so. Your current setup stays as it is.
        </p>
        <div className="mt-2.5 flex gap-2">
          <Button
            size="sm"
            onClick={() => {
              dismiss();
              useUIStore.getState().openSettingsTab("providers");
            }}
          >
            Set it up
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss}>
            Not now
          </Button>
        </div>
      </div>
    </div>
  );
}

/** A pinned snippet's pill: what its Run does, in this empty chat instead of
 *  a new one — switched to the snippet's model, if it pins one, once the
 *  prompt is final (a cancelled fill-in changes nothing). */
function runSnippetPill(snippet: Snippet) {
  void expandAndPrimeSnippet(snippet, async () => {
    const { activeSessionId } = useChatStore.getState();
    if (activeSessionId) await switchToSnippetModel(snippet, activeSessionId);
  });
}
