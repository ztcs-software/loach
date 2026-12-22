//! `delegate`: hand a self-contained task to another agent — a sub-agent —
//! which works on it in a fresh conversation, with its own instructions and
//! narrower tools, and sends back only its final answer.
//!
//! What it's for: a small local model's context fills fast, and exploring
//! files or searching fills it with results it needs only long enough to
//! answer one question. A sub-agent does that reading in a conversation of
//! its own; this one only gets the answer.
//!
//! How it fits: the sub-agent runs inside the current reply (`agent::run`),
//! on the same stream — the same Stop, the same approval cards — so the
//! one-reply-at-a-time rule holds. Its limits:
//!
//! - **One level.** A sub-agent can't delegate.
//! - **Shared rounds.** Its rounds come out of the reply's round limit,
//!   less one kept back for the reply to answer with — at most its own
//!   agent's round limit of them.
//! - **Same model.** A sub-agent runs on the chat's model and context
//!   length, whatever its own agent names: switching mid-reply would have
//!   Ollama reload — slow on an 8 GB card — and a different context length
//!   is a reload too. Its agent's temperature, top P, max tokens and
//!   Thinking apply: a request changes those without a reload.
//! - **Narrower tools.** This turn's tools, narrowed to the agent's own list
//!   — never more than the chat has. Not `update_plan` (its plan would
//!   replace the reply's). Skills likewise: of those this turn may use, the
//!   ones its agent allows, with the instructions of the ones it preloads in
//!   its system prompt (`skills::prepare_task`). Loading one lasts for its
//!   task and records nothing in the chat.
//!
//! The targets are the user's saved agents marked as sub-agents
//! (`Agent::delegatable`, opt-in) other than the chat's own — and, when the
//! chat's agent has a tool list, only the ones it names (`agent:<id>`).
//! Built-in agents allow every tool, so they'd be no narrower than this one.
//! On unless switched off in Settings → Tools, and offered only beside other
//! tools — or to a chat whose agent ticks sub-agents in its tool list — and
//! when there is an agent to delegate to.
//!
//! The user can start one too: a request's [`UserDelegation`] runs as the
//! reply's first tool call, before the model's first round.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::Policy;
use crate::db::{Agent, Database};
use crate::mcp::McpToolDef;
use crate::providers::{GenerationParams, PromptTemplate};
use crate::tools::builtin::{BUILTIN_SERVER_ID, SERVER_NAME};

pub const TOOL_NAME: &str = "delegate";
/// Settings → Tools → Sub-agents. On by default.
pub const SETTING_KEY: &str = "delegate_enabled";

/// Characters of an agent's description — or, without one, of its
/// instructions' first line — the tool description shows.
const SUMMARY_CHARS: usize = super::policy::MAX_DESCRIPTION_CHARS;

/// The id of a delegation the user started (`UserDelegation`): its card's,
/// and the call's in the history. Never one of the loop's `call_<round>_<n>`.
pub const USER_CALL_ID: &str = "call_user";

/// That call's id as the provider is sent it: nine letters and digits, the
/// only shape Mistral's API (and servers that follow it) takes one in.
pub const USER_WIRE_ID: &str = "userdeleg";

/// A delegation the user asked for (`/delegate`), sent with the request: the
/// agent, by the name `delegate` knows it by, and the task.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct UserDelegation {
    pub agent: String,
    pub task: String,
}

/// On unless switched off.
pub fn enabled(db: &Database) -> bool {
    db.get_setting(SETTING_KEY).ok().flatten().as_deref() != Some("false")
}

/// Whether `def` is this tool.
pub fn is_delegate_tool(def: &McpToolDef) -> bool {
    def.server_id == BUILTIN_SERVER_ID && def.name == TOOL_NAME
}

/// An agent the reply may delegate to, under the name the tool gives it.
#[derive(Debug, Clone)]
pub(crate) struct Target {
    pub name: String,
    pub agent: Agent,
}

