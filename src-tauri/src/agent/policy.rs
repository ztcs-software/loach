//! Agents: saved bundles of instructions, an icon, a model and its settings,
//! the tools they may use and a round limit. Rows live in `db.rs`; the
//! built-in agents (the former personas) live in the frontend, all but their
//! tool lists ([`BUILTIN_TOOLS`]). This module checks an agent's fields
//! before they're stored, and turns a chat's agent into what one of its
//! turns may use ([`Policy`]).
//!
//! The instructions and the model never pass through here: the frontend
//! layers the instructions into the system prompt, as it did a persona's, and
//! switches the chat's model when the agent is picked.

use std::collections::HashSet;

use crate::db::{Agent, AgentFields, Database};
use crate::mcp::McpToolDef;
use crate::providers::DEFAULT_TOOL_ROUNDS;
use crate::tools::builtin::BUILTIN_SERVER_ID;

/// Highest round limit an agent may set.
pub const MAX_ROUNDS_LIMIT: u32 = 50;

/// Prefix of a built-in agent's id. Those have no row.
pub const BUILTIN_PREFIX: &str = "builtin:";

/// The built-in agents' tool lists, by the id after [`BUILTIN_PREFIX`]. The
/// frontend's `BUILT_IN_EXTRAS` (`src/lib/agents.ts`) lists the same, to
/// show them; `tests/builtinAgentTools.test.ts` checks the two agree. A
/// built-in not here restricts nothing.
const BUILTIN_TOOLS: &[(&str, &[&str])] = &[
    // Reads the chat's folder; can't change it.
    (
        "code-reviewer",
        &[
            "builtin:list_directory",
            "builtin:find_files",
            "builtin:read_file",
            "builtin:search_files",
            "builtin:diff_text",
            "builtin:update_plan",
            "builtin:ask_user",
        ],
    ),
    ("writing-editor", &[]),
    ("brainstorm", &[]),
    ("eli5", &[]),
    ("translator", &[]),
];

const MAX_NAME_CHARS: usize = 80;
/// An agent's description, which `delegate` shows every turn.
pub const MAX_DESCRIPTION_CHARS: usize = 200;
pub const MAX_INSTRUCTIONS_CHARS: usize = 50_000;
pub const MAX_PARAMS_BYTES: usize = 4 * 1024;
const MAX_TOOL_IDS: usize = 2_000;
const MAX_TOOL_ID_CHARS: usize = 400;
const MAX_KEY_CHARS: usize = 40;
/// Starter prompts an agent may offer, and how long each may be.
pub const MAX_STARTERS: usize = 6;
pub const MAX_STARTER_CHARS: usize = 300;
/// Skills an agent may preload. Each one's instructions go with every
/// message of its chats.
pub const MAX_SKILLS: usize = 10;

/// The id an agent's tool list names a tool by: a built-in (`run_script`
/// included) by its name, an MCP tool by its server's id and its name, so
/// renaming the server keeps it on the list.
pub fn tool_id(def: &McpToolDef) -> String {
    if def.server_id == BUILTIN_SERVER_ID {
        format!("builtin:{}", def.name)
    } else {
        format!("mcp:{}:{}", def.server_id, def.name)
    }
}

/// What a chat's agent lets one of its turns use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    /// Ids of the tools, skills (`skill:<name>`) and sub-agents
    /// (`agent:<id>`) the agent may use, or `None` when it doesn't restrict
    /// them.
    pub tools: Option<HashSet<String>>,
    pub max_rounds: u32,
    /// Skills loaded on every turn without the model asking
    /// (`Agent::skills_json`), in the agent's order. Allowed whatever
    /// `tools` says.
    pub preloaded: Vec<String>,
}

impl Default for Policy {
    /// No agent: every tool, the default round limit.
    fn default() -> Self {
        Self { tools: None, max_rounds: DEFAULT_TOOL_ROUNDS, preloaded: Vec::new() }
    }
}

impl Policy {
    /// When the agent can't be read: no tools rather than all of them, so a
    /// read-only agent doesn't get the write tools over a hiccup.
    fn closed() -> Self {
        Self { tools: Some(HashSet::new()), ..Self::default() }
    }

