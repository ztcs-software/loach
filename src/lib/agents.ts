import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  Bot,
  Brain,
  Bug,
  CalendarClock,
  Code,
  FlaskConical,
  Globe,
  GraduationCap,
  Languages,
  Lightbulb,
  ListChecks,
  Mail,
  Microscope,
  Newspaper,
  Palette,
  PenLine,
  Rocket,
  Scale,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { DEFAULT_PERSONA_ID, PERSONAS } from "@/lib/personas";
import type { Agent, AgentFields } from "@/types";

/** Icons an agent can wear, by the key stored on it. Keys are lowercase,
 *  digits and hyphens — the backend refuses anything else. */
export const AGENT_ICONS: Record<string, LucideIcon> = {
  bot: Bot,
  code: Code,
  "pen-line": PenLine,
  lightbulb: Lightbulb,
  sparkles: Sparkles,
  languages: Languages,
  search: Search,
  bug: Bug,
  terminal: Terminal,
  wrench: Wrench,
  brain: Brain,
  "book-open": BookOpen,
  "graduation-cap": GraduationCap,
  microscope: Microscope,
  "flask-conical": FlaskConical,
  globe: Globe,
  "list-checks": ListChecks,
  palette: Palette,
  rocket: Rocket,
  scale: Scale,
  shield: Shield,
  newspaper: Newspaper,
  mail: Mail,
  "calendar-clock": CalendarClock,
};

export const DEFAULT_AGENT_ICON = "bot";

/** The icon for `key`, or the default for one this build doesn't know. */
export function agentIcon(key: string): LucideIcon {
  return AGENT_ICONS[key] ?? Bot;
}

/** Round limit a new agent starts with — the providers' default. */
export const DEFAULT_MAX_ROUNDS = 10;
/** Highest round limit the backend accepts. */
export const MAX_ROUNDS_LIMIT = 50;

export const BUILT_IN_PREFIX = "builtin:";

/** An agent as the pickers and the Agents page show it. Built-in ones are
 *  fixed: they can't be edited or deleted, use the chat's model, and are
 *  never sub-agents. */
export interface AgentView extends Agent {
  builtIn: boolean;
}

function iconKeyOf(icon: LucideIcon): string {
  return Object.entries(AGENT_ICONS).find(([, i]) => i === icon)?.[0] ?? DEFAULT_AGENT_ICON;
}

/** What a built-in agent has beyond its persona's text, by persona id: the
 *  tools it may use — `BUILTIN_TOOLS` in src-tauri/src/agent/policy.rs
 *  applies them and must list the same (`tests/builtinAgentTools.test.ts`)
 *  — its starter prompts, and whether it uses memory. */
const BUILT_IN_EXTRAS: Record<string, { tools: string[]; starters: string[]; memory?: boolean }> = {
  "code-reviewer": {
    // Reads the chat's folder; can't change it.
    tools: [
      "builtin:list_directory",
      "builtin:find_files",
      "builtin:read_file",
      "builtin:search_files",
      "builtin:diff_text",
      "builtin:update_plan",
      "builtin:ask_user",
    ],
    starters: [
      "Review this code for bugs and security issues: ",
      "Review this diff before I merge it: ",
      "Check this for injection and unsafe input handling: ",
      "Is this function correct for every input? ",
    ],
  },
  "writing-editor": {
    tools: [],
    starters: [
      "Tighten this email without changing its tone: ",
      "Edit this for clarity and concision: ",
      "Make this message shorter and more direct: ",
      "What's unclear or weak in this draft? ",
    ],
  },
  brainstorm: {
    tools: [],
    starters: [
      "Give me ideas for ",
      "Help me come up with a name for ",
      "Poke holes in this idea: ",
      "Help me choose between these options: ",
    ],
  },
  eli5: {
    tools: [],
    starters: [
      "Explain this simply: ",
      "How does the internet actually work?",
      "What does an AI model like you actually do?",
      "Why do planes stay in the air?",
    ],
  },
  translator: {
    tools: [],
    starters: [
      "Translate into English: ",
      "Translate into Spanish, keeping it casual: ",
      "Translate this email into German, formal register: ",
      "What does this phrase mean, and how would a native speaker say it? ",
    ],
    // What it's given is someone else's text, often in the first person:
    // the memory extractor could save it as facts about the user.
    memory: false,
  },
};

/** Today's personas, as built-in agents. Private Chat still offers the same
 *  texts as persona pills — agents aren't available there. */
