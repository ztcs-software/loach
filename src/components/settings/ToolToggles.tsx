//! Settings -> Tools: the catalogue of built-in tool switches.
//!
//! These seventeen rows are pure data, so they live as an array rendered by one
//! small component rather than as seventeen near-identical JSX blocks (which is
//! what they were, at roughly 400 lines).

import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import type { Settings } from "@/types";
import { ArrowDownAZ, Binary, Bot, Braces, Calculator, CalendarClock, ChevronDown, ChevronRight, Dices, Diff, FileText, Fingerprint, FolderOpen, Globe, Hash, KeyRound, LibraryBig, ListChecks, MessageCircleQuestion, MessagesSquare, Network, Regex, Ruler, Search, Table2, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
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
  /** One-line summary for compact surfaces (the onboarding tools step).
   *  `description` below stays the full Settings copy. */
  blurb: string;
  description: React.ReactNode;
}[] = [
  {
    key: "web_fetch_enabled",
    icon: Globe,
    title: "Web fetch",
    blurb: "Read pages from URLs in your message",
    description: (
      <>
        When your message has a link in it, Loach downloads the page and adds
        its text to your message so the model can read it. Up to 5 links per
        message, 5&nbsp;MB and 30&nbsp;seconds each. Private network
        addresses are blocked.
      </>
    ),
  },
  {
    key: "calculate_tool_enabled",
    icon: Calculator,
    title: "Calculator",
    blurb: "Exact math instead of guessed arithmetic",
    description: (
      <>
        Lets the model do math exactly instead of guessing. Local models often
        get multi-step arithmetic wrong.
      </>
    ),
  },
  {
    key: "datetime_tool_enabled",
    icon: CalendarClock,
    title: "Date & time",
    blurb: "Date maths, timezones, business days",
    description: (
      <>
        Date math, time zones (daylight saving included), weekdays and
        business days, like "47 business days from today". Models often pick
        the wrong weekday or miscount.
      </>
    ),
  },
  {
    key: "count_tool_enabled",
    icon: Hash,
    title: "Count",
    blurb: "Exact character, word, and line counts",
    description: (
      <>
        Exact counts of characters, words, lines, or how often something
        appears. Fixes the "how many r's in strawberry" kind of mistake.
      </>
    ),
  },
  {
    key: "hash_tool_enabled",
    icon: Fingerprint,
    title: "Hash",
    blurb: "Real SHA-2 digests, never fabricated",
    description: (
      <>
        SHA-224, SHA-256, SHA-384 and SHA-512 hashes. Without it, models make
        up hashes that look right but aren't.
      </>
    ),
  },
  {
    key: "uuid_tool_enabled",
    icon: KeyRound,
    title: "UUID",
    blurb: "Generate real v4 / v7 UUIDs",
    description: (
      <>
        Real v4 (random) or v7 (time-ordered) UUIDs, up to 100 at a time,
        instead of made-up ones that can repeat.
      </>
    ),
  },
  {
    key: "base64_tool_enabled",
    icon: Binary,
    title: "Encode & decode",
    blurb: "Base64, URL, HTML, hex and code points",
    description: (
      <>
        Base64, URL and HTML escapes, hex, and Unicode code points, both
        ways. Also shows invisible characters hiding in a text.
      </>
    ),
  },
  {
    key: "json_tool_enabled",
    icon: Braces,
    title: "JSON",
    blurb: "Validate, pretty-print, extract values",
    description: (
      <>
        Checks, formats and pulls values out of JSON. Catches almost-valid
        JSON, like trailing commas or curly quotes.
      </>
    ),
  },
  {
    key: "unit_convert_tool_enabled",
    icon: Ruler,
    title: "Unit conversion",
    blurb: "Exact factors, from km↔mi to parsecs",
    description: (
      <>
        Exact conversions for length, weight, temperature, volume, area,
        speed, time, energy and pressure, down to furlongs, troy ounces and
        parsecs.
      </>
    ),
  },
  {
    key: "diff_text_tool_enabled",
    icon: Diff,
    title: "Text diff",
    blurb: "Exact differences by line, word, or character",
    description: (
      <>
        Shows exactly what changed between two texts, by line, word or
        character. Models tend to miss small changes in long text.
      </>
    ),
  },
  {
    key: "sort_tool_enabled",
    icon: ArrowDownAZ,
    title: "Sort",
    blurb: "Lexical, natural, and numeric sorting",
    description: (
      <>
        Sorts lines alphabetically, by number, or naturally (file2 before
        file10), with options to reverse, drop duplicates and ignore case.
      </>
    ),
  },
  {
    key: "ip_tool_enabled",
    icon: Network,
    title: "IP / CIDR",
    blurb: "CIDR containment and subnet info",
    description: (
      <>
        Checks whether an address is in a range, like 10.0.5.7 in
        10.0.0.0/16, and works out subnet details such as the first and last
        usable address. IPv4 and IPv6.
      </>
    ),
  },
  {
    key: "regex_tool_enabled",
    icon: Regex,
    title: "Regex",
    blurb: "Test, extract, replace, split",
    description: (
      <>
        Runs regular expressions: test a pattern, pull out matches, replace
        or split. Models often misjudge what a pattern matches.
      </>
    ),
  },
  {
    key: "table_tool_enabled",
    icon: Table2,
    title: "Tables",
    blurb: "Filter, group and total CSV data",
    description: (
      <>
        Filters, groups, sorts and totals CSV, TSV and Markdown tables, in
        the chat or in a file in its folder, with medians and percentiles.
      </>
    ),
  },
  {
    key: "random_tool_enabled",
    icon: Dices,
    title: "Random",
    blurb: "Numbers, dice, shuffles, picks, passwords",
    description: (
      <>
        Truly random numbers, dice rolls, shuffles, picks and passwords.
        Left to themselves, models keep choosing the same few.
      </>
    ),
  },
  {
    key: "pdf_tool_enabled",
    icon: FileText,
    title: "PDF",
    blurb: "Generate downloadable PDF documents",
    description: (
      <>
        Lets the model make a PDF you can download from its reply.
        Latin-script text only, no images yet.
      </>
    ),
  },
  {
    key: "workspace_tool_enabled",
    icon: FolderOpen,
    title: "Workspace files",
    blurb: "Let the model work in a folder you pick",
    description: (
      <>
        Lets the model read and edit files in a folder you pick with the{" "}
        <span className="font-mono">+</span> button, and nothing outside it.
        Changes ask first.
      </>
    ),
  },
];

