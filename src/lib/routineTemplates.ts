import type { RoutineApprovals, RoutineOutput, RoutineSchedule } from "@/types";

/** A blank a template asks the user to fill (`{{key}}` in its prompt). Keys
 *  are lowercase, so they never collide with the uppercase placeholders
 *  filled at run time (`{{LAST_RUN}}`, `{{CURRENT_DATE}}`). */
export interface RoutineTemplateField {
  key: string;
  label: string;
  placeholder: string;
}

/** Something a template's routine can't do without. */
export type RoutineNeed = "web_search" | "folder" | "mcp";

/** A ready-made routine: it fills the editor, and the user saves it. */
export interface RoutineTemplate {
  id: string;
  name: string;
  /** A key of `AGENT_ICONS`. */
  icon: string;
  description: string;
  prompt: string;
  fields: RoutineTemplateField[];
  schedule: RoutineSchedule;
  output: RoutineOutput;
  approvals: RoutineApprovals;
  needs: RoutineNeed[];
}

const WEEKDAYS = [1, 2, 3, 4, 5];

export const ROUTINE_TEMPLATES: readonly RoutineTemplate[] = [
  {
    id: "morning-briefing",
    name: "Morning briefing",
    icon: "newspaper",
    description: "The day's news on your topics, five bullets with links.",
    prompt:
      "Search the web for news from the last day about: {{topics}}.\n" +
      'Only include items published after {{LAST_RUN}} (if that says "never", use the last 24 hours).\n' +
      "Give me at most five bullets, most important first. For each: one sentence on what happened and why it matters, then the link.\n" +
      "If nothing new and notable happened, say so in one line instead of padding the list.",
    fields: [{ key: "topics", label: "Topics", placeholder: "local AI, open-source models, Rust" }],
    schedule: { kind: "times", times: ["08:00"], days: WEEKDAYS },
    output: "new_chat",
    approvals: "skip",
    needs: ["web_search"],
  },
  {
    id: "research-tracker",
    name: "Research tracker",
    icon: "microscope",
    description: "New papers, posts and releases on a topic, grouped and ranked.",
    prompt:
      "Search the web for new papers, posts and releases about {{topic}} from the past week (since {{LAST_RUN}} when that's a date).\n" +
      "Group what you find into Papers, Releases and Discussion. Rank each group by how significant it is, with one line per item and its link.\n" +
      "End with two or three sentences on the overall direction. Skip anything you can't link to.",
    fields: [{ key: "topic", label: "Topic", placeholder: "small language models" }],
    schedule: { kind: "times", times: ["09:00"], days: [1] },
    output: "new_chat",
    approvals: "skip",
    needs: ["web_search"],
  },
  {
    id: "page-watch",
    name: "Page watch",
    icon: "globe",
    description: "Reads a page and tells you what changed since the last run.",
    prompt:
      "Open {{url}} with fetch_page and read it.\n" +
      "Compare it with what you reported the last time in this chat. If nothing material changed, reply with just: No change.\n" +
      "Otherwise list what changed in a few bullets, newest first, quoting the exact new text where it matters.",
    fields: [{ key: "url", label: "Page", placeholder: "https://example.com/changelog" }],
    schedule: { kind: "interval", minutes: 360 },
    output: "same_chat",
    approvals: "skip",
    needs: ["web_search"],
  },
  {
    id: "todo-sweep",
    name: "Project TODO sweep",
    icon: "list-checks",
    description: "Finds TODO and FIXME notes in a project folder and sorts them.",
    prompt:
      "Search this project's folder for TODO, FIXME and HACK comments.\n" +
      "Group them by area of the project, and within each area put the most urgent first. Give each its file and line, and a few words on what it asks for.\n" +
      "Finish with the three you'd tackle first and why. Don't change any files.",
    fields: [],
    schedule: { kind: "times", times: ["09:00"], days: [1] },
    output: "new_chat",
    approvals: "skip",
    needs: ["folder"],
  },
  {
    id: "language-practice",
    name: "Language practice",
    icon: "languages",
    description: "Five words or phrases a day, never the same twice.",
    prompt:
      "Teach me five useful {{language}} words or short phrases for a {{level}} learner.\n" +
      "For each: the word, how it's pronounced, what it means, and one example sentence with a translation.\n" +
      "Don't repeat anything from earlier in this chat. End with a one-line quiz on the previous words, if there were any.",
    fields: [
      { key: "language", label: "Language", placeholder: "Spanish" },
      { key: "level", label: "Level", placeholder: "beginner" },
    ],
    schedule: { kind: "times", times: ["12:00"], days: [] },
    output: "same_chat",
    approvals: "skip",
    needs: [],
  },
  {
    id: "weekly-reflection",
    name: "Weekly reflection",
    icon: "lightbulb",
    description: "Three questions about your week, to answer when you open it.",
    prompt:
      "It's the end of my week. Ask me three short questions that help me reflect: what went well, what got in the way, and what I want to change next week.\n" +
      "Ask them as a numbered list and wait for my answers before saying anything else.",
    fields: [],
    schedule: { kind: "times", times: ["17:00"], days: [5] },
    output: "new_chat",
    approvals: "skip",
    needs: [],
  },
  {
    id: "inbox-triage",
    name: "Inbox triage",
    icon: "mail",
    description: "Reads new mail through an MCP server and lists what needs you.",
    prompt:
      'Use my mail tools to read the messages that arrived since {{LAST_RUN}} (or in the last day if that says "never").\n' +
      "List the ones that need a reply from me, most urgent first: who it's from, what they want, and by when if they say.\n" +
      "Then list anything I should simply know about, one line each. Don't send, move or delete anything.",
    fields: [],
    schedule: { kind: "times", times: ["09:00"], days: WEEKDAYS },
    output: "new_chat",
    // A mail server's read tools are often not on its allow-list yet: a
    // card to answer beats a run that skipped everything.
    approvals: "wait",
    needs: ["mcp"],
  },
  {
    id: "blank",
    name: "Blank routine",
    icon: "calendar-clock",
    description: "Start from nothing: your own prompt and schedule.",
    prompt: "",
    fields: [],
    schedule: { kind: "times", times: ["09:00"], days: [] },
    output: "new_chat",
    approvals: "skip",
    needs: [],
  },
];

