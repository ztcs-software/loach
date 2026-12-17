import { Puzzle, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { agentIcon, type AgentView } from "@/lib/agents";
import type { Persona } from "@/lib/personas";
import type { Tone } from "@/lib/tones";

// ---------------------------------------------------------------------------
// Shared geometry for every chip in the row above the composer.
//
// Two variants, differing only in surface tint — everything else (height,
// radius, padding, type scale, remove target) is identical so the row reads
// as one family:
//
//   - "config"     → agent / persona / tone / skill. Accent-tinted. Sticks
//                    across sends.
//   - "attachment" → files. Neutral. Leaves the composer on send.
//
// That single difference is the only real one: config outlives the message,
// payload doesn't. The row draws a `ChipDivider` between the two groups when
// both are present.
//
// The accent comes from `--primary`, not a hardcoded orange, so the chips
// follow the Solid background's azure the same way the rest of the UI does.
// Labels stay on `--foreground`: `--primary` is a saturated 60%-lightness
// orange that reads fine as an icon but fails contrast as small text on the
// light glass.
// ---------------------------------------------------------------------------

type ComposerChipVariant = "config" | "attachment";

export function composerChipClass(variant: ComposerChipVariant) {
  return cn(
    "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium text-foreground",
    variant === "config"
      ? "border-primary/40 bg-primary/10"
      // Not `border-border/60`: `--border` already carries an alpha slot
      // (`0 0% 100% / 0.10`), so a second opacity modifier makes the `hsl()`
      // invalid and Tailwind falls back to opaque white — a hard outline
      // twice as loud as the config chip's tint sitting right beside it.
      : "border-foreground/15 bg-muted/40",
  );
}

/** Icon tint for the leading glyph — accent for config, muted for payload. */
export function composerChipIconClass(variant: ComposerChipVariant) {
  return cn(
    "h-3.5 w-3.5 shrink-0",
    variant === "config" ? "text-primary" : "text-foreground/55",
  );
}

export function ChipRemove({
  label,
  onClick,
  disabled = false,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      disabled={disabled}
      className="-mr-1 grid h-5 w-5 shrink-0 place-items-center rounded-full text-foreground/50 transition-colors hover:bg-foreground/10 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-foreground/50"
    >
      <X className="h-3 w-3" />
    </button>
  );
}

/** Hairline between the config chips and the attachment chips. */
export function ChipDivider() {
  return <span aria-hidden className="mx-0.5 h-4 w-px bg-foreground/15" />;
}

// ---------------------------------------------------------------------------
// The two config chips. Shared by the main composer and Private Chat's — the
// stores differ (session-keyed vs. overlay-local) but the chips don't, so the
// callers resolve the active persona / tone and pass it down.
// ---------------------------------------------------------------------------

export function PersonaChip({
  persona,
  onRemove,
}: {
  persona: Persona;
  onRemove: () => void;
}) {
  const Icon = persona.icon;
  return (
    <div
      className={composerChipClass("config")}
      title={`Persona: ${persona.label} — ${persona.description}`}
    >
      <Icon className={composerChipIconClass("config")} />
      <span>{persona.label}</span>
      <ChipRemove label={`Remove ${persona.label} persona`} onClick={onRemove} />
    </div>
  );
}

/** The agent the chat runs as (or, before a chat exists, will start as).
 *  `fromSpace` says it's the Space's default rather than picked here —
 *  only the tooltip changes, as with the tone chip. */
export function AgentChip({
  agent,
  fromSpace = false,
  onRemove,
}: {
  agent: AgentView;
  fromSpace?: boolean;
  onRemove: () => void;
}) {
  const Icon = agentIcon(agent.icon);
  const about = agent.description || (agent.builtIn ? "" : "Your agent");
  return (
    <div
      className={composerChipClass("config")}
      title={`Agent: ${agent.name}${fromSpace ? " (this Space's default)" : ""}${about ? ` — ${about}` : ""}`}
    >
      <Icon className={composerChipIconClass("config")} />
      <span>{agent.name}</span>
      <ChipRemove label={`Stop using the ${agent.name} agent`} onClick={onRemove} />
    </div>
  );
}

/** A skill loaded in this chat (`/skill`, or the model's `activate_skill`).
 *  Config, not payload: its instructions go with every message until the
 *  chip is removed. */
/** A skill loaded in the chat, or — `agent` — one its agent preloads,
 *  which only the agent's editor can take away. */
export function SkillChip({ name, agent, onRemove }: { name: string; agent?: string; onRemove?: () => void }) {
  return (
    <div
      className={composerChipClass("config")}
      title={
        agent
          ? `Skill: ${name} — the ${agent} agent loads it, so its instructions go with every message`
          : `Skill: ${name} — its instructions go with every message in this chat`
      }
    >
      <Puzzle className={composerChipIconClass("config")} />
      <span>{name}</span>
      {onRemove && <ChipRemove label={`Remove the ${name} skill from this chat`} onClick={onRemove} />}
    </div>
  );
}

export function ToneChip({
  tone,
  source,
  onRemove,
}: {
  tone: Tone;
  // Where the tone comes from: set on this chat, its agent's, or inherited
  // from Settings → General. Only the tooltip changes — the chip looks the
  // same either way, because the effect on the next send is identical.
  source: "chat" | "agent" | "global";
  onRemove: () => void;
}) {
  const Icon = tone.icon;
  const from = { chat: "set for this chat", agent: "its agent's", global: "your global default" }[source];
  return (
    <div
      className={composerChipClass("config")}
      title={`Tone: ${tone.label} (${from}) — ${tone.description}`}
    >
      <Icon className={composerChipIconClass("config")} />
      <span>{tone.label}</span>
      <ChipRemove label={`Remove ${tone.label} tone`} onClick={onRemove} />
    </div>
  );
}
