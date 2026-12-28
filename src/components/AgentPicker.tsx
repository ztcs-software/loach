import { useEffect, useRef } from "react";
import { Bot, Check, ChevronDown, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { agentIcon, allAgents, type AgentView } from "@/lib/agents";
import { cn, mouseMoved } from "@/lib/utils";
import { useAgentStore } from "@/stores/agentStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";

/** Open Agents & Skills on its Agents tab. */
export function goToAgents() {
  useSpaceStore.getState().setViewingSpace(null);
  useModelsStore.getState().setViewingModel(null);
  useLibraryStore.getState().setViewingDataset(null);
  useUIStore.getState().setSidebarTab("agents");
}

/** The agents to offer, built-ins first. */
function useAllAgents(): AgentView[] {
  const saved = useAgentStore((s) => s.agents);
  return allAgents(saved);
}

function AgentRow({ agent, active }: { agent: AgentView; active: boolean }) {
  const Icon = agentIcon(agent.icon);
  return (
    <>
      <Icon className="mr-2 h-4 w-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="truncate">{agent.name}</div>
        {agent.description && (
          <p className="truncate text-xs text-foreground/50">{agent.description}</p>
        )}
      </div>
      {active && <Check className="ml-2 h-3.5 w-3.5 shrink-0" />}
    </>
  );
}

/**
 * The composer toolbar's agent picker: pick the agent this chat runs as —
 * or, on the welcome screen and a Space's page, the one the next chat
 * starts as. Typing `@` in the composer offers the same list.
 */
export function AgentSelector({
  activeId,
  fromSpace,
  onPick,
}: {
  activeId: string | null;
  /** The agent is the Space's default, not one picked for this chat. */
  fromSpace: boolean;
  onPick: (agentId: string | null) => void;
}) {
  const agents = useAllAgents();
  const builtIn = agents.filter((a) => a.builtIn);
  const saved = agents.filter((a) => !a.builtIn);
  const active = agents.find((a) => a.id === activeId) ?? null;
  const ActiveIcon = active ? agentIcon(active.icon) : Bot;
  const label = active
    ? `Agent: ${active.name}${fromSpace ? " (this Space's default)" : ""}`
    : "Pick an agent";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          aria-label={label}
          title={label}
          className={cn(
            "h-7 max-w-[180px] gap-1 rounded-full px-2 text-xs hover:bg-foreground/10 hover:text-foreground [&_svg]:size-3.5",
            // Bold while an agent is picked, plain with none — as Think is
            // bold while it's on.
            active ? "font-semibold text-foreground/90" : "font-normal text-foreground/65",
          )}
        >
          <ActiveIcon strokeWidth={active ? 2.5 : 2} />
          <span className="truncate">{active ? active.name : "Agent"}</span>
        </Button>
      </DropdownMenuTrigger>
      {/* Kept clear of the title bar: on a window too short even for the
          capped list below, the whole menu scrolls in what's left. */}
      <DropdownMenuContent
        align="start"
        collisionPadding={{ top: 40 }}
        className="max-h-[min(60vh,var(--radix-dropdown-menu-content-available-height))] min-w-[260px]"
      >
        <DropdownMenuItem onSelect={() => onPick(null)}>
          <Bot className="mr-2 h-4 w-4 shrink-0 opacity-50" />
          <div className="min-w-0 flex-1">No agent</div>
          {!activeId && <Check className="ml-2 h-3.5 w-3.5 shrink-0" />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {/* The agents scroll in a short list of their own, a few rows at a
            time, between "No agent" and "Manage agents…", which stay put. */}
        <div className="-mx-1 max-h-52 overflow-y-auto overflow-x-hidden px-1">
          {saved.length > 0 && (
            <>
              <DropdownMenuLabel className="text-foreground/45">
                Your agents
              </DropdownMenuLabel>
              {saved.map((a) => (
                <DropdownMenuItem key={a.id} onSelect={() => onPick(a.id)}>
                  <AgentRow agent={a} active={a.id === activeId} />
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuLabel className="text-foreground/45">
            Built-in
          </DropdownMenuLabel>
          {builtIn.map((a) => (
            <DropdownMenuItem key={a.id} onSelect={() => onPick(a.id)}>
              <AgentRow agent={a} active={a.id === activeId} />
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={goToAgents}>
          <Settings2 className="mr-2 h-4 w-4" />
          Manage agents…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The `@` list above the composer. Shaped like the `#` Library list. */
export function AgentPalette({
  entries,
  highlightIndex,
  onHighlightChange,
  onSelect,
  listId,
}: {
  entries: AgentView[];
  highlightIndex: number;
  onHighlightChange: (i: number) => void;
  onSelect: (agent: AgentView) => void;
  /** Option `i` is `${listId}-${i}`, for the textarea's
   *  `aria-activedescendant`. */
  listId: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-agent-index="${highlightIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlightIndex]);
  return (
    <div className="absolute bottom-full left-0 right-0 z-30 mb-2" onMouseDown={(e) => e.preventDefault()}>
      <div className="glass-popup mx-auto w-full max-w-3xl rounded-2xl border border-foreground/10 bg-popover/95 p-1.5 text-popover-foreground shadow-xl backdrop-blur-xl">
        <div className="flex items-baseline justify-between px-3 pb-1 pt-1.5">
          <span className="eyebrow text-foreground/40">
            Pick an agent
          </span>
          <span className="text-2xs text-foreground/40">Tab to pick · Enter sends</span>
        </div>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Pick an agent"
          className="max-h-[268px] overflow-y-auto"
        >
          {entries.map((a, i) => {
            const Icon = agentIcon(a.icon);
            return (
              <button
                key={a.id}
                type="button"
                role="option"
                id={`${listId}-${i}`}
                aria-selected={i === highlightIndex}
                data-agent-index={i}
                onMouseMove={(e) => mouseMoved(e) && onHighlightChange(i)}
                onClick={() => onSelect(a)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors",
                  i === highlightIndex ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.05]",
                )}
              >
                <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-foreground/90">{a.name}</span>
                  <span className="block truncate text-xs text-foreground/45">
                    {a.builtIn ? `Built-in · ${a.description}` : (a.model ?? "Uses the chat's model")}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** A full-width agent dropdown, for a Space's default agent. */
export function AgentSelect({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (agentId: string | null) => void;
}) {
  const agents = useAllAgents();
  const current = agents.find((a) => a.id === value) ?? null;
  const CurrentIcon = current ? agentIcon(current.icon) : Bot;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          className="h-11 w-full justify-between gap-2 rounded-xl border-foreground/10 bg-foreground/[0.03] px-4 text-left font-normal hover:bg-foreground/[0.06]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <CurrentIcon className={cn("h-4 w-4 shrink-0", !current && "opacity-50")} />
            <span className={cn("truncate", current ? "text-foreground/90" : "text-foreground/55")}>
              {current ? current.name : "No agent"}
            </span>
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-[--radix-dropdown-menu-trigger-width]"
      >
        <DropdownMenuItem onSelect={() => onChange(null)}>
          <Bot className="mr-2 h-4 w-4 shrink-0 opacity-50" />
          <div className="min-w-0 flex-1">No agent</div>
          {!current && <Check className="ml-2 h-3.5 w-3.5 shrink-0" />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {agents.map((a) => (
          <DropdownMenuItem key={a.id} onSelect={() => onChange(a.id)}>
            <AgentRow agent={a} active={a.id === current?.id} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
