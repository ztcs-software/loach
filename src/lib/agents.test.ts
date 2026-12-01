// Agents: the built-ins carried over from the personas, and the helpers the
// composer's `@` list and the pickers run on.

import { describe, expect, it } from "vitest";
import {
  BUILT_IN_AGENTS,
  agentMentionAt,
  agentToolIds,
  allAgents,
  findAgent,
  matchAgents,
} from "./agents";
import { DEFAULT_PERSONA_ID, PERSONAS } from "./personas";
import type { Agent } from "@/types";

const saved = (id: string, name: string, tools_json: string | null = null): Agent => ({
  id,
  name,
  icon: "bot",
  instructions: "",
  provider: null,
  model: null,
  params_json: null,
  tools_json,
  max_rounds: 10,
  description: "",
  delegatable: false,
  created_at: 0,
  updated_at: 0,
});

describe("built-in agents", () => {
  it("are today's personas, with their text and their icons", () => {
    const personas = PERSONAS.filter((p) => p.id !== DEFAULT_PERSONA_ID);
    expect(BUILT_IN_AGENTS.map((a) => a.id)).toEqual(personas.map((p) => `builtin:${p.id}`));
    for (const [i, a] of BUILT_IN_AGENTS.entries()) {
      expect(a.instructions).toBe(personas[i]!.systemPrompt);
      expect(a.icon).not.toBe("bot");
      expect(a).toMatchObject({ builtIn: true, model: null, tools_json: null });
    }
  });
});

describe("findAgent", () => {
  const mine = [saved("a1", "Researcher")];
  it("finds built-in and saved agents, and nothing for none or a deleted one", () => {
    expect(findAgent("builtin:translator", mine)?.name).toBe("Translator");
    expect(findAgent("a1", mine)).toMatchObject({ name: "Researcher", builtIn: false });
    expect(findAgent(null, mine)).toBeNull();
    expect(findAgent("gone", mine)).toBeNull();
    expect(findAgent("builtin:gone", mine)).toBeNull();
  });
});

describe("agentMentionAt", () => {
  it("opens on an @ at the start or after a space, up to the caret", () => {
    expect(agentMentionAt("@co", 3)).toEqual({ start: 0, query: "co" });
    expect(agentMentionAt("ask @wri", 8)).toEqual({ start: 4, query: "wri" });
    expect(agentMentionAt("ask @", 5)).toEqual({ start: 4, query: "" });
  });
  it("stays shut inside an email address or once the token ends", () => {
    expect(agentMentionAt("me@example", 10)).toBeNull();
    expect(agentMentionAt("@code done", 10)).toBeNull();
  });
});

describe("matchAgents", () => {
  const agents = allAgents([saved("a1", "Code Archaeologist"), saved("a2", "Decoder")]);
  const names = (q: string) => matchAgents(q, agents).map((a) => a.name);
  it("ranks a name prefix over a word prefix over a substring", () => {
    expect(names("code")).toEqual(["Code Reviewer", "Code Archaeologist", "Decoder"]);
    expect(names("rev")).toEqual(["Code Reviewer"]);
  });
  it("lists everything, built-ins first, for a bare @", () => {
    expect(matchAgents("", agents, 50)).toHaveLength(agents.length);
    expect(matchAgents("", agents, 50)[0]!.builtIn).toBe(true);
  });
  it("takes hyphens for spaces, so a built-in's old persona id still matches", () => {
    expect(names("code-rev")).toEqual(["Code Reviewer"]);
  });
});

describe("agentToolIds", () => {
  it("is null for every tool, the list otherwise, and empty for a broken one", () => {
    expect(agentToolIds(saved("x", "X"))).toBeNull();
    expect(agentToolIds(saved("x", "X", '["builtin:calculate"]'))).toEqual(["builtin:calculate"]);
    expect(agentToolIds(saved("x", "X", "nope"))).toEqual([]);
  });
});
