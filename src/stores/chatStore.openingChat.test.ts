// A chat whose content took the webview down did it again on every launch:
// Loach opens the newest chat by itself, so there was no way back in.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/types";

const storage = vi.hoisted(() => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    listSessions: vi.fn(async () => [
      { id: "new", title: "Newest", provider: "openai", model: "gpt" },
      { id: "old", title: "Older", provider: "openai", model: "gpt" },
    ] as Session[]),
    listFolders: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    sessionMessageCounts: vi.fn(async () => ({ new: 2, old: 2 })),
  };
});

import { clearChatOpening, markChatOpening } from "@/lib/openingChat";
import { useChatStore } from "./chatStore";
import { useToastStore } from "./toastStore";

const launch = async () => {
  useChatStore.setState({ sessions: [], messages: {}, activeSessionId: null });
  await useChatStore.getState().hydrate();
  return useChatStore.getState().activeSessionId;
};

beforeEach(() => {
  clearChatOpening();
  useToastStore.setState({ toasts: [] });
});

describe("launch", () => {
  it("opens the newest chat", async () => {
    expect(await launch()).toBe("new");
  });

  it("passes over one Loach went down opening, and says so, once", async () => {
    markChatOpening("new");
    expect(await launch()).toBeNull();
    expect(useToastStore.getState().toasts.map((t) => t.title)).toEqual(["“Newest” wasn't reopened"]);
    expect(await launch()).toBe("new");
  });

  it("still opens it when another chat was the one", async () => {
    markChatOpening("old");
    expect(await launch()).toBe("new");
    expect(storage.getItem("loach:opening-chat")).toBeNull();
  });
});
