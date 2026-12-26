// Edit and resubmit: the edited prompt takes the place of the old one and of
// everything after it, in one write, and only once that write went through.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Attachment, ChatRequest, Message, Session, ToolCallRecord } from "@/types";

const mocks = vi.hoisted(() => ({
  appended: [] as Array<{ role: string; content: string; attachments_json?: string | null; replaces?: string[] }>,
  failAppend: false,
  requests: [] as ChatRequest[],
  renamed: [] as string[],
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    appendMessage: vi.fn((args: (typeof mocks.appended)[number]) => {
      if (mocks.failAppend) return Promise.reject(new Error("disk full"));
      mocks.appended.push(args);
      return Promise.resolve(msg(`new-${mocks.appended.length}`, args.role, args.content));
    }),
    messageAttachments: vi.fn(async () => JSON.stringify([cat])),
    renameSession: vi.fn(async (_id: string, title: string) => {
      mocks.renamed.push(title);
    }),
    startChatStream: vi.fn((request: ChatRequest & { stream_id: string }) => {
      mocks.requests.push(request);
      return Promise.resolve({
        streamId: request.stream_id,
        stop: () => Promise.resolve(),
        unlisten: () => undefined,
      });
    }),
  };
});

import { useChatStore, __testing } from "./chatStore";
import { USER_CALL_ID } from "@/lib/delegation";

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
  setTimeout(() => cb(0), 0) as unknown as number) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;

const get = () => useChatStore.getState();
const cat: Attachment = { kind: "image", name: "cat.png", mime: "image/png", data: "iVBORw0K" };

function msg(id: string, role: string, content: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    session_id: "c1",
    role,
    content,
    thinking: null,
    attachments_json: null,
    metrics_json: null,
    tool_calls_json: null,
    compacted_at: null,
    import_group: null,
    import_hidden: false,
    pinned_at: null,
    created_at: 1,
    ...extra,
  } as Message;
}

function seed(messages: Message[], session: Partial<Session> = {}) {
  useChatStore.setState({
    sessions: [
      { id: "c1", title: "Mine", provider: "openai", model: "gpt-4o", params_json: null, space_id: null, ...session } as Session,
    ],
    activeSessionId: "c1",
    messages: { c1: messages },
    streamingByMessage: {},
    runningTask: null,
    queue: [],
  } as never);
}

const turns = () => [
  msg("u1", "user", "Hello"),
  msg("r1", "assistant", "Hi."),
  msg("u2", "user", "Teh weather?"),
  msg("r2", "assistant", "Teh?"),
  msg("u3", "user", "Never mind"),
  msg("r3", "assistant", "OK."),
];

beforeEach(() => {
  Object.assign(mocks, { appended: [], failAppend: false, requests: [], renamed: [] });
  __testing.resetForTests();
});

describe("editAndResubmit", () => {
  it("replaces the message and everything after it, and asks with what came before", async () => {
    seed(turns());
    await get().editAndResubmit("c1", "u2", "The weather?");

    expect(mocks.appended[0]).toMatchObject({
      role: "user",
      content: "The weather?",
      replaces: ["u2", "r2", "u3", "r3"],
    });
    expect(get().messages.c1.map((m) => m.id)).toEqual(["u1", "r1", "new-1", "new-2"]);
    expect(mocks.requests).toHaveLength(1);
    expect(mocks.requests[0].messages.map((m) => m.content)).toEqual(["Hello", "Hi.", "The weather?"]);
  });

  it("sends the same attachments, fetched for a chat loaded from disk", async () => {
    const listed = JSON.stringify([{ ...cat, data: undefined, omitted: true }]);
    seed([msg("u1", "user", "A dog?", { attachments_json: listed }), msg("r1", "assistant", "A cat.")]);
    await get().editAndResubmit("c1", "u1", "What is this?");

    expect(JSON.parse(mocks.appended[0].attachments_json!)).toEqual([cat]);
    expect(mocks.requests[0].messages.at(-1)?.images).toEqual([cat.data]);
  });

  it("hands a /delegate message to its sub-agent again, with the new text", async () => {
    const call = {
      id: USER_CALL_ID,
      server_id: "__builtin__",
      server_name: "Loach",
      tool: "delegate",
      arguments: { agent: "Scout", task: "Find it" },
      result: "Found.",
      is_error: false,
    } as ToolCallRecord;
    seed([
      msg("u1", "user", "Find it"),
      msg("r1", "assistant", "Done.", { tool_calls_json: JSON.stringify([call]) }),
    ]);
    await get().editAndResubmit("c1", "u1", "Find both");

    expect(mocks.requests[0].delegate_first).toEqual({ agent: "Scout", task: "Find both" });
  });

  it("changes nothing when the edit can't be saved", async () => {
    seed(turns());
    mocks.failAppend = true;
    await expect(get().editAndResubmit("c1", "u2", "The weather?")).rejects.toThrow("disk full");

    expect(get().messages.c1.map((m) => m.id)).toEqual(["u1", "r1", "u2", "r2", "u3", "r3"]);
    expect(mocks.requests).toHaveLength(0);
  });

  it("says so, instead of dropping the edit, while the chat is replying", async () => {
    seed(turns());
    await get().editAndResubmit("c1", "u3", "Go on");
    const ids = get().messages.c1.map((m) => m.id);
    await expect(get().editAndResubmit("c1", "u1", "Hey")).rejects.toThrow("still replying");

    expect(get().messages.c1.map((m) => m.id)).toEqual(ids);
    expect(mocks.requests).toHaveLength(1);
  });

  it("retitles a chat still named after its first message, and no other", async () => {
    seed([msg("u1", "user", "Teh weather?"), msg("r1", "assistant", "Teh?")], { title: "Teh weather?" });
    await get().editAndResubmit("c1", "u1", "The weather?");
    expect(mocks.renamed).toEqual(["The weather?"]);
    expect(get().sessions[0].title).toBe("The weather?");

    __testing.resetForTests();
    seed(turns());
    await get().editAndResubmit("c1", "u1", "Hey");
    expect(mocks.renamed).toHaveLength(1);
  });
});
