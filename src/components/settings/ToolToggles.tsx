//! Settings -> Tools: the catalogue of built-in tool switches, as data.

import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import type { Settings } from "@/types";
import { ArrowDownAZ, Binary, Bot, Braces, Calculator, CalendarClock, ChevronDown, ChevronRight, Dices, Diff, FileText, Fingerprint, FolderOpen, Globe, Hash, KeyRound, LibraryBig, ListChecks, MessageCircleQuestion, MessagesSquare, Network, Regex, Ruler, Search, Table2, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsCard, SettingsRow, SwitchRow } from "./shared";
import { useConfirm } from "@/components/ConfirmDialog";
import { openExternal, webSearchClearKey, webSearchKeyStatus, webSearchSetKey } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";

/** Keys of `Settings` whose value is a boolean — the ones a Switch can drive. */
type BooleanSettingKey = {
  [K in keyof Settings]: Settings[K] extends boolean ? K : never;
}[keyof Settings];

/** Every entry in Settings → Tools. These rows are pure data — an icon, a
 *  title, some copy, and the boolean setting they drive — so they're listed
 *  here and rendered by {@link ToolToggleRow} rather than repeated as
 *  seventeen near-identical JSX blocks. Order is the order shown. */
export const TOOL_TOGGLES: {
  key: BooleanSettingKey;
  icon: LucideIcon;
  title: string;
  /** One line, for Settings and onboarding's tools step. */
  description: string;
  /** The rest, as Settings' hover text. */
  details?: string;
}[] = [
  {
    key: "web_fetch_enabled",
    icon: Globe,
    title: "Read links in messages",
    description: "Fetch pages linked in your message for the model to read.",
    details: "Up to 5 links per message, 5 MB and 30 seconds each. Private network addresses are blocked.",
  },
  {
    key: "calculate_tool_enabled",
    icon: Calculator,
    title: "Calculator",
    description: "Exact math instead of guessed arithmetic.",
    details: "Local models often get multi-step arithmetic wrong.",
  },
  {
    key: "datetime_tool_enabled",
    icon: CalendarClock,
    title: "Date & time",
    description: "Date math, time zones and business days.",
    details: "Daylight saving included, for questions like “47 business days from today”. Models often pick the wrong weekday or miscount.",
  },
  {
    key: "count_tool_enabled",
    icon: Hash,
    title: "Count",
    description: "Exact character, word and line counts.",
    details: "Also how often something appears. Fixes the “how many r's in strawberry” kind of mistake.",
  },
  {
    key: "hash_tool_enabled",
    icon: Fingerprint,
    title: "Hash",
    description: "Real SHA-2 hashes instead of made-up ones.",
    details: "SHA-224, SHA-256, SHA-384 and SHA-512. Without it, models make up hashes that look right but aren't.",
  },
  {
    key: "uuid_tool_enabled",
    icon: KeyRound,
    title: "UUID",
    description: "Real v4 and v7 UUIDs.",
    details: "v4 is random, v7 time-ordered, up to 100 at a time. Made-up ones can repeat.",
  },
  {
    key: "base64_tool_enabled",
    icon: Binary,
    title: "Encode & decode",
    description: "Base64, URL, HTML, hex and code points.",
    details: "Both ways. Also shows invisible characters hiding in a text.",
  },
  {
    key: "json_tool_enabled",
    icon: Braces,
    title: "JSON",
    description: "Check, format and pull values out of JSON.",
    details: "Catches almost-valid JSON, like trailing commas or curly quotes.",
  },
  {
    key: "unit_convert_tool_enabled",
    icon: Ruler,
    title: "Unit conversion",
    description: "Exact conversions, from km and miles to parsecs.",
    details: "Length, weight, temperature, volume, area, speed, time, energy and pressure.",
  },
  {
    key: "diff_text_tool_enabled",
    icon: Diff,
    title: "Text diff",
    description: "Exact differences by line, word or character.",
    details: "Models tend to miss small changes in long text.",
  },
  {
    key: "sort_tool_enabled",
    icon: ArrowDownAZ,
    title: "Sort",
    description: "Alphabetical, natural and numeric sorting.",
    details: "Natural puts file2 before file10. Can also reverse, drop duplicates and ignore case.",
  },
  {
    key: "ip_tool_enabled",
    icon: Network,
    title: "IP / CIDR",
    description: "Address ranges and subnet details.",
    details: "Checks whether an address is in a range, like 10.0.5.7 in 10.0.0.0/16, and works out details such as the first and last usable address. IPv4 and IPv6.",
  },
  {
    key: "regex_tool_enabled",
    icon: Regex,
    title: "Regex",
    description: "Test, extract, replace and split.",
    details: "Models often misjudge what a pattern matches.",
  },
  {
    key: "table_tool_enabled",
    icon: Table2,
    title: "Tables",
    description: "Filter, group, sort and total tables.",
    details: "CSV, TSV and Markdown, in the chat or in a file in its folder, with medians and percentiles.",
  },
  {
    key: "random_tool_enabled",
    icon: Dices,
    title: "Random",
    description: "Numbers, dice, shuffles, picks and passwords.",
    details: "Truly random. Left to themselves, models keep choosing the same few.",
  },
  {
    key: "pdf_tool_enabled",
    icon: FileText,
    title: "PDF",
    description: "Make PDFs you can download from the reply.",
    details: "Latin-script text only, no images yet.",
  },
  {
    key: "workspace_tool_enabled",
    icon: FolderOpen,
    title: "Workspace files",
    description: "Read and edit files in a folder you pick; changes ask first.",
    details: "Pick the folder with the + button. The model can't reach anything outside it.",
  },
];

