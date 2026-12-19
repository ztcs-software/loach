// `computeContextUsage` detects inlined attachment blocks with regexes that
// must mirror the exact header/footer `inlineTextAttachments` (files.ts)
// emits. The two once drifted silently — the old pattern expected a header
// the inliner never produced, so the attachment row in the context popup
// was always 0. The contract test below builds the content with the REAL
// inliner so any future format change breaks loudly here.

import { describe, it, expect } from "vitest";
import {
  baseSystemPrompt,
  charsPerToken,
  computeContextUsage,
  estimateTokens,
  extractSummary,
  formatTokens,
  stripSummaryBlock,
  SUMMARY_END_TAG,
  SUMMARY_START_TAG,
  TOOL_CHARS_PER_TOKEN,
} from "./contextUsage";
import { inlineTextAttachments } from "./files";
import type { Attachment, GenerationParams, Message } from "@/types";

const msg = (
  role: Message["role"],
  content: string,
  extra: Partial<Message> = {},
): Message =>
  ({
    id: "m1",
    session_id: "s1",
    role,
    content,
    thinking: null,
    attachments_json: null,
    metrics_json: null,
    tool_calls_json: null,
    compacted_at: null,
    ...extra,
  }) as Message;

const att = (over: Partial<Attachment> = {}): Attachment => ({
  kind: "text",
  name: "notes.txt",
  mime: "text/plain",
  data: "alpha beta gamma ".repeat(40),
  ...over,
});

const NO_PARAMS = {} as GenerationParams;

describe("computeContextUsage — attachment detection contract", () => {
  it("counts blocks emitted by the real inlineTextAttachments", () => {
    const base = "Please review this file.";
    const content = inlineTextAttachments(base, [att()]);
    const usage = computeContextUsage([msg("user", content)], null, NO_PARAMS);

    // Everything the inliner appended must be attributed to attachments.
    const appendedChars = content.length - base.length;
    expect(appendedChars).toBeGreaterThan(0);
    expect(usage.attachmentsTokens).toBe(Math.ceil(appendedChars / 4));
  });

  it("recognises the PDF and Word label variants", () => {
    for (const mime of [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]) {
      const content = inlineTextAttachments("x", [att({ mime, name: "doc" })]);
      const usage = computeContextUsage([msg("user", content)], null, NO_PARAMS);
      expect(usage.attachmentsTokens, mime).toBeGreaterThan(0);
    }
  });

  it("attributes nothing when there is no attachment block", () => {
    const usage = computeContextUsage([msg("user", "plain question")], null, NO_PARAMS);
    expect(usage.attachmentsTokens).toBe(0);
  });
});

