// The built-in engine's recommended models, 4-bit builds up to 74B, by
// family. Most are Lemonade's own catalog names: a download is
// `modelPull(tag, "builtin")`, and Lemonade supplies the checkpoint, the
// vision projector, the labels (Thinking, vision, tools) and the context
// maximum. One its catalog doesn't have carries the Hugging Face source it's
// registered from (`hf`).
//
// `builtinCatalog.test.ts` checks every one against a snapshot of the pinned
// engine's `server_models.json` (tests/fixtures), named after the version
// `src-tauri/engine-manifest.json` pins, so re-pinning Lemonade fails the
// test until the snapshot is refreshed and any renamed or dropped entry here
// is fixed. Anything not listed comes in through "Import from…" (the rest of
// Lemonade's catalog, a Hugging Face repo or a GGUF file).
//
// Ollama's list is `ollamaCatalog.ts`.

import type { HfSource, HfVariants, LemonadeModel } from "@/types";

/** A recommended model, of the built-in engine's or of Ollama's. */
export interface CatalogModel {
  /** What it's downloaded and listed by: Lemonade's catalog name,
   *  `hfModelName`'s for one from Hugging Face, or an Ollama tag. */
  tag: string;
  /** Which of its family it is, e.g. "4B". */
  label: string;
  /** The download, in decimal GB. */
  sizeGb: number;
  /** Its page on Hugging Face, or in Ollama's library. */
  url: string;
  /** Its quantization, e.g. "Q4_K_M". */
  quant: string;
  /** What to register it from, when Lemonade's catalog doesn't have it. */
  hf?: HfSource;
}

export interface CatalogFamily {
  family: string;
  models: CatalogModel[];
}

const page = (repo: string) => `https://huggingface.co/${repo}`;

/** One in Lemonade's catalog, with the size it states. */
function own(tag: string, label: string, sizeGb: number, repo: string, quant = "UD-Q4_K_XL"): CatalogModel {
  return { tag, label, sizeGb, url: page(repo), quant };
}

/** One it doesn't have: `repo`'s 4-bit build, with its vision projector. */
function fromHf(repo: string, label: string, sizeGb: number, mmproj: string): CatalogModel {
  const quant = "UD-Q4_K_XL";
  return {
    tag: hfModelName(repo.split("/")[1], quant),
    label,
    sizeGb,
    url: page(repo),
    quant,
    hf: { checkpoint: `${repo}:${quant}`, mmproj },
  };
}

export const BUILTIN_CATALOG: CatalogFamily[] = [
  {
    family: "Qwen 4",
    models: [own("Qwen4-35B-A3B-GGUF", "35B", 37.1, "unsloth/Qwen4-35B-A3B-GGUF")],
  },
  {
    family: "Qwen 3.8",
    models: [own("Qwen3.8-27B-GGUF", "27B", 18.8, "unsloth/Qwen3.8-27B-GGUF")],
  },
  {
    family: "Qwen 3.6",
    models: [
      own("Qwen3.6-27B-GGUF", "27B", 18.5, "unsloth/Qwen3.6-27B-GGUF"),
      own("Qwen3.6-35B-A3B-GGUF", "35B", 23.3, "unsloth/Qwen3.6-35B-A3B-GGUF"),
    ],
  },
  {
    family: "Qwen 3.5",
    // Reasons by default without a `reasoning` label (like Gemma 4 and
    // Qwen 3.6): its Thinking switch comes from its chat template. The 4B is
    // the MTP build: the same model, which also guesses its next words and
    // checks them, 16-42% faster at prose and twice as fast at rewrites.
    models: [
      own("Qwen3.5-0.8B-GGUF", "0.8B", 0.764, "unsloth/Qwen3.5-0.8B-GGUF"),
      own("Qwen3.5-2B-GGUF", "2B", 2.01, "unsloth/Qwen3.5-2B-GGUF"),
      own("Qwen3.5-4B-MTP-GGUF", "4B", 3.66, "unsloth/Qwen3.5-4B-MTP-GGUF"),
      own("Qwen3.5-9B-GGUF", "9B", 6.88, "unsloth/Qwen3.5-9B-GGUF"),
      own("Qwen3.5-27B-GGUF", "27B", 18.5, "unsloth/Qwen3.5-27B-GGUF"),
      own("Qwen3.5-35B-A3B-GGUF", "35B", 23.1, "unsloth/Qwen3.5-35B-A3B-GGUF"),
    ],
  },
  {
    family: "Gemma 4",
    models: [
      own("Gemma-4-E2B-it-GGUF", "E2B", 4.09, "unsloth/gemma-4-E2B-it-GGUF", "Q4_K_M"),
      own("Gemma-4-E4B-it-GGUF", "E4B", 5.97, "unsloth/gemma-4-E4B-it-GGUF", "Q4_K_M"),
      own("Gemma-4-12B-it-GGUF", "12B", 7.29, "unsloth/gemma-4-12b-it-GGUF", "Q4_K_M"),
      own("Gemma-4-26B-A4B-it-GGUF", "26B", 18.1, "unsloth/gemma-4-26B-A4B-it-GGUF", "UD-Q4_K_M"),
      own("Gemma-4-31B-it-GGUF", "31B", 19.5, "unsloth/gemma-4-31B-it-GGUF", "Q4_K_M"),
    ],
  },
  {
    family: "Ornith 1.5",
    models: [
      own("Ornith-1.5-9B-GGUF", "9B", 6.7, "ornith-ai/Ornith-1.5-9B-GGUF", "Q4_K_M"),
      own("Ornith-1.5-35B-A3B-GGUF", "35B", 22.6, "ornith-ai/Ornith-1.5-35B-A3B-GGUF", "Q4_K_M"),
    ],
  },
  {
    family: "Nemotron 3.5",
    models: [
      fromHf("unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF", "Bolt E4B", 6.05, "mmproj-BF16.gguf"),
      own("NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF", "Lightning 30B", 25.5, "unsloth/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF"),
      fromHf("unsloth/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF", "Bolt 74B", 52, "mmproj-BF16.gguf"),
    ],
  },
];