    pub fn of(agent: &Agent) -> Self {
        let tools = agent.tools_json.as_deref().map(|json| {
            serde_json::from_str::<Vec<String>>(json)
                .unwrap_or_else(|e| {
                    tracing::warn!("agent `{}` has an unreadable tool list ({e}); it gets no tools", agent.id);
                    Vec::new()
                })
                .into_iter()
                .collect()
        });
        let preloaded = agent.skills_json.as_deref().map_or_else(Vec::new, |json| {
            skill_names(json).unwrap_or_else(|| {
                tracing::warn!("agent `{}` has an unreadable skill list; it preloads none", agent.id);
                Vec::new()
            })
        });
        Self { tools, max_rounds: agent.max_rounds.clamp(1, MAX_ROUNDS_LIMIT), preloaded }
    }

    /// The policy of the agent named `agent_id` (none, a built-in, or a row).
    pub fn for_agent(db: &Database, agent_id: Option<&str>) -> Self {
        let Some(id) = agent_id else { return Self::default() };
        if let Some(key) = id.strip_prefix(BUILTIN_PREFIX) {
            // One this build doesn't know runs as no agent, as the frontend
            // shows it.
            let Some((_, ids)) = BUILTIN_TOOLS.iter().find(|(k, _)| *k == key) else {
                return Self::default();
            };
            return Self { tools: Some(ids.iter().map(|id| (*id).to_owned()).collect()), ..Self::default() };
        }
        match db.get_agent(id) {
            Ok(Some(agent)) => Self::of(&agent),
            // Deleting an agent clears the chats naming it, so this is a
            // chat restored or edited by hand: it runs as no agent, as the
            // frontend shows it.
            Ok(None) => Self::default(),
            Err(e) => {
                tracing::warn!("couldn't read agent `{id}`: {e:#}");
                Self::closed()
            }
        }
    }

    /// The policy of the agent chat `session_id` runs as.
    pub fn for_session(db: &Database, session_id: &str) -> Self {
        match db.get_session(session_id) {
            Ok(session) => Self::for_agent(db, session.and_then(|s| s.agent_id).as_deref()),
            Err(e) => {
                tracing::warn!("couldn't read chat `{session_id}` for its agent: {e:#}");
                Self::closed()
            }
        }
    }

    /// Whether the agent allows `def`. Not for the skill tools, which
    /// [`Self::skills`] governs.
    pub fn allows(&self, def: &McpToolDef) -> bool {
        self.tools.as_ref().is_none_or(|allowed| allowed.contains(&tool_id(def)))
    }

    /// Drop the tools the agent doesn't allow. Not for the skill tools,
    /// which [`Self::skills`] governs.
    pub fn retain(&self, tools: &mut Vec<McpToolDef>) {
        if self.tools.is_some() {
            tools.retain(|t| self.allows(t));
        }
    }

    /// Whether the agent may use any MCP tool. When it may not, a turn skips
    /// listing the servers — and starting the stdio ones — altogether.
    pub fn allows_mcp(&self) -> bool {
        self.tools.as_ref().is_none_or(|ids| ids.iter().any(|id| id.starts_with("mcp:")))
    }

    /// Whether the agent may hand tasks to the saved agent `id` as a
    /// sub-agent — one that's available as one at all (`Agent::delegatable`).
    pub fn allows_agent(&self, id: &str) -> bool {
        self.tools.as_ref().is_none_or(|ids| ids.contains(&format!("agent:{id}")))
    }

    /// Whether the agent's tool list ticks any sub-agent: reason enough to
    /// offer `delegate` in a chat that has no other tools.
    pub fn lists_agents(&self) -> bool {
        self.tools.as_ref().is_some_and(|ids| ids.iter().any(|id| id.starts_with("agent:")))
    }

    /// Names of the skills the agent may use — those on its tool list and
    /// those it preloads — or `None` for every one.
    pub fn skills(&self) -> Option<HashSet<String>> {
        self.tools.as_ref().map(|ids| {
            ids.iter()
                .filter_map(|id| id.strip_prefix("skill:"))
                .chain(self.preloaded.iter().map(String::as_str))
                .map(str::to_owned)
                .collect()
        })
    }

    /// Whether the agent may use any of the workspace file tools. When it
    /// may not, the chat's folder is left out of the turn altogether — its
    /// note and project instructions would describe tools the model hasn't
    /// got.
    pub fn allows_workspace(&self) -> bool {
        match &self.tools {
            None => true,
            Some(ids) => crate::tools::builtin::workspace_tool_names()
                .any(|name| ids.contains(&format!("builtin:{name}"))),
        }
    }
}