describe("computeContextUsage — what reaches the model", () => {
  it("skips system rows and compacted rows, mirroring chatHistory()", () => {
    const messages = [
      msg("system", "x".repeat(400)),
      msg("user", "old turn".repeat(50), { compacted_at: 123 }),
      msg("user", "abcd"), // 4 chars → 1 token
    ];
    const usage = computeContextUsage(messages, "12345678", NO_PARAMS);
    expect(usage.messageCount).toBe(1);
    expect(usage.messagesTokens).toBe(1);
    expect(usage.systemPromptTokens).toBe(2);
    expect(usage.used).toBe(3);
  });

  it("counts CJK messages and attachments at about a token per character", () => {
    // Messages and attachments once stayed at a flat char/4 while every
    // other layer was CJK-aware, so a Chinese chat filled its window about
    // four times faster than the bar showed.
    const prompt = "机器学习是人工智能的一个分支"; // 14 chars → 14 tokens
    const file = att({ name: "笔记.txt", data: "这是一个很长的中文文件。".repeat(40) });
    const content = inlineTextAttachments(prompt, [file]);
    const usage = computeContextUsage(
      [msg("user", content), msg("assistant", "日本語のテキスト")], // 8 chars → 8 tokens
      null,
      NO_PARAMS,
    );
    const appendedChars = content.length - prompt.length;
    expect(usage.attachmentsTokens).toBe(estimateTokens(content.slice(prompt.length)));
    // Mostly CJK, so well above the flat char/4 count.
    expect(usage.attachmentsTokens).toBeGreaterThan(appendedChars / 2);
    expect(usage.messagesTokens).toBe(14 + usage.attachmentsTokens + 8);
  });

  it("leaves thinking text out, as chatHistory() does", () => {
    // Only `content` is sent back to the model; counting a long reasoning
    // trace made the bar warn about a window the chat wasn't using.
    const usage = computeContextUsage(
      [msg("assistant", "abcd", { thinking: "x".repeat(4000) })],
      null,
      NO_PARAMS,
    );
    expect(usage.messagesTokens).toBe(1);
  });

  it("falls back to 8192 ctx when num_ctx is absent or nonsense, and clamps ratio", () => {
    const big = msg("user", "x".repeat(8192 * 4 * 2)); // 2× the fallback window
    expect(computeContextUsage([big], null, NO_PARAMS).total).toBe(8192);
    expect(computeContextUsage([big], null, { num_ctx: 0 } as GenerationParams).total).toBe(8192);
    expect(computeContextUsage([big], null, NO_PARAMS).ratio).toBe(1);
    expect(
      computeContextUsage([big], null, { num_ctx: 2048 } as GenerationParams).total,
    ).toBe(2048);
  });
});

describe("summary block markers", () => {
  const prompt = `${SUMMARY_START_TAG}\n- earlier stuff\n${SUMMARY_END_TAG}\n\nBe terse.`;

  it("extractSummary returns the inner text, or null when absent", () => {
    expect(extractSummary(prompt)).toBe("- earlier stuff");
    expect(extractSummary("no block here")).toBeNull();
    expect(extractSummary(null)).toBeNull();
  });

  it("stripSummaryBlock removes the block and survives re-compaction", () => {
    const stripped = stripSummaryBlock(prompt);
    expect(stripped).toBe("Be terse.");
    // Idempotent — stripping again changes nothing (re-compaction path).
    expect(stripSummaryBlock(stripped)).toBe("Be terse.");
    expect(stripSummaryBlock(null)).toBe("");
  });
});

describe("the base system prompt", () => {
  const summary = `${SUMMARY_START_TAG}\n- earlier\n${SUMMARY_END_TAG}`;
  it("picks the Space's instructions, else the chat's, else the global ones", () => {
    expect(baseSystemPrompt("Chat.", "Global.", "Space.")).toBe("Space.");
    expect(baseSystemPrompt("Chat.", "Global.")).toBe("Chat.");
    expect(baseSystemPrompt(null, "Global.")).toBe("Global.");
  });
  // Model settings: the model's own prompt joins whichever wins, ahead of
  // it; a compaction summary still leads.
  it("joins the model's system prompt ahead of whichever wins", () => {
    expect(baseSystemPrompt(null, "Global.", "", "Model.")).toBe("Model.\n\nGlobal.");
    expect(baseSystemPrompt("Chat.", "Global.", "Space.", " Model. ")).toBe("Model.\n\nSpace.");
    expect(baseSystemPrompt(null, "", "", "Model.")).toBe("Model.");
    expect(baseSystemPrompt(`${summary}\n\nChat.`, "", "", "Model.")).toBe(`${summary}\n\nModel.\n\nChat.`);
    expect(baseSystemPrompt(null, "", "", "  ")).toBe("");
  });
});

describe("token formatting", () => {
  it("estimateTokens is ceil(chars / 4) with null tolerance", () => {
    expect(estimateTokens(null)).toBe(0);
    expect(estimateTokens(undefined)).toBe(0);
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("formatTokens buckets: raw, one-decimal k, rounded k", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(2000)).toBe("2k"); // trailing .0 dropped
    expect(formatTokens(12345)).toBe("12k");
  });
});

