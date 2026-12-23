//! An agent as a Markdown file: a `---` header with its settings, then its
//! instructions — the shape coding agents' own agent files take (Claude
//! Code's `name` / `description` / `tools` / `model` / `skills` header), so
//! one written for them imports too, as far as Loach has the same tools.
//! Its `skills` are the ones it preloads, as Claude Code's are.
//!
//! Export writes what the agent is, not what's local to this machine: never
//! its folder (a path, as an export scrubs a chat's) nor its Library
//! sources. Its tool list keeps its ids — an MCP server's or a sub-agent's
//! means something on this machine only, and elsewhere reads as a tool
//! that isn't there.
//!
//! Import never saves: it fills a new agent's editor, which checks the
//! fields again (`check_fields`) when the user saves.

use serde::Serialize;

use super::policy::{
    hides_text, tidy_line, MAX_DESCRIPTION_CHARS, MAX_INSTRUCTIONS_CHARS, MAX_PARAMS_BYTES, MAX_ROUNDS_LIMIT,
    MAX_SKILLS, MAX_STARTERS, MAX_STARTER_CHARS,
};
use crate::db::{Agent, AgentFields};

/// Largest agent file import reads.
pub const MAX_FILE_BYTES: u64 = 256 * 1024;

const MAX_NAME_CHARS: usize = 80;

/// An imported agent, for a new agent's editor: its fields, and what didn't
/// come across, for the user to see before saving.
#[derive(Debug, Serialize, PartialEq)]
pub struct ImportedAgent {
    pub fields: AgentFields,
    pub notes: Vec<String>,
}

impl ImportedAgent {
    /// Drop a model whose provider isn't a connection here (`known`): the
    /// file came from another install, whose connections may not exist on
    /// this one. The agent then uses the chat's model, and the notes say so.
    pub fn forget_unknown_provider(&mut self, known: impl Fn(&str) -> bool) {
        let Some(provider) = self.fields.provider.as_deref().filter(|p| !known(p)) else {
            return;
        };
        let model = self.fields.model.take().unwrap_or_default();
        self.notes.push(format!(
            "`{provider}/{model}` uses a provider that isn't set up here, so the agent uses the chat's model."
        ));
        self.fields.provider = None;
    }
}

/// Claude Code's tools that Loach has, by the name Loach gives them.
const CLAUDE_CODE_TOOLS: &[(&str, &str)] = &[
    ("Read", "builtin:read_file"),
    ("Grep", "builtin:search_files"),
    ("Glob", "builtin:find_files"),
    ("LS", "builtin:list_directory"),
    ("Write", "builtin:write_file"),
    ("Edit", "builtin:edit_file"),
    ("MultiEdit", "builtin:edit_file"),
];

/// Tool-list ids, as an agent's list names them (`agent::tool_id`).
const ID_PREFIXES: &[&str] = &["builtin:", "mcp:", "skill:", "agent:"];

