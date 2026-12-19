import { cn } from "@/lib/utils";

/** A tinted box that says how something stands: ready, needing attention,
 *  or neither. Onboarding's provider paths and the engine setup use it. */
export function StatusPanel({
  tone,
  icon,
  title,
  children,
}: {
  tone: "ok" | "warn" | "neutral";
  icon: React.ReactNode;
  title?: string;
  children?: React.ReactNode;
}) {
  // The tone colour is inherited by the leading icon (the body below sets
  // its own `text-foreground/85`). Light/dark pair rather than the bare
  // bright tone: on the light theme these washes are near-white, where
  // emerald-300 / amber-300 land around 1.3:1.
  const palette =
    tone === "ok"
      ? "border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-800 dark:text-emerald-300"
      : tone === "warn"
        ? "border-amber-500/30 bg-amber-500/[0.06] text-amber-800 dark:text-amber-300"
        : "border-foreground/10 bg-foreground/[0.03] text-foreground/75";
  return (
    <div className={cn("rounded-xl border p-3.5 text-[13px] leading-relaxed", palette)}>
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div className="min-w-0 flex-1 text-foreground/85">
          {title && <p className="mb-0.5 font-medium text-foreground">{title}</p>}
          {children}
        </div>
      </div>
    </div>
  );
}
