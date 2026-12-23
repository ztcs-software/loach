// The built-in engine's setup: what an install downloads, from where, how
// large and into which folder; nothing downloads before Install. Then the
// install's steps, and a way forward from every failure. Onboarding's built-in
// path, the engine card in Settings → Providers and the upgrade card all show
// this (plan 5, step 1), over the one install `engineStore` runs.

import { AlertCircle, Check, Circle, Download, FolderOpen, Loader2, Plug2, RefreshCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/StatusPanel";
import {
  INSTALL_STEPS,
  backendDownload,
  backendLabel,
  engineUsable,
  formatBytes,
  formatRange,
  installFailure,
  likelyBackend,
  stepOfStatus,
  type InstallStepId,
} from "@/lib/engineSetup";
import { bytesToGb, formatGb, type HostCapacity } from "@/lib/modelChoice";
import { IS_MAC } from "@/lib/shortcuts";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { engineOpenLogs } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useEngineStore, type EngineInstallRun } from "@/stores/engineStore";
import { useToastStore } from "@/stores/toastStore";
import type { EnginePlan, EngineStatus } from "@/types";

export function EngineSetup({
  onConnectProvider,
}: {
  /** "Connect a provider instead", where there's somewhere to go. */
  onConnectProvider?: () => void;
}) {
  const status = useEngineStore((s) => s.status);
  const plan = useEngineStore((s) => s.plan);
  const install = useEngineStore((s) => s.install);
  const startInstall = useEngineStore((s) => s.startInstall);
  const cancelInstall = useEngineStore((s) => s.cancelInstall);
  const { host, gpuName } = useHostCapacity();

  const connect = onConnectProvider && (
    <Button size="sm" variant="outline" onClick={onConnectProvider} className="gap-1.5">
      <Plug2 className="h-3.5 w-3.5" />
      Connect a provider instead
    </Button>
  );

  if (!status) {
    return (
      <StatusPanel tone="neutral" icon={<Loader2 className="h-4 w-4 animate-spin" />}>
        Checking the built-in engine…
      </StatusPanel>
    );
  }
  if (status.state === "unsupported") {
    return (
      <StatusPanel tone="warn" icon={<AlertCircle className="h-4 w-4" />} title="This computer can't run the built-in engine">
        <p>{status.reason}</p>
        {connect && <div className="mt-2.5">{connect}</div>}
      </StatusPanel>
    );
  }
  if (install?.finished === null || status.state === "installing") {
    return <InstallProgress status={status} run={install} onCancel={() => void cancelInstall()} />;
  }
  // An update that failed too, though the engine it was to replace still runs.
  if (install?.finished === "error" && (!engineUsable(status) || status.update_available)) {
    const failure = installFailure(install.error ?? "");
    return (
      <StatusPanel tone="warn" icon={<XCircle className="h-4 w-4" />} title={failure.title}>
        <p>{failure.hint}</p>
        {failure.hint !== install.error && install.error && (
          <p className="mt-1 break-words font-mono text-xs text-foreground/50">{install.error}</p>
        )}
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => void startInstall()} className="gap-1.5">
            <RefreshCw className="h-3.5 w-3.5" />
            Try again
          </Button>
          {failure.kind === "other" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void engineOpenLogs().catch((e) =>
                  useToastStore.getState().push({
                    kind: "error",
                    title: "Couldn't open the logs",
                    body: e instanceof Error ? e.message : String(e),
                  }),
                )
              }
              className="gap-1.5"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Open logs
            </Button>
          )}
          {connect}
        </div>
      </StatusPanel>
    );
  }
  if (engineUsable(status)) {
    return (
      <StatusPanel tone="ok" icon={<Check className="h-4 w-4" />} title="The built-in engine is installed">
        <p>
          Lemonade {status.version} with llama.cpp for {backendLabel(status.backend ?? "")}. It starts when a chat needs
          it.
        </p>
        {status.update_available && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <span className="text-xs text-foreground/60">This version of Loach comes with Lemonade {status.pinned_version}.</span>
            <Button size="sm" variant="outline" onClick={() => void startInstall()} className="gap-1.5">
              <Download className="h-3.5 w-3.5" />
              Update the engine
            </Button>
          </div>
        )}
      </StatusPanel>
    );
  }
  if (status.version !== null && status.backend === null) {
    // On disk, but the llama.cpp step was cancelled or failed.
    return (
      <StatusPanel tone="warn" icon={<AlertCircle className="h-4 w-4" />} title="llama.cpp isn't set up yet">
        <p>The engine is installed, but not the llama.cpp build it runs models with.</p>
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => void startInstall()} className="gap-1.5">
            <Download className="h-3.5 w-3.5" />
            Finish setting up
          </Button>
          {connect}
        </div>
      </StatusPanel>
    );
  }
  return (
    <InstallSummary
      plan={plan}
      host={host}
      gpuName={gpuName}
      cancelled={install?.finished === "cancelled"}
      onInstall={() => void startInstall()}
      connect={connect}
    />
  );
}