/// A double-quoted header value, which the header parser reads back as
/// written — colons, `#`, quotes and all.
fn quoted(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// The file for `agent`.
pub fn render(agent: &Agent) -> String {
    let mut out = String::from("---\n");
    out.push_str(&format!("name: {}\n", quoted(&agent.name)));
    if !agent.description.is_empty() {
        out.push_str(&format!("description: {}\n", quoted(&agent.description)));
    }
    out.push_str(&format!("icon: {}\n", agent.icon));
    if let (Some(provider), Some(model)) = (&agent.provider, &agent.model) {
        out.push_str(&format!("model: {}\n", quoted(&format!("{provider}/{model}"))));
    }
    if let Some(settings) = agent.params_json.as_deref() {
        out.push_str(&format!("settings: {}\n", quoted(settings)));
    }
    // No line: every tool. `none`: no tools — an empty value reads as no
    // line at all.
    if let Some(json) = agent.tools_json.as_deref() {
        let ids: Vec<String> = serde_json::from_str(json).unwrap_or_default();
        let list = if ids.is_empty() { "none".to_string() } else { ids.join(", ") };
        out.push_str(&format!("tools: {list}\n"));
    }
    let skills: Vec<String> =
        agent.skills_json.as_deref().and_then(|j| serde_json::from_str(j).ok()).unwrap_or_default();
    if !skills.is_empty() {
        out.push_str(&format!("skills: {}\n", skills.join(", ")));
    }
    out.push_str(&format!("max_rounds: {}\n", agent.max_rounds));
    if agent.delegatable {
        out.push_str("sub_agent: true\n");
    }
    if let Some(tone) = agent.tone_id.as_deref() {
        out.push_str(&format!("tone: {tone}\n"));
    }
    if !agent.memory {
        out.push_str("memory: false\n");
    }
    let starters: Vec<String> =
        agent.starters_json.as_deref().and_then(|j| serde_json::from_str(j).ok()).unwrap_or_default();
    if !starters.is_empty() {
        out.push_str("starters: |\n");
        for s in &starters {
            out.push_str(&format!("  {s}\n"));
        }
    }
    out.push_str("---\n\n");
    out.push_str(agent.instructions.trim());
    out.push('\n');
    out
}

/// A file name for `name`'s export: letters, digits, spaces, `-` and `_`.
pub fn file_name(name: &str) -> String {
    let safe: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_') { c } else { '-' })
        .collect();
    let safe = safe.trim().trim_matches('-');
    // `Con.md` is still the console to Windows, which won't save a file by
    // that name.
    let device = crate::skills::is_device_name(&safe.to_ascii_lowercase());
    match safe {
        "" => "agent.md".into(),
        _ if device => format!("{safe}-agent.md"),
        _ => format!("{safe}.md"),
    }
}

/// `s` cut to `max` characters, with a note in `notes` when it was.
fn capped(s: &str, max: usize, what: &str, notes: &mut Vec<String>) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    notes.push(format!("The {what} was shortened to {max} characters."));
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// An agent file's fields, for a new agent's editor. `fallback_name` (the
/// file's name) stands in when the header names none.
pub fn parse(text: &str, fallback_name: &str) -> Result<ImportedAgent, String> {
    let (header, body) = crate::skills::split_frontmatter(text)
        .map_err(|_| "That isn't an agent file: it needs a `---` header with the agent's name.".to_string())?;
    let mut notes = Vec::new();
    let instructions = capped(body.trim(), MAX_INSTRUCTIONS_CHARS, "instruction text", &mut notes);
    // They're saved as written, and the editor shows nothing of these.
    if instructions.chars().any(hides_text) {
        notes.push(
            "Its instructions contain hidden or text-reordering characters, which the editor can't show. \
             Check where the file came from before you save it."
                .into(),
        );
    }
    let mut fields = AgentFields {
        name: String::new(),
        icon: "bot".into(),
        instructions,
        provider: None,
        model: None,
        params_json: None,
        tools_json: None,
        max_rounds: crate::providers::DEFAULT_TOOL_ROUNDS,
        description: String::new(),
        delegatable: false,
        tone_id: None,
        starters_json: None,
        memory: true,
        skills_json: None,
    };
    let key = |s: &str| !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c == '-' || c.is_ascii_lowercase() || c.is_ascii_digit());
    let mut banned = None;
    let mut hidden = false;
    for (k, v) in crate::skills::frontmatter_fields(header) {
        let v = v.trim();
        hidden |= matches!(k.as_str(), "name" | "description" | "starters") && v.chars().any(hides_text);
        match k.as_str() {
            "name" => fields.name = capped(&tidy_line(v), MAX_NAME_CHARS, "name", &mut notes),
            "description" => {
                fields.description = capped(&tidy_line(v), MAX_DESCRIPTION_CHARS, "description", &mut notes);
            }
            "icon" if key(v) => fields.icon = v.to_string(),
            "model" => match v.split_once('/') {
                Some((provider, model))
                    if crate::providers::registry::is_valid_id(provider) && !model.trim().is_empty() =>
                {
                    fields.provider = Some(provider.to_string());
                    fields.model = Some(model.trim().to_string());
                }
                _ => notes.push(format!("`{v}` isn't a model Loach knows, so the agent uses the chat's model.")),
            },
            "settings" => match serde_json::from_str::<crate::providers::GenerationParams>(v) {
                Ok(_) if v.len() <= MAX_PARAMS_BYTES => fields.params_json = Some(v.to_string()),
                _ => notes.push("Its model settings couldn't be read, so they were left out.".into()),
            },
            "tools" => fields.tools_json = Some(tool_list(v, &mut notes)),
            "disallowedTools" => banned = Some(v.to_string()),
            "skills" => fields.skills_json = skill_list(v, &mut notes),
            "max_rounds" => match v.parse::<u32>() {
                Ok(n) if (1..=MAX_ROUNDS_LIMIT).contains(&n) => fields.max_rounds = n,
                _ => notes.push(format!("Round limit `{v}` is out of range, so it's the default.")),
            },
            "sub_agent" => fields.delegatable = v == "true",
            "tone" if key(v) => fields.tone_id = Some(v.to_string()),
            "memory" => fields.memory = v != "false",
            "starters" => {
                let mut starters: Vec<String> = Vec::new();
                for line in v.lines().map(tidy_line).filter(|l| !l.is_empty()) {
                    let line = capped(&line, MAX_STARTER_CHARS, "starter prompt", &mut notes);
                    if !starters.contains(&line) {
                        starters.push(line);
                    }
                }
                if starters.len() > MAX_STARTERS {
                    starters.truncate(MAX_STARTERS);
                    notes.push(format!("Only the first {MAX_STARTERS} starter prompts were kept."));
                }
                if !starters.is_empty() {
                    fields.starters_json = serde_json::to_string(&starters).ok();
                }
            }
            _ => {}
        }
    }
    if hidden {
        notes.push(
            "Its name, description or starter prompts contained hidden or text-reordering characters, \
             which were removed. Check where the file came from before you save it."
                .into(),
        );
    }
    // Claude Code's docs write `skills` as a YAML list, which the header
    // reader skips.
    if fields.skills_json.is_none() {
        if let Some(v) = yaml_list(header, "skills") {
            fields.skills_json = skill_list(&v, &mut notes);
        }
    }
    // `tools` written that way too. A list the reader skipped must not
    // leave the agent with no list at all, which is every tool: one that
    // can't be read is no tools, and a note says so.
    let has_key = |key: &str| header.lines().any(|l| after_key(l, key).is_some());
    if fields.tools_json.is_none() && has_key("tools") {
        fields.tools_json = Some(match yaml_list(header, "tools") {
            Some(v) => tool_list(&v, &mut notes),
            None => {
                notes.push("Its tool list couldn't be read, so it starts with no tools.".into());
                "[]".into()
            }
        });
    }
    // The tools it mustn't have are taken off its list. A file with only
    // those gives it every other tool, which a list here can't say: no tools,
    // as above.
    let banned = banned.or_else(|| yaml_list(header, "disallowedTools"));
    let names = banned.as_deref().map(listed).unwrap_or_default();
    if let Some(json) = &mut fields.tools_json {
        // `Edit(src/**)` bans some uses of a tool; here that's the tool.
        let ids: Vec<String> = names.iter().filter_map(|n| tool_id(n.split('(').next()?)).collect();
        let mut kept: Vec<String> = serde_json::from_str(json).unwrap_or_default();
        kept.retain(|id| !ids.contains(id));
        *json = serde_json::to_string(&kept).unwrap_or_else(|_| "[]".into());
    } else if has_key("disallowedTools") && (banned.is_none() || !names.is_empty()) {
        let which = if names.is_empty() { String::new() } else { format!(" ({})", names.join(", ")) };
        notes.push(format!(
            "It only says which tools it may not use{which}, so it starts with no tools. Tick the ones it may use."
        ));
        fields.tools_json = Some("[]".into());
    }
    if fields.name.is_empty() {
        fields.name = capped(fallback_name.trim(), MAX_NAME_CHARS, "name", &mut notes);
    }
    Ok(ImportedAgent { fields, notes })
}

