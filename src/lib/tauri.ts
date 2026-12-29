import { Channel, convertFileSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { activeProfileId } from "@/lib/profiles";
import { IS_LINUX } from "@/lib/shortcuts";
import type {
  AdminEvent,
  Agent,
  AgentFields,
  AgentUsage,
  ClaimedRoutineRun,
  ImportedAgent,
  BuiltinToolInfo,
  ChatLabel,
  ChatRequest,
  ChatToolsSize,
  EnginePlan,
  EngineStatus,
  FetchedPage,
  Folder,
  GlobalMemory,
  ImportStats,
  IndexStatus,
  LibraryDataset,
  LibraryItem,
  LibraryItemKind,
  LibraryItemMeta,
  LibrarySource,
  LibrarySourceOwner,
  LibraryUsage,
  McpServer,
  McpServerInput,
  McpTestResult,
  McpToolsOverview,
  ToolApprovalDecision,
  Message,
  MessageHit,
  ModelInfo,
  ModelDetails,
  ModelSettings,
  HfSource,
  HfVariants,
  LemonadeModel,
  BuiltinDownload,
  BuiltinStorage,
  ProviderConnection,
  ProviderId,
  ProviderInput,
  ProviderTestArgs,
  RagDocRef,
  RagSearchResult,
  RetrievalMode,
  Routine,
  RoutineFinishStatus,
  RoutineInput,
  RoutineRun,
  Session,
  SkillCatalog,
  Snippet,
  SnippetFillValue,
  SnippetVariable,
  Space,
  SpaceContext,
  SpaceFile,
  SpaceMemory,
  StorageStats,
  StreamEvent,
  SystemInfo,
  WorkspaceInstructions,
  WriterDocument,
  WriterDocumentMeta,
  WriterDocumentPatch,
  WriterVersion,
} from "@/types";

/** `value` with half of a cut emoji (a lone surrogate) in any of its strings
 *  replaced by U+FFFD. Pasted text can hold one, and it fails the IPC's JSON
 *  decode: the message, memory or note with it could never be saved or sent.
 *  Returned as it is when there is none. */
export function wellFormed<T>(value: T): T;
export function wellFormed(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) {
    const next = value.map((v) => wellFormed(v));
    return next.some((v, i) => v !== value[i]) ? next : value;
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    const next = entries.map(([k, v]) => [k, wellFormed(v)] as const);
    return next.some(([, v], i) => v !== entries[i][1]) ? Object.fromEntries(next) : value;
  }
  return value;
}

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return tauriInvoke<T>(command, args && wellFormed(args));
}

/**
 * True when the JS bundle is hosted inside the Tauri WebView. False when
 * served from a plain browser (e.g. Vite preview, mockup mode), in which
 * case backend calls become safe no-ops so the UI still renders.
 */
export const isTauri =
  typeof window !== "undefined" &&
  ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

function notInTauri<T>(fallback: T): Promise<T> {
  return Promise.resolve(fallback);
}

/** `invoke` for a command whose events `unlisten` was subscribed for first.
 *  A rejected start returns no handle, so the caller never gets the
 *  `unlisten` either — drop the listener here, or each failed start leaked
 *  one. */
async function invokeOrUnlisten<T>(
  unlisten: UnlistenFn,
  cmd: string,
  args: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    unlisten();
    throw e;
  }
}

/**
 * Hand a URL to the OS browser, or to a new tab when running outside the
 * Tauri shell.
 *
 * The five surfaces that link out (markdown links, Settings, Onboarding,
 * Share, Updates) each grew their own copy of this, and they had drifted:
 * only one guarded against an empty href, and only one fell back to
 * `window.open` when the shell plugin threw. This is the union of the two —
 * the safest behaviour of the set.
 *
 * Callers are responsible for deciding whether a URL is *allowed* to be
 * opened; `Markdown.shouldOpenExternally` screens untrusted model output
 * against a scheme allow-list before calling here.
 */
export async function openExternal(url: string): Promise<void> {
  if (!url || url === "#") return;
  if (isTauri) {
    try {
      if (IS_LINUX) {
        // The plugin would start the browser with the AppImage's environment.
        await invoke("open_link", { url });
        return;
      }
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
      return;
    } catch {
      /* shell plugin unavailable — fall through to the browser path */
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Open the licenses of the third-party software in Loach. */
export function openThirdPartyLicenses(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("open_third_party_licenses");
}

/** The clipboard's text. On Linux from the backend: WebKitGTK refuses
 *  `readText()` even on a click. */
export function readClipboardText(): Promise<string> {
  if (isTauri && IS_LINUX) return invoke("clipboard_read_text");
  return navigator.clipboard.readText();
}

/** Mint a unique-ish id for the no-backend fallback path. `Date.now()` alone
 *  collides on rapid double-clicks (two "New chat" presses in the same
 *  millisecond ship the same id and trip React's duplicate-key warning in the
 *  sidebar); appending a random suffix sidesteps that. Browser-preview only —
 *  production runs always hit the Tauri backend and get real UUIDs. */
function mockId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ------------ sessions ------------

export function listSessions(): Promise<Session[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_sessions");
}

export function createSession(args: {
  title?: string;
  provider: string;
  model: string;
  system_prompt?: string | null;
  space_id?: string | null;
  /** Agent the chat starts as. */
  agent_id?: string | null;
}): Promise<Session> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Session>({
      id: mockId("mock"),
      title: args.title ?? "New chat",
      provider: args.provider as Session["provider"],
      model: args.model,
      system_prompt: args.system_prompt ?? null,
      params_json: null,
      space_id: args.space_id ?? null,
      pinned_at: null,
      archived_at: null,
      forked_from_session_id: null,
      label: null,
      folder_id: null,
      workspace_root: null,
      retrieval_mode: null,
      image_scaling_json: null,
      agent_id: args.agent_id ?? null,
      routine_id: null,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("create_session", { args });
}

/** Branch a chat. When `up_to_message_id` is omitted, every message in the
 *  source is copied; when set, the fork stops after that message (inclusive).
 *  The returned `Session` has `forked_from_session_id` pointing at the
 *  source so the header can render the "Forked from …" badge. */
export function forkSession(args: {
  source_session_id: string;
  up_to_message_id?: string | null;
}): Promise<Session> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Session>({
      id: mockId("mock-fork"),
      title: "Forked chat",
      provider: "ollama",
      model: "",
      system_prompt: null,
      params_json: null,
      space_id: null,
      pinned_at: null,
      archived_at: null,
      forked_from_session_id: args.source_session_id,
      label: null,
      folder_id: null,
      workspace_root: null,
      retrieval_mode: null,
      image_scaling_json: null,
      agent_id: null,
      routine_id: null,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("fork_session", { args });
}

export function renameSession(id: string, title: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("rename_session", { id, title });
}

export function pinSession(id: string, pinned: boolean): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("pin_session", { id, pinned });
}

export function archiveSession(id: string, archived: boolean): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("archive_session", { id, archived });
}

export function deleteSession(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_session", { id });
}

/** Persist a session's (provider, model) pair. Used by the chat header's
 *  model dropdown so a swap survives a reload. */
export function updateSessionModel(args: {
  id: string;
  provider: string;
  model: string;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_session_model", { args });
}

/** Persist the per-session "Custom instructions" textarea. Empty string is
 *  stored as empty (not null) so the textarea's exact contents round-trip. */
export function updateSessionSystemPrompt(args: {
  id: string;
  prompt: string;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_session_system_prompt", { args });
}

/** Persist the per-session generation-parameter override. Pass `null` to
 *  clear the override entirely (session falls back to model + app defaults). */
export function updateSessionParams(args: {
  id: string;
  params_json: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_session_params", { args });
}

/** Persist the chat's colour label. Pass `null` to clear it. */
export function updateSessionLabel(args: {
  id: string;
  label: ChatLabel | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_session_label", { args });
}

/** File a chat under a folder, or pull it back out with `null`. */
export function setSessionFolder(args: {
  id: string;
  folder_id: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_session_folder", { args });
}

/** Move a chat into a Space, or out of any Space with `null`. */
export function setSessionSpace(args: {
  id: string;
  space_id: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_session_space", { args });
}

/** Open the native folder picker and scope this chat's filesystem tools to
 *  what the user chooses. Resolves to the stored (canonical) path, or null
 *  if they cancelled.
 *
 *  There is deliberately no "set the workspace to this path" wrapper: the
 *  backend only accepts a directory that came out of its own dialog, so the
 *  renderer never names one. See `commands::pick_session_workspace`. */
export function pickSessionWorkspace(sessionId: string): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("pick_session_workspace", { sessionId });
}

/** Drop a chat's workspace directory. The filesystem tools leave the
 *  model's catalogue on the next turn. */
export function clearSessionWorkspace(sessionId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("clear_session_workspace", { sessionId });
}

/** Show a chat's workspace directory in the OS file manager. By session id,
 *  like picking — the renderer never names a path. Rejects when the folder
 *  no longer exists. */
export function openSessionWorkspace(sessionId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("open_session_workspace", { sessionId });
}

/** The chat's project instructions (`LOACHFILE.md`, else `CLAUDE.md`, else
 *  `AGENTS.md`) as the next turn will see them — clipped the same way — or
 *  null when the workspace has none. Display only: the workspace badge and
 *  the context usage estimate. The backend re-reads the file on every turn
 *  regardless. */
export function readWorkspaceInstructions(
  sessionId: string,
): Promise<WorkspaceInstructions | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("read_workspace_instructions", { sessionId });
}

/** The tool definitions the chat's next send will carry, for the context
 *  usage estimate. MCP tools count once a send has listed them: this never
 *  starts a server. */
export function chatToolsSize(sessionId: string): Promise<ChatToolsSize> {
  if (!isTauri) return notInTauri({ count: 0, chars: 0, skills_chars: 0 });
  return invoke("chat_tools_size", { sessionId });
}

// ------------ agents ------------

/** Every saved agent, by name. Built-in agents aren't listed: they live in
 *  `src/lib/agents.ts`. */
export function listAgents(): Promise<Agent[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_agents");
}

export function createAgent(fields: AgentFields): Promise<Agent> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Agent>({ id: mockId("mock-agent"), ...fields, workspace_root: null, created_at: now, updated_at: now });
  }
  return invoke("create_agent", { fields });
}

export function updateAgent(id: string, fields: AgentFields): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_agent", { id, fields });
}

/** Delete a saved agent. Its chats and Spaces go back to no agent. */
export function deleteAgent(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_agent", { id });
}

/** Run a chat as `agentId`, or as no agent with `null`. Stores the id only:
 *  the caller switches the chat's model and settings. Resolves to the folder
 *  the chat got from the agent — when it had none and the agent has one —
 *  else null. */
export function setSessionAgent(id: string, agentId: string | null): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("set_session_agent", { id, agentId });
}

/** How many chats and Spaces name each agent. */
export function agentUsage(): Promise<AgentUsage[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("agent_usage");
}

/** Pick a folder in an agent's editor, or in a new routine's (`agentId`
 *  null), in the native dialog. The app holds it until Save claims it for
 *  the agent, or the routine, by `token`; `path` is to show.
 *  Null if they cancelled. As with a chat's, there's no way to name the
 *  folder from here. */
export function pickAgentWorkspace(agentId: string | null): Promise<{ token: string; path: string } | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("pick_agent_workspace", { agentId });
}

/** Let go of a folder picked in an agent's or a new routine's editor that
 *  closed without saving. */
export function discardAgentWorkspace(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("discard_agent_workspace");
}

/** Give an agent, on Save, the folder picked in its editor. Resolves to the
 *  folder. */
export function claimAgentWorkspace(agentId: string, token: string): Promise<string> {
  if (!isTauri) return notInTauri("");
  return invoke("claim_agent_workspace", { agentId, token });
}

/** Take a saved agent's folder away. Chats that got it keep it. */
export function clearAgentWorkspace(agentId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("clear_agent_workspace", { agentId });
}

/** Save a saved agent as a Markdown file where the user picks. Resolves to
 *  the path, or null if they cancelled. */
export function exportAgent(id: string): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("export_agent", { id });
}

/** Read an agent file the user picks — nothing is saved — or null if they
 *  cancelled. */
export function importAgent(): Promise<ImportedAgent | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("import_agent");
}

