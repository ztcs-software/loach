//! Settings -> Data: export / import / erase.
//!
//! Split out of SettingsDialog, which had grown past 3,000 lines. These
//! pieces only ever talked to each other and the stores, so they move as a
//! unit: the panel itself, its rows, the two-step erase dialog, and the
//! import-confirmation sheet.

import type { ImportStats } from "@/types";
import { stashImportNotice } from "@/lib/importNotice";
import { AlertTriangle, Archive, Download, Loader2, RotateCcw, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StorageTile } from "@/components/settings/StorageTile";
import { cn } from "@/lib/utils";
import { type DestructiveAuth, type LockMethod, archiveAllSessions, exportDataToFile, factoryReset, importDataWithDialog, isTauri, wipeUserData } from "@/lib/tauri";
import { useChatStore } from "@/stores/chatStore";
import { haltMemoryExtraction } from "@/lib/memory";
import { useConfirm } from "@/components/ConfirmDialog";
import { useEffect, useRef, useState } from "react";
import { useSecurityStore } from "@/stores/securityStore";
import { useProfileStore } from "@/stores/profileStore";
import { useToastStore } from "@/stores/toastStore";
import { holdWriter, saveWriter } from "@/stores/writerStore";

type BusyKind = "export" | "import" | "archive-all" | null;

/** Before the data is erased or replaced, hold what would add to it: the
 *  memory extractor (left running, a fact extracted from an erased chat was
 *  saved into the emptied database), Writer's autosave, and the chat queue,
 *  so no reply starts.
 *  A reply already streaming runs on until the backend stops it
 *  (`cancel_chats`), once the credentials and the file have passed — stopped
 *  here, a wrong PIN or a closed file picker cut it off for nothing — and
 *  what it writes after that only updates its own row, which the new data
 *  doesn't have. Returns the way back, for an action that fails or is called
 *  off. (Private Chat, the queue's other holder, can't open over Settings.) */
function holdWritersForReplace(): () => void {
  const resumeMemory = haltMemoryExtraction();
  const resumeWriter = holdWriter();
  useChatStore.getState().setQueueHeld(true);
  return () => {
    resumeMemory();
    resumeWriter();
    useChatStore.getState().setQueueHeld(false);
  };
}

/* ───────────────────────── Data tab panel ─────────────────────────
 *
 * Four bulk operations live here:
 *
 *   1. Export   — dump the whole DB to a JSON file via a save dialog.
 *   2. Import   — pick a JSON dump, replace everything with its contents,
 *                 then reload the window so every store re-hydrates from
 *                 the freshly-written DB.
 *   3. Archive all — flip every live chat to archived in one shot.
 *   4. Erase    — two-mode destructive flow (user-data vs factory reset),
 *                 gated on a typed "YES" confirmation.
 *
 * The destructive actions rebuild the whole app by calling
 * `window.location.reload()` — every Zustand store derives from SQLite
 * on mount (see App.tsx's hydrate useEffect), so a reload is the
 * cheapest way to get back to a consistent state without writing a
 * bespoke rehydrate function per store.
 * ─────────────────────────────────────────────────────────────────── */