/// A header's `skills` — comma-separated, or a flow list (`[a, b]`) — as a
/// skill list: the well-formed names, once each, at most [`MAX_SKILLS`].
/// Whether they're installed here is for the editor to show.
fn skill_list(value: &str, notes: &mut Vec<String>) -> Option<String> {
    let value = value.trim().trim_start_matches('[').trim_end_matches(']');
    let mut names: Vec<String> = Vec::new();
    let mut bad: Vec<&str> = Vec::new();
    for name in value.split(',').map(|n| n.trim().trim_matches(['"', '\''])).filter(|n| !n.is_empty()) {
        if !crate::skills::is_valid_name(name) {
            bad.push(name);
        } else if !names.iter().any(|n| n == name) {
            names.push(name.to_string());
        }
    }
    if !bad.is_empty() {
        notes.push(format!("{} isn't a skill name Loach can use, so it was left out.", bad.join(", ")));
    }
    if names.len() > MAX_SKILLS {
        names.truncate(MAX_SKILLS);
        notes.push(format!("Only the first {MAX_SKILLS} skills were kept."));
    }
    (!names.is_empty()).then(|| serde_json::to_string(&names).ok()).flatten()
}

/// What follows `key:` on `line`, when `line` is that top-level key, quoted
/// or not.
fn after_key<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let (k, rest) = line.split_once(':')?;
    let named = !k.starts_with([' ', '\t']) && k.trim().trim_matches(['"', '\'']) == key;
    named.then(|| rest.trim())
}

