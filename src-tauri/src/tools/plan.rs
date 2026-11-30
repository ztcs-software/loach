//! `update_plan`: a short checklist the model keeps for a multi-step task.
//! Each call sends the whole list; the agent loop shows it pinned above the
//! message box (`StreamEvent::Plan`) as it changes. Writing the steps down,
//! and ticking them off, helps a small local model stay on task across many
//! tool rounds — and the user can see where it is.
//!
//! On unless switched off in Settings → Tools, but only ever offered beside
//! other tools ([`offer`]): a chat with no tools doesn't get this one, which
//! would make it send tool definitions to a model that may not take any.
//! Not in the built-in registry ([`super::builtin`]) for that reason.

use serde::Serialize;
use serde_json::{json, Value};

use crate::db::Database;
use crate::mcp::{McpCallResult, McpToolDef};

pub const TOOL_NAME: &str = "update_plan";
/// Settings → Tools → Plan checklist. Not a `*_tool_enabled` key, which
/// would place it in the registry's set (see the module note).
pub const SETTING_KEY: &str = "plan_checklist_enabled";

const MAX_STEPS: usize = 20;
const MAX_STEP_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PlanStep {
    pub step: String,
    pub status: StepStatus,
}

/// On unless switched off — unlike the opt-in built-ins.
pub fn enabled(db: &Database) -> bool {
    db.get_setting(SETTING_KEY).ok().flatten().as_deref() != Some("false")
}

pub fn tool_def() -> McpToolDef {
    McpToolDef {
        server_id: super::builtin::BUILTIN_SERVER_ID.to_string(),
        server_name: super::builtin::SERVER_NAME.to_string(),
        name: TOOL_NAME.to_string(),
        qualified_name: TOOL_NAME.to_string(),
        description: Some(
            "Keep a short checklist of the steps for a task that takes several steps or tool \
             calls; the user sees it as it changes. Call it once you know the steps, then again \
             each time one starts or finishes — always with the whole list, every step marked \
             pending, in_progress or completed, at most one in_progress. Skip it for a quick, \
             single-step request."
                .to_string(),
        ),
        input_schema: json!({
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "maxItems": MAX_STEPS,
                    "items": {
                        "type": "object",
                        "properties": {
                            "step": { "type": "string", "description": "What the step does, in a few words." },
                            "status": { "type": "string", "enum": ["pending", "in_progress", "completed"] }
                        },
                        "required": ["step", "status"]
                    }
                }
            },
            "required": ["steps"]
        }),
    }
}

/// Whether `def` is this tool.
pub fn is_plan_tool(def: &McpToolDef) -> bool {
    def.server_id == super::builtin::BUILTIN_SERVER_ID && def.name == TOOL_NAME
}

/// Add the tool to a turn's `tools` when it's switched on, the turn offers
/// other tools, and `allowed` (the chat's agent) lets it.
pub fn offer(db: &Database, tools: &mut Vec<McpToolDef>, allowed: impl Fn(&McpToolDef) -> bool) {
    if tools.is_empty() || !enabled(db) {
        return;
    }
    let def = tool_def();
    if allowed(&def) {
        tools.push(def);
    }
}

/// The plan a call sends, checked. A model's small slips are forgiven — a
/// status in another case or spelling (`done`, `in progress`), surrounding
/// whitespace — and an over-long list or step cut, so a usable plan isn't
/// refused over form.
pub fn parse(args: &Value) -> Result<Vec<PlanStep>, String> {
    let steps = args
        .get("steps")
        .and_then(Value::as_array)
        .ok_or("missing required `steps` argument (an array of {step, status})")?;
    if steps.is_empty() {
        return Err("`steps` is empty — send the whole list of steps".into());
    }
    let mut out = Vec::new();
    for (i, s) in steps.iter().take(MAX_STEPS).enumerate() {
        let text = s
            .get("step")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| format!("step {} has no `step` text", i + 1))?;
        let status = match s
            .get("status")
            .and_then(Value::as_str)
            .map(|v| v.trim().to_ascii_lowercase().replace([' ', '-'], "_"))
            .as_deref()
        {
            Some("pending" | "todo" | "not_started") => StepStatus::Pending,
            Some("in_progress" | "active" | "doing" | "started") => StepStatus::InProgress,
            Some("completed" | "complete" | "done" | "finished") => StepStatus::Completed,
            other => {
                return Err(format!(
                    "step {} has status {other:?}; use pending, in_progress or completed",
                    i + 1
                ))
            }
        };
        out.push(PlanStep { step: text.chars().take(MAX_STEP_CHARS).collect(), status });
    }
    Ok(out)
}

