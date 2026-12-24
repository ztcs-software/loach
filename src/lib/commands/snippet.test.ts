// `/snippet` with a snippet that pins a model: it filled the composer and left
// the chat on its own model, where Run and a new-chat pill use the pinned one.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, Snippet, Space } from "@/types";

const updateSessionModel = vi.hoisted(() =>
  vi.fn(async (_args: { id: string; provider: string; model: string }) => {}),
);

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, updateSessionModel };
});

import { dispatch } from "./dispatch";
import { useChatStore } from "@/stores/chatStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useSnippetVarStore } from "@/stores/snippetVarStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";

const deps = { confirm: async () => true };

// The toasts arm a `window.setTimeout`.
vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

const snippet = (over: Partial<Snippet>): Snippet => ({
  id: "sn",
  title: "Review",
  prompt: "Review this",
  attachments_json: null,
  provider: null,
  model: null,
  created_at: 0,
  updated_at: 0,
  ...over,
});

const chat = () => useChatStore.getState().sessions.find((s) => s.id === "chat-1")!;
const primed = () => vi.waitFor(() => expect(useUIStore.getState().composerDraft).toBe("Review this"));

beforeEach(() => {
  updateSessionModel.mockClear();
  useUIStore.setState({ composerDraft: "", composerInsertSeq: 0, sidebarTab: "chats" });
  useSnippetVarStore.setState({ variables: [], pendingFill: null });
  useSpaceStore.setState({ spaces: [], viewingSpaceId: null, activeSpaceId: null });
  useSettingsStore.setState({ default_provider: "ollama", default_model: "qwen3:8b" });
  useChatStore.setState({
    sessions: [{ id: "chat-1", title: "New chat", space_id: null, provider: "ollama", model: "qwen3:8b" } as Session],
    activeSessionId: "chat-1",
    messages: { "chat-1": [] },
  });
});

describe("/snippet", () => {
  it("switches the chat to the model the snippet pins, and only the chat", async () => {
    useSnippetStore.setState({ snippets: [snippet({ provider: "openai", model: "gpt-x" })] });
    await dispatch("/snippet Review", deps);
    await primed();
    expect(chat()).toMatchObject({ provider: "openai", model: "gpt-x" });
    // New chats don't start on it.
    expect(useSettingsStore.getState()).toMatchObject({ default_provider: "ollama", default_model: "qwen3:8b" });
  });

  it("leaves the chat's model alone when the snippet pins none", async () => {
    useSnippetStore.setState({ snippets: [snippet({})] });
    await dispatch("/snippet Review", deps);
    await primed();
    expect(updateSessionModel).not.toHaveBeenCalled();
  });

  it("changes nothing when the fill-in dialog is cancelled", async () => {
    useSnippetStore.setState({ snippets: [snippet({ prompt: "Review {{WHAT}}", provider: "openai", model: "gpt-x" })] });
    await dispatch("/snippet Review", deps);
    await vi.waitFor(() => expect(useSnippetVarStore.getState().pendingFill).not.toBeNull());
    useSnippetVarStore.getState().pendingFill!.onCancel();
    expect(updateSessionModel).not.toHaveBeenCalled();
    expect(useUIStore.getState().composerDraft).toBe("");
  });

  it("starts a chat in the Space whose page it's typed on", async () => {
    useSpaceStore.setState({
      spaces: [{ id: "space-1", name: "Work" } as Space],
      viewingSpaceId: "space-1",
      activeSpaceId: "space-1",
    });
    useSnippetStore.setState({ snippets: [snippet({ provider: "openai", model: "gpt-x" })] });
    await dispatch("/snippet Review", deps);
    await primed();
    const { sessions, activeSessionId } = useChatStore.getState();
    expect(sessions.find((s) => s.id === activeSessionId)).toMatchObject({
      space_id: "space-1",
      provider: "openai",
      model: "gpt-x",
    });
    expect(useSpaceStore.getState().viewingSpaceId).toBeNull();
  });
});
