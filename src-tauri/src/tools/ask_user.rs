//! `ask_user`: lets the model stop partway through a reply to ask the user
//! something — with a few answers to pick from, or none — and carry on with
//! the answer, rather than guessing or ending the reply to ask. The question
//! shows as a card above the reply, as an approval prompt does, and the
//! reply waits for it up to the same timeout.
//!
//! On unless switched off in Settings → Tools, and only ever offered beside
//! other tools ([`offer`]), as `update_plan` is. Never given to a sub-agent
//! (`agent::delegate`), which works on its own and reports back. The waiting
//! is `providers::execute_tool_call`'s; this module has the definition, the
//! arguments and what the model is told.

use serde_json::{json, Value};

use crate::db::Database;
use crate::mcp::McpToolDef;

pub const TOOL_NAME: &str = "ask_user";
/// Settings → Tools → Ask questions. Not a `*_tool_enabled` key, which
/// would place it in the registry's set (see the module note).
pub const SETTING_KEY: &str = "ask_user_enabled";

const MAX_QUESTION_CHARS: usize = 1_000;
const MAX_OPTIONS: usize = 6;
const MAX_OPTION_CHARS: usize = 120;
/// Characters of an answer the model gets.
const MAX_ANSWER_CHARS: usize = 2_000;

/// What the model is told when the user skips the question.
pub const SKIPPED: &str = "The user skipped this question. Carry on with your best judgement and \
     say what you assumed, or ask in your reply if you can't go on without an answer.";

/// What the model is told when nobody answered in time.
pub const UNANSWERED: &str = "The user didn't answer in time. Carry on with your best judgement \
     and say what you assumed, or ask in your reply if you can't go on without an answer.";

/// A question as the card shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Question {
    pub question: String,
    /// Answers to pick from; the user can always write their own.
    pub options: Vec<String>,
}

impl Question {
    /// The arguments as the card — and the transcript — get them: checked
    /// and trimmed, `options` left out when there are none.
    pub fn to_value(&self) -> Value {
        if self.options.is_empty() {
            json!({ "question": self.question })
        } else {
            json!({ "question": self.question, "options": self.options })
        }
    }
}

/// On unless switched off.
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
            "Ask the user a question and wait for the answer, when you can't go on well without \
             it — which of two readings they meant, a choice only they can make, a detail you \
             would otherwise have to guess. Offer a few short `options` when the answers are \
             predictable; the user can always write their own. Ask one thing at a time, and \
             don't ask what you can find out with your other tools."
                .to_string(),
        ),
        input_schema: json!({
            "type": "object",
            "properties": {
                "question": { "type": "string", "description": "The question, as the user will read it." },
                "options": {
                    "type": "array",
                    "maxItems": MAX_OPTIONS,
                    "items": { "type": "string" },
                    "description": "Short answers to pick from, if any."
                }
            },
            "required": ["question"]
        }),
    }
}

/// Whether `def` is this tool.
pub fn is_ask_tool(def: &McpToolDef) -> bool {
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

/// The question a call asks, checked. Over-long text is cut rather than
/// refused, and `options` may come as a JSON string holding the list — as
/// local models write it.
pub fn parse(args: &Value) -> Result<Question, String> {
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .ok_or("missing required `question` argument: the question to ask the user")?;
    let options = match args.get("options") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(list)) => list.clone(),
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Array(list)) => list,
            _ => return Err("`options` must be a list of short answers, like [\"Yes\", \"No\"]".into()),
        },
        Some(_) => return Err("`options` must be a list of short answers, like [\"Yes\", \"No\"]".into()),
    };
    let mut kept: Vec<String> = Vec::new();
    for option in &options {
        let Some(text) = option.as_str().map(str::trim).filter(|t| !t.is_empty()) else {
            return Err("each of `options` must be a non-empty string".into());
        };
        let text: String = text.chars().take(MAX_OPTION_CHARS).collect();
        if !kept.contains(&text) && kept.len() < MAX_OPTIONS {
            kept.push(text);
        }
    }
    Ok(Question { question: question.chars().take(MAX_QUESTION_CHARS).collect(), options: kept })
}

/// What the model is told for the user's `answer`: `None` for a skipped
/// question (an empty answer).
pub fn answered(answer: &str) -> Option<String> {
    let answer = answer.trim();
    (!answer.is_empty()).then(|| format!("The user answered: {}", answer.chars().take(MAX_ANSWER_CHARS).collect::<String>()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_parses_with_its_options() {
        let q = parse(&json!({ "question": " Which one? ", "options": [" A ", "B", "A", ""] }));
        assert_eq!(q.unwrap_err(), "each of `options` must be a non-empty string");
        let q = parse(&json!({ "question": " Which one? ", "options": [" A ", "B", "A"] })).unwrap();
        assert_eq!(q, Question { question: "Which one?".into(), options: vec!["A".into(), "B".into()] });
        assert_eq!(q.to_value(), json!({ "question": "Which one?", "options": ["A", "B"] }));

        let bare = parse(&json!({ "question": "Why?", "options": null })).unwrap();
        assert_eq!(bare.to_value(), json!({ "question": "Why?" }));
        // A list sent as a string, as local models do.
        let s = parse(&json!({ "question": "Q", "options": "[\"Yes\", \"No\"]" })).unwrap();
        assert_eq!(s.options, vec!["Yes", "No"]);
    }

    #[test]
    fn a_broken_question_is_refused_and_a_long_one_cut() {
        assert!(parse(&json!({})).unwrap_err().contains("question"));
        assert!(parse(&json!({ "question": "  " })).is_err());
        assert!(parse(&json!({ "question": "Q", "options": "Yes or no" })).unwrap_err().contains("list"));
        assert!(parse(&json!({ "question": "Q", "options": [1, 2] })).is_err());
        let long = parse(&json!({
            "question": "q".repeat(5_000),
            "options": (0..10).map(|i| format!("{i}{}", "o".repeat(500))).collect::<Vec<_>>()
        }))
        .unwrap();
        assert_eq!(long.question.chars().count(), MAX_QUESTION_CHARS);
        assert_eq!(long.options.len(), MAX_OPTIONS);
        assert_eq!(long.options[0].chars().count(), MAX_OPTION_CHARS);
    }

    #[test]
    fn an_empty_answer_is_a_skip() {
        assert_eq!(answered("  Blue  ").as_deref(), Some("The user answered: Blue"));
        assert_eq!(answered(" \n "), None);
        assert_eq!(answered(&"x".repeat(5_000)).unwrap().chars().count(), "The user answered: ".len() + MAX_ANSWER_CHARS);
    }

    #[test]
    fn it_is_offered_only_beside_other_tools_and_when_allowed() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("loach.db")).unwrap();
        db.migrate().unwrap();
        let mut none = Vec::new();
        offer(&db, &mut none, |_| true);
        assert!(none.is_empty(), "no other tools: not offered");

        let mut some = vec![super::super::plan::tool_def()];
        offer(&db, &mut some, |_| false);
        assert_eq!(some.len(), 1, "the agent doesn't allow it");
        offer(&db, &mut some, |_| true);
        assert!(some.iter().any(is_ask_tool), "on by default");

        db.set_setting(SETTING_KEY, "false").unwrap();
        let mut off = vec![super::super::plan::tool_def()];
        offer(&db, &mut off, |_| true);
        assert_eq!(off.len(), 1, "switched off");
    }
}