/// What a reply may delegate to, and what a sub-agent is started with.
#[derive(Debug, Clone)]
pub(crate) struct Delegation {
    targets: Vec<Target>,
    /// The note telling the model about the chat's folder (and its project
    /// instructions), for a sub-agent that gets the file tools.
    workspace_note: Option<String>,
    /// The reply's settings, which a sub-agent's are made from.
    params: GenerationParams,
    /// What its agent's instructions are filled in with.
    template: PromptTemplate,
}

/// A sub-agent, ready to run.
#[derive(Debug)]
pub(crate) struct Prepared {
    pub name: String,
    pub system_prompt: String,
    pub tools: Vec<McpToolDef>,
    /// The reply's settings with its agent's own over them
    /// ([`sub_agent_params`]).
    pub params: GenerationParams,
    /// Its agent's round limit.
    pub max_rounds: u32,
    /// What its agent allows, for its skills ([`Self::add_skills`]).
    pub policy: Policy,
    /// The skills its skill tools reach (`skills::Task::scope`): none until
    /// [`Self::add_skills`].
    pub skills: Vec<String>,
}

impl Prepared {
    /// Give it its skills: their instructions after its prompt, and the
    /// skill tools.
    pub fn add_skills(&mut self, task: crate::skills::Task) {
        if let Some(block) = task.prompt {
            self.system_prompt.push_str("

");
            self.system_prompt.push_str(&block);
        }
        self.tools.extend(task.tools);
        self.skills = task.scope;
    }
}

impl Delegation {
    /// The saved agents marked as sub-agents, other than `current` (the
    /// chat's own), that the chat's agent (`policy`) may delegate to, named
    /// uniquely. `None` when there are none.
    pub fn new(
        agents: Vec<Agent>,
        current: Option<&str>,
        policy: &Policy,
        workspace_note: Option<String>,
        params: &GenerationParams,
        template: &PromptTemplate,
    ) -> Option<Self> {
        let mut targets: Vec<Target> = Vec::new();
        let wanted = |a: &Agent| a.delegatable && Some(a.id.as_str()) != current && policy.allows_agent(&a.id);
        for agent in agents.into_iter().filter(wanted) {
            let mut name = agent.name.trim().to_string();
            let mut n = 2;
            while targets.iter().any(|t| t.name.eq_ignore_ascii_case(&name)) {
                name = format!("{} ({n})", agent.name.trim());
                n += 1;
            }
            targets.push(Target { name, agent });
        }
        (!targets.is_empty()).then(|| Self {
            targets,
            workspace_note,
            params: params.clone(),
            template: template.clone(),
        })
    }

    /// Whether `name` is one of the agents `delegate` offers — as a call
    /// names it, case aside.
    pub fn has_target(&self, name: &str) -> bool {
        self.targets.iter().any(|t| t.name.eq_ignore_ascii_case(name.trim()))
    }