/** Start new chats in a Space as `agentId`, or as no agent with `null`. */
export function setSpaceDefaultAgent(id: string, agentId: string | null): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_space_default_agent", { id, agentId });
}

/** Every built-in tool an agent's tool list can name. */
export function agentBuiltinTools(): Promise<BuiltinToolInfo[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("agent_builtin_tools");
}

// ------------ skills ------------

/** Every installed Agent Skill, read from disk now. */
export function listSkills(): Promise<SkillCatalog> {
  if (!isTauri) return notInTauri({ skills: [], problems: [] });
  return invoke("skills_list");
}

export function setSkillEnabled(name: string, enabled: boolean): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("skill_set_enabled", { name, enabled });
}

/** Pick a skill folder and copy it into Loach's skills folder. Resolves to
 *  the skill's name, or null if the dialog was cancelled. */
export function importSkill(): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("skill_import");
}

export function openSkillsFolder(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("skills_open_folder");
}

/** The skills switched on in a chat, oldest first. */
export function sessionSkills(sessionId: string): Promise<string[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("session_skills", { sessionId });
}

/** Switch a skill on or off in a chat. Switching on rejects a name that
 *  isn't an enabled skill. */
export function setSessionSkill(sessionId: string, name: string, active: boolean): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("session_skill_set", { sessionId, name, active });
}

export function exportSession(id: string, format: "md"): Promise<string> {
  if (!isTauri) return notInTauri("");
  return invoke("export_session", { id, format });
}

// ------------ folders ------------

export function listFolders(): Promise<Folder[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_folders");
}

export function createFolder(name: string): Promise<Folder> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Folder>({
      id: mockId("mock-folder"),
      name,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("create_folder", { name });
}

export function renameFolder(id: string, name: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("rename_folder", { id, name });
}

/** Delete a folder. Its chats survive and return to the date-grouped list. */
export function deleteFolder(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_folder", { id });
}

// ------------ routines ------------
//
// Saved prompts sent on a schedule while Loach runs. The backend keeps the
// clock and the run history; the renderer polls `claimDueRoutines` and sends
// each claimed run's prompt into the chat the backend made for it. See
// `src-tauri/src/routines/mod.rs`.

/** Every routine, oldest first, each with its newest run. */
export function listRoutines(): Promise<Routine[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("routines_list");
}

/** Create a routine (no `id`) or update one. Rejects with a message to show
 *  when the input can't be saved. */
export function saveRoutine(input: RoutineInput): Promise<Routine> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Routine>({
      ...input,
      id: input.id ?? mockId("mock-routine"),
      workspace_root: null,
      session_id: null,
      folder_id: null,
      next_run_at: null,
      created_at: now,
      updated_at: now,
      last_run: null,
    });
  }
  return invoke("routine_save", { input });
}

/** Delete a routine and its run history. Its chats stay as ordinary chats. */
export function deleteRoutine(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("routine_delete", { id });
}

/** Switch a routine on or off. Resolves to it as saved, or null when it no
 *  longer exists. */
export function setRoutineEnabled(id: string, enabled: boolean): Promise<Routine | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("routine_set_enabled", { id, enabled });
}

/** Pick the folder a routine's run chats get, its "Same chat" chat at once,
 *  in the native picker. Resolves to the stored path, or null when the user
 *  cancels. As with a chat's,
 *  there's no "set this path" wrapper: see `pickSessionWorkspace`. */
export function pickRoutineFolder(id: string): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("routine_pick_folder", { id });
}

/** Give a new routine, on Create, the folder picked in its editor
 *  (`pickAgentWorkspace`). */
export function claimRoutineFolder(id: string, token: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("routine_claim_folder", { id, token });
}

/** Take a routine's folder away, and its "Same chat" chat's with it. */
export function clearRoutineFolder(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("routine_clear_folder", { id });
}

/** A routine's runs, newest first (50 unless `limit` says otherwise). */
export function listRoutineRuns(routineId: string, limit?: number): Promise<RoutineRun[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("routine_runs", { routineId, limit: limit ?? null });
}

/** The renderer's poll. Every call counts towards Loach watching the clock;
 *  only one with `idle` (a reply could start now) claims what's due. */
export function claimDueRoutines(idle: boolean): Promise<ClaimedRoutineRun[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("routines_claim_due", { idle });
}

/** Start a run of a routine now, whatever its schedule. */
export function runRoutineNow(id: string): Promise<ClaimedRoutineRun> {
  if (!isTauri) return Promise.reject(new Error("Routines run only in the Loach app."));
  return invoke("routine_run_now", { id });
}

