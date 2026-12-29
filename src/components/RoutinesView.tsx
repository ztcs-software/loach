import { useEffect, useState } from "react";
import {
  CalendarClock,
  Copy,
  Cpu,
  History,
  Info,
  MessagesSquare,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, ErrorState, LoadingGrid, PAGE_GRID, Page, PageHeader, SectionHeading } from "@/components/ui/page";
import { useConfirm } from "@/components/ConfirmDialog";
import { RoutineEditor } from "@/components/RoutineEditor";
import { RunStatus } from "@/components/RoutineRunStatus";
import { agentIcon } from "@/lib/agents";
import { NEED_LABELS, ROUTINE_TEMPLATES, findTemplate, unmetNeeds, type RoutineTemplate } from "@/lib/routineTemplates";
import { openRoutineChat } from "@/lib/navigation";
import { nextRunText, runTimeText, scheduleText } from "@/lib/routines";
import { IS_MAC } from "@/lib/shortcuts";
import { useTrayAvailable } from "@/lib/useTrayAvailable";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useMcpStore } from "@/stores/mcpStore";
import { pickerLabel } from "@/stores/providersStore";
import { useRoutineStore } from "@/stores/routineStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import type { Routine } from "@/types";

function toastError(title: string, e: unknown) {
  useToastStore.getState().push({ kind: "error", title, body: e instanceof Error ? e.message : String(e) });
}

/** The current time, refreshed every 30 s, for "In 12 min". */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * Routines: prompts Loach sends on a schedule while it runs, each run in a
 * chat of its own. The saved ones, then the templates to start from. The
 * runs themselves are started by `useRoutineRunner`.
 */
export function RoutinesView() {
  const routines = useRoutineStore((s) => s.routines);
  const loaded = useRoutineStore((s) => s.loaded);
  const openEditor = useRoutineStore((s) => s.openEditor);
  const paused = useSettingsStore((s) => s.routines_paused);
  const trayAvailable = useTrayAvailable();
  const closeToTray = useSettingsStore((s) => s.close_to_tray) && trayAvailable;
  const [loadError, setLoadError] = useState<string | null>(null);
  const now = useNow();

  const load = () => {
    setLoadError(null);
    useRoutineStore
      .getState()
      .load()
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);
  // The editor belongs to this page: leaving it closes the editor. Only on
  // really leaving: `/routine new` and a chat's badge open it just before the
  // page mounts, and StrictMode's extra unmount closed it again.
  useEffect(
    () => () => {
      if (useUIStore.getState().sidebarTab !== "routines") useRoutineStore.getState().closeEditor();
    },
    [],
  );

  const togglePause = () => void useSettingsStore.getState().update("routines_paused", !paused);

  return (
    <Page after={<RoutineEditor />}>
      <PageHeader
        icon={CalendarClock}
        title="Routines"
        description="Prompts Loach sends on a schedule, each run in a chat of its own. They run on this computer while Loach is open, hidden to the tray included; a run it missed while closed or asleep catches up once it's back."
        actions={
          <>
            <Button variant="outline" onClick={togglePause}>
              {paused ? <Play /> : <Pause />}
              {paused ? "Resume" : "Pause all"}
            </Button>
            <Button onClick={() => openEditor({ routine: null, template: findTemplate("blank") ?? undefined })}>
              <Plus />
              New routine
            </Button>
          </>
        }
      />

      {paused && (
        <div className="mb-8 flex items-center gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 text-[13px] text-foreground/75">
          <Pause className="h-4 w-4 shrink-0 text-amber-500" />
          <span className="flex-1">Routines are paused. Nothing runs until you resume; what comes due meanwhile follows each routine's catch-up setting.</span>
          <Button size="sm" variant="outline" onClick={togglePause}>
            Resume
          </Button>
        </div>
      )}

      {/* Not on macOS, where closing the window only hides it anyway. */}
      {!IS_MAC && !closeToTray && !paused && routines.some((r) => r.enabled && r.schedule.kind !== "manual") && (
        <div className="mb-8 flex items-center gap-3 rounded-2xl border border-foreground/10 bg-foreground/[0.03] px-4 py-3 text-[13px] text-foreground/70">
          <Info className="h-4 w-4 shrink-0 text-foreground/45" />
          <span className="flex-1">Closing the window quits Loach, and routines stop until you open it again.</span>
          {trayAvailable && (
            <Button size="sm" variant="outline" onClick={() => void useSettingsStore.getState().update("close_to_tray", true)}>
              Keep running in the tray
            </Button>
          )}
        </div>
      )}

      <div className="space-y-10">
        <section>
          <SectionHeading title="Your routines" count={loaded ? routines.length : undefined} />
          {loadError ? (
            <ErrorState title="Couldn't load your routines" message={loadError} onRetry={load} />
          ) : !loaded ? (
            <LoadingGrid count={3} />
          ) : routines.length === 0 ? (
            <EmptyState
              compact
              icon={<CalendarClock className="h-5 w-5 text-foreground/45" />}
              title="No routines yet"
              description="Start from a template below, or from a blank one."
            />
          ) : (
            <div className={PAGE_GRID}>
              {routines.map((r) => (
                <RoutineCard key={r.id} routine={r} now={now} paused={paused} />
              ))}
            </div>
          )}
        </section>
        <section>
          <SectionHeading title="Templates" count={ROUTINE_TEMPLATES.length} />
          <div className={PAGE_GRID}>
            {ROUTINE_TEMPLATES.map((t) => (
              <TemplateCard key={t.id} template={t} />
            ))}
          </div>
        </section>
      </div>
    </Page>
  );
}