    pub fn tool_def(&self) -> McpToolDef {
        let names: Vec<&str> = self.targets.iter().map(|t| t.name.as_str()).collect();
        let list: String = self.targets.iter().map(|t| format!("\n- {}: {}", t.name, summary(&t.agent))).collect();
        McpToolDef {
            server_id: BUILTIN_SERVER_ID.to_string(),
            server_name: SERVER_NAME.to_string(),
            name: TOOL_NAME.to_string(),
            qualified_name: TOOL_NAME.to_string(),
            description: Some(format!(
                "Hand a self-contained task to another agent. It works on it in a fresh \
                 conversation with its own tools and sends back only its final answer, so the \
                 files and results it goes through don't fill up this conversation — good for \
                 exploring, searching or reading a lot to answer one question. It can't see \
                 this conversation: put everything it needs in `task`. It shares this reply's \
                 rounds. The agents:{list}"
            )),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "agent": { "type": "string", "enum": names },
                    "task": {
                        "type": "string",
                        "description": "The task, complete: what to find out or do, any paths or names it needs, and what to put in its answer."
                    }
                },
                "required": ["agent", "task"]
            }),
        }
    }

    /// The sub-agent a call asks for, with its prompt and tools — this
    /// turn's `tools` narrowed to its list. An error the model can read when
    /// the call names no agent or task.
    pub fn prepare(&self, args: &Value, tools: &[McpToolDef]) -> Result<(Prepared, String), String> {
        let wanted = args.get("agent").and_then(Value::as_str).map(str::trim).unwrap_or_default();
        let task = args.get("task").and_then(Value::as_str).map(str::trim).unwrap_or_default();
        if task.is_empty() {
            return Err("missing required `task` argument: say what the agent should do".into());
        }
        let Some(target) = self.targets.iter().find(|t| t.name.eq_ignore_ascii_case(wanted)) else {
            let names: Vec<&str> = self.targets.iter().map(|t| t.name.as_str()).collect();
            return Err(format!("There's no agent named `{wanted}`. The agents: {}.", names.join(", ")));
        };
        let policy = Policy::of(&target.agent);
        let mut tools: Vec<McpToolDef> = tools
            .iter()
            .filter(|t| {
                // Never its own delegation (one level) or the plan (it would
                // replace the reply's), nor questions to the user: it works
                // on its own and reports back. The chat's skill tools
                // neither: they load into the chat, so `add_skills` brings
                // its own.
                let withheld = is_delegate_tool(t)
                    || crate::tools::plan::is_plan_tool(t)
                    || crate::tools::ask_user::is_ask_tool(t)
                    || (t.server_id == BUILTIN_SERVER_ID && crate::skills::is_skill_tool(&t.name));
                !withheld && policy.allows(t)
            })
            .cloned()
            .collect();
        // Its own list decides whether `table` reads files, not the chat's.
        crate::tools::table::offer_files(&mut tools);
        let files = tools.iter().any(|t| {
            t.server_id == BUILTIN_SERVER_ID
                && crate::tools::builtin::workspace_tool_names().any(|n| n == t.name)
        });
        // Templated as the chat's own instructions are: the date line first,
        // unless the instructions place the date themselves.
        let (instructions, dated) = fill(target.agent.instructions.trim(), &self.template.vars);
        let mut system_prompt = String::new();
        if let Some(line) = self.template.date_line.as_deref().filter(|_| !dated) {
            system_prompt.push_str(line);
            system_prompt.push_str("\n\n");
        }
        if !instructions.is_empty() {
            system_prompt.push_str(&instructions);
            system_prompt.push_str("\n\n");
        }
        system_prompt.push_str(
            "You're working on a task handed to you by another assistant. It sees only your \
             final reply — not your tool calls or their results — so do the task with the tools \
             you have, then answer completely and on your own terms: the findings, file paths, \
             code or figures it needs. Don't ask questions back; if something is missing, say \
             what, and do what you can without it.",
        );
        if let Some(note) = self.workspace_note.as_deref().filter(|_| files) {
            system_prompt.push_str("\n\n");
            system_prompt.push_str(note);
        }
        let prepared = Prepared {
            name: target.name.clone(),
            system_prompt,
            tools,
            params: sub_agent_params(&self.params, &target.agent),
            max_rounds: policy.max_rounds,
            policy,
            skills: Vec::new(),
        };
        Ok((prepared, task.to_string()))
    }
}

/// The settings a sub-agent runs with: the reply's, with its agent's own
/// temperature, top P, max tokens and Thinking over them — what a request
/// can change without Ollama reloading the model. Not its context length,
/// which would.
fn sub_agent_params(reply: &GenerationParams, agent: &Agent) -> GenerationParams {
    let own: GenerationParams = agent
        .params_json
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    GenerationParams {
        temperature: own.temperature.or(reply.temperature),
        top_p: own.top_p.or(reply.top_p),
        max_tokens: own.max_tokens.or(reply.max_tokens),
        think: own.think.or(reply.think),
        ..reply.clone()
    }
}