/** Record how a run ended. Resolves to the run, or null when it wasn't
 *  running any more (a reload marked it interrupted). */
export function finishRoutineRun(
  runId: string,
  status: RoutineFinishStatus,
  detail?: string,
): Promise<RoutineRun | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("routine_finish_run", { runId, status, detail: detail ?? null });
}

/** Mark runs an earlier window left running as interrupted. Called once at
 *  startup; resolves to how many it marked. */
export function reconcileRoutines(): Promise<number> {
  if (!isTauri) return notInTauri(0);
  return invoke("routines_reconcile");
}

// ------------ writer ------------

/** Writer's documents without their text, the last one written in first. */
export function listDocuments(): Promise<WriterDocumentMeta[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("documents_list");
}

/** A document with its text, or null once it's deleted. */
export function getDocument(id: string): Promise<WriterDocument | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("document_get", { id });
}

export function createDocument(args: { title: string; content: string; language: string }): Promise<WriterDocumentMeta> {
  if (!isTauri) return Promise.reject(new Error("Writer saves documents only in the Loach app."));
  return invoke("document_create", args);
}

/** Save what `patch` holds of a document. The text it replaces is kept as a
 *  version every ten minutes, and always with `keep`. Resolves to null when
 *  the document no longer exists. */
export function updateDocument(
  id: string,
  patch: WriterDocumentPatch,
  keep?: "ai" | "restore",
): Promise<WriterDocumentMeta | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("document_update", { id, patch, keep: keep ?? null });
}

/** Delete a document and its versions. */
export function deleteDocument(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("document_delete", { id });
}

/** A document's earlier versions, newest first. */
export function listDocumentVersions(id: string): Promise<WriterVersion[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("document_versions", { id });
}

/** The text of one version, or null once it's gone. */
export function getDocumentVersion(versionId: string): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("document_version_get", { versionId });
}

// ------------ messages ------------

/** A chat's messages, their attachments listed without contents (`omitted`)
 *  — see `loadAttachments`. */
export function listMessages(sessionId: string): Promise<Message[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_messages", { sessionId });
}

/** One message's `attachments_json` with contents, or null when it has none. */
export function messageAttachments(sessionId: string, messageId: string): Promise<string | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("message_attachments", { sessionId, messageId });
}

/** Per-session message counts (`{ sessionId: count }`). A session with zero
 *  messages is absent from the map — callers treat a missing key as 0. Used
 *  for the startup empty-session cull without loading every transcript. */
export function sessionMessageCounts(): Promise<Record<string, number>> {
  if (!isTauri) return notInTauri<Record<string, number>>({});
  return invoke("session_message_counts", {});
}

/** Substring search across every live chat's transcript, newest hit first.
 *  Backs the Cmd/Ctrl-K palette's message results — the frontend only holds
 *  the *active* chat's messages, so this is the only way to search the rest.
 *  Archived chats, `system` notices and hidden imported rows are out of
 *  scope; see `Database::search_messages` for why. */
export function searchMessages(
  query: string,
  limit?: number,
): Promise<MessageHit[]> {
  if (!isTauri) return notInTauri<MessageHit[]>([]);
  return invoke("search_messages", { query, limit });
}

export function appendMessage(args: {
  session_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  attachments_json?: string | null;
  /** Ids of the messages this one takes the place of (an edited prompt),
   *  deleted in the same transaction. */
  replaces?: string[];
}): Promise<Message> {
  if (!isTauri) {
    return notInTauri<Message>({
      id: mockId("mock"),
      session_id: args.session_id,
      role: args.role,
      content: args.content,
      thinking: null,
      attachments_json: args.attachments_json ?? null,
      metrics_json: null,
      tool_calls_json: null,
      compacted_at: null,
      import_group: null,
      import_hidden: false,
      pinned_at: null,
      created_at: Date.now(),
    });
  }
  return invoke("append_message", { args });
}

/** Insert a batch of imported messages as one group (one collapsible card in
 *  the transcript, removable as a unit). `hidden` folds the card out of the
 *  transcript while the content still reaches the model. Returns the created
 *  rows so the caller can splice them straight into the in-memory list. */
export function importMessages(args: {
  session_id: string;
  messages: { role: "user" | "assistant" | "system"; content: string }[];
  hidden: boolean;
}): Promise<Message[]> {
  if (!isTauri) {
    const group = mockId("import");
    const base = Date.now();
    return notInTauri<Message[]>(
      args.messages.map((m, i) => ({
        id: mockId("mock"),
        session_id: args.session_id,
        role: m.role,
        content: m.content,
        thinking: null,
        attachments_json: null,
        metrics_json: null,
        tool_calls_json: null,
        compacted_at: null,
        import_group: group,
        import_hidden: args.hidden,
        pinned_at: null,
        created_at: base + i,
      })),
    );
  }
  return invoke("import_messages", { args });
}

/** Delete an imported batch as a unit, addressed by its group id. Scoped by
 *  `session_id` — the backend rejects calls whose rows don't belong to it. */
export function deleteImportGroup(
  sessionId: string,
  group: string,
): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_import_group", { sessionId, group });
}

export function updateMessage(args: {
  id: string;
  /** Required — Rust rejects updates whose row doesn't belong to this
   *  session. Callers always know which session the message belongs to
   *  (it's how they got the id) so this is a free defense-in-depth. */
  session_id: string;
  content: string;
  thinking?: string | null;
  metrics_json?: string | null;
  /** JSON-encoded `ToolCallRecord[]` — see `ToolCallRecord` in
   *  `types.ts`. Pass undefined / null on writes that don't touch tool
   *  calls; the backend `COALESCE`'s on the column so streaming flushes
   *  don't clobber tool-call records saved on a separate write. */
  tool_calls_json?: string | null;
  /** JSON-encoded `Attachment[]` produced by built-in tools during this
   *  assistant turn (today only `pdf`). Same COALESCE semantics as
   *  `tool_calls_json` — pass undefined / null on writes that don't
   *  touch attachments. */
  attachments_json?: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_message", { args });
}

/** Delete a single message. Scoped by `session_id` — the backend
 *  rejects calls whose row doesn't belong to the given session. */
export function deleteMessage(id: string, sessionId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_message", { id, sessionId });
}

/** Pin or unpin one assistant response. Pinned rows surface in the bar
 *  under the chat header. Scoped by `session_id` like `deleteMessage`. */
export function pinMessage(
  id: string,
  sessionId: string,
  pinned: boolean,
): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("pin_message", { id, sessionId, pinned });
}

/** Delete every message in a session in one transactional call. Backs the
 *  `/clear` command — atomic and single round-trip, vs. a deleteMessage per
 *  message. */
export function clearSessionMessages(sessionId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("clear_session_messages", { sessionId });
}

/** Mark a batch of messages as "rolled into the auto-summary": the rows
 *  stay in the DB and keep rendering in the transcript, but the chat
 *  history builder skips them so the model only consumes the summary
 *  block. Scoped by `session_id` — the backend rejects ids that don't
 *  belong to the given session. No-op in preview mode (no backend). */
