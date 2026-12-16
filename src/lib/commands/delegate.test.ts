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

const deps = { confirm: async () => true };
const reader = { id: "a-1", name: "Reader", delegatable: true } as Agent;
const sendUserMessage = vi.fn(async () => {});

describe("/delegate", () => {
  beforeEach(() => {
    sendUserMessage.mockClear();
    useSettingsStore.setState({ delegate_enabled: true });
    useSpaceStore.setState({ viewingSpaceId: null });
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