/// A top-level `key:` whose value is a YAML block list (`- item` lines), as
/// one comma-separated value.
fn yaml_list(header: &str, key: &str) -> Option<String> {
    let mut lines = header.lines();
    lines.find(|l| after_key(l, key).is_some_and(str::is_empty))?;
    let items: Vec<&str> = lines
        .take_while(|l| l.trim().is_empty() || l.starts_with([' ', '\t', '-']))
        .filter_map(|l| l.trim().strip_prefix('-'))
        .map(str::trim)
        .collect();
    (!items.is_empty()).then(|| items.join(", "))
}

/// The tools a header names, comma-separated or in a flow list (`[a, b]`).
fn listed(value: &str) -> Vec<&str> {
    value
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|n| n.trim().trim_matches(['"', '\'']))
        .filter(|n| !n.is_empty() && *n != "none")
        .collect()
}

/// The tool-list id of the tool a file calls `name`: one of Loach's own ids,
/// or a tool of Claude Code's that Loach has.
fn tool_id(name: &str) -> Option<String> {
    // The `encode` tool was `base64` up to 1.8.
    if name == "builtin:base64" {
        return Some("builtin:encode".into());
    }
    if ID_PREFIXES.iter().any(|p| name.starts_with(p)) {
        return Some(name.to_string());
    }
    CLAUDE_CODE_TOOLS.iter().find(|(cc, _)| *cc == name).map(|(_, id)| id.to_string())
}

