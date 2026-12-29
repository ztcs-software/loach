/** A provider connection's id (`ProviderConnection.id`): what a chat, agent,
 *  Space, snippet or setting stores as its provider. `"ollama"` is the Ollama
 *  connection, always; `"openai"` is the OpenAI-compatible one 1.8 had. */
export type ProviderId = string;

/** How Loach talks to a connection. Mirrors
 *  `src-tauri/src/providers/registry.rs::ProviderKind`. `builtin` is the
 *  built-in engine (Lemonade's llama.cpp), which runs on this machine like
 *  Ollama; `anthropic` is Anthropic's Messages API. */
export type ProviderKind = "builtin" | "ollama" | "openai" | "anthropic";

/** The Ollama connection's id. Fixed: Ollama is a singleton, and every
 *  Ollama-only feature looks it up by this id. */
export const OLLAMA_ID = "ollama";

/** The built-in engine's connection id. Fixed too: the engine install adds
 *  the row, an uninstall removes it, and a reinstall puts it back. */
export const BUILTIN_ID = "builtin";

/** The Anthropic connection's id. Fixed: there's one, and a re-add takes the
 *  same id, so chats on it resolve again. */
export const ANTHROPIC_ID = "anthropic";

/** A named provider connection (Settings → Providers). Mirrors
 *  `src-tauri/src/db.rs::ProviderConnection`. Its API key is never here —
 *  it stays in the OS keyring (`providersStore.keySet` says whether one is
 *  stored). */
export interface ProviderConnection {
  id: ProviderId;
  kind: ProviderKind;
  /** The preset it was added from (`PROVIDER_PRESETS`), for the UI only. */
  preset: string | null;
  name: string;
  base_url: string;
  /** Off: hidden from the pickers and never listed; a chat on it is refused
   *  until it's switched back on. */
  enabled: boolean;
  sort_order: number;
  /** Per-connection options as JSON, or null for the defaults. */
  options_json: string | null;
  created_at: number;
  updated_at: number;
}

/** What `provider_save` takes: `id` to save a connection, none to add one
 *  (`kind` and `preset` are read only then). */
export interface ProviderInput {
  id?: ProviderId;
  kind?: ProviderKind;
  preset?: string | null;
  name: string;
  base_url: string;
  enabled: boolean;
  /** The Anthropic connection's options (`AnthropicOptions`); left out to
   *  keep them as they are. */
  options?: Record<string, unknown>;
}

/** What `provider_test` takes: a connection as typed. The stored key of `id`
 *  goes along only while `base_url` is still its saved one; `api_key` is a
 *  key typed and not saved yet. */
export interface ProviderTestArgs {
  id?: ProviderId;
  kind: ProviderKind;
  base_url: string;
  api_key?: string;
  /** Anthropic: try this computer's sign-in instead of a key; left out, as
   *  the connection has it saved. */
  machine_auth?: boolean;
}

/** What the Ollama connection's URL defaulted to, for the moments before the
 *  connections load. */
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";

/** Colour a chat can be marked with. The id is what's persisted — the actual
 *  swatch colours live in `src/lib/labels.ts`. */
export type ChatLabel =
  | "red"
  | "amber"
  | "green"
  | "blue"
  | "purple"
  | "pink";

export interface Session {
  id: string;
  title: string;
  provider: ProviderId;
  model: string;
  system_prompt: string | null;
  params_json: string | null;
  space_id: string | null;
  pinned_at: number | null;
  /** Null → live chat; ms timestamp → archived at that time. */
  archived_at: number | null;
  /** Set when the chat was created via `forkSession`. Points at the source
   *  chat so the header can render a "Forked from …" badge with a link
   *  back. ON DELETE SET NULL on the FK clears this if the source is
   *  deleted — the fork survives, the badge just falls off. */
  forked_from_session_id: string | null;
  /** Colour marker, rendered as a dot at the very start of the chat row.
   *  Null → unlabelled, which is the default for every new chat. */
  label: ChatLabel | null;
  /** Folder the chat is filed under, or null for a loose chat. Deleting a
   *  folder clears this (ON DELETE SET NULL) rather than deleting the chat.
   *  A dangling id — only reachable via a hand-edited snapshot — renders as
   *  a loose chat; see `Sidebar.tsx`'s grouping. */
  folder_id: string | null;
  /** Absolute path of the directory this chat's filesystem tools may read
   *  and write, or null when none is picked — the default for every chat.
   *  Only `pickSessionWorkspace` can set it, and only from the native
   *  folder dialog, so the renderer never chooses a path itself. Excluded
   *  from snapshots: it's machine-local. */
  workspace_root: string | null;
  /** How this chat's Library and Space sources reach the model. Null =
   *  inherit (the Space's mode, else `"auto"`). See `src/lib/sources.ts`. */
  retrieval_mode: RetrievalMode | null;
  /** How this chat's images are scaled before they reach the model, as
   *  `ImageScaling` JSON. Null = inherit (the Space's, else the app's). See
   *  `src/lib/imageScaling.ts`. */
  image_scaling_json: string | null;
  /** The agent this chat runs as: a saved agent's id, a built-in agent's
   *  `builtin:` id, or null for none. Its instructions are layered into the
   *  system prompt at send time; the backend reads its tool list and round
   *  limit from here every turn. See `src/lib/agents.ts`. */
  agent_id: string | null;
  /** The routine whose run created this chat, or null for any other chat.
   *  See `Routine`. */
  routine_id: string | null;
  created_at: number;
  updated_at: number;
}

/** When a routine runs (`src-tauri/src/routines/schedule.rs`). Times are
 *  the machine's local wall-clock time. */
export type RoutineSchedule =
  /** Only on Run now. */
  | { kind: "manual" }
  /** Once, at a local date and time: `"2026-12-24T09:00"`. */
  | { kind: "once"; at: string }
  /** At each time (`"08:00"`) on each ISO weekday (Monday 1 to Sunday 7;
   *  empty means every day). */
  | { kind: "times"; times: string[]; days: number[] }
  /** Every `minutes` (15 to 1440), counted from when it was created. */
  | { kind: "interval"; minutes: number };

/** A chat per run, or one chat every run appends to. */
export type RoutineOutput = "new_chat" | "same_chat";
/** What a tool call that needs approval does in a run: skipped at once, or
 *  waits for the user. */
export type RoutineApprovals = "skip" | "wait";
/** What a run missed while Loach wasn't running does: one catch-up run, or
 *  nothing. */
export type RoutineCatchUp = "once" | "skip";
export type RoutineNotify = "always" | "problems" | "never";
/** How a run can end, as the renderer reports it (`routine_finish_run`). */
export type RoutineFinishStatus = "succeeded" | "needs_attention" | "failed" | "cancelled" | "timed_out";
export type RoutineRunStatus = "running" | "skipped" | "interrupted" | RoutineFinishStatus;

/** One run of a routine, or a scheduled time it skipped. */
export interface RoutineRun {
  id: string;
  routine_id: string;
  /** The run's chat; null for a skipped time. */
  session_id: string | null;
  trigger: "scheduled" | "catch_up" | "manual";
  /** The time it was for (ms); null for a manual run. */
  scheduled_for: number | null;
  started_at: number;
  finished_at: number | null;
  status: RoutineRunStatus;
  detail: string | null;
}

/** A saved prompt Loach sends on a schedule while it runs. See
 *  `src-tauri/src/db/routines.rs`. */
export interface Routine {
  id: string;
  name: string;
  /** Icon key from the agent icon set (`src/lib/agents.ts`). */
  icon: string;
  /** Sent as the run's user message. `{{LAST_RUN}}` becomes the last
   *  successful run's date and time; the date placeholders are filled as a
   *  chat's. */
  prompt: string;
  provider: ProviderId;
  model: string;
  agent_id: string | null;
  space_id: string | null;
  /** The folder run chats get. Set only through the native picker
   *  (`pickRoutineFolder`); null falls back to the agent's. */
  workspace_root: string | null;
  /** The run chat's Thinking switch; null for the model's default. */
  think: boolean | null;
  schedule: RoutineSchedule;
  enabled: boolean;
  output: RoutineOutput;
  /** The `same_chat` chat. */
  session_id: string | null;
  /** The sidebar folder run chats are filed in. */
  folder_id: string | null;
  /** Run chats kept before older ones are archived; 0 keeps all. */
  keep_runs: number;
  approvals: RoutineApprovals;
  catch_up: RoutineCatchUp;
  notify: RoutineNotify;
  time_limit_min: number;
  /** When it next comes due (ms); null for none. */
  next_run_at: number | null;
  template_id: string | null;
  created_at: number;
  updated_at: number;
  /** The newest run, if any. */
  last_run: RoutineRun | null;
}

