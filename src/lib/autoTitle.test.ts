// A chat is named after its first message when it's sent, then by the model
// once a reply ends with the model idle (`nameChats`). The model's answer is
// cleaned up (`cleanTitle`); a rename by the user, a cancel (a new send) and
// a model that can't give a title all leave the chat's title alone.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatRequest, ModelSettings, ProviderId, StreamEvent } from "@/types";

const mocks = vi.hoisted(() => ({
  requests: [] as ChatRequest[],
  /** The answer each call streams, in order; `null` leaves the stream open. */
  replies: [] as Array<string | null>,
  stops: 0,
  streams: [] as Array<(ev: StreamEvent) => void>,
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    startChatStream: vi.fn(async (request: ChatRequest, onEvent: (ev: StreamEvent) => void) => {
      mocks.requests.push(request);
      mocks.streams.push(onEvent);
      const reply = mocks.replies.shift();
      if (reply !== null && reply !== undefined) {
        setTimeout(() => {
          onEvent({ kind: "token", delta: reply });
          onEvent({ kind: "done" });
        }, 0);
      }
      return {
        streamId: request.stream_id,
        stop: async () => {
          mocks.stops++;
        },
        unlisten: () => {},
      };
    }),
  };
});

vi.stubGlobal("window", {
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (id: Parameters<typeof clearTimeout>[0]) => clearTimeout(id),
});

import {
  cancelChatTitles,
  cleanTitle,
  dropChatTitle,
  nameChats,
  placeholderTitle,
  queueChatTitle,
  resetAutoTitleForTests,
  titlePrompt,
  wantsTitle,
  type TitleHost,
} from "./autoTitle";
import { useModelsStore } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";

const FIRST = "Hello, Gemma E4B, write a Haiku about Loaches.";
const PLACEHOLDER = placeholderTitle(FIRST);

const titles = new Map<string, string>();
const host: TitleHost = {
  runnerOptions: async () => ({ num_ctx: 8192 }),
  titleOf: (id) => titles.get(id),
  rename: async (id, title) => void titles.set(id, title),
};

function queue(sessionId = "chat-1", provider: ProviderId = "ollama") {
  queueChatTitle({
    id: sessionId,
    provider,
    model: "gemma3n:e4b",
    placeholder: PLACEHOLDER,
    prompt: titlePrompt(FIRST, "Slender loaches glide…"),
  });
}

beforeEach(() => {
  resetAutoTitleForTests();
  mocks.requests = [];
  mocks.replies = [];
  mocks.streams = [];
  mocks.stops = 0;
  titles.clear();
  titles.set("chat-1", PLACEHOLDER);
  useSettingsStore.setState({ auto_title_enabled: true });
  useModelsStore.setState({ modelCapabilities: { "gemma3n:e4b": ["completion", "thinking"] } });
});