/** The quantization a checkpoint names: `owner/repo:variant`, the variant a
 *  quantization or a file, or the path of an imported file. */
export function quantOf(checkpoint: string | undefined): string | null {
  const names = checkpoint?.matchAll(/(?<![a-z0-9])(?:ud-)?(?:i?q\d+(?:_[a-z0-9]+)*|b?f16|f32|(?:mx|nv)fp\d+)(?![a-z0-9])/gi);
  return [...(names ?? [])].at(-1)?.[0].toUpperCase() ?? null;
}

/** The name Loach registers a Hugging Face variant under (`user.<name>` in
 *  the engine, listed as `<name>`): the repo's name and the variant, in the
 *  characters the engine takes. Distinct from the catalog's own names, which
 *  are the repo's alone, so one never pushes a catalog model aside. */
export function hfModelName(repoName: string, variant: string): string {
  const raw = `${repoName}-${variant}`.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  return raw.slice(0, 128);
}

/** The name a variant of `found` is registered under: `hfModelName`'s, with
 *  the owner in front when another owner's repo already has that one. As the
 *  repo's name leaves its owner out, the second one showed as installed.
 *  `taken`: the checkpoint each known name stands for. */
export function hfDownloadName(
  found: Pick<HfVariants, "checkpoint" | "suggested_name">,
  variant: string,
  taken: Map<string, string>,
): string {
  const [owner, repo] = found.checkpoint.split("/");
  const name = hfModelName(found.suggested_name || repo, variant);
  const has = taken.get(name)?.toLowerCase();
  return !has || has === `${found.checkpoint}:${variant}`.toLowerCase()
    ? name
    : hfModelName(`${owner}-${found.suggested_name || repo}`, variant);
}

/** `owner/name` from what the user pasted: a repo id, or a Hugging Face
 *  link to one (its page, a file or a tree under it). Null when it's
 *  neither. */
export function parseHfRepo(input: string): string | null {
  let s = input.trim();
  const url = /^https?:\/\/(?:www\.)?huggingface\.co\/(.+)$/i.exec(s);
  if (url) s = url[1];
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:[/?#].*)?$/.exec(s);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The models of Lemonade's catalog that what the user typed or pasted finds:
 *  words of a name, a `lemonade pull` command, or a link to the repo a model
 *  comes from (its site links there: models have no pages of their own). */
export function searchLemonade(models: LemonadeModel[], input: string): LemonadeModel[] {
  const words = input
    .trim()
    .replace(/^lemonade\s+(pull|run)\s+/i, "")
    .replace(/^https?:\/\/[^/]+\/(?:models\/)?([^/?#]+\/[^/?#]+).*$/i, "$1")
    .toLowerCase()
    .split(/\s+/);
  return models.filter((m) => {
    const text = `${m.id} ${m.checkpoint}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** Whether a model was imported from a file on this computer ("Import
 *  GGUF"), which stays where it is: its checkpoint is the file's path, not
 *  `owner/repo:VARIANT`. */
export function isImportedFile(checkpoint: string | undefined): boolean {
  return /^([A-Za-z]:)?[\\/]/.test(checkpoint ?? "");
}