/** Settings → Tools → Run scripts. Not in `TOOL_TOGGLES`: onboarding offers
 *  those as in-process utilities, and its All ON preset would switch this
 *  on with them. Onboarding gives it its own row, outside the presets. */
export const RUN_SCRIPT_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "run_script_enabled",
  icon: Terminal,
  title: "Run scripts",
  blurb: "Run code the model writes, asking every time",
  description: (
    <>
      Lets the model write and run scripts on this computer. Every run asks
      first; a script can reach any file.
    </>
  ),
};

/** Settings → Tools → Search sources. Not in `TOOL_TOGGLES`, whose
 *  onboarding presets are the stateless utilities: this one reads the
 *  chat's Library items and Space files. */
export const SEARCH_SOURCES_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "search_sources_enabled",
  icon: LibraryBig,
  title: "Search sources",
  blurb: "Search a chat's Library items and Space files",
  description: (
    <>
      Lets the model search the Library items and Space files linked to a
      chat, for passages the excerpts sent with your message missed.
    </>
  ),
};

/** Settings → Tools → Search chats. Not in `TOOL_TOGGLES` either: it reads
 *  every other chat, which onboarding's presets shouldn't switch on. */
export const SEARCH_CHATS_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "search_chats_enabled",
  icon: MessagesSquare,
  title: "Search chats",
  blurb: "Look up what was said in your other chats",
  description: (
    <>
      Lets the model search your other chats, archived ones aside, when you
      refer to something discussed before.
    </>
  ),
};

/** Settings → Tools → Web search. Not in `TOOL_TOGGLES`, whose onboarding
 *  presets are the in-process utilities: this one sends queries to You.com. */
export const WEB_SEARCH_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "web_search_enabled",
  icon: Search,
  title: "Web search",
  blurb: "Let the model search the web and read pages",
  description: (
    <>
      Lets the model search the web and read the pages it finds. Searches go
      to You.com: free without an account, 100 a day. Loach reads the pages
      itself. A link that isn't from a search or your messages asks first.
      Never in Private chats.
    </>
  ),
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
    <div className="mt-4 ml-5 border-l border-foreground/10 pl-3">
      <Label htmlFor="web-search-key">You.com API key (optional)</Label>
      <div className="mt-1.5 flex gap-2">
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
      <p className="mt-1.5 text-xs text-foreground/50">
        {keySet ? "Searches use your key. " : "Without a key, searches use the free tier. A key lifts the daily limit. "}
        <button
          type="button"
          onClick={() => void openExternal(YOU_COM_KEY_URL)}
          className="text-foreground/65 underline-offset-2 hover:text-foreground hover:underline"
        >
          Create an API key →
        </button>
      </p>
    </div>
  );
}

