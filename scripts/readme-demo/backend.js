// Scripted demo backend for the README recording: settings, a model, two
// saved agents, and a reply script per scene. Inlined as a classic script in
// <head>, before the app's modules, by vite.config.mjs. A scene's reply is
// picked from the last user message (sceneOf), so record.mjs and the replies
// here change together.
(function () {
  "use strict";

  // Deterministic jitter, so two recordings come out the same.
  let seed = 20261217;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const jitter = (min, max) => min + rand() * (max - min);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Greeting per scene; record.mjs sets window.__demoScene before each New chat.
  const GREETINGS = [3, 0, 4, 1, 2]; // indexes into App.tsx's HERO_GREETINGS
  window.__demoScene = 0;
  window.__demoGreeting = () => GREETINGS[window.__demoScene % GREETINGS.length];

  const NOW = Date.UTC(2026, 11, 17, 9, 30);
  const AGENTS = [
    {
      id: "agent-researcher",
      name: "Researcher",
      icon: "microscope",
      instructions: "You research questions carefully, plan the work, and have claims checked before you answer.",
      provider: null,
      model: null,
      params_json: null,
      tools_json: JSON.stringify(["builtin:fetch_url", "agent:agent-fact-checker"]),
      max_rounds: 10,
      description: "Plans the work, gathers facts and has them checked before answering.",
      delegatable: false,
      tone_id: null,
      starters_json: JSON.stringify([
        "Compare two tools for a job",
        "Check a claim for me",
        "What's the latest on…",
      ]),
      workspace_root: null,
      memory: false,
      skills_json: null,
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: "agent-fact-checker",
      name: "Fact-checker",
      icon: "shield",
      instructions: "Check each claim you are given and say which hold up.",
      provider: null,
      model: null,
      params_json: null,
      tools_json: JSON.stringify(["builtin:fetch_url"]),
      max_rounds: 6,
      description: "Checks claims against sources and reports which hold up.",
      delegatable: true,
      tone_id: null,
      starters_json: null,
      workspace_root: null,
      memory: false,
      skills_json: null,
      created_at: NOW,
      updated_at: NOW,
    },
  ];

  const SETTINGS = {
    onboarding_completed: "true",
    default_provider: "builtin",
    default_model: "Qwen3.5-9B-GGUF",
    calculate_tool_enabled: "true",
    plan_checklist_enabled: "true",
    delegate_enabled: "true",
  };

  // ----- replies -----------------------------------------------------------

  const REPLIES = {
    concept:
      "A **context window** is everything a model can see at once: the system prompt, your messages and its own replies, all counted in tokens.\n\n" +
      "Say a model has a 16K window and your chat grows to 17K tokens. The oldest 1K no longer fit, so the model simply stops seeing them.\n\n" +
      "That is why long chats drift, and why summarising older turns keeps the important parts in view.",
    calc:
      "Here is the split:\n\n" +
      "- **18%** comes to €441.00\n" +
      "- **82%** comes to €2,009.00\n\n" +
      "Together that is the full €2,450.00.",
    code:
      "Here is a small, dependency-free version:\n\n" +
      "```ts\n" +
      "export function slugify(title: string): string {\n" +
      "  return title\n" +
      '    .normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "") // drop accents\n' +
      "    .toLowerCase()\n" +
      '    .replace(/[^a-z0-9]+/g, "-") // anything else becomes a dash\n' +
      '    .replace(/^-+|-+$/g, ""); // no dashes at the ends\n' +
      "}\n" +
      "```",
    pdf:
      "- **Launch moves to 14 November** to leave room for a beta.\n" +
      "- **Two hires approved:** a designer and a Rust engineer.\n" +
      "- **Support tickets fell 18%** after the docs refresh.\n" +
      "- **Risk:** the payments contract renews in December.\n" +
      "- **Next:** owners confirm their dates by Friday.",
    agent:
      "| | SQLite | DuckDB |\n" +
      "|---|---|---|\n" +
      "| Stores data by | Row | Column |\n" +
      "| Fast at | Lookups and small writes | Scans and aggregates |\n" +
      "| Library size | Under 1 MB | Tens of MB |\n\n" +
      "**Pick DuckDB** for the dashboards' big aggregates, and keep SQLite for app state. Fact-checker confirmed all three rows.",
  };

  const PLAN = ["Outline the comparison", "Fact-check the key claims", "Write the recommendation"];
  const plan = (doneCount) =>
    PLAN.map((step, i) => ({
      step,
      status: i < doneCount ? "completed" : i === doneCount ? "in_progress" : "pending",
    }));

  const FACT_CHECK_LIVE =
    "SQLite stores each table as rows in a B-tree: holds up.\n" +
    "DuckDB stores columns in compressed row groups: holds up.\n" +
    "SQLite's library is under 1 MB; DuckDB's is tens of MB: holds up.";

  // Text in pieces of one word with its leading space, like a model's tokens.
  // A table row arrives whole, so no half-built table shows as raw pipes.
  const pieces = (text) => text.match(/\n?\|[^\n]*|\s*\S+|\s+/g) || [];

  async function streamText(emit, text, min = 16, max = 46) {
    let n = 0;
    for (const p of pieces(text)) {
      emit({ kind: "token", delta: p });
      const row = p.trimStart().startsWith("|");
      n += row ? p.split("|").length : 1;
      await wait(row ? jitter(140, 190) : jitter(min, max));
    }
    return n;
  }

  function sceneOf(request) {
    const users = (request.messages || []).filter((m) => m.role === "user");
    const last = users[users.length - 1];
    const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
    if (/context window/i.test(text)) return "concept";
    if (/invoice/i.test(text)) return "calc";
    if (/slug/i.test(text)) return "code";
    if (/SQLite/i.test(text)) return "agent";
    if (/bullet/i.test(text)) return "pdf";
    return "concept";
  }

  async function run(request, emit, isCancelled) {
    const scene = sceneOf(request);
    let words = 0;
    await wait(650);
    if (isCancelled()) return;

    if (scene === "calc") {
      emit({
        kind: "tool_call",
        id: "call_0_0",
        server_id: "__builtin__",
        server_name: "Built-in",
        tool: "calculate",
        tool_name: "calculate",
        arguments: { expression: "2450 * 0.18" },
      });
      await wait(1100);
      emit({ kind: "tool_result", id: "call_0_0", content: "441", is_error: false });
      await wait(350);
    }

    if (scene === "agent") {
      emit({ kind: "plan", steps: plan(0) });
      await wait(900);
      emit({ kind: "plan", steps: plan(1) });
      await wait(300);
      emit({
        kind: "tool_call",
        id: "call_1_0",
        server_id: "__builtin__",
        server_name: "Built-in",
        tool: "delegate",
        tool_name: "delegate",
        arguments: {
          agent: "Fact-checker",
          task: "Check these claims: SQLite stores rows, DuckDB stores columns; SQLite's library is under 1 MB and DuckDB's tens of MB.",
        },
      });
      await wait(400);
      for (const p of pieces(FACT_CHECK_LIVE)) {
        emit({ kind: "sub_text", id: "call_1_0", delta: p, thinking: false });
        await wait(jitter(28, 60));
      }
      await wait(500);
      emit({
        kind: "tool_result",
        id: "call_1_0",
        content: "All three claims hold up.",
        is_error: false,
      });
      emit({ kind: "plan", steps: plan(2) });
      await wait(450);
    }

    const textStart = Date.now();
    words += await streamText(emit, REPLIES[scene]);

    if (scene === "agent") emit({ kind: "plan", steps: plan(3) });
    const elapsed = Date.now() - textStart;
    const tokens = Math.round(words * 1.35);
    emit({
      kind: "metrics",
      tokens,
      elapsed_ms: elapsed,
      tokens_per_second: tokens / Math.max(elapsed / 1000, 0.1),
    });
    emit({ kind: "done" });
  }

  window.__demo = {
    getSettings: async () => ({ ...SETTINGS }),
    systemInfo: async () => ({
      total_ram_bytes: 32 * 2 ** 30,
      available_ram_bytes: 20 * 2 ** 30,
      free_disk_bytes: 200 * 2 ** 30,
      vram_bytes: 8 * 2 ** 30,
      gpu_name: "GPU",
    }),
    // One connection, the built-in engine (its row as the engine install
    // adds it), running and serving one model.
    providersList: async () => [
      {
        id: "builtin", kind: "builtin", preset: null, name: "Built-in", base_url: "",
        enabled: true, sort_order: -1, options_json: null, created_at: NOW, updated_at: NOW,
      },
    ],
    engineStatus: async () => ({
      state: "ready",
      port: 13305,
      version: "2026.51.5",
      pinned_version: "2026.51.5",
      update_available: false,
      backend: "cuda",
    }),
    providerModels: async (id) =>
      id === "builtin"
        ? [
            {
              id: "Qwen3.5-9B-GGUF",
              label: "Qwen3.5-9B-GGUF",
              provider: "builtin",
              family: null,
              size: 6.88 * 2 ** 30,
              capabilities: ["thinking", "tools", "vision"],
              context_max: 262144,
            },
          ]
        : [],
    modelDetails: async () => ({
      modelfile: null,
      parameters: null,
      template: null,
      system: null,
      license: null,
      details: { family: "qwen35", parameter_size: "9B", quantization_level: "Q4_K_M" },
      model_info: { "qwen35.context_length": 262144 },
      capabilities: ["completion", "tools", "vision", "thinking"],
    }),
    listAgents: async () => AGENTS.map((a) => ({ ...a })),
    startChatStream: async (request, onEvent) => {
      let cancelled = false;
      const emit = (ev) => {
        if (!cancelled) onEvent(ev);
      };
      void run(request, emit, () => cancelled);
      return {
        streamId: request.stream_id,
        stop: async () => {
          cancelled = true;
          onEvent({ kind: "cancelled" });
        },
        unlisten: () => undefined,
      };
    },
  };
})();