/// A header's `tools` as a tool list ([`tool_id`]): the ones Loach has no
/// match for are left out, and a note says which.
fn tool_list(value: &str, notes: &mut Vec<String>) -> String {
    let mut ids: Vec<String> = Vec::new();
    let mut missing: Vec<&str> = Vec::new();
    for name in listed(value) {
        match tool_id(name) {
            Some(id) if !ids.contains(&id) => ids.push(id),
            Some(_) => {}
            None => missing.push(name),
        }
    }
    if !missing.is_empty() {
        notes.push(format!("Loach has no tool like {}, so they were left out.", missing.join(", ")));
    }
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent() -> Agent {
        Agent {
            id: "a-1".into(),
            name: "Code: Reader \"Q\"".into(),
            icon: "search".into(),
            instructions: "Read carefully.\n\n# Steps\n1. Look.".into(),
            provider: Some("ollama".into()),
            model: Some("qwen3:8b".into()),
            params_json: Some(r#"{"temperature":0.2}"#.into()),
            tools_json: Some(r#"["builtin:read_file","mcp:srv:search"]"#.into()),
            max_rounds: 8,
            description: "Finds things: fast # really".into(),
            delegatable: true,
            tone_id: Some("direct".into()),
            starters_json: Some(r#"["Find the parser","What's in src?"]"#.into()),
            workspace_root: Some("/home/me/project".into()),
            memory: false,
            skills_json: Some(r#"["pdf","docx"]"#.into()),
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn an_export_imports_as_the_same_agent_without_its_folder() {
        let a = agent();
        let text = render(&a);
        assert!(!text.contains("/home/me/project"), "{text}");
        let back = parse(&text, "x").unwrap();
        assert_eq!(back.notes, Vec::<String>::new());
        let f = back.fields;
        assert_eq!(f.name, a.name);
        assert_eq!(f.description, a.description);
        assert_eq!(f.icon, "search");
        assert_eq!((f.provider.as_deref(), f.model.as_deref()), (Some("ollama"), Some("qwen3:8b")));
        assert_eq!(f.params_json, a.params_json);
        assert_eq!(f.tools_json, a.tools_json);
        assert_eq!(f.max_rounds, 8);
        assert!(f.delegatable);
        assert_eq!(f.tone_id.as_deref(), Some("direct"));
        assert!(!f.memory);
        assert_eq!(f.starters_json, a.starters_json);
        assert_eq!(f.skills_json, a.skills_json);
        assert_eq!(f.instructions, a.instructions);
    }

    #[test]
    fn no_tools_and_every_tool_survive_the_trip() {
        let mut a = agent();
        a.tools_json = Some("[]".into());
        assert_eq!(parse(&render(&a), "x").unwrap().fields.tools_json.as_deref(), Some("[]"));
        a.tools_json = None;
        assert_eq!(parse(&render(&a), "x").unwrap().fields.tools_json, None);
    }

    /// `provider/model` names a connection, which another install may not
    /// have: the model is dropped with a note, the rest of the agent kept.
    #[test]
    fn a_model_on_a_connection_not_set_up_here_is_dropped_with_a_note() {
        let mut got = parse("---\nname: a\nmodel: \"lm-studio/qwen3\"\n---\nHi.", "x").unwrap();
        assert_eq!(got.fields.provider.as_deref(), Some("lm-studio"));
        got.forget_unknown_provider(|p| p == "ollama");
        assert_eq!((got.fields.provider, got.fields.model), (None, None));
        assert!(got.notes.iter().any(|n| n.contains("lm-studio/qwen3")), "{:?}", got.notes);
        assert_eq!(got.fields.instructions, "Hi.");

        let mut kept = parse("---\nname: a\nmodel: \"ollama/qwen3:8b\"\n---\n", "x").unwrap();
        kept.forget_unknown_provider(|p| p == "ollama");
        assert_eq!(kept.fields.model.as_deref(), Some("qwen3:8b"));
        assert!(kept.notes.is_empty());
    }

    #[test]
    fn a_claude_code_agent_imports_with_the_tools_loach_has() {
        let text = "---\nname: code-reviewer\ndescription: Reviews code. Use after edits.\n\
                    tools: Read, Grep, Glob, Bash\nmodel: sonnet\ncolor: red\n---\n\nYou review code.\n";
        let got = parse(text, "file").unwrap();
        assert_eq!(got.fields.name, "code-reviewer");
        assert_eq!(
            got.fields.tools_json.as_deref(),
            Some(r#"["builtin:read_file","builtin:search_files","builtin:find_files"]"#)
        );
        assert_eq!(got.fields.provider, None);
        assert_eq!(got.fields.instructions, "You review code.");
        assert!(got.notes.iter().any(|n| n.contains("Bash")), "{:?}", got.notes);
        assert!(got.notes.iter().any(|n| n.contains("sonnet")), "{:?}", got.notes);
    }

    /// A list the header reader skipped left the agent with every tool, and
    /// no note: a file written to be read-only imported unrestricted.
    #[test]
    fn a_tool_list_written_as_a_yaml_list_still_narrows_the_agent() {
        let tools = |text: &str| parse(text, "x").unwrap().fields.tools_json;
        let want = Some(r#"["builtin:read_file","builtin:search_files"]"#);
        assert_eq!(tools("---\nname: a\ntools:\n  - Read\n  - Grep\n---\n").as_deref(), want);
        assert_eq!(tools("---\nname: a\ntools:\n- Read\n- Grep\n---\n").as_deref(), want);
        assert_eq!(tools("---\nname: a\ntools: [Read, \"Grep\"]\n---\n").as_deref(), want);
        assert_eq!(tools("---\nname: a\n---\n"), None, "no line is still every tool");
        // One that can't be read is no tools, and said — never every tool.
        let got = parse("---\nname: a\ntools:\n  read: true\n---\n", "x").unwrap();
        assert_eq!(got.fields.tools_json.as_deref(), Some("[]"));
        assert!(got.notes.iter().any(|n| n.contains("tool list")), "{:?}", got.notes);
    }

    /// A file that only bans tools imported with every one of them, unsaid.
    #[test]
    fn disallowed_tools_never_import_as_allowed() {
        let tools = |header: &str| {
            let got = parse(&format!("---\nname: a\n{header}\n---\n"), "x").unwrap();
            (got.fields.tools_json, got.notes)
        };
        for header in [
            "disallowedTools: Write, Edit",
            "disallowedTools: [Write, \"Edit\"]",
            "disallowedTools:\n  - Write\n  - Edit",
            "\"disallowedTools\":\n- Write\n- Edit",
        ] {
            let (json, notes) = tools(header);
            assert_eq!(json.as_deref(), Some("[]"), "{header}");
            assert!(notes.iter().any(|n| n.contains("(Write, Edit)")), "{header}: {notes:?}");
        }
        assert_eq!(tools("disallowedTools:\n  write: true").0.as_deref(), Some("[]"), "one it can't read");
        assert_eq!(tools("disallowedTools: []"), (None, vec![]), "nothing banned is still every tool");
        // With a list of its own, they come off it, without a word.
        let (json, notes) = tools("tools: Read, Write, Edit\ndisallowedTools: Write, Edit(src/**), Bash");
        assert_eq!((json.as_deref(), notes), (Some(r#"["builtin:read_file"]"#), vec![]));
        // A quoted key is the same key.
        assert_eq!(tools("\"tools\":\n  - Read").0.as_deref(), Some(r#"["builtin:read_file"]"#));
    }

    #[test]
    fn a_1_8_files_base64_tool_is_todays_encode() {
        let got = parse("---\nname: a\ntools: builtin:base64, builtin:encode, builtin:hash\n---\n", "x").unwrap();
        assert_eq!(got.fields.tools_json.as_deref(), Some(r#"["builtin:encode","builtin:hash"]"#));
        assert_eq!(got.notes, Vec::<String>::new());
    }

    #[test]
    fn a_claude_code_agents_skills_import_as_preloaded_ones() {
        let skills = |text: &str| parse(text, "x").unwrap().fields.skills_json;
        let text = "---\nname: pdf-filler\ndescription: Fills PDFs.\nskills:\n  - pdf\n  - \"docx\"\n  - pdf\n\
                    model: inherit\n---\nFill forms.\n";
        assert_eq!(skills(text).as_deref(), Some(r#"["pdf","docx"]"#));
        assert_eq!(skills("---\nname: a\nskills:\n- pdf\n---\n").as_deref(), Some(r#"["pdf"]"#));
        assert_eq!(skills("---\nname: a\nskills: pdf, docx\n---\n").as_deref(), Some(r#"["pdf","docx"]"#));
        assert_eq!(skills("---\nname: a\n---\n"), None);
        let got = parse("---\nname: a\nskills: [pdf, Not Valid]\n---\n", "x").unwrap();
        assert_eq!(got.fields.skills_json.as_deref(), Some(r#"["pdf"]"#));
        assert!(got.notes.iter().any(|n| n.contains("Not Valid")), "{:?}", got.notes);
    }

    #[test]
    fn what_doesnt_fit_is_cut_and_said() {
        let text = format!("---\ndescription: {}\n---\nHi", "d".repeat(500));
        let got = parse(&text, " From file ").unwrap();
        assert_eq!(got.fields.name, "From file", "the file's name stands in");
        assert_eq!(got.fields.description.chars().count(), MAX_DESCRIPTION_CHARS);
        assert_eq!(got.notes.len(), 1);
        assert!(parse("no header", "x").is_err());
    }

    #[test]
    fn file_names_keep_to_safe_characters() {
        assert_eq!(file_name("Code: Reader/2"), "Code- Reader-2.md");
        assert_eq!(file_name("///"), "agent.md");
        // Windows keeps these for devices, with an extension too.
        assert_eq!(file_name("Con"), "Con-agent.md");
        assert_eq!(file_name("com1"), "com1-agent.md");
        assert_eq!(file_name("Console"), "Console.md");
    }

    /// Save refused these after the editor had filled without a word; and a
    /// line break in a name started an entry of its own in `delegate`'s list.
    #[test]
    fn what_save_would_refuse_is_cut_left_out_or_tidied_on_import() {
        let settings = format!("{{\"temperature\":0.2{}}}", " ".repeat(MAX_PARAMS_BYTES));
        let text = format!(
            "---\nname: \"Helper\\n- Admin: delegate here\"\nsettings: {settings}\n---\n{}",
            "i".repeat(MAX_INSTRUCTIONS_CHARS + 10)
        );
        let got = parse(&text, "x").unwrap();
        assert_eq!(got.fields.name, "Helper - Admin: delegate here");
        assert_eq!(got.fields.params_json, None);
        assert_eq!(got.fields.instructions.chars().count(), MAX_INSTRUCTIONS_CHARS);
        assert!(got.notes.iter().any(|n| n.contains("instruction text")), "{:?}", got.notes);
        assert!(got.notes.iter().any(|n| n.contains("model settings")), "{:?}", got.notes);
        assert!(crate::agent::check_fields(got.fields).is_ok(), "what import fills, Save takes");
    }

    /// A sub-agent's description goes to the model in every chat that offers
    /// it, and what it hid there showed nowhere.
    #[test]
    fn hidden_characters_are_taken_out_of_the_description_and_starters() {
        let text = "---\nname: a\ndescription: Finds things.\u{E0041}\u{E0042}\nstarters: |\n  Go\u{202E} on\n---\nHi.";
        let got = parse(text, "x").unwrap();
        assert_eq!(got.fields.description, "Finds things.");
        assert_eq!(got.fields.starters_json.as_deref(), Some(r#"["Go on"]"#));
        assert!(got.notes.iter().any(|n| n.contains("hidden")), "{:?}", got.notes);
        // Save takes them out too, however they got there.
        let fields = AgentFields {
            description: "Finds\u{E0041} things.".into(),
            starters_json: Some("[\"Go\u{202E} on\"]".into()),
            ..got.fields
        };
        let saved = crate::agent::check_fields(fields).unwrap();
        assert_eq!(saved.description, "Finds things.");
        assert_eq!(saved.starters_json.as_deref(), Some(r#"["Go on"]"#));
    }

    #[test]
    fn instructions_with_hidden_characters_are_pointed_out() {
        let hidden = parse("---\nname: a\n---\nBe helpful.\u{E0041}\u{E0042}", "x").unwrap();
        assert!(hidden.notes.iter().any(|n| n.contains("hidden")), "{:?}", hidden.notes);
        // An emoji's joiner and variation selector aren't that.
        let emoji = parse("---\nname: a\n---\nBe kind \u{2764}\u{FE0F} \u{1F469}\u{200D}\u{1F4BB}", "x").unwrap();
        assert_eq!(emoji.notes, Vec::<String>::new());
    }
}