/// `text` with each `{{NAME}}` that `vars` has a value for filled in —
/// spaces inside the braces allowed, as the renderer allows them — and
/// whether one of them was a date or time placeholder, which places the
/// date itself.
fn fill(text: &str, vars: &HashMap<String, String>) -> (String, bool) {
    let mut out = String::with_capacity(text.len());
    let mut dated = false;
    let mut rest = text;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after = &rest[open + 2..];
        let value = after.find("}}").and_then(|close| {
            let name = after[..close].trim();
            vars.get(name).map(|v| (name, v, close))
        });
        match value {
            Some((name, v, close)) => {
                out.push_str(v);
                dated |= name.starts_with("CURRENT_");
                rest = &after[close + 2..];
            }
            None => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    (out, dated)
}

/// What the tool tells the model an agent is for: its description, else the
/// first line of its instructions — cut short.
fn summary(agent: &Agent) -> String {
    let description = agent.description.trim();
    let line = if description.is_empty() {
        agent.instructions.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("")
    } else {
        description
    };
    if line.is_empty() {
        return "(no instructions)".into();
    }
    let mut out: String = line.chars().take(SUMMARY_CHARS).collect();
    if line.chars().count() > SUMMARY_CHARS {
        out.push('…');
    }
    out
}

/// Offer `delegate` in a turn's `tools` when it's switched on, the turn
/// offers other tools — or the user asked for a delegation (`asked`), or the
/// chat's agent ticks sub-agents in its tool list — and there's an agent the
/// chat's agent (`policy`) may delegate to. Returns what the loop needs to
/// run a sub-agent.
#[allow(clippy::too_many_arguments)]
pub(crate) fn offer(
    db: &Database,
    tools: &mut Vec<McpToolDef>,
    current_agent: Option<&str>,
    policy: &Policy,
    workspace_note: Option<String>,
    params: &GenerationParams,
    template: &PromptTemplate,
    asked: bool,
) -> Option<Delegation> {
    if (tools.is_empty() && !asked && !policy.lists_agents()) || !enabled(db) {
        return None;
    }
    let agents = db.list_agents().unwrap_or_else(|e| {
        tracing::warn!("couldn't list agents to delegate to: {e:#}");
        Vec::new()
    });
    let delegation = Delegation::new(agents, current_agent, policy, workspace_note, params, template)?;
    tools.push(delegation.tool_def());
    Some(delegation)
}

/// Whether the delegation the user asked for can run this turn — it has a
/// task, and names an agent `delegate` offers (`offered`) — else what to
/// tell them instead.
pub(crate) fn check_user_delegation(offered: Option<&Delegation>, asked: &UserDelegation) -> Result<(), String> {
    if asked.task.trim().is_empty() {
        return Err("Say what the task is: /delegate <agent> <task>".into());
    }
    match offered {
        Some(d) if d.has_target(&asked.agent) => Ok(()),
        _ => Err(format!(
            "Couldn't hand this to the {} agent: it needs Sub-agent switched on in its editor, \
             Settings → Tools → Sub-agents on, and — if this chat runs as an agent with a tool \
             list — to be ticked under Sub-agents there.",
            asked.agent.trim()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::AgentFields;

    fn fresh_db() -> (Database, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("loach.db")).unwrap();
        db.migrate().unwrap();
        (db, dir)
    }

    /// A saved agent marked as a sub-agent.
    fn agent(db: &Database, name: &str, tools: Option<&str>) -> Agent {
        db.create_agent(&AgentFields {
            name: name.into(),
            icon: "bot".into(),
            instructions: format!("You explore for {name}.\nMore detail."),
            provider: None,
            model: None,
            params_json: None,
            tools_json: tools.map(str::to_owned),
            max_rounds: 10,
            description: String::new(),
            delegatable: true,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        })
        .unwrap()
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

    #[test]
    fn the_targets_are_the_other_saved_agents_named_uniquely() {
        let (db, _dir) = fresh_db();
        let me = agent(&db, "Me", None);
        agent(&db, "Explorer", None);
        agent(&db, "explorer", None);
        let d = Delegation::new(db.list_agents().unwrap(), Some(&me.id), &Policy::default(), None, &GenerationParams::default(), &PromptTemplate::default()).unwrap();
        let names: Vec<&str> = d.targets.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["Explorer", "explorer (2)"]);
        let schema = d.tool_def().input_schema;
        assert_eq!(schema["properties"]["agent"]["enum"], json!(["Explorer", "explorer (2)"]));
        assert!(d.tool_def().description.unwrap().contains("- Explorer: You explore for Explorer."));
        assert!(Delegation::new(vec![me.clone()], Some(&me.id), &Policy::default(), None, &GenerationParams::default(), &PromptTemplate::default()).is_none());
        assert!(d.has_target(" EXPLORER "));
        assert!(!d.has_target("Me"));

        // The user can start one only for an agent on offer, with a task.
        let asked = |agent: &str, task: &str| UserDelegation { agent: agent.into(), task: task.into() };
        assert!(check_user_delegation(Some(&d), &asked("explorer", "find it")).is_ok());
        assert!(check_user_delegation(Some(&d), &asked("Me", "find it")).unwrap_err().contains("Me agent"));
        assert!(check_user_delegation(Some(&d), &asked("Explorer", " ")).unwrap_err().contains("task"));
        assert!(check_user_delegation(None, &asked("Explorer", "find it")).is_err());
    }

    #[test]
    fn only_agents_marked_as_sub_agents_and_on_the_chat_agents_list_are_targets() {
        let (db, _dir) = fresh_db();
        let listed = agent(&db, "Listed", None);
        agent(&db, "Unlisted", None);
        let quiet = agent(&db, "Quiet", None);
        let mut agents = db.list_agents().unwrap();
        agents.iter_mut().filter(|a| a.id == quiet.id).for_each(|a| a.delegatable = false);
        let names = |d: Option<Delegation>| -> Vec<String> {
            d.map(|d| d.targets.into_iter().map(|t| t.name).collect()).unwrap_or_default()
        };
        let none = PromptTemplate::default();
        let params = GenerationParams::default();
        // No agent, or one without a tool list: every one marked.
        let all = Delegation::new(agents.clone(), None, &Policy::default(), None, &params, &none);
        assert_eq!(names(all), ["Listed", "Unlisted"]);
        // An agent's tool list names the ones it may hand tasks to.
        let list = format!(r#"["builtin:read_file","agent:{}"]"#, listed.id);
        let caller = Policy::of(&agent(&db, "Caller", Some(&list)));
        assert_eq!(names(Delegation::new(agents.clone(), None, &caller, None, &params, &none)), ["Listed"]);
        let fussy = Policy { tools: Some(Default::default()), ..Default::default() };
        assert!(Delegation::new(agents, None, &fussy, None, &params, &none).is_none());
    }

    #[test]
    fn the_tool_tells_the_model_an_agent_is_for_by_its_description() {
        let (db, _dir) = fresh_db();
        let mut described = agent(&db, "Reader", None);
        described.description = "Reads a folder and says where things are.".into();
        let d = Delegation::new(vec![described], None, &Policy::default(), None, &GenerationParams::default(), &PromptTemplate::default())
            .unwrap();
        let text = d.tool_def().description.unwrap();
        assert!(text.contains("- Reader: Reads a folder and says where things are."), "{text}");
        assert!(!text.contains("You explore"));
    }

    #[test]
    fn a_sub_agent_gets_this_turns_tools_narrowed_to_its_own() {
        let (db, _dir) = fresh_db();
        agent(&db, "Reader", Some(r#"["builtin:read_file","builtin:update_plan","builtin:delegate","mcp:srv:search"]"#));
        let d = Delegation::new(db.list_agents().unwrap(), None, &Policy::default(), Some("WORKSPACE NOTE".into()), &GenerationParams::default(), &PromptTemplate::default())
            .unwrap();
        let turn = [
            def(BUILTIN_SERVER_ID, "read_file"),
            def(BUILTIN_SERVER_ID, "write_file"),
            def(BUILTIN_SERVER_ID, "update_plan"),
            def(BUILTIN_SERVER_ID, "delegate"),
            def(BUILTIN_SERVER_ID, "activate_skill"),
        ];
        let (sub, task) = d.prepare(&json!({ "agent": "reader", "task": " find it " }), &turn).unwrap();
        assert_eq!(task, "find it");
        let names: Vec<&str> = sub.tools.iter().map(|t| t.name.as_str()).collect();
        // Not write_file (not its), nor the MCP tool (not this turn's), nor
        // the plan, delegation or skill tools.
        assert_eq!(names, ["read_file"]);
        assert!(sub.system_prompt.starts_with("You explore for Reader."));
        assert!(sub.system_prompt.ends_with("WORKSPACE NOTE"), "it has a file tool");
    }

    /// `table` reads files in the chat; a sub-agent whose own list leaves
    /// `read_file` out mustn't get at them through it.
    #[test]
    fn a_sub_agents_table_reads_files_only_if_it_may() {
        let (db, _dir) = fresh_db();
        agent(&db, "Counter", Some(r#"["builtin:table"]"#));
        agent(&db, "Reader", Some(r#"["builtin:table","builtin:read_file"]"#));
        let d = Delegation::new(db.list_agents().unwrap(), None, &Policy::default(), None, &GenerationParams::default(), &PromptTemplate::default()).unwrap();
        let mut turn = vec![def(BUILTIN_SERVER_ID, "table"), def(BUILTIN_SERVER_ID, "read_file")];
        crate::tools::table::offer_files(&mut turn);
        for (name, reads) in [("Counter", false), ("Reader", true)] {
            let (sub, _) = d.prepare(&json!({ "agent": name, "task": "x" }), &turn).unwrap();
            assert_eq!(!sub.tools[0].input_schema["properties"]["path"].is_null(), reads, "{name}");
        }
    }

    #[test]
    fn a_call_without_a_known_agent_or_a_task_is_refused() {
        let (db, _dir) = fresh_db();
        agent(&db, "Reader", None);
        let d = Delegation::new(db.list_agents().unwrap(), None, &Policy::default(), Some("NOTE".into()), &GenerationParams::default(), &PromptTemplate::default()).unwrap();
        assert!(d.prepare(&json!({ "agent": "Reader" }), &[]).unwrap_err().contains("task"));
        assert!(d.prepare(&json!({ "agent": "Nobody", "task": "x" }), &[]).unwrap_err().contains("Reader"));
        // No file tools: no folder note.
        let (sub, _) = d.prepare(&json!({ "agent": "Reader", "task": "x" }), &[]).unwrap();
        assert!(!sub.system_prompt.contains("NOTE"));
    }

    #[test]
    fn it_is_offered_beside_other_tools_when_allowed_and_on() {
        let (db, _dir) = fresh_db();
        let params = GenerationParams::default();
        let open = Policy::default();
        let mut none = Vec::new();
        assert!(offer(&db, &mut none, None, &open, None, &params, &PromptTemplate::default(), false).is_none(), "no agents, no other tools");

        let mut tools = vec![def(BUILTIN_SERVER_ID, "read_file")];
        assert!(offer(&db, &mut tools, None, &open, None, &params, &PromptTemplate::default(), false).is_none(), "no agents");
        agent(&db, "Reader", None);
        assert!(offer(&db, &mut tools, None, &open, None, &params, &PromptTemplate::default(), false).is_some());
        assert!(tools.iter().any(is_delegate_tool));

        let mut tools = vec![def(BUILTIN_SERVER_ID, "read_file")];
        let closed = Policy::of(&agent(&db, "Locked", Some(r#"["builtin:read_file"]"#)));
        assert!(offer(&db, &mut tools, None, &closed, None, &params, &PromptTemplate::default(), false).is_none(), "the chat's agent leaves it out");

        // Asked for by the user, it needs no other tools.
        let mut alone = Vec::new();
        let offered = offer(&db, &mut alone, None, &open, None, &params, &PromptTemplate::default(), true);
        assert!(offered.is_some() && alone.len() == 1);

        // Nor does it for an agent whose tool list is its sub-agents alone:
        // ticking them is asking for it.
        let reader = db.list_agents().unwrap().into_iter().find(|a| a.name == "Reader").unwrap();
        let orchestrator = Policy::of(&agent(&db, "Orchestrator", Some(&format!(r#"["agent:{}"]"#, reader.id))));
        let mut alone = Vec::new();
        let offered = offer(&db, &mut alone, None, &orchestrator, None, &params, &PromptTemplate::default(), false);
        assert!(offered.is_some_and(|d| d.has_target("Reader")) && alone.len() == 1);

        db.set_setting(SETTING_KEY, "false").unwrap();
        let mut tools = vec![def(BUILTIN_SERVER_ID, "read_file")];
        assert!(offer(&db, &mut tools, None, &open, None, &params, &PromptTemplate::default(), false).is_none(), "switched off");
    }

    fn template(date_line: Option<&str>) -> PromptTemplate {
        PromptTemplate {
            vars: HashMap::from([
                ("USER_NAME".to_string(), "Ada".to_string()),
                ("CURRENT_DATE".to_string(), "2026-12-01".to_string()),
            ]),
            date_line: date_line.map(str::to_owned),
        }
    }

    #[test]
    fn placeholders_with_a_value_are_filled_and_others_left() {
        let vars = template(None).vars;
        assert_eq!(fill("Hi {{USER_NAME}}, {{ USER_NAME }}!", &vars), ("Hi Ada, Ada!".into(), false));
        assert_eq!(fill("Today is {{CURRENT_DATE}}.", &vars), ("Today is 2026-12-01.".into(), true));
        assert_eq!(fill("{{OTHER}} {{ {{USER_NAME}} {{", &vars), ("{{OTHER}} {{ Ada {{".into(), false));
    }

    #[test]
    fn a_sub_agents_instructions_are_templated_under_the_date_line() {
        let (db, _dir) = fresh_db();
        let mut fields = AgentFields {
            name: "Reader".into(),
            icon: "bot".into(),
            instructions: "Help {{USER_NAME}}.".into(),
            provider: None,
            model: None,
            params_json: None,
            tools_json: None,
            max_rounds: 10,
            description: String::new(),
            delegatable: true,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        };
        db.create_agent(&fields).unwrap();
        fields.name = "Dated".into();
        fields.instructions = "It's {{CURRENT_DATE}}.".into();
        db.create_agent(&fields).unwrap();
        let t = template(Some("Current date: 2026-12-01 (Tuesday, UTC)."));
        let d = Delegation::new(db.list_agents().unwrap(), None, &Policy::default(), None, &GenerationParams::default(), &t).unwrap();

        let (sub, _) = d.prepare(&json!({ "agent": "Reader", "task": "x" }), &[]).unwrap();
        assert!(sub.system_prompt.starts_with("Current date: 2026-12-01 (Tuesday, UTC).\n\nHelp Ada.\n\n"));
        // Placing the date itself, it gets no date line.
        let (sub, _) = d.prepare(&json!({ "agent": "Dated", "task": "x" }), &[]).unwrap();
        assert!(sub.system_prompt.starts_with("It's 2026-12-01.\n\n"), "{}", sub.system_prompt);
    }

    #[test]
    fn a_sub_agent_runs_with_its_own_settings_but_the_replys_context_length() {
        let (db, _dir) = fresh_db();
        db.create_agent(&AgentFields {
            name: "Quick".into(),
            icon: "bot".into(),
            instructions: String::new(),
            provider: None,
            model: None,
            params_json: Some(r#"{"temperature":0.1,"think":false,"num_ctx":2048}"#.into()),
            tools_json: None,
            max_rounds: 4,
            description: String::new(),
            delegatable: true,
            tone_id: None,
            starters_json: None,
            memory: true,
            skills_json: None,
        })
        .unwrap();
        let reply = GenerationParams {
            temperature: Some(0.8),
            top_p: Some(0.9),
            num_ctx: Some(16384),
            think: Some(true),
            ..Default::default()
        };
        let d = Delegation::new(db.list_agents().unwrap(), None, &Policy::default(), None, &reply, &PromptTemplate::default()).unwrap();
        let (sub, _) = d.prepare(&json!({ "agent": "Quick", "task": "x" }), &[]).unwrap();
        assert_eq!(sub.params.temperature, Some(0.1));
        assert_eq!(sub.params.think, Some(false));
        assert_eq!(sub.params.top_p, Some(0.9), "not set on the agent: the reply's");
        assert_eq!(sub.params.num_ctx, Some(16384), "another context length would reload the model");
        assert_eq!(sub.max_rounds, 4);
    }

    /// Mistral's API answers 400 to any other shape, on the first round of
    /// a `/delegate` reply.
    #[test]
    fn the_users_delegation_goes_to_the_provider_under_nine_letters_and_digits() {
        assert_eq!(USER_WIRE_ID.len(), 9);
        assert!(USER_WIRE_ID.chars().all(|c| c.is_ascii_alphanumeric()));
    }
}
