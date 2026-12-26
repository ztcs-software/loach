import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  CircleAlert,
  Cpu,
  Folder,
  History,
  Loader2,
  MessageSquare,
  Plus,
  ScrollText,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DateTimeInput } from "@/components/ui/date-time-input";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ConfirmDialog";
import { DefaultModelPicker } from "@/components/DefaultModelPicker";
import {
  EditorField,
  FieldError,
  IconPicker,
  invalid,
  Segmented,
  SettingRow,
  type SaveError,
} from "@/components/AgentsView";
import { RunStatus } from "@/components/RoutineRunStatus";
import { SectionTitle } from "@/components/settings/shared";
import { agentIcon, allAgents, findAgent } from "@/lib/agents";
import { openRoutineChat } from "@/lib/navigation";
import { fillTemplate, missingFields, type RoutineTemplate } from "@/lib/routineTemplates";
import { runLengthText, runTimeText, scheduleText } from "@/lib/routines";
import {
  claimRoutineFolder,
  clearRoutineFolder,
  discardAgentWorkspace,
  listRoutineRuns,
  pickAgentWorkspace,
  pickRoutineFolder,
} from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useAgentStore } from "@/stores/agentStore";
import { resolveDefaultModelChoice, useChatStore } from "@/stores/chatStore";
import { type RoutineEditorTab, useRoutineStore } from "@/stores/routineStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import type {
  ProviderId,
  Routine,
  RoutineApprovals,
  RoutineCatchUp,
  RoutineInput,
  RoutineNotify,
  RoutineOutput,
  RoutineRun,
  RoutineSchedule,
} from "@/types";

const PAGES: { value: RoutineEditorTab; label: string; icon: LucideIcon; blurb: string }[] = [
  { value: "prompt", label: "Prompt", icon: ScrollText, blurb: "What each run sends, as if you'd typed it into a new chat." },
  { value: "schedule", label: "Schedule", icon: CalendarClock, blurb: "When it runs. Loach has to be running then, hidden to the tray counts." },
  { value: "run", label: "Run as", icon: Cpu, blurb: "The model, agent and Space each run's chat gets." },
  { value: "behaviour", label: "Behaviour", icon: SlidersHorizontal, blurb: "Where runs go, and what an unattended run may do." },
  { value: "runs", label: "Runs", icon: History, blurb: "What happened each time it ran, or didn't." },
];

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const HINT = "mt-1 text-xs leading-relaxed text-foreground/50";
const DEFAULT_ICON = "calendar-clock";
const MAX_TIMES = 12;

type ScheduleKind = RoutineSchedule["kind"];

/** Everything the editor holds, as typed. */
interface Draft {
  name: string;
  icon: string;
  prompt: string;
  fields: Record<string, string>;
  provider: ProviderId | null;
  model: string | null;
  agentId: string | null;
  spaceId: string | null;
  think: "" | "on" | "off";
  kind: ScheduleKind;
  times: string[];
  days: number[];
  every: string;
  everyUnit: "minutes" | "hours";
  onceAt: string;
  catchUp: RoutineCatchUp;
  output: RoutineOutput;
  keepRuns: string;
  approvals: RoutineApprovals;
  notify: RoutineNotify;
  timeLimit: string;
}