/** Settings → Tools → Plan checklist. Not in `TOOL_TOGGLES` either: it's on
 *  by default and only ever offered beside other tools, so onboarding's
 *  presets have nothing to say about it. */
export const PLAN_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "plan_checklist_enabled",
  icon: ListChecks,
  title: "Plan checklist",
  blurb: "The model keeps a checklist of a multi-step task",
  description: (
    <>
      For multi-step tasks, the model keeps a checklist above the message
      box. Helps smaller models stay on task.
    </>
  ),
};

/** Settings → Tools → Sub-agents. Not in `TOOL_TOGGLES`, like the plan
 *  checklist: on by default, and only offered beside other tools. */
export const DELEGATE_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "delegate_enabled",
  icon: Bot,
  title: "Sub-agents",
  blurb: "Hand a task to one of your agents and get back only its answer",
  description: (
    <>
      Lets the model hand a task to one of your agents with Sub-agent on.
      Only its answer comes back, saving context.
    </>
  ),
};

/** Settings → Tools → Ask questions. Not in `TOOL_TOGGLES`, like the plan
 *  checklist: on by default, and only offered beside other tools. */
export const ASK_USER_TOGGLE: (typeof TOOL_TOGGLES)[number] = {
  key: "ask_user_enabled",
  icon: MessageCircleQuestion,
  title: "Ask questions",
  blurb: "The model can stop and ask you something mid-reply",
  description: (
    <>
      Lets the model ask you a question partway through a reply and carry on
      with your answer, instead of guessing.
    </>
  ),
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
        <p className="mt-1.5 text-xs text-foreground/50">
          For what models often get wrong, like math, dates and counting. Each
          one that's on takes up a little of the context.
        </p>
      </div>
      {open && EXACT_ANSWER_TOOLS.map((tool) => <ToolToggleRow key={tool.key} tool={tool} />)}
    </>
  );
}

/** One row in Settings → Tools: icon, title, explanation, and the switch
 *  that flips its setting. Subscribes to just its own boolean so toggling
 *  one tool doesn't re-render the others. `children` are sub-options
 *  shown under the row. */
export function ToolToggleRow({
  tool,
  children,
}: {
  tool: (typeof TOOL_TOGGLES)[number];
  children?: React.ReactNode;
}) {
  const enabled = useSettingsStore((s) => s[tool.key]);
  const update = useSettingsStore((s) => s.update);
  const Icon = tool.icon;
  return (
    <div>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor={`setting-${tool.key}`} className="flex items-center gap-1.5">
            <Icon className="h-3.5 w-3.5 text-foreground/60" />
            {tool.title}
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            {tool.description}
          </p>
        </div>
        <Switch id={`setting-${tool.key}`}
          checked={enabled}
          onCheckedChange={(next) => void update(tool.key, next)}
          className="shrink-0"
          // A stable name: the switch announces its own state. "Enable X"
          // / "Disable X" flipped with it, and read as the opposite.
          aria-label={tool.title}
        />
      </div>
      {children}
    </div>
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
    <div className="mt-6 ml-5 flex items-start justify-between gap-4 border-l border-foreground/10 pl-3">
      <div className="min-w-0">
        <Label htmlFor="setting-instructions-fallback">Use CLAUDE.md or AGENTS.md</Label>
        <p className="mt-1 text-xs text-foreground/50">
          When the folder has no{" "}
          <span className="font-mono">LOACHFILE.md</span>, the model gets its{" "}
          <span className="font-mono">CLAUDE.md</span> or{" "}
          <span className="font-mono">AGENTS.md</span> as instructions.
        </p>
      </div>
      <Switch id="setting-instructions-fallback"
        checked={enabled}
        onCheckedChange={(next) => void update("workspace_instructions_fallback", next)}
        className="shrink-0"
        aria-label="Use CLAUDE.md or AGENTS.md"
      />
    </div>
  );
}
