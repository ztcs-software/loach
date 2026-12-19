import { AlertCircle, Download, Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useUIStore } from "@/stores/uiStore";
import { useFailedPullFor, useLivePullFor, pullPercent } from "@/lib/usePullRuns";
import { PullProgress } from "./PullProgress";

/**
 * "Your model is still downloading" bar, shown above the composer whenever
 * the active chat is pinned to a model whose pull hasn't finished.
 *
 * Onboarding deliberately lets the user leave the wizard while a multi-gigabyte
 * pull runs, which means the very first chat they land in can be pointed at a
 * model that doesn't exist locally yet. Without this the only feedback was the
 * failed send — and Ollama's 404 for a missing tag reads as "endpoint or model
 * not found. Check the model name and URL", sending a brand-new user off to
 * debug a URL that was never wrong. `chatStore.sendUserMessage` blocks the send
 * with an accurate message; this is the part that stops them trying at all.
 *
 * A download that failed or was cancelled gets its own variant, with a retry:
 * the chat is still on a tag that never landed.
 *
 * Renders nothing in the normal case (no pull, or a pull for some other model).
 */
export function ModelDownloadBanner() {
  const model = useChatStore(
    (s) => s.sessions.find((x) => x.id === s.activeSessionId)?.model ?? null,
  );
  const provider = useChatStore(
    (s) => s.sessions.find((x) => x.id === s.activeSessionId)?.provider ?? null,
  );
  const pull = useLivePullFor(provider, model);
  const failed = useFailedPullFor(provider, model);
  const pullModel = useModelsStore((s) => s.pullModel);
  const pauseRun = useModelsStore((s) => s.pauseRun);
  const resumeRun = useModelsStore((s) => s.resumeRun);
  // The run's stream id, for Pause and Resume.
  const runs = useModelsStore((s) => s.runs);
  const idOf = (run: unknown) => Object.entries(runs).find(([, r]) => r === run)?.[0];
  const openModelPicker = useUIStore((s) => s.setPendingOpenModelPicker);
  if (!pull && failed?.finished === "paused") {
    const id = idOf(failed);
    return (
      <div className="mb-3 flex items-center gap-3 rounded-2xl border border-primary/20 bg-primary/[0.06] px-3.5 py-2.5">
        <Pause className="h-4 w-4 shrink-0 text-primary" />
        <p className="min-w-0 flex-1 text-[13px] text-foreground/85">
          Downloading <span className="font-mono">{failed.target}</span> is paused
          {pullPercent(failed) !== null ? ` at ${pullPercent(failed)}%` : ""}.
        </p>
        <Button size="sm" className="shrink-0" disabled={!id} onClick={() => id && void resumeRun(id)}>
          <Play className="mr-1 h-3.5 w-3.5" />
          Resume
        </Button>
      </div>
    );
  }
  if (!pull && failed) {
    return (
      <div className="mb-3 flex items-center gap-3 rounded-2xl border border-destructive/30 bg-destructive/[0.06] px-3.5 py-2.5">
        <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
        <p className="min-w-0 flex-1 text-[13px] text-foreground/85">
          {failed.finished === "cancelled" ? (
            <>
              Downloading <span className="font-mono">{failed.target}</span> was cancelled.
            </>
          ) : (
            <>
              Downloading <span className="font-mono">{failed.target}</span> failed
              {failed.error ? `: ${failed.error}` : "."}
            </>
          )}
        </p>
        <Button size="sm" variant="ghost" className="shrink-0" onClick={() => openModelPicker(true)}>
          Pick another model
        </Button>
        <Button size="sm" className="shrink-0" onClick={() => void pullModel(failed.target, failed.provider)}>
          Retry
        </Button>
      </div>
    );
  }
  if (!pull) return null;

  const pct = pullPercent(pull);
  return (
    <div className="mb-3 flex items-center gap-3 rounded-2xl border border-primary/20 bg-primary/[0.06] px-3.5 py-2.5">
      <Download className="h-4 w-4 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-[13px] text-foreground/85">
            Downloading <span className="font-mono">{pull.target}</span> — ready
            to chat once it finishes.
          </p>
          <span className="shrink-0 text-xs tabular-nums text-foreground/55">
            {pct === null ? pull.status : `${pct}%`}
          </span>
        </div>
        <PullProgress run={pull} className="mt-1.5" />
      </div>
      {/* Both local kinds keep what they fetched: a pull of the same model
          resumes from it. */}
      <Button
        size="sm"
        variant="ghost"
        className="shrink-0"
        onClick={() => {
          const id = idOf(pull);
          if (id) void pauseRun(id);
        }}
        aria-label={`Pause downloading ${pull.target}`}
      >
        <Pause className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