/** Settings → Tools → Run scripts. Not in `TOOL_TOGGLES`: onboarding offers
 *  those as in-process utilities, and its All ON preset would switch this
 *  on with them. Onboarding gives it its own row, outside the presets. */
export const RUN_SCRIPT_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "run_script_enabled",
  icon: Terminal,
  title: "Run scripts",
  description: "Write and run scripts on this computer. Every run asks first; a script can reach any file.",
};

/** Settings → Tools → Search sources. Not in `TOOL_TOGGLES`, whose
 *  onboarding presets are the stateless utilities: this one reads the
 *  chat's Library items and Space files. */
export const SEARCH_SOURCES_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "search_sources_enabled",
  icon: LibraryBig,
  title: "Search sources",
  description: "Search the chat's Library items and Space files.",
  details: "For passages the excerpts sent with your message missed.",
};

/** Settings → Tools → Search chats. Not in `TOOL_TOGGLES` either: it reads
 *  every other chat, which onboarding's presets shouldn't switch on. */
export const SEARCH_CHATS_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "search_chats_enabled",
  icon: MessagesSquare,
  title: "Search chats",
  description: "Look up what was said in your other chats.",
  details: "Archived chats are left out.",
};

/** Settings → Tools → Web search. Not in `TOOL_TOGGLES`, whose onboarding
 *  presets are the in-process utilities: this one sends queries to You.com. */
export const WEB_SEARCH_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "web_search_enabled",
  icon: Search,
  title: "Web search",
  description: "Search the web and read the results. Searches go to You.com.",
  details: "Loach reads the pages itself. A link that isn't from a search or your messages asks first. Never in Private Chat.",
};

const YOU_COM_KEY_URL = "https://you.com/platform";

/** Sub-option of Web search: an optional You.com API key, which lifts the
 *  free tier's daily limit. Left editable while Web search is off, so a key
 *  can be in place before it's switched on. */
