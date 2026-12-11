import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  Eye,
  Folder,
  Info,
  Layers,
  Loader2,
  MessageSquarePlus,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Puzzle,
  Repeat,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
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
import { SkillsTab } from "@/components/settings/SkillsTab";
import { DELEGATE_TOGGLE, PLAN_TOGGLE, RUN_SCRIPT_TOGGLE, TOOL_TOGGLES } from "@/components/settings/ToolToggles";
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
  pickAgentWorkspace,
} from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { LibraryPicker, type LibrarySelection } from "@/components/library/LibraryPicker";
import { DatasetIcon, ItemIcon } from "@/components/library/libraryUi";
import { useAgentStore } from "@/stores/agentStore";
import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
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
  // would otherwise pop up again, reset, on the next visit.
  useEffect(() => () => useAgentStore.getState().closeEditor(), []);
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <ScrollArea className="flex-1">
        <div className="mx-auto w-full max-w-6xl px-8 py-8">
          {/* Both tabs' texts and the Agents tab's buttons always take up
              room — hidden on the other tab — so the tabs below stay put. */}
          <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0">
              <h1 className="flex items-center gap-2.5 text-3xl font-semibold tracking-tight text-foreground">
                <Bot className="h-6 w-6 text-foreground/60" />
                Agents &amp; Skills
              </h1>
              <div className="mt-2 grid max-w-xl text-sm text-foreground/55">
                <p className={cn("col-start-1 row-start-1", tab !== "agents" && "invisible")}>
                  An agent is a saved setup for a kind of work: instructions, a model and its settings, the tools it
                  may use and how many tool rounds a reply can take. Pick one for a chat from the composer's + menu or
                  by typing @.
                </p>
                <p className={cn("col-start-1 row-start-1", tab !== "skills" && "invisible")}>
                  Skills teach the model a kind of task. Agents can narrow which ones their chats are offered.
                </p>
              </div>
            </div>
            <div className={cn("flex items-center gap-2", tab !== "agents" && "invisible")}>
              <Button variant="outline" onClick={() => void importAgentFile()} className="gap-1.5 rounded-xl">
                <Upload className="h-4 w-4" />
                Import
              </Button>
              <Button onClick={() => openEditor(null)} className="gap-1.5 rounded-xl">
                <Plus className="h-4 w-4" />
                New agent
              </Button>
            </div>
          </header>

          <Tabs value={tab} onValueChange={(v) => setTab(v as AgentsTab)}>
            <TabsList>
              <TabsTrigger value="agents">Agents</TabsTrigger>
              <TabsTrigger value="skills">Skills</TabsTrigger>
            </TabsList>
            <TabsContent value="agents" className="mt-6">
              <AgentsGrid />
            </TabsContent>
            <TabsContent value="skills" className="mt-6">
              <div className="max-w-3xl space-y-6">
                <SkillsTab />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </ScrollArea>
      <AgentEditorDialog />
    </main>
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
    <div className="space-y-8">
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-[0.12em] text-foreground/55">
          Your agents
        </h2>
        {!hydrated ? (
          <div className="flex items-center gap-2 py-6 text-sm text-foreground/50">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading agents…
          </div>
        ) : loadError ? (
          <div className="rounded-2xl border border-destructive/30 px-4 py-4 text-sm text-foreground/70">
            Couldn't load your agents: {loadError}{" "}
            <button type="button" className="underline underline-offset-2" onClick={() => void hydrate()}>
              Try again
            </button>
          </div>
        ) : mine.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-foreground/15 px-6 py-8 text-center">
            <p className="text-sm text-foreground/60">
              No agents of your own yet. Make one for a job you do often — a read-only code
              reviewer, a researcher with web tools, a writer on a bigger model.
            </p>
            <Button onClick={() => openEditor(null)} variant="outline" className="mt-4 gap-1.5 rounded-xl">
              <Plus className="h-4 w-4" />
              Create your first agent
            </Button>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{mine.map(card)}</div>
        )}
      </section>
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-[0.12em] text-foreground/55">
          Built-in
        </h2>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{builtIn.map(card)}</div>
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
  const [menuOpen, setMenuOpen] = useState(false);
  const Icon = agentIcon(agent.icon);
  return (
    <article className="group relative flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]">
      {/* Opening the agent is a button stretched over the card, under its
          Chat and ⋯ buttons, as on a snippet's card. */}
      <button
        type="button"
        onClick={onOpen}
        aria-label={agent.builtIn ? `View agent: ${agent.name}` : `Edit agent: ${agent.name}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      />
      <header className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-1 text-[15px] font-semibold text-foreground/90">{agent.name}</h3>
        </div>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Agent actions"
              className={cn(
                "relative -m-1 rounded-md p-1 text-foreground/45 transition-opacity hover:bg-foreground/10 hover:text-foreground",
                menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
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

      <p className="mt-3 line-clamp-3 whitespace-pre-wrap text-[12.5px] leading-relaxed text-foreground/60">
        {agent.description || agent.instructions.trim() || "No instructions."}
      </p>

      <div className="flex-1" />

      <footer className="mt-4 flex items-center justify-between gap-2 border-t border-foreground/[0.06] pt-3">
        {/* Above the stretched button, so the chips' tooltips show; a click
            on them still opens the agent. */}
        <div onClick={onOpen} className="relative flex min-w-0 cursor-pointer flex-wrap items-center gap-1.5 text-[10.5px]">
          <MetaChip icon={<Cpu className="h-2.5 w-2.5 shrink-0" />} title={agent.model ? `${agent.provider} · ${agent.model}` : undefined}>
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
 *  error to show. */
function paramsJsonOf(base: string | null, d: ParamDraft): { json: string | null } | { error: string } {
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
  const error = PARAM_FIELDS.reduce<string | null>((e, f) => e ?? num(f), null);
  if (error) return { error };
  if (d.think) out.think = d.think === "on";
  else delete out.think;
  return { json: Object.keys(out).length > 0 ? JSON.stringify(out) : null };
}

/** The summary of the model settings shown while they're folded away:
 *  what's set, or "" when nothing is. */
function paramsSummary(d: ParamDraft): string {
  const set = PARAM_FIELDS.flatMap(({ key, label }) => (d[key].trim() ? [`${label} ${d[key].trim()}`] : []));
  if (d.think) set.push(`Thinking ${d.think}`);
  return set.join(" · ");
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

/** A group of the editor's fields, under a heading. */
function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 border-t border-foreground/10 pt-4 first:border-t-0 first:pt-0">
      {title && (
        <h3 className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-foreground/45">{title}</h3>
      )}
      {children}
    </section>
  );
}

/** A field's label (for the control `htmlFor` names), with an optional
 *  one-line `hint` under it, a longer note behind ⓘ (`more`: shown on
 *  hover, or under the hint on a click) and a control on the right
 *  (`aside`). */
function FieldHead({
  label,
  htmlFor,
  hint,
  more,
  aside,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  more?: string;
  aside?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="flex items-center gap-1">
          <label htmlFor={htmlFor} className="text-[12px] font-medium text-foreground/80">
            {label}
          </label>
          {more && (
            <button
              type="button"
              aria-label={`About ${label}`}
              aria-expanded={open}
              title={more}
              onClick={() => setOpen((o) => !o)}
              className="rounded p-0.5 text-foreground/40 transition-colors hover:text-foreground/75"
            >
              <Info className="h-3 w-3" />
            </button>
          )}
        </div>
        {hint && <p className="mt-0.5 text-[11.5px] text-foreground/55">{hint}</p>}
        {open && more && <p className="mt-1 text-[11.5px] text-foreground/55">{more}</p>}
      </div>
      {aside}
    </div>
  );
}

/** A row of two or three choices, one picked. */
function Segmented<T extends string>({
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
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 rounded-lg border border-foreground/10 p-0.5">
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cn(
            "rounded-md px-2.5 py-1 text-[11px] transition-colors",
            value === v ? "bg-foreground/[0.10] text-foreground" : "text-foreground/60 hover:text-foreground",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function AgentEditorDialog() {
  const { confirm } = useConfirm();
  const editor = useAgentStore((s) => s.editor);
  const close = useAgentStore((s) => s.closeEditor);
  const create = useAgentStore((s) => s.create);
  const update = useAgentStore((s) => s.update);
  const editing = editor?.agent ?? null;
  const readOnly = !!editing?.builtIn;

  const [name, setName] = useState("");
  const [icon, setIcon] = useState(DEFAULT_AGENT_ICON);
  const [instructions, setInstructions] = useState("");
  const [provider, setProvider] = useState<ProviderId | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [params, setParams] = useState<ParamDraft>(EMPTY_PARAMS);
  const [paramsOpen, setParamsOpen] = useState(false);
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
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const descriptionId = useId();
  const instructionsId = useId();
  const roundsId = useId();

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
    setName(a?.name ?? "");
    setIcon(a?.icon ?? DEFAULT_AGENT_ICON);
    setInstructions(a?.instructions ?? "");
    setProvider(a?.provider ?? null);
    setModel(a?.model ?? null);
    setParams(draftOf(a?.params_json ?? null));
    setParamsOpen(false);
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
    // Customize swaps a built-in agent's view for the editor in the open
    // dialog, where focus would stay on the button that is now Create.
    // (On a fresh opening the field isn't mounted yet: the dialog focuses it.)
    if (!editor.agent?.builtIn) nameRef.current?.focus();
    // A duplicate starts with the Library sources switched on for the
    // original, listed so they can be taken off before it's created.
    let stale = false;
    if (editor.copyOf) {
      useLibraryStore
        .getState()
        .ensureSources("agent", editor.copyOf)
        .then((links) => {
          if (stale) return;
          setSourcesDraft(
            links
              .filter((l) => l.enabled)
              .map((l) => ({ id: null, itemId: l.item_id, datasetId: l.dataset_id, enabled: true })),
          );
        })
        .catch((e) => toastError("Couldn't list the original's Library sources", e));
    }
    return () => {
      stale = true;
    };
  }, [editor]);

  const fields = (): AgentFields | string => {
    const n = name.trim();
    if (!n) return "Give the agent a name.";
    const r = Number(rounds);
    if (!Number.isInteger(r) || r < 1 || r > MAX_ROUNDS_LIMIT) {
      return `Max tool rounds must be a whole number between 1 and ${MAX_ROUNDS_LIMIT}.`;
    }
    const p = paramsJsonOf(editing?.params_json ?? null, params);
    if ("error" in p) return p.error;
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
  const baseline = JSON.stringify({
    name: editing?.name ?? "",
    icon: editing?.icon ?? DEFAULT_AGENT_ICON,
    instructions: editing?.instructions ?? "",
    provider: editing?.provider ?? null,
    model: editing?.model ?? null,
    params: draftOf(editing?.params_json ?? null),
    tools: editing ? agentToolIds(editing) : null,
    rounds: String(editing?.max_rounds ?? DEFAULT_MAX_ROUNDS),
    description: editing?.description ?? "",
    delegatable: editing?.delegatable ?? false,
    tone: editing?.tone_id ?? null,
    starters: agentStarters(editing),
    memory: editing?.memory ?? true,
    skills: agentSkills(editing),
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
      tools,
      rounds,
      description,
      delegatable,
      tone,
      starters: starters.map((s) => s.trim()).filter(Boolean),
      memory,
      skills,
    }) !== baseline ||
      folder.path !== savedFolder ||
      hasSourceChanges(sourceEdits));

  // Escape, the backdrop, ✕, Cancel and the Library picker's Open Library
  // all come through here. Resolves to whether the editor closed.
  const requestClose = async (): Promise<boolean> => {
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
    if (typeof f === "string") {
      // Folded away, a bad model setting would be out of sight.
      if ("error" in paramsJsonOf(editing?.params_json ?? null, params)) setParamsOpen(true);
      setError(f);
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
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!editor} onOpenChange={(o) => !o && void requestClose()}>
      <DialogContent
        className="flex max-h-[84vh] max-w-2xl flex-col"
        // A built-in agent's view focuses Close rather than its first
        // field, which took focus and its ring as if it were editable.
        onOpenAutoFocus={(e) => {
          if (!readOnly) return;
          e.preventDefault();
          closeRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{readOnly ? editing!.name : editing ? "Edit agent" : "New agent"}</DialogTitle>
          <DialogDescription>
            {readOnly
              ? "A built-in agent: it uses the chat's model and every tool, and can't be edited."
              : editing
                ? "Saved changes reach every chat using it."
                : "Pick it in a chat to give that chat its instructions, model and tools."}
          </DialogDescription>
        </DialogHeader>

        {/* Padded on both sides (and below), so a focused field's ring isn't
            clipped by the scroll box. */}
        <div className="-mx-2 mt-2 min-h-0 flex-1 space-y-5 overflow-y-auto px-2 pb-1">
          {editor?.notes && editor.notes.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-[11.5px] text-foreground/70">
              <p className="font-medium text-foreground/80">Imported — check it before you save:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {editor.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </div>
          )}

          <Section>
            <div className="space-y-1.5">
              <FieldHead label="Name" htmlFor={nameId} />
              <div className="flex items-center gap-2">
                <IconPicker value={icon} onChange={setIcon} readOnly={readOnly} />
                <Input
                  id={nameId}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Read-only reviewer"
                  maxLength={80}
                  readOnly={readOnly}
                  autoFocus={!readOnly}
                  ref={nameRef}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <FieldHead label="Description" htmlFor={descriptionId} />
              <Input
                id={descriptionId}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What it's for, in a line — e.g. Finds where things are in a project folder"
                maxLength={MAX_DESCRIPTION_CHARS}
                readOnly={readOnly}
              />
            </div>

            {!readOnly && (
              <FieldHead
                label="Sub-agent"
                hint="Other chats' models can hand it a task and get back only its answer."
                more="They see its description, or the first line of its instructions if it has none."
                aside={<Switch checked={delegatable} onCheckedChange={setDelegatable} aria-label="Sub-agent" />}
              />
            )}
          </Section>

          <Section title="Behaviour">
            <div className="space-y-1.5">
              <FieldHead label="Instructions" htmlFor={instructionsId} />
              <Textarea
                id={instructionsId}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                readOnly={readOnly}
                placeholder="What the agent is for and how it should work. Goes ahead of the chat's own instructions on every message."
                className="min-h-[140px] rounded-2xl border-foreground/10 bg-foreground/[0.05]"
              />
            </div>
            {!readOnly && (
              <>
                <TonePicker value={tone} onChange={setTone} />
                <StartersEditor value={starters} onChange={setStarters} />
              </>
            )}
          </Section>

          {!readOnly && (
            <>
              <Section title="Model">
                <div className="space-y-1.5">
                  <FieldHead
                    label="Model"
                    more="Picking the agent switches a chat to this model and these settings. A change here reaches the chats using the agent when it's next picked."
                  />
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
                </div>
                <ParamsEditor value={params} onChange={setParams} open={paramsOpen} onOpenChange={setParamsOpen} />
              </Section>

              <Section title="Tools">
                <ToolPicker value={tools} onChange={setTools} self={editing?.id ?? null} preloaded={skills} />

                <SkillPicker value={skills} onChange={setSkills} />

                <div className="space-y-1.5">
                  <FieldHead
                    label="Max tool rounds"
                    htmlFor={roundsId}
                    more="How many times one reply may go back to the model. It can use tools in every round but the last."
                  />
                  <div className="flex items-center gap-3">
                    <NumberInput
                      id={roundsId}
                      min={1}
                      max={MAX_ROUNDS_LIMIT}
                      step={1}
                      value={rounds}
                      onChange={(e) => setRounds(e.target.value)}
                      className="w-24"
                    />
                    <span className="text-[11.5px] text-foreground/55">
                      1–{MAX_ROUNDS_LIMIT}, default {DEFAULT_MAX_ROUNDS}
                    </span>
                  </div>
                </div>
              </Section>

              <Section title="Context">
                <AgentFolder value={folder} onChange={setFolder} />

                <AgentSources
                  agentId={editing?.id ?? null}
                  agentName={editing?.name ?? null}
                  value={sources}
                  loading={savedSources === undefined}
                  onChange={setSourcesDraft}
                  beforeOpenLibrary={requestClose}
                />

                <FieldHead
                  label="Memory"
                  hint="Its chats read and add to what's remembered about you."
                  more="As Settings and their Space allow. Off, they neither read nor write memories."
                  aside={<Switch checked={memory} onCheckedChange={setMemory} aria-label="Memory" />}
                />
              </Section>
            </>
          )}
        </div>

        <div className="mt-3 flex items-center justify-end gap-2">
          {/* Beside Save rather than at the end of the form, which is
              usually scrolled out of sight. */}
          {error && <p className="mr-auto min-w-0 text-xs text-destructive">{error}</p>}
          {readOnly ? (
            <>
              <Button ref={closeRef} variant="outline" onClick={close} className="rounded-lg">
                Close
              </Button>
              <Button
                variant="outline"
                onClick={() => useAgentStore.getState().openEditor(null, { draft: copyFields(editing!) })}
                className="gap-1.5 rounded-lg"
              >
                <Copy className="h-4 w-4" />
                Customize
              </Button>
              <Button
                onClick={() => {
                  close();
                  void startChatWith(editing!.id);
                }}
                className="gap-1.5 rounded-lg"
              >
                <MessageSquarePlus className="h-4 w-4" />
                New chat
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => void requestClose()} className="rounded-lg">
                Cancel
              </Button>
              <Button
                onClick={() => void handleSave()}
                disabled={saving || !name.trim() || (!!editing && !dirty)}
                className="rounded-lg"
              >
                {editing ? (saving ? "Saving…" : "Save") : saving ? "Creating…" : "Create"}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The agent's icon: a button beside its name that opens the choices. A
 *  built-in agent's view shows just its own. */
function IconPicker({
  value,
  onChange,
  readOnly,
}: {
  value: string;
  onChange: (key: string) => void;
  readOnly: boolean;
}) {
  const Current = agentIcon(value);
  const label = `Icon: ${value.replace(/-/g, " ")}`;
  const face =
    "grid h-10 w-10 shrink-0 place-items-center rounded-2xl border border-foreground/10 bg-foreground/[0.05] text-foreground/75";
  if (readOnly) {
    return (
      <span role="img" aria-label={label} className={face}>
        <Current className="h-4 w-4" />
      </span>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title="Change the icon"
          className={cn(
            face,
            "transition-colors hover:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          <Current className="h-4 w-4" />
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
const CHATS_TONE_HINT = "keeps the chat's own";

/** The tone the agent's chats use unless they pick one — or none, leaving
 *  the chat's own (Settings' default). */
function TonePicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const current = getTone(value);
  const item = (id: string | null, label: string, hint: string) => (
    <DropdownMenuItem key={id ?? "none"} onSelect={() => onChange(id)}>
      <Check className={cn("h-4 w-4 shrink-0", (current?.id ?? null) !== id && "opacity-0")} />
      <span>{label}</span>
      <span className="ml-auto pl-3 text-[11px] text-foreground/45">{hint}</span>
    </DropdownMenuItem>
  );
  return (
    <div className="space-y-1.5">
      <FieldHead label="Tone" more="Its chats use it unless they pick another." />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            aria-label={`Tone: ${current?.label ?? CHATS_TONE_LABEL}`}
            className="h-11 w-full justify-between gap-2 rounded-xl border-foreground/10 bg-foreground/[0.03] px-4 text-left font-normal hover:bg-foreground/[0.06]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className={cn("shrink-0", current ? "text-foreground/90" : "text-foreground/55")}>
                {current?.label ?? CHATS_TONE_LABEL}
              </span>
              <span className="truncate text-[11px] text-foreground/45">
                {current?.shortDescription ?? CHATS_TONE_HINT}
              </span>
            </span>
            <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[--radix-dropdown-menu-trigger-width]">
          {item(null, CHATS_TONE_LABEL, CHATS_TONE_HINT)}
          <DropdownMenuSeparator />
          {TONES.map((t) => item(t.id, t.label, t.shortDescription))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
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
    <div className="space-y-1.5">
      <FieldHead
        label="Starter prompts"
        hint="Shown in an empty chat with the agent."
        aside={
          value.length < MAX_STARTERS && (
            <button
              type="button"
              onClick={() => {
                setAdded(value.length);
                onChange([...value, ""]);
              }}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] text-foreground/55 hover:text-foreground"
            >
              <Plus className="h-3 w-3" /> Add a starter prompt
            </button>
          )
        }
      />
      {value.map((s, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            value={s}
            onChange={(e) => set(i, e.target.value)}
            maxLength={MAX_STARTER_CHARS}
            placeholder="e.g. Find where this project handles login"
            className="h-9"
            autoFocus={i === added}
          />
          <button
            type="button"
            aria-label="Remove starter prompt"
            onClick={() => onChange(value.filter((_, j) => j !== i))}
            className="rounded-md p-1.5 text-foreground/45 hover:bg-foreground/10 hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** The folder a chat picking the agent gets when it has none of its own.
 *  Picked in the native dialog, which the app holds on to (`token`) until
 *  Save gives it to the agent. */
function AgentFolder({ value, onChange }: { value: FolderDraft; onChange: (folder: FolderDraft) => void }) {
  const filesOn = useSettingsStore((s) => s.workspace_tool_enabled);
  const pick = async () => {
    try {
      const folder = await pickAgentWorkspace();
      if (folder) onChange(folder);
    } catch (e) {
      toastError("Couldn't set the folder", e);
    }
  };
  return (
    <div className="space-y-1.5">
      <FieldHead
        label="Folder"
        hint={`Given to a chat that picks the agent and has no folder of its own.${filesOn ? "" : " The workspace file tools are off in Settings → Tools."}`}
        more="It's for the workspace file tools. Chats that already have it keep it if you change it here."
      />
      <div className="flex items-center gap-2">
        <span
          className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5 font-mono text-[11px] text-foreground/70"
          title={value.path ?? undefined}
        >
          <Folder className="h-3.5 w-3.5 shrink-0" />
          {/* Cut short at the start, keeping the folder's own name. */}
          <span className="truncate text-left [direction:rtl]">
            <bdi>{value.path ?? "None"}</bdi>
          </span>
        </span>
        <Button size="sm" variant="outline" className="h-8 shrink-0 rounded-lg text-xs" onClick={() => void pick()}>
          {value.path ? "Change…" : "Choose…"}
        </Button>
        {value.path && (
          <Button size="sm" variant="ghost" className="h-8 shrink-0 rounded-lg text-xs" onClick={() => onChange(NO_FOLDER)}>
            Remove
          </Button>
        )}
      </div>
    </div>
  );
}

/** Library items and datasets the agent's chats draw on, beside the chat's
 *  own and its Space's: the saved ones (`agentId`'s, listed here once they
 *  load), as edited, linked on Save. `beforeOpenLibrary` closes the editor
 *  (asking first if it has unsaved changes) before the picker leaves for
 *  the Library page. */
function AgentSources({
  agentId,
  agentName,
  value,
  loading,
  onChange,
  beforeOpenLibrary,
}: {
  agentId: string | null;
  agentName: string | null;
  value: SourceDraft[];
  loading: boolean;
  onChange: (sources: SourceDraft[]) => void;
  beforeOpenLibrary: () => Promise<boolean>;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const items = useLibraryStore((s) => s.items);
  const datasets = useLibraryStore((s) => s.datasets);
  useEffect(() => {
    const lib = useLibraryStore.getState();
    if (!lib.hydrated) void lib.hydrate();
    if (!agentId) return;
    void lib.ensureSources("agent", agentId).catch((e) => toastError("Couldn't list the agent's sources", e));
  }, [agentId]);
  const title = (s: SourceDraft) =>
    s.itemId
      ? (items.find((i) => i.id === s.itemId)?.title ?? "Library item")
      : (datasets.find((d) => d.id === s.datasetId)?.name ?? "Dataset");
  const replace = (i: number, next: SourceDraft | null) =>
    onChange(next ? value.map((s, j) => (j === i ? next : s)) : value.filter((_, j) => j !== i));
  const ids = (enabled: boolean, kind: "itemId" | "datasetId") =>
    value.flatMap((s) => {
      const id = s[kind];
      return s.enabled === enabled && id ? [id] : [];
    });
  return (
    <div className="space-y-1.5">
      <FieldHead
        label="Library sources"
        hint="Its chats draw on them too."
        aside={
          <button
            type="button"
            disabled={loading}
            onClick={() => setPickerOpen(true)}
            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-foreground/55 hover:text-foreground disabled:opacity-50"
          >
            <Plus className="h-3 w-3" /> Add from Library
          </button>
        }
      />
      {loading ? (
        <p className="flex items-center gap-2 text-[11px] text-foreground/50">
          <Loader2 className="h-3 w-3 animate-spin" /> Listing sources…
        </p>
      ) : value.length === 0 ? (
        <p className="text-[11px] text-foreground/45">None yet.</p>
      ) : (
        <ul className="space-y-1">
          {value.map((s, i) => {
            const name = title(s);
            const item = s.itemId ? items.find((x) => x.id === s.itemId) : undefined;
            return (
              <li
                key={s.id ?? `${s.itemId ?? ""}:${s.datasetId ?? ""}`}
                className="flex items-center gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5 text-[11.5px]"
              >
                {item ? <ItemIcon item={item} size="sm" /> : <DatasetIcon size="sm" />}
                <span className={cn("min-w-0 flex-1 truncate", !s.enabled && "text-foreground/40 line-through")}>
                  {name}
                </span>
                {/* Linked already: it can be switched off rather than removed. */}
                {s.id && (
                  <Switch
                    checked={s.enabled}
                    onCheckedChange={(on) => replace(i, { ...s, enabled: on })}
                    aria-label={`Use ${name}`}
                  />
                )}
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  onClick={() => replace(i, null)}
                  className="rounded-md p-1 text-foreground/45 hover:bg-foreground/10 hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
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
    </div>
  );
}

/** The model settings, folded away under a summary of what's set. */
function ParamsEditor({
  value,
  onChange,
  open,
  onOpenChange,
}: {
  value: ParamDraft;
  onChange: (v: ParamDraft) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const set = (patch: Partial<ParamDraft>) => onChange({ ...value, ...patch });
  const numField = ({ key, label, min, max, step }: (typeof PARAM_FIELDS)[number]) => (
    <label key={key} className="block space-y-1">
      <span className="text-[11px] text-foreground/55">{label}</span>
      <NumberInput
        min={min}
        max={max}
        step={step}
        value={value[key]}
        onChange={(e) => set({ [key]: e.target.value })}
        placeholder="Default"
        className="h-9"
      />
    </label>
  );
  return (
    <div className="space-y-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="flex w-full min-w-0 items-center gap-1.5 text-left"
      >
        <ChevronRight
          className={cn("h-3.5 w-3.5 shrink-0 text-foreground/50 transition-transform", open && "rotate-90")}
        />
        <span className="shrink-0 text-[12px] font-medium text-foreground/80">Model settings</span>
        <span className="min-w-0 truncate text-[11.5px] text-foreground/50">
          {paramsSummary(value) || "as the chat has them"}
        </span>
      </button>
      {open && (
        <div className="space-y-3 pl-5">
          <p className="text-[11.5px] text-foreground/55">Empty ones stay as the chat has them.</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">{PARAM_FIELDS.map(numField)}</div>
          <div className="flex items-center gap-3">
            <span className="text-[11px] text-foreground/55">Thinking</span>
            <Segmented
              label="Thinking"
              value={value.think}
              options={[["", "Model default"], ["on", "On"], ["off", "Off"]] as const}
              onChange={(think) => set({ think })}
            />
          </div>
        </div>
      )}
    </div>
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
    <div className="space-y-1.5">
      <FieldHead
        label="Preloaded skills"
        hint={`Loaded with every message, without the model asking${tokens > 0 ? ` — about ${tokens.toLocaleString()} tokens of context` : ""}.${skillsOn ? "" : " Skills are off on the Skills tab."}`}
        more="Loaded on every message of its chats, and in any task it's handed as a sub-agent. Their instructions take up context on every message."
      />
      {catalog === null ? (
        <p className="flex items-center gap-2 text-[11px] text-foreground/50">
          <Loader2 className="h-3 w-3 animate-spin" /> Listing skills…
        </p>
      ) : installed.length === 0 && missing.length === 0 ? (
        <p className="text-[11px] text-foreground/50">No skills installed yet: add one on the Skills tab.</p>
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
        <p className="text-[11px] text-foreground/50">
          {missing.join(", ")} {missing.length === 1 ? "isn't" : "aren't"} installed here — kept, in case{" "}
          {missing.length === 1 ? "it comes" : "they come"} back.
        </p>
      )}
      {full && <p className="text-[11px] text-foreground/50">An agent can preload up to {MAX_AGENT_SKILLS} skills.</p>}
    </div>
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
        "inline-flex max-w-full items-center rounded-full border px-2 py-1 font-mono text-[11px] transition-colors disabled:cursor-default",
        selected
          ? "border-primary/50 bg-primary/10 text-foreground"
          : "border-foreground/10 bg-foreground/[0.03] text-foreground/65 hover:border-foreground/25 hover:text-foreground",
        off && "opacity-50",
      )}
    >
      <span className="truncate">{label}</span>
    </button>
  );
}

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
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11.5px] font-medium text-foreground/75">
          {title}
          {note && <span className="ml-1.5 font-normal text-foreground/45">{note}</span>}
        </span>
        {ids.length > 1 && (
          <button
            type="button"
            onClick={() => onSetMany(ids, !allOn)}
            className="text-[11px] text-foreground/50 underline-offset-2 hover:text-foreground hover:underline"
          >
            {allOn ? "None" : "All"}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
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
    [...TOOL_TOGGLES, RUN_SCRIPT_TOGGLE, PLAN_TOGGLE, DELEGATE_TOGGLE].find((t) => t.key === key)?.title ?? key;
  const delegateOn = switchOn(DELEGATE_TOGGLE.key);

  return (
    <div className="space-y-2.5">
      <FieldHead
        label="Tools"
        hint={
          restricted
            ? "Only the ones picked here. A tool switched off in Settings stays off."
            : "Everything the chat would get, as Settings has it: built-ins, MCP servers, skills and sub-agents."
        }
        aside={
          <Segmented
            label="Tools"
            value={restricted ? "some" : "all"}
            options={[["all", "All tools"], ["some", "Only selected"]] as const}
            onChange={(v) => onChange(v === "all" ? null : (value ?? []))}
          />
        }
      />

      {restricted && (
        <div className="space-y-4 rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-3.5">
          {builtins === null ? (
            <p className="flex items-center gap-2 text-[11px] text-foreground/50">
              <Loader2 className="h-3 w-3 animate-spin" /> Listing tools…
            </p>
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
            <p className="flex items-center gap-2 text-[11px] text-foreground/50">
              <Loader2 className="h-3 w-3 animate-spin" /> Listing MCP tools…
            </p>
          ) : (
            <>
              {mcpGroups.map(([serverId, g]) => (
                <ToolGroup
                  key={serverId}
                  title={`MCP · ${g.name}`}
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
                <p key={e.server_id} className="text-[11px] text-foreground/50">
                  MCP · {e.name}: couldn't list its tools ({e.error})
                </p>
              ))}
            </>
          )}

          {skills && skills.skills.length > 0 && (
            <ToolGroup
              title="Skills"
              note={
                !skillsOn
                  ? "skills are off on the Skills tab"
                  : preloaded.length > 0
                    ? "the preloaded ones are always allowed"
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
