// Bare `/model`, `/agent` and `/tone`: the first opens the model picker,
// the other two report what the chat currently uses instead of failing with
// a usage error.

import { beforeEach, describe, it, expect } from "vitest";
import type { Session } from "@/types";
import { dispatch } from "./dispatch";
import { useAgentStore } from "@/stores/agentStore";
import { useChatStore } from "@/stores/chatStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useUIStore } from "@/stores/uiStore";

const deps = { confirm: async () => true };

describe("bare invocations", () => {
  beforeEach(() => {
    useChatStore.setState({
      sessions: [{ id: "chat-1", space_id: null, agent_id: null } as Session],
      activeSessionId: "chat-1",
    });
    useAgentStore.setState({ agents: [], hydrated: true, error: null });
    useUIStore.setState({
      pendingOpenModelPicker: false,
      toneIdBySession: {},
    });
    useSettingsStore.setState({ default_tone_id: "default" });
  });

  it("/model opens the model picker", async () => {
    expect(await dispatch("/model", deps)).toMatchObject({ result: { kind: "noop" } });
    expect(useUIStore.getState().pendingOpenModelPicker).toBe(true);
  });

  it("/agent reports the chat's agent, and switches it by name or built-in id", async () => {
    expect(await dispatch("/agent", deps)).toMatchObject({
      result: { kind: "toast", title: "No agent" },
    });
    // The ids `/persona` took still pick the built-in agent.
    expect(await dispatch("/agent code-reviewer", deps)).toMatchObject({
      result: { kind: "toast", title: "Switched agent", body: "Code Reviewer" },
    });
    expect(useChatStore.getState().sessions[0]!.agent_id).toBe("builtin:code-reviewer");
    expect(await dispatch("/agent", deps)).toMatchObject({
      result: { kind: "toast", title: "Current agent", body: "Code Reviewer" },
    });
    expect(await dispatch("/agent none", deps)).toMatchObject({
      result: { kind: "toast", title: "Cleared agent" },
    });
    expect(useChatStore.getState().sessions[0]!.agent_id).toBeNull();
  });

  it("/tone reports the effective tone and where it comes from", async () => {
    expect(await dispatch("/tone", deps)).toMatchObject({
      result: { kind: "toast", title: "No tone set" },
    });
    useSettingsStore.setState({ default_tone_id: "casual" });
    expect(await dispatch("/tone", deps)).toMatchObject({
      result: { kind: "toast", title: "Current tone", body: "Casual (app default)" },
    });
    useUIStore.getState().setSessionTone("chat-1", "direct");
    expect(await dispatch("/tone", deps)).toMatchObject({
      result: { kind: "toast", title: "Current tone", body: "Direct" },
    });
    // An explicit Default for this chat overrides the app-wide tone.
    useUIStore.getState().setSessionTone("chat-1", "default");
    expect(await dispatch("/tone", deps)).toMatchObject({
      result: { kind: "toast", title: "No tone set" },
    });
  });
});
