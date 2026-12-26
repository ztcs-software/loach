import { CHAT_LABELS } from "@/lib/labels";
import { TONES } from "@/lib/tones";
import type { CommandSpec } from "./types";

// Canonical list of slash commands. The dispatcher reads `name` to route to a
// handler in `./dispatch.ts`; the palette reads `description` / `usage` /
// `subcommands` to render hints; the `/help` dialog reads `group` to render
// scannable sections. Keep this list ordered the way it should appear in the
// palette — there's no separate sort layer. An entry with neither `usage` nor
// `subcommands` takes no argument: the dispatcher refuses one.
export const COMMANDS: readonly CommandSpec[] = [
  // ----- chat session control -----
  {
    name: "new",
    description: "Start a new chat",
    group: "Chat",
  },
  {
    name: "clear",
    description: "Delete all messages in the current chat",
    group: "Chat",
  },
  {
    name: "rename",
    description: "Rename the current chat",
    usage: "<title>",
    group: "Chat",
  },
  {
    name: "pin",
    description: "Pin or unpin the current chat",
    group: "Chat",
  },
  {
    name: "label",
    description: "Colour-label the current chat",
    usage: "<color|clear>",
    subcommands: [...CHAT_LABELS.map((l) => l.id), "clear"],
    group: "Chat",
  },
  {
    name: "folder",
    description: "Move the current chat into a folder, creating it if needed",
    usage: "<name|none>",
    subcommands: ["none"],
    group: "Chat",
  },
  {
    name: "archive",
    description: "Archive the current chat",
    group: "Chat",
  },
  {
    name: "delete",
    description: "Delete the current chat",
    group: "Chat",
  },
  {
    name: "fork",
    description: "Fork this chat into a new copy",
    group: "Chat",
  },
  {
    name: "regenerate",
    description: "Re-stream the last assistant reply",
    group: "Chat",
  },
  {
    name: "stop",
    description: "Stop the reply running (or queued) in this chat",
    group: "Chat",
  },
  {
    name: "copy",
    description: "Copy the last (or Nth-latest) assistant reply",
    usage: "[N]",
    group: "Chat",
  },
  {
    name: "find",
    description: "Find text in the current chat",
    usage: "[text]",
    group: "Chat",
  },
  {
    name: "export",
    description: "Export this chat's context",
    group: "Chat",
  },
  {
    name: "import",
    description: "Import context into this chat",
    group: "Chat",
  },
  {
    name: "stats",
    description: "Show token / speed metrics for this chat",
    group: "Chat",
  },
  {
    name: "compact",
    description: "Summarize older messages to free context",
    group: "Chat",
  },
  {
    name: "private",
    description: "Open a Private Chat (no persistence)",
    group: "Chat",
  },

  // ----- model & agent -----
  {
    name: "model",
    description: "Switch model for this chat",
    usage: "[name]",
    group: "Model & agent",
  },
  {
    // Agent names come from the composer's `ArgSources`.
    name: "agent",
    description: "Run this chat as an agent",
    usage: "[name]",
    subcommands: ["none"],
    group: "Model & agent",
  },
  {
    name: "delegate",
    description: "Hand a task to one of your sub-agents; the chat's model replies with its answer",
    usage: "<agent> <task>",
    group: "Model & agent",
  },
  {
    name: "tone",
    description: "Set the response tone for this chat",
    usage: "[name]",
    subcommands: TONES.map((t) => t.id),
    group: "Model & agent",
  },
  {
    name: "set",
    description: "Set a generation parameter for this chat",
    usage: "<param> <value>|reset",
    subcommands: [
      "temperature",
      "top_p",
      "top_k",
      "min_p",
      "num_ctx",
      "max_tokens",
      "repeat_penalty",
      "frequency_penalty",
      "presence_penalty",
      "num_gpu",
      "seed",
      "reset",
    ],
    group: "Model & agent",
  },
  {
    name: "unload",
    description: "Unload this chat's model from memory (built-in engine, Ollama)",
    group: "Model & agent",
  },

  // ----- listings -----
  {
    name: "list",
    description: "List models, agents, Spaces, snippets, MCP servers…",
    subcommands: [
      "models",
      "agents",
      "spaces",
      "snippets",
      "mcp",
      "providers",
      "memories",
    ],
    group: "Listings",
  },

  // ----- per-chat instructions & snippets -----
  {
    name: "instructions",
    description: "Set or clear per-chat instructions",
    usage: "[text|clear]",
    subcommands: ["clear"],
    group: "Prompts",
  },
  {
    name: "snippet",
    description: "Expand a saved snippet into the composer",
    usage: "<name>",
    group: "Prompts",
  },

  // ----- memory & spaces -----
  {
    name: "remember",
    description: "Save a fact to the active Space's memory, or to global memory outside a Space",
    usage: "<fact>",
    group: "Memory & Spaces",
  },
  {
    name: "forget",
    description: "Remove a memory by id or content match",
    usage: "<id|query>",
    group: "Memory & Spaces",
  },
  {
    name: "space",
    description: "Switch the active Space",
    usage: "<name>",
    group: "Memory & Spaces",
  },

  // ----- tools & web -----
  {
    name: "tools",
    description: "List tools exposed by enabled MCP servers",
    group: "Tools & web",
  },
  {
    name: "web-fetch",
    description: "Toggle URL fetching for prompts",
    usage: "on|off",
    subcommands: ["on", "off"],
    group: "Tools & web",
  },
  {
    name: "fetch",
    description: "Fetch a URL and show its content",
    usage: "<url>",
    group: "Tools & web",
  },
  {
    name: "skill",
    description: "Load a skill into this chat, or list skills",
    usage: "[name]",
    group: "Tools & web",
  },
  {
    name: "thinking",
    description: "Toggle the model's reasoning step (built-in engine, Ollama)",
    usage: "on|off",
    subcommands: ["on", "off"],
    group: "Tools & web",
  },

  // ----- app surfaces -----
  {
    name: "routine",
    description: "Open Routines, start a new one, run one now, or pause them all",
    usage: "[new|run <name>|pause|resume]",
    subcommands: ["new", "run", "pause", "resume"],
    group: "App",
  },
  {
    name: "settings",
    description: "Open Settings",
    usage: "[tab]",
    group: "App",
  },
  {
    name: "theme",
    description: "Switch the colour theme",
    usage: "light|dark|system",
    subcommands: ["light", "dark", "system"],
    group: "App",
  },
  {
    name: "lock",
    description: "Lock Loach now",
    group: "App",
  },
  {
    name: "help",
    description: "Show this command reference",
    group: "App",
  },
];
