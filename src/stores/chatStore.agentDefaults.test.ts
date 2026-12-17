// What an agent brings to its chats beyond a prompt: its tone (unless the
// chat picks one), memory on or off, its Library sources beside the chat's,
// and its folder for a chat that has none.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, LibraryItem, LibraryItemMeta, Session } from "@/types";

const mocks = vi.hoisted(() => ({ folder: null as string | null }));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    // The backend copies the agent's folder onto a chat without one.
    setSessionAgent: vi.fn(async () => mocks.folder),
    libraryListSources: vi.fn(async () => []),
    libraryGetItems: vi.fn(async (ids: string[]) =>
      ids.map((id) => ({ id, title: "Style guide", content: "Use short sentences.", updated_at: 1 }) as unknown as LibraryItem),
    ),
  };
});

import { __testing, useChatStore } from "./chatStore";
import { useAgentStore } from "./agentStore";
import { useGlobalMemoryStore } from "./globalMemoryStore";
import { useLibraryStore } from "./libraryStore";
import { useModelsStore } from "./modelsStore";
import { useSettingsStore } from "./settingsStore";
import { useUIStore } from "./uiStore";

const writer: Agent = {
  id: "agent-w",
  name: "Writer",
  icon: "pen-line",
  instructions: "Write well.",
  provider: null,
  model: null,
  params_json: null,
  tools_json: null,
  max_rounds: 10,
  description: "",
  delegatable: false,
  tone_id: "formal",
  starters_json: null,
  skills_json: null,
  workspace_root: "/home/me/drafts",
  memory: false,
  created_at: 0,
  updated_at: 0,
};

const chat = {
  id: "chat-1",
  title: "Chat",
  provider: "ollama",
  model: "m",
  system_prompt: null,
  params_json: null,
  space_id: null,
  workspace_root: null,
  agent_id: "agent-w",
  created_at: 0,
  updated_at: 0,
} as unknown as Session;

const styleGuide = {
  id: "guide",
  kind: "text",
  title: "Style guide",
  mime: "text/markdown",
  media: "text",
  size: 20,
  chars: 20,
  preview: "",
  url: null,
  fetched_at: null,
  content_hash: "guide",
  truncated: false,
  chunks: 1,
  embedded: 0,
  created_at: 1,
  updated_at: 1,
} satisfies LibraryItemMeta;

beforeEach(() => {
  mocks.folder = null;
  useSettingsStore.setState({
    global_system_prompt: "",
    global_memory_enabled: true,
    temporal_awareness: false,
    default_tone_id: "default",
  });
  useGlobalMemoryStore.setState({
    memories: [{ id: "g1", content: "Prefers metric units", created_at: 1, updated_at: 1 }] as never,
  });
  useModelsStore.setState({ models: [], modelDefaults: {}, modelCapabilities: {} });
  useAgentStore.setState({ agents: [writer], hydrated: true, error: null });
  useUIStore.setState({ toneIdBySession: {} });
  useLibraryStore.setState({ hydrated: true, items: [], datasets: [], sources: {} });
  useChatStore.setState({ sessions: [chat], activeSessionId: chat.id, messages: { [chat.id]: [] } });
});

describe("an agent's tone", () => {
  it("is the chat's unless the chat picks its own", async () => {
    let { request } = await __testing.buildTaskRequest(chat, chat.id, [], "hi", []);
    const formal = request.system_prompt ?? "";
    expect(formal).toMatch(/formal|professional/i);
    useUIStore.getState().setSessionTone(chat.id, "default");
    ({ request } = await __testing.buildTaskRequest(chat, chat.id, [], "hi", []));
    expect(request.system_prompt).not.toBe(formal);
  });

  it("takes over from the chat's own pick when the agent is picked", async () => {
    useUIStore.getState().setSessionTone(chat.id, "casual");
    await useChatStore.getState().setSessionAgent(chat.id, writer.id);
    expect(useUIStore.getState().toneIdBySession[chat.id]).toBeUndefined();
  });
});

describe("an agent with memory off", () => {
  it("leaves memories out of its chats' prompts and their turns unread", async () => {
    const { request, memory } = await __testing.buildTaskRequest(chat, chat.id, [], "hi", []);
    expect(request.system_prompt).not.toContain("Prefers metric units");
    expect(memory).toBe(false);
    const other = { ...chat, agent_id: null };
    const on = await __testing.buildTaskRequest(other, chat.id, [], "hi", []);
    expect(on.request.system_prompt).toContain("Prefers metric units");
    expect(on.memory).toBe(true);
  });
});

describe("an agent's Library sources", () => {
  it("go with its chats, beside the chat's own", async () => {
    useLibraryStore.setState({
      items: [styleGuide],
      sources: {
        "agent:agent-w": [
          { id: "l1", owner_id: "agent-w", item_id: "guide", dataset_id: null, enabled: true, position: 0, created_at: 0 },
        ],
      },
    });
    const { request } = await __testing.buildTaskRequest(chat, chat.id, [], "hi", []);
    expect(request.system_prompt).toContain("Use short sentences.");
  });
});

describe("an agent's folder", () => {
  it("shows on a chat that got it when the agent was picked", async () => {
    mocks.folder = "/home/me/drafts";
    await useChatStore.getState().setSessionAgent(chat.id, writer.id);
    expect(useChatStore.getState().sessions[0]!.workspace_root).toBe("/home/me/drafts");
  });
});
