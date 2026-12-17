// A chat's agent: picked before the chat exists (the welcome screen, a
// Space's page) or inherited from the Space's default, switched in an open
// chat, and its instructions heading the system prompt.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Session, Space } from "@/types";
import { __testing, useChatStore } from "./chatStore";
import { useAgentStore } from "./agentStore";
import { useModelsStore } from "./modelsStore";
import { useSettingsStore } from "./settingsStore";
import { useSpaceStore } from "./spaceStore";
import { useToastStore } from "./toastStore";
import { useUIStore } from "./uiStore";

// A refused switch toasts, and toasts time out through `window`.
vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const reviewer: Agent = {
  id: "agent-1",
  name: "Reviewer",
  icon: "code",
  instructions: "Review strictly.",
  provider: "openai",
  model: "big-model",
  params_json: JSON.stringify({ temperature: 0.1 }),
  tools_json: "[]",
  max_rounds: 4,
  description: "",
  delegatable: false,
  tone_id: null,
  starters_json: null,
  skills_json: null,
  workspace_root: null,
  memory: true,
  created_at: 0,
  updated_at: 0,
};

const session = (id: string) => useChatStore.getState().sessions.find((s) => s.id === id)!;
const params = (s: Session) => (s.params_json ? JSON.parse(s.params_json) : null);

beforeEach(() => {
  useSettingsStore.setState({
    default_model_choice: "recent",
    default_provider: "ollama",
    default_model: "small:1b",
    global_system_prompt: "",
    global_memory_enabled: false,
    temporal_awareness: false,
    default_tone_id: "default",
  });
  useModelsStore.setState({ models: [], modelDefaults: {}, modelCapabilities: {} });
  useSpaceStore.setState({ spaces: [], activeSpaceId: null, viewingSpaceId: null });
  useAgentStore.setState({ agents: [reviewer], hydrated: true, error: null });
  useUIStore.setState({ pendingAgent: null });
  useChatStore.setState({ sessions: [], activeSessionId: null, messages: {} });
});

describe("a new chat's agent", () => {
  it("is the one picked before the chat existed, with its model and settings", async () => {
    useUIStore.getState().setPendingAgent({ id: reviewer.id });
    const s = await useChatStore.getState().newSession({ spaceId: null });
    await tick();
    expect(session(s.id)).toMatchObject({ agent_id: "agent-1", provider: "openai", model: "big-model" });
    expect(params(session(s.id))).toEqual({ temperature: 0.1 });
    expect(useUIStore.getState().pendingAgent).toBeNull();
    // The agent's model is the agent's: new chats don't default to it.
    expect(useSettingsStore.getState().default_model).toBe("small:1b");
  });

  it("is the Space's default unless one — even none — was picked", async () => {
    useSpaceStore.setState({
      spaces: [{ id: "sp", default_agent_id: "builtin:translator" } as Space],
    });
    const fromSpace = await useChatStore.getState().newSession({ spaceId: "sp" });
    expect(fromSpace.agent_id).toBe("builtin:translator");
    // A built-in agent keeps the chat on its usual model.
    expect(fromSpace.model).toBe("small:1b");

    useUIStore.getState().setPendingAgent({ id: null });
    const none = await useChatStore.getState().newSession({ spaceId: "sp" });
    expect(none.agent_id).toBeNull();
  });
});

describe("switching an open chat's agent", () => {
  it("switches the model and settings, and back to none leaves them", async () => {
    const s = await useChatStore.getState().newSession({ spaceId: null });
    await useChatStore.getState().setSessionAgent(s.id, reviewer.id);
    expect(session(s.id)).toMatchObject({ agent_id: "agent-1", model: "big-model" });
    expect(params(session(s.id))).toEqual({ temperature: 0.1 });

    await useChatStore.getState().setSessionAgent(s.id, null);
    expect(session(s.id)).toMatchObject({ agent_id: null, model: "big-model" });
  });

  it("sets only the settings the agent has, leaving the chat's others", async () => {
    const s = await useChatStore.getState().newSession({ spaceId: null });
    await useChatStore.getState().setSessionParams(s.id, { num_ctx: 8192, temperature: 0.7 });
    await useChatStore.getState().setSessionAgent(s.id, reviewer.id);
    expect(params(session(s.id))).toEqual({ num_ctx: 8192, temperature: 0.1 });
  });

  it("refuses an agent that no longer exists", async () => {
    const s = await useChatStore.getState().newSession({ spaceId: null });
    await useChatStore.getState().setSessionAgent(s.id, "deleted");
    expect(session(s.id).agent_id).toBeNull();
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ title: "Couldn't change agent" });
  });
});

describe("the agent's instructions", () => {
  it("head the system prompt, ahead of the chat's own", async () => {
    const s = {
      ...(await useChatStore.getState().newSession({ spaceId: null })),
      agent_id: "agent-1",
      system_prompt: "Answer in Polish.",
    };
    const { request } = await __testing.buildTaskRequest(s, s.id, [], "hi", []);
    expect(request.system_prompt).toBe("Review strictly.\n\nAnswer in Polish.");
  });

  describe("templated", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 1, 9, 30));
      useSettingsStore.setState({ user_name: "Ada", temporal_awareness: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const requestAs = async (instructions: string) => {
      useAgentStore.setState({ agents: [{ ...reviewer, instructions }] });
      const s = {
        ...(await useChatStore.getState().newSession({ spaceId: null })),
        agent_id: "agent-1",
        system_prompt: "Answer in Polish.",
      };
      return (await __testing.buildTaskRequest(s, s.id, [], "hi", [])).request;
    };

    it("fill in the user's name and the date, placing the date themselves", async () => {
      const request = await requestAs("Help {{USER_NAME}}. Today is {{ CURRENT_DATE }}.");
      expect(request.system_prompt).toBe("Help Ada. Today is 2026-12-01.\n\nAnswer in Polish.");
    });

    it("leave the date line to the chat when they don't place it", async () => {
      const request = await requestAs("Help {{USER_NAME}}.");
      expect(request.system_prompt).toMatch(/^Help Ada\.\n\nCurrent date: 2026-12-01 \(Tuesday, .+\)\.\n\nAnswer in Polish\.$/);
    });

    it("go to the backend for a sub-agent's instructions", async () => {
      const request = await requestAs("x");
      expect(request.prompt_template.vars).toMatchObject({ USER_NAME: "Ada", CURRENT_DATE: "2026-12-01" });
      expect(request.prompt_template.date_line).toMatch(/^Current date: 2026-12-01 \(Tuesday, /);
    });
  });
});
