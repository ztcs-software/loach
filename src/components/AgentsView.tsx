import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  CircleDashed,
  Copy,
  Cpu,
  Download,
  Eye,
  Folder,
  IdCard,
  Layers,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Puzzle,
  Repeat,
  ScrollText,
  Trash2,
  Upload,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NumberInput } from "@/components/ui/number-input";
import {
  EmptyState,
  ErrorState,
  LoadingGrid,
  PAGE_GRID,
  Page,
  PageHeader,
  PageToolbar,
  SectionHeading,
} from "@/components/ui/page";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ConfirmDialog";
import { DefaultModelPicker } from "@/components/DefaultModelPicker";
import { SectionTitle } from "@/components/settings/shared";
import { SkillsActions, SkillsTab } from "@/components/settings/SkillsTab";
import {
  ASK_USER_TOGGLE,
  DELEGATE_TOGGLE,
  PLAN_TOGGLE,
  RUN_SCRIPT_TOGGLE,
  SEARCH_CHATS_TOGGLE,
  SEARCH_SOURCES_TOGGLE,
  TOOL_TOGGLES,
  WEB_SEARCH_TOGGLE,
} from "@/components/settings/ToolToggles";
import {
  AGENT_ICONS,
  DEFAULT_AGENT_ICON,
  DEFAULT_MAX_ROUNDS,
  MAX_AGENT_SKILLS,
  MAX_DESCRIPTION_CHARS,
  MAX_ROUNDS_LIMIT,
  agentIcon,
  agentSkills,
  agentStarters,
  agentToolIds,
  allAgents,
  copyFields,
  type AgentView,
} from "@/lib/agents";
import { getTone, TONES } from "@/lib/tones";
import {
  claimAgentWorkspace,
  clearAgentWorkspace,
  exportAgent,
  importAgent,
  mcpTools,
  discardAgentWorkspace,
  pickAgentWorkspace,
} from "@/lib/tauri";
import { cn, radioGroupKeys } from "@/lib/utils";
import { LibraryPicker, type LibrarySelection } from "@/components/library/LibraryPicker";
import { DatasetIcon, ItemIcon } from "@/components/library/libraryUi";
import { useAgentStore } from "@/stores/agentStore";
import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { pickerLabel } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSkillStore } from "@/stores/skillStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import type { AgentFields, LibrarySource, McpToolsOverview, ProviderId, SkillCatalog } from "@/types";

type AgentsTab = "agents" | "skills";

const TAB_KEY = "loach.agents.tab";

/** An agent that sets no model — on its card and in the editor's picker. */
const CHATS_MODEL_LABEL = "Chat's model";

/** The tab the user last picked, else Agents. */
function readTab(): AgentsTab {
  try {
    return localStorage.getItem(TAB_KEY) === "skills" ? "skills" : "agents";
  } catch {
    return "agents";
  }
}

function toastError(title: string, e: unknown) {
  useToastStore.getState().push({
    kind: "error",
    title,
    body: e instanceof Error ? e.message : String(e),
  });
}

/** Start a fresh chat as `agentId`. */
async function startChatWith(agentId: string) {
  useSpaceStore.getState().setViewingSpace(null);
  useUIStore.getState().setSidebarTab("chats");
  useUIStore.getState().setPendingAgent({ id: agentId });
  try {
    await useChatStore.getState().newSession({ spaceId: null });
  } catch (e) {
    toastError("Couldn't start the chat", e);
  }
}

/**
 * Agents & Skills — the sidebar tab. A switch at the top flips between the
 * agents (built-in and the user's own) and the installed Agent Skills,
 * which used to live under Settings.
 */
/** Read an agent file into a new agent's editor; nothing is saved until the
 *  user saves it there. */
async function importAgentFile() {
  try {
    const imported = await importAgent();
    if (imported) {
      useAgentStore.getState().openEditor(null, { draft: imported.fields, notes: imported.notes });
    }
  } catch (e) {
    toastError("Couldn't import the agent", e);
  }
}

export function AgentsView() {
  const [tab, setTabState] = useState<AgentsTab>(readTab);
  const setTab = (t: AgentsTab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* remembered tab is a convenience */
    }
  };
  const openEditor = useAgentStore((s) => s.openEditor);
  // The editor belongs to this page: leaving it closes the editor, which
  // would otherwise pop up again, reset, on the next visit. Only on really
  // leaving, as in RoutinesView: search opens it just before the page mounts.
  useEffect(
    () => () => {
      if (useUIStore.getState().sidebarTab !== "agents") useAgentStore.getState().closeEditor();
    },
    [],
  );
  return (
    <Page after={<AgentEditorDialog />}>
      {/* One text for both tabs, and each tab's buttons — the same height —
          on the title row, so the tabs below stay put. */}
      <PageHeader
        icon={Bot}
        title="Agents & Skills"
        description="Agents are saved setups for a kind of work: instructions, a model and tools. Pick one for a chat from the composer's agent picker or by typing @. Skills teach the model a kind of task."
        actions={
          tab === "agents" ? (
            <>
              <Button variant="outline" onClick={() => void importAgentFile()}>
                <Upload />
                Import
              </Button>
              <Button onClick={() => openEditor(null)}>
                <Plus />
                New agent
              </Button>
            </>
          ) : (
            <SkillsActions />
          )
        }
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as AgentsTab)}>
        <PageToolbar>
          <TabsList>
            <TabsTrigger value="agents">Agents</TabsTrigger>
            <TabsTrigger value="skills">Skills</TabsTrigger>
          </TabsList>
        </PageToolbar>
        <TabsContent value="agents" className="mt-0">
          <AgentsGrid />
        </TabsContent>
        <TabsContent value="skills" className="mt-0">
          <SkillsTab />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

