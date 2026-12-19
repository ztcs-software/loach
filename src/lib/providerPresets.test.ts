// The Providers tab's presets (`PROVIDER_PRESETS`):
//
//   - The TS list and `registry::PRESETS` (Rust) are kept by hand in two
//     languages. A preset missing on the Rust side still adds a connection,
//     but under an id made from its name, so re-adding it no longer brings
//     back the references to one that was removed (D13).
//   - A hosted preset's key goes over https only, and every help link opens
//     in the browser (`openExternal` takes http(s) only).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { isProviderId } from "./modelChoice";
import { PROVIDER_PRESETS, presetOf } from "./providerPresets";

const root = fileURLToPath(new URL("../..", import.meta.url));
const registryRs = readFileSync(path.join(root, "src-tauri", "src", "providers", "registry.rs"), "utf8");
const rustPresets = [
  ...(/pub const PRESETS: &\[&str\]\s*=\s*&\[([\s\S]*?)\];/.exec(registryRs)?.[1] ?? "")
    .replace(/\/\/.*$/gm, "")
    .matchAll(/"([^"]+)"/g),
].map((m) => m[1]);

describe("PROVIDER_PRESETS", () => {
  it("lists the same ids, in the same order, as registry::PRESETS", () => {
    expect(rustPresets.length).toBeGreaterThan(0);
    expect(PROVIDER_PRESETS.map((p) => p.id)).toEqual(rustPresets);
  });

  it("uses well-formed, distinct ids that aren't reserved for a singleton", () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(isProviderId(id), id).toBe(true);
      expect(["ollama", "builtin", "anthropic"]).not.toContain(id);
    }
  });

  it("sends a hosted service's key over https only", () => {
    for (const p of PROVIDER_PRESETS.filter((p) => p.needs_key)) {
      expect(new URL(p.base_url).protocol, p.id).toBe("https:");
      expect(p.key_url, p.id).toBeTruthy();
    }
  });

  it("points a local server's preset at this computer", () => {
    for (const p of PROVIDER_PRESETS.filter((p) => !p.needs_key && p.base_url)) {
      const url = new URL(p.base_url);
      expect(url.protocol, p.id).toBe("http:");
      expect(url.hostname, p.id).toBe("localhost");
    }
  });

  it("leaves Custom blank, with no link and no models", () => {
    const custom = PROVIDER_PRESETS.find((p) => p.id === "custom");
    expect(custom).toMatchObject({ base_url: "", needs_key: false });
    expect(custom?.key_url).toBeUndefined();
    expect(custom?.default_models).toBeUndefined();
  });

  it("links to help pages over https", () => {
    for (const p of PROVIDER_PRESETS) {
      if (p.key_url) expect(new URL(p.key_url).protocol, p.id).toBe("https:");
    }
  });

  it("ranks distinct, non-empty model ids", () => {
    for (const p of PROVIDER_PRESETS) {
      const ids = p.default_models ?? [];
      expect(new Set(ids).size, p.id).toBe(ids.length);
      for (const id of ids) expect(id.trim(), p.id).toBe(id);
      for (const id of ids) expect(id, p.id).not.toBe("");
    }
  });
});

describe("presetOf", () => {
  it("finds a connection's preset, and none for an unknown or missing one", () => {
    expect(presetOf({ preset: "gemini" })?.label).toBe("Google Gemini");
    expect(presetOf({ preset: "not-a-preset" })).toBeUndefined();
    expect(presetOf({ preset: null })).toBeUndefined();
    expect(presetOf(undefined)).toBeUndefined();
  });
});
