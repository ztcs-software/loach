import { create } from "zustand";
import { logger } from "@/lib/logger";
import {
  agentBuiltinTools,
  createAgent,
  deleteAgent,
  listAgents,
  updateAgent,
} from "@/lib/tauri";
import type { AgentView } from "@/lib/agents";
import type { Agent, AgentFields, BuiltinToolInfo } from "@/types";
import { useChatStore } from "./chatStore";
import { useSpaceStore } from "./spaceStore";

/**
 * Saved agents (Agents & Skills → Agents). Built-in agents aren't kept here:
 * they're fixed, in `src/lib/agents.ts`. A chat or Space names its agent by
 * id (`agent_id`, `default_agent_id`).
 */
interface AgentState {
  agents: Agent[];
  hydrated: boolean;
  error: string | null;
  /** What the editor's tool list offers as built-ins. Fetched once. */
  builtinTools: BuiltinToolInfo[] | null;
  /** The editor dialog: closed (`null`), a new agent (`agent: null`), or
   *  an existing one — read-only when it's built in. */
  editor: { agent: AgentView | null } | null;
  hydrate: () => Promise<void>;
  /** The saved agents, loading them first if that hasn't happened yet. */
  ensureLoaded: () => Promise<Agent[]>;
  create: (fields: AgentFields) => Promise<Agent>;
  update: (id: string, fields: AgentFields) => Promise<void>;
  remove: (id: string) => Promise<void>;
  openEditor: (agent: AgentView | null) => void;
  closeEditor: () => void;
  loadBuiltinTools: () => Promise<BuiltinToolInfo[]>;
}

export const useAgentStore = create<AgentState>((set, get) => ({
  agents: [],
  hydrated: false,
  error: null,
  builtinTools: null,
  editor: null,

  hydrate: async () => {
    try {
      const agents = await listAgents();
      set({ agents, hydrated: true, error: null });
    } catch (e) {
      logger.warn("Failed to load agents", e);
      set({ hydrated: true, error: e instanceof Error ? e.message : String(e) });
    }
  },

  ensureLoaded: async () => {
    if (!get().hydrated || get().error !== null) await get().hydrate();
    return get().agents;
  },

  create: async (fields) => {
    const agent = await createAgent(fields);
    set((s) => ({ agents: sortByName([...s.agents, agent]) }));
    return agent;
  },

  update: async (id, fields) => {
    await updateAgent(id, fields);
    set((s) => ({
      agents: sortByName(
        s.agents.map((a) => (a.id === id ? { ...a, ...fields, updated_at: Date.now() } : a)),
      ),
    }));
  },

  remove: async (id) => {
    await deleteAgent(id);
    set((s) => ({ agents: s.agents.filter((a) => a.id !== id) }));
    // The backend sent its chats and Spaces back to no agent; so do the
    // copies on screen.
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((x) => (x.agent_id === id ? { ...x, agent_id: null } : x)),
    }));
    useSpaceStore.setState((s) => ({
      spaces: s.spaces.map((x) =>
        x.default_agent_id === id ? { ...x, default_agent_id: null } : x,
      ),
    }));
  },

  openEditor: (agent) => set({ editor: { agent } }),
  closeEditor: () => set({ editor: null }),

  loadBuiltinTools: async () => {
    const cached = get().builtinTools;
    if (cached) return cached;
    const tools = await agentBuiltinTools();
    set({ builtinTools: tools });
    return tools;
  },
}));

/** As the backend lists them: by name, case-insensitively. */
function sortByName(agents: Agent[]): Agent[] {
  return [...agents].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.created_at - b.created_at,
  );
}