export function WebSearchKeyField() {
  const { confirm } = useConfirm();
  const [keySet, setKeySet] = useState(false);
  const [pendingKey, setPendingKey] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    webSearchKeyStatus()
      .then((set) => {
        if (live) setKeySet(set);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const failed = (title: string, e: unknown) =>
    useToastStore.getState().push({ kind: "error", title, body: e instanceof Error ? e.message : String(e) });

  const save = async () => {
    setBusy(true);
    try {
      await webSearchSetKey(pendingKey);
      setPendingKey("");
      setKeySet(true);
    } catch (e) {
      failed("Couldn't save the API key", e);
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    const ok = await confirm({
      title: "Remove the You.com key?",
      body: "Loach can't show it again: you'll need to paste it in again to use it. Searches go back to the free tier.",
      confirmLabel: "Remove key",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await webSearchClearKey();
      setKeySet(false);
    } catch (e) {
      failed("Couldn't remove the API key", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow
      className="pl-10"
      title="You.com API key (optional)"
      htmlFor="web-search-key"
      description={
        <>
          {keySet ? "Searches use your key. " : "Without one, you get 100 free searches a day. "}
          <button
            type="button"
            onClick={() => void openExternal(YOU_COM_KEY_URL)}
            className="text-foreground/65 underline-offset-2 hover:text-foreground hover:underline"
          >
            Create an API key →
          </button>
        </>
      }
    >
      <div className="mt-2.5 flex gap-2">
        <Input
          id="web-search-key"
          type="password"
          placeholder={keySet ? "•••••••• (stored)" : "Paste a key"}
          value={pendingKey}
          onChange={(e) => setPendingKey(e.target.value)}
        />
        <Button disabled={busy || !pendingKey.trim()} onClick={() => void save()}>
          Save
        </Button>
        {keySet && (
          <Button variant="outline" disabled={busy} onClick={() => void clear()}>
            Clear
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}

/** Settings → Tools → Plan checklist. Not in `TOOL_TOGGLES` either: it's on
 *  by default and only ever offered beside other tools, so onboarding's
 *  presets have nothing to say about it. */
export const PLAN_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "plan_checklist_enabled",
  icon: ListChecks,
  title: "Plan checklist",
  description: "Keep a checklist of a multi-step task above the message box.",
  details: "Helps smaller models stay on task.",
};

/** Settings → Tools → Sub-agents. Not in `TOOL_TOGGLES`, like the plan
 *  checklist: on by default, and only offered beside other tools. */
export const DELEGATE_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "delegate_enabled",
  icon: Bot,
  title: "Sub-agents",
  description: "Hand a task to one of your agents and get back only its answer.",
  details: "Only agents with Sub-agent on. Saves context.",
};

/** Settings → Tools → Ask questions. Not in `TOOL_TOGGLES`, like the plan
 *  checklist: on by default, and only offered beside other tools. */
export const ASK_USER_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "ask_user_enabled",
  icon: MessageCircleQuestion,
  title: "Ask questions",
  description: "Ask you something partway through a reply instead of guessing.",
};

const byKey = (...keys: BooleanSettingKey[]) => keys.map((key) => TOOL_TOGGLES.find((t) => t.key === key)!);

/** Settings → Tools, grouped by what the tools are for. The rest are under
 *  {@link ExactAnswers}. */
export const TOOL_GROUPS = [
  { title: "Web", tools: [WEB_SEARCH_TOGGLE, ...byKey("web_fetch_enabled")] },
  {
    title: "Files and chats",
    tools: [
      ...byKey("workspace_tool_enabled", "pdf_tool_enabled"),
      SEARCH_SOURCES_TOGGLE,
      SEARCH_CHATS_TOGGLE,
      RUN_SCRIPT_TOGGLE,
    ],
  },
  { title: "Working through a task", tools: [PLAN_TOGGLE, ASK_USER_TOGGLE, DELEGATE_TOGGLE] },
];

/** The rest of `TOOL_TOGGLES`, so one added there is never left out. */
const EXACT_ANSWER_TOOLS = TOOL_TOGGLES.filter((t) => !TOOL_GROUPS.some((g) => g.tools.includes(t)));

/** Settings → Tools → Exact answers: half the page's switches, for small
 *  tools that are mostly turned on once, so they're folded into one row that
 *  says how many are on and turns them all on or off. */
export function ExactAnswers() {
  const [open, setOpen] = useState(false);
  const onCount = useSettingsStore((s) => EXACT_ANSWER_TOOLS.filter((t) => s[t.key]).length);
  const update = useSettingsStore((s) => s.update);
  const total = EXACT_ANSWER_TOOLS.length;
  const Chevron = open ? ChevronDown : ChevronRight;

  const setAll = (next: boolean) => {
    const settings = useSettingsStore.getState();
    for (const { key } of EXACT_ANSWER_TOOLS) {
      if (settings[key] !== next) void update(key, next);
    }
  };

  return (
    <>
      <div>
        <div className="flex items-center justify-between gap-4">
          <h4 className="min-w-0 text-sm font-semibold text-foreground">
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="flex items-center gap-1.5 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Chevron className="h-4 w-4 shrink-0 text-foreground/60" />
              Exact answers{" "}
              <span className="ml-1 text-xs font-normal tabular-nums text-foreground/55">
                {onCount} of {total} on
              </span>
            </button>
          </h4>
          {/* Neither is pressed while the switches are mixed, as in
              onboarding's presets. */}
          <div
            role="group"
            aria-label="All exact answer tools"
            className="inline-flex shrink-0 gap-1 rounded-full border border-foreground/[0.08] bg-foreground/[0.03] p-0.5"
          >
            {[
              { label: "All off", next: false, active: onCount === 0 },
              { label: "All on", next: true, active: onCount === total },
            ].map((o) => (
              <button
                key={o.label}
                type="button"
                aria-pressed={o.active}
                onClick={() => setAll(o.next)}
                className={cn(
                  "rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  o.active
                    ? "bg-foreground/[0.10] text-foreground"
                    : "text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground/85",
                )}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <p className="mt-1 text-xs text-foreground/55">
          For what models often get wrong, like math, dates and counting. Each
          one that's on takes up a little of the context.
        </p>
      </div>
      {open && (
        <SettingsCard>
          {EXACT_ANSWER_TOOLS.map((tool) => (
            <ToolToggleRow key={tool.key} tool={tool} />
          ))}
        </SettingsCard>
      )}
    </>
  );
}

/** One row in Settings → Tools. Subscribes to just its own boolean so toggling
 *  one tool doesn't re-render the others. `children` are sub-options, as rows
 *  under it. */
export function ToolToggleRow({
  tool,
  children,
}: {
  tool: (typeof TOOL_TOGGLES)[number];
  children?: React.ReactNode;
}) {
  const enabled = useSettingsStore((s) => s[tool.key]);
  const update = useSettingsStore((s) => s.update);
  return (
    <>
      <SwitchRow
        id={`setting-${tool.key}`}
        icon={tool.icon}
        title={tool.title}
        description={tool.description}
        details={tool.details}
        checked={enabled}
        onCheckedChange={(next) => void update(tool.key, next)}
      />
      {children}
    </>
  );
}

/** Sub-option of Workspace files: whether a folder without a LOACHFILE.md
 *  borrows the CLAUDE.md or AGENTS.md it keeps for another coding agent.
 *  Not in `TOOL_TOGGLES`, which onboarding also offers as tools. Left
 *  switchable while Workspace files is off, since picking a folder turns
 *  that on. */
export function InstructionsFallbackToggle() {
  const enabled = useSettingsStore((s) => s.workspace_instructions_fallback);
  const update = useSettingsStore((s) => s.update);
  return (
    <SwitchRow
      id="setting-instructions-fallback"
      className="pl-10"
      title="Use CLAUDE.md or AGENTS.md"
      description={
        <>
          As its instructions, when the folder has no <span className="font-mono">LOACHFILE.md</span>.
        </>
      }
      checked={enabled}
      onCheckedChange={(next) => void update("workspace_instructions_fallback", next)}
    />
  );
}