export function markMessagesCompacted(args: {
  session_id: string;
  ids: string[];
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("mark_messages_compacted", {
    sessionId: args.session_id,
    ids: args.ids,
  });
}

// ------------ settings ------------

export function getSettings(): Promise<Record<string, string>> {
  if (!isTauri) return notInTauri({});
  return invoke("get_settings");
}

export function setSetting(key: string, value: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_setting", { key, value });
}

// ------------ provider connections ------------

/** What a fresh backend lists, for previews outside the Tauri shell. */
const PREVIEW_CONNECTIONS: ProviderConnection[] = [
  {
    id: "ollama", kind: "ollama", preset: null, name: "Ollama", base_url: "http://localhost:11434",
    enabled: true, sort_order: 0, options_json: null, created_at: 0, updated_at: 0,
  },
  {
    id: "openai", kind: "openai", preset: "openai", name: "OpenAI", base_url: "https://api.openai.com/v1",
    enabled: true, sort_order: 1, options_json: null, created_at: 0, updated_at: 0,
  },
];

export function providersList(): Promise<ProviderConnection[]> {
  if (!isTauri) return notInTauri(PREVIEW_CONNECTIONS);
  return invoke("providers_list");
}

/** Whether each connection that takes a key has one stored, by id. A keyring
 *  read — it can sit behind an OS prompt, so it isn't part of the list. */
export function providersKeyStatus(): Promise<Record<string, boolean>> {
  if (!isTauri) return notInTauri({});
  return invoke("providers_key_status");
}

export function providerSave(input: ProviderInput): Promise<ProviderConnection> {
  if (!isTauri) return Promise.reject(new Error("Connections can only be saved in the Loach app."));
  return invoke("provider_save", { input });
}

export function providerDelete(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("provider_delete", { id });
}

export function providerSetKey(id: string, key: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("provider_set_key", { id, key });
}

export function providerClearKey(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("provider_clear_key", { id });
}

/** Whether Web search's You.com key is stored. A keyring read, like
 *  `providersKeyStatus`. */
export function webSearchKeyStatus(): Promise<boolean> {
  if (!isTauri) return notInTauri(false);
  return invoke("web_search_key_status");
}

export function webSearchSetKey(key: string): Promise<void> {
  if (!isTauri) return Promise.reject(new Error("Keys can only be saved in the Loach app."));
  return invoke("web_search_set_key", { key });
}

export function webSearchClearKey(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("web_search_clear_key");
}

/** The models a saved connection serves, with its stored key. Rejects when
 *  it can't be reached (or is switched off). */
export function providerModels(id: string): Promise<ModelInfo[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("provider_models", { id });
}

/** List the models at a connection as typed — "Test connection", and
 *  onboarding checking a key before anything is stored. */
export function providerTest(args: ProviderTestArgs): Promise<ModelInfo[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("provider_test", { args });
}

// ------------ profiles ------------

/** A profile: a set of everything Loach keeps — chats, Spaces, snippets,
 *  providers, settings — of which one is open at a time. */
export interface Profile {
  id: string;
  name: string;
}

export interface ProfileRegistry {
  /** The open profile's id. */
  active: string;
  /** Default (id `"default"`) first, then the others in the order added. */
  profiles: Profile[];
}

export function profilesList(): Promise<ProfileRegistry> {
  if (!isTauri)
    return notInTauri<ProfileRegistry>({
      active: "default",
      profiles: [{ id: "default", name: "Default" }],
    });
  return invoke("profiles_list");
}

/** Add a profile, empty and past the setup wizard. Doesn't open it. */
export function profileCreate(name: string): Promise<Profile> {
  if (!isTauri) return notInTauri<Profile>({ id: mockId("mock-profile"), name: name.trim() });
  return invoke("profile_create", { name });
}

export function profileRename(id: string, name: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("profile_rename", { id, name });
}

/** Delete a profile — not Default, not the open one — with all its data.
 *  Gated on the app-lock credentials when a lock is configured. */
export function profileDelete(id: string, auth?: DestructiveAuth): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("profile_delete", { id, auth });
}

/** Open a profile. The window must reload after: every store still holds
 *  the last profile's data. */
export function profileSwitch(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("profile_switch", { id });
}

// ------------ security (app lock) ------------

/**
 * Lock method picked by the user. Three combinations are supported; everything
 * else is intentionally absent (no biometrics yet, no recovery codes — keep
 * the surface narrow until the spec calls for more).
 */
export type LockMethod = "pin" | "password" | "both";

export interface LockStatus {
  configured: boolean;
  method: LockMethod | null;
  /** 4 / 6 / 8, or null when no PIN is configured. */
  pin_length: number | null;
  has_hint: boolean;
}

export interface SecuritySetupArgs {
  method: LockMethod;
  pin?: string;
  password?: string;
  /** Required when `method` involves a PIN. */
  pin_length?: 4 | 6 | 8;
  hint?: string;
  /** When a lock is already configured, the backend demands the user's
   *  CURRENT credentials before it will overwrite the keyring entry.
   *  Omit these on initial setup. */
  current_pin?: string;
  current_password?: string;
}

export function securityStatus(): Promise<LockStatus> {
  if (!isTauri)
    return notInTauri<LockStatus>({
      configured: false,
      method: null,
      pin_length: null,
      has_hint: false,
    });
  return invoke("security_status");
}

export function securitySetup(args: SecuritySetupArgs): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("security_setup", { args });
}

export function securityUnlock(args: {
  pin?: string;
  password?: string;
}): Promise<boolean> {
  // In non-Tauri (preview / mock mode) we don't enforce the lock — there's
  // no way to verify against a real keyring, and pretending to do so would
  // be a footgun for anyone running `vite preview`.
  if (!isTauri) return notInTauri(true);
  return invoke("security_unlock", { args });
}

export function securityGetHint(): Promise<string | null> {
  if (!isTauri) return notInTauri<string | null>(null);
  return invoke("security_get_hint");
}

/** Remove the configured app lock. The backend requires the user's CURRENT
 *  credentials so a compromised UI can't silently disable the lock. */
export function securityClear(args?: {
  pin?: string;
  password?: string;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("security_clear", { args: args ?? {} });
}

/** Subscribe to the window being closed where that only hides it (`lib.rs`):
 *  always on macOS, elsewhere with `close_to_tray` on. */
export async function onWindowCloseHidden(cb: () => void): Promise<UnlistenFn> {
  if (!isTauri) return (() => undefined) as UnlistenFn;
  return listen("window://close-hidden", () => cb());
}

/** The tray is about to hide the window; it waits a moment so a lock can
 *  paint first (`lib.rs`, `hide_main_window`). */
export async function onWindowHiding(cb: () => void): Promise<UnlistenFn> {
  if (!isTauri) return (() => undefined) as UnlistenFn;
  return listen("window://hiding", () => cb());
}

/** A routine's notification was clicked, or Routines picked in the tray's
 *  menu: show the run's chat, or the Routines page without one. */
export async function onRoutinesOpen(cb: (sessionId: string | null) => void): Promise<UnlistenFn> {
  if (!isTauri) return (() => undefined) as UnlistenFn;
  return listen<string | null>("routines://open", (e) => cb(e.payload));
}

// ------------ host hardware ------------

/** Installed RAM, graphics memory and free disk, for the engine's setup.
 *  Resolves `null` outside the Tauri shell (browser preview). */
export function systemInfo(): Promise<SystemInfo | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("system_info");
}

// ------------ providers ------------

/** Start a local `ollama serve` if nothing is answering at `baseUrl`, and
 *  resolve once it does. Rejects with a user-facing message when Ollama
 *  can't be found, the URL isn't local, or the server never comes up. */
export function ollamaStart(baseUrl: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("ollama_start", { baseUrl });
}

// ------------ models, on any local connection ------------
//
// The connection is named, never its URL: the backend reads Ollama's from its
// row and asks the built-in engine for its own port.

/** Unload `model` from VRAM now. */
export function modelUnload(provider: ProviderId, model: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("model_unload", { provider, model });
}

/** Load `model` ahead of a send, sized like the send will be so it isn't
 *  loaded again (`numCtx`, and Ollama's `numGpu`). */
export function modelPreload(
  provider: ProviderId,
  model: string,
  numCtx?: number,
  numGpu?: number,
  numThread?: number,
): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  // Undefined → null → Rust None.
  return invoke("model_preload", {
    provider,
    model,
    numCtx: numCtx ?? null,
    numGpu: numGpu ?? null,
    numThread: numThread ?? null,
  });
}

/** What a model can do, the context it takes, its provider's own defaults
 *  and a few facts about it. */
export function modelDetails(provider: ProviderId, model: string): Promise<ModelDetails> {
  if (!isTauri)
    return notInTauri<ModelDetails>({ parameters: null, capabilities: null, context_max: null, facts: [] });
  return invoke("model_details", { provider, model });
}

/** Every model's settings in Loach (Model settings). */
export function modelSettingsList(): Promise<ModelSettings[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("model_settings_list");
}

/** Save a model's settings; resolves with the row as stored, or null when
 *  nothing was left in them (its row is gone). */
export function modelSettingsSave(args: {
  provider: ProviderId;
  model: string;
  system_prompt: string | null;
  params_json: string | null;
}): Promise<ModelSettings | null> {
  if (!isTauri) {
    return notInTauri<ModelSettings | null>(
      args.system_prompt || args.params_json
        ? {
            provider_id: args.provider,
            model_id: args.model,
            system_prompt: args.system_prompt,
            params_json: args.params_json,
            updated_at: Date.now(),
          }
        : null,
    );
  }
  return invoke("model_settings_save", {
    provider: args.provider,
    model: args.model,
    systemPrompt: args.system_prompt,
    paramsJson: args.params_json,
  });
}

/** The variants (quantizations) a Hugging Face GGUF repo (`owner/name`)
 *  offers the built-in engine, with their sizes. */
