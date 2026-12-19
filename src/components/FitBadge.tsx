import { AlertCircle, Check } from "lucide-react";
import { formatGb, type FitVerdict } from "@/lib/modelChoice";
import { cn } from "@/lib/utils";

/** Small coloured pill answering the only question a newcomer has per row:
 *  will this run on my machine, and how well? Labels are plain verdicts that
 *  need no tooltip to decode ("Runs well", "Runs slowly", "Too big for this
 *  machine") — the tooltip carries the numbers and mechanics for anyone who
 *  hovers. Every evaluated row gets one, the recommended row included — the
 *  pick is already singled out by the card above the list, and a special
 *  badge there hid the row's actual verdict. "Good" is stated instead of
 *  implied by absence. Solid standard fills — green (Runs well), amber
 *  (Runs OK), yellow (Runs slowly), red (Too big / disk) — with one shared
 *  dark text colour on every status pill; dark text is the only choice that
 *  stays readable on yellow, and solid fills need no per-theme variants. */
export function FitBadge({ fit }: { fit: FitVerdict | null }) {
  if (!fit) return null;

  // One text colour for every status pill, carried by the shared base so a
  // future badge can't drift. Solid fills read identically in both themes.
  // A tick marks the good verdict; an exclamation marks everything below it.
  const pill =
    "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium text-black/85";
  const icon = "h-2.5 w-2.5 shrink-0";

  if (fit.insufficientDisk) {
    return (
      <span className={cn(pill, "bg-red-500")}>
        <AlertCircle className={icon} />
        Not enough disk space
      </span>
    );
  }
  if (fit.tier === "heavy") {
    return (
      <span
        title={`Needs ~${formatGb(fit.requiredGb)} of memory — more than this machine has.`}
        className={cn(pill, "bg-red-500")}
      >
        <AlertCircle className={icon} />
        Too big for this machine
      </span>
    );
  }
  if (fit.tier === "offload" && !fit.moeSplit) {
    return (
      <span
        title={`Needs ~${formatGb(fit.requiredGb)} — more than your GPU has, so part of it will run on the CPU. It works, just noticeably slower.`}
        className={cn(pill, "bg-yellow-400")}
      >
        <AlertCircle className={icon} />
        Runs slowly
      </span>
    );
  }
  if (fit.tier === "tight") {
    return (
      <span
        title="Fits, but with little memory to spare — close other heavy apps for best results."
        className={cn(pill, "bg-amber-500")}
      >
        <AlertCircle className={icon} />
        Runs OK
      </span>
    );
  }
  // Comfortable — and MoE splits, which overflow the GPU but are built to:
  // only a small share of the model works per token, so from the user's chair
  // the verdict is the same "runs well". The tooltip is where the two differ.
  return (
    <span
      title={
        fit.moeSplit
          ? "Doesn't fit on your GPU alone, but as a mixture-of-experts model only a small part runs per token — split across GPU and system RAM it stays fast."
          : "Fits this machine's memory with room to spare."
      }
      className={cn(pill, "bg-green-500")}
    >
      <Check className={icon} />
      Runs well
    </span>
  );
}

