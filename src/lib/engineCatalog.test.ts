import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { LemonadeModel } from "@/types";
import { ENGINE_CATALOG, hfDownloadName, hfModelName, isImportedFile, parseHfRepo, quantOf, searchLemonade } from "./engineCatalog";
import { deleteModelPrompt } from "./deleteModelPrompt";
import { OLLAMA_CATALOG } from "./ollamaCatalog";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (...p: string[]) => readFileSync(path.join(root, ...p), "utf8");

// The engine version Loach pins, and the snapshot of that version's catalog.
// A re-pin (scripts/engine-manifest.mjs) without a fresh snapshot fails here:
// copy the new tag's src/cpp/resources/server_models.json into tests/fixtures
// under the new version, then fix any entry it renamed or dropped.
const pinned: string = JSON.parse(read("src-tauri", "engine-manifest.json")).lemonade.version;
const snapshotFile = `lemonade-${pinned}-server_models.json`;

describe("Loach Engine's catalog against the pinned engine's", () => {
  const catalog = JSON.parse(read("tests", "fixtures", snapshotFile)) as Record<
    string,
    { recipe?: string; size?: number; labels?: string[]; checkpoint?: string; checkpoints?: Record<string, string> }
  >;
  const repoOf = (e: (typeof catalog)[string]) => (e.checkpoint ?? e.checkpoints?.main ?? "").split(":")[0];
  const models = ENGINE_CATALOG.flatMap((f) => f.models);

  it.each(models.filter((m) => !m.hf).map((m) => [m.tag, m] as const))("lists %s, a llama.cpp chat model", (tag, model) => {
    const entry = catalog[tag];
    expect(entry, `${tag} isn't in Lemonade ${pinned}'s catalog`).toBeDefined();
    expect(entry.recipe).toBe("llamacpp");
    expect(entry.labels).toContain("chat");
    expect(entry.labels).not.toContain("embeddings");
    // Sizes as the catalog states them.
    expect(model.sizeGb).toBe(entry.size);
    expect(model.url).toBe(`https://huggingface.co/${repoOf(entry)}`);
    expect(model.quant).toBe(quantOf(entry.checkpoint ?? entry.checkpoints?.main));
  });

  // One the catalog has got since is downloaded by its name there.
  it.each(models.filter((m) => m.hf).map((m) => [m.tag, m] as const))("takes %s from a repo the catalog doesn't have", (_, model) => {
    const repo = model.url.replace("https://huggingface.co/", "");
    expect(model.hf!.checkpoint).toMatch(new RegExp(`^${repo}:`));
    expect(Object.keys(catalog).filter((k) => catalog[k].recipe === "llamacpp" && repoOf(catalog[k]) === repo)).toEqual([]);
  });
});

it.each([
  ["Loach Engine", ENGINE_CATALOG],
  ["Ollama", OLLAMA_CATALOG],
])("the %s list has each model once, smallest first in its family", (_, families) => {
  const tags = families.flatMap((f) => f.models.map((m) => m.tag));
  expect(new Set(tags).size).toBe(tags.length);
  for (const { family, models } of families) {
    const sizes = models.map((m) => m.sizeGb);
    expect(sizes, family).toEqual([...sizes].sort((a, b) => a - b));
  }
});

it.each([
  ["unsloth/Qwen3.5-4B-MTP-GGUF:Qwen3.5-4B-UD-Q4_K_XL.gguf", "UD-Q4_K_XL"],
  ["unsloth/gemma-4-E4B-it-GGUF:Q4_K_M", "Q4_K_M"],
  ["prism-ml/Bonsai-8B-gguf:Q1_0", "Q1_0"],
  ["C:\\Models\\Q8_0\\mine-iq2_xxs-00001-of-00002.gguf", "IQ2_XXS"],
  ["/models/mine-BF16.gguf", "BF16"],
  ["C:\\Models\\mine.gguf", null],
  [undefined, null],
])("reads the quantization of %s", (checkpoint, quant) => {
  expect(quantOf(checkpoint)).toBe(quant);
});

it("only takes an imported file off the list", () => {
  expect(isImportedFile("unsloth/Qwen3-8B-GGUF:Q4_K_M")).toBe(false);
  expect(isImportedFile(undefined)).toBe(false);
  for (const file of ["C:\\Models\\a.gguf", "\\\\nas\\models\\a.gguf", "/home/me/a.gguf"]) {
    expect(deleteModelPrompt("a", file).body, file).toContain(`stays where it is: ${file}`);
  }
  expect(deleteModelPrompt("a", undefined).body).toContain("removes the model files");
});

describe("searchLemonade", () => {
  const model = (id: string, checkpoint: string): LemonadeModel => ({ id, checkpoint, size: null, source: null });
  const all = [
    model("Qwen3.5-4B-GGUF", "unsloth/Qwen3.5-4B-GGUF:Qwen3.5-4B-UD-Q4_K_XL.gguf"),
    model("Gemma-4-12B-it-GGUF", "unsloth/gemma-4-12b-it-GGUF:Q4_K_M"),
    model("MiniCPM5-1B-GGUF", "OpenBMB/MiniCPM5-1B-GGUF:MiniCPM5-1B-Q4_K_M.gguf"),
  ];
  const found = (input: string) => searchLemonade(all, input).map((m) => m.id);

  it("finds by words of the name, all of them with nothing typed", () => {
    expect(found("  ")).toHaveLength(3);
    expect(found("gemma 12b")).toEqual(["Gemma-4-12B-it-GGUF"]);
    expect(found("gemma 4b")).toEqual([]);
  });

  it("finds by a pull command", () => {
    expect(found("lemonade pull MiniCPM5-1B-GGUF")).toEqual(["MiniCPM5-1B-GGUF"]);
  });

  it("finds by a link to the repo it comes from", () => {
    expect(found("https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/tree/main")).toEqual(["Gemma-4-12B-it-GGUF"]);
    expect(found("https://modelscope.cn/models/OpenBMB/MiniCPM5-1B-GGUF?tab=files")).toEqual(["MiniCPM5-1B-GGUF"]);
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