/** The local date and time an hour from now, as a `datetime-local` value. */
function inAnHour(): string {
  const d = new Date(Date.now() + 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`;
}

function draftOf(routine: Routine | null, template: RoutineTemplate | undefined): Draft {
  const s = useSettingsStore.getState();
  const fallback = resolveDefaultModelChoice(
    s.default_model_choice,
    s.default_provider,
    s.default_model,
    useChatStore.getState().sessions,
  );
  const schedule = routine?.schedule ?? template?.schedule ?? { kind: "times", times: ["09:00"], days: [] };
  const every = schedule.kind === "interval" ? schedule.minutes : 360;
  return {
    name: routine?.name ?? template?.name.replace(/^Blank routine$/, "") ?? "",
    icon: routine?.icon ?? template?.icon ?? DEFAULT_ICON,
    prompt: routine?.prompt ?? template?.prompt ?? "",
    fields: {},
    provider: routine?.provider ?? (fallback.model ? fallback.provider : null),
    model: routine?.model ?? (fallback.model || null),
    agentId: routine?.agent_id ?? null,
    spaceId: routine?.space_id ?? null,
    think: routine?.think === true ? "on" : routine?.think === false ? "off" : "",
    kind: schedule.kind,
    times: schedule.kind === "times" ? schedule.times : ["09:00"],
    days: schedule.kind === "times" ? schedule.days : [],
    every: String(every % 60 === 0 ? every / 60 : every),
    everyUnit: every % 60 === 0 ? "hours" : "minutes",
    onceAt: schedule.kind === "once" ? schedule.at : inAnHour(),
    catchUp: routine?.catch_up ?? "once",
    output: routine?.output ?? template?.output ?? "new_chat",
    keepRuns: String(routine?.keep_runs ?? 20),
    approvals: routine?.approvals ?? template?.approvals ?? "skip",
    notify: routine?.notify ?? "problems",
    timeLimit: String(routine?.time_limit_min ?? 15),
  };
}

/** The schedule a draft describes, or what's wrong with it. */
function scheduleOf(d: Draft): RoutineSchedule | string {
  switch (d.kind) {
    case "manual":
      return { kind: "manual" };
    case "once":
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(d.onceAt) ? { kind: "once", at: d.onceAt } : "Pick the date and time it runs.";
    case "interval": {
      const n = Number(d.every);
      const minutes = d.everyUnit === "hours" ? n * 60 : n;
      if (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440) {
        return "Pick an interval from 15 minutes to 24 hours.";
      }
      return { kind: "interval", minutes };
    }
    case "times": {
      const times = [...new Set(d.times.filter((t) => /^\d{2}:\d{2}$/.test(t)))].sort();
      return times.length > 0 ? { kind: "times", times, days: [...d.days].sort() } : "Add at least one time of day.";
    }
  }
}

/**
 * The routine editor: a dialog of pages like the agent editor's. Opened from
 * the Routines page, `/routine new`, or a template; what it's open on lives in
 * `useRoutineStore.editor`.
 */
export function RoutineEditor() {
  const { confirm } = useConfirm();
  const target = useRoutineStore((s) => s.editor);
  const close = useRoutineStore((s) => s.closeEditor);
  const save = useRoutineStore((s) => s.save);
  const editing = target?.routine ?? null;
  const template = target?.template;
  const savedAgents = useAgentStore((s) => s.agents);
  const agents = useMemo(() => allAgents(savedAgents), [savedAgents]);
  const spaces = useSpaceStore((s) => s.spaces);

  const [tab, setTab] = useState<RoutineEditorTab>("prompt");
  const [d, setD] = useState<Draft>(() => draftOf(null, undefined));
  const [folder, setFolder] = useState<string | null>(null);
  // A new routine's folder, held by the app under this token until Create
  // claims it. A saved one's is set as soon as it's picked.
  const [folderToken, setFolderToken] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<(SaveError & { tab: RoutineEditorTab | null }) | null>(null);
  const baseline = useRef("");
  const nameId = useId();
  const promptId = useId();
  const keepId = useId();
  const limitId = useId();
  const modelId = useId();
  const timesId = useId();
  const everyId = useId();
  const onceId = useId();

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setD((prev) => ({ ...prev, [key]: value }));

  // Seed the fields for each opening: the routine's, a copy's, a template's
  // or a blank one's.
  useEffect(() => {
    if (!target) return;
    const seeded = draftOf(target.routine ?? target.copyOf ?? null, target.template);
    if (target.copyOf) seeded.name = `${target.copyOf.name} (copy)`;
    setD(seeded);
    baseline.current = JSON.stringify(seeded);
    setFolder(target.routine?.workspace_root ?? null);
    setFolderToken(null);
    setTab(target.tab ?? "prompt");
    setError(null);
    // A folder picked here and not saved is no longer held for anyone.
    return () => void discardAgentWorkspace().catch(() => {});
  }, [target]);

  // Save's message goes once something is edited.
  useEffect(() => setError(null), [d]);

  const dirty =
    !!target && (JSON.stringify(d) !== baseline.current || !!folderToken || (!editing && !!target.copyOf));
  const usedFields = !editing && !target?.copyOf ? (template?.fields ?? []) : [];

  const requestClose = async (): Promise<boolean> => {
    if (saving) return false;
    if (
      dirty &&
      !(await confirm({
        title: "Discard unsaved changes?",
        body: editing ? "Your edits to this routine haven't been saved." : "This routine hasn't been saved yet.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        destructive: true,
      }))
    ) {
      return false;
    }
    close();
    return true;
  };

  // A problem names its page, and the field to put the caret in.
  const inputOf = (): RoutineInput | { message: string; tab: RoutineEditorTab; field: string } => {
    const name = d.name.trim();
    if (!name) return { message: "Give the routine a name.", tab: "prompt", field: nameId };
    const missing = missingFields(usedFields, d.fields);
    if (missing.length > 0) {
      const first = usedFields.find((f) => f.label === missing[0])!;
      return { message: `Fill in ${missing.join(" and ")}.`, tab: "prompt", field: `${promptId}-${first.key}` };
    }
    const prompt = fillTemplate(d.prompt, usedFields, d.fields).trim();
    if (!prompt) return { message: "Write the prompt the routine sends.", tab: "prompt", field: promptId };
    if (!d.provider || !d.model) return { message: "Pick the model the routine runs with.", tab: "run", field: modelId };
    const schedule = scheduleOf(d);
    if (typeof schedule === "string") {
      const field = d.kind === "once" ? onceId : d.kind === "interval" ? everyId : timesId;
      return { message: schedule, tab: "schedule", field };
    }
    const keep = Number(d.keepRuns);
    if (!Number.isInteger(keep) || keep < 0 || keep > 500) {
      return { message: "Keep from 0 (all) to 500 run chats.", tab: "behaviour", field: keepId };
    }
    const limit = Number(d.timeLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 240) {
      return { message: "Pick a time limit from 1 to 240 minutes.", tab: "behaviour", field: limitId };
    }
    return {
      ...(editing ? { id: editing.id } : {}),
      name,
      icon: d.icon,
      prompt,
      provider: d.provider,
      model: d.model,
      agent_id: d.agentId,
      space_id: d.spaceId,
      think: d.think === "" ? null : d.think === "on",
      schedule,
      enabled: editing?.enabled ?? true,
      output: d.output,
      keep_runs: keep,
      approvals: d.approvals,
      catch_up: d.catchUp,
      notify: d.notify,
      time_limit_min: limit,
      template_id: editing?.template_id ?? target?.copyOf?.template_id ?? template?.id ?? null,
    };
  };

  const handleSave = async () => {
    const input = inputOf();
    if ("message" in input) {
      setTab(input.tab);
      setError(input);
      window.setTimeout(() => document.getElementById(input.field)?.focus(), 0);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await save(input);
      if (folderToken) {
        try {
          await claimRoutineFolder(saved.id, folderToken);
          await useRoutineStore.getState().refresh();
        } catch (e) {
          useToastStore.getState().push({
            kind: "error",
            title: "The routine was saved, but not its folder",
            body: e instanceof Error ? e.message : String(e),
          });
        }
      }
      close();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), tab: null });
    } finally {
      setSaving(false);
    }
  };

  // The backend gave the folder to a "Same chat" routine's chat as well, or
  // took it away: show that there too.
  const showFolder = async (id: string, root: string | null) => {
    setFolder(root);
    await useRoutineStore.getState().refresh();
    const saved = useRoutineStore.getState().routines.find((r) => r.id === id);
    if (saved?.output === "same_chat" && saved.session_id) {
      useChatStore.getState().showWorkspace(saved.session_id, root);
    }
  };

  const pickFolder = async () => {
    try {
      if (!editing) {
        const held = await pickAgentWorkspace(null);
        if (held) {
          setFolder(held.path);
          setFolderToken(held.token);
        }
        return;
      }
      const picked = await pickRoutineFolder(editing.id);
      if (picked) void showFolder(editing.id, picked);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), tab: "run" });
    }
  };

  const removeFolder = async () => {
    if (!editing) {
      setFolder(null);
      setFolderToken(null);
      return;
    }
    try {
      await clearRoutineFolder(editing.id);
      void showFolder(editing.id, null);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), tab: "run" });
    }
  };

  const agent = findAgent(d.agentId, savedAgents);
  const AgentIcon = agent ? agentIcon(agent.icon) : null;
  const space = spaces.find((s) => s.id === d.spaceId) ?? null;
  const schedule = scheduleOf(d);
  const Preview = agentIcon(d.icon);
  const pages = PAGES.filter((p) => p.value !== "runs" || editing);

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && void requestClose()}>
      <DialogContent className="max-w-4xl gap-0 overflow-hidden p-0">
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as RoutineEditorTab)}
          orientation="vertical"
          className="flex h-[640px] max-h-[85vh] min-w-0"
        >
          <div className="flex w-56 shrink-0 flex-col border-r border-foreground/[0.06] p-3">
            <div className="flex items-center gap-3 px-2 pb-5 pt-1.5">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                <Preview className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <DialogTitle
                  title={d.name.trim() || undefined}
                  className={cn("truncate text-base tracking-tight", !d.name.trim() && "text-foreground/45")}
                >
                  {d.name.trim() || "Untitled routine"}
                </DialogTitle>
                <DialogDescription className="text-xs text-foreground/50">
                  {editing ? "Routine" : template && template.id !== "blank" ? "From a template" : "New routine"}
                </DialogDescription>
              </div>
            </div>
            <TabsList className="!flex !h-auto !flex-col !items-stretch !justify-start !gap-0.5 !rounded-none !border-0 !bg-transparent !p-0 !backdrop-blur-none text-foreground/70 shadow-none">
              {pages.map(({ value, label, icon: Icon }) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="group relative !justify-start gap-2.5 rounded-xl px-3 py-2 text-sm font-normal text-foreground/65 shadow-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground data-[state=active]:!bg-foreground/10 data-[state=active]:text-foreground data-[state=active]:shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                >
                  <Icon className="h-4 w-4 shrink-0 text-foreground/55 transition-colors group-hover:text-foreground/85 group-data-[state=active]:text-primary" />
                  <span>{label}</span>
                  {error?.tab === value && (
                    <span className="ml-auto h-1.5 w-1.5 rounded-full bg-destructive">
                      <span className="sr-only">(has a problem)</span>
                    </span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            {/* Keyed by page, so each one opens at its top. */}
            <div key={tab} className="min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-6 pr-14 [scrollbar-gutter:stable]">
              <EditorPage value="prompt">
                <EditorField label="Icon and Name" htmlFor={nameId}>
                  <div className="flex items-center gap-2">
                    <IconPicker value={d.icon} onChange={(v) => set("icon", v)} />
                    <Input
                      id={nameId}
                      value={d.name}
                      onChange={(e) => set("name", e.target.value)}
                      placeholder="e.g. Morning briefing"
                      maxLength={80}
                      autoFocus
                      {...invalid(error, nameId)}
                    />
                  </div>
                  <FieldError error={error} id={nameId} />
                </EditorField>
                {usedFields.map((f) => (
                  <EditorField key={f.key} label={f.label} htmlFor={`${promptId}-${f.key}`}>
                    <Input
                      id={`${promptId}-${f.key}`}
                      value={d.fields[f.key] ?? ""}
                      onChange={(e) => set("fields", { ...d.fields, [f.key]: e.target.value })}
                      placeholder={f.placeholder}
                      {...invalid(error, `${promptId}-${f.key}`)}
                    />
                    <FieldError error={error} id={`${promptId}-${f.key}`} />
                  </EditorField>
                ))}
                <EditorField
                  label="Prompt"
                  htmlFor={promptId}
                  hint={
                    usedFields.length > 0
                      ? "The fields above fill in its blanks when you save."
                      : "{{LAST_RUN}} becomes the last successful run's date and time; {{CURRENT_DATE}} and {{CURRENT_TIME}} the run's own. Your saved snippet variables are filled in too."
                  }
                >
                  <Textarea
                    id={promptId}
                    value={d.prompt}
                    onChange={(e) => set("prompt", e.target.value)}
                    placeholder="e.g. Search the news from the last day on my topics and give me five bullets with links."
                    className="min-h-[240px] resize-y leading-relaxed"
                    {...invalid(error, promptId)}
                  />
                  <FieldError error={error} id={promptId} />
                </EditorField>
              </EditorPage>

              <EditorPage value="schedule">
                <Segmented<ScheduleKind>
                  label="How it's scheduled"
                  value={d.kind}
                  options={[
                    ["times", "At set times"],
                    ["interval", "Every"],
                    ["once", "Once"],
                    ["manual", "By hand"],
                  ]}
                  onChange={(v) => set("kind", v)}
                />
                {d.kind === "times" && (
                  <>
                    <EditorField label="Times of day">
                      <div className="flex flex-wrap items-center gap-2">
                        {d.times.map((t, i) => (
                          <div key={i} className="flex items-center gap-1">
                            <DateTimeInput
                              id={i === 0 ? timesId : undefined}
                              type="time"
                              aria-label={`Time ${i + 1}`}
                              value={t}
                              onChange={(v) => set("times", d.times.map((x, j) => (j === i ? v : x)))}
                              className="w-32"
                              {...(i === 0 && invalid(error, timesId))}
                            />
                            {d.times.length > 1 && (
                              <button
                                type="button"
                                aria-label={`Remove ${t}`}
                                onClick={() => set("times", d.times.filter((_, j) => j !== i))}
                                className="rounded-md p-1 text-foreground/40 hover:bg-foreground/10 hover:text-foreground"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        ))}
                        {d.times.length < MAX_TIMES && (
                          <Button variant="ghost" size="sm" onClick={() => set("times", [...d.times, "18:00"])}>
                            <Plus />
                            Add a time
                          </Button>
                        )}
                      </div>
                      <FieldError error={error} id={timesId} />
                    </EditorField>
                    <EditorField label="Days" hint="None picked means every day.">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {DAYS.map((day, i) => {
                          const n = i + 1;
                          const on = d.days.includes(n);
                          return (
                            <button
                              key={day}
                              type="button"
                              aria-pressed={on}
                              onClick={() => set("days", on ? d.days.filter((x) => x !== n) : [...d.days, n])}
                              className={cn(
                                "h-8 w-11 rounded-lg border text-xs transition-colors",
                                on
                                  ? "border-primary/40 bg-primary/10 text-foreground"
                                  : "border-foreground/10 text-foreground/60 hover:text-foreground",
                              )}
                            >
                              {day}
                            </button>
                          );
                        })}
                        <span className="mx-1 h-5 w-px bg-foreground/10" />
                        <Button variant="ghost" size="sm" onClick={() => set("days", [1, 2, 3, 4, 5])}>
                          Weekdays
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => set("days", [])}>
                          Every day
                        </Button>
                      </div>
                    </EditorField>
                  </>
                )}
                {d.kind === "interval" && (
                  <EditorField label="Every" htmlFor={everyId} hint="Counted from when the routine was created. 15 minutes at the shortest.">
                    <div className="flex items-center gap-2">
                      <NumberInput
                        id={everyId}
                        min={1}
                        max={d.everyUnit === "hours" ? 24 : 1440}
                        step={1}
                        value={d.every}
                        onChange={(e) => set("every", e.target.value)}
                        className="w-28"
                        {...invalid(error, everyId)}
                      />
                      <Segmented<"minutes" | "hours">
                        label="Unit"
                        value={d.everyUnit}
                        options={[
                          ["minutes", "minutes"],
                          ["hours", "hours"],
                        ]}
                        onChange={(v) => set("everyUnit", v)}
                      />
                    </div>
                    <FieldError error={error} id={everyId} />
                  </EditorField>
                )}
                {d.kind === "once" && (
                  <EditorField label="On" htmlFor={onceId} hint="It switches itself off once it has run.">
                    <DateTimeInput
                      id={onceId}
                      type="datetime-local"
                      value={d.onceAt}
                      onChange={(v) => set("onceAt", v)}
                      className="w-60"
                      {...invalid(error, onceId)}
                    />
                    <FieldError error={error} id={onceId} />
                  </EditorField>
                )}
                {d.kind === "manual" && (
                  <p className="text-[13px] text-foreground/60">It runs only when you press Run now.</p>
                )}
                {typeof schedule !== "string" && (
                  <p className="text-[13px] text-foreground/70">
                    <span className="text-foreground/45">Runs: </span>
                    {scheduleText(schedule)}
                  </p>
                )}
                {d.kind !== "manual" && (
                  <>
                    <Separator />
                    <SettingRow
                      label="If Loach wasn't running"
                      hint="Closed or asleep at the time: run once when it's next open (only for times in the last week), or skip it."
                    >
                      <Segmented<RoutineCatchUp>
                        label="If Loach wasn't running"
                        value={d.catchUp}
                        options={[
                          ["once", "Run once"],
                          ["skip", "Skip it"],
                        ]}
                        onChange={(v) => set("catchUp", v)}
                      />
                    </SettingRow>
                  </>
                )}
              </EditorPage>

              <EditorPage value="run">
                <EditorField label="Model">
                  <DefaultModelPicker
                    provider={d.provider}
                    model={d.model}
                    onChange={(p, m) => setD((prev) => ({ ...prev, provider: p, model: m }))}
                    unpinnedLabel="Pick a model"
                    allowUnpinned={false}
                    id={modelId}
                  />
                  <FieldError error={error} id={modelId} />
                </EditorField>
                <EditorField label="Agent" hint="Its instructions, tools and round limit apply to each run.">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" className="h-10 w-full justify-start gap-2 font-normal">
                        {AgentIcon && <AgentIcon className="h-4 w-4 text-primary" />}
                        <span className="truncate">{agent?.name ?? (d.agentId ? "Deleted agent" : "No agent")}</span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="max-h-80 min-w-[--radix-dropdown-menu-trigger-width] overflow-y-auto">
                      <DropdownMenuItem onSelect={() => set("agentId", null)}>No agent</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {agents.map((a) => {
                        const Icon = agentIcon(a.icon);
                        return (
                          <DropdownMenuItem
                            key={a.id}
                            onSelect={() =>
                              setD((prev) => ({
                                ...prev,
                                agentId: a.id,
                                // As a chat does: an agent with a model brings it.
                                ...(a.provider && a.model ? { provider: a.provider, model: a.model } : {}),
                              }))
                            }
                          >
                            <Icon className="h-4 w-4" />
                            {a.name}
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </EditorField>
                <EditorField label="Space" hint="Its instructions, files and memory join each run's chat.">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" className="h-10 w-full justify-start font-normal">
                        <span className="truncate">{space?.name ?? (d.spaceId ? "Deleted Space" : "No Space")}</span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="max-h-80 min-w-[--radix-dropdown-menu-trigger-width] overflow-y-auto">
                      <DropdownMenuItem onSelect={() => set("spaceId", null)}>No Space</DropdownMenuItem>
                      {spaces.length > 0 && <DropdownMenuSeparator />}
                      {spaces.map((s) => (
                        <DropdownMenuItem key={s.id} onSelect={() => set("spaceId", s.id)}>
                          {s.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </EditorField>
                <SettingRow label="Thinking" hint="Whether the model reasons before it answers, where it can.">
                  <Segmented<"" | "on" | "off">
                    label="Thinking"
                    value={d.think}
                    options={[
                      ["", "Model's default"],
                      ["on", "On"],
                      ["off", "Off"],
                    ]}
                    onChange={(v) => set("think", v)}
                  />
                </SettingRow>
                <Separator />
                <EditorField
                  label="Project folder"
                  hint={`The folder its file tools work in.${editing ? " Saved as soon as you pick it." : ""} Without one, an agent's own folder is used.`}
                >
                  <div className="flex items-center gap-2">
                    <span className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2 text-[13px]">
                      <Folder className="h-4 w-4 shrink-0 text-foreground/45" />
                      <span className={cn("truncate", !folder && "text-foreground/45")} title={folder ?? undefined}>
                        {folder ?? "None"}
                      </span>
                    </span>
                    <Button variant="outline" onClick={() => void pickFolder()}>
                      {folder ? "Change…" : "Pick…"}
                    </Button>
                    {folder && (
                      <Button variant="ghost" onClick={() => void removeFolder()}>
                        Remove
                      </Button>
                    )}
                  </div>
                </EditorField>
              </EditorPage>

              <EditorPage value="behaviour">
                <SettingRow
                  label="Each run"
                  hint="A new chat each time, filed in a sidebar folder named after the routine, or one chat every run adds to, with older runs summarised once it gets long."
                >
                  <Segmented<RoutineOutput>
                    label="Each run"
                    value={d.output}
                    options={[
                      ["new_chat", "New chat"],
                      ["same_chat", "Same chat"],
                    ]}
                    onChange={(v) => set("output", v)}
                  />
                </SettingRow>
                {d.output === "new_chat" && (
                  <EditorField
                    label="Run chats kept"
                    htmlFor={keepId}
                    hint="Older run chats are archived, not deleted. Pinned ones and ones you replied in are never touched. 0 keeps all."
                  >
                    <NumberInput
                      id={keepId}
                      min={0}
                      max={500}
                      step={1}
                      value={d.keepRuns}
                      onChange={(e) => set("keepRuns", e.target.value)}
                      className="w-28"
                      {...invalid(error, keepId)}
                    />
                    <FieldError error={error} id={keepId} />
                  </EditorField>
                )}
                <Separator />
                <SettingRow
                  label="Tools that need approval"
                  hint="Nobody is watching a run. Skip it: the call is refused and the run marked for your attention. Wait for me: the usual card, refused after 10 minutes."
                >
                  <Segmented<RoutineApprovals>
                    label="Tools that need approval"
                    value={d.approvals}
                    options={[
                      ["skip", "Skip it"],
                      ["wait", "Wait for me"],
                    ]}
                    onChange={(v) => set("approvals", v)}
                  />
                </SettingRow>
                <SettingRow label="Notify me" hint="A system notification when a run finishes.">
                  <Segmented<RoutineNotify>
                    label="Notify me"
                    value={d.notify}
                    options={[
                      ["always", "Always"],
                      ["problems", "On problems"],
                      ["never", "Never"],
                    ]}
                    onChange={(v) => set("notify", v)}
                  />
                </SettingRow>
                <EditorField label="Time limit" htmlFor={limitId} hint="A run still going this long after it started is stopped.">
                  <div className="flex items-center gap-3">
                    <NumberInput
                      id={limitId}
                      min={1}
                      max={240}
                      step={1}
                      value={d.timeLimit}
                      onChange={(e) => set("timeLimit", e.target.value)}
                      className="w-28"
                      {...invalid(error, limitId)}
                    />
                    <span className="text-xs text-foreground/50">minutes</span>
                  </div>
                  <FieldError error={error} id={limitId} />
                </EditorField>
              </EditorPage>

              {editing && (
                <EditorPage value="runs">
                  <RunsList routineId={editing.id} active={tab === "runs"} onOpenChat={async (id) => {
                    if (!(await requestClose())) return;
                    openRoutineChat(id);
                  }} />
                </EditorPage>
              )}
            </div>

            <div className="flex items-center gap-2 border-t border-foreground/[0.06] px-8 py-3.5">
              <p
                role={error ? "alert" : undefined}
                className={cn("mr-auto flex min-w-0 items-center gap-2 text-xs", error ? "text-destructive" : "text-foreground/50")}
              >
                {error ? (
                  <>
                    <CircleAlert className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0">{error.message}</span>
                  </>
                ) : (
                  dirty && (
                    <>
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                      Unsaved changes
                    </>
                  )
                )}
              </p>
              <Button variant="ghost" onClick={() => void requestClose()}>
                Cancel
              </Button>
              <Button
                onClick={() => void handleSave()}
                disabled={saving || (!!editing && !dirty)}
                className="min-w-[88px]"
              >
                {editing ? (saving ? "Saving…" : "Save") : saving ? "Creating…" : "Create routine"}
              </Button>
            </div>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

/** One of the editor's pages: its title and line, then its fields. */
function EditorPage({ value, children }: { value: RoutineEditorTab; children: React.ReactNode }) {
  const page = PAGES.find((p) => p.value === value)!;
  return (
    <TabsContent value={value} className="mt-0 focus-visible:ring-0 focus-visible:ring-offset-0">
      <header className="mb-7">
        <SectionTitle>{page.label}</SectionTitle>
        <p className={cn(HINT, "text-[13px] text-foreground/55")}>{page.blurb}</p>
      </header>
      <div className="space-y-7">{children}</div>
    </TabsContent>
  );
}

const TRIGGERS: Record<RoutineRun["trigger"], string> = {
  scheduled: "Scheduled",
  catch_up: "Catch-up",
  manual: "Run now",
};

/** A routine's runs, newest first, loaded when the page is shown and again
 *  when the routines are: as a run starts or ends, and at each poll. */
function RunsList({
  routineId,
  active,
  onOpenChat,
}: {
  routineId: string;
  active: boolean;
  onOpenChat: (sessionId: string) => void;
}) {
  const [runs, setRuns] = useState<RoutineRun[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const sessions = useChatStore((s) => s.sessions);
  const routines = useRoutineStore((s) => s.routines);

  useEffect(() => {
    if (!active) return;
    let stale = false;
    listRoutineRuns(routineId, 50)
      .then((r) => {
        if (stale) return;
        setRuns(r);
        setFailed(null);
      })
      .catch((e) => !stale && setFailed(e instanceof Error ? e.message : String(e)));
    return () => {
      stale = true;
    };
  }, [routineId, active, routines]);

  if (failed) return <p className="text-[13px] text-destructive">Couldn't list the runs: {failed}</p>;
  if (!runs) return <Loader2 className="h-4 w-4 animate-spin text-foreground/45" />;
  if (runs.length === 0) return <p className="text-[13px] text-foreground/55">It hasn't run yet.</p>;
  const now = Date.now();
  return (
    <ul className="divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10">
      {runs.map((r) => {
        const chatExists = !!r.session_id && sessions.some((s) => s.id === r.session_id);
        return (
          <li key={r.id} className="flex items-start gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[13px]">
                <span className="text-foreground/85">{runTimeText(r.scheduled_for ?? r.started_at, now)}</span>
                <span className="rounded-full bg-foreground/[0.06] px-2 py-px text-2xs text-foreground/60">{TRIGGERS[r.trigger]}</span>
                <RunStatus run={r} />
                {r.finished_at && r.status !== "skipped" && (
                  <span className="text-2xs text-foreground/45">{runLengthText(r.finished_at - r.started_at)}</span>
                )}
              </div>
              {r.detail && <p className={HINT}>{r.detail}</p>}
            </div>
            {chatExists && (
              <Button variant="ghost" size="sm" onClick={() => onOpenChat(r.session_id!)}>
                <MessageSquare />
                Open chat
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