describe("computeContextUsage — project instructions", () => {
  it("counts LOACHFILE.md on top of the system prompt", () => {
    const messages = [msg("user", "hello")];
    const without = computeContextUsage(messages, "be brief", NO_PARAMS);
    const withFile = computeContextUsage(
      messages,
      "be brief",
      NO_PARAMS,
      "x".repeat(400),
    );
    expect(without.projectInstructionsTokens).toBe(0);
    expect(withFile.projectInstructionsTokens).toBe(100);
    expect(withFile.used).toBe(without.used + 100);
  });

  it("counts the memory lists the send prepends", () => {
    const messages = [msg("user", "hello")];
    const without = computeContextUsage(messages, "be brief", NO_PARAMS);
    const withMemories = computeContextUsage(messages, "be brief", NO_PARAMS, null, "m".repeat(800));
    expect(withMemories.memoriesTokens).toBe(200);
    expect(withMemories.used).toBe(without.used + 200);
  });

  // Twenty-three tools took 7.2K of an 8K window, and the bar showed the
  // chat nearly empty while replies came back cut off.
  it("counts the tool definitions every request carries, at the JSON rate", () => {
    const messages = [msg("user", "hello")];
    const without = computeContextUsage(messages, "be brief", NO_PARAMS);
    const withTools = computeContextUsage(messages, "be brief", NO_PARAMS, null, null, 0, 26_935);
    expect(without.toolsTokens).toBe(0);
    expect(withTools.toolsTokens).toBe(Math.ceil(26_935 / TOOL_CHARS_PER_TOKEN));
    expect(withTools.toolsTokens).toBeGreaterThan(7_000);
    expect(withTools.used).toBe(without.used + withTools.toolsTokens);
    expect(withTools.ratio).toBeGreaterThan(0.85);
  });

  // A loaded skill's SKILL.md goes out with every request too.
  it("counts the loaded skills' instructions", () => {
    const messages = [msg("user", "hello")];
    const without = computeContextUsage(messages, "be brief", NO_PARAMS);
    const withSkills = computeContextUsage(messages, "be brief", NO_PARAMS, null, null, 0, 0, 28_000);
    expect(withSkills.skillsTokens).toBe(7_000);
    expect(withSkills.used).toBe(without.used + 7_000);
  });
});

describe("charsPerToken", () => {
  // Common tokenizers spend about a token per CJK character, so the flat
  // char/4 estimate sized Chinese and Japanese sources at a quarter of what
  // they cost — and excerpts came back four times over their budget.
  it("is 4 for Latin text, about 1 for CJK, and in between for a mix", () => {
    expect(charsPerToken("The quick brown fox")).toBe(4);
    expect(charsPerToken("机器学习是人工智能的一个分支")).toBe(1);
    expect(charsPerToken("日本語のテキスト")).toBe(1);
    const mixed = charsPerToken("Loach 是一个本地应用");
    expect(mixed).toBeGreaterThan(1);
    expect(mixed).toBeLessThan(4);
    expect(charsPerToken("")).toBe(4);
  });

  it("makes estimateTokens count CJK at about a token per character", () => {
    expect(estimateTokens("机器学习是人工智能的一个分支")).toBe(14);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });
});

describe("charsPerToken", () => {
  // Common tokenizers spend about a token per CJK character, so the flat
  // char/4 estimate sized Chinese and Japanese sources at a quarter of what
  // they cost — and excerpts came back four times over their budget.
  it("is 4 for Latin text, about 1 for CJK, and in between for a mix", () => {
    expect(charsPerToken("The quick brown fox")).toBe(4);
    expect(charsPerToken("机器学习是人工智能的一个分支")).toBe(1);
    expect(charsPerToken("日本語のテキスト")).toBe(1);
    const mixed = charsPerToken("Loach 是一个本地应用");
    expect(mixed).toBeGreaterThan(1);
    expect(mixed).toBeLessThan(4);
    expect(charsPerToken("")).toBe(4);
  });

  it("makes estimateTokens count CJK at about a token per character", () => {
    expect(estimateTokens("机器学习是人工智能的一个分支")).toBe(14);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });
});
