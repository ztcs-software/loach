// What a restore changed on its way in reaches the user after the reload:
// MCP servers brought back off or renamed, and a kept OpenAI-compatible URL.

import { describe, expect, it } from "vitest";
import { importNoticeText } from "./importNotice";
import type { ImportStats } from "@/types";

const stats = (fields: Partial<ImportStats>): ImportStats => ({
  sessions: 3,
  folders: 0,
  messages: 10,
  spaces: 0,
  space_files: 0,
  space_memories: 0,
  global_memories: 0,
  snippets: 0,
  snippet_variables: 0,
  snippet_fill_values: 0,
  mcp_servers: 2,
  settings: 5,
  library_items: 0,
  library_datasets: 0,
  agents: 0,
  routines: 0,
  documents: 0,
  left_out: 0,
  mcp_disabled: [],
  mcp_renamed: [],
  provider_urls_kept: [],
  connections_disabled: [],
  routines_disabled: [],
  ...fields,
});

describe("importNoticeText", () => {
  it("says nothing when the import changed nothing", () => {
    expect(importNoticeText(stats({}))).toBeNull();
  });

  it("says how many items were left out", () => {
    expect(importNoticeText(stats({ left_out: 1 }))).toMatch(/^1 item in the backup wasn't restored: it's damaged, .* it belongs to/);
    expect(importNoticeText(stats({ left_out: 3 }))).toMatch(/^3 items in the backup weren't restored: they're damaged, .* they belong to/);
  });

  it("names the servers that came back off, and where to turn them on", () => {
    const text = importNoticeText(stats({ mcp_disabled: ["files", "github"] }))!;
    expect(text).toMatch(/2 MCP servers were imported switched off \(files, github\)/);
    expect(text).toMatch(/Settings → MCP/);
    expect(importNoticeText(stats({ mcp_disabled: ["files"] }))).toMatch(/^1 MCP server was .* Turn it on/);
  });

  it("names the routines that came back off", () => {
    const text = importNoticeText(stats({ routines_disabled: ["Morning briefing", "Backup check"] }))!;
    expect(text).toMatch(/2 routines were imported switched off \(Morning briefing, Backup check\)/);
    expect(text).toMatch(/Turn them on in Routines/);
  });

  it("names the connections whose address has to be filled in", () => {
    const text = importNoticeText(stats({ connections_disabled: ["Ollama"] }))!;
    expect(text).toMatch(/^Ollama came back switched off: .* its address\. Fill it in .*REDACTED.* Settings → Providers/);
  });

  it("mentions renames and the connections whose address was kept", () => {
    const text = importNoticeText(stats({ mcp_renamed: ['"a b" → "a-b"'], provider_urls_kept: ["OpenRouter"] }))!;
    expect(text).toMatch(/"a b" → "a-b"/);
    expect(text).toMatch(/server address of OpenRouter was kept: an API key is stored for it/);
    expect(importNoticeText(stats({ provider_urls_kept: ["A", "B"] }))).toMatch(/of A, B was kept: .* for them/);
  });
});
