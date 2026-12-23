import { Ban, CircleAlert, CircleCheck, CircleStop, CircleX, Clock, Loader2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RoutineRun, RoutineRunStatus } from "@/types";

const STATUS: Record<RoutineRunStatus, { label: string; icon: LucideIcon; className: string }> = {
  running: { label: "Running", icon: Loader2, className: "text-primary-text" },
  succeeded: { label: "Done", icon: CircleCheck, className: "text-emerald-700 dark:text-emerald-500" },
  needs_attention: { label: "Needs attention", icon: CircleAlert, className: "text-amber-700 dark:text-amber-500" },
  failed: { label: "Failed", icon: CircleX, className: "text-red-700 dark:text-red-400" },
  cancelled: { label: "Stopped", icon: CircleStop, className: "text-foreground/50" },
  timed_out: { label: "Timed out", icon: Clock, className: "text-amber-700 dark:text-amber-500" },
  interrupted: { label: "Interrupted", icon: CircleStop, className: "text-foreground/50" },
  skipped: { label: "Skipped", icon: Ban, className: "text-foreground/50" },
};

/** How a routine run went, as a small icon and word. */
export function RunStatus({ run, className }: { run: RoutineRun; className?: string }) {
  const { label, icon: Icon, className: tone } = STATUS[run.status] ?? STATUS.interrupted;
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs font-medium", tone, className)} title={run.detail ?? undefined}>
      <Icon className={cn("h-3 w-3 shrink-0", run.status === "running" && "animate-spin")} />
      {label}
    </span>
  );
}