export const BUILT_IN_AGENTS: AgentView[] = PERSONAS.filter((p) => p.id !== DEFAULT_PERSONA_ID).map(
  (p) => {
    const extras = BUILT_IN_EXTRAS[p.id];
    return {
      id: `${BUILT_IN_PREFIX}${p.id}`,
      name: p.label,
      icon: iconKeyOf(p.icon),
      instructions: p.systemPrompt,
      provider: null,
      model: null,
      params_json: null,
      tools_json: extras ? JSON.stringify(extras.tools) : null,
      max_rounds: DEFAULT_MAX_ROUNDS,
      description: p.description,
      delegatable: false,
      tone_id: null,
      starters_json: extras ? JSON.stringify(extras.starters) : null,
      workspace_root: null,
      memory: extras?.memory ?? true,
      skills_json: null,
      created_at: 0,
      updated_at: 0,
      builtIn: true,
    };
  },
);

export function savedAgentView(agent: Agent): AgentView {
  return { ...agent, builtIn: false };
}

/** Longest description the backend accepts (`MAX_DESCRIPTION_CHARS`). */
export const MAX_DESCRIPTION_CHARS = 200;

/** Every agent the pickers offer: saved ones first, in the order given (the
 *  backend lists them by name), then the built-ins. */
export function allAgents(saved: readonly Agent[]): AgentView[] {
  return [...saved.map(savedAgentView), ...BUILT_IN_AGENTS];
}

/** The agent `id` names, or null for none — or for an id naming an agent
 *  that no longer exists, which the chat then runs without, as the backend
 *  does. */
export function findAgent(id: string | null | undefined, saved: readonly Agent[]): AgentView | null {
  if (!id) return null;
  if (id.startsWith(BUILT_IN_PREFIX)) return BUILT_IN_AGENTS.find((a) => a.id === id) ?? null;
  const agent = saved.find((a) => a.id === id);
  return agent ? savedAgentView(agent) : null;
}

/** The `@query` token right before the caret, if the caret sits in one. An
 *  `@` only counts at the start or after whitespace, so an email address
 *  doesn't open the list. */
export function agentMentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([^\s@]{0,40})$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

/** Agents matching an `@` query: name prefix first, then a word in the name
 *  starting with it, then the name containing it — each in the given order.
 *  A query with spaces typed as hyphens or underscores matches too. */
export function matchAgents(query: string, agents: readonly AgentView[], limit = 8): AgentView[] {
  const q = query.toLowerCase().replace(/[-_]+/g, " ");
  const rank = (a: AgentView) => {
    const name = a.name.toLowerCase();
    if (!q || name.startsWith(q)) return 0;
    if (name.split(/[\s\-_.]+/).some((w) => w.startsWith(q))) return 1;
    if (name.includes(q)) return 2;
    return -1;
  };
  return agents
    .map((a, i) => ({ a, i, r: rank(a) }))
    .filter(({ r }) => r >= 0)
    .sort((x, y) => x.r - y.r || x.i - y.i)
    .slice(0, limit)
    .map(({ a }) => a);
}

/** The agent's tool list, or null when it allows every tool. */
export function agentToolIds(agent: Pick<Agent, "tools_json">): string[] | null {
  if (agent.tools_json === null) return null;
  try {
    const ids: unknown = JSON.parse(agent.tools_json);
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The tone a chat running as `agentId` uses unless it picks one: its
 *  saved agent's, else none (built-in agents set none). */
export function agentToneOf(agentId: string | null | undefined, saved: readonly Agent[]): string | null {
  if (!agentId) return null;
  return saved.find((a) => a.id === agentId)?.tone_id ?? null;
}

/** The prompts an empty chat with `agent` offers to start with. */
export function agentStarters(agent: Pick<Agent, "starters_json"> | null | undefined): string[] {
  if (!agent?.starters_json) return [];
  try {
    const v: unknown = JSON.parse(agent.starters_json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  } catch {
    return [];
  }
}

/** Most skills an agent may preload (`MAX_SKILLS`). */
export const MAX_AGENT_SKILLS = 10;

/** The skills `agent` preloads, in its order. */
export function agentSkills(agent: Pick<Agent, "skills_json"> | null | undefined): string[] {
  if (!agent?.skills_json) return [];
  try {
    const v: unknown = JSON.parse(agent.skills_json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Longest name the backend accepts. */
const MAX_NAME_CHARS = 80;

/** A new agent's fields copied from `agent` — a saved one's duplicate, or a
 *  built-in one to customise — named as a copy. Not its folder or Library
 *  sources, which aren't fields. */
export function copyFields(agent: AgentView): AgentFields {
  const suffix = " (copy)";
  const base = Array.from(agent.name).slice(0, MAX_NAME_CHARS - suffix.length).join("");
  return {
    name: `${base}${suffix}`,
    icon: agent.icon,
    instructions: agent.instructions,
    provider: agent.provider,
    model: agent.model,
    params_json: agent.params_json,
    tools_json: agent.tools_json,
    max_rounds: agent.max_rounds,
    description: agent.description,
    delegatable: agent.delegatable,
    tone_id: agent.tone_id,
    starters_json: agent.starters_json,
    memory: agent.memory,
    skills_json: agent.skills_json,
  };
}
