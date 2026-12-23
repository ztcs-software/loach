// New chat and the startup pass remove empty chats, so they don't pile up. A
// chat emptied by `/clear`, or set up but not written in yet, used to go with
// them, its name, instructions and sources lost without a word.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Session } from "@/types";

const db = vi.hoisted(() => ({
  sessions: [] as unknown[],
  counts: {} as Record<string, number>,
  sources: {} as Record<string, unknown[]>,
  skills: {} as Record<string, string[]>,
  deleted: [] as string[],
  created: 0,
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    listSessions: vi.fn(async () => db.sessions),
    listFolders: vi.fn(async () => []),
    sessionMessageCounts: vi.fn(async () => db.counts),
    libraryListSources: vi.fn(async (_owner: string, id: string) => db.sources[id] ?? []),
    sessionSkills: vi.fn(async (id: string) => db.skills[id] ?? []),
    deleteSession: vi.fn(async (id: string) => {
      db.deleted.push(id);
    }),
    createSession: vi.fn(async (args: { system_prompt: string | null }) => ({
      ...chat(`new-${++db.created}`),
      system_prompt: args.system_prompt,
    })),
  };
});

import { useChatStore, __testing } from "./chatStore";
import { useAgentStore } from "./agentStore";
import { useSettingsStore } from "./settingsStore";

function chat(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    title: "New chat",
    provider: "openai",
    model: "gpt",
    system_prompt: null,
    params_json: null,
    space_id: null,
    pinned_at: null,
    archived_at: null,
    forked_from_session_id: null,
    label: null,
    folder_id: null,
    workspace_root: null,
    retrieval_mode: null,
    image_scaling_json: null,
    agent_id: null,
    routine_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

const agent = { id: "ag", name: "A", instructions: "", workspace_root: "C:/work", params_json: '{"temperature":0.2}' };

/** Empty chats with something of their own. */
const setUp = [
  chat("named", { title: "Trip to Rome" }),
  chat("pinned", { pinned_at: 1 }),
  chat("labelled", { label: "red" as Session["label"] }),
  chat("filed", { folder_id: "f" }),
  chat("workspace", { workspace_root: "C:/other", agent_id: "ag", params_json: agent.params_json }),
  chat("instructed", { system_prompt: "Answer in French." }),
  chat("tuned", { params_json: '{"temperature":1.5}' }),
  chat("sourced"),
  chat("skilled"),
];
/** Empty chats as New chat makes them, for an agent or none. */
const plain = [
  chat("plain", { system_prompt: "Be brief.", space_id: "sp", model: "other" }),
  chat("agent", { agent_id: "ag", params_json: '{ "temperature": 0.2 }', workspace_root: "C:/work" }),
];

const ids = () => useChatStore.getState().sessions.map((s) => s.id);

beforeEach(() => {
  Object.assign(db, { sessions: [], counts: {}, deleted: [], sources: { sourced: [{}] }, skills: { skilled: ["pdf"] } });
  __testing.resetForTests();
  useAgentStore.setState({ agents: [agent] as never, hydrated: true, error: null });
  useSettingsStore.setState({ global_system_prompt: "Be brief." });
  useChatStore.setState({ sessions: [], messages: {}, activeSessionId: null, queue: [], runningTask: null });
});

describe("empty chats", () => {
  it("New chat removes only those with nothing of their own", async () => {
    useChatStore.setState({ sessions: [...plain, ...setUp] });
    await useChatStore.getState().newSession({ spaceId: null });
    expect(db.deleted).toEqual(["plain", "agent"]);
    expect(ids()).toEqual([expect.stringMatching(/^new-/), ...setUp.map((s) => s.id)]);
  });

  it("New chat still removes one started before the Custom instructions changed", async () => {
    const first = await useChatStore.getState().newSession({ spaceId: null });
    useSettingsStore.setState({ global_system_prompt: "Be thorough." });
    await useChatStore.getState().newSession({ spaceId: null });
    expect(db.deleted).toEqual([first.id]);
  });

  it("New chat clicked quickly leaves one", async () => {
    const made = await Promise.all(Array.from({ length: 5 }, () => useChatStore.getState().newSession({ spaceId: null })));
    expect(ids()).toEqual([made[4].id]);
    expect(db.deleted).toEqual(made.slice(0, 4).map((s) => s.id));
  });

  it("startup keeps them too, and opens the plain one that's left", async () => {
    const talk = chat("talk", { title: "Talk" });
    db.sessions = [setUp[1], talk, ...plain, setUp[5]];
    db.counts = { talk: 4 };
    await useChatStore.getState().hydrate();
    expect(db.deleted).toEqual(["agent"]);
    expect(ids()).toEqual(["pinned", "talk", "plain", "instructed"]);
    expect(useChatStore.getState().activeSessionId).toBe("plain");
  });
});