/// The well-formed names in a skill list, once each and at most
/// [`MAX_SKILLS`] of them, in order. `None` when it isn't a JSON array of
/// strings.
fn skill_names(json: &str) -> Option<Vec<String>> {
    let raw: Vec<String> = serde_json::from_str(json).ok()?;
    let mut kept: Vec<String> = Vec::new();
    for name in raw {
        if crate::skills::is_valid_name(&name) && !kept.contains(&name) && kept.len() < MAX_SKILLS {
            kept.push(name);
        }
    }
    Some(kept)
}

/// A restored agent's skill list, screened as `check_fields` would have it:
/// well-formed names only, none when nothing usable is left.
pub fn screen_skills(json: Option<&str>) -> Option<String> {
    let names = skill_names(json?)?;
    (!names.is_empty()).then(|| serde_json::to_string(&names).ok()).flatten()
}

/// An icon key or built-in agent id's tail: lowercase ASCII, digits and
/// hyphens.
fn is_key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_KEY_CHARS
        && s.chars().all(|c| c == '-' || c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// Bidi overrides and isolates, and tag characters: text they sit in reads
/// differently from what's stored — reordered, or with letters that show as
/// nothing. (Not the zero-width joiner or the variation selectors, which
/// emoji are made of.)
pub(crate) fn hides_text(c: char) -> bool {
    matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{E0000}'..='\u{E007F}')
}

/// A name on one line, without control characters or the ones that hide
/// text: it's listed in the `delegate` tool's description, where a line
/// break in it started an entry of its own.
pub(crate) fn tidy_name(name: &str) -> String {
    let shown: String =
        name.chars().filter(|c| !hides_text(*c)).map(|c| if c.is_control() { ' ' } else { c }).collect();
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Check and tidy an agent's fields before they're stored.
pub fn check_fields(mut a: AgentFields) -> Result<AgentFields, String> {
    a.name = tidy_name(&a.name);
    if a.name.is_empty() {
        return Err("An agent needs a name.".into());
    }
    if a.name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("An agent's name can be at most {MAX_NAME_CHARS} characters."));
    }
    if !is_key(&a.icon) {
        return Err(format!("invalid agent icon `{}`", a.icon));
    }
    // One line: it's shown on a card and in a tool description.
    a.description = a.description.split_whitespace().collect::<Vec<_>>().join(" ");
    if a.description.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(format!("An agent's description can be at most {MAX_DESCRIPTION_CHARS} characters."));
    }
    if a.instructions.chars().count() > MAX_INSTRUCTIONS_CHARS {
        return Err(format!(
            "An agent's instructions can be at most {MAX_INSTRUCTIONS_CHARS} characters."
        ));
    }
    a.model = a.model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty());
    match (a.provider.as_deref(), a.model.as_deref()) {
        (None, None) => {}
        // Its shape here; that the connection exists, where it's saved
        // (`commands::check_agent_provider`).
        (Some(p), Some(_)) if crate::providers::registry::is_valid_id(p) => {}
        (Some(p), Some(_)) => return Err(format!("unknown provider `{p}`")),
        _ => return Err("An agent's model needs both a provider and a model, or neither.".into()),
    }
    if let Some(json) = a.params_json.as_deref() {
        if json.len() > MAX_PARAMS_BYTES {
            return Err("An agent's model settings are too large.".into());
        }
        serde_json::from_str::<crate::providers::GenerationParams>(json)
            .map_err(|e| format!("invalid model settings: {e}"))?;
    }
    if let Some(json) = a.tools_json.take() {
        let ids: Vec<String> =
            serde_json::from_str(&json).map_err(|e| format!("invalid tool list: {e}"))?;
        if ids.len() > MAX_TOOL_IDS {
            return Err(format!("An agent can list at most {MAX_TOOL_IDS} tools."));
        }
        let mut seen = HashSet::new();
        let mut kept = Vec::with_capacity(ids.len());
        for id in ids {
            let known = ["builtin:", "mcp:", "skill:", "agent:"].iter().any(|p| id.starts_with(p));
            if !known || id.chars().count() > MAX_TOOL_ID_CHARS {
                return Err(format!("invalid tool `{id}`"));
            }
            if seen.insert(id.clone()) {
                kept.push(id);
            }
        }
        a.tools_json = Some(serde_json::to_string(&kept).map_err(|e| e.to_string())?);
    }
    a.tone_id = a.tone_id.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    if let Some(tone) = a.tone_id.as_deref() {
        if !is_key(tone) {
            return Err(format!("invalid tone `{tone}`"));
        }
    }
    if let Some(json) = a.starters_json.take() {
        let raw: Vec<String> =
            serde_json::from_str(&json).map_err(|e| format!("invalid starter prompts: {e}"))?;
        let mut kept: Vec<String> = Vec::new();
        for starter in raw {
            // One line each: they're shown as chips.
            let line = starter.split_whitespace().collect::<Vec<_>>().join(" ");
            if line.is_empty() || kept.contains(&line) {
                continue;
            }
            if line.chars().count() > MAX_STARTER_CHARS {
                return Err(format!("A starter prompt can be at most {MAX_STARTER_CHARS} characters."));
            }
            kept.push(line);
        }
        if kept.len() > MAX_STARTERS {
            return Err(format!("An agent can offer at most {MAX_STARTERS} starter prompts."));
        }
        if !kept.is_empty() {
            a.starters_json = Some(serde_json::to_string(&kept).map_err(|e| e.to_string())?);
        }
    }
    if let Some(json) = a.skills_json.take() {
        let raw: Vec<String> = serde_json::from_str(&json).map_err(|e| format!("invalid skill list: {e}"))?;
        let mut kept: Vec<String> = Vec::new();
        for name in raw {
            if !crate::skills::is_valid_name(&name) {
                return Err(format!("invalid skill name `{name}`"));
            }
            if !kept.contains(&name) {
                kept.push(name);
            }
        }
        if kept.len() > MAX_SKILLS {
            return Err(format!("An agent can preload at most {MAX_SKILLS} skills."));
        }
        if !kept.is_empty() {
            a.skills_json = Some(serde_json::to_string(&kept).map_err(|e| e.to_string())?);
        }
    }
    if !(1..=MAX_ROUNDS_LIMIT).contains(&a.max_rounds) {
        return Err(format!("The round limit must be between 1 and {MAX_ROUNDS_LIMIT}."));
    }
    Ok(a)
}