/** A routine as the editor saves it: no `id` creates one. */
export interface RoutineInput {
  id?: string;
  name: string;
  icon: string;
  prompt: string;
  provider: ProviderId;
  model: string;
  agent_id: string | null;
  space_id: string | null;
  think: boolean | null;
  schedule: RoutineSchedule;
  enabled: boolean;
  output: RoutineOutput;
  keep_runs: number;
  approvals: RoutineApprovals;
  catch_up: RoutineCatchUp;
  notify: RoutineNotify;
  time_limit_min: number;
  template_id: string | null;
}

/** A run the renderer is to start: send `prompt` into `session`. */
export interface ClaimedRoutineRun {
  run: RoutineRun;
  routine_name: string;
  prompt: string;
  /** The run's chat, created by the backend: new, or the routine's own. */
  session: Session;
  /** The sidebar folder `session` is filed in, possibly just created. */
  folder: Folder;
  /** Older run chats the backend archived, past the number the routine keeps. */
  archived: string[];
  time_limit_min: number;
}

/** A saved agent (Agents & Skills → Agents). Built-in agents aren't rows —
 *  see `BUILT_IN_AGENTS` in `src/lib/agents.ts`. */
export interface Agent {
  id: string;
  name: string;
  /** Key into `AGENT_ICONS`. */
  icon: string;
  instructions: string;
  /** Model the agent switches a chat to when picked; both set or both null
   *  (the chat keeps its model). */
  provider: ProviderId | null;
  model: string | null;
  /** `GenerationParams` JSON the agent sets on a chat when picked, or null. */
  params_json: string | null;
  /** JSON array of tool ids (`builtin:<name>`, `mcp:<server id>:<name>`,
   *  `skill:<name>`, and `agent:<id>` for a sub-agent it may hand tasks to)
   *  — the only ones the agent may use — or null for every tool the chat
   *  would otherwise get and every sub-agent. */
  tools_json: string | null;
  /** Tool rounds one reply may take (1–50). */
  max_rounds: number;
  /** What it's for, in a line: on its card, and what `delegate` tells a
   *  model about it. Empty: the first line of the instructions stands in. */
  description: string;
  /** Offered to other chats' models as a sub-agent — opt-in. */
  delegatable: boolean;
  /** Tone its chats use unless they pick one (a `TONES` id), or null. */
  tone_id: string | null;
  /** JSON array of prompts an empty chat with the agent offers, or null. */
  starters_json: string | null;
  /** Folder a chat picking the agent gets when it has none — set only from
   *  the native dialog (`pickAgentWorkspace`, then `claimAgentWorkspace`),
   *  never through the fields. */
  workspace_root: string | null;
  /** Whether its chats read and write memories. */
  memory: boolean;
  /** JSON array of skill names its chats — and its sub-agent runs — load on
   *  every turn without the model asking, or null. Allowed whatever
   *  `tools_json` says. */
  skills_json: string | null;
  created_at: number;
  updated_at: number;
}

/** An agent's editable fields, as `create_agent` / `update_agent` take them.
 *  Not its folder: only the native dialog sets that. */
export type AgentFields = Omit<Agent, "id" | "created_at" | "updated_at" | "workspace_root">;

/** How many chats and Spaces name an agent (`agent_usage`). */
export interface AgentUsage {
  agent_id: string;
  chats: number;
  spaces: number;
}

/** An agent file read by `import_agent`: fields for a new agent's editor,
 *  and what didn't come across. */
export interface ImportedAgent {
  fields: AgentFields;
  notes: string[];
}

/** A built-in tool an agent's tool list can name, from `agent_builtin_tools`. */
export interface BuiltinToolInfo {
  name: string;
  /** The Settings → Tools switch it's under. */
  setting_key: string;
}

/** A chat's project instructions as the next turn will see them: the first
 *  usable file at the workspace root, in this order. */
export interface WorkspaceInstructions {
  file: "LOACHFILE.md" | "CLAUDE.md" | "AGENTS.md";
  text: string;
}

/** The tool definitions a send from a chat carries (`commands::ChatToolsSize`):
 *  how many, and their length as the providers serialize them — and the
 *  length of the loaded skills' instructions, which head its system prompt. */
export interface ChatToolsSize {
  count: number;
  chars: number;
  skills_chars: number;
}

/** An installed Agent Skill (`skills::Skill`): a folder with a `SKILL.md`,
 *  from Loach's own skills folder or `~/.agents/skills`. */
export interface SkillInfo {
  name: string;
  description: string;
  /** The skill's folder. */
  path: string;
  source: "loach" | "agents";
  /** Off in Agents & Skills → Skills: the model isn't offered it. */
  enabled: boolean;
  /** Characters of its instructions, which a loaded skill adds to every
   *  message. */
  instructions_chars: number;
  /** Departures from the spec that didn't stop it loading. */
  warnings: string[];
}

/** Every installed skill, plus the folders that couldn't be loaded. */
export interface SkillCatalog {
  skills: SkillInfo[];
  problems: { path: string; message: string }[];
}

/** What a `run_skill_script` or `run_script` call will run, worked out by
 *  the backend for its approval card (`skills::script::Preview`). */
export interface ScriptRunPreview {
  /** Code the model wrote appears under the name it's saved as
   *  (`script.py`). */
  command: string;
  /** Absent: the temporary folder the code is saved in. */
  cwd?: string;
  /** Characters of standard input, when there is any. */
  stdin_chars?: number;
  /** A script file's text — its first 256 KB — for the card to show. */
  file_text?: string;
  /** The script file's whole size in bytes. */
  file_bytes?: number;
}

/** How images are scaled down before they're sent to a model: `px` caps the
 *  longest side, `percent` shrinks both sides to that share of the original.
 *  Neither ever enlarges. Off sends the original. Both sizes are kept so
 *  switching modes doesn't lose the other one. */
export interface ImageScaling {
  enabled: boolean;
  mode: "px" | "percent";
  px: number;
  percent: number;
}

/** How a chat's sources reach the model:
 *  - `auto` — full text while it fits the context budget, retrieved
 *    excerpts once it doesn't;
 *  - `full` — always the full text (overflow is cut, with a warning);
 *  - `retrieval` — always the excerpts most relevant to the message. */
export type RetrievalMode = "auto" | "full" | "retrieval";

/** A user-named bucket of chats, shown as its own collapsible section in the
 *  sidebar between "Pinned" and the date groups. Created by dragging one chat
 *  onto another. Flat — folders never contain other folders — and carries no
 *  prompt/model/context of its own; that's what a `Space` is for. */
