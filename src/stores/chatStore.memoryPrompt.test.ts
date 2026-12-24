// The memory blocks `buildTaskRequest` adds to a chat's system prompt.
//
// A Space chat whose Space context fails to load (a transient read error)
// used to lose the global-memory block along with it, though the global
// facts don't depend on the Space at all.
//
// The block stays as the chat opened with it: any change to the system prompt
// has a local model read the whole conversation again.

import { describe, it, expect, vi } from "vitest";
import type { Session } from "@/types";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    getSpaceContext: vi.fn(async () => {
      throw new Error("database is busy");
    }),
    listGlobalMemories: vi.fn(async () => [
      {
        id: "g1",
        content: "Prefers metric units",
        source_session_id: null,
        source_message_id: null,
        created_at: 1,
        updated_at: 1,
      },
    ]),
  };
});

import { __testing } from "./chatStore";
import { useGlobalMemoryStore } from "./globalMemoryStore";
import { useSettingsStore } from "./settingsStore";

const session = {
  id: "chat-1",
  title: "Chat",
  provider: "ollama",
  model: "m",
  system_prompt: "Be brief.",
  params_json: null,
  space_id: "space-1",
  pinned_at: null,
  archived_at: null,
  forked_from_session_id: null,
  label: null,
  folder_id: null,
  workspace_root: null,
  created_at: 0,
  updated_at: 0,
} as Session;

describe("memory in the system prompt", () => {
  it("keeps global memory in a Space chat whose Space context didn't load", async () => {
    useSettingsStore.setState({ global_memory_enabled: true, temporal_awareness: false });
    const { request } = await __testing.buildTaskRequest(session, session.id, [], "hi", []);
    expect(request.system_prompt).toContain("Be brief.");
    expect(request.system_prompt).toContain("- Prefers metric units");
  });

  const fact = (id: string, content: string) => ({
    id, content, source_session_id: null, source_message_id: null, created_at: 1, updated_at: 1,
  });
  const promptWith = async (chat: string, facts: string[]) => {
    useGlobalMemoryStore.setState({ memories: facts.map((f, i) => fact(`g${i}`, f)) });
    const { request } = await __testing.buildTaskRequest({ ...session, id: chat, space_id: null }, chat, [], "hi", []);
    return { system: request.system_prompt, message: request.messages.at(-1)!.content };
  };

  it("puts a fact learned since the chat opened on the message, not in the system prompt", async () => {
    const first = await promptWith("chat-2", ["Lives in Oslo"]);
    const later = await promptWith("chat-2", ["Lives in Oslo", "Has a dog"]);
    expect(first.message).toBe("hi");
    expect(later.system).toBe(first.system);
    expect(later.message).toContain("- Has a dog");
    // A chat opened now starts with both.
    expect((await promptWith("chat-3", ["Lives in Oslo", "Has a dog"])).system).toContain("- Has a dog");
  });

  it("rewrites the system prompt once a fact in it is corrected or removed", async () => {
    await promptWith("chat-4", ["Lives in Oslo", "Has a dog"]);
    const corrected = await promptWith("chat-4", ["Has a dog", "Lives in Bergen"]);
    expect(corrected.system).not.toContain("Oslo");
    expect(corrected.system).toContain("- Lives in Bergen");
    expect(corrected.message).toBe("hi");
  });

  // `fetch_page` opens a link the user's messages have without asking.
  it("never puts a remembered link on the user's message", async () => {
    await promptWith("chat-5", ["Lives in Oslo"]);
    const { system, message } = await promptWith("chat-5", ["Lives in Oslo", "Blog: https://example.com"]);
    expect(message).toBe("hi");
    expect(system).toContain("https://example.com");
  });
});