export function findTemplate(id: string | null | undefined): RoutineTemplate | null {
  return ROUTINE_TEMPLATES.find((t) => t.id === id) ?? null;
}

/** `prompt` with each field's `{{key}}` replaced by its value. Run-time
 *  placeholders (`{{LAST_RUN}}`, `{{CURRENT_DATE}}`, …) are left for the
 *  run to fill. */
export function fillTemplate(prompt: string, fields: readonly RoutineTemplateField[], values: Record<string, string>): string {
  return fields.reduce((text, f) => text.split(`{{${f.key}}}`).join((values[f.key] ?? "").trim()), prompt);
}

/** The fields still empty, by label. */
export function missingFields(fields: readonly RoutineTemplateField[], values: Record<string, string>): string[] {
  return fields.filter((f) => !(values[f.key] ?? "").trim()).map((f) => f.label);
}

/** What a template needs that isn't set up: web search switched off, the
 *  workspace file tools off, or no MCP server. */
export function unmetNeeds(
  needs: readonly RoutineNeed[],
  setup: { webSearch: boolean; workspaceTools: boolean; mcpServers: number },
): RoutineNeed[] {
  return needs.filter((n) =>
    n === "web_search" ? !setup.webSearch : n === "folder" ? !setup.workspaceTools : setup.mcpServers === 0,
  );
}

/** How a need reads on a template's card: met, and not set up yet. */
export const NEED_LABELS: Record<RoutineNeed, { met: string; missing: string }> = {
  web_search: { met: "Web search", missing: "Needs web search" },
  folder: { met: "Project folder", missing: "Needs a project folder" },
  mcp: { met: "MCP server", missing: "Needs an MCP server" },
};
