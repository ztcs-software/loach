// Built-in agents' tool lists live twice: `BUILT_IN_EXTRAS` in
// src/lib/agents.ts, which the Agents page shows, and `BUILTIN_TOOLS` in
// src-tauri/src/agent/policy.rs, which every turn applies. Neither `tsc` nor
// `cargo check` sees them drift, and a drift shows one list while running
// another. This test parses the Rust table and compares.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { agentToolIds, BUILT_IN_AGENTS, BUILT_IN_PREFIX } from "../src/lib/agents";

const root = fileURLToPath(new URL("..", import.meta.url));
const policyRs = readFileSync(path.join(root, "src-tauri", "src", "agent", "policy.rs"), "utf8");

const block = /const BUILTIN_TOOLS: &\[\(&str, &\[&str\]\)\] = &\[([\s\S]*?)\n\];/.exec(policyRs)?.[1];
// Comments out first, so a tool named in one doesn't count.
const rust = new Map(
  [...(block ?? "").replace(/\/\/.*$/gm, "").matchAll(/\(\s*"([^"]+)"\s*,\s*&\[([^\]]*)\]\s*,?\s*\)/g)].map(
    ([, key, list]) => [key!, [...list!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).sort()],
  ),
);

describe("built-in agents' tool lists (agents.ts vs policy.rs)", () => {
  it("finds the BUILTIN_TOOLS table in policy.rs", () => {
    expect(block, "BUILTIN_TOOLS not found — did policy.rs change shape?").toBeDefined();
    expect(rust.size).toBeGreaterThan(0);
  });

  it("lists the same tools on both sides, for the same agents", () => {
    const ts = new Map(
      BUILT_IN_AGENTS.flatMap((a) => {
        const ids = agentToolIds(a);
        return ids === null ? [] : [[a.id.slice(BUILT_IN_PREFIX.length), [...ids].sort()] as const];
      }),
    );
    expect(Object.fromEntries(rust)).toEqual(Object.fromEntries(ts));
  });
});
