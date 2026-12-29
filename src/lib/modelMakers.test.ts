import { expect, it } from "vitest";
import { modelMaker } from "./modelMakers";

it.each([
  // One made from another's is its own maker's.
  ["DeepSeek-Qwen3-8B-GGUF", "DeepSeek"],
  ["deepseek-r1:8b-llama-distill-q4_K_M", "DeepSeek"],
  ["nvidia/llama-3.1-nemotron-70b-instruct", "NVIDIA"],
  ["llama-3.1-nemotron-nano", "NVIDIA"],
  ["Cogito-v2-llama-109B-MoE-GGUF", "Deep Cogito"],
  // Each way a name comes: a family, a catalog name, a tag, a repo, an API id.
  ["Qwen 3.5", "Alibaba"],
  ["Gemma-4-E4B-it-GGUF", "Google"],
  ["nemotron-3.5-bolt:e4b", "NVIDIA"],
  ["hf.co/unsloth/Llama-3.2-1B-Instruct-GGUF:Q4_K_M", "Meta"],
  ["Muse-Glimmer-30B-GGUF", "Meta"],
  ["gpt-oss-20b-GGUF", "OpenAI"],
  ["o3-mini", "OpenAI"],
  ["Devstral-Small-2507-GGUF", "Mistral AI"],
  ["phi4:14b", "Microsoft"],
  ["openrouter/auto", "OpenRouter"],
  ["Ornith 1.5", "Ornith Team"],
  // Somebody else's, whatever it's made from; and names nothing is known of.
  ["dolphin-llama3:8b", undefined],
  ["cognitivecomputations/dolphin-mistral-24b", undefined],
  ["my-gemma", undefined],
  ["dolphin3:8b", undefined],
])("%s is by %s", (name, maker) => {
  expect(modelMaker(name)?.name).toBe(maker);
});
