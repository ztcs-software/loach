// Text from a chat or the Library becomes a document of its own, in the
// language its code block named, and Writer shows it.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  createDocument: vi.fn(),
}));

import { createDocument } from "@/lib/tauri";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { useWriterStore } from "@/stores/writerStore";
import type { WriterDocumentMeta } from "@/types";
import { openInWriter } from "./openInWriter";
import { languageOfBlock } from "./writerExtensions";

// A toast times itself out on it.
vi.stubGlobal("window", globalThis);

const create = vi.mocked(createDocument);

beforeEach(() => {
  create.mockReset();
  create.mockImplementation(async (args) => ({ id: "new", excerpt: args.content, ...args }) as unknown as WriterDocumentMeta);
  useUIStore.setState({ sidebarTab: "chats" });
  useSpaceStore.setState({ viewingSpaceId: "space" });
  useWriterStore.setState({ documents: [], openId: null });
  useToastStore.setState({ toasts: [] });
});

describe("openInWriter", () => {
  it("makes a document and shows it, over a Space's page too", async () => {
    await openInWriter("# Plan\r\n\r\nShip it.", "markdown", "Plan");
    expect(create).toHaveBeenCalledWith({ title: "Plan", content: "# Plan\n\nShip it.", language: "markdown" });
    expect(useWriterStore.getState().openId).toBe("new");
    expect(useUIStore.getState().sidebarTab).toBe("writer");
    expect(useSpaceStore.getState().viewingSpaceId).toBeNull();
  });

  it("makes one for a double click", async () => {
    await Promise.all([openInWriter("a", "py"), openInWriter("a", "py")]);
    expect(create).toHaveBeenCalledTimes(1);
    await openInWriter("b", null);
    expect(create).toHaveBeenLastCalledWith({ title: "", content: "b", language: "text" });
  });

  it("stays where it is and says why when it can't be made", async () => {
    create.mockRejectedValueOnce(new Error("It's too long."));
    await openInWriter("a", "py");
    expect(useUIStore.getState().sidebarTab).toBe("chats");
    expect(useToastStore.getState().toasts).toMatchObject([{ kind: "error", body: "It's too long." }]);
  });
});

it("knows the languages code blocks name", () => {
  const named = { py: "python", js: "javascript", ts: "typescript", tsx: "tsx", bash: "shell", ps1: "powershell", cs: "c#", cpp: "c++", rs: "rust", yml: "yaml", Python: "python", haskell: "haskell", Dockerfile: "dockerfile", md: "markdown", svg: "xml", hpp: "c++", mjs: "javascript" };
  expect(Object.fromEntries(Object.keys(named).map((n) => [n, languageOfBlock(n)]))).toEqual(named);
  for (const none of [undefined, null, "", "text", "txt", "output"]) expect(languageOfBlock(none)).toBeNull();
});