describe("cleanTitle", () => {
  it.each([
    ["Haiku about Loaches", "Haiku about Loaches"],
    ['"Haiku about Loaches".', "Haiku about Loaches"],
    ["**Title:** “Haiku about Loaches”", "Haiku about Loaches"],
    ["# Haiku about Loaches\n", "Haiku about Loaches"],
    ["Sure! Here's a title:\n\nHaiku about Loaches", "Haiku about Loaches"],
    ["<think>The user wants a haiku.</think>\nHaiku about Loaches", "Haiku about Loaches"],
    ["Haiku o piskorzach…", "Haiku o piskorzach"],
    ["Why is the sky blue?", "Why is the sky blue?"],
    ["snake_case naming", "snake_case naming"],
  ])("%j → %j", (raw, title) => {
    expect(cleanTitle(raw)).toBe(title);
  });

  it("rejects an empty answer, unfinished reasoning, and a sentence", () => {
    expect(cleanTitle("")).toBeNull();
    expect(cleanTitle("  \n ")).toBeNull();
    expect(cleanTitle("<think>The user wants a haiku about")).toBeNull();
    expect(cleanTitle("Sure, I can write a short title for this conversation about loaches and haiku")).toBeNull();
  });

  it("cuts a long title short", () => {
    const title = cleanTitle("Supercalifragilisticexpialidocious antidisestablishmentarianism floccinaucinihilipilification")!;
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("wantsTitle", () => {
  it("is true for a chat named after its first message, or not named at all", () => {
    expect(PLACEHOLDER).toBe("Hello, Gemma E4B, write a Ha…");
    expect(wantsTitle(PLACEHOLDER, FIRST)).toBe(true);
    expect(wantsTitle("New chat", FIRST)).toBe(true);
    expect(wantsTitle("", FIRST)).toBe(true);
  });

  it("is false for a title the user chose", () => {
    expect(wantsTitle("Loach poetry", FIRST)).toBe(false);
  });
});

describe("nameChats", () => {
  it("asks the chat's model for a short title and swaps it in", async () => {
    mocks.replies = ['"Haiku about Loaches".'];
    queue();
    await expect(nameChats(host)).resolves.toBe(true);
    expect(titles.get("chat-1")).toBe("Haiku about Loaches");
    const [req] = mocks.requests;
    expect(req).toMatchObject({
      provider: "ollama",
      model: "gemma3n:e4b",
      no_tools: true,
      params: { num_ctx: 8192, max_tokens: 40, think: false },
    });
    expect(req.messages[0].content).toContain(FIRST);
  });

  it("switches thinking off where only the model's settings say it thinks", async () => {
    useModelsStore.setState({
      modelCapabilities: { "gemma3n:e4b": ["completion"] },
      modelSettings: { "ollama/gemma3n:e4b": { params_json: '{"think":true}' } as ModelSettings },
    });
    mocks.replies = ["Haiku about Loaches"];
    queue();
    await nameChats(host);
    expect(mocks.requests[0].params.think).toBe(false);

    // One that can't think isn't sent it: Ollama answers that with a 400.
    useModelsStore.setState({ modelSettings: {} });
    mocks.replies = ["Haiku about Loaches"];
    titles.set("chat-2", PLACEHOLDER);
    queue("chat-2");
    await nameChats(host);
    expect(mocks.requests[1].params).not.toHaveProperty("think");
  });

  it("leaves a cloud model room to reason before the title", async () => {
    mocks.replies = ["Haiku about Loaches"];
    queue("chat-1", "openai");
    await nameChats(host);
    expect(mocks.requests[0].params.max_tokens).toBe(2000);
  });

  it("leaves a title the user set while the model wrote one", async () => {
    mocks.replies = [null];
    queue();
    const pass = nameChats(host);
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(1));
    titles.set("chat-1", "Loach poetry");
    mocks.streams[0]({ kind: "token", delta: "Haiku about Loaches" });
    mocks.streams[0]({ kind: "done" });
    await pass;
    expect(titles.get("chat-1")).toBe("Loach poetry");
  });

  it("stops for a send, and names the chat at the next idle moment", async () => {
    mocks.replies = [null, "Haiku about Loaches"];
    queue();
    const pass = nameChats(host);
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(1));
    cancelChatTitles();
    await expect(pass).resolves.toBe(false);
    expect(mocks.stops).toBe(1);
    expect(titles.get("chat-1")).toBe(PLACEHOLDER);

    await expect(nameChats(host)).resolves.toBe(true);
    expect(titles.get("chat-1")).toBe("Haiku about Loaches");
  });

  it("forgets a cleared chat, waiting or being asked about, and no other", async () => {
    queue();
    dropChatTitle("chat-1");
    await nameChats(host);
    expect(mocks.requests).toHaveLength(0);

    mocks.replies = [null, "Haiku about Loaches"];
    titles.set("chat-2", PLACEHOLDER);
    queue();
    queue("chat-2");
    const pass = nameChats(host);
    await vi.waitFor(() => expect(mocks.streams).toHaveLength(1));
    dropChatTitle("chat-1");
    await pass;
    await nameChats(host);
    expect(mocks.requests).toHaveLength(2);
    expect([...titles]).toEqual([
      ["chat-1", PLACEHOLDER],
      ["chat-2", "Haiku about Loaches"],
    ]);
  });

  it("gives up on a chat after two answers that aren't titles", async () => {
    mocks.replies = ["", "", "Haiku about Loaches"];
    for (let i = 0; i < 3; i++) {
      queue();
      await nameChats(host);
    }
    expect(mocks.requests).toHaveLength(2);
    expect(titles.get("chat-1")).toBe(PLACEHOLDER);
  });

  it("asks nothing once the setting is off", async () => {
    queue();
    useSettingsStore.setState({ auto_title_enabled: false });
    await nameChats(host);
    expect(mocks.requests).toHaveLength(0);
  });
});
