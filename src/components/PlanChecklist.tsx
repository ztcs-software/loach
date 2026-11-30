import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronUp, ListChecks, X } from "lucide-react";
import { latestPlanMessage, planIn } from "@/lib/plan";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";

/** Plans closed with ✕, by their text: the same plan stays closed when the
 *  composer remounts, and a changed one shows again. In memory only. */
const dismissed = new Set<string>();

/**
 * The model's plan for the task in this chat (`update_plan`), pinned above
 * the message box: each step and how far along it is, live while the reply
 * runs. Shows the newest plan among the chat's last few messages, so it
 * stays up across a Continue; once every step is done and nothing is
 * running, it goes.
 */
export function PlanChecklist({ sessionId }: { sessionId: string }) {
  const message = useChatStore((s) => latestPlanMessage(s.messages[sessionId]));
  const running = useChatStore((s) => s.streamingSessionId === sessionId);
  const json = message?.tool_calls_json ?? null;
  const steps = useMemo(() => planIn(json), [json]);
  const key = steps ? JSON.stringify(steps) : "";
  const [closedKey, setClosedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  if (!steps || closedKey === key || dismissed.has(key)) return null;
  const done = steps.filter((s) => s.status === "completed").length;
  if (done === steps.length && !running) return null;

  return (
    <div
      role="region"
      aria-label="The model's plan"
      className="mb-3 rounded-2xl border border-foreground/10 bg-foreground/[0.04] px-3.5 py-2.5 backdrop-blur-xl"
    >
      <div className="flex items-center gap-2">
        <ListChecks className="h-4 w-4 shrink-0 text-primary" />
        <span className="text-[12.5px] font-medium text-foreground/85">Plan</span>
        <span className="text-[11.5px] text-foreground/50">
          {done} of {steps.length} done
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Show the plan's steps" : "Hide the plan's steps"}
          className="grid h-6 w-6 place-items-center rounded-full text-foreground/50 hover:bg-foreground/10 hover:text-foreground"
        >
          {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          onClick={() => {
            dismissed.add(key);
            setClosedKey(key);
          }}
          aria-label="Close the plan"
          className="grid h-6 w-6 place-items-center rounded-full text-foreground/50 hover:bg-foreground/10 hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {!collapsed && (
        <ol className="mt-1.5 max-h-40 space-y-1 overflow-y-auto pr-1">
          {steps.map((s, i) => (
            <li key={i} className="flex items-start gap-2 text-[12.5px] leading-snug">
              <span
                aria-label={s.status.replace("_", " ")}
                className={cn(
                  "mt-[3px] grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border",
                  s.status === "completed"
                    ? "border-primary/60 bg-primary/15 text-primary"
                    : s.status === "in_progress"
                      ? "border-primary/70"
                      : "border-foreground/25",
                )}
              >
                {s.status === "completed" ? (
                  <Check className="h-2.5 w-2.5" strokeWidth={3} />
                ) : s.status === "in_progress" ? (
                  <span className={cn("h-1.5 w-1.5 rounded-full bg-primary", running && "animate-pulse")} />
                ) : null}
              </span>
              <span
                className={cn(
                  s.status === "completed"
                    ? "text-foreground/45 line-through decoration-foreground/25"
                    : s.status === "in_progress"
                      ? "font-medium text-foreground/90"
                      : "text-foreground/70",
                )}
              >
                {s.step}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
