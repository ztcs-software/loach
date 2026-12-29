import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/Markdown";
import { UpdateProgressBar } from "@/components/UpdateProgress";
import { SettingsCard, SettingsRow, SwitchRow } from "@/components/settings/shared";
import {
  checkForUpdate,
  installPendingUpdate,
  isUpdaterSupported,
  useUpdateInstall,
  type DownloadProgress,
  type UpdateInfo,
} from "@/lib/updater";
import { openExternal } from "@/lib/tauri";
import { useSettingsStore } from "@/stores/settingsStore";

const GITHUB_RELEASES_URL = "https://github.com/ztcs-software/loach/releases/latest";

type State =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "uptodate" }
  | { kind: "available"; info: UpdateInfo }
  | { kind: "installing"; info: UpdateInfo; progress: DownloadProgress }
  | { kind: "error"; message: string; phase: "check" | "install" };

/** Settings → About's updates: the version in use is shown above it. */
export function UpdatesPanel() {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  // An install outlives this panel (a lock unmounts it), so its progress
  // comes from the updater, not from local state.
  const install = useUpdateInstall((s) => s.install);
  const shown: State = install ? { kind: "installing", ...install } : state;
  const autoCheck = useSettingsStore((s) => s.auto_check_updates);
  const updateSetting = useSettingsStore((s) => s.update);

  useEffect(() => {
    void isUpdaterSupported().then(setSupported);
  }, []);

  // Unsupported install (dev build, plain binary, etc.) — show a friendly
  // fallback that points users at the GitHub release page instead of
  // letting them click into a guaranteed failure.
  if (supported === false) {
    return (
      <SettingsCard>
        <SettingsRow
          icon={Download}
          title="Updates"
          description="In-app updates aren't available for this install. Download the latest release manually."
          control={
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => void openExternal(GITHUB_RELEASES_URL)}
            >
              <ExternalLink />
              Open releases
            </Button>
          }
        />
      </SettingsCard>
    );
  }

  const onCheck = async () => {
    setState({ kind: "checking" });
    try {
      const info = await checkForUpdate();
      setState(info ? { kind: "available", info } : { kind: "uptodate" });
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : String(e), phase: "check" });
    }
  };

  const onInstall = async () => {
    if (state.kind !== "available") return;
    try {
      await installPendingUpdate(state.info);
      // If we reach this line, relaunch() was awaited but the process is
      // already on its way down — nothing more to render.
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : String(e), phase: "install" });
    }
  };

  let title = "Updates";
  let description: ReactNode = "Looks on GitHub for a newer version.";
  let checkLabel = "Check for updates";
  if (shown.kind === "checking") {
    checkLabel = "Checking…";
  } else if (shown.kind === "uptodate") {
    description = (
      <span className="flex items-center gap-1.5">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        You're on the latest version.
      </span>
    );
    checkLabel = "Check again";
  } else if (shown.kind === "available") {
    title = `Loach ${shown.info.version} is available`;
    description = `You're on version ${shown.info.currentVersion}.`;
  } else if (shown.kind === "installing") {
    title = `Downloading Loach ${shown.info.version}…`;
    description = "The app will restart automatically once the update is installed.";
  } else if (shown.kind === "error") {
    description = (
      <span className="flex items-start gap-1.5">
        <XCircle className="mt-px h-3.5 w-3.5 shrink-0 text-rose-500" />
        {/* A failed check (offline, say) isn't a broken install. */}
        <span className="min-w-0 break-words">
          {shown.phase === "check" ? "Couldn't check for updates" : "Update failed"}: {shown.message}
        </span>
      </span>
    );
    checkLabel = "Try again";
  }

  return (
    <SettingsCard>
      <SettingsRow
        icon={Download}
        title={title}
        description={description}
        control={
          shown.kind === "available" ? (
            <Button size="sm" className="shrink-0" onClick={onInstall}>
              <Download />
              Install update
            </Button>
          ) : shown.kind === "installing" ? null : (
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={onCheck}
              disabled={supported === null || shown.kind === "checking"}
            >
              {shown.kind === "checking" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {checkLabel}
            </Button>
          )
        }
      >
        {shown.kind === "available" && shown.info.notes && (
          <div className="mt-3 max-h-44 overflow-y-auto rounded-xl border border-foreground/10 bg-foreground/[0.03] px-4 py-3">
            <Markdown content={shown.info.notes} className="text-sm" />
          </div>
        )}
        {shown.kind === "installing" && (
          <div className="mt-3">
            <UpdateProgressBar progress={shown.progress} />
          </div>
        )}
      </SettingsRow>
      <SwitchRow
        id="setting-auto-check-updates"
        icon={RefreshCw}
        title="Auto-check for updates"
        description="Checks once each time Loach starts. Nothing is downloaded until you confirm."
        checked={autoCheck}
        onCheckedChange={(next) => void updateSetting("auto_check_updates", next)}
      />
    </SettingsCard>
  );
}