export function DataPanel() {
  const { confirm } = useConfirm();
  const [busy, setBusy] = useState<BusyKind>(null);
  const [message, setMessage] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [eraseOpen, setEraseOpen] = useState(false);
  const [importPromptOpen, setImportPromptOpen] = useState(false);
  // Whether the app lock is configured. The destructive flows only need to
  // surface a credential prompt when this is true; an unlocked install
  // doesn't gate the action.
  const lockStatus = useSecurityStore((s) => s.status);

  // Track every timeout this panel arms so we can clear them all when the
  // dialog closes (which unmounts this component). Without this, a 900 ms
  // reload-timer survives the unmount and fires later, potentially while
  // the user has moved on to other work. The destructive flows below
  // schedule both a "flash a toast then reload" and the toast's own
  // auto-clear; clearing all of them on unmount keeps closure references
  // from outliving the dialog.
  const pendingTimers = useRef<Set<number>>(new Set());
  const scheduleTimer = (cb: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      pendingTimers.current.delete(id);
      cb();
    }, ms);
    pendingTimers.current.add(id);
    return id;
  };
  useEffect(
    () => () => {
      // On unmount: cancel the cosmetic timers we armed (the `flash`
      // auto-clears) so their closures don't outlive the dialog.
      for (const id of pendingTimers.current) {
        window.clearTimeout(id);
      }
      pendingTimers.current.clear();
    },
    [],
  );

  /** Post-wipe / post-import reload. Deliberately NOT routed through
   *  `scheduleTimer`: this panel unmounts on any Settings tab switch and on
   *  Escape, both of which are reachable inside the 900 ms window — and a
   *  cancelled reload leaves every store holding pre-wipe data over a DB
   *  that has been emptied or replaced. The small delay only exists so the
   *  success message is visible first. */
  const reloadAfterDestructiveAction = () => {
    window.setTimeout(() => {
      window.location.reload();
    }, 900);
  };

  // A tiny toast-lite: the feedback message auto-clears after 5s so long-
  // running exports don't leave stale success chips behind when the user
  // pokes Export a second time.
  const flash = (tone: "info" | "error", text: string) => {
    setMessage({ tone, text });
    scheduleTimer(() => {
      setMessage((m) => (m && m.text === text ? null : m));
    }, 5000);
  };

  /** A result that can land after the user has left this tab — closing
   *  Settings or switching tabs mid-run unmounts the panel, and its inline
   *  line went with it: a rejected import then said nothing at all. Toasts
   *  outlive the panel, and an error one stays long enough to read. */
  const report = (kind: "info" | "error", title: string, body?: string) =>
    useToastStore.getState().push({ kind, title, body });
  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const handleExport = async () => {
    if (!isTauri) {
      report("error", "Export requires the desktop app.");
      return;
    }
    setBusy("export");
    try {
      await saveWriter();
      // Backend owns the dialog, the snapshot and the write — the export
      // never passes through here.
      const path = await exportDataToFile();
      if (!path) {
        setBusy(null);
        return; // user cancelled the save dialog
      }
      report("info", "Data exported", path);
    } catch (e) {
      report("error", "Export failed", errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const handleImport = async () => {
    if (!isTauri) {
      report("error", "Import requires the desktop app.");
      return;
    }
    setImportPromptOpen(true);
  };

  // Stage 2 of import: armed by the ImportConfirm dialog, runs after the
  // user has confirmed AND (when a lock is configured) supplied their
  // current credentials. The Rust side handles the dialog and the read.
  // Resolves with the failure's text, for the confirm sheet to show — it
  // stays open with the credentials typed (a wrong PIN comes back from the
  // backend, after the sheet used to be gone) — or null once it's settled.
  const runImport = async (auth?: DestructiveAuth): Promise<string | null> => {
    setBusy("import");
    const resume = holdWritersForReplace();
    try {
      const stats = await importDataWithDialog(auth);
      if (stats === null) {
        // User cancelled the file picker on the backend side.
        resume();
        setBusy(null);
        return null;
      }
      flash("info", formatImportSummary(stats));
      stashImportNotice(stats);
      reloadAfterDestructiveAction();
      return null;
    } catch (e) {
      resume();
      setBusy(null);
      return errorText(e);
    }
  };

  const handleArchiveAll = async () => {
    if (!isTauri) {
      report("error", "Archive requires the desktop app.");
      return;
    }
    const liveIds = useChatStore
      .getState()
      .sessions.filter((s) => !s.archived_at)
      .map((s) => s.id);
    const live = liveIds.length;
    if (live === 0) {
      flash("info", "No live chats to archive.");
      return;
    }
    const confirmed = await confirm({
      title: `Archive ${live} live chat${live === 1 ? "" : "s"}?`,
      body: "You can unarchive any of them later from Settings → Archive.",
      confirmLabel: "Archive all",
    });
    if (!confirmed) return;

    setBusy("archive-all");
    try {
      const n = await archiveAllSessions();
      // As when archiving one chat (chatStore `archive`): stop work for the
      // chats just parked, and close the one on screen — it would otherwise
      // stay open, composer and all, although it's archived.
      const chats = useChatStore.getState();
      for (const id of liveIds) await chats.cancelForSession(id);
      // Re-hydrate the chat store so the sidebar collapses the now-archived
      // sessions.
      await chats.hydrate();
      const active = useChatStore.getState().activeSessionId;
      if (active && liveIds.includes(active)) await chats.selectSession(null);
      report("info", `Archived ${n} chat${n === 1 ? "" : "s"}.`);
    } catch (e) {
      report("error", "Couldn't archive chats", errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <StorageTile />

      <div className="mt-5 divide-y divide-foreground/[0.06] rounded-2xl border border-foreground/10 bg-foreground/[0.02]">
        <DataRow
          icon={<Download className="h-4 w-4" />}
          title="Export data"
          description="Save a full database dump (including chats, spaces, your Library, memories, snippets, agents, routines, Writer documents and settings) to a JSON file. The file isn't encrypted: anyone with it can read your chats, even with the app lock on."
          action={
            <Button
              variant="outline"
              onClick={handleExport}
              disabled={busy !== null}
              className="shrink-0"
            >
              {busy === "export" ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Exporting…
                </>
              ) : (
                <>
                  <Download className="h-3.5 w-3.5" />
                  Export
                </>
              )}
            </Button>
          }
        />
        <DataRow
          icon={<Upload className="h-4 w-4" />}
          title="Import data"
          description="Restore from a previously exported JSON dump. Replaces everything in the current database."
          action={
            <Button
              variant="outline"
              onClick={handleImport}
              disabled={busy !== null}
              className="shrink-0"
            >
              {busy === "import" ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Importing…
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  Import
                </>
              )}
            </Button>
          }
        />
        <DataRow
          icon={<Archive className="h-4 w-4" />}
          title="Archive all chats"
          description="Move every live chat to the archive. Chat history isn't deleted as individual chats may be unarchived at any time."
          action={
            <Button
              variant="outline"
              onClick={handleArchiveAll}
              disabled={busy !== null}
              className="shrink-0"
            >
              {busy === "archive-all" ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Archiving…
                </>
              ) : (
                <>
                  <Archive className="h-3.5 w-3.5" />
                  Archive all
                </>
              )}
            </Button>
          }
        />
      </div>

      {/* Danger zone — a dedicated visually-distinct card so Erase can't be
          mistaken for the more routine Export / Import rows. */}
      <div className="mt-5 rounded-2xl border border-destructive/30 bg-destructive/[0.06] p-4">
        <div className="flex items-start gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive">
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h4 className="text-sm font-semibold text-foreground">
              Erase &amp; Reset
            </h4>
            <p className="mt-1 text-xs leading-relaxed text-foreground/60">
              Permanently delete your data, or factory-reset the app to its
              default state. This operation cannot be undone. Consider
              performing an export first. Loach compacts its database file
              afterwards, so the deleted content doesn't linger in it.
            </p>
          </div>
          <Button
            variant="destructive"
            onClick={() => setEraseOpen(true)}
            disabled={busy !== null}
            className="shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Erase…
          </Button>
        </div>
      </div>

      {message && (
        <div
          role="status"
          className={cn(
            "mt-4 rounded-xl border px-3.5 py-2.5 text-[13px]",
            message.tone === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-foreground/10 bg-foreground/[0.04] text-foreground/75",
          )}
        >
          {message.text}
        </div>
      )}

      <EraseDialog
        open={eraseOpen}
        onOpenChange={setEraseOpen}
        lockConfigured={lockStatus.configured}
        lockMethod={lockStatus.method}
        pinLength={lockStatus.pin_length}
        onDone={(text) => {
          flash("info", text);
          // Full reload so every zustand store re-hydrates from the now-
          // empty DB.
          reloadAfterDestructiveAction();
        }}
      />

      <ImportConfirm
        open={importPromptOpen}
        onOpenChange={setImportPromptOpen}
        lockConfigured={lockStatus.configured}
        lockMethod={lockStatus.method}
        pinLength={lockStatus.pin_length}
        onConfirm={async (auth) => {
          const failure = await runImport(auth);
          if (failure === null) setImportPromptOpen(false);
          return failure;
        }}
      />
    </>
  );
}

/** One row in the Data tab's action list. Kept purely presentational so the
 *  busy / disabled logic stays in `DataPanel`. */
function DataRow({
  icon,
  title,
  description,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  action: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 p-4">
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-foreground/75">
          {icon}
        </div>
        <div className="min-w-0">
          <h4 className="text-sm font-medium text-foreground">{title}</h4>
          <p className="mt-1 text-xs leading-relaxed text-foreground/55">
            {description}
          </p>
        </div>
      </div>
      {action}
    </div>
  );
}

function formatImportSummary(s: ImportStats): string {
  const parts: string[] = [];
  if (s.sessions) parts.push(`${s.sessions} chat${s.sessions === 1 ? "" : "s"}`);
  if (s.messages) parts.push(`${s.messages} message${s.messages === 1 ? "" : "s"}`);
  if (s.spaces) parts.push(`${s.spaces} space${s.spaces === 1 ? "" : "s"}`);
  if (s.snippets) parts.push(`${s.snippets} snippet${s.snippets === 1 ? "" : "s"}`);
  if (s.agents) parts.push(`${s.agents} agent${s.agents === 1 ? "" : "s"}`);
  if (s.routines) parts.push(`${s.routines} routine${s.routines === 1 ? "" : "s"}`);
  if (s.documents) parts.push(`${s.documents} document${s.documents === 1 ? "" : "s"}`);
  if (s.library_items)
    parts.push(`${s.library_items} Library item${s.library_items === 1 ? "" : "s"}`);
  if (s.library_datasets)
    parts.push(`${s.library_datasets} dataset${s.library_datasets === 1 ? "" : "s"}`);
  if (s.snippet_variables)
    parts.push(`${s.snippet_variables} variable${s.snippet_variables === 1 ? "" : "s"}`);
  if (s.mcp_servers)
    parts.push(`${s.mcp_servers} MCP server${s.mcp_servers === 1 ? "" : "s"}`);
  const body = parts.length > 0 ? parts.join(" · ") : "0 records";
  return `Imported ${body}. Reloading…`;
}

/* ───────────────── Erase & Reset confirmation dialog ─────────────────
 *
 * Two-step destructive UI:
 *   1. User picks a mode — "my data only" vs "factory reset" — via a
 *      pair of card-style radio options.
 *   2. User types YES (case-insensitive "yes" accepted) to unlock the
 *      red "Erase" button. Both the radio choice and the text input
 *      reset on every re-open so a closed-then-reopened dialog always
 *      starts clean.
 * ─────────────────────────────────────────────────────────────────── */

type EraseMode = "user-data" | "factory-reset";

function EraseDialog({
  open,
  onOpenChange,
  lockConfigured,
  lockMethod,
  pinLength,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When true the backend will reject the call without current credentials,
   *  so the dialog grows a PIN / password section. */
  lockConfigured: boolean;
  lockMethod: LockMethod | null;
  pinLength: number | null;
  onDone: (successMessage: string) => void;
}) {
  const [mode, setMode] = useState<EraseMode>("user-data");
  // With profiles added, which data each option erases is worth saying.
  const profileName = useProfileStore((s) =>
    s.profiles.length > 1 ? s.profiles.find((p) => p.id === s.activeId)?.name : undefined,
  );
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [password, setPassword] = useState("");
  /** What a factory reset couldn't remove, to be read before the reload. */
  const [left, setLeft] = useState<string[]>([]);

  const usesPin =
    lockConfigured && (lockMethod === "pin" || lockMethod === "both");
  const usesPassword =
    lockConfigured && (lockMethod === "password" || lockMethod === "both");
  const requiredPinLen = (pinLength ?? 4) as 4 | 6 | 8;

  // The list waits for a click, but the stores hold what was erased until
  // the reload: should the app lock take the dialog away, reload then.
  useEffect(() => {
    if (left.length === 0) return;
    return () => window.location.reload();
  }, [left]);

  // Reset the form whenever the dialog is opened — never carry state across
  // mount/unmount cycles for a destructive action.
  useEffect(() => {
    // On close as well: the dialog stays mounted with the Data tab, and a
    // PIN or password typed and then cancelled stayed in its state.
    setPin("");
    setPassword("");
    if (open) {
      setMode("user-data");
      setConfirmText("");
      setBusy(false);
      setError(null);
    }
  }, [open]);

  const credsOk =
    (!usesPin || pin.length === requiredPinLen) &&
    (!usesPassword || password.length > 0);
  const armed = confirmText.trim().toUpperCase() === "YES" && credsOk;

  const handleConfirm = async () => {
    if (!armed) return;
    const auth: DestructiveAuth | undefined = lockConfigured
      ? {
          pin: usesPin ? pin : undefined,
          password: usesPassword ? password : undefined,
        }
      : undefined;
    setBusy(true);
    setError(null);
    const resume = holdWritersForReplace();
    try {
      if (mode === "user-data") {
        await wipeUserData(auth);
        onDone("All chats, Spaces, Library items, memories, snippets, agents, routines, Writer documents, and MCP servers deleted. Reloading…");
      } else {
        const notRemoved = await factoryReset(auth);
        // This device's own state too — per-model Thinking defaults, layout,
        // the queued memory turns — so the reset is the fresh start it says.
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith("loach") || key === "parameterPanel.viewMode") localStorage.removeItem(key);
        }
        if (notRemoved.length > 0) {
          setLeft(notRemoved);
          return;
        }
        onDone("Loach has been reset to factory defaults. Reloading…");
      }
      onOpenChange(false);
    } catch (e) {
      resume();
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  if (left.length > 0) {
    return (
      <Dialog open>
        <DialogContent className="max-w-lg gap-5" role="alertdialog" hideClose>
          <div>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-destructive" />
              Reset, but not everything is gone
            </DialogTitle>
            <DialogDescription className="mt-1.5">
              Your data and settings were erased. Loach couldn't remove:
            </DialogDescription>
          </div>
          <ul className="max-h-60 list-disc space-y-1.5 overflow-y-auto pl-5 text-[13px] text-foreground/80">
            {left.map((what) => (
              <li key={what} className="break-words">
                {what}
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <Button autoFocus onClick={() => window.location.reload()}>
              Reload Loach
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <DialogContent className="max-w-lg gap-5">
        <div>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-destructive" />
            Erase &amp; Reset
          </DialogTitle>
          <DialogDescription className="mt-1.5">
            Choose what to erase. Nothing happens until you type{" "}
            <span className="font-mono font-semibold text-foreground/80">YES</span>{" "}
            and press the red button.
          </DialogDescription>
        </div>

        <div className="space-y-2.5">
          <EraseOption
            selected={mode === "user-data"}
            onClick={() => setMode("user-data")}
            title="Remove my data"
            body={
              <>
                Delete all <strong>chats</strong>, <strong>spaces</strong>, your{" "}
                <strong>Library</strong> (texts, files, links and datasets),{" "}
                <strong>global memories</strong>, <strong>snippets</strong>,{" "}
                <strong>agents</strong>, <strong>routines</strong>,{" "}
                <strong>Writer documents</strong>, and{" "}
                <strong>MCP servers</strong>.
                Keeps your settings (theme, provider URLs, system prompt) and
                your stored API keys.
                {profileName && <> Only in the “{profileName}” profile; your other profiles keep theirs.</>}
              </>
            }
          />
          <EraseOption
            selected={mode === "factory-reset"}
            onClick={() => setMode("factory-reset")}
            title="Factory reset"
            emphasis="danger"
            body={
              <>
                Everything above, <strong>plus</strong> all app settings, the{" "}
                <strong>app lock</strong> and all your stored{" "}
                <strong>API keys</strong>.
                {profileName && <> Every profile but Default is deleted, with all its data and keys.</>}{" "}
                The app will look like a fresh install; skill folders on disk stay, and so do
                the built-in engine and its models (uninstall it in Settings → Providers).
              </>
            }
          />
        </div>

        <div>
          <Label htmlFor="erase-confirm">
            Type <span className="font-mono font-semibold">YES</span> to confirm
          </Label>
          <Input
            id="erase-confirm"
            className="mt-1.5 font-mono"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="YES"
            disabled={busy}
          />
        </div>

        {lockConfigured && (usesPin || usesPassword) && (
          <div className="space-y-2.5 rounded-xl border border-foreground/10 bg-foreground/[0.025] p-3">
            <p className="text-xs text-foreground/65">
              The app lock is configured — enter your current credentials to
              authorise this destructive action.
            </p>
            {usesPin && (
              <div>
                <Label htmlFor="erase-verify-pin">Current PIN</Label>
                <Input
                  id="erase-verify-pin"
                  className="mt-1.5 placeholder:text-foreground/35"
                  type="password"
                  inputMode="numeric"
                  autoComplete="current-password"
                  maxLength={requiredPinLen}
                  value={pin}
                  onChange={(e) =>
                    setPin(
                      e.target.value
                        .replace(/\D/g, "")
                        .slice(0, requiredPinLen),
                    )
                  }
                  placeholder={"•".repeat(requiredPinLen)}
                  disabled={busy}
                />
              </div>
            )}
            {usesPassword && (
              <div>
                <Label htmlFor="erase-verify-password">Current password</Label>
                <Input
                  id="erase-verify-password"
                  className="mt-1.5"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={!armed || busy}
            onClick={handleConfirm}
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Erasing…
              </>
            ) : mode === "factory-reset" ? (
              <>
                <RotateCcw className="h-3.5 w-3.5" />
                Factory reset
              </>
            ) : (
              <>
                <Trash2 className="h-3.5 w-3.5" />
                Erase my data
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function EraseOption({
  selected,
  onClick,
  title,
  body,
  emphasis,
}: {
  selected: boolean;
  onClick: () => void;
  title: string;
  body: React.ReactNode;
  emphasis?: "danger";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "group flex w-full items-start gap-3 rounded-2xl border-2 p-3.5 text-left transition-all",
        selected
          ? emphasis === "danger"
            ? "border-destructive bg-destructive/[0.07]"
            : "border-primary bg-primary/[0.06]"
          : "border-foreground/10 hover:border-foreground/25 hover:bg-foreground/[0.02]",
      )}
    >
      <span
        className={cn(
          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 transition-all",
          selected
            ? emphasis === "danger"
              ? "border-destructive"
              : "border-primary"
            : "border-foreground/30 group-hover:border-foreground/50",
        )}
        aria-hidden
      >
        {selected && (
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              emphasis === "danger" ? "bg-destructive" : "bg-primary",
            )}
          />
        )}
      </span>
      <div className="min-w-0">
        <div
          className={cn(
            "text-[13px] font-semibold",
            selected && emphasis === "danger"
              ? "text-destructive"
              : "text-foreground",
          )}
        >
          {title}
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-foreground/60">
          {body}
        </p>
      </div>
    </button>
  );
}

/* ───────────────── Import confirmation dialog ─────────────────
 *
 * Replaces the old `window.confirm("…replaces everything…")` prompt. Two
 * jobs:
 *
 *   1. Explain that import is destructive (replaces every table).
 *   2. When the app lock is configured, collect the current credentials so
 *      the backend can verify them BEFORE it even opens the file picker.
 *      A compromised UI cannot bypass this — the backend rejects the call
 *      if the credentials don't match the keyring blob.
 * ─────────────────────────────────────────────────────────────── */

function ImportConfirm({
  open,
  onOpenChange,
  lockConfigured,
  lockMethod,
  pinLength,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lockConfigured: boolean;
  lockMethod: LockMethod | null;
  pinLength: number | null;
  /** Resolves with a failure to show here, or null once the parent has
   *  closed the sheet (imported, or the picker cancelled). */
  onConfirm: (auth?: DestructiveAuth) => Promise<string | null>;
}) {
  const [pin, setPin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usesPin =
    lockConfigured && (lockMethod === "pin" || lockMethod === "both");
  const usesPassword =
    lockConfigured && (lockMethod === "password" || lockMethod === "both");
  const requiredPinLen = (pinLength ?? 4) as 4 | 6 | 8;

  useEffect(() => {
    // On close as well, as in `EraseDialog`.
    setPin("");
    setPassword("");
    if (open) {
      setBusy(false);
      setError(null);
    }
  }, [open]);

  const credsOk =
    (!usesPin || pin.length === requiredPinLen) &&
    (!usesPassword || password.length > 0);

  const handleConfirm = async () => {
    if (!credsOk) return;
    const auth: DestructiveAuth | undefined = lockConfigured
      ? {
          pin: usesPin ? pin : undefined,
          password: usesPassword ? password : undefined,
        }
      : undefined;
    setBusy(true);
    setError(null);
    const failure = await onConfirm(auth);
    // The parent closes the sheet on success or a cancelled picker; a
    // failure stays here, credentials and all, to be fixed and retried.
    if (failure !== null) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={busy ? undefined : onOpenChange}>
      <DialogContent className="max-w-md gap-5">
        <div>
          <DialogTitle className="flex items-center gap-2">
            <Upload className="h-4 w-4 text-foreground/70" />
            Import data
          </DialogTitle>
          <DialogDescription className="mt-1.5">
            Importing will replace ALL chats, Spaces, your Library (texts,
            files, links and datasets), memories, snippets, agents, routines,
            Writer documents, MCP servers, provider connections, each
            model's own settings, and app settings with the contents of
            the file you select next — a backup made before the Library or
            Writer existed leaves them empty. Your stored
            API keys aren't touched. MCP servers come back without
            their sign-in headers and environment variables, which a backup
            doesn't carry. A routine this computer doesn't already have on comes
            back switched off.
          </DialogDescription>
        </div>

        {lockConfigured && (usesPin || usesPassword) && (
          <div className="space-y-2.5 rounded-xl border border-foreground/10 bg-foreground/[0.025] p-3">
            <p className="text-xs text-foreground/65">
              The app lock is configured — enter your current credentials to
              continue.
            </p>
            {usesPin && (
              <div>
                <Label htmlFor="reset-verify-pin">Current PIN</Label>
                <Input
                  id="reset-verify-pin"
                  className="mt-1.5 placeholder:text-foreground/35"
                  type="password"
                  inputMode="numeric"
                  autoComplete="current-password"
                  maxLength={requiredPinLen}
                  value={pin}
                  onChange={(e) =>
                    setPin(
                      e.target.value
                        .replace(/\D/g, "")
                        .slice(0, requiredPinLen),
                    )
                  }
                  placeholder={"•".repeat(requiredPinLen)}
                  disabled={busy}
                />
              </div>
            )}
            {usesPassword && (
              <div>
                <Label htmlFor="reset-verify-password">Current password</Label>
                <Input
                  id="reset-verify-password"
                  className="mt-1.5"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            variant="default"
            disabled={!credsOk || busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Choose file…
              </>
            ) : (
              <>
                <Upload className="h-3.5 w-3.5" />
                Choose file…
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
