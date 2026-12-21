// `/delegate` is the one command that sends a message. The store drops a
// send to a chat that's busy without a word, and the composer then cleared
// the typed task as though it had gone — so the command refuses first, which
// keeps the text in the box.

import { beforeEach, describe, it, expect, vi } from "vitest";
import type { Agent, Session } from "@/types";

import { dispatch } from "./dispatch";
import { useAgentStore } from "@/stores/agentStore";
import { useChatStore } from "@/stores/chatStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";

const deps = { confirm: async () => true };
const reader = { id: "a-1", name: "Reader", delegatable: true, created_at: 1 } as Agent;
const sendUserMessage = vi.fn(async () => {});

describe("/delegate", () => {
  beforeEach(() => {
    sendUserMessage.mockClear();
    useSettingsStore.setState({ delegate_enabled: true });
    useSpaceStore.setState({ viewingSpaceId: null, activeSpaceId: null });
    useUIStore.setState({ pendingAgent: null });
    useAgentStore.setState({ agents: [reader], hydrated: true, error: null });
    useChatStore.setState({
      sessions: [{ id: "chat-1", space_id: null, agent_id: null } as Session],
      activeSessionId: "chat-1",
      runningTask: null,
      queue: [],
      sendUserMessage,
    });
  });

  it("sends the task, handed to the sub-agent", async () => {
    await dispatch("/delegate Reader find the parser", deps);
    expect(sendUserMessage).toHaveBeenCalledWith("find the parser", [], { delegateTo: "Reader" });
  });

  // Before there's a chat it was checked against no agent: any sub-agent
  // was taken, the message sent, and the new chat opened on the refusal.
  it("goes by the agent a new chat would start as", async () => {
    const writer = { id: "a-3", name: "Writer", delegatable: true, created_at: 2 } as Agent;
    const lead = { id: "a-2", name: "Lead", tools_json: '["agent:a-3"]', created_at: 3 } as Agent;
    useAgentStore.setState({ agents: [reader, writer, lead] });
    useChatStore.setState({ activeSessionId: null });
    useUIStore.setState({ pendingAgent: { id: "a-2" } });

    const refused = await dispatch("/delegate Reader find the parser", deps);
    expect(refused).toMatchObject({ result: { kind: "toast", tone: "error" } });
    expect(sendUserMessage).not.toHaveBeenCalled();

    await dispatch("/delegate Writer tighten this", deps);
    expect(sendUserMessage).toHaveBeenCalledWith("tighten this", [], { delegateTo: "Writer" });
  });

  // A built-in agent's tool list names no sub-agents: its chat hands none
  // a task, and says so rather than that none exist.
  it("refuses in a chat whose agent ticks no sub-agents, naming it", async () => {
    useChatStore.setState({
      sessions: [{ id: "chat-1", space_id: null, agent_id: "builtin:translator" } as Session],
    });
    const outcome = await dispatch("/delegate Reader find the parser", deps);
    expect(outcome).toMatchObject({
      result: { kind: "toast", tone: "error", body: expect.stringContaining("Translator can't hand tasks") },
    });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("refuses while the chat's reply is running", async () => {
    useChatStore.setState({ runningTask: { sessionId: "chat-1" } } as never);
    const outcome = await dispatch("/delegate Reader find the parser", deps);
    expect(outcome).toMatchObject({ result: { kind: "toast", tone: "error" } });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("refuses while the chat has a message waiting its turn", async () => {
    useChatStore.setState({ queue: [{ sessionId: "chat-1" }] } as never);
    const outcome = await dispatch("/delegate Reader find the parser", deps);
    expect(outcome).toMatchObject({ result: { kind: "toast", tone: "error" } });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});