export function builtinVariants(repo: string): Promise<HfVariants> {
  if (!isTauri) return Promise.reject(new Error("Hugging Face downloads need the desktop app."));
  return invoke("builtin_variants", { repo });
}

/** The models of Lemonade's catalog the built-in engine can download. */
export function builtinCatalog(): Promise<LemonadeModel[]> {
  if (!isTauri) return Promise.reject(new Error("Lemonade's catalog needs the desktop app."));
  return invoke("builtin_catalog");
}

/** Pick a GGUF file for the built-in engine to run from where it is.
 *  Resolves with the name it's listed by, or null when the user cancels. */
export function builtinImportGguf(): Promise<string | null> {
  if (!isTauri) return Promise.reject(new Error("Importing a file needs the desktop app."));
  return invoke("builtin_import_gguf");
}

/** The built-in engine's unfinished model downloads (paused, or lost by a
 *  reload). Empty while the engine isn't running. */
export function builtinDownloads(): Promise<BuiltinDownload[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("builtin_downloads");
}

/** Remove a stopped built-in download and its partial files. */
export function builtinDownloadRemove(model: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("builtin_download_remove", { model });
}

/** The built-in engine's models folder and its size on disk. Null outside
 *  the desktop app. */
export function builtinModelsStorage(): Promise<BuiltinStorage | null> {
  if (!isTauri) return notInTauri<BuiltinStorage | null>(null);
  return invoke("builtin_models_storage");
}

/** Delete a downloaded model. Irreversible. */
export function modelDelete(provider: ProviderId, model: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("model_delete", { provider, model });
}

/** Download a model into a local connection. Emits `AdminEvent` progress
 *  frames on `admin://{stream_id}`; the caller provides the id so it can
 *  subscribe before starting. `pause` keeps what it fetched — pulling the same
 *  model again resumes. */
export async function modelPull(
  args: { provider: ProviderId; name: string; stream_id: string; hf?: HfSource },
  onEvent: (ev: AdminEvent) => void,
): Promise<{
  streamId: string;
  stop: () => Promise<void>;
  pause: () => Promise<void>;
  unlisten: UnlistenFn;
}> {
  if (!isTauri) {
    return {
      streamId: args.stream_id,
      stop: async () => {},
      pause: async () => {},
      unlisten: (() => undefined) as UnlistenFn,
    };
  }
  const channel = `admin://${args.stream_id}`;
  const unlisten = await listen<AdminEvent>(channel, (payload) => onEvent(payload.payload));
  const handle = await invokeOrUnlisten<{ stream_id: string }>(unlisten, "model_pull", { args });
  return {
    streamId: handle.stream_id,
    stop: async () => {
      await invoke("admin_cancel", { streamId: handle.stream_id });
    },
    pause: async () => {
      await invoke("model_pull_control", { streamId: handle.stream_id, action: "pause" });
    },
    unlisten,
  };
}

// ------------ spaces ------------

export function listSpaces(): Promise<Space[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_spaces");
}

export function createSpace(args: {
  name: string;
  description?: string;
  instructions?: string;
}): Promise<Space> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Space>({
      id: mockId("mock-space"),
      name: args.name,
      description: args.description ?? "",
      instructions: args.instructions ?? "",
      default_provider: null,
      default_model: null,
      default_params_json: null,
      memory_enabled: true,
      retrieval_mode: "auto",
      image_scaling_json: null,
      default_agent_id: null,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("create_space", { args });
}

export function updateSpace(args: {
  id: string;
  name: string;
  description: string;
  instructions: string;
  // Required: the backend writes all three as given, so one left out
  // cleared the Space's pinned model and parameters. Pass the current value
  // to keep it.
  default_provider: string | null;
  default_model: string | null;
  default_params_json: string | null;
  memory_enabled?: boolean | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_space", { args });
}

export function deleteSpace(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_space", { id });
}

export function listSpaceFiles(spaceId: string): Promise<SpaceFile[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_space_files", { spaceId });
}

export function addSpaceFile(args: {
  space_id: string;
  name: string;
  mime: string;
  kind: string;
  data: string;
  size: number;
  position: number;
}): Promise<SpaceFile> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<SpaceFile>({
      id: mockId("mock-sf"),
      space_id: args.space_id,
      name: args.name,
      mime: args.mime,
      kind: args.kind as "text" | "image",
      data: args.data,
      size: args.size,
      position: args.position,
      enabled: true,
      created_at: now,
    });
  }
  return invoke("add_space_file", { args });
}

export function removeSpaceFile(fileId: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("remove_space_file", { fileId });
}

export function getSpaceContext(spaceId: string): Promise<SpaceContext> {
  if (!isTauri)
    return notInTauri<SpaceContext>({
      space: {
        id: "",
        name: "",
        description: "",
        instructions: "",
        default_provider: null,
        default_model: null,
        default_params_json: null,
        memory_enabled: true,
        retrieval_mode: "auto",
        image_scaling_json: null,
        default_agent_id: null,
        created_at: 0,
        updated_at: 0,
      },
      files: [],
      memories: [],
    });
  return invoke("get_space_context", { spaceId });
}

// ------------ library ------------
//
// Items (texts, files, links) stored once and linked into Spaces and chats,
// plus the retrieval index over them. See `src-tauri/src/db/library.rs` and
// `src-tauri/src/rag/`.

export function libraryList(): Promise<{
  items: LibraryItemMeta[];
  datasets: LibraryDataset[];
}> {
  if (!isTauri) return notInTauri({ items: [], datasets: [] });
  return invoke("library_list");
}

export function libraryGetItems(ids: string[]): Promise<LibraryItem[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("library_get_items", { ids });
}

/** Browser-preview stand-in for a freshly stored item. */
function mockLibraryMeta(args: {
  kind: LibraryItemKind;
  title: string;
  mime: string;
  media: "text" | "image";
  content: string;
  size: number;
  url?: string | null;
}): LibraryItemMeta {
  const now = Date.now();
  const text = args.media === "text";
  return {
    id: mockId("mock-lib"),
    kind: args.kind,
    title: args.title,
    mime: args.mime,
    media: args.media,
    size: args.size,
    chars: text ? args.content.length : 0,
    preview: text ? args.content.slice(0, 280) : "",
    url: args.url ?? null,
    fetched_at: args.kind === "link" ? now : null,
    content_hash: "",
    truncated: false,
    chunks: 0,
    embedded: 0,
    created_at: now,
    updated_at: now,
  };
}

export function libraryCreateItem(args: {
  kind: "text" | "file";
  title: string;
  mime: string;
  media: "text" | "image";
  content: string;
  size: number;
  truncated?: boolean;
}): Promise<LibraryItemMeta> {
  if (!isTauri) return notInTauri(mockLibraryMeta(args));
  return invoke("library_create_item", { args });
}

/** Returns the stored row; `null` outside Tauri, where there's no row. */
export function libraryRenameItem(id: string, title: string): Promise<LibraryItemMeta | null> {
  if (!isTauri) return notInTauri(null);
  return invoke("library_rename_item", { id, title });
}

export function libraryUpdateText(args: {
  id: string;
  title: string;
  content: string;
}): Promise<LibraryItemMeta> {
  if (!isTauri)
    return notInTauri({
      ...mockLibraryMeta({
        kind: "text",
        title: args.title,
        mime: "text/markdown",
        media: "text",
        content: args.content,
        size: args.content.length,
      }),
      id: args.id,
    });
  return invoke("library_update_text", args);
}

/** A stream id for a page fetch that aborting `signal` stops. */
function fetchStreamId(signal?: AbortSignal): string {
  const streamId = makeRequestId();
  signal?.addEventListener("abort", () => void invoke("admin_cancel", { streamId }), { once: true });
  return streamId;
}

export function libraryAddLink(url: string, signal?: AbortSignal): Promise<LibraryItemMeta> {
  if (!isTauri)
    return notInTauri(
      mockLibraryMeta({
        kind: "link",
        title: url,
        mime: "text/html",
        media: "text",
        content: "",
        size: 0,
        url,
      }),
    );
  return invoke("library_add_link", { url, profile: activeProfileId(), streamId: fetchStreamId(signal) });
}

export function libraryRefreshLink(id: string, signal?: AbortSignal): Promise<LibraryItemMeta> {
  if (!isTauri) return Promise.reject(new Error("library_refresh_link requires the Tauri runtime"));
  return invoke("library_refresh_link", { id, profile: activeProfileId(), streamId: fetchStreamId(signal) });
}