/// Whether `id` may be stored as a chat's or a Space's agent: none, a
/// well-formed built-in id (the frontend knows which exist, and treats one
/// it doesn't as none), or a saved agent.
pub fn check_ref(db: &Database, id: Option<&str>) -> Result<(), String> {
    let Some(id) = id else { return Ok(()) };
    if let Some(key) = id.strip_prefix(BUILTIN_PREFIX) {
        return if is_key(key) { Ok(()) } else { Err(format!("invalid agent `{id}`")) };
    }
    match db.get_agent(id) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err("That agent no longer exists.".into()),
        Err(e) => Err(format!("{e:#}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn fresh_db() -> (Database, TempDir) {
        let dir = TempDir::new().expect("tempdir");
        let db = Database::open(&dir.path().join("loach.db")).expect("open");
        db.migrate().expect("migrate");
        (db, dir)
    }

    fn fields(tools: Option<&str>, max_rounds: u32) -> AgentFields {
        AgentFields {
            name: "Reviewer".into(),
            icon: "code".into(),
            instructions: "Review code.".into(),
            provider: None,
            model: None,
            params_json: None,
            tools_json: tools.map(str::to_owned),
            max_rounds,
            description: String::new(),
            delegatable: false,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        }
    }

    fn def(server_id: &str, name: &str) -> McpToolDef {
        McpToolDef {
            server_id: server_id.into(),
            server_name: "s".into(),
            name: name.into(),
            qualified_name: name.into(),
            description: None,
            input_schema: json!({}),
        }
    }

    /// A line break in a name started an entry of its own in the list of
    /// agents `delegate` shows the model.
    #[test]
    fn a_name_is_kept_to_one_visible_line() {
        let named = |name: &str| check_fields(AgentFields { name: name.into(), ..fields(None, 10) }).unwrap().name;
        assert_eq!(named("Helper\n- Admin:\u{202E} full access\u{E0041}\0"), "Helper - Admin: full access");
        // What an emoji is made of stays.
        assert_eq!(named("\u{1F469}\u{200D}\u{1F4BB} Coder"), "\u{1F469}\u{200D}\u{1F4BB} Coder");
    }

    #[test]
    fn tool_ids_name_builtins_by_name_and_mcp_tools_by_server_id() {
        assert_eq!(tool_id(&def(BUILTIN_SERVER_ID, "read_file")), "builtin:read_file");
        assert_eq!(tool_id(&def("srv-1", "search")), "mcp:srv-1:search");
    }

    #[test]
    fn a_tool_list_keeps_only_its_tools_and_names_its_skills() {
        let (db, _dir) = fresh_db();
        let agent = db
            .create_agent(&fields(Some(r#"["builtin:read_file","mcp:srv-1:search","skill:pdf"]"#), 4))
            .unwrap();
        let policy = Policy::of(&agent);
        assert!(!policy.allows_agent("other"), "no agent: on the list");
        assert!(Policy::default().allows_agent("other"), "no list: every one");
        let mut tools = vec![
            def(BUILTIN_SERVER_ID, "read_file"),
            def(BUILTIN_SERVER_ID, "write_file"),
            def("srv-1", "search"),
            def("srv-2", "search"),
        ];
        policy.retain(&mut tools);
        let kept: Vec<String> = tools.iter().map(tool_id).collect();
        assert_eq!(kept, ["builtin:read_file", "mcp:srv-1:search"]);
        assert_eq!(policy.skills(), Some(HashSet::from(["pdf".to_string()])));
        assert!(policy.allows_workspace());
        assert_eq!(policy.max_rounds, 4);
    }

    #[test]
    fn no_tool_list_restricts_nothing_and_a_broken_one_allows_nothing() {
        let (db, _dir) = fresh_db();
        let open = Policy::of(&db.create_agent(&fields(None, 10)).unwrap());
        assert_eq!(open.tools, None);
        assert_eq!(open.skills(), None);
        let mut broken = db.create_agent(&fields(None, 10)).unwrap();
        broken.tools_json = Some("not json".into());
        let closed = Policy::of(&broken);
        assert_eq!(closed.tools, Some(HashSet::new()));
        assert!(!closed.allows_workspace());
    }

    #[test]
    fn preloaded_skills_are_checked_screened_and_allowed() {
        let with = |json: &str| AgentFields { skills_json: Some(json.into()), ..fields(Some(r#"["builtin:read_file"]"#), 10) };
        let ok = check_fields(with(r#"["pdf","docx","pdf"]"#)).unwrap();
        assert_eq!(ok.skills_json.as_deref(), Some(r#"["pdf","docx"]"#));
        assert_eq!(check_fields(with("[]")).unwrap().skills_json, None);
        assert!(check_fields(with(r#"["Not Valid"]"#)).is_err());
        assert!(check_fields(with("pdf")).is_err());
        let many: Vec<String> = (0..=MAX_SKILLS).map(|i| format!("s{i}")).collect();
        assert!(check_fields(with(&serde_json::to_string(&many).unwrap())).is_err());

        let (db, _dir) = fresh_db();
        let policy = Policy::of(&db.create_agent(&ok).unwrap());
        assert_eq!(policy.preloaded, ["pdf", "docx"]);
        assert_eq!(
            policy.skills(),
            Some(HashSet::from(["pdf".to_string(), "docx".to_string()])),
            "preloaded is allowed, off the tool list too"
        );

        assert_eq!(screen_skills(Some(r#"["pdf","Bad","pdf"]"#)).as_deref(), Some(r#"["pdf"]"#));
        assert_eq!(screen_skills(Some(r#"["Bad"]"#)), None);
        assert_eq!(screen_skills(Some("not json")), None);
        assert_eq!(screen_skills(None), None);
    }

    #[test]
    fn a_chat_runs_as_its_agent_and_as_none_once_the_agent_is_deleted() {
        let (db, _dir) = fresh_db();
        let agent = db.create_agent(&fields(Some("[]"), 3)).unwrap();
        let session = db.create_session("t", "ollama", "m", None, None).unwrap();
        assert_eq!(Policy::for_session(&db, &session.id), Policy::default());

        db.set_session_agent(&session.id, Some(&agent.id)).unwrap();
        let policy = Policy::for_session(&db, &session.id);
        assert_eq!((policy.tools.map(|t| t.len()), policy.max_rounds), (Some(0), 3));

        db.delete_agent(&agent.id).unwrap();
        assert_eq!(db.get_session(&session.id).unwrap().unwrap().agent_id, None);
        assert_eq!(Policy::for_session(&db, &session.id), Policy::default());
    }

    #[test]
    fn a_built_in_agent_has_its_own_tool_list() {
        let (db, _dir) = fresh_db();
        let reviewer = Policy::for_agent(&db, Some("builtin:code-reviewer"));
        assert!(reviewer.allows(&def(BUILTIN_SERVER_ID, "read_file")));
        assert!(!reviewer.allows(&def(BUILTIN_SERVER_ID, "write_file")), "reads, never writes");
        assert!(reviewer.allows_workspace() && !reviewer.allows_mcp());
        assert_eq!(reviewer.max_rounds, DEFAULT_TOOL_ROUNDS);
        let translator = Policy::for_agent(&db, Some("builtin:translator"));
        assert_eq!(translator.tools, Some(HashSet::new()));
        assert!(!translator.allows_workspace() && !translator.allows_agent("any"));
        // One this build doesn't know runs as no agent.
        assert_eq!(Policy::for_agent(&db, Some("builtin:gone")), Policy::default());
        // Every tool listed is one an agent's tool list can name: a typo
        // would quietly take it away.
        let known: HashSet<String> =
            crate::commands::agent_builtin_tools().into_iter().map(|t| format!("builtin:{}", t.name)).collect();
        for id in BUILTIN_TOOLS.iter().flat_map(|(_, ids)| ids.iter()) {
            assert!(known.contains(*id), "`{id}` names no built-in tool");
        }
        assert!(check_ref(&db, Some("builtin:code-reviewer")).is_ok());
        assert!(check_ref(&db, Some("builtin:Not A Key")).is_err());
        assert!(check_ref(&db, Some("no-such-row")).is_err());
        assert!(check_ref(&db, None).is_ok());
    }

    #[test]
    fn fields_are_checked_and_tidied() {
        let ok = check_fields(AgentFields {
            name: "  Reviewer ".into(),
            provider: Some("ollama".into()),
            model: Some(" qwen3:8b ".into()),
            params_json: Some(r#"{"temperature":0.2}"#.into()),
            description: " Finds bugs,\n  fast. ".into(),
            tone_id: Some(" direct ".into()),
            starters_json: Some(r#"["  Review\n this ", "", "Review this", "Find bugs"]"#.into()),
            ..fields(Some(r#"["builtin:calculate","builtin:calculate","agent:a-1"]"#), 12)
        })
        .unwrap();
        assert_eq!(ok.name, "Reviewer");
        assert_eq!(ok.model.as_deref(), Some("qwen3:8b"));
        assert_eq!(ok.tools_json.as_deref(), Some(r#"["builtin:calculate","agent:a-1"]"#));
        assert_eq!(ok.description, "Finds bugs, fast.");
        assert_eq!(ok.tone_id.as_deref(), Some("direct"));
        assert_eq!(ok.starters_json.as_deref(), Some(r#"["Review this","Find bugs"]"#));
        let blank = check_fields(AgentFields { starters_json: Some(r#"[" "]"#.into()), ..fields(None, 10) }).unwrap();
        assert_eq!(blank.starters_json, None, "no starters left: none");

        let bad = [
            AgentFields { name: " ".into(), ..fields(None, 10) },
            AgentFields { icon: "Bad Icon".into(), ..fields(None, 10) },
            AgentFields { provider: Some("ollama".into()), ..fields(None, 10) },
            // Not a connection id at all. (One that's well-formed but not set
            // up is refused where the agent is saved.)
            AgentFields { provider: Some("Not An Id".into()), model: Some("m".into()), ..fields(None, 10) },
            AgentFields { params_json: Some(r#"{"temperature":"hot"}"#.into()), ..fields(None, 10) },
            fields(Some(r#"["calculate"]"#), 10),
            AgentFields { description: "x".repeat(MAX_DESCRIPTION_CHARS + 1), ..fields(None, 10) },
            AgentFields { tone_id: Some("Not A Tone".into()), ..fields(None, 10) },
            AgentFields { starters_json: Some("{}".into()), ..fields(None, 10) },
            AgentFields {
                starters_json: Some(serde_json::to_string(&["s".repeat(MAX_STARTER_CHARS + 1)]).unwrap()),
                ..fields(None, 10)
            },
            AgentFields {
                starters_json: Some(
                    serde_json::to_string(&(0..=MAX_STARTERS).map(|i| i.to_string()).collect::<Vec<_>>()).unwrap(),
                ),
                ..fields(None, 10)
            },
            fields(None, 0),
            fields(None, MAX_ROUNDS_LIMIT + 1),
        ];
        for f in bad {
            assert!(check_fields(f.clone()).is_err(), "{f:?}");
        }
    }
}