/// Run a call: the plan itself goes to the chat from the agent loop; the
/// model only needs to know it was taken.
pub fn dispatch(args: &Value) -> McpCallResult {
    match parse(args) {
        Ok(steps) => {
            let done = steps.iter().filter(|s| s.status == StepStatus::Completed).count();
            McpCallResult {
                content_text: format!("Plan updated: {done} of {} steps completed.", steps.len()),
                ..Default::default()
            }
        }
        Err(e) => McpCallResult { content_text: e, is_error: true, ..Default::default() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_parses_with_its_statuses() {
        let steps = parse(&json!({ "steps": [
            { "step": " Read the config ", "status": "completed" },
            { "step": "Fix the parser", "status": "in progress" },
            { "step": "Run the tests", "status": "Pending" },
        ]}))
        .unwrap();
        assert_eq!(steps[0], PlanStep { step: "Read the config".into(), status: StepStatus::Completed });
        assert_eq!(steps[1].status, StepStatus::InProgress);
        assert_eq!(steps[2].status, StepStatus::Pending);
        assert_eq!(
            serde_json::to_value(&steps[1]).unwrap(),
            json!({ "step": "Fix the parser", "status": "in_progress" })
        );
    }

    #[test]
    fn a_broken_plan_is_refused_with_a_reason() {
        assert!(parse(&json!({})).unwrap_err().contains("steps"));
        assert!(parse(&json!({ "steps": [] })).is_err());
        assert!(parse(&json!({ "steps": [{ "step": "", "status": "pending" }] })).is_err());
        assert!(parse(&json!({ "steps": [{ "step": "x", "status": "maybe" }] })).unwrap_err().contains("maybe"));
        let out = dispatch(&json!({ "steps": "nope" }));
        assert!(out.is_error);
    }

    #[test]
    fn a_long_plan_is_cut_rather_than_refused() {
        let steps: Vec<Value> = (0..30)
            .map(|i| json!({ "step": format!("{i} {}", "w".repeat(300)), "status": "pending" }))
            .collect();
        let parsed = parse(&json!({ "steps": steps })).unwrap();
        assert_eq!(parsed.len(), MAX_STEPS);
        assert_eq!(parsed[0].step.chars().count(), MAX_STEP_CHARS);
    }

    #[test]
    fn the_result_tells_the_model_how_far_it_is() {
        let out = dispatch(&json!({ "steps": [
            { "step": "a", "status": "completed" },
            { "step": "b", "status": "pending" },
        ]}));
        assert!(!out.is_error);
        assert_eq!(out.content_text, "Plan updated: 1 of 2 steps completed.");
    }

    #[test]
    fn it_is_offered_only_beside_other_tools_and_when_allowed() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("loach.db")).unwrap();
        db.migrate().unwrap();
        let mut none = Vec::new();
        offer(&db, &mut none, |_| true);
        assert!(none.is_empty(), "no other tools: not offered");

        let mut some = vec![super::super::run_script::tool_def(false)];
        offer(&db, &mut some, |_| false);
        assert_eq!(some.len(), 1, "the agent doesn't allow it");
        offer(&db, &mut some, |_| true);
        assert!(some.iter().any(is_plan_tool), "on by default");

        db.set_setting(SETTING_KEY, "false").unwrap();
        let mut off = vec![super::super::run_script::tool_def(false)];
        offer(&db, &mut off, |_| true);
        assert_eq!(off.len(), 1, "switched off");
    }
}
