import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { BUILTIN_CATALOG, BUILTIN_VARIANTS, hfDownloadName, hfModelName, parseHfRepo } from "./builtinCatalog";
import { classifyFit, recommendVariant, type HostCapacity } from "./modelChoice";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (...p: string[]) => readFileSync(path.join(root, ...p), "utf8");

// The engine version Loach pins, and the snapshot of that version's catalog.
// A re-pin (scripts/engine-manifest.mjs) without a fresh snapshot fails here:
// copy the new tag's src/cpp/resources/server_models.json into tests/fixtures
// under the new version, then fix any entry it renamed or dropped.
const pinned: string = JSON.parse(read("src-tauri", "engine-manifest.json")).lemonade.version;
const snapshotFile = `lemonade-${pinned}-server_models.json`;

describe("the built-in catalog against the pinned engine's", () => {
  const catalog = JSON.parse(read("tests", "fixtures", snapshotFile)) as Record<
    string,
    { recipe?: string; size?: number; labels?: string[] }
  >;

  it.each(BUILTIN_VARIANTS.map((v) => [v.tag, v] as const))("lists %s, a llama.cpp chat model", (tag, variant) => {
    const entry = catalog[tag];
    expect(entry, `${tag} isn't in Lemonade ${pinned}'s catalog`).toBeDefined();
    expect(entry.recipe).toBe("llamacpp");
    expect(entry.labels).toContain("chat");
    expect(entry.labels).not.toContain("embeddings");
    // Sizes as the catalog states them.
    expect(variant.catalogGb).toBe(entry.size);
  });

  it("has each model once", () => {
    const tags = BUILTIN_VARIANTS.map((v) => v.tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(BUILTIN_CATALOG.every((f) => f.variants.length > 0)).toBe(true);
  });
});

describe("fit on the reference machine", () => {
  // The dev machine (32 GB RAM, RTX 4060 8 GB): see modelChoice.test.ts.
  const host: HostCapacity = { totalRamBytes: 32 * 1024 ** 3, freeDiskBytes: 500 * 1024 ** 3, vramBytes: 7.77 * 1024 ** 3 };
  const tier = (tag: string) => classifyFit(BUILTIN_VARIANTS.find((v) => v.tag === tag)!, host).tier;

  it("classifies the catalog sensibly", () => {
    expect(tier("Qwen3.5-4B-MTP-GGUF")).toBe("comfortable");
    expect(tier("Qwen3-0.6B-GGUF")).toBe("comfortable");
    // Dense models past the card spill into RAM; small-active MoE are built to.
    expect(tier("Qwen3.5-27B-GGUF")).toBe("offload");
    expect(classifyFit(BUILTIN_VARIANTS.find((v) => v.tag === "Qwen3.5-35B-A3B-GGUF")!, host).moeSplit).toBe(true);
    expect(tier("NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF")).not.toBe("heavy");
  });

  it("recommends the largest comfortable model, and the smallest on a small machine", () => {
    const pick = recommendVariant(BUILTIN_VARIANTS, host);
    expect(pick && classifyFit(pick, host).tier).toBe("comfortable");
    expect(pick?.tag).toBe("Qwen3.5-4B-MTP-GGUF");
    const tiny: HostCapacity = { totalRamBytes: 4 * 1024 ** 3, freeDiskBytes: null, vramBytes: null };
    expect(recommendVariant(BUILTIN_VARIANTS, tiny)?.tag).toBe("Qwen3-0.6B-GGUF");
  });
});

describe("Hugging Face", () => {
  it("names a variant apart from the catalog's names", () => {
    expect(hfModelName("Qwen3-8B-GGUF", "Q4_K_M")).toBe("Qwen3-8B-GGUF-Q4_K_M");
    expect(hfModelName("gemma 4", "UD/Q4")).toBe("gemma-4-UD-Q4");
    expect(hfModelName("x", "y".repeat(200))).toHaveLength(128);
  });

  it("tells two owners' repos of one name apart", () => {
    const repo = (owner: string) => ({ checkpoint: `${owner}/Qwen3-8B-GGUF`, suggested_name: "Qwen3-8B-GGUF" });
    const short = "Qwen3-8B-GGUF-Q4_K_M";
    const taken = new Map([[short, "unsloth/Qwen3-8B-GGUF:Q4_K_M"]]);
    expect(hfDownloadName(repo("bartowski"), "Q4_K_M", new Map())).toBe(short);
    // Its own, however its owner's name was typed.
    expect(hfDownloadName(repo("Unsloth"), "Q4_K_M", taken)).toBe(short);
    expect(hfDownloadName(repo("bartowski"), "Q4_K_M", taken)).toBe("bartowski-Qwen3-8B-GGUF-Q4_K_M");
    expect(hfDownloadName(repo("bartowski"), "Q8_0", taken)).toBe("Qwen3-8B-GGUF-Q8_0");
  });

  it("reads a repo id or a link to one", () => {
    expect(parseHfRepo(" unsloth/Qwen3-8B-GGUF ")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(parseHfRepo("https://huggingface.co/unsloth/Qwen3-8B-GGUF")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(parseHfRepo("https://huggingface.co/unsloth/Qwen3-8B-GGUF/blob/main/x.gguf")).toBe("unsloth/Qwen3-8B-GGUF");
    expect(parseHfRepo("Qwen3-8B-GGUF")).toBeNull();
    expect(parseHfRepo("https://example.com/a/b")).toBeNull();
    expect(parseHfRepo("a b/c")).toBeNull();
  });
});