export interface Folder {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface Space {
  id: string;
  name: string;
  description: string;
  instructions: string;
  /** Per-space default provider. Null = inherit the Settings → Chats
   *  default. Set together with `default_model` to pin a chat to this
   *  pair on creation. */
  default_provider: ProviderId | null;
  default_model: string | null;
  /** JSON-encoded `GenerationParams` override for chats in this space.
   *  Null = inherit. Layered between model defaults and per-session
   *  overrides — see `chatStore::readSessionParams`. */
  default_params_json: string | null;
  /** Per-space toggle for the silent-auto-write memory extractor. Default
   *  on at space creation. Gates WRITES only: when false, no new memories
   *  are auto-saved (and manual adds are disabled), but existing rows stay
   *  in the DB and keep riding along in the prompt so flipping it off
   *  doesn't silently strip context the user might still want. */
  memory_enabled: boolean;
  /** How this Space's sources reach the model. */
  retrieval_mode: RetrievalMode;
  /** How images are scaled for this Space's chats, as `ImageScaling` JSON.
   *  Null = inherit the app's. */
  image_scaling_json: string | null;
  /** Agent new chats in this Space start as, or null for none. */
  default_agent_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Fields shared by every memory row, whatever its scope. The extractor
 *  proposes new rows after each assistant turn; the user can edit or delete
 *  any of them from the Memory tab. `source_session_id` / `source_message_id`
 *  point at the chat that produced the fact so the UI can link back to
 *  it; both are null for memories the user authored manually. */
export interface MemoryRow {
  id: string;
  content: string;
  source_session_id: string | null;
  source_message_id: string | null;
  created_at: number;
  updated_at: number;
}

/** One fact scoped to a Space — injected only into chats in that Space. */
export interface SpaceMemory extends MemoryRow {
  space_id: string;
}

/** One fact that rides along in every non-private chat, in or out of a
 *  Space, while `Settings.global_memory_enabled` is on. */
export type GlobalMemory = MemoryRow;

export interface SpaceFile {
  id: string;
  space_id: string;
  name: string;
  mime: string;
  /** `"file"`: a format Loach can't read, kept as base64 and never sent to
   *  a model (see `fileToAttachment`). */
  kind: "text" | "image" | "file";
  data: string;
  size: number;
  position: number;
  /** False = kept in the Space but left out of its chats' context. */
  enabled: boolean;
  created_at: number;
}

export interface SpaceContext {
  space: Space;
  files: SpaceFile[];
  memories: SpaceMemory[];
}

export interface Snippet {
  id: string;
  title: string;
  prompt: string;
  /** JSON-encoded Attachment[] — stored verbatim so large base64 payloads
   *  don't explode column counts and so the frontend owns the shape.
   *  Currently unused in the UI; kept as a column for forward compat. */
  attachments_json: string | null;
  /** Default provider pinned to this snippet (null → use current default). */
  provider: ProviderId | null;
  /** Default model pinned to this snippet (null → use current default). */
  model: string | null;
  created_at: number;
  updated_at: number;
}

/** User-defined static substitution. Resolved into `{{KEY}}` placeholders
 *  in a snippet body at expansion time. `key` is always uppercase
 *  (normalised at the command layer); reserved built-ins (`USER_NAME`,
 *  `CURRENT_*`) are rejected on save. */
export interface SnippetVariable {
  id: string;
  key: string;
  value: string;
  description: string | null;
  created_at: number;
  updated_at: number;
}

/** Last value the user filled in for a prompt-on-use placeholder on a
 *  specific snippet. Loaded when the fill-blanks dialog opens so the
 *  inputs aren't blank on every run. */
export interface SnippetFillValue {
  snippet_id: string;
  key: string;
  value: string;
  updated_at: number;
}

export interface Attachment {
  kind: "image" | "text" | "file";
  name: string;
  mime: string;
  /** base64 (no data: prefix) for images and files, plain text for text files */
  data: string;
  /** Optional raw base64 of the original file, no `data:` prefix. Populated
   *  for PDF and DOCX attachments so the preview UI can save the original
   *  back to disk (PDF) or fall back to a "preview not available" placeholder
   *  with a working Save (DOCX). Absent on attachments created before this
   *  field existed — UI must treat it as optional. */
  bytes?: string;
  /** True when the source document was larger than the per-attachment
   *  extraction cap and only a leading slice survived in `data`. The model
   *  is told via an inline marker; the UI shows a "truncated" pill on the
   *  file chip so users know what reached the model isn't the full file. */
  truncated?: boolean;
  /** Set on attachments of a message listed by `listMessages`: `data` and
   *  `bytes` were left out (`data` reads ""). `loadAttachments` fetches them. */
  omitted?: boolean;
}

export interface MessageMetrics {
  tokens: number;
  elapsed_ms: number;
  tokens_per_second: number;
}

export interface Message {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking: string | null;
  attachments_json: string | null;
  metrics_json: string | null;
  /** JSON-encoded `ToolCallRecord[]` — MCP tool calls + their results made
   *  during this assistant turn. Null for user / system messages and for
   *  pre-MCP assistant rows. */
  tool_calls_json: string | null;
  /** Non-null ms-timestamp = this message was rolled into the running
   *  auto-summary by the Compact button at that moment. The row keeps
   *  rendering in the transcript (so the user can scroll back) but
   *  `chatHistory()` skips it when building the next provider request,
   *  so the model only sees the summary block plus the trailing
   *  uncompacted turns. Null on every pre-existing row and on every
   *  freshly-appended message. */
  compacted_at: number | null;
  /** Non-null = this message came from the "Import context" dialog; the value
   *  is a group id shared by every row of one import, so the transcript can
   *  fold the batch into a single collapsible card and remove it as a unit.
   *  Null on normal user/assistant/system turns. */
  import_group: string | null;
  /** Only meaningful when `import_group` is set: `true` = the user chose to
   *  keep the imported batch folded out of the transcript. It still reaches
   *  the model like any other import — this flag governs display only. */
  import_hidden: boolean;
  /** Non-null ms-timestamp = the user pinned this response from its
   *  right-click menu. Pinned responses are listed in a bar under the chat
   *  header that scrolls back to them. Display only — a pinned message is
   *  sent to the model exactly like any other. */
  pinned_at: number | null;
  created_at: number;
}

/** One transcript hit from the Cmd/Ctrl-K palette's message search
 *  (`search_messages`). A trimmed projection of a `Message` rather than the
 *  row itself: the palette only needs a chat title, a one-line excerpt and a
 *  role tag, and the jump handoff re-reads the real message from the
 *  transcript once the chat is open. */
export interface MessageHit {
  message_id: string;
  session_id: string;
  /** Title of the chat the message lives in, resolved backend-side so the
   *  palette doesn't have to look it up per row. */
  session_title: string;
  /** A window of the message text centred on the match, whitespace collapsed
   *  onto one line, `…` marking where it was cut. */
  snippet: string;
  created_at: number;
}

/** One MCP tool invocation surfaced in the transcript. The renderer pairs
 *  call + result and shows a single collapsible block per id. While the
 *  tool is still running, `result` is null and the UI shows a spinner. */
export interface ToolCallRecord {
  id: string;
  server_id: string;
  server_name: string;
  /** The qualified name the model picked (`<serverSlug>__<rawToolName>`). */
  tool: string;
  /** The tool's own name, as its server lists it: what the card and chips
   *  show. Absent on records saved before it existed. */
  tool_name?: string;
  /** Arguments the model produced. Stored as a value so the UI can render
   *  with `JSON.stringify(…, null, 2)` for readability. */
  arguments: unknown;
  /** Plain text the MCP server returned. Null while the call is still
   *  in flight (the `tool_call` event fired but `tool_result` hasn't). */
  result: string | null;
  /** Mirrors MCP's `isError`. True for either a tool-reported failure
   *  (the tool ran but said "no") or a transport/dispatch error. */
  is_error: boolean;
  /** True while the backend is parked on the per-call consent prompt for
   *  this call. Cleared when the user answers (locally, the moment they
   *  click) or when the `tool_result` lands. Only meaningful on the
   *  currently-streaming message — `finishRunning` clears it before the
   *  record is persisted. */
  awaiting_approval?: boolean;
  /** True when the user refused the call (or the prompt timed out). The
   *  tool never ran; `result` holds the note the model was given. */
  denied?: boolean;
  /** With `denied`: nobody answered the prompt before it timed out. */
  timed_out?: boolean;
  /** With `denied`: refused unasked, as an unattended routine run that
   *  skips approvals does with a call that needs one. */
  unattended?: true;
  /** `write_file` only: size of the file the write replaces, or `null`
   *  when it creates one. Absent on records saved before it existed. */
  existing_bytes?: number | null;
  /** `write_file` and `edit_file` only: the file that changes, when the path
   *  is or goes through a link. */
  link_target?: string;
  /** `run_skill_script` and `run_script` only: the command and folder it
   *  runs in, as the backend worked them out. Absent when the call couldn't
   *  run. */
  script_run?: ScriptRunPreview;
  /** True when the reply ended (Stop, error) before this call's result
   *  arrived. `result` then says whether it could have run — a workspace
   *  write already under way when Stop landed still finishes on disk. */
  interrupted?: boolean;
  /** The sub-agent that made the call (`delegate`), by name. Its card says
   *  so, and later messages don't send it back to the model — only the
   *  sub-agent's answer, the `delegate` call's result, goes back. */
  via?: string;
  /** A sub-agent's call: the `delegate` call it was made under, whose card
   *  holds this one's. */
  parent?: string;
  /** A `delegate` call's, while its sub-agent works: what it's writing — or
   *  thinking — since its last tool call (the tail of it). Dropped once the
   *  result arrives. */
  live?: { text: string; thinking: boolean };
}

/** Answer to a per-call tool approval prompt. `allow_always` also records
 *  the tool on the server's allow-list so it never asks again. */
export type ToolApprovalDecision = "allow_once" | "allow_always" | "deny";

export interface ModelInfo {
  id: string;
  label: string;
  provider: ProviderId | string;
  family?: string | null;
  size?: number | null;
  /** What the model can do (`thinking`, `tools`, `vision`, `embedding`),
   *  when the listing says — the built-in engine's does. */
  capabilities?: string[];
  /** How its weights are stored (`Q4_K_M`), as Ollama lists it. The built-in
   *  engine's is part of its `checkpoint`. */
  quantization?: string;
  /** The longest context it takes, in tokens, when the listing says. */
  context_max?: number;
  /** Where the built-in engine got it: `owner/repo:VARIANT`. */
  checkpoint?: string;
}

export interface GenerationParams {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  max_tokens?: number;
  num_ctx?: number;
  repeat_penalty?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  /** Integer; omit / undefined = random each run. */
  seed?: number | null;
  /** Reasoning toggle for thinking-capable models. `true`/`false` is sent
   *  through to Ollama's `/api/chat` `think` parameter; `undefined` omits
   *  the field so the model uses its own default. The UI only surfaces this
   *  toggle for models whose `capabilities` include `"thinking"`. */
  think?: boolean;
  /** Ollama-only: how many model layers to offload to the GPU. `0` forces
   *  CPU-only inference, a positive integer offloads that many layers, and
   *  `undefined` lets Ollama auto-detect. Lets users dial offload down when
   *  the model OOMs the GPU. Ignored by OpenAI providers. */
  num_gpu?: number;
  /** Ollama-only: CPU threads it runs the model on; `undefined` lets Ollama
   *  choose. Set in Model settings. */
  num_thread?: number;
}

/** Context window assumed for an OpenAI-compatible chat that doesn't set
 *  `num_ctx` itself. Those servers don't report their window and ignore
 *  `num_ctx`, so it only sizes Library sources and the context bar — where
 *  the Ollama default (8192 then) made a 128k model read as nearly full after a few
 *  turns and pushed its sources down to excerpts — and is what a reply's
 *  earlier tool results are trimmed to fit (`agent/context.rs`). */
export const OPENAI_COMPAT_NUM_CTX = 32768;

export const DEFAULT_PARAMS: GenerationParams = {
  temperature: 0.7,
  top_p: 0.95,
  top_k: 40,
  min_p: 0.05,
  max_tokens: 4096,
  num_ctx: 16384,
  repeat_penalty: 1.1,
  frequency_penalty: 0,
  presence_penalty: 0,
  seed: null,
};

export interface ChatMessageIn {
  role: "user" | "assistant" | "system";
  content: string;
  images: string[]; // base64
  /** On an earlier reply: the tool calls it made and what they returned, so
   *  the model remembers them on the next message. Picked and shortened by
   *  `lib/toolReplay.ts`. */
  tool_calls?: HistoryToolCall[];
  /** On an earlier reply: its reasoning, which some OpenAI-compatible
   *  servers (DeepSeek's) want back. The backend sends it only to those. */
  thinking?: string;
}

/** A tool call an earlier reply made, sent back with it. Mirrors
 *  `src-tauri/src/providers/mod.rs::HistoryToolCall`. */
export interface HistoryToolCall {
  /** Unique within the request — the provider pairs call and result by it. */
  id: string;
  /** The name the model called it by. */
  name: string;
  arguments: unknown;
  result: string;
}

/** One step of the model's plan (`update_plan`). Mirrors
 *  `src-tauri/src/tools/plan.rs::PlanStep`. */
export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ChatRequest {
  stream_id: string;
  /** The connection the turn goes to. The backend reads its server and key
   *  from the connection's row — there's no way to send a URL. */
  provider: ProviderId;
  model: string;
  system_prompt: string | null;
  messages: ChatMessageIn[];
  params: GenerationParams;
  /** Private Chat marker. When `true`, the backend skips MCP tool
   *  aggregation so the model can't autonomously forward prompt content
   *  to a user-configured MCP server. Omit (or pass `false`) for regular
   *  chats — defaults on the Rust side via `#[serde(default)]`. */
  private?: boolean;
  /** Background-task marker (compaction, memory extraction): the backend
   *  offers no tools at all, so the model can't stall on an approval card
   *  nobody is looking at. */
  no_tools?: boolean;
  /** Chat this turn belongs to. The backend uses it to look up the
   *  session's workspace directory; there is no way to pass the directory
   *  itself, by design. Omitted by the compaction and Private Chat paths,
   *  neither of which should reach the filesystem tools. */
  session_id?: string;
  /** What a sub-agent's instructions are filled in with, as the chat's
   *  own are — the backend builds those. */
  prompt_template?: PromptTemplate;
  /** A delegation the user asked for (`/delegate`), run as the reply's
   *  first tool call. The backend refuses one naming an agent the chat
   *  couldn't delegate to anyway. */
  delegate_first?: UserDelegation;
  /** The routine run this turn is: the backend reads the run's approval
   *  rule by it. An id, never the rule itself. */
  routine_run?: string;
  /** Not a turn but one ahead of time: the built-in engine loads the model
   *  and reads the prompt, and answers nothing (`chatPrime`). `images`: the
   *  send will carry some, which aren't sent ahead. */
  prime?: { images: boolean };
}

/** A task the user hands a sub-agent: the agent by name, and the task. */
export interface UserDelegation {
  agent: string;
  task: string;
}

/** Template values for a prompt the backend builds (a sub-agent's): each
 *  placeholder's value (`USER_NAME`, `CURRENT_DATE`, …), and the date line
 *  for one that places none of the date placeholders itself — null with
 *  temporal awareness off. Mirrors `providers::PromptTemplate`. */
export interface PromptTemplate {
  vars: Record<string, string>;
  date_line: string | null;
}

export type StreamEvent =
  | { kind: "token"; delta: string }
  /** Something to tell the user beside the reply, never part of it (MCP
   *  servers that couldn't be reached). Kept as a notice record on the
   *  reply — see `lib/notices.ts`. */
  | { kind: "notice"; text: string }
  | { kind: "thinking"; delta: string }
  /** What a sub-agent writes (or thinks) as it works, for the card of the
   *  `delegate` call `id` — never part of the reply. */
  | { kind: "sub_text"; id: string; delta: string; thinking: boolean }
  /** Stream ended naturally — provider emitted its EOF / `[DONE]` marker.
   *  `cut_off`: it stopped at a limit rather than at the end of the answer
   *  — Max Tokens, the context window filling first, or the chat's tool
   *  rounds running out (`rounds`: the chat offers Continue). Mirrors
   *  `src-tauri/src/stream.rs::CutOff`. `tools`: the request carried tool
   *  definitions. */
  | { kind: "done"; cut_off?: "max_tokens" | "context" | "rounds"; tools?: boolean }
  /** The model's plan for the task (`update_plan`): the whole list, each
   *  time it changes. Pinned above the message box. */
  | { kind: "plan"; steps: PlanStep[] }
  /** Stream was cancelled mid-flight. Distinct from `done` so callers
   *  can avoid the "real completion" side-effects (memory extraction,
   *  unread dot) on an interrupted reply. Mirrors
   *  `src-tauri/src/stream.rs::StreamEvent::Cancelled`. */
  | { kind: "cancelled" }
  | { kind: "error"; message: string }
  | {
      kind: "metrics";
      tokens: number;
      elapsed_ms: number;
      tokens_per_second: number;
    }
  /** Model asked to invoke an MCP tool. Emitted BEFORE the dispatcher
   *  runs the tool — the UI uses this to render a "calling X…" block.
   *  `approval_required` means the backend is waiting on
   *  `tool_approval_respond` before it will run the call. */
  | {
      kind: "tool_call";
      id: string;
      server_id: string;
      server_name: string;
      tool: string;
      /** The tool's own name — see `ToolCallRecord.tool_name`. */
      tool_name?: string;
      arguments: unknown;
      approval_required?: boolean;
      /** `write_file` only — see `ToolCallRecord.existing_bytes`. */
      existing_bytes?: number | null;
      /** See `ToolCallRecord.link_target`. */
      link_target?: string;
      /** `run_skill_script` and `run_script` only — see
       *  `ToolCallRecord.script_run`. */
      script_run?: ScriptRunPreview;
      /** A sub-agent's call — see `ToolCallRecord.via`. */
      via?: string;
      /** See `ToolCallRecord.parent`. */
      parent?: string;
    }
  /** Outcome of a tool call. `id` pairs with the matching `tool_call`. */
  | {
      kind: "tool_result";
      id: string;
      content: string;
      is_error: boolean;
      /** Files produced by the tool (today only the built-in `pdf` tool
       *  fills this). The chat store appends them to the assistant
       *  message's `attachments_json` so the existing PdfPreview /
       *  file-card renderers handle display. Optional with default `[]`
       *  so prior tool_result events deserialise unchanged. */
      attachments?: Attachment[];
      /** The user refused the call at the consent prompt (or it timed
       *  out). The tool never ran. */
      denied?: boolean;
      /** With `denied`: the prompt timed out unanswered. */
      timed_out?: boolean;
      /** With `denied`: an unattended routine run refused it unasked. */
      unattended?: boolean;
    };

export type ThemeChoice = "light" | "dark" | "system";
export type BackgroundStyle = "gradient" | "solid";
export type FontSize = "small" | "normal" | "large";

/** How long Ollama keeps a model resident in VRAM after a request. Maps to
 *  the `keep_alive` field on `/api/chat`: a Go duration string, or `"-1"`
 *  (sent as the integer -1) to keep it loaded until explicitly unloaded.
 *  `"5m"` matches Ollama's own default — the value Loach effectively used
 *  before this setting existed. */
export type OllamaKeepAlive = "5m" | "30m" | "1h" | "-1";

/** Idle window after which a configured app lock re-engages. `"off"` (the
 *  default) keeps the pre-1.4 behaviour where unlocking once lasts for the
 *  whole process. Stored as a string rather than a number of minutes because
 *  the settings KV table is string-keyed and `settingsStore.hydrate` only
 *  coerces booleans back out of it — a numeric field would silently arrive
 *  as a string. */
export type LockIdleTimeout = "off" | "1m" | "5m" | "15m" | "30m";

export interface Settings {
  theme: ThemeChoice;
  background_style: BackgroundStyle;
  /** Global font-size scale. Applied as a class on `<html>` which the CSS
   *  in `globals.css` reads to scale both rem-based and absolute pixel
   *  text sizes via the `--font-scale` variable. */
  font_size: FontSize;
  /** When true, Loach starts `ollama serve` at launch if nothing is already
   *  answering at the Ollama connection's URL. Off by default — starting a background
   *  service on someone's machine is an opt-in. Only applies to a loopback
   *  base URL; a remote Ollama isn't ours to start. The "Start Ollama"
   *  button in the model picker does the same thing on demand and ignores
   *  this setting. */
  ollama_auto_launch: boolean;
  /** The one-time "Built-in engine available" card (A4) was dismissed, or
   *  its Install taken: it never shows again. */
  builtin_offer_dismissed: boolean;
  /** Free-text instructions injected as the system prompt of every new chat.
   *  Keyed `global_system_prompt` for backwards compat with the on-disk KV
   *  table; the UI now surfaces it as "Custom instructions". */
  global_system_prompt: string;
  /** Last-used provider+model, so "Use most recent" can resolve to a
   *  concrete pair: set when a chat switches model or starts on a chosen one
   *  (not a Space's pin). Not surfaced directly in the UI. */
  default_provider: ProviderId;
  default_model: string;
  /** How `New chat` picks its initial model. Encoded as one of:
   *   - `"recent"`              — use the last (provider, model) pair (default)
   *   - `"provider:<id>"`       — same, but pinned to one connection
   *   - `"model:<provider>:<model_id>"` — always start in this exact model
   *  Stored as a single string so it round-trips through the string-keyed KV
   *  settings table without bespoke serialisation. */
  default_model_choice: string;
  /** When true, the resolved default model is sent to Ollama with an empty
   *  chat at app startup so it loads into VRAM ahead of the user's first
   *  request. Only meaningful when the resolved default is an Ollama model;
   *  ignored otherwise. Off by default — preloading pins VRAM even if the
   *  user opens the app just to read past chats. */
  default_model_preload: boolean;
  /** Optional display name for the user. Substituted into system prompts via
   *  the `{{USER_NAME}}` template variable. Empty string = no preference. */
  user_name: string;
  /** When true, the current date / time / weekday / timezone are injected
   *  into the system prompt of every request. Compatible with Open WebUI
   *  temporal template variables (`{{CURRENT_DATE}}`, `{{CURRENT_TIME}}`,
   *  `{{CURRENT_WEEKDAY}}`, `{{CURRENT_DATETIME}}`, `{{CURRENT_TIMEZONE}}`). */
  temporal_awareness: boolean;
  /** Global memory: facts that ride along in every non-private chat rather
   *  than one Space. Unlike the per-space toggle this gates BOTH writes and
   *  injection — off means no global block in any prompt and no extraction
   *  from space-less chats. Off by default: on, every chat (not just Space
   *  chats) pays the extractor's second generation after each reply. */
  global_memory_enabled: boolean;
  /** When true, a chat still wearing its first message as its title is
   *  named by the model once a reply ends with the model idle — one short
   *  background request (`src/lib/autoTitle.ts`). So is a document in Writer
   *  without a title. A title the user set is never replaced. On by default. */
  auto_title_enabled: boolean;
  /** When true, URLs detected in the user's prompt are fetched and their
   *  plain-text content is inlined into the outgoing message. Requires a
   *  network round-trip per URL — default is off so Loach stays offline-first
   *  unless the user opts in. */
  web_fetch_enabled: boolean;
  /** When true, a built-in `calculate` tool is exposed to the model
   *  alongside any MCP tools. The tool runs a real math evaluator
   *  (meval) in-process — no network, no DB. Off by default so the model
   *  catalogue stays minimal until the user opts in. Useful because
   *  local models are unreliable at multi-digit / multi-step arithmetic
   *  and otherwise tend to hallucinate answers. */
  calculate_tool_enabled: boolean;
  /** Per-tool toggles for the rest of the built-in tools. Each runs
   *  entirely in-process (no network, no DB writes) and is exposed to
   *  the model alongside MCP tools when on. All default to off so the
   *  model catalogue stays minimal until the user opts in — see
   *  `src-tauri/src/tools/builtin.rs` for the registry. */
  datetime_tool_enabled: boolean;
  count_tool_enabled: boolean;
  hash_tool_enabled: boolean;
  uuid_tool_enabled: boolean;
  /** The `encode` tool, which was `base64` up to 1.8. */
  base64_tool_enabled: boolean;
  json_tool_enabled: boolean;
  unit_convert_tool_enabled: boolean;
  diff_text_tool_enabled: boolean;
  sort_tool_enabled: boolean;
  ip_tool_enabled: boolean;
  regex_tool_enabled: boolean;
  table_tool_enabled: boolean;
  random_tool_enabled: boolean;
  /** Built-in `pdf` tool — `create` action generates PDFs from a
   *  structured spec (headings, paragraphs, lists, tables) and attaches
   *  them to the assistant message via the existing `PdfPreview`. v1 is
   *  ASCII-only (built-in Helvetica) and doesn't support image blocks
   *  or merging existing PDFs yet — `merge` returns a not-yet-supported
   *  error. */
  pdf_tool_enabled: boolean;
  /** One switch for all eight workspace filesystem tools. They additionally
   *  require the chat to have a directory picked — see `Session.workspace_root`.
   *  Picking one turns this on (`chatStore.pickWorkspace`). */
  workspace_tool_enabled: boolean;
  /** Whether a workspace without a `LOACHFILE.md` uses its `CLAUDE.md`, else
   *  its `AGENTS.md`, as project instructions. On by default; read by the
   *  backend on every turn and by `read_workspace_instructions`. */
  workspace_instructions_fallback: boolean;
  /** Agents & Skills → Skills master switch. Off: no skill catalogue, tools or
   *  instructions reach any model. */
  skills_enabled: boolean;
  /** Whether `run_skill_script` is offered. Every run still asks. */
  skill_scripts_enabled: boolean;
  /** Settings → Tools → Run scripts: whether `run_script` is offered, to
   *  run code the model writes or a script in the chat's workspace. Every
   *  run still asks. */
  run_script_enabled: boolean;
  /** Settings → Tools → Plan checklist: whether `update_plan` is offered,
   *  beside other tools only, for the model to keep a checklist of a
   *  multi-step task. On by default. */
  plan_checklist_enabled: boolean;
  /** Settings → Tools → Sub-agents: whether `delegate` is offered, beside
   *  other tools and when there's a saved agent to hand work to. On by
   *  default. */
  delegate_enabled: boolean;
  /** Settings → Tools → Search sources: whether `search_sources` is
   *  offered, in a chat with Library items or Space files to search. Off by
   *  default. */
  search_sources_enabled: boolean;
  /** Settings → Tools → Search chats: whether `search_chats` is offered,
   *  for the model to look through the user's other chats. Off by default. */
  search_chats_enabled: boolean;
  /** Settings → Tools → Web search: whether `web_search` and `fetch_page`
   *  are offered, never in Private Chat. Searches go to You.com, free
   *  without a key (`src-tauri/src/tools/web_search.rs`). Off by default. */
  web_search_enabled: boolean;
  /** Settings → Tools → Ask questions: whether `ask_user` is offered,
   *  beside other tools only, for the model to ask the user something
   *  partway through a reply. On by default. */
  ask_user_enabled: boolean;
  /** Routines → Pause all: no routine runs while it's on, and what came due
   *  meanwhile follows each routine's catch-up rule once it's off. */
  routines_paused: boolean;
  /** Settings → General (not on macOS, which always does it): closing the
   *  window keeps Loach running in the tray, so routines go on, instead of
   *  quitting. Read by the backend on each close. Off by default. */
  close_to_tray: boolean;
  /** How long Ollama keeps the resolved model resident in VRAM after each
   *  request (the `keep_alive` field). The default `"5m"` matches Ollama's
   *  own idle-unload timeout; longer values (or `"-1"` = until unloaded)
   *  stop the model being evicted between messages, so a reply after a pause
   *  skips the multi-second cold reload — at the cost of pinned VRAM.
   *  Ignored by OpenAI providers. */
  ollama_keep_alive: OllamaKeepAlive;
  /** Context window (`num_ctx`) an Ollama chat gets when neither it, its
   *  Space nor its model's Modelfile sets one — the bottom layer of
   *  `chatStore.layerParams`, capped at the model's own maximum
   *  (`defaultNumCtx`). Ignored by OpenAI providers. */
  default_num_ctx: number;
  /** Default value for the per-chat Thinking toggle. Applied as a baseline
   *  in `readSessionParams` so new chats (and chats that haven't touched
   *  the slider) inherit it. The per-chat Thinking switch in the parameter
   *  sidebar overrides it. Only meaningful for thinking-capable Ollama
   *  models — OpenAI providers ignore the field. */
  thinking_default: boolean;
  /** Default tone applied to every chat that hasn't picked one of its own.
   *  Stored as a string id matching `TONES` in `src/lib/tones.ts`; the empty
   *  / "default" id means "no style override". The per-chat override lives
   *  in uiStore (`toneIdBySession`) and falls back to this when unset. */
  default_tone_id: string;
  /** Flips to true after the user finishes (or dismisses) the first-launch
   *  onboarding flow. Default false; lives in the same KV settings table
   *  that `factory_reset` truncates, so a reset naturally re-fires the
   *  onboarding flow on next launch. */
  onboarding_completed: boolean;
  /** When true, Loach asks the update server once per launch whether a newer
   *  release exists and pops the "Update available" dialog if so. Off by
   *  default — the check is a network round-trip, and Loach stays
   *  offline-first unless the user opts in. Ignored on installs where the
   *  updater isn't supported (dev builds, plain binaries). */
  auto_check_updates: boolean;
  /** How long the app may sit idle before a configured app lock re-engages.
   *  Ignored when no lock is set up — there'd be nothing to unlock with.
   *  Activity is any pointer / key / wheel / touch event on the window.
   *  This and `lock_on_hide` are shared by every profile, as the lock is
   *  (`SHARED_SETTINGS` in `profiles.rs`), and a restore leaves them. */
  lock_idle_timeout: LockIdleTimeout;
  /** When true, a configured app lock re-engages as soon as the window is
   *  minimized or otherwise hidden. Keyed on `document.visibilityState`
   *  rather than window focus on purpose: a native save / open dialog steals
   *  focus but leaves the document visible, so a focus-based trigger would
   *  relock the app every time the user exported a chat or attached a file. */
  lock_on_hide: boolean;
  /** Internet cutoff: Loach reaches nothing beyond this computer and the
   *  local network. Shared by every profile too. The backend enforces it
   *  (`cutoff.rs`), except for updates, dictation and the HTML
   *  preview, which hold back here. */
  internet_cutoff: boolean;
  /** Connection serving the embedding model the Library's retrieval index
   *  uses (a connection id; unset means Ollama). */
  embedding_provider: ProviderId;
  /** Embedding model name, or `""` for none — retrieval then ranks by
   *  keyword only. */
  embedding_model: string;
  /** How images are scaled before they reach a model, as `ImageScaling`
   *  JSON; `""` means the built-in default (longest side 1024 px). Chats and
   *  Spaces can override it. See `src/lib/imageScaling.ts`. */
  image_scaling: string;
  /** The same for Library images, in chats and Spaces that don't set their
   *  own; `""` follows `image_scaling`. */
  library_image_scaling: string;
  /** Slash commands the user ran most recently, newest first, as a JSON
   *  string array (`["model","new"]`). Drives the "Recent" section at the
   *  top of the composer's `/` palette. Never shown in the Settings dialog
   *  — like `default_provider` / `default_model` it's last-used state that
   *  happens to live in the same KV table. Encode/decode via
   *  `src/lib/commands/recency.ts`; `""` means no history yet. */
  recent_commands: string;
  /** The welcome screen's pill layout — snippets pinned to slots, and
   *  whether open slots show suggestions — as JSON. `""` is the default (all
   *  suggestions). Encode/decode via `src/lib/homePills.ts`. */
  home_pills: string;
  /** The model picked in Writer, as `model:<provider>:<id>`; `""` is the one
   *  a new chat starts on. */
  writer_model: string;
  /** Writer suggests the rest of a sentence when the user pauses in it, with
   *  a local model. */
  writer_suggestions: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  background_style: "gradient",
  font_size: "normal",
  ollama_auto_launch: false,
  builtin_offer_dismissed: false,
  global_system_prompt: "",
  default_provider: "ollama",
  default_model: "",
  default_model_choice: "recent",
  default_model_preload: false,
  user_name: "",
  temporal_awareness: true,
  global_memory_enabled: false,
  auto_title_enabled: true,
  web_fetch_enabled: false,
  calculate_tool_enabled: false,
  datetime_tool_enabled: false,
  count_tool_enabled: false,
  hash_tool_enabled: false,
  uuid_tool_enabled: false,
  base64_tool_enabled: false,
  json_tool_enabled: false,
  unit_convert_tool_enabled: false,
  diff_text_tool_enabled: false,
  sort_tool_enabled: false,
  ip_tool_enabled: false,
  regex_tool_enabled: false,
  table_tool_enabled: false,
  random_tool_enabled: false,
  pdf_tool_enabled: false,
  workspace_tool_enabled: false,
  workspace_instructions_fallback: true,
  skills_enabled: false,
  skill_scripts_enabled: false,
  run_script_enabled: false,
  plan_checklist_enabled: true,
  delegate_enabled: true,
  search_sources_enabled: false,
  search_chats_enabled: false,
  web_search_enabled: false,
  ask_user_enabled: true,
  routines_paused: false,
  close_to_tray: false,
  ollama_keep_alive: "5m",
  default_num_ctx: 16384,
  thinking_default: true,
  default_tone_id: "default",
  onboarding_completed: false,
  auto_check_updates: false,
  lock_idle_timeout: "off",
  lock_on_hide: false,
  internet_cutoff: false,
  embedding_provider: "ollama",
  embedding_model: "",
  image_scaling: "",
  library_image_scaling: "",
  recent_commands: "",
  home_pills: "",
  writer_model: "",
  writer_suggestions: false,
};

/** Coarse host capacity from the Rust `system_info` command, which the
 *  built-in engine's setup shows. Kept in sync with `src-tauri/src/commands.rs::SystemInfo`. */
export interface SystemInfo {
  total_ram_bytes: number;
  available_ram_bytes: number;
  /** Null when no mounted disk contains the app data dir — treat as
   *  "unknown", never as "no space". */
  free_disk_bytes: number | null;
  /** Dedicated VRAM of the most capable discrete GPU, or null when there is
   *  none we can read. Null on macOS by design: unified memory means
   *  `total_ram_bytes` already describes the GPU's budget. */
  vram_bytes: number | null;
  /** Adapter name for display, e.g. "NVIDIA GeForce RTX 4060". Null whenever
   *  `vram_bytes` is. */
  gpu_name: string | null;
}

/** Shape returned by the Rust `fetch_url` command. Kept in sync with
 *  `src-tauri/src/tools/fetch_url.rs::FetchedPage`. */
export interface FetchedPage {
  url: string;
  final_url: string;
  title: string | null;
  text: string;
  content_type: string;
  bytes: number;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Models — details, Loach's own settings, the built-in engine's downloads
// ---------------------------------------------------------------------------

/** What `model_details` says of a model. Mirrors
 *  `src-tauri/src/providers/mod.rs::ModelDetails`. */
export interface ModelDetails {
  /** The provider's own defaults, one `name value` per line (an Ollama
   *  model's PARAMETER lines, read by `lib/modelParams.ts`); null for the
   *  built-in engine and OpenAI-compatible servers. */
  parameters: string | null;
  /** Capability tags (`thinking`, `tools`, `vision`, …); null when the
   *  provider doesn't say — features gated on one then count it as off. */
  capabilities: string[] | null;
  /** The longest context the model takes, in tokens, when known. */
  context_max: number | null;
  /** Short facts for display: family, parameter size, quantization and
   *  format (Ollama); the checkpoint (built-in engine). */
  facts: string[];
}

/** A model's settings in Loach (the Model settings editor), one per
 *  connection and model. Mirrors `src-tauri/src/db.rs::ModelSettings`. */
export interface ModelSettings {
  provider_id: ProviderId;
  model_id: string;
  /** Joins the system prompt of every chat with the model. */
  system_prompt: string | null;
  /** `Partial<GenerationParams>` as JSON (`think` included): the layer a
   *  send puts over the provider's defaults, under the Space's and chat's. */
  params_json: string | null;
  updated_at: number;
}

/** A variant (quantization) of a Hugging Face repo, as
 *  `builtin_variants` lists it. */
export interface HfVariant {
  name: string;
  size_bytes: number;
  sharded: boolean;
}

/** What a Hugging Face GGUF repo offers the built-in engine. Mirrors
 *  `src-tauri/src/engine/client.rs::Variants`. */
export interface HfVariants {
  checkpoint: string;
  recipe: string;
  repo_kind: string;
  suggested_name: string;
  suggested_labels: string[];
  mmproj_files: string[];
  variants: HfVariant[];
}

/** A model of Lemonade's catalog the built-in engine can download by its
 *  name. Mirrors `src-tauri/src/providers/builtin.rs::CatalogModel`. */
export interface LemonadeModel {
  id: string;
  /** `owner/repo:variant`. */
  checkpoint: string;
  size: number | null;
  /** `huggingface` or `modelscope`. */
  source: string | null;
}

/** A Hugging Face model for `modelPull` to register and download. Mirrors
 *  `src-tauri/src/engine/client.rs::HfSource`. */
export interface HfSource {
  /** `owner/repo:VARIANT`. */
  checkpoint: string;
  mmproj?: string | null;
  embedding?: boolean;
}

/** An unfinished download the built-in engine holds (paused, or one a
 *  reload lost track of). Mirrors `providers/builtin.rs::Download`. */
export interface BuiltinDownload {
  model: string;
  status: string;
  running: boolean;
  total: number;
  completed: number;
}

/** The built-in engine's models folder and its size on disk. */
export interface BuiltinStorage {
  path: string;
  bytes: number;
}

/** Event emitted on the `admin://{stream_id}` channel during a long-running
 *  model pull or the engine install. Mirrors
 *  `src-tauri/src/stream.rs::AdminEvent`. */
export type AdminEvent =
  | {
      kind: "progress";
      status: string;
      digest?: string;
      total?: number;
      completed?: number;
    }
  | { kind: "done" }
  /** User cancelled the admin op mid-flight. A pull may have left partial
   *  files on the provider's side; the UI surfaces this
   *  as "Cancelled" rather than "Done" so the user doesn't think the
   *  partial work succeeded. */
  | { kind: "cancelled" }
  /** The user paused a download (`modelPullControl`). What it fetched so
   *  far is kept: pulling the same model again resumes from it. */
  | { kind: "paused" }
  | { kind: "error"; message: string };

/** The built-in engine's state (`src-tauri/src/engine/mod.rs::EngineState`).
 *  `unsupported` carries why this system can't run it (no build for the
 *  platform, or Linux below glibc 2.38); `starting` also covers the backoff
 *  before a restart after a crash. */
export type EngineState =
  | { state: "unsupported"; reason: string }
  | { state: "not_installed" }
  | { state: "installing"; step: "download" | "verify" | "extract" | "start" | "backend" }
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "ready"; port: number }
  | { state: "failed"; error: string };

/** What installing the engine would download and where it would go
 *  (`src-tauri/src/engine/mod.rs::EnginePlan`), for the setup screen. */
export interface EnginePlan {
  version: string;
  /** The engine archive, from `github.com/<engine_repo>`. */
  engine_bytes: number;
  engine_repo: string;
  /** The llama.cpp builds the engine may pick, per backend, also from GitHub. */
  backends: { backend: string; min_bytes: number; max_bytes: number }[];
  folder: string;
  models_folder: string;
}

/** What `engine_status` returns and the `engine://status` event carries
 *  (`src-tauri/src/engine/mod.rs::EngineStatus`). */
export type EngineStatus = EngineState & {
  /** The installed engine version, if any. */
  version: string | null;
  /** The version this Loach build pins. */
  pinned_version: string;
  /** An older engine is installed than this build pins. */
  update_available: boolean;
  /** The llama.cpp backend installed for it: `cuda`, `vulkan`, `cpu`, `metal`. */
  backend: string | null;
};

// ---------------------------------------------------------------------------
// MCP (Model Context Protocol)
// ---------------------------------------------------------------------------

/** How Loach reaches an MCP server: POST JSON-RPC to a URL (Streamable
 *  HTTP), or spawn a local process and talk over its pipes (stdio). */
export type McpTransport = "http" | "stdio";

/** An MCP server row as persisted in SQLite. Which connection fields are
 *  meaningful depends on `transport`: `url` + `headers_json` for HTTP,
 *  `command` + `args_json` + `env_json` for stdio. The JSON blobs arrive as
 *  strings and are parsed lazily in `mcpStore`. */
export interface McpServer {
  id: string;
  name: string;
  transport: McpTransport;
  url: string;
  /** JSON-encoded `Record<string, string>`. */
  headers_json: string | null;
  command: string | null;
  /** JSON-encoded `string[]`. */
  args_json: string | null;
  /** JSON-encoded `Record<string, string>`. */
  env_json: string | null;
  /** When true, tool calls from this server skip the per-call prompt. */
  auto_approve: boolean;
  /** JSON-encoded `string[]` of raw tool names the user answered "Always
   *  allow" for from the in-chat prompt. */
  allowed_tools_json: string | null;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

/** Shape the Settings editor hands to `mcp_save` / `mcp_test`. Strings are
 *  trimmed and validated on the Rust side; `id` being undefined means
 *  "create new". `transport` defaults to `"http"` when omitted. */
export interface McpServerInput {
  id?: string;
  name: string;
  transport?: McpTransport;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  auto_approve?: boolean;
  allowed_tools?: string[];
  enabled?: boolean;
}

export interface McpTool {
  name: string;
  description: string | null;
}

/** Result of `mcp_test` — a connectivity probe that does
 *  `initialize` + `tools/list`. On failure, `ok === false` and `error`
 *  carries a human-readable reason. */
export interface McpTestResult {
  ok: boolean;
  server_name: string | null;
  server_version: string | null;
  protocol_version: string | null;
  tools: McpTool[];
  error: string | null;
}

/** Result of `mcp_tools` — the catalogue a chat turn would get, from the
 *  running servers. `errors` says, per server, why its tools couldn't be
 *  listed. */
export interface McpToolsOverview {
  tools: Array<{
    server_id: string;
    server_name: string;
    name: string;
    description: string | null;
  }>;
  /** By server id: names aren't unique. */
  errors: Array<{ server_id: string; name: string; error: string }>;
}

// ---------------------------------------------------------------------------
// Data tab (export / import / wipe)
// ---------------------------------------------------------------------------

/** Per-table row-count breakdown returned from a successful `import_data_json`.
 *  Powers the post-import toast ("Imported 12 chats · 145 messages · …"). */
export interface ImportStats {
  sessions: number;
  folders: number;
  messages: number;
  spaces: number;
  space_files: number;
  space_memories: number;
  global_memories: number;
  snippets: number;
  snippet_variables: number;
  snippet_fill_values: number;
  mcp_servers: number;
  settings: number;
  library_items: number;
  library_datasets: number;
  agents: number;
  routines: number;
  documents: number;
  /** Rows of the file that weren't restored: damaged, or their chat, Space or
   *  other parent isn't in it. */
  left_out: number;
  /** MCP servers brought back switched off: stdio ones waiting for this
   *  install's consent, and hosts that couldn't be screened. */
  mcp_disabled: string[];
  /** MCP servers renamed to fit the naming rule, as `"old" → "new"`. */
  mcp_renamed: string[];
  /** Connections whose base URL the backup would have changed, kept as they
   *  are because an API key is stored for them. */
  provider_urls_kept: string[];
  /** Connections brought back switched off: the export left a password or
   *  other values out of their URL, and this install doesn't have them. */
  connections_disabled: string[];
  /** Routines brought back switched off, by name: they weren't on here. */
  routines_disabled: string[];
}

/** Storage usage for the Settings → Data tile, from `storage_stats`.
 *
 *  Two size notions, deliberately not mixed:
 *
 *  - `db_bytes` / `wal_bytes` are filesystem truth.
 *  - The `*_bytes` buckets are logical text lengths per area. They're
 *    comparable to each other but always total less than `db_bytes`, since
 *    they exclude page overhead and indexes. */
export interface StorageStats {
  db_path: string;
  db_bytes: number;
  wal_bytes: number;