function AgentsGrid() {
  const { confirm } = useConfirm();
  const saved = useAgentStore((s) => s.agents);
  const hydrated = useAgentStore((s) => s.hydrated);
  const loadError = useAgentStore((s) => s.error);
  const hydrate = useAgentStore((s) => s.hydrate);
  const remove = useAgentStore((s) => s.remove);
  const openEditor = useAgentStore((s) => s.openEditor);
  const usage = useAgentStore((s) => s.usage);
  const loadUsage = useAgentStore((s) => s.loadUsage);
  const agents = useMemo(() => allAgents(saved), [saved]);
  const mine = agents.filter((a) => !a.builtIn);
  const builtIn = agents.filter((a) => a.builtIn);

  // Counted afresh each time the page opens: chats come and go elsewhere.
  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const handleDelete = async (agent: AgentView) => {
    const used = usageLabel(usage[agent.id]);
    const ok = await confirm({
      title: `Delete “${agent.name}”?`,
      body: used
        ? `The agent is removed permanently. It's used by ${used}, which carry on without an agent.`
        : "The agent is removed permanently. No chat or Space uses it.",
      confirmLabel: "Delete agent",
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove(agent.id);
    } catch (e) {
      toastError("Couldn't delete the agent", e);
    }
  };

  const handleExport = async (agent: AgentView) => {
    try {
      const path = await exportAgent(agent.id);
      if (path) useToastStore.getState().push({ kind: "info", title: "Agent exported", body: path });
    } catch (e) {
      toastError("Couldn't export the agent", e);
    }
  };

  const card = (agent: AgentView) => (
    <AgentCard
      key={agent.id}
      agent={agent}
      usage={usage[agent.id]}
      used={usageLabel(usage[agent.id])}
      onOpen={() => openEditor(agent)}
      onChat={() => void startChatWith(agent.id)}
      onCopy={() => openEditor(null, { draft: copyFields(agent), copyOf: agent.builtIn ? undefined : agent.id })}
      onExport={agent.builtIn ? undefined : () => void handleExport(agent)}
      onDelete={agent.builtIn ? undefined : () => void handleDelete(agent)}
    />
  );

  return (
    <div className="space-y-10">
      <section>
        <SectionHeading title="Your agents" count={hydrated && !loadError ? mine.length : undefined} />
        {!hydrated ? (
          <LoadingGrid count={3} />
        ) : loadError ? (
          <ErrorState title="Couldn't load your agents" message={loadError} onRetry={() => void hydrate()} />
        ) : mine.length === 0 ? (
          <EmptyState
            compact
            icon={<Bot className="h-5 w-5 text-foreground/45" />}
            title="No agents of your own yet"
            description="Make one for a job you do often — a read-only code reviewer, a researcher with web tools, a writer on a bigger model."
            action={
              <Button onClick={() => openEditor(null)}>
                <Plus />
                Create your first agent
              </Button>
            }
          />
        ) : (
          <div className={PAGE_GRID}>{mine.map(card)}</div>
        )}
      </section>
      <section>
        <SectionHeading title="Built-in" count={builtIn.length} />
        <div className={PAGE_GRID}>{builtIn.map(card)}</div>
      </section>
    </div>
  );
}

function MetaChip({ icon, children, title }: { icon: React.ReactNode; children: React.ReactNode; title?: string }) {
  return (
    <span
      className="inline-flex max-w-[18ch] items-center gap-1 truncate rounded-full bg-foreground/[0.06] px-2 py-0.5 text-foreground/65"
      title={title}
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** "3 chats and 1 Space", or null when nothing uses the agent. */
function usageLabel(u: { chats: number; spaces: number } | undefined): string | null {
  if (!u) return null;
  const parts = [
    u.chats > 0 ? `${u.chats} chat${u.chats === 1 ? "" : "s"}` : null,
    u.spaces > 0 ? `${u.spaces} Space${u.spaces === 1 ? "" : "s"}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" and ") : null;
}

function toolsLabel(agent: AgentView): string {
  // Sub-agents it may hand tasks to (`agent:<id>`) aren't tools.
  const ids = agentToolIds(agent)?.filter((id) => !id.startsWith("agent:")) ?? null;
  if (ids === null) return "All tools";
  if (ids.length === 0) return "No tools";
  return `${ids.length} tool${ids.length === 1 ? "" : "s"}`;
}

function AgentCard({
  agent,
  usage,
  used,
  onOpen,
  onChat,
  onCopy,
  onExport,
  onDelete,
}: {
  agent: AgentView;
  /** How many chats and Spaces use it, and the same in words (or null). */
  usage: { chats: number; spaces: number } | undefined;
  used: string | null;
  onOpen: () => void;
  onChat: () => void;
  /** A new agent from this one: a copy, or a built-in one customized. */
  onCopy: () => void;
  onExport?: () => void;
  onDelete?: () => void;
}) {
  const Icon = agentIcon(agent.icon);
  return (
    <article className="group relative flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]">
      {/* Opening the agent is a button stretched over the card, under its
          Chat and ⋯ buttons, as on a snippet's card. */}
      <button
        type="button"
        onClick={onOpen}
        aria-label={agent.builtIn ? `View agent: ${agent.name}` : `Edit agent: ${agent.name}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {/* Centred: the name is one line, which at the top sat 7px above the
          icon's middle. */}
      <header className="flex items-center gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-1 text-md font-semibold text-foreground/90">{agent.name}</h3>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Agent actions"
              className="relative -m-1 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onChat}>
              <MessageSquarePlus className="h-4 w-4" /> New chat
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpen}>
              {agent.builtIn ? <Eye className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
              {agent.builtIn ? "View" : "Edit"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onCopy}>
              <Copy className="h-4 w-4" /> {agent.builtIn ? "Customize" : "Duplicate"}
            </DropdownMenuItem>
            {onExport && (
              <DropdownMenuItem onSelect={onExport}>
                <Download className="h-4 w-4" /> Export
              </DropdownMenuItem>
            )}
            {onDelete && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onDelete} className="text-destructive focus:text-destructive">
                  <Trash2 className="h-4 w-4" /> Delete
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-[13px] leading-relaxed text-foreground/60">
        {agent.description || agent.instructions.trim() || "No instructions."}
      </p>

      <div className="flex-1" />

      <footer className="mt-4 flex items-center justify-between gap-2 border-t border-foreground/[0.06] pt-3">
        {/* Above the stretched button, so the chips' tooltips show; a click
            on them still opens the agent. */}
        <div onClick={onOpen} className="relative flex min-w-0 cursor-pointer flex-wrap items-center gap-1.5 text-2xs">
          <MetaChip icon={<Cpu className="h-2.5 w-2.5 shrink-0" />} title={agent.model ? `${pickerLabel(agent.provider)} · ${agent.model}` : undefined}>
            {agent.model ?? CHATS_MODEL_LABEL}
          </MetaChip>
          <MetaChip icon={<Wrench className="h-2.5 w-2.5 shrink-0" />}>{toolsLabel(agent)}</MetaChip>
          {agentSkills(agent).length > 0 && (
            <MetaChip
              icon={<Puzzle className="h-2.5 w-2.5 shrink-0" />}
              title={`Preloads ${agentSkills(agent).join(", ")}`}
            >
              {agentSkills(agent).length} skill{agentSkills(agent).length === 1 ? "" : "s"}
            </MetaChip>
          )}
          <MetaChip icon={<Repeat className="h-2.5 w-2.5 shrink-0" />} title="Tool rounds per reply">
            {agent.max_rounds} round{agent.max_rounds === 1 ? "" : "s"}
          </MetaChip>
          {agent.delegatable && (
            <MetaChip
              icon={<Bot className="h-2.5 w-2.5 shrink-0" />}
              title="Other chats' models can hand it tasks"
            >
              Sub-agent
            </MetaChip>
          )}
          {(usage?.chats ?? 0) > 0 && (
            <MetaChip icon={<MessagesSquare className="h-2.5 w-2.5 shrink-0" />} title={`Used by ${used}`}>
              {usage!.chats} chat{usage!.chats === 1 ? "" : "s"}
            </MetaChip>
          )}
          {(usage?.spaces ?? 0) > 0 && (
            <MetaChip icon={<Layers className="h-2.5 w-2.5 shrink-0" />} title={`Used by ${used}`}>
              {usage!.spaces} Space{usage!.spaces === 1 ? "" : "s"}
            </MetaChip>
          )}
        </div>
        <Button size="sm" variant="outline" onClick={onChat} className="relative h-8 shrink-0 gap-1 rounded-lg px-3 text-xs">
          <MessageSquarePlus className="h-3 w-3" />
          Chat
        </Button>
      </footer>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

/** The model settings the editor offers, as typed. Empty = not set. */
interface ParamDraft {
  temperature: string;
  top_p: string;
  num_ctx: string;
  max_tokens: string;
  think: "" | "on" | "off";
}

const EMPTY_PARAMS: ParamDraft = { temperature: "", top_p: "", num_ctx: "", max_tokens: "", think: "" };

/** The number settings the editor offers: what Save accepts, and the arrows' step. */
const PARAM_FIELDS: {
  key: keyof Omit<ParamDraft, "think">;
  label: string;
  min: number;
  max: number;
  step: number;
  integer: boolean;
}[] = [
  { key: "temperature", label: "Temperature", min: 0, max: 2, step: 0.05, integer: false },
  { key: "top_p", label: "Top P", min: 0, max: 1, step: 0.05, integer: false },
  { key: "num_ctx", label: "Context length", min: 256, max: 1_048_576, step: 1024, integer: true },
  { key: "max_tokens", label: "Max tokens", min: 1, max: 1_048_576, step: 256, integer: true },
];

function parseParamsJson(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function draftOf(json: string | null): ParamDraft {
  const p = parseParamsJson(json);
  const str = (v: unknown) => (typeof v === "number" ? String(v) : "");
  return {
    temperature: str(p.temperature),
    top_p: str(p.top_p),
    num_ctx: str(p.num_ctx),
    max_tokens: str(p.max_tokens),
    think: p.think === true ? "on" : p.think === false ? "off" : "",
  };
}

/** The settings JSON to save, keeping keys the editor doesn't show; or an
 *  error to show, and the setting it's about. */
function paramsJsonOf(
  base: string | null,
  d: ParamDraft,
): { json: string | null } | { error: string; key: (typeof PARAM_FIELDS)[number]["key"] } {
  const out = parseParamsJson(base);
  const num = ({ key, label, min, max, integer }: (typeof PARAM_FIELDS)[number]): string | null => {
    const raw = d[key].trim();
    if (!raw) {
      delete out[key];
      return null;
    }
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      return `${label} must be ${integer ? "a whole number " : ""}between ${min} and ${max}.`;
    }
    out[key] = v;
    return null;
  };
  for (const f of PARAM_FIELDS) {
    const error = num(f);
    if (error) return { error, key: f.key };
  }
  if (d.think) out.think = d.think === "on";
  else delete out.think;
  return { json: Object.keys(out).length > 0 ? JSON.stringify(out) : null };
}

/** The editor's folder: the agent's own (`token` null), one picked here and
 *  held by the app under `token` until Save claims it, or none. */
type FolderDraft = { path: string | null; token: string | null };

const NO_FOLDER: FolderDraft = { path: null, token: null };

/** A Library source in the editor: linked already (`id`), or to be linked
 *  on Save (`id` null). */
export interface SourceDraft {
  id: string | null;
  itemId: string | null;
  datasetId: string | null;
  enabled: boolean;
}

const NO_LINKS: LibrarySource[] = [];

function sourceDrafts(links: LibrarySource[]): SourceDraft[] {
  return links.map((l) => ({ id: l.id, itemId: l.item_id, datasetId: l.dataset_id, enabled: l.enabled }));
}

/** What Save does to turn the agent's `saved` Library sources into the
 *  editor's `draft`: links to remove, links to switch on or off, and new
 *  items and datasets to link. */
export function sourceChanges(saved: LibrarySource[], draft: SourceDraft[]) {
  const kept = new Map(draft.flatMap((d) => (d.id ? [[d.id, d] as const] : [])));
  const fresh = draft.filter((d) => !d.id);
  const add: LibrarySelection = {
    itemIds: fresh.flatMap((d) => (d.itemId ? [d.itemId] : [])),
    datasetIds: fresh.flatMap((d) => (d.datasetId ? [d.datasetId] : [])),
  };
  return {
    remove: saved.filter((l) => !kept.has(l.id)).map((l) => l.id),
    toggle: saved.flatMap((l) => {
      const d = kept.get(l.id);
      return d && d.enabled !== l.enabled ? [{ id: l.id, enabled: d.enabled }] : [];
    }),
    add,
  };
}

type SourceChanges = ReturnType<typeof sourceChanges>;

function hasSourceChanges(c: SourceChanges): boolean {
  return c.remove.length + c.toggle.length + c.add.itemIds.length + c.add.datasetIds.length > 0;
}

/** After Save: give the agent the folder and Library sources set in its
 *  editor. A failure leaves the rest saved, and says so. */
async function applyContext(
  agentId: string,
  folder: FolderDraft,
  savedFolder: string | null,
  sources: SourceChanges,
) {
  if (folder.path !== savedFolder) {
    try {
      const agents = useAgentStore.getState();
      if (folder.token) {
        agents.setWorkspace(agentId, await claimAgentWorkspace(agentId, folder.token));
      } else if (folder.path === null) {
        await clearAgentWorkspace(agentId);
        agents.setWorkspace(agentId, null);
      }
    } catch (e) {
      toastError("The agent was saved, but not its folder", e);
    }
  }
  const lib = useLibraryStore.getState();
  // Removed first, so an item taken off and added back is linked anew.
  // These two say so themselves when they fail.
  for (const id of sources.remove) await lib.removeSource("agent", agentId, id);
  for (const t of sources.toggle) await lib.setSourceEnabled("agent", agentId, t.id, t.enabled);
  if (sources.add.itemIds.length + sources.add.datasetIds.length > 0) {
    try {
      await lib.addSources("agent", agentId, sources.add);
    } catch (e) {
      toastError("The agent was saved, but not its new Library sources", e);
    }
  }
}

// ---------------------------------------------------------------------------
// Editor layout: the pages, and the pieces every page is built from
// ---------------------------------------------------------------------------

type EditorTab = "general" | "instructions" | "model" | "tools" | "knowledge";

/** The editor's pages, as the rail lists them, each with the line under
 *  its title. */
const EDITOR_TABS: { value: EditorTab; label: string; icon: LucideIcon; blurb: string }[] = [
  { value: "general", label: "General", icon: IdCard, blurb: "How it shows in the agent list and in a chat's picker." },
  {
    value: "instructions",
    label: "Instructions",
    icon: ScrollText,
    blurb: "What it's for and how it works. Sent ahead of the chat's own instructions with every message.",
  },
  { value: "model", label: "Model", icon: Cpu, blurb: "What a chat switches to when it picks this agent." },
  { value: "tools", label: "Tools", icon: Wrench, blurb: "What it can use while it works." },
  { value: "knowledge", label: "Knowledge", icon: BookOpen, blurb: "What its chats can read and remember." },
];

/** The editor's framed lists (starter prompts, sources, the folder). */
const LIST = "overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.03]";
const HINT = "mt-1 text-xs leading-relaxed text-foreground/50";

/** One of the editor's pages: its title and line, then its fields. */
function EditorPage({ value, children }: { value: EditorTab; children: React.ReactNode }) {
  const page = EDITOR_TABS.find((t) => t.value === value)!;
  return (
    <TabsContent value={value} className="mt-0 focus-visible:ring-0 focus-visible:ring-offset-0">
      <header className="mb-7">
        <SectionTitle>{page.label}</SectionTitle>
        <p className="mt-1 text-[13px] text-foreground/55">{page.blurb}</p>
      </header>
      <div className="space-y-7">{children}</div>
    </TabsContent>
  );
}

/** A labelled control: the label, a line on what it does, then the control.
 *  Shared with the routine editor. */
export function EditorField({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <Label htmlFor={htmlFor}>{label}</Label>
      {hint && <p className={HINT}>{hint}</p>}
      <div className={hint ? "mt-2.5" : "mt-1.5"}>{children}</div>
    </div>
  );
}

/** What stopped an editor's Save, and the field when it's one field's
 *  fault. Shared with the routine editor, as the two below are. */
export interface SaveError {
  message: string;
  field?: string;
}

/** Save's message, under the field it's about. */
export function FieldError({ error, id }: { error: SaveError | null; id: string }) {
  if (error?.field !== id) return null;
  return (
    <p id={`${id}-error`} className="mt-1.5 text-xs text-destructive">
      {error.message}
    </p>
  );
}

/** The field's side of its `FieldError`: marked wrong, and described by it. */
export function invalid(error: SaveError | null, id: string) {
  return error?.field === id ? { "aria-invalid": true, "aria-describedby": `${id}-error` } : {};
}

/** A setting with its control on the right: a switch, or a few choices. */
export function SettingRow({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-6">
      <div className="min-w-0">
        <Label htmlFor={htmlFor}>{label}</Label>
        <p className={HINT}>{hint}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** The last row of a framed list: adds to it. */
function AddRow({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-sm text-foreground/60 transition-colors hover:bg-foreground/[0.04] hover:text-foreground focus-visible:bg-foreground/[0.05] focus-visible:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
    >
      <Plus className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}

/** A framed list row's ✕, shown on hover or focus. */
function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title="Remove"
      onClick={onClick}
      className="shrink-0 rounded-md p-1.5 text-foreground/40 opacity-0 transition-opacity hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100"
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
}

/** A row of two or three choices, one picked. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (v: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={radioGroupKeys} className="inline-flex rounded-lg border border-foreground/10 p-0.5">
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          tabIndex={value === v ? 0 : -1}
          onClick={() => onChange(v)}
          className={cn(
            "rounded-md px-2.5 py-1 text-xs transition-colors",
            value === v ? "bg-foreground/[0.10] text-foreground" : "text-foreground/60 hover:text-foreground",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

function AgentEditorDialog() {
  const { confirm } = useConfirm();
  const editor = useAgentStore((s) => s.editor);
  const close = useAgentStore((s) => s.closeEditor);
  const create = useAgentStore((s) => s.create);
  const update = useAgentStore((s) => s.update);
  const editing = editor?.agent ?? null;
  const readOnly = !!editing?.builtIn;

  const [tab, setTab] = useState<EditorTab>("general");
  const [name, setName] = useState("");
  const [icon, setIcon] = useState(DEFAULT_AGENT_ICON);
  const [instructions, setInstructions] = useState("");
  const [provider, setProvider] = useState<ProviderId | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [params, setParams] = useState<ParamDraft>(EMPTY_PARAMS);
  const [tools, setTools] = useState<string[] | null>(null);
  const [rounds, setRounds] = useState(String(DEFAULT_MAX_ROUNDS));
  const [description, setDescription] = useState("");
  const [delegatable, setDelegatable] = useState(false);
  const [tone, setTone] = useState<string | null>(null);
  const [starters, setStarters] = useState<string[]>([]);
  const [memory, setMemory] = useState(true);
  const [skills, setSkills] = useState<string[]>([]);
  // The folder and Library sources, given to the agent on Save like the
  // rest. The sources stay null until they're edited: the saved ones show
  // till then, as they arrive.
  const [folder, setFolder] = useState<FolderDraft>(NO_FOLDER);
  const [sourcesDraft, setSourcesDraft] = useState<SourceDraft[] | null>(null);
  const [saving, setSaving] = useState(false);
  // What stopped Save, and the page it's on (null: not one field's fault).
  const [error, setError] = useState<(SaveError & { tab: EditorTab | null }) | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const descriptionId = useId();
  const roundsId = useId();
  const paramsId = useId();
  const delegatableId = useId();
  const memoryId = useId();

  // The agent's Library sources as saved; undefined while they load.
  const savedSources = useLibraryStore((s) => (editing ? s.sources[`agent:${editing.id}`] : NO_LINKS));
  const sources = sourcesDraft ?? sourceDrafts(savedSources ?? NO_LINKS);
  const sourceEdits = sourceChanges(savedSources ?? NO_LINKS, sources);
  const savedFolder = editing?.workspace_root ?? null;

  // Seed the fields when a different agent (or a new one) opens: the agent's,
  // a copy's or an imported file's, else blank.
  useEffect(() => {
    if (!editor) return;
    const a: AgentFields | null = editor.agent ?? editor.draft ?? null;
    setTab("general");
    setName(a?.name ?? "");
    setIcon(a?.icon ?? DEFAULT_AGENT_ICON);
    setInstructions(a?.instructions ?? "");
    setProvider(a?.provider ?? null);
    setModel(a?.model ?? null);
    setParams(draftOf(a?.params_json ?? null));
    setTools(a ? agentToolIds(a) : null);
    setRounds(String(a?.max_rounds ?? DEFAULT_MAX_ROUNDS));
    setDescription(a?.description ?? "");
    setDelegatable(a?.delegatable ?? false);
    setTone(a?.tone_id ?? null);
    setStarters(agentStarters(a));
    setMemory(a?.memory ?? true);
    setSkills(agentSkills(a));
    setFolder({ path: editor.agent?.workspace_root ?? null, token: null });
    setSourcesDraft(null);
    setError(null);
    if (editor.agent?.builtIn) return;
    // Customize swaps a built-in agent's view for the editor in the open
    // dialog, where focus would stay on the button that is now gone.
    // (On a fresh opening the field isn't mounted yet: the dialog focuses it.)
    nameRef.current?.focus();
    // The Library, for the sources' names, and the agent's own sources —
    // loaded now, so the Knowledge page has them when it's opened.
    const lib = useLibraryStore.getState();
    if (!lib.hydrated) void lib.hydrate();
    if (editor.agent) {
      void lib
        .ensureSources("agent", editor.agent.id)
        .catch((e) => toastError("Couldn't list the agent's sources", e));
    }
    // A duplicate starts with the Library sources switched on for the
    // original, listed so they can be taken off before it's created.
    let stale = false;
    if (editor.copyOf) {
      lib
        .ensureSources("agent", editor.copyOf)
        .then((links) => {
          if (stale) return;
          const copied: SourceDraft[] = links
            .filter((l) => l.enabled)
            .map((l) => ({ id: null, itemId: l.item_id, datasetId: l.dataset_id, enabled: true }));
          // Ahead of anything added while they loaded, not over it.
          setSourcesDraft((picked) => [
            ...copied.filter((c) => !picked?.some((p) => p.itemId === c.itemId && p.datasetId === c.datasetId)),
            ...(picked ?? []),
          ]);
        })
        .catch((e) => toastError("Couldn't list the original's Library sources", e));
    }
    return () => {
      stale = true;
      // A folder picked here and not saved is no longer held for anyone.
      void discardAgentWorkspace().catch(() => {});
    };
  }, [editor]);

  // Save's message goes once the fields it checks are edited.
  useEffect(() => setError(null), [name, rounds, params]);

  // A problem names its page, and the field to put the caret in.
  const fields = (): AgentFields | { message: string; tab: EditorTab; field: string } => {
    const n = name.trim();
    if (!n) return { message: "Give the agent a name.", tab: "general", field: nameId };
    const r = Number(rounds);
    if (!Number.isInteger(r) || r < 1 || r > MAX_ROUNDS_LIMIT) {
      return {
        message: `Max tool rounds must be a whole number from 1 to ${MAX_ROUNDS_LIMIT}.`,
        tab: "tools",
        field: roundsId,
      };
    }
    // From the copy's or the file's for a new one: the editor shows five
    // settings, and the rest (top_k, seed…) went missing on Create.
    const p = paramsJsonOf(editing?.params_json ?? editor?.draft?.params_json ?? null, params);
    if ("error" in p) return { message: p.error, tab: "model", field: `${paramsId}-${p.key}` };
    return {
      name: n,
      icon,
      instructions,
      provider: model ? provider : null,
      model: provider ? model : null,
      params_json: p.json,
      tools_json: tools === null ? null : JSON.stringify(tools),
      max_rounds: r,
      description: description.trim(),
      delegatable,
      tone_id: tone,
      starters_json: (() => {
        const kept = starters.map((s) => s.trim()).filter(Boolean);
        return kept.length > 0 ? JSON.stringify(kept) : null;
      })(),
      memory,
      skills_json: skills.length > 0 ? JSON.stringify(skills) : null,
    };
  };

  // A copy or an imported file counts as unsaved from the start: closing it
  // asks first, as a new agent with something typed does.
  // Tools and skills in one order on both sides: unticking one and ticking
  // it again moves it to the end, which isn't a change.
  const sorted = (ids: string[] | null) => ids && [...ids].sort();
  const baseline = JSON.stringify({
    name: editing?.name ?? "",
    icon: editing?.icon ?? DEFAULT_AGENT_ICON,
    instructions: editing?.instructions ?? "",
    provider: editing?.provider ?? null,
    model: editing?.model ?? null,
    params: draftOf(editing?.params_json ?? null),
    tools: sorted(editing ? agentToolIds(editing) : null),
    rounds: String(editing?.max_rounds ?? DEFAULT_MAX_ROUNDS),
    description: editing?.description ?? "",
    delegatable: editing?.delegatable ?? false,
    tone: editing?.tone_id ?? null,
    starters: agentStarters(editing),
    memory: editing?.memory ?? true,
    skills: sorted(agentSkills(editing)),
  });
  const dirty =
    !readOnly &&
    (JSON.stringify({
      name,
      icon,
      instructions,
      provider,
      model,
      params,
      tools: sorted(tools),
      rounds,
      description,
      delegatable,
      tone,
      starters: starters.map((s) => s.trim()).filter(Boolean),
      memory,
      skills: sorted(skills),
    }) !== baseline ||
      folder.path !== savedFolder ||
      hasSourceChanges(sourceEdits));

  // Escape, the backdrop, ✕, Cancel and the Library picker's Open Library
  // all come through here. Resolves to whether the editor closed.
  const requestClose = async (): Promise<boolean> => {
    // Not while a save is on its way: "Discard" there discarded nothing —
    // the agent was saved all the same — and the save's own close then shut
    // whichever editor had been opened next.
    if (saving) return false;
    if (
      dirty &&
      !(await confirm({
        title: "Discard unsaved changes?",
        body: editing ? "Your edits to this agent haven't been saved." : "This agent hasn't been saved yet.",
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

  const handleSave = async () => {
    const f = fields();
    if ("message" in f) {
      // The page with the problem, which may not be the one showing, and
      // the field on it, which may be out of sight.
      setTab(f.tab);
      setError(f);
      window.setTimeout(() => document.getElementById(f.field)?.focus(), 0);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let id: string;
      if (editing) {
        await update(editing.id, f);
        id = editing.id;
      } else {
        id = (await create(f)).id;
      }
      await applyContext(id, folder, savedFolder, sourceEdits);
      close();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), tab: null });
    } finally {
      setSaving(false);
    }
  };

  const Preview = agentIcon(icon);

  return (
    <Dialog open={!!editor} onOpenChange={(o) => !o && void requestClose()}>
      <DialogContent
        className={readOnly ? "max-w-lg" : "max-w-4xl gap-0 overflow-hidden p-0"}
        // A built-in agent's view focuses Close: nothing in it is editable.
        onOpenAutoFocus={(e) => {
          if (!readOnly) return;
          e.preventDefault();
          closeRef.current?.focus();
        }}
      >
        {readOnly ? (
          <BuiltInAgentView agent={editing!} closeRef={closeRef} onClose={close} />
        ) : (
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as EditorTab)}
            orientation="vertical"
            className="flex h-[640px] max-h-[85vh] min-w-0"
          >
            {/* The agent as it will look, and the pages. */}
            <div className="flex w-56 shrink-0 flex-col border-r border-foreground/[0.06] p-3">
              <div className="flex items-center gap-3 px-2 pb-5 pt-1.5">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                  <Preview className="h-5 w-5" />
                </span>
                <div className="min-w-0">
                  <DialogTitle
                    title={name.trim() || undefined}
                    className={cn("truncate text-base tracking-tight", !name.trim() && "text-foreground/45")}
                  >
                    {name.trim() || "Untitled agent"}
                  </DialogTitle>
                  <DialogDescription className="text-xs text-foreground/50">
                    {editing ? "Agent" : "New agent"}
                  </DialogDescription>
                </div>
              </div>
              <TabsList className="!flex !h-auto !flex-col !items-stretch !justify-start !gap-0.5 !rounded-none !border-0 !bg-transparent !p-0 !backdrop-blur-none text-foreground/70 shadow-none">
                {EDITOR_TABS.map(({ value, label, icon: Icon }) => (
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
              {/* pr-14 keeps the pages clear of the dialog's ✕. Keyed by
                  page, so each one opens at its top. */}
              <div key={tab} className="min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-6 pr-14 [scrollbar-gutter:stable]">
                <EditorPage value="general">
                  {editor?.notes && editor.notes.length > 0 && (
                    <div className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 text-[13px] text-foreground/70">
                      <p className="font-medium text-foreground/85">Imported — check it before you save</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {editor.notes.map((n) => (
                          <li key={n}>{n}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <EditorField label="Icon and Name" htmlFor={nameId}>
                    <div className="flex items-center gap-2">
                      <IconPicker value={icon} onChange={setIcon} />
                      <Input
                        id={nameId}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="e.g. Code reviewer"
                        maxLength={80}
                        autoFocus
                        ref={nameRef}
                        {...invalid(error, nameId)}
                      />
                    </div>
                    <FieldError error={error} id={nameId} />
                  </EditorField>
                  <EditorField
                    label="Description"
                    htmlFor={descriptionId}
                    hint="One line on what it's for. Shown on its card, and to chats that hand it tasks."
                  >
                    <Input
                      id={descriptionId}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="e.g. Finds where things are in a project folder"
                      maxLength={MAX_DESCRIPTION_CHARS}
                    />
                  </EditorField>
                  <Separator />
                  <SettingRow
                    label="Sub-agent"
                    htmlFor={delegatableId}
                    hint="Other chats can hand it a self-contained task and get back only its answer."
                  >
                    <Switch id={delegatableId} checked={delegatable} onCheckedChange={setDelegatable} />
                  </SettingRow>
                </EditorPage>

                <EditorPage value="instructions">
                  <Textarea
                    aria-label="Instructions"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder="e.g. Review code for bugs and security issues. Cite line numbers. Be direct, and say so briefly when something looks fine."
                    className="min-h-[240px] resize-y leading-relaxed"
                  />
                  <Separator />
                  <TonePicker value={tone} onChange={setTone} />
                  <StartersEditor value={starters} onChange={setStarters} />
                </EditorPage>

                <EditorPage value="model">
                  <div>
                    <DefaultModelPicker
                      provider={provider}
                      model={model}
                      onChange={(p, m) => {
                        setProvider(p);
                        setModel(m);
                      }}
                      unpinnedLabel={CHATS_MODEL_LABEL}
                      unpinnedHint="whatever the chat has"
                    />
                    <p className="mt-2 text-xs leading-relaxed text-foreground/50">
                      {CHATS_MODEL_LABEL} leaves each chat on the model it has.
                    </p>
                  </div>
                  <Separator />
                  <ParamsEditor idPrefix={paramsId} value={params} onChange={setParams} error={error} />
                </EditorPage>

                <EditorPage value="tools">
                  <ToolPicker value={tools} onChange={setTools} self={editing?.id ?? null} preloaded={skills} />
                  <Separator />
                  <SkillPicker value={skills} onChange={setSkills} />
                  <Separator />
                  <EditorField
                    label="Max tool rounds"
                    htmlFor={roundsId}
                    hint="How many times one reply can go back to the model. The last round can't use tools."
                  >
                    <div className="flex items-center gap-3">
                      <NumberInput
                        id={roundsId}
                        min={1}
                        max={MAX_ROUNDS_LIMIT}
                        step={1}
                        value={rounds}
                        onChange={(e) => setRounds(e.target.value)}
                        className="w-28"
                        {...invalid(error, roundsId)}
                      />
                      <span className="text-xs text-foreground/50">per reply · default {DEFAULT_MAX_ROUNDS}</span>
                    </div>
                    <FieldError error={error} id={roundsId} />
                  </EditorField>
                </EditorPage>

                <EditorPage value="knowledge">
                  <AgentSources
                    agentName={editing?.name ?? null}
                    value={sources}
                    loading={savedSources === undefined}
                    onChange={setSourcesDraft}
                    beforeOpenLibrary={requestClose}
                  />
                  <AgentFolder agentId={editing?.id ?? null} value={folder} onChange={setFolder} />
                  <Separator />
                  <SettingRow
                    label="Memory"
                    htmlFor={memoryId}
                    hint="Its chats read and add to what's remembered about you, as Settings allows."
                  >
                    <Switch id={memoryId} checked={memory} onCheckedChange={setMemory} />
                  </SettingRow>
                </EditorPage>
              </div>

              <div className="flex items-center gap-2 border-t border-foreground/[0.06] px-8 py-3.5">
                {/* Here rather than by the field, which may be on another page. */}
                <p
                  role={error ? "alert" : undefined}
                  className={cn(
                    "mr-auto flex min-w-0 items-center gap-2 text-xs",
                    error ? "text-destructive" : "text-foreground/50",
                  )}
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
                  {editing ? (saving ? "Saving…" : "Save") : saving ? "Creating…" : "Create agent"}
                </Button>
              </div>
            </div>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A built-in agent, shown as it is: it can't be edited, only copied. */
function BuiltInAgentView({
  agent,
  closeRef,
  onClose,
}: {
  agent: AgentView;
  closeRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const Icon = agentIcon(agent.icon);
  return (
    <>
      <div className="flex items-start gap-3.5 pr-8">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary">
          <Icon className="h-5 w-5" />
        </span>
        <div className="min-w-0 pt-0.5">
          <DialogTitle className="text-lg tracking-tight">{agent.name}</DialogTitle>
          <DialogDescription className="mt-0.5">{agent.description}</DialogDescription>
        </div>
      </div>
      <div>
        <Label>Instructions</Label>
        <div className="mt-1.5 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-2xl border border-foreground/10 bg-foreground/[0.03] px-4 py-3 text-[13px] leading-relaxed text-foreground/80">
          {agent.instructions}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-foreground/50">
          Built in, so it can't be changed. It uses the chat's model and every tool. Customize makes a copy you can
          edit.
        </p>
      </div>
      <div className="flex justify-end gap-2 pt-1">
        <Button ref={closeRef} variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button
          variant="outline"
          onClick={() => useAgentStore.getState().openEditor(null, { draft: copyFields(agent) })}
        >
          <Copy />
          Customize
        </Button>
        <Button
          onClick={() => {
            onClose();
            void startChatWith(agent.id);
          }}
        >
          <MessageSquarePlus />
          New chat
        </Button>
      </div>
    </>
  );
}

/** The agent's icon: a button beside its name that opens the choices. */
export function IconPicker({ value, onChange }: { value: string; onChange: (key: string) => void }) {
  const Current = agentIcon(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Icon: ${value.replace(/-/g, " ")}`}
          title="Change the icon"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-primary/15"
        >
          <Current className="h-[18px] w-[18px]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="grid min-w-0 grid-cols-7 gap-1">
        {Object.entries(AGENT_ICONS).map(([key, Icon]) => (
          <DropdownMenuItem
            key={key}
            aria-label={key.replace(/-/g, " ")}
            title={key.replace(/-/g, " ")}
            onSelect={() => onChange(key)}
            className={cn("grid h-8 w-8 place-items-center p-0", value === key && "bg-primary/10 text-primary")}
          >
            <Icon className="h-4 w-4" />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The tone choice that sets none, and what it does. */
const CHATS_TONE_LABEL = "Chat's tone";
const CHATS_TONE_HINT = "Keeps the chat's own.";

/** The tone the agent's chats use unless they pick one — or none, leaving
 *  the chat's own (Settings' default). */
function TonePicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const current = getTone(value);
  const CurrentIcon = current?.icon ?? CircleDashed;
  const item = (id: string | null, Icon: LucideIcon, label: string, hint: string) => (
    <DropdownMenuItem key={id ?? "none"} onSelect={() => onChange(id)} className="gap-2.5">
      <Icon className="h-4 w-4 shrink-0 text-foreground/55" />
      <span>{label}</span>
      <span className="ml-auto pl-4 text-xs text-foreground/45">{hint}</span>
      <Check className={cn("h-4 w-4 shrink-0 text-primary", (current?.id ?? null) !== id && "invisible")} />
    </DropdownMenuItem>
  );
  return (
    <EditorField label="Tone" hint="Its chats use this unless they pick another.">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            aria-label={`Tone: ${current?.label ?? CHATS_TONE_LABEL}`}
            className="h-11 w-full justify-between gap-2 rounded-xl border-foreground/10 bg-foreground/[0.03] px-4 text-left font-normal hover:bg-foreground/[0.06]"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <CurrentIcon className="text-foreground/55" />
              <span className={current ? "text-foreground/90" : "text-foreground/60"}>
                {current?.label ?? CHATS_TONE_LABEL}
              </span>
              <span className="truncate text-xs text-foreground/45">
                {current?.shortDescription ?? CHATS_TONE_HINT}
              </span>
            </span>
            <ChevronDown className="opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[--radix-dropdown-menu-trigger-width]">
          {item(null, CircleDashed, CHATS_TONE_LABEL, CHATS_TONE_HINT)}
          <DropdownMenuSeparator />
          {TONES.map((t) => item(t.id, t.icon, t.label, t.shortDescription))}
        </DropdownMenuContent>
      </DropdownMenu>
    </EditorField>
  );
}

/** Most starter prompts an agent offers (`MAX_STARTERS`), and how long one
 *  may be (`MAX_STARTER_CHARS`). */
const MAX_STARTERS = 6;
const MAX_STARTER_CHARS = 300;

/** Prompts an empty chat with the agent offers to start with. */
function StartersEditor({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  // The row Add just made, which takes focus as it appears.
  const [added, setAdded] = useState<number | null>(null);
  const set = (i: number, text: string) => onChange(value.map((s, j) => (j === i ? text : s)));
  return (
    <EditorField label="Starter prompts" hint="Suggestions shown when a chat with it is empty.">
      <div className={cn(LIST, "divide-y divide-foreground/[0.06]")}>
        {value.map((s, i) => (
          <div key={i} className="group flex items-center gap-2.5 pl-3.5 pr-1.5 focus-within:bg-foreground/[0.04]">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-foreground/35" />
            <input
              value={s}
              onChange={(e) => set(i, e.target.value)}
              maxLength={MAX_STARTER_CHARS}
              aria-label={`Starter prompt ${i + 1}`}
              placeholder="e.g. Find where this project handles login"
              autoFocus={i === added}
              className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-foreground/65"
            />
            <RemoveButton label="Remove starter prompt" onClick={() => onChange(value.filter((_, j) => j !== i))} />
          </div>
        ))}
        {value.length < MAX_STARTERS && (
          <AddRow
            onClick={() => {
              setAdded(value.length);
              onChange([...value, ""]);
            }}
          >
            Add a starter prompt
          </AddRow>
        )}
      </div>
    </EditorField>
  );
}

/** The folder a chat picking the agent gets when it has none of its own.
 *  Picked in the native dialog, which the app holds on to (`token`) until
 *  Save gives it to the agent. */
function AgentFolder({
  agentId,
  value,
  onChange,
}: {
  /** The saved agent being edited; null for a new one. */
  agentId: string | null;
  value: FolderDraft;
  onChange: (folder: FolderDraft) => void;
}) {
  const filesOn = useSettingsStore((s) => s.workspace_tool_enabled);
  const pick = async () => {
    try {
      const folder = await pickAgentWorkspace(agentId);
      if (folder) onChange(folder);
    } catch (e) {
      toastError("Couldn't set the folder", e);
    }
  };
  return (
    <EditorField
      label="Folder"
      hint={`For the workspace file tools, in chats that pick it without a folder of their own.${filesOn ? "" : " Those tools are off in Settings → Tools."}`}
    >
      <div className={cn(LIST, "group flex items-center gap-3 py-1.5 pl-3.5 pr-1.5")}>
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-foreground/[0.06] text-foreground/60">
          <Folder className="h-3.5 w-3.5" />
        </span>
        {value.path ? (
          // Cut short at the start, keeping the folder's own name.
          <span className="min-w-0 flex-1 truncate text-left font-mono text-[13px] text-foreground/80 [direction:rtl]" title={value.path}>
            <bdi>{value.path}</bdi>
          </span>
        ) : (
          <span className="min-w-0 flex-1 text-[13px] text-foreground/45">No folder</span>
        )}
        <Button size="sm" variant="ghost" onClick={() => void pick()}>
          {value.path ? "Change…" : "Choose…"}
        </Button>
        {value.path && <RemoveButton label="Remove the folder" onClick={() => onChange(NO_FOLDER)} />}
      </div>
    </EditorField>
  );
}

const ITEM_KINDS: Record<string, string> = { text: "Text", file: "File", link: "Link" };

/** Library items and datasets the agent's chats draw on, beside the chat's
 *  own and its Space's: the saved ones, as edited, linked on Save.
 *  `beforeOpenLibrary` closes the editor (asking first if it has unsaved
 *  changes) before the picker leaves for the Library page. */
function AgentSources({
  agentName,
  value,
  loading,
  onChange,
  beforeOpenLibrary,
}: {
  agentName: string | null;
  value: SourceDraft[];
  loading: boolean;
  onChange: (sources: SourceDraft[]) => void;
  beforeOpenLibrary: () => Promise<boolean>;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const items = useLibraryStore((s) => s.items);
  const datasets = useLibraryStore((s) => s.datasets);
  const replace = (i: number, next: SourceDraft | null) =>
    onChange(next ? value.map((s, j) => (j === i ? next : s)) : value.filter((_, j) => j !== i));
  const ids = (enabled: boolean, kind: "itemId" | "datasetId") =>
    value.flatMap((s) => {
      const id = s[kind];
      return s.enabled === enabled && id ? [id] : [];
    });
  return (
    <EditorField label="Library sources" hint="Datasets, texts, files and links its chats draw on, beside their own.">
      <ul className={cn(LIST, "divide-y divide-foreground/[0.06]")}>
        {loading ? (
          <li className="flex items-center gap-2 px-3.5 py-3 text-xs text-foreground/50">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Listing sources…
          </li>
        ) : (
          value.map((s, i) => {
            const item = s.itemId ? items.find((x) => x.id === s.itemId) : undefined;
            const dataset = s.datasetId ? datasets.find((d) => d.id === s.datasetId) : undefined;
            const name = item?.title ?? dataset?.name ?? (s.itemId ? "Library item" : "Dataset");
            const kind = dataset
              ? `Dataset · ${dataset.item_ids.length} item${dataset.item_ids.length === 1 ? "" : "s"}`
              : item
                ? (ITEM_KINDS[item.kind] ?? "Library item")
                : "No longer in the Library";
            return (
              <li key={s.id ?? `${s.itemId ?? ""}:${s.datasetId ?? ""}`} className="group flex items-center gap-3 py-2 pl-3.5 pr-1.5">
                {item ? <ItemIcon item={item} size="sm" /> : <DatasetIcon size="sm" />}
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-sm", s.enabled ? "text-foreground/90" : "text-foreground/45")}>
                    {name}
                  </p>
                  <p className="truncate text-xs text-foreground/45">
                    {kind}
                    {!s.enabled && " · Off"}
                  </p>
                </div>
                {/* Linked already: it can be switched off rather than removed. */}
                {s.id && (
                  <Switch
                    checked={s.enabled}
                    onCheckedChange={(on) => replace(i, { ...s, enabled: on })}
                    aria-label={`Use ${name}`}
                  />
                )}
                <RemoveButton label={`Remove ${name}`} onClick={() => replace(i, null)} />
              </li>
            );
          })
        )}
        <li>
          <AddRow disabled={loading} onClick={() => setPickerOpen(true)}>
            Add from Library
          </AddRow>
        </li>
      </ul>
      <LibraryPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title="Add from Library"
        description={`Link datasets, texts, files and links to ${agentName ? `“${agentName}”` : "the new agent"}. Every chat with the agent can use them.`}
        confirmLabel="Add to agent"
        beforeOpenLibrary={beforeOpenLibrary}
        linkedItemIds={ids(true, "itemId")}
        linkedDatasetIds={ids(true, "datasetId")}
        offItemIds={ids(false, "itemId")}
        offDatasetIds={ids(false, "datasetId")}
        onConfirm={(sel) => {
          onChange([
            ...value,
            ...sel.datasetIds.map((id) => ({ id: null, itemId: null, datasetId: id, enabled: true })),
            ...sel.itemIds.map((id) => ({ id: null, itemId: id, datasetId: null, enabled: true })),
          ]);
          setPickerOpen(false);
        }}
      />
    </EditorField>
  );
}

/** The model settings the agent sets; empty ones stay as the chat has them. */
function ParamsEditor({
  idPrefix,
  value,
  onChange,
  error,
}: {
  idPrefix: string;
  value: ParamDraft;
  onChange: (v: ParamDraft) => void;
  error: SaveError | null;
}) {
  const set = (patch: Partial<ParamDraft>) => onChange({ ...value, ...patch });
  return (
    <>
      <EditorField label="Model settings" hint="Leave one empty to keep the chat's.">
        <div className="grid grid-cols-4 gap-3">
          {PARAM_FIELDS.map(({ key, label, min, max, step }) => (
            <label key={key} className="block">
              <span className="text-xs text-foreground/65">{label}</span>
              <NumberInput
                id={`${idPrefix}-${key}`}
                min={min}
                max={max}
                step={step}
                value={value[key]}
                onChange={(e) => set({ [key]: e.target.value })}
                placeholder="Chat's"
                className="mt-1.5"
                {...invalid(error, `${idPrefix}-${key}`)}
              />
            </label>
          ))}
        </div>
        {error?.field?.startsWith(idPrefix) && <FieldError error={error} id={error.field} />}
      </EditorField>
      <SettingRow label="Thinking" hint="For models that can reason before they answer.">
        <Segmented
          label="Thinking"
          value={value.think}
          options={[["", "Model default"], ["on", "On"], ["off", "Off"]] as const}
          onChange={(think) => set({ think })}
        />
      </SettingRow>
    </>
  );
}

/**
 * The skills the agent preloads: their instructions go with every message
 * of its chats, and with a task it's handed as a sub-agent, without the
 * model having to load them. Preloading one allows it whatever the tool
 * list says; a skill off in Settings, or skills off altogether, stays off.
 */
function SkillPicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const catalog = useSkillStore((s) => s.catalog);
  const loadCatalog = useSkillStore((s) => s.loadCatalog);
  const skillsOn = useSettingsStore((s) => s.skills_enabled);
  useEffect(() => {
    void loadCatalog().catch(() => {});
  }, [loadCatalog]);

  const installed = catalog?.skills ?? [];
  // Preloaded but not installed here — from an imported agent, or removed
  // since: listed so they can be unticked, and kept in case they come back.
  const missing = catalog ? value.filter((n) => !installed.some((s) => s.name === n)) : [];
  const full = value.length >= MAX_AGENT_SKILLS;
  const toggle = (name: string) => {
    if (value.includes(name)) onChange(value.filter((n) => n !== name));
    else if (!full) onChange([...value, name]);
  };
  // About four characters to a token. Nothing loads while skills are off.
  const tokens = skillsOn
    ? Math.round(
        installed.filter((s) => s.enabled && value.includes(s.name)).reduce((n, s) => n + s.instructions_chars, 0) /
          4,
      )
    : 0;

  return (
    <EditorField
      label="Preloaded skills"
      hint={
        !skillsOn
          ? "Skills are off — switch them on in the Skills tab."
          : `Sent with every message, so it never has to ask for them${tokens > 0 ? ` — about ${tokens.toLocaleString()} tokens each time` : ""}.`
      }
    >
      {catalog === null ? (
        <p className="flex items-center gap-2 text-xs text-foreground/50">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Listing skills…
        </p>
      ) : installed.length === 0 && missing.length === 0 ? (
        <p className="text-xs text-foreground/50">No skills installed yet — add one in the Skills tab.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {installed.map((s) => (
            <ToolToggle
              key={s.name}
              id={s.name}
              label={s.name}
              hint={s.enabled ? s.description : `${s.description} (switched off)`}
              selected={value.includes(s.name)}
              off={!s.enabled}
              onToggle={toggle}
            />
          ))}
          {missing.map((n) => (
            <ToolToggle key={n} id={n} label={n} hint="Not installed here" selected off onToggle={toggle} />
          ))}
        </div>
      )}
      {missing.length > 0 && (
        <p className="mt-2 text-xs text-foreground/50">
          {missing.join(", ")} {missing.length === 1 ? "isn't" : "aren't"} installed here — kept, in case{" "}
          {missing.length === 1 ? "it comes" : "they come"} back.
        </p>
      )}
      {full && <p className="mt-2 text-xs text-foreground/50">An agent can preload up to {MAX_AGENT_SKILLS} skills.</p>}
    </EditorField>
  );
}

/** One selectable tool, skill or MCP tool. `off`: it won't reach the model
 *  as things stand (switched off, or not here) — dimmed, still pickable.
 *  `locked`: allowed some other way, shown picked and not clickable. */
function ToolToggle({
  id,
  label,
  hint,
  selected,
  off = false,
  locked = false,
  onToggle,
}: {
  id: string;
  label: string;
  hint?: string;
  selected: boolean;
  off?: boolean;
  locked?: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={locked}
      onClick={() => onToggle(id)}
      title={hint}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full border py-1 pl-2.5 pr-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
        selected
          ? "border-primary/40 bg-primary/10 text-foreground"
          : "border-foreground/10 bg-foreground/[0.03] pl-3 text-foreground/65 hover:border-foreground/25 hover:text-foreground",
        off && "opacity-50",
      )}
    >
      {selected && <Check className="h-3 w-3 shrink-0 text-primary" />}
      <span className="truncate">{label}</span>
    </button>
  );
}

/** A group of the tool list: its name, a note, Select all / Clear, and its
 *  tools. */
function ToolGroup({
  title,
  note,
  ids,
  selected,
  onSetMany,
  children,
}: {
  title: string;
  note?: string;
  ids: string[];
  selected: Set<string>;
  onSetMany: (ids: string[], on: boolean) => void;
  children: React.ReactNode;
}) {
  const allOn = ids.length > 0 && ids.every((id) => selected.has(id));
  return (
    <div className="space-y-2.5 px-4 py-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 text-xs font-medium text-foreground/80">
          {title}
          {note && <span className="ml-1.5 font-normal text-foreground/45">{note}</span>}
        </p>
        {ids.length > 1 && (
          <button
            type="button"
            onClick={() => onSetMany(ids, !allOn)}
            className="shrink-0 text-xs text-foreground/50 transition-colors hover:text-foreground"
          >
            {allOn ? "Clear" : "Select all"}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

/** A tool list row while something loads, or says why it can't. */
function ToolNote({ busy = false, children }: { busy?: boolean; children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-2 px-4 py-3 text-xs text-foreground/50">
      {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      {children}
    </p>
  );
}

/**
 * The agent's tools: every tool the chat would get (`null`), or a list.
 * The list only narrows — a tool switched off in Settings, an MCP server
 * that's disabled, or a skill that's off stays off whatever is ticked here.
 * It names the sub-agents it may hand tasks to as well (`agent:<id>`), out
 * of the agents marked as sub-agents other than itself (`self`). The skills
 * it preloads (`preloaded`) are allowed whether ticked or not.
 */
function ToolPicker({
  value,
  onChange,
  self,
  preloaded,
}: {
  value: string[] | null;
  onChange: (v: string[] | null) => void;
  self: string | null;
  preloaded: string[];
}) {
  const loadBuiltinTools = useAgentStore((s) => s.loadBuiltinTools);
  const builtins = useAgentStore((s) => s.builtinTools);
  const saved = useAgentStore((s) => s.agents);
  const subAgents = useMemo(() => saved.filter((a) => a.delegatable && a.id !== self), [saved, self]);
  const loadCatalog = useSkillStore((s) => s.loadCatalog);
  const skillsOn = useSettingsStore((s) => s.skills_enabled);
  const [mcp, setMcp] = useState<McpToolsOverview | null>(null);
  const [skills, setSkills] = useState<SkillCatalog | null>(null);
  const restricted = value !== null;
  // Kept while **All tools** is picked: an arrow key there and back mustn't
  // clear them.
  const picks = useRef<string[]>([]);
  if (value) picks.current = value;

  useEffect(() => {
    if (!restricted) return;
    void loadBuiltinTools().catch((e) => toastError("Couldn't list the built-in tools", e));
    void loadCatalog()
      .then(setSkills)
      .catch(() => setSkills({ skills: [], problems: [] }));
    // Lists every enabled MCP server's tools — starting the stdio ones, as
    // typing in the composer does.
    void mcpTools()
      .then(setMcp)
      .catch(() => setMcp({ tools: [], errors: [] }));
  }, [restricted, loadBuiltinTools, loadCatalog]);

  const selected = useMemo(() => new Set(value ?? []), [value]);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange([...next]);
  };
  const setMany = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    onChange([...next]);
  };

  const builtinGroups = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const t of builtins ?? []) groups.set(t.setting_key, [...(groups.get(t.setting_key) ?? []), t.name]);
    return [...groups.entries()];
  }, [builtins]);
  // Switches with one tool share a group; one with several (the workspace
  // files) keeps its own — a heading per tool made the list very long.
  const singleTools = builtinGroups.filter(([, names]) => names.length === 1);
  const toolSets = builtinGroups.filter(([, names]) => names.length > 1);
  const mcpGroups = useMemo(() => {
    const groups = new Map<string, { name: string; tools: string[] }>();
    for (const t of mcp?.tools ?? []) {
      const g = groups.get(t.server_id) ?? { name: t.server_name, tools: [] };
      g.tools.push(t.name);
      groups.set(t.server_id, g);
    }
    return [...groups.entries()];
  }, [mcp]);

  const listed = new Set<string>([
    ...(builtins ?? []).map((t) => `builtin:${t.name}`),
    ...(mcp?.tools ?? []).map((t) => `mcp:${t.server_id}:${t.name}`),
    ...(skills?.skills ?? []).map((s) => `skill:${s.name}`),
    ...subAgents.map((a) => `agent:${a.id}`),
  ]);
  const unlisted = builtins && mcp && skills ? [...selected].filter((id) => !listed.has(id)) : [];
  // An unavailable entry's name, as far as the id tells it.
  const unlistedLabel = (id: string) =>
    id.startsWith("agent:")
      ? (saved.find((a) => `agent:${a.id}` === id)?.name ?? "Deleted agent")
      : id.slice(id.lastIndexOf(":") + 1);
  // Read once per render rather than subscribed: nothing in the dialog
  // changes these switches.
  const switchOn = (key: string) =>
    (useSettingsStore.getState() as unknown as Record<string, unknown>)[key] === true;
  const toggleTitle = (key: string) =>
    [
      ...TOOL_TOGGLES,
      RUN_SCRIPT_TOGGLE,
      SEARCH_SOURCES_TOGGLE,
      SEARCH_CHATS_TOGGLE,
      WEB_SEARCH_TOGGLE,
      PLAN_TOGGLE,
      ASK_USER_TOGGLE,
      DELEGATE_TOGGLE,
    ].find((t) => t.key === key)?.title ?? key;
  const delegateOn = switchOn(DELEGATE_TOGGLE.key);

  const modes = [
    { all: true, label: "All tools", hint: "Everything the chat has, as Settings allows." },
    { all: false, label: "Only selected", hint: "Just the ones you pick. Settings still has the last word." },
  ];

  return (
    <div>
      <div role="radiogroup" aria-label="Tools" onKeyDown={radioGroupKeys} className="grid grid-cols-2 gap-3">
        {modes.map((m) => {
          const on = m.all !== restricted;
          return (
            <button
              key={m.label}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onChange(m.all ? null : picks.current)}
              className={cn(
                "flex items-start gap-3 rounded-2xl border px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                on
                  ? "border-primary/45 bg-primary/[0.07]"
                  : "border-foreground/10 bg-foreground/[0.03] hover:bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border",
                  on ? "border-primary" : "border-foreground/30",
                )}
              >
                {on && <span className="h-2 w-2 rounded-full bg-primary" />}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground/90">{m.label}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-foreground/50">{m.hint}</span>
              </span>
            </button>
          );
        })}
      </div>

      {restricted && (
        <div className={cn(LIST, "mt-3 divide-y divide-foreground/[0.06]")}>
          {builtins === null ? (
            <ToolNote busy>Listing tools…</ToolNote>
          ) : (
            <>
              {singleTools.length > 0 && (
                <ToolGroup
                  title="Built-in tools"
                  note={singleTools.some(([key]) => !switchOn(key)) ? "dimmed: off in Settings → Tools" : undefined}
                  ids={singleTools.map(([, [n]]) => `builtin:${n}`)}
                  selected={selected}
                  onSetMany={setMany}
                >
                  {singleTools.map(([key, [n]]) => (
                    <ToolToggle
                      key={n}
                      id={`builtin:${n}`}
                      label={n}
                      hint={switchOn(key) ? toggleTitle(key) : `${toggleTitle(key)} (off in Settings → Tools)`}
                      selected={selected.has(`builtin:${n}`)}
                      off={!switchOn(key)}
                      onToggle={toggle}
                    />
                  ))}
                </ToolGroup>
              )}
              {toolSets.map(([key, names]) => (
                <ToolGroup
                  key={key}
                  title={toggleTitle(key)}
                  note={switchOn(key) ? undefined : "off in Settings → Tools"}
                  ids={names.map((n) => `builtin:${n}`)}
                  selected={selected}
                  onSetMany={setMany}
                >
                  {names.map((n) => (
                    <ToolToggle
                      key={n}
                      id={`builtin:${n}`}
                      label={n}
                      selected={selected.has(`builtin:${n}`)}
                      off={!switchOn(key)}
                      onToggle={toggle}
                    />
                  ))}
                </ToolGroup>
              ))}
            </>
          )}

          {mcp === null ? (
            <ToolNote busy>Listing MCP tools…</ToolNote>
          ) : (
            <>
              {mcpGroups.map(([serverId, g]) => (
                <ToolGroup
                  key={serverId}
                  title={g.name}
                  note="MCP"
                  ids={g.tools.map((n) => `mcp:${serverId}:${n}`)}
                  selected={selected}
                  onSetMany={setMany}
                >
                  {g.tools.map((n) => (
                    <ToolToggle
                      key={n}
                      id={`mcp:${serverId}:${n}`}
                      label={n}
                      selected={selected.has(`mcp:${serverId}:${n}`)}
                      onToggle={toggle}
                    />
                  ))}
                </ToolGroup>
              ))}
              {mcp.errors.map((e) => (
                <ToolNote key={e.server_id}>
                  {e.name} (MCP): couldn't list its tools — {e.error}
                </ToolNote>
              ))}
            </>
          )}

          {skills && skills.skills.length > 0 && (
            <ToolGroup
              title="Skills"
              note={
                !skillsOn
                  ? "off in the Skills tab"
                  : preloaded.length > 0
                    ? "preloaded ones are always allowed"
                    : undefined
              }
              ids={skills.skills.filter((s) => !preloaded.includes(s.name)).map((s) => `skill:${s.name}`)}
              selected={selected}
              onSetMany={setMany}
            >
              {skills.skills.map((s) =>
                preloaded.includes(s.name) ? (
                  <ToolToggle
                    key={s.name}
                    id={`skill:${s.name}`}
                    label={s.name}
                    hint="Preloaded, so allowed whatever this list says"
                    selected
                    locked
                    off={!skillsOn || !s.enabled}
                    onToggle={toggle}
                  />
                ) : (
                  <ToolToggle
                    key={s.name}
                    id={`skill:${s.name}`}
                    label={s.name}
                    hint={s.enabled ? s.description : `${s.description} (switched off)`}
                    selected={selected.has(`skill:${s.name}`)}
                    off={!skillsOn || !s.enabled}
                    onToggle={toggle}
                  />
                ),
              )}
            </ToolGroup>
          )}

          {subAgents.length > 0 && (
            <ToolGroup
              title={DELEGATE_TOGGLE.title}
              note={delegateOn ? "it may hand tasks to" : "off in Settings → Tools"}
              ids={subAgents.map((a) => `agent:${a.id}`)}
              selected={selected}
              onSetMany={setMany}
            >
              {subAgents.map((a) => (
                <ToolToggle
                  key={a.id}
                  id={`agent:${a.id}`}
                  label={a.name}
                  hint={a.description || undefined}
                  selected={selected.has(`agent:${a.id}`)}
                  off={!delegateOn}
                  onToggle={toggle}
                />
              ))}
            </ToolGroup>
          )}

          {unlisted.length > 0 && (
            <ToolGroup
              title="Not available right now"
              note="kept in case they come back — click one to drop it"
              ids={unlisted}
              selected={selected}
              onSetMany={setMany}
            >
              {unlisted.map((id) => (
                <ToolToggle key={id} id={id} label={unlistedLabel(id)} hint={id} selected off onToggle={toggle} />
              ))}
            </ToolGroup>
          )}
        </div>
      )}
    </div>
  );
}