export function libraryDeleteItems(ids: string[]): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("library_delete_items", { ids });
}

export function libraryUsage(args: {
  itemIds: string[];
  datasetIds: string[];
}): Promise<LibraryUsage> {
  if (!isTauri) return notInTauri({ spaces: [], chats: 0, agents: [] });
  return invoke("library_usage", args);
}

export function libraryCreateDataset(args: {
  name: string;
  description: string;
  itemIds: string[];
}): Promise<LibraryDataset> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri({
      id: mockId("mock-ds"),
      name: args.name,
      description: args.description,
      item_ids: args.itemIds,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("library_create_dataset", args);
}

export function libraryUpdateDataset(args: {
  id: string;
  name: string;
  description: string;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("library_update_dataset", args);
}

export function librarySetDatasetItems(id: string, itemIds: string[]): Promise<string[]> {
  if (!isTauri) return notInTauri(itemIds);
  return invoke("library_set_dataset_items", { id, itemIds });
}

export function libraryDeleteDataset(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("library_delete_dataset", { id });
}

export function libraryListSources(
  owner: LibrarySourceOwner,
  ownerId: string,
): Promise<LibrarySource[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("library_list_sources", { owner, ownerId });
}

export function libraryAddSources(args: {
  owner: LibrarySourceOwner;
  ownerId: string;
  itemIds: string[];
  datasetIds: string[];
}): Promise<LibrarySource[]> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri([
      ...args.itemIds.map((item_id, i) => ({
        id: mockId("mock-src"),
        owner_id: args.ownerId,
        item_id,
        dataset_id: null,
        enabled: true,
        position: i,
        created_at: now,
      })),
      ...args.datasetIds.map((dataset_id, i) => ({
        id: mockId("mock-src"),
        owner_id: args.ownerId,
        item_id: null,
        dataset_id,
        enabled: true,
        position: args.itemIds.length + i,
        created_at: now,
      })),
    ]);
  }
  return invoke("library_add_sources", args);
}

export function libraryRemoveSource(owner: LibrarySourceOwner, id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("library_remove_source", { owner, id });
}

export function librarySetSourceEnabled(
  owner: LibrarySourceOwner,
  id: string,
  enabled: boolean,
): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("library_set_source_enabled", { owner, id, enabled });
}

export function setSpaceFileEnabled(fileId: string, enabled: boolean): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_space_file_enabled", { fileId, enabled });
}

export function setSpaceRetrievalMode(id: string, mode: RetrievalMode): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_space_retrieval_mode", { id, mode });
}

/** `null` makes the chat inherit its Space's mode again. */
export function setSessionRetrievalMode(id: string, mode: RetrievalMode | null): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_session_retrieval_mode", { id, mode });
}

/** `scaling` is `ImageScaling` JSON; `null` makes the Space inherit the
 *  app's again. */
export function setSpaceImageScaling(id: string, scaling: string | null): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_space_image_scaling", { id, scaling });
}

/** `scaling` is `ImageScaling` JSON; `null` makes the chat inherit its
 *  Space's (or the app's) again. */
export function setSessionImageScaling(id: string, scaling: string | null): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("set_session_image_scaling", { id, scaling });
}

export function ragSearch(args: {
  docs: RagDocRef[];
  query: string;
  max_chars: number;
  max_chunks?: number;
}): Promise<RagSearchResult> {
  if (!isTauri) return notInTauri({ hits: [], method: "keyword", warning: null });
  return invoke("rag_search", { args });
}

export function ragStatus(): Promise<IndexStatus> {
  if (!isTauri)
    return notInTauri({ model: null, total: 0, embedded: 0, busy: false, error: null });
  return invoke("rag_status");
}

export function ragReindex(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("rag_reindex");
}

/** Subscribe to the indexer's progress. */
export async function onIndexStatus(cb: (s: IndexStatus) => void): Promise<UnlistenFn> {
  if (!isTauri) return (() => undefined) as UnlistenFn;
  return listen<IndexStatus>("library://index", (e) => cb(e.payload));
}

// ------------ space memories ------------

export function listSpaceMemories(spaceId: string): Promise<SpaceMemory[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_space_memories", { spaceId });
}

export function addSpaceMemory(args: {
  space_id: string;
  content: string;
  source_session_id?: string | null;
  source_message_id?: string | null;
  /** Undo of a removal: put the memory back under its old id and creation
   *  time, so it returns to its place rather than as the newest fact. */
  restore_id?: string;
  restore_created_at?: number;
}): Promise<SpaceMemory> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<SpaceMemory>({
      id: args.restore_id ?? mockId("mock-mem"),
      space_id: args.space_id,
      content: args.content,
      source_session_id: args.source_session_id ?? null,
      source_message_id: args.source_message_id ?? null,
      created_at: args.restore_created_at ?? now,
      updated_at: now,
    });
  }
  return invoke("add_space_memory", { args });
}

export function updateSpaceMemory(args: {
  id: string;
  /** Required — Rust rejects updates whose row doesn't belong to this
   *  space. Same defense-in-depth shape as `updateMessage`. */
  space_id: string;
  content: string;
}): Promise<boolean> {
  if (!isTauri) return notInTauri(true);
  return invoke("update_space_memory", { args });
}

/** `false` when the memory was already gone. */
export function removeSpaceMemory(args: {
  id: string;
  space_id: string;
}): Promise<boolean> {
  if (!isTauri) return notInTauri(true);
  return invoke("remove_space_memory", { args });
}

/** Remove many of a Space's memories in one transaction; resolves with how
 *  many went. */
export function removeSpaceMemories(args: { ids: string[]; space_id: string }): Promise<number> {
  if (!isTauri) return notInTauri(args.ids.length);
  return invoke("remove_space_memories", { args });
}

// ------------ global memories ------------

export function listGlobalMemories(): Promise<GlobalMemory[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_global_memories");
}

export function addGlobalMemory(args: {
  content: string;
  source_session_id?: string | null;
  source_message_id?: string | null;
  /** Undo of a removal: put the memory back under its old id and creation
   *  time, so it returns to its place rather than as the newest fact. */
  restore_id?: string;
  restore_created_at?: number;
}): Promise<GlobalMemory> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<GlobalMemory>({
      id: args.restore_id ?? mockId("mock-gmem"),
      content: args.content,
      source_session_id: args.source_session_id ?? null,
      source_message_id: args.source_message_id ?? null,
      created_at: args.restore_created_at ?? now,
      updated_at: now,
    });
  }
  return invoke("add_global_memory", { args });
}

/** `false` when the memory was already gone. */
export function updateGlobalMemory(args: {
  id: string;
  content: string;
}): Promise<boolean> {
  if (!isTauri) return notInTauri(true);
  return invoke("update_global_memory", { args });
}

/** `false` when the memory was already gone. */
export function removeGlobalMemory(args: { id: string }): Promise<boolean> {
  if (!isTauri) return notInTauri(true);
  return invoke("remove_global_memory", { args });
}

/** Remove many global memories in one transaction; resolves with how many
 *  went. */
export function removeGlobalMemories(args: { ids: string[] }): Promise<number> {
  if (!isTauri) return notInTauri(args.ids.length);
  return invoke("remove_global_memories", { args });
}

// ------------ snippets ------------

export function listSnippets(): Promise<Snippet[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_snippets");
}