  sessions: number;
  messages: number;
  spaces: number;
  space_files: number;
  snippets: number;
  mcp_servers: number;
  library_items: number;
  documents: number;

  message_bytes: number;
  attachment_bytes: number;
  space_bytes: number;
  /** Library bodies plus the retrieval index (chunks + embeddings). */
  library_bytes: number;
  /** Writer's documents and their earlier versions. */
  document_bytes: number;
  other_bytes: number;
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/** A document of the Writer page, with its text. See
 *  `src-tauri/src/db/documents.rs`. */
export interface WriterDocument {
  id: string;
  /** Empty until the user or the model names it: `documentName` gives its
   *  first line. */
  title: string;
  content: string;
  /** `"markdown"` for text, else the language of a code document. */
  language: string;
  instructions: string;
  created_at: number;
  /** When the text last changed; a new title doesn't count. */
  updated_at: number;
}

/** A document as the list shows it. */
export interface WriterDocumentMeta extends Omit<WriterDocument, "content" | "instructions"> {
  /** The start of its text. */
  excerpt: string;
  words: number;
  chars: number;
  lines: number;
}

/** What a save changes; the rest stays. */
export type WriterDocumentPatch = Partial<Pick<WriterDocument, "title" | "content" | "language" | "instructions">>;

/** An earlier version of a document, without its text. */
export interface WriterVersion {
  id: string;
  /** What it was kept before; `"time"` for a change while writing. */
  reason: "ai" | "restore" | "time";
  words: number;
  /** When its text was last changed. */
  saved_at: number;
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

/** `text` — written in the Library; `file` — uploaded; `link` — a web page
 *  fetched once and kept as a dated snapshot. */
export type LibraryItemKind = "text" | "file" | "link";

/** A Library item without its body, as listed. Mirrors
 *  `db::library::LibraryItemMeta`. */
export interface LibraryItemMeta {
  id: string;
  kind: LibraryItemKind;
  title: string;
  mime: string;
  media: "text" | "image";
  /** Size of the original (file / page bytes, or the text's length). */
  size: number;
  /** Characters of extracted text — 0 for images. */
  chars: number;
  /** The opening of the text, for cards. Empty for images. */
  preview: string;
  url: string | null;
  fetched_at: number | null;
  /** Lowercase hex SHA-256 of the body — duplicate detection. */
  content_hash: string;
  /** Extraction or fetching hit a cap; the body is incomplete. */
  truncated: boolean;
  /** Retrieval chunks, and how many carry an embedding from the current
   *  model. */
  chunks: number;
  embedded: number;
  created_at: number;
  updated_at: number;
}

/** A Library item with its body: text, or base64 for images. */
export interface LibraryItem extends Omit<LibraryItemMeta, "chars" | "preview" | "chunks" | "embedded"> {
  content: string;
}

export interface LibraryDataset {
  id: string;
  name: string;
  description: string;
  /** Members, in order. */
  item_ids: string[];
  created_at: number;
  updated_at: number;
}

/** A Library item or dataset linked into a Space or chat. Exactly one of
 *  `item_id` / `dataset_id` is set. */
export interface LibrarySource {
  id: string;
  owner_id: string;
  item_id: string | null;
  dataset_id: string | null;
  enabled: boolean;
  position: number;
  created_at: number;
}

export type LibrarySourceOwner = "space" | "session" | "agent";

export interface LibraryUsage {
  /** Names of Spaces linking the items / datasets directly. */
  spaces: string[];
  /** Chats linking them directly. */
  chats: number;
  /** Names of agents linking them. */
  agents: string[];
}

/** Progress of the background retrieval indexer (`library://index`). */
export interface IndexStatus {
  /** `provider:model` the index embeds with; null = keyword-only. */
  model: string | null;
  total: number;
  embedded: number;
  busy: boolean;
  error: string | null;
}

/** A document `rag_search` may draw from. */
export interface RagDocRef {
  kind: "library" | "space_file";
  id: string;
}

export interface RagHit {
  doc_kind: "library" | "space_file";
  doc_id: string;
  seq: number;
  text: string;
  score: number;
}

export interface RagSearchResult {
  hits: RagHit[];
  method: "hybrid" | "keyword" | "overview";
  warning: string | null;
}
