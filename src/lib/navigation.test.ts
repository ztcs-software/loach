// What a routine's notification or the tray opens (`openRoutineChat`): the
// run's chat, over whatever page was up, or Routines when there's none.

import { describe, it, expect, beforeEach } from "vitest";
import type { Session } from "@/types";
import { openRoutineChat } from "./navigation";
import { useChatStore } from "@/stores/chatStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";

beforeEach(() => {
  useUIStore.setState({ sidebarTab: "library" });
  useSpaceStore.setState({ viewingSpaceId: "space-1" });
  useChatStore.setState({
    sessions: [{ id: "run-chat", title: "Morning briefing" } as Session],
    activeSessionId: null,
    unread: { "run-chat": true },
    messages: { "run-chat": [] },
  });
});

describe("openRoutineChat", () => {
  it("opens the run's chat over an open Space page, and marks it read", () => {
    openRoutineChat("run-chat");
    expect(useUIStore.getState().sidebarTab).toBe("chats");
    expect(useSpaceStore.getState().viewingSpaceId).toBeNull();
    expect(useChatStore.getState()).toMatchObject({ activeSessionId: "run-chat", unread: {} });
  });

  it("opens Routines without a chat, or for one deleted since", () => {
    for (const id of [null, "deleted-chat"]) {
      useUIStore.setState({ sidebarTab: "library" });
      openRoutineChat(id);
      expect(useUIStore.getState().sidebarTab).toBe("routines");
      expect(useChatStore.getState().activeSessionId).toBeNull();
    }
  });
});