export function createSnippet(args: {
  title: string;
  prompt: string;
  attachments_json?: string | null;
  provider?: string | null;
  model?: string | null;
}): Promise<Snippet> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<Snippet>({
      id: mockId("mock-snip"),
      title: args.title,
      prompt: args.prompt,
      attachments_json: args.attachments_json ?? null,
      provider: (args.provider ?? null) as Snippet["provider"],
      model: args.model ?? null,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("create_snippet", { args });
}

export function updateSnippet(args: {
  id: string;
  title: string;
  prompt: string;
  attachments_json?: string | null;
  provider?: string | null;
  model?: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_snippet", { args });
}

export function deleteSnippet(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_snippet", { id });
}

// ------------ snippet variables ------------

export function listSnippetVariables(): Promise<SnippetVariable[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_snippet_variables");
}

export function createSnippetVariable(args: {
  key: string;
  value: string;
  description?: string | null;
}): Promise<SnippetVariable> {
  if (!isTauri) {
    const now = Date.now();
    return notInTauri<SnippetVariable>({
      id: mockId("mock-var"),
      key: args.key.toUpperCase(),
      value: args.value,
      description: args.description ?? null,
      created_at: now,
      updated_at: now,
    });
  }
  return invoke("create_snippet_variable", { args });
}

export function updateSnippetVariable(args: {
  id: string;
  key: string;
  value: string;
  description?: string | null;
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("update_snippet_variable", { args });
}

export function deleteSnippetVariable(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("delete_snippet_variable", { id });
}

export function listSnippetFillValues(
  snippetId: string,
): Promise<SnippetFillValue[]> {
  if (!isTauri) return notInTauri([]);
  return invoke("list_snippet_fill_values", { snippetId });
}

export function upsertSnippetFillValues(args: {
  snippet_id: string;
  /** Flat tuples matching the Rust `Vec<(String, String)>`. */
  values: [string, string][];
}): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("upsert_snippet_fill_values", { args });
}

// ------------ chat streaming ------------

export async function startChatStream(
  request: ChatRequest,
  onEvent: (ev: StreamEvent) => void,
): Promise<{ streamId: string; stop: () => Promise<void>; unlisten: UnlistenFn }> {
  if (!isTauri) {
    // Mock streaming so the UI is interactive in browser preview.
    let cancelled = false;
    const sample =
      "_(preview mode — Tauri backend not connected)_\n\nThis is a mocked response so you can see the chat UI render. In the native build, tokens stream in from your local Ollama or OpenAI-compatible endpoint.";
    const tokens = sample.split(/(\s+)/);
    let i = 0;
    const tick = () => {
      if (cancelled) return;
      if (i < tokens.length) {
        onEvent({ kind: "token", delta: tokens[i++] });
        window.setTimeout(tick, 35);
      } else {
        onEvent({
          kind: "metrics",
          tokens: tokens.length,
          elapsed_ms: tokens.length * 35,
          tokens_per_second: 1000 / 35,
        });
        onEvent({ kind: "done" });
      }
    };
    window.setTimeout(tick, 80);
    return {
      streamId: request.stream_id,
      stop: async () => {
        cancelled = true;
      },
      unlisten: (() => undefined) as UnlistenFn,
    };
  }
  const channel = `chat://${request.stream_id}`;
  const unlisten = await listen<StreamEvent>(channel, (payload) => {
    onEvent(payload.payload);
  });
  const handle = await invokeOrUnlisten<{ stream_id: string }>(unlisten, "chat_stream", { request });
  return {
    streamId: handle.stream_id,
    stop: async () => {
      await invoke("chat_cancel", { streamId: handle.stream_id });
    },
    unlisten,
  };
}

/** Have the built-in engine load a chat's model and read its prompt before
 *  the send (`providers::builtin::prime`). Nothing comes back, and any other
 *  request stops it. */
export async function chatPrime(request: ChatRequest): Promise<void> {
  if (!isTauri) return;
  await invoke("chat_stream", { request });
}

/** Stop every chat stream the backend is still running. Called once at
 *  startup: after a window reload nothing is listening to a stream begun
 *  before it, and one left alone would carry on unseen — through its
 *  approval prompts, and through any tool the chat was allowed to use. */
export async function chatCancelAll(): Promise<void> {
  if (!isTauri) return;
  await invoke("chat_cancel_all");
}

export function makeRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

// ------------ tools ------------

/** Fetch a public URL via the Rust backend. SSRF-guarded, 15 s timeout, body
 *  capped at 5 MB, text output capped at ~12 000 chars. See
 *  `src-tauri/src/tools/fetch_url.rs` for the full story. Rejects with the
 *  underlying error string on failure (invalid URL, private IP, HTTP 4xx/5xx,
 *  timeout, network error). */
export function fetchUrl(url: string): Promise<FetchedPage> {
  if (!isTauri) {
    return Promise.reject(new Error("fetch_url requires the Tauri runtime"));
  }
  return invoke<FetchedPage>("fetch_url", { url });
}

// ------------ mcp servers ------------

/** List all user-configured MCP servers, sorted by name. */
export function mcpList(): Promise<McpServer[]> {
  if (!isTauri) return notInTauri([]);
  return invoke<McpServer[]>("mcp_list");
}

/** Upsert — create if `input.id` is undefined, update otherwise. Resolves
 *  to the row as it now stands in the DB. */
export function mcpSave(input: McpServerInput): Promise<McpServer> {
  if (!isTauri) {
    return Promise.reject(new Error("mcp_save requires the Tauri runtime"));
  }
  return invoke<McpServer>("mcp_save", { input });
}

export function mcpDelete(id: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("mcp_delete", { id });
}

/** Answer an in-chat tool approval prompt. Resolves `true` when the
 *  backend was actually waiting on this call; `false` means it had already
 *  been cancelled, timed out, or answered — the stream's `tool_result`
 *  event says which. */
export function toolApprovalRespond(
  streamId: string,
  callId: string,
  decision: ToolApprovalDecision,
): Promise<boolean> {
  if (!isTauri) return Promise.resolve(false);
  return invoke<boolean>("tool_approval_respond", { streamId, callId, decision });
}

/** Answer an `ask_user` question — `""` skips it. Resolves like
 *  {@link toolApprovalRespond}. */
export function toolQuestionRespond(streamId: string, callId: string, answer: string): Promise<boolean> {
  if (!isTauri) return Promise.resolve(false);
  return invoke<boolean>("tool_question_respond", { streamId, callId, answer });
}

/** Probe the given config (handshake + tools/list) without persisting it.
 *  Always resolves — failures land inside `McpTestResult.error`. */
export function mcpTest(input: McpServerInput): Promise<McpTestResult> {
  if (!isTauri) {
    return Promise.resolve({
      ok: false,
      server_name: null,
      server_version: null,
      protocol_version: null,
      tools: [],
      error: "mcp_test requires the Tauri runtime",
    });
  }
  return invoke<McpTestResult>("mcp_test", { input });
}

/** The tools the enabled servers expose, from the same running servers a
 *  chat send uses — no extra processes, no consent dialogs. */
export function mcpTools(): Promise<McpToolsOverview> {
  if (!isTauri) return Promise.resolve({ tools: [], errors: [] });
  return invoke<McpToolsOverview>("mcp_tools");
}

/** Fill the backend's MCP tool cache ahead of a send (see `warmTools`). */
export function mcpWarm(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke("mcp_warm");
}

// ------------ data (export / import / wipe) ------------

/** Open a native save dialog and write every table in the DB to the chosen
 *  file as JSON. The dialog and the write both happen in Rust, so the export
 *  never passes through the renderer. Resolves to the chosen path, or `null`
 *  if the user cancelled the dialog. */
export function exportDataToFile(): Promise<string | null> {
  if (!isTauri) return Promise.reject(new Error("export requires the Tauri runtime"));
  return invoke<string | null>("export_data_to_file");
}

/** Row counts and byte totals for the storage tile. Resolves `null` outside
 *  the Tauri shell, where there's no database to measure — the tile renders a
 *  "desktop app only" line rather than a wall of zeros. */
export function storageStats(): Promise<StorageStats | null> {
  if (!isTauri) return notInTauri<StorageStats | null>(null);
  return invoke<StorageStats>("storage_stats");
}

/** Native filter shape for {@link saveTextToFile}. */
export interface SaveDialogFilter {
  name: string;
  extensions: string[];
}

/** Open a native save dialog and write `content` to whichever path the
 *  user picks. The dialog and the write both happen in Rust, so the
 *  renderer cannot bypass the picker and write to an arbitrary path.
 *
 *  Resolves to the chosen path (string) on success, or `null` if the
 *  user cancelled the dialog. */
export function saveTextToFile(args: {
  content: string;
  default_path?: string;
  filters?: SaveDialogFilter[];
}): Promise<string | null> {
  if (!isTauri) {
    return Promise.reject(new Error("file save requires the Tauri runtime"));
  }
  return invoke<string | null>("save_text_to_file", {
    content: args.content,
    defaultPath: args.default_path,
    filters: args.filters,
  });
}

/** Binary sibling of `saveTextToFile`. `base64_data` is the raw image (or
 *  other binary) payload as base64 — no `data:` prefix. The backend
 *  decodes and writes the bytes to the user-chosen path. */
export function saveBinaryToFile(args: {
  base64_data: string;
  default_path?: string;
  filters?: SaveDialogFilter[];
}): Promise<string | null> {
  if (!isTauri) {
    return Promise.reject(new Error("file save requires the Tauri runtime"));
  }
  return invoke<string | null>("save_binary_to_file", {
    base64Data: args.base64_data,
    defaultPath: args.default_path,
    filters: args.filters,
  });
}

/** Write `code` to a temp file (named `filename`, used only for its basename +
 *  extension) and open it in VS Code via the `code` CLI. Rejects with a
 *  user-facing message when VS Code isn't on PATH or the launch fails. No-op
 *  outside Tauri. */
export function openInVscode(code: string, filename: string): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke<void>("open_in_vscode", { code, filename });
}

/** URL of the HTML preview host page on the `loach-sandbox` protocol
 *  (`src-tauri/src/sandbox.rs`). `convertFileSrc` isn't file-specific — it
 *  builds the per-platform custom-protocol URL (`http://loach-sandbox.localhost/…`
 *  on Windows, `loach-sandbox://localhost/…` elsewhere). Null outside Tauri,
 *  where there is no protocol to serve it. */
export function sandboxPreviewUrl(scripts: boolean): string | null {
  // The scripts-off page is the same host page under a CSP that runs only
  // the host's own script (see `src-tauri/src/sandbox.rs`).
  const page = scripts ? "preview.html" : "preview-static.html";
  return isTauri ? convertFileSrc(page, "loach-sandbox") : null;
}

/** Optional app-lock credentials for destructive Tauri commands. */
export interface DestructiveAuth {
  pin?: string;
  password?: string;
}

/** Open a native open-file dialog, read the JSON, and apply it to the DB.
 *  Resolves to per-table row counts on success, or `null` if the user
 *  cancelled. Rejects on schema mismatch or read error.
 *
 *  When an app lock is configured the backend requires the current
 *  credentials — pass them via `auth`. The backend rejects the call (and
 *  never opens the dialog) if the gate doesn't pass. */
export function importDataWithDialog(
  auth?: DestructiveAuth,
): Promise<ImportStats | null> {
  if (!isTauri) return Promise.reject(new Error("import requires the Tauri runtime"));
  return invoke<ImportStats | null>("import_data_with_dialog", { auth });
}

/** Archive every non-archived session. Returns how many rows moved. */
export function archiveAllSessions(): Promise<number> {
  if (!isTauri) return notInTauri(0);
  return invoke<number>("archive_all_sessions");
}

/** Permanently delete every archived session (messages cascade). Returns
 *  the row count so the UI can confirm. Irreversible. */
export function deleteArchivedSessions(): Promise<number> {
  if (!isTauri) return notInTauri(0);
  return invoke<number>("delete_archived_sessions");
}

/** Drop all user-authored content (chats, spaces, snippets, MCP servers)
 *  while leaving app settings and the stored OpenAI key intact. Gated on
 *  the app-lock credentials when a lock is configured. */
export function wipeUserData(auth?: DestructiveAuth): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke<void>("wipe_user_data", { auth });
}