/** What Install will do, before anything downloads. */
function InstallSummary({
  plan,
  host,
  gpuName,
  cancelled,
  onInstall,
  connect,
}: {
  plan: EnginePlan | null | undefined;
  host: HostCapacity | null;
  gpuName: string | null;
  cancelled: boolean;
  onInstall: () => void;
  connect: React.ReactNode;
}) {
  const backend = likelyBackend(gpuName, IS_MAC ? "macos" : "other");
  const llama = plan ? backendDownload(plan, backend) : null;
  return (
    <div className="space-y-3 rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-3.5 text-[13px] leading-relaxed">
      {host && (
        <p className="text-xs text-foreground/55">
          This computer:{" "}
          {host.vramBytes ? `${gpuName ?? "a GPU"} with ${formatGb(bytesToGb(host.vramBytes))} of graphics memory · ` : ""}
          {formatGb(bytesToGb(host.totalRamBytes))} RAM
          {host.freeDiskBytes !== null && ` · ${formatGb(bytesToGb(host.freeDiskBytes))} free on disk`}
        </p>
      )}
      <div>
        <p className="font-medium text-foreground">What Install downloads</p>
        {plan ? (
          <ul className="mt-1.5 space-y-1 text-foreground/75">
            <li>
              <span className="text-foreground">The engine</span>, Lemonade {plan.version}: {formatBytes(plan.engine_bytes)}{" "}
              from GitHub ({plan.engine_repo}).
            </li>
            {llama && (
              <li>
                <span className="text-foreground">llama.cpp</span> for {backendLabel(llama.backend)}:{" "}
                {formatRange(llama.min, llama.max)} from GitHub. The engine picks the build for this computer, and checks
                it against a checksum Loach ships.
              </li>
            )}
            <li>
              <span className="text-foreground">A model</span>, which you choose next: each shows its size first, and
              comes from Hugging Face.
            </li>
          </ul>
        ) : (
          <p className="mt-1 text-foreground/60">The engine and its llama.cpp build, from GitHub, then a model you choose, from Hugging Face.</p>
        )}
        {plan && (
          <p className="mt-1.5 break-all text-xs text-foreground/50">
            Into <span className="font-mono">{plan.folder}</span>; models into{" "}
            <span className="font-mono">{plan.models_folder}</span>.
          </p>
        )}
      </div>
      {cancelled && <p className="text-xs text-foreground/55">Install cancelled. Nothing was left half-installed.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={onInstall} className="gap-1.5">
          <Download className="h-3.5 w-3.5" />
          Install the built-in engine
        </Button>
        {connect}
      </div>
      <p className="text-xs text-foreground/45">Nothing downloads until you press Install.</p>
    </div>
  );
}

/** The install's steps, the bytes of the one downloading, and Cancel. */
function InstallProgress({
  status,
  run,
  onCancel,
}: {
  status: EngineStatus;
  run: EngineInstallRun | null;
  onCancel: () => void;
}) {
  const current: InstallStepId | null =
    status.state === "installing" ? status.step : run ? stepOfStatus(run.status) : null;
  const at = current ? INSTALL_STEPS.findIndex((s) => s.id === current) : -1;
  const bytes = run && run.total ? { done: run.completed ?? 0, total: run.total } : null;
  return (
    <div className="space-y-3 rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-3.5 text-[13px]">
      <p className="font-medium">Installing the built-in engine</p>
      <ol className="space-y-1.5">
        {INSTALL_STEPS.map((step, i) => (
          <li key={step.id} className={cn("flex items-center gap-2", i > at && "text-foreground/45")}>
            {i < at ? (
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : i === at ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Circle className="h-3.5 w-3.5" />
            )}
            {step.label}
          </li>
        ))}
      </ol>
      {bytes && (
        <div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
            role="progressbar"
            aria-label="Downloading the built-in engine"
            aria-valuenow={Math.min(100, Math.round((bytes.done / Math.max(bytes.total, 1)) * 100))}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${Math.min(100, (bytes.done / Math.max(bytes.total, 1)) * 100)}%` }}
            />
          </div>
          <p className="mt-1 text-xs text-foreground/50">
            {run?.status}: {formatBytes(bytes.done)} of {formatBytes(bytes.total)}
          </p>
        </div>
      )}
      <Button size="sm" variant="outline" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}
