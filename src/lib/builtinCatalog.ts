// The built-in engine's recommended models: a curated allowlist over
// Lemonade's own catalog (decision D18). Ids are Lemonade's catalog names, so
// a download is `modelPull(id, "builtin")` and Lemonade supplies the
// checkpoint, the vision projector, the labels (Thinking, vision, tools) and
// the context maximum. Sizes are the catalog's, in decimal GB, as downloads.
//
// `builtinCatalog.test.ts` checks every id and size against a snapshot of the
// pinned engine's `server_models.json` (tests/fixtures), named after the
// version `src-tauri/engine-manifest.json` pins, so re-pinning Lemonade fails
// the test until the snapshot is refreshed and any renamed or dropped entry
// here is fixed. Anything not listed comes in through "Add from Hugging
// Face".
//
// Like onboarding's Ollama catalog: parameter sizes per family, one
// quantization each (the catalog's), so the list stays short.

import type { SizedVariant } from "@/lib/modelChoice";
import type { HfVariants } from "@/types";

export interface BuiltinVariant extends SizedVariant {
  /** Lemonade's catalog name, which the model is downloaded and listed by. */
  tag: string;
  /** What the row shows, e.g. "4B" or "35B (MoE)". */
  label: string;
  /** The download, in decimal GB as the catalog states it. */
  catalogGb: number;
}

export interface BuiltinFamily {
  family: string;
  variants: BuiltinVariant[];
}

const BYTES_PER_GIB = 1024 ** 3;

/** One variant: `sizeGb` (what the sizing helpers take, in GiB like the
 *  host figures they compare it with) from the catalog's decimal GB. */
function v(tag: string, label: string, catalogGb: number, extra: Partial<SizedVariant> = {}): BuiltinVariant {
  return { tag, label, catalogGb, sizeGb: (catalogGb * 1e9) / BYTES_PER_GIB, ...extra };
}

export const BUILTIN_CATALOG: BuiltinFamily[] = [
  {
    family: "Qwen 3.5",
    // Reasons by default without a `reasoning` label (like Gemma 4 and
    // Qwen 3.6): its Thinking switch comes from its chat template. The 4B is
    // the MTP build: the same model, which also guesses its next words and
    // checks them, 16-42% faster at prose and twice as fast at rewrites.
    variants: [
      v("Qwen3.5-0.8B-GGUF", "0.8B", 0.764),
      v("Qwen3.5-2B-GGUF", "2B", 2.01),
      v("Qwen3.5-4B-MTP-GGUF", "4B", 3.66),
      v("Qwen3.5-9B-GGUF", "9B", 6.88),
      v("Qwen3.5-27B-GGUF", "27B", 18.5),
      v("Qwen3.5-35B-A3B-GGUF", "35B (MoE)", 23.1, { moe: true }),
    ],
  },
  {
    family: "Gemma 4",
    // The E-variants keep their per-layer embeddings in system RAM, so the
    // GPU holds far less than the download: the on-accelerator estimates
    // onboarding's Ollama catalog uses (~2.5 and ~5 GB), not measured here.
    variants: [
      v("Gemma-4-E2B-it-GGUF", "E2B", 4.09, { residentGb: 2.5 }),
      v("Gemma-4-E4B-it-GGUF", "E4B", 5.97, { residentGb: 5 }),
      v("Gemma-4-12B-it-GGUF", "12B", 7.29),
      v("Gemma-4-26B-A4B-it-GGUF", "26B (MoE)", 18.1, { moe: true }),
      v("Gemma-4-31B-it-GGUF", "31B", 19.5),
    ],
  },
  {
    family: "Qwen 3.6",
    variants: [
      v("Qwen3.6-27B-GGUF", "27B", 18.5),
      v("Qwen3.6-35B-A3B-GGUF", "35B (MoE)", 23.3, { moe: true }),
    ],
  },
  {
    family: "Qwen 3.8",
    variants: [v("Qwen3.8-27B-GGUF", "27B", 18.8)],
  },
  {
    family: "Nemotron 3.5 Lightning",
    // 30B of weights, 3B active per token: split across GPU and RAM it stays
    // quick, which the `moe` flag tells the classifier.
    variants: [v("NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF", "30B (MoE)", 25.5, { moe: true })],
  },
  {
    family: "gpt-oss",
    variants: [v("gpt-oss-20b-mxfp4-GGUF", "20B (MoE)", 12.1, { moe: true })],
  },
  {
    family: "Qwen 3",
    // Small reasoning models for machines without much memory.
    variants: [
      v("Qwen3-0.6B-GGUF", "0.6B", 0.38),
      v("Qwen3-1.7B-GGUF", "1.7B", 1.06),
      v("Qwen3-4B-GGUF", "4B", 2.38),
      v("Qwen3-8B-GGUF", "8B", 5.25),
    ],
  },
];

export const BUILTIN_VARIANTS: BuiltinVariant[] = BUILTIN_CATALOG.flatMap((f) => f.variants);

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