/** Factory reset — wipe_user_data + drop all settings + clear the OS
 *  credential-store OpenAI key. Irreversible. Gated on the app-lock
 *  credentials when a lock is configured. Resolves to what couldn't be
 *  removed, one line each. */
export function factoryReset(auth?: DestructiveAuth): Promise<string[]> {
  if (!isTauri) return notInTauri<string[]>([]);
  return invoke<string[]>("factory_reset", { auth });
}

// ------------ updater ------------

/** Whether the running binary's bundle format supports in-app updates.
 *  Returns true on Windows (NSIS), on macOS, and on Linux for AppImage,
 *  `.deb`, and `.rpm` installs (deb/rpm updates install through pkexec +
 *  the system package manager, so they prompt for the user's password;
 *  dev builds report false). Wrapped here so callers don't have to
 *  construct a raw `invoke("updater_supported")` and stay consistent
 *  with the rest of the IPC layer. */
export function updaterSupported(): Promise<boolean> {
  if (!isTauri) return notInTauri(false);
  return invoke<boolean>("updater_supported");
}

/** An update there is. `rid` is its handle, for {@link updateDownload}. */
export interface FoundUpdate {
  rid: number;
  version: string;
  date: string | null;
  body: string | null;
}

export function updateCheck(): Promise<FoundUpdate | null> {
  if (!isTauri) return notInTauri(null);
  return invoke<FoundUpdate | null>("update_check");
}

/** Resolves to the handle {@link updateInstall} takes. */
export function updateDownload(
  rid: number,
  onProgress: (p: { downloaded: number; total: number | null }) => void,
): Promise<number> {
  return invoke<number>("update_download", { rid, onProgress: new Channel(onProgress) });
}

/** On Windows Loach exits in here. */
export function updateInstall(rid: number, bytes: number): Promise<void> {
  return invoke("update_install", { rid, bytes });
}

/** Whether this window was opened with Internet cutoff on, on Windows: its web
 *  view then finds no server at all, until Loach is restarted
 *  (`open_main_window` in `lib.rs`). */
export const windowCutOff =
  typeof window !== "undefined" &&
  (window as { __LOACH_WINDOW_CUT_OFF__?: boolean }).__LOACH_WINDOW_CUT_OFF__ === true;

/** Whether closing the window can hide it in the tray: a Linux desktop may
 *  have none, and closing then quits whatever `close_to_tray` says. */
export function trayAvailable(): Promise<boolean> {
  if (!isTauri) return notInTauri(true);
  return invoke("tray_available");
}

// ------------ built-in engine ------------

/** What the engine reports outside the Tauri shell, where it can't run. */
const ENGINE_OUTSIDE_TAURI: EngineStatus = {
  state: "unsupported",
  reason: "The built-in engine needs the desktop app.",
  version: null,
  pinned_version: "",
  update_available: false,
  backend: null,
};

/** The built-in engine's status. Changes after this arrive through
 *  {@link onEngineStatus}. */
export function engineStatus(): Promise<EngineStatus> {
  if (!isTauri) return notInTauri(ENGINE_OUTSIDE_TAURI);
  return invoke<EngineStatus>("engine_status");
}

/** What installing the engine would download and where it would go; null
 *  where there's no build for this platform, and outside the desktop app. */
export function enginePlan(): Promise<EnginePlan | null> {
  if (!isTauri) return notInTauri<EnginePlan | null>(null);
  return invoke<EnginePlan | null>("engine_plan");
}

/** Every change of the engine's status (`engine://status`). */
export async function onEngineStatus(cb: (status: EngineStatus) => void): Promise<UnlistenFn> {
  if (!isTauri) return (() => undefined) as UnlistenFn;
  return listen<EngineStatus>("engine://status", (e) => cb(e.payload));
}

/** Download, verify and unpack the pinned engine, start it, and install the
 *  llama.cpp backend for this machine. Progress arrives as `AdminEvent`s on
 *  `admin://{streamId}`, ending in `done`, `cancelled` or `error`; the caller
 *  picks `streamId` so it can listen before the install starts. */
export async function engineInstall(
  streamId: string,
  onEvent: (ev: AdminEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri) return () => undefined;
  const unlisten = await listen<AdminEvent>(`admin://${streamId}`, (payload) => onEvent(payload.payload));
  await invokeOrUnlisten(unlisten, "engine_install", { streamId });
  return unlisten;
}

/** Stop the install running under `streamId`, if one is. */
export async function engineInstallCancel(streamId: string): Promise<void> {
  if (isTauri) await invoke("engine_install_cancel", { streamId });
}

/** Start the installed engine; resolves once it answers. */
export function engineStart(): Promise<EngineStatus> {
  if (!isTauri) return notInTauri(ENGINE_OUTSIDE_TAURI);
  return invoke<EngineStatus>("engine_start");
}

/** Stop the engine: it unloads and exits, or is killed after a short grace. */
export function engineStop(): Promise<EngineStatus> {
  if (!isTauri) return notInTauri(ENGINE_OUTSIDE_TAURI);
  return invoke<EngineStatus>("engine_stop");
}

/** Stop the engine and delete its files; its models too with `removeModels`. */
export function engineUninstall(removeModels: boolean): Promise<EngineStatus> {
  if (!isTauri) return notInTauri(ENGINE_OUTSIDE_TAURI);
  return invoke<EngineStatus>("engine_uninstall", { removeModels });
}

/** Open the engine's log folder in the OS file manager. */
export function engineOpenLogs(): Promise<void> {
  if (!isTauri) return notInTauri(undefined);
  return invoke<void>("engine_open_logs");
}