const OUTPUT_LABELS = { new_chat: "New chat each run", same_chat: "One chat" } as const;

function RoutineCard({ routine, now, paused }: { routine: Routine; now: number; paused: boolean }) {
  const { confirm } = useConfirm();
  const openEditor = useRoutineStore((s) => s.openEditor);
  const sessions = useChatStore((s) => s.sessions);
  const Icon = agentIcon(routine.icon);
  const last = routine.last_run;
  const lastChat = last?.session_id && sessions.some((s) => s.id === last.session_id) ? last.session_id : null;

  const runNow = async () => {
    try {
      await useRoutineStore.getState().runNow(routine.id);
      useToastStore.getState().push({
        kind: "info",
        title: `Running “${routine.name}”`,
        body: "It runs in the background, in a chat of its own.",
      });
    } catch (e) {
      toastError("Couldn't start the routine", e);
    }
  };

  const setEnabled = (on: boolean) =>
    void useRoutineStore.getState().setEnabled(routine.id, on).catch((e) => toastError("Couldn't change the routine", e));

  const remove = async () => {
    const ok = await confirm({
      title: `Delete “${routine.name}”?`,
      body: "The routine and its run history are removed. Its chats stay, as ordinary chats.",
      confirmLabel: "Delete routine",
      destructive: true,
    });
    if (!ok) return;
    try {
      await useRoutineStore.getState().remove(routine.id);
    } catch (e) {
      toastError("Couldn't delete the routine", e);
    }
  };

  // When it next runs, or why it won't.
  const next = !routine.enabled
    ? "Switched off"
    : paused
      ? "Paused"
      : routine.schedule.kind === "manual"
        ? null
        : `Next: ${nextRunText(routine.next_run_at, now)}`;

  return (
    <article className="group relative flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]">
      <button
        type="button"
        onClick={() => openEditor({ routine })}
        aria-label={`Edit routine: ${routine.name}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <header className="flex items-center gap-3">
        <span className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary", !routine.enabled && "opacity-50")}>
          <Icon className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-2 break-words text-md font-semibold text-foreground/90">{routine.name}</h3>
        </div>
        <Switch
          checked={routine.enabled}
          onCheckedChange={setEnabled}
          aria-label={routine.name}
          className="relative"
        />
      </header>

      <p className="mt-3 text-[13px] text-foreground/75">{scheduleText(routine.schedule)}</p>
      {next && <p className="mt-0.5 text-xs text-foreground/50">{next}</p>}
      {last && (
        <button
          type="button"
          onClick={() => (lastChat ? openRoutineChat(lastChat) : openEditor({ routine, tab: "runs" }))}
          title={lastChat ? "Open the run's chat" : "See the runs"}
          className="relative -mx-1.5 mt-1 flex w-fit items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-foreground/50 hover:bg-foreground/[0.06] hover:text-foreground"
        >
          Last:
          <RunStatus run={last} />
          <span>· {runTimeText(last.scheduled_for ?? last.started_at, now)}</span>
        </button>
      )}

      <div className="flex-1" />

      <footer className="mt-4 flex items-end gap-2 border-t border-foreground/[0.06] pt-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 whitespace-nowrap text-2xs text-foreground/60">
          <span className="inline-flex max-w-[16ch] items-center gap-1 truncate rounded-full bg-foreground/[0.06] px-2 py-0.5" title={`${pickerLabel(routine.provider)} · ${routine.model}`}>
            <Cpu className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{routine.model}</span>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5">
            <MessagesSquare className="h-2.5 w-2.5 shrink-0" />
            {OUTPUT_LABELS[routine.output]}
          </span>
          {routine.approvals === "wait" && (
            <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5" title="Tools that need approval wait for you">
              <ShieldAlert className="h-2.5 w-2.5 shrink-0" />
              Waits for approval
            </span>
          )}
        </div>
        {/* Down here rather than beside the switch, where it took the room
            the name needs. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Routine actions"
              className="relative -m-1 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void runNow()}>
              <Play className="h-4 w-4" /> Run now
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openEditor({ routine })}>
              <Pencil className="h-4 w-4" /> Edit
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openEditor({ routine, tab: "runs" })}>
              <History className="h-4 w-4" /> Runs
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openEditor({ routine: null, copyOf: routine })}>
              <Copy className="h-4 w-4" /> Duplicate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void remove()} className="text-destructive focus:text-destructive">
              <Trash2 className="h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </footer>
    </article>
  );
}

function TemplateCard({ template }: { template: RoutineTemplate }) {
  const openEditor = useRoutineStore((s) => s.openEditor);
  const webSearch = useSettingsStore((s) => s.web_search_enabled);
  const workspaceTools = useSettingsStore((s) => s.workspace_tool_enabled);
  const mcpServers = useMcpStore((s) => s.servers.filter((x) => x.enabled).length);
  const unmet = unmetNeeds(template.needs, { webSearch, workspaceTools, mcpServers });
  const Icon = agentIcon(template.icon);
  return (
    <article className="group relative flex h-full flex-col rounded-2xl border border-dashed border-foreground/15 p-5 transition-colors hover:border-foreground/25 hover:bg-foreground/[0.03]">
      <button
        type="button"
        onClick={() => openEditor({ routine: null, template })}
        aria-label={`New routine from template: ${template.name}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <header className="flex items-center gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-foreground/[0.06] text-foreground/70">
          <Icon className="h-[18px] w-[18px]" />
        </span>
        <h3 className="line-clamp-1 text-md font-semibold text-foreground/85">{template.name}</h3>
      </header>
      <p className="mt-3 text-[13px] leading-relaxed text-foreground/60">{template.description}</p>
      <div className="flex-1" />
      <footer className="mt-4 flex flex-wrap items-center gap-1.5 text-2xs">
        <span className="text-foreground/50">{scheduleText(template.schedule)}</span>
        {template.needs.map((need) => {
          const off = unmet.includes(need);
          return (
            <button
              key={need}
              type="button"
              disabled={!off}
              onClick={() => useUIStore.getState().openSettingsTab(need === "mcp" ? "mcp" : "tools")}
              title={off ? `${NEED_LABELS[need].missing}: open Settings to set it up` : undefined}
              className={cn(
                "relative rounded-full px-2 py-0.5",
                off
                  ? "bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-400"
                  : "bg-foreground/[0.06] text-foreground/55",
              )}
            >
              {off ? NEED_LABELS[need].missing : NEED_LABELS[need].met}
            </button>
          );
        })}
      </footer>
    </article>
  );
}
