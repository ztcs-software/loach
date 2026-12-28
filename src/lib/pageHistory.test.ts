// Back and forward through the pages visited: what counts as a visit, what's
// passed over, and where a step lands. The visits are the module's own, so
// each test loads it and the stores afresh.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryDataset, ModelInfo, Session, Space, WriterDocumentMeta } from "@/types";

const settle = () => vi.advanceTimersByTime(1000);

const chat = (id: string, over: Partial<Session> = {}) => ({ id, title: id, archived_at: null, ...over }) as Session;

async function load() {
  vi.resetModules();
  const { useChatStore } = await import("@/stores/chatStore");
  const { useLibraryStore } = await import("@/stores/libraryStore");
  const { useModelsStore } = await import("@/stores/modelsStore");
  const { useSpaceStore } = await import("@/stores/spaceStore");
  const { useUIStore } = await import("@/stores/uiStore");
  const { useWriterStore } = await import("@/stores/writerStore");
  const { goToSection } = await import("./navigation");
  const { stepPage, trackPages } = await import("./pageHistory");

  useChatStore.setState({
    hydrated: true,
    sessions: [chat("a"), chat("b"), chat("c")],
    messages: { a: [], b: [], c: [] },
    activeSessionId: "a",
  });
  useSpaceStore.setState({ spaces: [{ id: "space-1" } as Space] });
  useModelsStore.setState({ models: [{ provider: "ollama", id: "qwen" } as ModelInfo] });
  useLibraryStore.setState({ datasets: [{ id: "set-1" } as LibraryDataset] });
  useWriterStore.setState({ documents: [{ id: "doc-1" } as WriterDocumentMeta] });

  return {
    useChatStore,
    useLibraryStore,
    useModelsStore,
    useSpaceStore,
    useWriterStore,
    goToSection,
    trackPages,
    back: () => stepPage(-1),
    forward: () => stepPage(1),
    openChat: (id: string) => {
      goToSection("chats");
      void useChatStore.getState().selectSession(id);
    },
    /** What App would show. */
    shown: () => {
      const tab = useUIStore.getState().sidebarTab;
      const space = useSpaceStore.getState().viewingSpaceId;
      const model = useModelsStore.getState().viewingModel;
      if (space) return space;
      if (model) return model.model;
      if (tab === "chats") return `chat ${useChatStore.getState().activeSessionId}`;
      if (tab === "library") return useLibraryStore.getState().viewingDatasetId ?? "library";
      if (tab === "writer") return useWriterStore.getState().openId ?? "writer";
      return tab;
    },
  };
}

let app: Awaited<ReturnType<typeof load>>;

beforeEach(async () => {
  vi.useFakeTimers();
  app = await load();
  app.trackPages();
  settle();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stepPage", () => {
  it("steps back through every kind of page, and forward again", () => {
    const visits: [string, () => void][] = [
      ["chat b", () => app.openChat("b")],
      ["space-1", () => app.useSpaceStore.getState().setViewingSpace("space-1")],
      ["library", () => app.goToSection("library")],
      ["set-1", () => app.useLibraryStore.getState().setViewingDataset("set-1")],
      ["models", () => app.goToSection("models")],
      ["qwen", () => app.useModelsStore.getState().setViewingModel({ provider: "ollama", model: "qwen" })],
      ["writer", () => app.goToSection("writer")],
      ["doc-1", () => app.useWriterStore.setState({ openId: "doc-1" })],
      ["chat c", () => app.openChat("c")],
    ];
    for (const [, go] of visits) {
      go();
      settle();
    }
    // A document that was open is still loaded, so `open` shows it at once.
    app.useWriterStore.setState({ open: async (id) => app.useWriterStore.setState({ openId: id }) });

    const pages = ["chat a", ...visits.map(([page]) => page)];
    const seen = [app.shown()];
    for (let i = 1; i < pages.length; i++) {
      app.back();
      settle();
      seen.unshift(app.shown());
    }
    expect(seen).toEqual(pages);

    for (const page of pages.slice(1)) {
      app.forward();
      settle();
      expect(app.shown()).toBe(page);
    }
  });

  it("stays put with nothing on that side", () => {
    app.back();
    expect(app.shown()).toBe("chat a");
    app.forward();
    expect(app.shown()).toBe("chat a");
  });

  it("drops the pages ahead once another is opened", () => {
    app.openChat("b");
    settle();
    app.back();
    app.openChat("c");
    settle();
    app.forward();
    expect(app.shown()).toBe("chat c");
    app.back();
    expect(app.shown()).toBe("chat a");
  });

  it("passes over a page that was only up for a moment on the way to another", () => {
    app.goToSection("library");
    settle();
    // As a new chat does: the Chats tab first, on the chat left open there.
    app.goToSection("chats");
    vi.advanceTimersByTime(50);
    void app.useChatStore.getState().selectSession("c");
    settle();
    app.back();
    expect(app.shown()).toBe("library");
  });

  it("goes back from a page opened just now", () => {
    app.openChat("b");
    app.back();
    expect(app.shown()).toBe("chat a");
    app.forward();
    expect(app.shown()).toBe("chat b");
  });

  it("passes over a deleted chat, and the page it would find twice", () => {
    app.openChat("b");
    settle();
    app.openChat("c");
    settle();
    // As deleting the open chat does: the next one takes its place.
    app.useChatStore.setState({ sessions: [chat("a"), chat("b")], activeSessionId: "b" });
    settle();
    app.back();
    expect(app.shown()).toBe("chat a");
  });

  it("doesn't go back to no chat being open while there are chats", () => {
    // As archiving the open chat leaves it.
    app.useChatStore.setState({ activeSessionId: null });
    settle();
    app.goToSection("library");
    settle();
    app.back();
    expect(app.shown()).toBe("chat a");
  });

  it("shows the Library's list in place of a dataset deleted while open", () => {
    app.goToSection("library");
    app.useLibraryStore.getState().setViewingDataset("set-1");
    settle();
    app.useLibraryStore.setState({ datasets: [] });
    settle();
    app.openChat("b");
    settle();
    app.back();
    expect(app.shown()).toBe("library");
  });
});

describe("trackPages", () => {
  it("waits for the chats to load", async () => {
    app = await load();
    app.useChatStore.setState({ hydrated: false, sessions: [], activeSessionId: null });
    app.trackPages();
    settle();
    app.useChatStore.setState({ hydrated: true, sessions: [chat("a")], activeSessionId: "a" });
    settle();
    app.useChatStore.setState({ sessions: [] });
    app.back();
    expect(app.shown()).toBe("chat a");
  });

  it("keeps the pages over a lock, which stops it for a while", async () => {
    app = await load();
    const stop = app.trackPages();
    settle();
    app.openChat("b");
    settle();
    stop();
    app.trackPages();
    settle();
    app.back();
    expect(app.shown()).toBe("chat a");
  });
});
