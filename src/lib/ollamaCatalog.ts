// Ollama's recommended models: the families of `builtinCatalog.ts`, by the
// tags of ollama.com/library. Sizes are what each tag's manifest adds up to
// (registry.ollama.ai, 2026-12-28), in decimal GB, and quantizations its
// config's `file_type`: Ollama's own builds, not the built-in engine's files,
// though some of both are Q4_K_M.
//
// Parameter sizes only: a family's quantization and format tags (q4_K_M, q8_0,
// bf16, mlx, …) are left out, or the list would be a wall of near-identical
// rows. Any of them can be downloaded by its tag.

import type { CatalogFamily, CatalogModel } from "@/lib/builtinCatalog";

function m(tag: string, label: string, sizeGb: number, quant = "Q4_K_M"): CatalogModel {
  return { tag, label, sizeGb, url: `https://ollama.com/library/${tag.split(":")[0]}`, quant };
}

export const OLLAMA_CATALOG: CatalogFamily[] = [
  { family: "Qwen 4", models: [m("qwen4:35b-a3b", "35B", 37)] },
  { family: "Qwen 3.8", models: [m("qwen3.8:27b", "27B", 17.7)] },
  { family: "Qwen 3.6", models: [m("qwen3.6:27b", "27B", 17.8), m("qwen3.6:35b", "35B", 22.6)] },
  {
    family: "Qwen 3.5",
    models: [
      m("qwen3.5:0.8b", "0.8B", 1.32, "Q8_0"),
      m("qwen3.5:2b", "2B", 2.68, "Q8_0"),
      m("qwen3.5:4b", "4B", 3.32),
      m("qwen3.5:9b", "9B", 6.55),
      m("qwen3.5:27b", "27B", 17.5),
      m("qwen3.5:35b", "35B", 22.1),
    ],
  },
  {
    family: "Gemma 4",
    models: [
      m("gemma4:e2b", "E2B", 4.59),
      m("gemma4:e4b", "E4B", 6.58),
      m("gemma4:12b", "12B", 8.02),
      m("gemma4:26b", "26B", 18.7),
      m("gemma4:31b", "31B", 20.4),
    ],
  },
  {
    family: "Ornith 1.5",
    models: [m("ornith-1.5:9b", "9B", 6.55), m("ornith-1.5:35b", "35B", 22.6)],
  },
  {
    family: "Nemotron 3.5",
    models: [
      m("nemotron-3.5-bolt:e2b", "Bolt E2B", 4.09),
      m("nemotron-3.5-bolt:e4b", "Bolt E4B", 7.91),
      // The only build of it in the library.
      m("nemotron-3.5-bolt:74b-a9b", "Bolt 74B", 24.8, "IQ2_XXS"),
      m("nemotron-3.5-lightning:30b", "Lightning 30B", 25.4),
    ],
  },
];
