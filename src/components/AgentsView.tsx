import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Copy,
  Cpu,
  Download,
  Eye,
  Folder,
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
import { Field } from "@/components/ui/field";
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
import { TONES } from "@/lib/tones";
import {
  claimAgentWorkspace,
  clearAgentWorkspace,
  exportAgent,
  importAgent,
  mcpTools,
  pickAgentWorkspace,
  pickNewAgentWorkspace,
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
import type { AgentFields, McpToolsOverview, ProviderId, SkillCatalog } from "@/types";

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

/** A folder picked for a new agent: held by the app under `token` until
 *  the agent is created; `path` is to show. */
type PickedFolder = { token: string; path: string };

const NO_SOURCES: LibrarySelection = { itemIds: [], datasetIds: [] };

/** Give a just-created agent the folder and Library sources picked in its
 *  editor. A failure leaves it without them, and says so. */
async function applyPicks(agentId: string, folder: PickedFolder | null, sources: LibrarySelection) {
  if (folder) {
    try {
      useAgentStore.getState().setWorkspace(agentId, await claimAgentWorkspace(agentId, folder.token));
    } catch (e) {
      toastError("The agent was saved without its folder", e);
    }
  }
  if (sources.itemIds.length + sources.datasetIds.length > 0) {
    try {
      await useLibraryStore.getState().addSources("agent", agentId, sources);
    } catch (e) {
      toastError("The agent was saved without its Library sources", e);
    }
  }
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
  const [tools, setTools] = useState<string[] | null>(null);
  const [rounds, setRounds] = useState(String(DEFAULT_MAX_ROUNDS));
  const [description, setDescription] = useState("");
  const [delegatable, setDelegatable] = useState(false);
  const [tone, setTone] = useState<string | null>(null);
  const [starters, setStarters] = useState<string[]>([]);
  const [memory, setMemory] = useState(true);
  const [skills, setSkills] = useState<string[]>([]);
  // A new agent's folder and Library sources, given to it once it's created.
  const [newFolder, setNewFolder] = useState<PickedFolder | null>(null);
  const [newSources, setNewSources] = useState<LibrarySelection>(NO_SOURCES);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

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
    setTools(a ? agentToolIds(a) : null);
    setRounds(String(a?.max_rounds ?? DEFAULT_MAX_ROUNDS));
    setDescription(a?.description ?? "");
    setDelegatable(a?.delegatable ?? false);
    setTone(a?.tone_id ?? null);
    setStarters(agentStarters(a));
    setMemory(a?.memory ?? true);
    setSkills(agentSkills(a));
    setNewFolder(null);
    setNewSources(NO_SOURCES);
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
          const on = links.filter((l) => l.enabled);
          setNewSources({
            itemIds: on.flatMap((l) => (l.item_id ? [l.item_id] : [])),
            datasetIds: on.flatMap((l) => (l.dataset_id ? [l.dataset_id] : [])),
          });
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
      return `The round limit must be a whole number between 1 and ${MAX_ROUNDS_LIMIT}.`;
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
      (!editing && (newFolder !== null || newSources.itemIds.length + newSources.datasetIds.length > 0)));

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
      setError(f);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (editing) {
        await update(editing.id, f);
      } else {
        const created = await create(f);
        await applyPicks(created.id, newFolder, newSources);
      }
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
              : "Picked for a chat, it switches the chat to its model and settings. Saved changes reach every chat using it — a new model or settings, when it's next picked."}
          </DialogDescription>
        </DialogHeader>

        {/* Padded on both sides (and below), so a focused field's ring isn't
            clipped by the scroll box. */}
        <div className="-mx-2 mt-2 min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-1">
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
          <Field label="Name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Read-only reviewer"
              maxLength={80}
              readOnly={readOnly}
              autoFocus={!readOnly}
              ref={nameRef}
            />
          </Field>

          <Field label="Description">
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What it's for, in a line — e.g. Finds where things are in a project folder"
              maxLength={MAX_DESCRIPTION_CHARS}
              readOnly={readOnly}
            />
          </Field>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-foreground/65">Icon</span>
            <div role="radiogroup" aria-label="Icon" className="flex flex-wrap gap-1.5">
              {/* A built-in agent's view shows just its own. */}
              {Object.entries(AGENT_ICONS)
                .filter(([key]) => !readOnly || key === icon)
                .map(([key, Icon]) => (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={icon === key}
                    aria-label={key.replace(/-/g, " ")}
                    title={key.replace(/-/g, " ")}
                    disabled={readOnly}
                    onClick={() => setIcon(key)}
                    className={cn(
                      "grid h-8 w-8 place-items-center rounded-lg border transition-colors disabled:cursor-default",
                      icon === key
                        ? "border-primary/50 bg-primary/10 text-primary"
                        : "border-foreground/10 bg-foreground/[0.03] text-foreground/60 enabled:hover:bg-foreground/[0.08]",
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </button>
                ))}
            </div>
          </div>

          <Field label="Instructions">
            <Textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              readOnly={readOnly}
              placeholder="What the agent is for and how it should work. Goes ahead of the chat's own instructions on every message."
              className="min-h-[140px] rounded-2xl border-foreground/10 bg-foreground/[0.05]"
            />
          </Field>

          {!readOnly && (
            <>
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-foreground/65">
                  Model <span className="font-normal text-foreground/45">(optional — leave it on Chat's model to keep the chat's)</span>
                </span>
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

              <ParamsEditor value={params} onChange={setParams} />

              <ToolPicker value={tools} onChange={setTools} self={editing?.id ?? null} preloaded={skills} />

              <SkillPicker value={skills} onChange={setSkills} />

              <Field label="Round limit">
                <div className="flex items-center gap-3">
                  <NumberInput
                    min={1}
                    max={MAX_ROUNDS_LIMIT}
                    step={1}
                    value={rounds}
                    onChange={(e) => setRounds(e.target.value)}
                    className="w-24"
                  />
                  <span className="text-[11px] text-foreground/50">
                    How many times one reply may go back to the model (1–{MAX_ROUNDS_LIMIT}, default{" "}
                    {DEFAULT_MAX_ROUNDS}). It can use tools in every round but the last.
                  </span>
                </div>
              </Field>

              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <span className="text-[11px] font-medium text-foreground/65">Sub-agent</span>
                  <p className="mt-0.5 text-[11px] text-foreground/50">
                    Other chats' models can hand it a self-contained task, and get back only its
                    answer. They see its description{description.trim() ? "" : " — add one, or they see the first line of its instructions"}.
                  </p>
                </div>
                <Switch checked={delegatable} onCheckedChange={setDelegatable} aria-label="Sub-agent" />
              </div>

              <TonePicker value={tone} onChange={setTone} />

              <StartersEditor value={starters} onChange={setStarters} />

              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <span className="text-[11px] font-medium text-foreground/65">Memory</span>
                  <p className="mt-0.5 text-[11px] text-foreground/50">
                    Its chats see what's remembered about you and add to it, as Settings and their
                    Space allow. Off: they neither read nor write memories.
                  </p>
                </div>
                <Switch checked={memory} onCheckedChange={setMemory} aria-label="Memory" />
              </div>

              <AgentFolder agent={editing} picked={newFolder} onPicked={setNewFolder} />

              <AgentSources
                agent={editing}
                picked={newSources}
                onPicked={setNewSources}
                beforeOpenLibrary={requestClose}
              />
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

/** The tone the agent's chats use unless they pick one — or none, leaving
 *  the chat's own (Settings' default). */
function TonePicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const options: { id: string | null; label: string; hint?: string }[] = [
    { id: null, label: "Chat's tone", hint: "Sets none: the chat keeps Settings' tone, or the one it picks." },
    ...TONES.map((t) => ({ id: t.id, label: t.label, hint: t.shortDescription })),
  ];
  return (
    <div className="space-y-1.5">
      <span className="text-[11px] font-medium text-foreground/65">
        Tone{" "}
        <span className="font-normal text-foreground/45">
          (its chats use it unless they pick another. Chat's tone sets none; Default is the model's natural voice)
        </span>
      </span>
      <div role="radiogroup" aria-label="Tone" className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o.id ?? "none"}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            title={o.hint}
            onClick={() => onChange(o.id)}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[11px] transition-colors",
              value === o.id
                ? "border-primary/50 bg-primary/10 text-foreground"
                : "border-foreground/10 bg-foreground/[0.03] text-foreground/65 hover:border-foreground/25 hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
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
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium text-foreground/65">
          Starter prompts <span className="font-normal text-foreground/45">(shown in an empty chat with the agent)</span>
        </span>
        {value.length < MAX_STARTERS && (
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
        )}
      </div>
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
 *  Picked in the native dialog: straight onto a saved agent, or for a new
 *  one held by the app (`picked`) until it's created. */
function AgentFolder({
  agent,
  picked,
  onPicked,
}: {
  agent: AgentView | null;
  picked: PickedFolder | null;
  onPicked: (folder: PickedFolder | null) => void;
}) {
  const live = useAgentStore((s) => (agent ? s.agents.find((a) => a.id === agent.id) : undefined));
  const setWorkspace = useAgentStore((s) => s.setWorkspace);
  const filesOn = useSettingsStore((s) => s.workspace_tool_enabled);
  const root = agent ? (live?.workspace_root ?? null) : (picked?.path ?? null);
  const pick = async () => {
    try {
      if (agent) {
        const path = await pickAgentWorkspace(agent.id);
        if (path) setWorkspace(agent.id, path);
      } else {
        const folder = await pickNewAgentWorkspace();
        if (folder) onPicked(folder);
      }
    } catch (e) {
      toastError("Couldn't set the folder", e);
    }
  };
  const clear = async () => {
    if (!agent) {
      onPicked(null);
      return;
    }
    try {
      await clearAgentWorkspace(agent.id);
      setWorkspace(agent.id, null);
    } catch (e) {
      toastError("Couldn't remove the folder", e);
    }
  };
  return (
    <div className="space-y-1.5">
      <span className="text-[11px] font-medium text-foreground/65">Folder</span>
      <p className="text-[11px] text-foreground/50">
        A chat that picks the agent and has no folder of its own gets this one, for the workspace file
        tools{filesOn ? "" : " — off in Settings → Tools"}. Chats that already have it keep it.
        {agent && " Saved as soon as you choose it, without Save."}
      </p>
      <div className="flex items-center gap-2">
        <span
          className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5 font-mono text-[11px] text-foreground/70"
          title={root ?? undefined}
        >
          <Folder className="h-3.5 w-3.5 shrink-0" />
          {/* Cut short at the start, keeping the folder's own name. */}
          <span className="truncate text-left [direction:rtl]">
            <bdi>{root ?? "None"}</bdi>
          </span>
        </span>
        <Button size="sm" variant="outline" className="h-8 shrink-0 rounded-lg text-xs" onClick={() => void pick()}>
          {root ? "Change…" : "Choose…"}
        </Button>
        {root && (
          <Button size="sm" variant="ghost" className="h-8 shrink-0 rounded-lg text-xs" onClick={() => void clear()}>
            Remove
          </Button>
        )}
      </div>
    </div>
  );
}

/** Library items and datasets the agent's chats draw on, beside the chat's
 *  own and its Space's. Linked straight to a saved agent; a new one's are
 *  held (`picked`) until it's created. `beforeOpenLibrary` closes the editor
 *  (asking first if it has unsaved changes) before the picker leaves for the
 *  Library page. */
function AgentSources({
  agent,
  picked,
  onPicked,
  beforeOpenLibrary,
}: {
  agent: AgentView | null;
  picked: LibrarySelection;
  onPicked: (sources: LibrarySelection) => void;
  beforeOpenLibrary: () => Promise<boolean>;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const agentId = agent?.id ?? null;
  const links = useLibraryStore((s) => (agentId ? s.sources[`agent:${agentId}`] : undefined));
  const items = useLibraryStore((s) => s.items);
  const datasets = useLibraryStore((s) => s.datasets);
  useEffect(() => {
    const lib = useLibraryStore.getState();
    if (!lib.hydrated) void lib.hydrate();
    if (!agentId) return;
    void lib.ensureSources("agent", agentId).catch((e) => toastError("Couldn't list the agent's sources", e));
  }, [agentId]);
  const list = links ?? [];
  const itemTitle = (id: string) => items.find((i) => i.id === id)?.title ?? "Library item";
  const datasetName = (id: string) => datasets.find((d) => d.id === id)?.name ?? "Dataset";
  const title = (l: (typeof list)[number]) => (l.item_id ? itemTitle(l.item_id) : datasetName(l.dataset_id!));
  const row = (key: string, itemId: string | null, name: string, off: boolean, controls: React.ReactNode) => {
    const item = itemId ? items.find((i) => i.id === itemId) : undefined;
    return (
      <li
        key={key}
        className="flex items-center gap-2 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-2.5 py-1.5 text-[11.5px]"
      >
        {item ? <ItemIcon item={item} size="sm" /> : <DatasetIcon size="sm" />}
        <span className={cn("min-w-0 flex-1 truncate", off && "text-foreground/40 line-through")}>{name}</span>
        {controls}
      </li>
    );
  };
  const removeButton = (name: string, onClick: () => void) => (
    <button
      type="button"
      aria-label={`Remove ${name}`}
      onClick={onClick}
      className="rounded-md p-1 text-foreground/45 hover:bg-foreground/10 hover:text-foreground"
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
  const rows = agentId
    ? list.map((l) =>
        row(
          l.id,
          l.item_id,
          title(l),
          !l.enabled,
          <>
            <Switch
              checked={l.enabled}
              onCheckedChange={(on) => void useLibraryStore.getState().setSourceEnabled("agent", agentId, l.id, on)}
              aria-label={`Use ${title(l)}`}
            />
            {removeButton(title(l), () => void useLibraryStore.getState().removeSource("agent", agentId, l.id))}
          </>,
        ),
      )
    : [
        ...picked.datasetIds.map((id) =>
          row(
            `d:${id}`,
            null,
            datasetName(id),
            false,
            removeButton(datasetName(id), () =>
              onPicked({ ...picked, datasetIds: picked.datasetIds.filter((x) => x !== id) }),
            ),
          ),
        ),
        ...picked.itemIds.map((id) =>
          row(
            `i:${id}`,
            id,
            itemTitle(id),
            false,
            removeButton(itemTitle(id), () => onPicked({ ...picked, itemIds: picked.itemIds.filter((x) => x !== id) })),
          ),
        ),
      ];
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium text-foreground/65">
          Library sources{" "}
          <span className="font-normal text-foreground/45">
            (its chats draw on them too{agentId ? "; changes here save right away" : ""})
          </span>
        </span>
        <button
          type="button"
          onClick={() => setPickerOpen(true)}
          className="inline-flex items-center gap-1 text-[11px] text-foreground/55 hover:text-foreground"
        >
          <Plus className="h-3 w-3" /> Add from Library
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="text-[11px] text-foreground/45">None yet.</p>
      ) : (
        <ul className="space-y-1">{rows}</ul>
      )}
      <LibraryPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title="Add from Library"
        description={`Link datasets, texts, files and links to ${agent ? `“${agent.name}”` : "the new agent"}. Every chat with the agent can use them.`}
        confirmLabel="Add to agent"
        beforeOpenLibrary={beforeOpenLibrary}
        linkedItemIds={agentId ? list.filter((l) => l.enabled && l.item_id).map((l) => l.item_id!) : picked.itemIds}
        linkedDatasetIds={
          agentId ? list.filter((l) => l.enabled && l.dataset_id).map((l) => l.dataset_id!) : picked.datasetIds
        }
        offItemIds={agentId ? list.filter((l) => !l.enabled && l.item_id).map((l) => l.item_id!) : undefined}
        offDatasetIds={agentId ? list.filter((l) => !l.enabled && l.dataset_id).map((l) => l.dataset_id!) : undefined}
        onConfirm={async (sel) => {
          if (!agentId) {
            onPicked({
              itemIds: [...picked.itemIds, ...sel.itemIds],
              datasetIds: [...picked.datasetIds, ...sel.datasetIds],
            });
            setPickerOpen(false);
            return;
          }
          try {
            await useLibraryStore.getState().addSources("agent", agentId, sel);
            setPickerOpen(false);
          } catch (e) {
            toastError("Couldn't link the sources", e);
          }
        }}
      />
    </div>
  );
}

function ParamsEditor({ value, onChange }: { value: ParamDraft; onChange: (v: ParamDraft) => void }) {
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
    <div className="space-y-1.5">
      <span className="text-[11px] font-medium text-foreground/65">
        Model settings <span className="font-normal text-foreground/45">(optional — empty ones stay as the chat has them)</span>
      </span>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {PARAM_FIELDS.map(numField)}
      </div>
      <div className="flex items-center gap-3 pt-1">
        <span className="text-[11px] text-foreground/55">Thinking</span>
        <div role="radiogroup" aria-label="Thinking" className="inline-flex rounded-lg border border-foreground/10 p-0.5">
          {(
            [
              ["", "Model default"],
              ["on", "On"],
              ["off", "Off"],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={value.think === v}
              onClick={() => set({ think: v })}
              className={cn(
                "rounded-md px-2.5 py-1 text-[11px] transition-colors",
                value.think === v ? "bg-foreground/[0.10] text-foreground" : "text-foreground/60 hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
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
      <span className="text-[11px] font-medium text-foreground/65">
        Preloaded skills
        {!skillsOn && <span className="ml-1.5 font-normal text-foreground/45">skills are off on the Skills tab</span>}
      </span>
      <p className="text-[11px] text-foreground/50">
        Loaded on every message of its chats, and in any task it's handed as a sub-agent — the model doesn't
        have to load them. Their instructions take up context on every message
        {tokens > 0 ? `: about ${tokens.toLocaleString()} tokens for these.` : "."}
      </p>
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
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span className="text-[11px] font-medium text-foreground/65">Tools</span>
          <p className="mt-0.5 text-[11px] text-foreground/50">
            {restricted
              ? "Only the ones picked here. A tool switched off in Settings stays off."
              : "Every tool the chat would get: built-ins, MCP servers and skills as Settings has them, and every sub-agent."}
          </p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-[11px] text-foreground/65">
          All tools
          <Switch checked={!restricted} onCheckedChange={(all) => onChange(all ? null : [])} aria-label="All tools" />
        </label>
      </div>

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

          <ToolGroup
            title={DELEGATE_TOGGLE.title}
            note={delegateOn ? "it may hand tasks to" : "off in Settings → Tools"}
            ids={subAgents.map((a) => `agent:${a.id}`)}
            selected={selected}
            onSetMany={setMany}
          >
            {subAgents.length === 0 ? (
              <p className="text-[11px] text-foreground/50">
                No other agent is a sub-agent yet: switch on Sub-agent in an agent's editor to list it here.
              </p>
            ) : (
              subAgents.map((a) => (
                <ToolToggle
                  key={a.id}
                  id={`agent:${a.id}`}
                  label={a.name}
                  hint={a.description || undefined}
                  selected={selected.has(`agent:${a.id}`)}
                  off={!delegateOn}
                  onToggle={toggle}
                />
              ))
            )}
          </ToolGroup>

          {unlisted.length > 0 && (
            <ToolGroup
              title="Not available right now"
              note="an MCP server that's off, a skill that's gone or an agent no longer a sub-agent — kept in case they come back; click one to drop it"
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
