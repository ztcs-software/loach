//! Routine storage: the `routines` and `routine_runs` tables, and the claim
//! that turns what is due into runs, each with its chat. The schedule and
//! the rules for late and missed runs live in [`crate::routines`].
//!
//! A child of `db` for the writer connection: a claim reads, creates the
//! run's chat and folder, archives old run chats and logs the run in one
//! transaction, so two polls can never start the same slot twice.

use std::fmt::Display;

use anyhow::{anyhow, Result};
use chrono::{DateTime, Duration, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{session_from_row, Database, Folder, Session, SESSION_COLUMNS};
use crate::routines::{self, RoutineInput, Schedule, CATCH_UP_WINDOW, MISSED_COUNT_CAP, RUNS_KEPT};

/// Most occurrences walked to find the latest missed one inside the
/// catch-up window: a 15-minute interval over seven days is 672.
const CATCH_UP_SCAN_CAP: u32 = 10_000;

const INTERRUPTED_DETAIL: &str = "Loach was closed or reloaded during this run.";
const STILL_RUNNING_DETAIL: &str = "Skipped: the previous run was still going.";
const ZONE_RAN_LATE_DETAIL: &str = "Ran late: the time zone changed, and the scheduled time had already passed.";
const ZONE_MISSED_DETAIL: &str = "Missed: the time zone changed, and the scheduled time had already passed.";

/// A saved routine.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct Routine {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    pub agent_id: Option<String>,
    pub space_id: Option<String>,
    /// The folder its run chats get, set only from the native picker
    /// (`routine_pick_folder`, `routine_claim_folder`). Null falls back to
    /// its agent's folder.
    pub workspace_root: Option<String>,
    /// The run chat's Thinking switch, or null for the model's default.
    pub think: Option<bool>,
    pub schedule: Schedule,
    pub enabled: bool,
    /// `"new_chat"` (a chat per run) or `"same_chat"` (one chat for all).
    pub output: String,
    /// The `same_chat` chat, recreated when it's gone or archived.
    pub session_id: Option<String>,
    /// The sidebar folder its run chats are filed in, created at the first
    /// run and again if the user deletes it.
    pub folder_id: Option<String>,
    /// Run chats kept before older ones are archived; 0 keeps all.
    pub keep_runs: i64,
    /// `"skip"` or `"wait"`: what an approval-gated tool call does in a run.
    pub approvals: String,
    /// `"once"` or `"skip"`: what a missed run does.
    pub catch_up: String,
    /// `"always"`, `"problems"` or `"never"`.
    pub notify: String,
    pub time_limit_min: i64,
    /// When it next comes due, UTC ms; null for none.
    pub next_run_at: Option<i64>,
    pub template_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// The newest run, for the list. Not a column.
    pub last_run: Option<RoutineRun>,
}

/// One run of a routine, or a scheduled time it skipped.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct RoutineRun {
    pub id: String,
    pub routine_id: String,
    /// The run's chat; null for a skipped time. No foreign key: the history
    /// outlives a deleted chat.
    pub session_id: Option<String>,
    /// `"scheduled"`, `"catch_up"` or `"manual"`.
    pub trigger: String,
    /// The time it was for, UTC ms; null for a manual run.
    pub scheduled_for: Option<i64>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    /// `"running"`, `"skipped"`, `"interrupted"` or one of
    /// [`routines::FINISH_STATUSES`].
    pub status: String,
    pub detail: Option<String>,
}

impl Routine {
    /// The chat every run adds to, once a `same_chat` routine has one.
    pub fn same_chat(&self) -> Option<&str> {
        self.session_id.as_deref().filter(|_| self.output == "same_chat")
    }
}

/// A run the renderer is to start: send `prompt` into `session`.
#[derive(Debug, Serialize, Clone)]
pub struct ClaimedRun {
    pub run: RoutineRun,
    pub routine_name: String,
    /// The prompt with `{{LAST_RUN}}` filled in. The renderer fills the
    /// date and time placeholders as it does a chat's.
    pub prompt: String,
    /// The run's chat: new, or the routine's own for `same_chat`.
    pub session: Session,
    /// The sidebar folder `session` is filed in, possibly just created.
    pub folder: Folder,
    /// The run chats this run archived ([`archive_old_runs`]).
    pub archived: Vec<String>,
    pub time_limit_min: i64,
    /// The `same_chat` chat had another project folder before this run: what
    /// it was allowed to do there is to be asked again.
    #[serde(skip)]
    pub moved: bool,
}

/// What a poll turned up.
#[derive(Debug, Default)]
pub struct Claim {
    /// The runs to start.
    pub runs: Vec<ClaimedRun>,
    /// The runs that couldn't start, logged as failed ([`missing_part`]).
    pub failed: Vec<RoutineRun>,
}

const ROUTINE_COLUMNS: &str = "id, name, icon, prompt, provider, model, agent_id, space_id, workspace_root, think, schedule_json, enabled, output, session_id, folder_id, keep_runs, approvals, catch_up, notify, time_limit_min, next_run_at, template_id, created_at, updated_at";

impl From<&Routine> for RoutineInput {
    /// What the editor would save for `r` as it is.
    fn from(r: &Routine) -> Self {
        let r = r.clone();
        Self {
            id: Some(r.id),
            name: r.name,
            icon: r.icon,
            prompt: r.prompt,
            provider: r.provider,
            model: r.model,
            agent_id: r.agent_id,
            space_id: r.space_id,
            think: r.think,
            schedule: r.schedule,
            enabled: r.enabled,
            output: r.output,
            keep_runs: r.keep_runs,
            approvals: r.approvals,
            catch_up: r.catch_up,
            notify: r.notify,
            time_limit_min: r.time_limit_min,
            template_id: r.template_id,
        }
    }
}

fn routine_from_row(r: &rusqlite::Row) -> rusqlite::Result<Routine> {
    let schedule: String = r.get(10)?;
    Ok(Routine {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        prompt: r.get(3)?,
        provider: r.get(4)?,
        model: r.get(5)?,
        agent_id: r.get(6)?,
        space_id: r.get(7)?,
        workspace_root: r.get(8)?,
        think: r.get(9)?,
        // Only `save_routine` writes it; a row that doesn't parse is treated
        // as manual rather than failing the whole list.
        schedule: serde_json::from_str(&schedule).unwrap_or(Schedule::Manual),
        enabled: r.get(11)?,
        output: r.get(12)?,
        session_id: r.get(13)?,
        folder_id: r.get(14)?,
        keep_runs: r.get(15)?,
        approvals: r.get(16)?,
        catch_up: r.get(17)?,
        notify: r.get(18)?,
        time_limit_min: r.get(19)?,
        next_run_at: r.get(20)?,
        template_id: r.get(21)?,
        created_at: r.get(22)?,
        updated_at: r.get(23)?,
        last_run: None,
    })
}

const RUN_COLUMNS: &str = "id, routine_id, session_id, trigger, scheduled_for, started_at, finished_at, status, detail";

fn run_from_row(r: &rusqlite::Row) -> rusqlite::Result<RoutineRun> {
    Ok(RoutineRun {
        id: r.get(0)?,
        routine_id: r.get(1)?,
        session_id: r.get(2)?,
        trigger: r.get(3)?,
        scheduled_for: r.get(4)?,
        started_at: r.get(5)?,
        finished_at: r.get(6)?,
        status: r.get(7)?,
        detail: r.get(8)?,
    })
}

/// UTC ms as an instant.
fn at(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or_default()
}

/// When `r` next comes due after `now`, as UTC ms.
fn next_ms<Tz: TimeZone>(r: &Routine, now: DateTime<Utc>, tz: &Tz) -> Option<i64> {
    r.schedule.next_after(now, at(r.created_at), tz).map(|t| t.timestamp_millis())
}

fn latest_run(conn: &Connection, routine_id: &str) -> Result<Option<RoutineRun>> {
    Ok(conn
        .query_row(
            &format!("SELECT {RUN_COLUMNS} FROM routine_runs WHERE routine_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1"),
            [routine_id],
            run_from_row,
        )
        .optional()?)
}

fn load_routine(conn: &Connection, id: &str) -> Result<Option<Routine>> {
    let Some(mut r) = conn
        .query_row(&format!("SELECT {ROUTINE_COLUMNS} FROM routines WHERE id = ?1"), [id], routine_from_row)
        .optional()?
    else {
        return Ok(None);
    };
    r.last_run = latest_run(conn, id)?;
    Ok(Some(r))
}

fn running_exists(conn: &Connection, routine_id: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM routine_runs WHERE routine_id = ?1 AND status = 'running' LIMIT 1",
            [routine_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// A row for `routine_runs`.
struct NewRun<'a> {
    routine_id: &'a str,
    session_id: Option<&'a str>,
    trigger: &'a str,
    scheduled_for: Option<i64>,
    status: &'a str,
    detail: Option<&'a str>,
}

/// Log a run, keeping only the newest [`RUNS_KEPT`] of its routine.
fn insert_run(tx: &Transaction, run: NewRun, now_ms: i64) -> Result<RoutineRun> {
    let row = RoutineRun {
        id: Uuid::new_v4().to_string(),
        routine_id: run.routine_id.to_string(),
        session_id: run.session_id.map(str::to_string),
        trigger: run.trigger.to_string(),
        scheduled_for: run.scheduled_for,
        started_at: now_ms,
        finished_at: (run.status != "running").then_some(now_ms),
        status: run.status.to_string(),
        detail: run.detail.map(str::to_string),
    };
    tx.execute(
        &format!("INSERT INTO routine_runs ({RUN_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
        params![
            row.id,
            row.routine_id,
            row.session_id,
            row.trigger,
            row.scheduled_for,
            row.started_at,
            row.finished_at,
            row.status,
            row.detail
        ],
    )?;
    tx.execute(
        "DELETE FROM routine_runs WHERE routine_id = ?1 AND id NOT IN (
             SELECT id FROM routine_runs WHERE routine_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2)",
        params![row.routine_id, RUNS_KEPT],
    )?;
    Ok(row)
}

/// The sidebar folder `r`'s run chats go in: its own, or a new one named
/// after it when it has none or the user deleted it.
fn ensure_folder(tx: &Transaction, r: &Routine, now_ms: i64) -> Result<Folder> {
    if let Some(id) = r.folder_id.as_deref() {
        let existing = tx
            .query_row("SELECT id, name, created_at, updated_at FROM folders WHERE id = ?1", [id], |row| {
                Ok(Folder { id: row.get(0)?, name: row.get(1)?, created_at: row.get(2)?, updated_at: row.get(3)? })
            })
            .optional()?;
        if let Some(folder) = existing {
            return Ok(folder);
        }
    }
    let folder = Folder { id: Uuid::new_v4().to_string(), name: r.name.clone(), created_at: now_ms, updated_at: now_ms };
    tx.execute(
        "INSERT INTO folders (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![folder.id, folder.name, now_ms],
    )?;
    tx.execute("UPDATE routines SET folder_id = ?1 WHERE id = ?2", params![folder.id, r.id])?;
    Ok(folder)
}

/// The workspace folder of `r`'s runs: its own, else its saved agent's, as a
/// new chat started as that agent gets.
fn run_workspace(tx: &Transaction, r: &Routine) -> Result<Option<String>> {
    let agent_folder = match r.agent_id.as_deref() {
        Some(agent) if !agent.starts_with(crate::agent::BUILTIN_PREFIX) => tx
            .query_row("SELECT workspace_root FROM agents WHERE id = ?1", [agent], |row| row.get::<_, Option<String>>(0))
            .optional()?
            .flatten(),
        _ => None,
    };
    Ok(r.workspace_root.clone().or(agent_folder))
}

/// Give the `same_chat` chat what `r` runs as now: the routine may have been
/// edited since its last run. The chat's other parameters stay.
fn update_session(tx: &Transaction, r: &Routine, session: &Session) -> Result<Session> {
    let mut params: serde_json::Map<String, serde_json::Value> =
        session.params_json.as_deref().and_then(|json| serde_json::from_str(json).ok()).unwrap_or_default();
    match r.think {
        Some(think) => params.insert("think".into(), think.into()),
        None => params.remove("think"),
    };
    let params_json = (!params.is_empty()).then(|| serde_json::Value::Object(params).to_string());
    tx.execute(
        "UPDATE sessions SET provider = ?1, model = ?2, params_json = ?3, space_id = ?4, agent_id = ?5, workspace_root = ?6
         WHERE id = ?7",
        params![r.provider, r.model, params_json, r.space_id, r.agent_id, run_workspace(tx, r)?, session.id],
    )?;
    Ok(tx.query_row(&format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1"), [&session.id], session_from_row)?)
}

/// A new chat for one of `r`'s runs, with its model, agent, Space, folder,
/// Thinking switch and workspace folder.
fn insert_session(tx: &Transaction, r: &Routine, title: &str, folder_id: &str, now_ms: i64) -> Result<Session> {
    let workspace_root = run_workspace(tx, r)?;
    let params_json = r.think.map(|think| serde_json::json!({ "think": think }).to_string());
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO sessions (id, title, provider, model, system_prompt, params_json, space_id, folder_id,
                               workspace_root, agent_id, routine_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        params![id, title, r.provider, r.model, params_json, r.space_id, folder_id, workspace_root, r.agent_id, r.id, now_ms],
    )?;
    Ok(tx.query_row(&format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1"), [&id], session_from_row)?)
}

/// Why `r` can't run: its Space or saved agent was deleted. Its chat can't be
/// made in a missing Space, and without its agent it would run with neither
/// that agent's instructions nor the limits on its tools.
fn missing_part(tx: &Transaction, r: &Routine) -> Result<Option<&'static str>> {
    let gone = |table: &str, id: Option<&str>| -> Result<bool> {
        let Some(id) = id else { return Ok(false) };
        let found: bool =
            tx.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id = ?1)"), [id], |row| row.get(0))?;
        Ok(!found)
    };
    let saved_agent = r.agent_id.as_deref().filter(|id| !id.starts_with(crate::agent::BUILTIN_PREFIX));
    Ok(if gone("agents", saved_agent)? {
        Some("Its agent was deleted. Pick another one, or none, under Run as.")
    } else if gone("spaces", r.space_id.as_deref())? {
        Some("Its Space was deleted. Pick another one, or none, under Run as.")
    } else {
        None
    })
}

/// Bring a backup's routines back, each as the editor would have saved it;
/// one it would have refused is left out. Never with a folder, as for chats
/// and agents: the export carries none, and a hand-edited one mustn't grant a
/// path the user never picked. The next run counts from `now`, so nothing the
/// backup says was due fires, and a one-off whose time has gone comes back
/// off. A deleted Space or agent stays named, for its next run to report.
/// Returns how many came back.
pub(super) fn restore_routines<Tz: TimeZone>(tx: &Transaction, rows: &[Routine], now: DateTime<Utc>, tz: &Tz) -> Result<usize> {
    let mut restored = 0;
    for r in rows {
        let input = match RoutineInput::from(r).screened() {
            Ok(input) if !r.id.is_empty() => input,
            Ok(_) => continue,
            Err(e) => {
                tracing::warn!("restore: left out routine {}: {e}", r.id);
                continue;
            }
        };
        // An interval counts from it, so it can't be a time to come.
        let created_at = r.created_at.clamp(0, now.timestamp_millis());
        let next = input.enabled.then(|| input.schedule.next_after(now, at(created_at), tz)).flatten();
        let enabled = input.enabled && (next.is_some() || !matches!(input.schedule, Schedule::Once { .. }));
        restored += tx.execute(
            "INSERT OR IGNORE INTO routines (id, name, icon, prompt, provider, model, agent_id, space_id, think,
                 schedule_json, enabled, output, session_id, folder_id, keep_runs, approvals, catch_up, notify,
                 time_limit_min, next_run_at, template_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
            params![
                r.id,
                input.name,
                input.icon,
                input.prompt,
                input.provider,
                input.model,
                input.agent_id,
                input.space_id,
                input.think,
                serde_json::to_string(&input.schedule)?,
                enabled,
                input.output,
                r.session_id,
                r.folder_id,
                input.keep_runs,
                input.approvals,
                input.catch_up,
                input.notify,
                input.time_limit_min,
                next.map(|t| t.timestamp_millis()),
                input.template_id,
                created_at,
                r.updated_at,
            ],
        )?;
    }
    Ok(restored)
}

/// Archive `routine_id`'s run chats past the newest `keep`, leaving pinned
/// ones and any the user replied in (more than the routine's one prompt).
/// Returns the ones it archived.
fn archive_old_runs(tx: &Transaction, routine_id: &str, keep: i64, now_ms: i64) -> Result<Vec<String>> {
    let mut stmt = tx.prepare(
        "UPDATE sessions SET archived_at = ?1, updated_at = ?1 WHERE id IN (
             SELECT s.id FROM sessions s
             WHERE s.routine_id = ?2 AND s.archived_at IS NULL AND s.pinned_at IS NULL
               AND (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.role = 'user') <= 1
             ORDER BY s.created_at DESC, s.rowid DESC
             LIMIT -1 OFFSET ?3)
         RETURNING id",
    )?;
    let archived = stmt.query_map(params![now_ms, routine_id, keep], |r| r.get(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(archived)
}

/// Start a run of `r`: its chat (new, or its `same_chat` one as `r` runs it
/// now), its folder, the run row, and the prompt to send.
fn start_run<Tz: TimeZone>(
    tx: &Transaction,
    r: &Routine,
    trigger: &str,
    scheduled_for: Option<DateTime<Utc>>,
    detail: Option<String>,
    now: DateTime<Utc>,
    tz: &Tz,
) -> Result<ClaimedRun>
where
    Tz::Offset: Display,
{
    let now_ms = now.timestamp_millis();
    let folder = ensure_folder(tx, r, now_ms)?;
    let same_chat = r.output == "same_chat";
    let existing = match r.same_chat() {
        Some(id) => tx
            .query_row(
                &format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ?1 AND archived_at IS NULL"),
                [id],
                session_from_row,
            )
            .optional()?,
        None => None,
    };
    let mut moved = false;
    let session = match existing {
        Some(before) => {
            let session = update_session(tx, r, &before)?;
            moved = session.workspace_root != before.workspace_root;
            session
        }
        None => {
            let title = if same_chat {
                r.name.clone()
            } else {
                routines::run_title(&r.name, scheduled_for.unwrap_or(now), tz)
            };
            let session = insert_session(tx, r, &title, &folder.id, now_ms)?;
            if same_chat {
                tx.execute("UPDATE routines SET session_id = ?1 WHERE id = ?2", params![session.id, r.id])?;
            }
            session
        }
    };
    let archived = if !same_chat && r.keep_runs > 0 {
        archive_old_runs(tx, &r.id, r.keep_runs, now_ms)?
    } else {
        Vec::new()
    };
    let last_success: Option<i64> = tx.query_row(
        "SELECT MAX(started_at) FROM routine_runs
         WHERE routine_id = ?1 AND status IN ('succeeded', 'needs_attention')",
        [&r.id],
        |row| row.get(0),
    )?;
    let prompt = routines::fill_last_run(&r.prompt, &routines::last_run_text(last_success.map(at), tz));
    let run = insert_run(
        tx,
        NewRun {
            routine_id: &r.id,
            session_id: Some(&session.id),
            trigger,
            scheduled_for: scheduled_for.map(|t| t.timestamp_millis()),
            status: "running",
            detail: detail.as_deref(),
        },
        now_ms,
    )?;
    Ok(ClaimedRun {
        run,
        routine_name: r.name.clone(),
        prompt,
        session,
        folder,
        archived,
        time_limit_min: r.time_limit_min,
        moved,
    })
}

impl Database {
    /// Every routine, oldest first, each with its newest run.
    pub fn list_routines(&self) -> Result<Vec<Routine>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!("SELECT {ROUTINE_COLUMNS} FROM routines ORDER BY created_at, rowid"))?;
            let mut list = stmt.query_map([], routine_from_row)?.collect::<Result<Vec<_>, _>>()?;
            for r in &mut list {
                r.last_run = latest_run(conn, &r.id)?;
            }
            Ok(list)
        })
    }

    pub fn get_routine(&self, id: &str) -> Result<Option<Routine>> {
        self.with_read(|conn| load_routine(conn, id))
    }

    /// A routine's runs, newest first, at most `limit`.
    pub fn routine_runs(&self, routine_id: &str, limit: i64) -> Result<Vec<RoutineRun>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM routine_runs WHERE routine_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2"
            ))?;
            let rows = stmt.query_map(params![routine_id, limit], run_from_row)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Create a routine (no `id`) or update one, from input already through
    /// [`RoutineInput::screened`]. Its next run is worked out from `now`, so
    /// enabling or editing one never fires a time already past. The folder,
    /// the `same_chat` chat and the sidebar folder are kept on update.
    pub fn save_routine<Tz: TimeZone>(&self, input: RoutineInput, now: DateTime<Utc>, tz: &Tz) -> Result<Routine> {
        let now_ms = now.timestamp_millis();
        let schedule_json = serde_json::to_string(&input.schedule)?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let created_at = match input.id.as_deref() {
            Some(id) => tx
                .query_row("SELECT created_at FROM routines WHERE id = ?1", [id], |r| r.get::<_, i64>(0))
                .optional()?
                .ok_or_else(|| anyhow!("That routine no longer exists."))?,
            None => now_ms,
        };
        let next = input
            .enabled
            .then(|| input.schedule.next_after(now, at(created_at), tz))
            .flatten()
            .map(|t| t.timestamp_millis());
        if input.enabled && next.is_none() && matches!(input.schedule, Schedule::Once { .. }) {
            return Err(anyhow!("That time has already passed. Pick a later one."));
        }
        let id = input.id.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
        let values = params![
            id,
            input.name,
            input.icon,
            input.prompt,
            input.provider,
            input.model,
            input.agent_id,
            input.space_id,
            input.think,
            schedule_json,
            input.enabled,
            input.output,
            input.keep_runs,
            input.approvals,
            input.catch_up,
            input.notify,
            input.time_limit_min,
            next,
            input.template_id,
            now_ms,
        ];
        if input.id.is_some() {
            tx.execute(
                "UPDATE routines SET name = ?2, icon = ?3, prompt = ?4, provider = ?5, model = ?6, agent_id = ?7,
                     space_id = ?8, think = ?9, schedule_json = ?10, enabled = ?11, output = ?12, keep_runs = ?13,
                     approvals = ?14, catch_up = ?15, notify = ?16, time_limit_min = ?17, next_run_at = ?18,
                     template_id = ?19, updated_at = ?20
                 WHERE id = ?1",
                values,
            )?;
        } else {
            tx.execute(
                "INSERT INTO routines (id, name, icon, prompt, provider, model, agent_id, space_id, think, schedule_json,
                     enabled, output, keep_runs, approvals, catch_up, notify, time_limit_min, next_run_at, template_id,
                     created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20)",
                values,
            )?;
        }
        let saved = load_routine(&tx, &id)?.ok_or_else(|| anyhow!("That routine no longer exists."))?;
        tx.commit()?;
        Ok(saved)
    }

    /// Switch a routine on (its next run worked out from `now`) or off.
    /// `None` when it no longer exists.
    pub fn set_routine_enabled<Tz: TimeZone>(
        &self,
        id: &str,
        enabled: bool,
        now: DateTime<Utc>,
        tz: &Tz,
    ) -> Result<Option<Routine>> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let Some(r) = load_routine(&tx, id)? else { return Ok(None) };
        let next = if enabled { next_ms(&r, now, tz) } else { None };
        if enabled && next.is_none() && matches!(r.schedule, Schedule::Once { .. }) {
            return Err(anyhow!("That time has already passed. Pick a later one."));
        }
        tx.execute(
            "UPDATE routines SET enabled = ?1, next_run_at = ?2, updated_at = ?3 WHERE id = ?4",
            params![enabled, next, now.timestamp_millis(), id],
        )?;
        let saved = load_routine(&tx, id)?;
        tx.commit()?;
        Ok(saved)
    }

    /// Set or clear the folder a routine's run chats get, and its
    /// `same_chat` chat's with it. `None` when the routine no longer exists.
    pub fn set_routine_workspace_root(&self, id: &str, root: Option<&str>) -> Result<Option<Routine>> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE routines SET workspace_root = ?1, updated_at = ?2 WHERE id = ?3",
            params![root, Utc::now().timestamp_millis(), id],
        )?;
        let saved = load_routine(&tx, id)?;
        if let Some(chat) = saved.as_ref().and_then(Routine::same_chat) {
            tx.execute(
                "UPDATE sessions SET workspace_root = ?1 WHERE id = ?2 AND archived_at IS NULL",
                params![root, chat],
            )?;
        }
        tx.commit()?;
        Ok(saved)
    }

    /// Delete a routine and its run history. Its chats stay, as ordinary
    /// chats.
    pub fn delete_routine(&self, id: &str) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute("UPDATE sessions SET routine_id = NULL WHERE routine_id = ?1", [id])?;
        tx.execute("DELETE FROM routines WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    }

    /// Turn every enabled routine that is due at `now` into a run or a
    /// skipped row, and move each one's next run on. Runs due at or after
    /// `since` (the start of Loach's current unbroken polling) are on time;
    /// earlier ones were missed, and follow the routine's `catch_up`. Also
    /// re-works out the next run of every routine not yet due, so schedule
    /// edits, a zone change or a daylight-saving switch take effect; a one-off
    /// whose time a zone change moved into the past was missed too. One that
    /// can't run ([`missing_part`]) is logged as failed.
    pub fn claim_due_routines<Tz: TimeZone>(
        &self,
        now: DateTime<Utc>,
        since: DateTime<Utc>,
        tz: &Tz,
    ) -> Result<Claim>
    where
        Tz::Offset: Display,
    {
        let now_ms = now.timestamp_millis();
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let enabled = {
            let mut stmt = tx.prepare(&format!(
                "SELECT {ROUTINE_COLUMNS} FROM routines WHERE enabled = 1 ORDER BY next_run_at, rowid"
            ))?;
            let rows = stmt.query_map([], routine_from_row)?.collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut claim = Claim::default();
        for r in enabled {
            let next = next_ms(&r, now, tz);
            let once = matches!(r.schedule, Schedule::Once { .. });
            // A one-off with its time still ahead isn't due, whatever was
            // worked out before the computer moved to this zone: it would run
            // now and then again.
            let came_due = r.next_run_at.filter(|due| *due <= now_ms && !(once && next.is_some()));
            // The time of a one-off that never came due, yet is past in the
            // zone the computer has moved to.
            let zone_passed = if once && came_due.is_none() && next.is_none() {
                next_ms(&r, DateTime::<Utc>::MIN_UTC, tz)
            } else {
                None
            };
            let due_ms = match came_due.or(zone_passed) {
                Some(due) => due,
                None => {
                    if r.next_run_at != next {
                        tx.execute("UPDATE routines SET next_run_at = ?1 WHERE id = ?2", params![next, r.id])?;
                    }
                    continue;
                }
            };
            // A one-off is done once its time has come, run or not.
            let still_enabled = next.is_some() || !matches!(r.schedule, Schedule::Once { .. });
            tx.execute(
                "UPDATE routines SET next_run_at = ?1, enabled = ?2 WHERE id = ?3",
                params![next, still_enabled, r.id],
            )?;
            let due = at(due_ms);
            let log = |trigger: &str, scheduled_for: i64, status: &str, detail: &str| {
                let row = NewRun {
                    routine_id: &r.id,
                    session_id: None,
                    trigger,
                    scheduled_for: Some(scheduled_for),
                    status,
                    detail: Some(detail),
                };
                insert_run(&tx, row, now_ms)
            };
            let mut start = |trigger: &str, scheduled_for: DateTime<Utc>, detail: Option<String>| -> Result<()> {
                match missing_part(&tx, &r)? {
                    Some(reason) => {
                        claim.failed.push(log(trigger, scheduled_for.timestamp_millis(), "failed", reason)?);
                    }
                    None => claim.runs.push(start_run(&tx, &r, trigger, Some(scheduled_for), detail, now, tz)?),
                }
                Ok(())
            };
            if running_exists(&tx, &r.id)? {
                log("scheduled", due_ms, "skipped", STILL_RUNNING_DETAIL)?;
                continue;
            }
            if due >= since && zone_passed.is_none() {
                start("scheduled", due, None)?;
                continue;
            }
            // Missed: it came due while Loach wasn't polling. One catch-up
            // run stands in for all of them, for the latest one still inside
            // the window; anything older is only logged.
            let anchor = at(r.created_at);
            let before_due = due - Duration::milliseconds(1);
            let (count, _) = r.schedule.occurrences(before_due, now, anchor, tz, MISSED_COUNT_CAP);
            let window = (now - CATCH_UP_WINDOW).max(before_due);
            let (_, latest) = r.schedule.occurrences(window, now, anchor, tz, CATCH_UP_SCAN_CAP);
            let missed_text = |ran: bool| match zone_passed {
                Some(_) => (if ran { ZONE_RAN_LATE_DETAIL } else { ZONE_MISSED_DETAIL }).to_string(),
                None => routines::missed_text(count, ran),
            };
            match latest.filter(|_| r.catch_up == "once") {
                Some(latest) => {
                    start("catch_up", latest, Some(missed_text(true)))?;
                }
                None => {
                    log("scheduled", due_ms, "skipped", &missed_text(false))?;
                }
            }
        }
        tx.commit()?;
        Ok(claim)
    }

    /// Start a run of routine `id` now, whatever its schedule and whether or
    /// not it's switched on. Its next scheduled run doesn't move.
    pub fn run_routine_now<Tz: TimeZone>(&self, id: &str, now: DateTime<Utc>, tz: &Tz) -> Result<ClaimedRun>
    where
        Tz::Offset: Display,
    {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let r = load_routine(&tx, id)?.ok_or_else(|| anyhow!("That routine no longer exists."))?;
        if running_exists(&tx, id)? {
            return Err(anyhow!("That routine is already running."));
        }
        if let Some(reason) = missing_part(&tx, &r)? {
            return Err(anyhow!(reason));
        }
        let claimed = start_run(&tx, &r, "manual", None, None, now, tz)?;
        tx.commit()?;
        Ok(claimed)
    }

    /// Record how a running run ended. `None` when it isn't running (any
    /// more): already finished, or marked interrupted by a reload. A
    /// `detail` replaces the run's own (a catch-up's note) only when given.
    pub fn finish_routine_run(
        &self,
        run_id: &str,
        status: &str,
        detail: Option<String>,
        now_ms: i64,
    ) -> Result<Option<RoutineRun>> {
        if !routines::FINISH_STATUSES.contains(&status) {
            return Err(anyhow!("invalid run status `{status}`"));
        }
        let conn = self.conn.lock();
        let n = conn.execute(
            "UPDATE routine_runs SET status = ?1, detail = COALESCE(?2, detail), finished_at = ?3
             WHERE id = ?4 AND status = 'running'",
            params![status, routines::screen_detail(detail), now_ms, run_id],
        )?;
        if n == 0 {
            return Ok(None);
        }
        Ok(conn
            .query_row(&format!("SELECT {RUN_COLUMNS} FROM routine_runs WHERE id = ?1"), [run_id], run_from_row)
            .optional()?)
    }

    /// How routine run `run_id` treats tool calls that need approval, while
    /// it runs in chat `session_id`. `None` for any other run, a run in
    /// another chat or one already finished: that turn is an ordinary one.
    pub fn routine_run_unattended(&self, run_id: &str, session_id: &str) -> Result<Option<routines::Unattended>> {
        self.with_read(|conn| {
            let approvals: Option<String> = conn
                .query_row(
                    "SELECT r.approvals FROM routine_runs rr JOIN routines r ON r.id = rr.routine_id
                     WHERE rr.id = ?1 AND rr.session_id = ?2 AND rr.status = 'running'",
                    params![run_id, session_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(approvals.map(|a| routines::Unattended::from_approvals(&a)))
        })
    }

    /// Mark every run still `running` as interrupted. The renderer calls
    /// this as it starts: a run begun before a reload or a restart has
    /// nothing driving it any more. Returns how many it marked.
    pub fn reconcile_routine_runs(&self, now_ms: i64) -> Result<usize> {
        let conn = self.conn.lock();
        Ok(conn.execute(
            "UPDATE routine_runs SET status = 'interrupted', finished_at = ?1, detail = ?2 WHERE status = 'running'",
            params![now_ms, INTERRUPTED_DETAIL],
        )?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDateTime;
    use chrono_tz::{America::New_York, Europe::Warsaw};
    use tempfile::TempDir;

    fn fresh_db() -> (Database, TempDir) {
        let dir = TempDir::new().expect("tempdir");
        let db = Database::open(&dir.path().join("loach.db")).expect("open");
        db.migrate().expect("migrate");
        (db, dir)
    }

    /// `local` (`"YYYY-MM-DD HH:MM:SS"`) in Warsaw, as UTC.
    fn waw(local: &str) -> DateTime<Utc> {
        let ndt = NaiveDateTime::parse_from_str(local, "%Y-%m-%d %H:%M:%S").unwrap();
        Warsaw.from_local_datetime(&ndt).earliest().unwrap().with_timezone(&Utc)
    }

    fn input(schedule: serde_json::Value) -> RoutineInput {
        serde_json::from_value::<RoutineInput>(serde_json::json!({
            "name": "Morning briefing",
            "icon": "sun",
            "prompt": "News since {{LAST_RUN}}, please.",
            "provider": "ollama",
            "model": "gemma4:e4b",
            "agent_id": "builtin:researcher",
            "think": false,
            "schedule": schedule,
            "enabled": true,
            "output": "new_chat",
            "keep_runs": 20,
            "approvals": "skip",
            "catch_up": "once",
            "notify": "problems",
            "time_limit_min": 15
        }))
        .unwrap()
        .screened()
        .unwrap()
    }

    fn daily_8() -> serde_json::Value {
        serde_json::json!({ "kind": "times", "times": ["08:00"], "days": [] })
    }

    /// A daily 08:00 routine saved on Sunday 20 December 2026 at 12:00.
    fn saved(db: &Database) -> Routine {
        db.save_routine(input(daily_8()), waw("2026-12-20 12:00:00"), &Warsaw).unwrap()
    }

    fn add_message(db: &Database, session_id: &str, role: &str) {
        db.conn
            .lock()
            .execute(
                "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?1, ?2, ?3, 'x', 0)",
                params![Uuid::new_v4().to_string(), session_id, role],
            )
            .unwrap();
    }

    #[test]
    fn saving_works_out_the_next_run_and_keeps_the_rest_on_update() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        assert_eq!(r.next_run_at, Some(waw("2026-12-21 08:00:00").timestamp_millis()));
        assert_eq!(r.think, Some(false));
        db.set_routine_workspace_root(&r.id, Some("C:\\work")).unwrap();

        let mut edit = input(serde_json::json!({ "kind": "times", "times": ["09:30"], "days": [] }));
        edit.id = Some(r.id.clone());
        edit.enabled = false;
        let updated = db.save_routine(edit, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        assert_eq!(updated.next_run_at, None, "a disabled routine has no next run");
        assert_eq!(updated.created_at, r.created_at);
        assert_eq!(updated.workspace_root.as_deref(), Some("C:\\work"), "the folder is kept");
        assert_eq!(db.list_routines().unwrap(), vec![updated]);

        let mut gone = input(daily_8());
        gone.id = Some("no-such-routine".into());
        assert!(db.save_routine(gone, waw("2026-12-20 13:00:00"), &Warsaw).is_err());
    }

    #[test]
    fn a_one_off_in_the_past_cant_be_saved_or_switched_on() {
        let (db, _dir) = fresh_db();
        let past = input(serde_json::json!({ "kind": "once", "at": "2026-12-01T09:00" }));
        assert!(db.save_routine(past.clone(), waw("2026-12-20 12:00:00"), &Warsaw).is_err());
        let mut off = past;
        off.enabled = false;
        let r = db.save_routine(off, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        assert!(db.set_routine_enabled(&r.id, true, waw("2026-12-20 12:00:00"), &Warsaw).is_err());
    }

    #[test]
    fn switching_on_starts_from_now() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let off = db.set_routine_enabled(&r.id, false, waw("2026-12-20 12:00:00"), &Warsaw).unwrap().unwrap();
        assert_eq!((off.enabled, off.next_run_at), (false, None));
        // Back on three days later: tomorrow's 08:00, not a catch-up.
        let on = db.set_routine_enabled(&r.id, true, waw("2026-12-23 09:00:00"), &Warsaw).unwrap().unwrap();
        assert_eq!(on.next_run_at, Some(waw("2026-12-24 08:00:00").timestamp_millis()));
        assert!(db.set_routine_enabled("no-such-routine", true, waw("2026-12-23 09:00:00"), &Warsaw).unwrap().is_none());
    }

    #[test]
    fn an_on_time_run_gets_a_chat_like_the_routine_and_moves_on() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let now = waw("2026-12-21 08:00:20");
        let claimed = db.claim_due_routines(now, waw("2026-12-21 07:30:00"), &Warsaw).unwrap().runs;
        assert_eq!(claimed.len(), 1);
        let c = &claimed[0];
        assert_eq!(c.run.trigger, "scheduled");
        assert_eq!(c.run.status, "running");
        assert_eq!(c.run.scheduled_for, Some(waw("2026-12-21 08:00:00").timestamp_millis()));
        assert_eq!(c.run.session_id.as_deref(), Some(c.session.id.as_str()));
        assert_eq!(c.prompt, "News since never, please.");
        assert_eq!(c.time_limit_min, 15);

        let s = &c.session;
        assert_eq!(s.title, "Morning briefing · Mon 21 Dec, 08:00");
        assert_eq!((s.provider.as_str(), s.model.as_str()), ("ollama", "gemma4:e4b"));
        assert_eq!(s.agent_id.as_deref(), Some("builtin:researcher"));
        assert_eq!(s.routine_id.as_deref(), Some(r.id.as_str()));
        assert_eq!(s.params_json.as_deref(), Some(r#"{"think":false}"#));
        assert_eq!(s.folder_id.as_deref(), Some(c.folder.id.as_str()));
        assert_eq!(c.folder.name, "Morning briefing");
        let stored = db.get_session(&s.id).unwrap().unwrap();
        assert_eq!(serde_json::to_value(stored).unwrap(), serde_json::to_value(s).unwrap());

        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!(after.next_run_at, Some(waw("2026-12-22 08:00:00").timestamp_millis()));
        assert_eq!(after.folder_id.as_deref(), Some(c.folder.id.as_str()));
        assert_eq!(after.last_run.as_ref(), Some(&c.run));
        assert!(db.claim_due_routines(now, waw("2026-12-21 07:30:00"), &Warsaw).unwrap().runs.is_empty());
    }

    #[test]
    fn a_run_that_waited_for_a_busy_chat_is_late_not_missed() {
        let (db, _dir) = fresh_db();
        saved(&db);
        // Polling since 07:00; the chat was busy until 08:20.
        let claimed = db.claim_due_routines(waw("2026-12-21 08:20:00"), waw("2026-12-21 07:00:00"), &Warsaw).unwrap().runs;
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].run.trigger, "scheduled");
        assert_eq!(claimed[0].run.detail, None);
    }

    #[test]
    fn missed_runs_get_one_catch_up_for_the_latest_time() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        // Loach was closed from before the 08:00 of the 21st until 09:00 on
        // the 24th: the 21st, 22nd, 23rd and 24th were missed.
        let now = waw("2026-12-24 09:00:00");
        let claimed = db.claim_due_routines(now, now, &Warsaw).unwrap().runs;
        assert_eq!(claimed.len(), 1);
        let run = &claimed[0].run;
        assert_eq!(run.trigger, "catch_up");
        assert_eq!(run.scheduled_for, Some(waw("2026-12-24 08:00:00").timestamp_millis()));
        assert_eq!(run.detail.as_deref(), Some("Ran once for 4 runs missed while Loach wasn't running."));
        assert_eq!(claimed[0].session.title, "Morning briefing · Thu 24 Dec, 08:00");
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!(after.next_run_at, Some(waw("2026-12-25 08:00:00").timestamp_millis()));
    }

    #[test]
    fn with_catch_up_off_a_missed_run_is_only_logged() {
        let (db, _dir) = fresh_db();
        let mut i = input(daily_8());
        i.catch_up = "skip".into();
        let r = db.save_routine(i, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let now = waw("2026-12-22 09:00:00");
        assert!(db.claim_due_routines(now, now, &Warsaw).unwrap().runs.is_empty());
        let runs = db.routine_runs(&r.id, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "skipped");
        assert_eq!(runs[0].session_id, None);
        assert_eq!(runs[0].finished_at, Some(now.timestamp_millis()));
        assert_eq!(runs[0].detail.as_deref(), Some("Missed 2 runs while Loach wasn't running."));
        assert!(db.list_sessions().unwrap().is_empty(), "no chat for a skipped time");
    }

    #[test]
    fn a_one_off_missed_by_more_than_a_week_is_only_logged_and_switched_off() {
        let (db, _dir) = fresh_db();
        let once = input(serde_json::json!({ "kind": "once", "at": "2026-12-21T09:00" }));
        let r = db.save_routine(once, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let now = waw("2027-01-05 10:00:00");
        assert!(db.claim_due_routines(now, now, &Warsaw).unwrap().runs.is_empty());
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!((after.enabled, after.next_run_at), (false, None));
        assert_eq!(after.last_run.unwrap().detail.as_deref(), Some("Missed: Loach wasn't running at the scheduled time."));
    }

    #[test]
    fn a_one_off_runs_once_and_switches_itself_off() {
        let (db, _dir) = fresh_db();
        let once = input(serde_json::json!({ "kind": "once", "at": "2026-12-21T09:00" }));
        let r = db.save_routine(once, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let now = waw("2026-12-21 09:00:05");
        assert_eq!(db.claim_due_routines(now, waw("2026-12-21 08:00:00"), &Warsaw).unwrap().runs.len(), 1);
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!((after.enabled, after.next_run_at), (false, None));
    }

    #[test]
    fn a_time_that_comes_while_the_last_run_still_runs_is_skipped() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        db.run_routine_now(&r.id, waw("2026-12-21 07:59:00"), &Warsaw).unwrap();
        let claimed = db.claim_due_routines(waw("2026-12-21 08:00:10"), waw("2026-12-21 07:00:00"), &Warsaw).unwrap().runs;
        assert!(claimed.is_empty());
        let runs = db.routine_runs(&r.id, 10).unwrap();
        assert_eq!(runs[0].status, "skipped");
        assert_eq!(runs[0].detail.as_deref(), Some(STILL_RUNNING_DETAIL));
        assert_eq!(runs[1].status, "running");
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!(after.next_run_at, Some(waw("2026-12-22 08:00:00").timestamp_millis()));
        assert!(db.run_routine_now(&r.id, waw("2026-12-21 08:01:00"), &Warsaw).is_err(), "one run at a time");
    }

    #[test]
    fn a_routine_not_yet_due_follows_a_zone_change() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let now = waw("2026-12-21 01:00:00");
        assert!(db.claim_due_routines(now, now, &New_York).unwrap().runs.is_empty());
        let after = db.get_routine(&r.id).unwrap().unwrap();
        // 00:00Z is 19:00 on the 20th in New York, so the next 08:00 there
        // is the 21st's, at 13:00Z; in Warsaw it would have been 07:00Z.
        assert_eq!(
            after.next_run_at,
            Some(DateTime::parse_from_rfc3339("2026-12-21T13:00:00Z").unwrap().timestamp_millis())
        );
    }

    #[test]
    fn a_one_off_whose_time_a_zone_change_skips_past_was_missed() {
        // Set in New York for 14:00 there, 20:00 in Warsaw.
        let once = || input(serde_json::json!({ "kind": "once", "at": "2026-12-21T14:00" }));
        let set_at = waw("2026-12-21 14:00:00");
        // Then in Warsaw, where 14:00 was two hours ago. Loach was running.
        let (now, since) = (waw("2026-12-21 16:00:00"), waw("2026-12-21 13:00:00"));

        let (db, _dir) = fresh_db();
        let r = db.save_routine(once(), set_at, &New_York).unwrap();
        let claimed = db.claim_due_routines(now, since, &Warsaw).unwrap().runs;
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].run.trigger, "catch_up");
        assert_eq!(claimed[0].run.scheduled_for, Some(waw("2026-12-21 14:00:00").timestamp_millis()));
        assert_eq!(claimed[0].run.detail.as_deref(), Some(ZONE_RAN_LATE_DETAIL));
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!((after.enabled, after.next_run_at), (false, None));

        let (db, _dir) = fresh_db();
        let r = db.save_routine(RoutineInput { catch_up: "skip".into(), ..once() }, set_at, &New_York).unwrap();
        assert!(db.claim_due_routines(now, since, &Warsaw).unwrap().runs.is_empty());
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert!(!after.enabled);
        let run = after.last_run.unwrap();
        assert_eq!((run.status.as_str(), run.detail.as_deref()), ("skipped", Some(ZONE_MISSED_DETAIL)));
    }

    #[test]
    fn a_one_off_waits_for_its_time_in_the_zone_the_computer_moved_to() {
        let (db, _dir) = fresh_db();
        // Set in Warsaw for 14:00 there; opened again in New York at 08:30,
        // half an hour after 14:00 in Warsaw.
        let once = input(serde_json::json!({ "kind": "once", "at": "2026-12-21T14:00" }));
        let r = db.save_routine(once, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let landed = waw("2026-12-21 14:30:00");
        assert!(db.claim_due_routines(landed, landed, &New_York).unwrap().runs.is_empty());
        let waiting = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!((waiting.enabled, waiting.next_run_at), (true, Some(waw("2026-12-21 20:00:00").timestamp_millis())));

        let claimed = db.claim_due_routines(waw("2026-12-21 20:00:10"), landed, &New_York).unwrap().runs;
        assert_eq!(claimed.len(), 1);
        let after = db.get_routine(&r.id).unwrap().unwrap();
        assert_eq!((after.enabled, after.next_run_at), (false, None));
        assert_eq!(db.routine_runs(&r.id, 10).unwrap().len(), 1, "once, not in each zone");
    }

    #[test]
    fn finishing_a_run_records_it_once() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let now = waw("2026-12-24 09:00:00");
        let run = db.claim_due_routines(now, now, &Warsaw).unwrap().runs.remove(0).run;
        assert!(db.finish_routine_run(&run.id, "running", None, 1).is_err(), "not a finish status");
        let done = db.finish_routine_run(&run.id, "succeeded", None, 42).unwrap().unwrap();
        assert_eq!((done.status.as_str(), done.finished_at), ("succeeded", Some(42)));
        assert_eq!(done.detail, run.detail, "the catch-up note stays when no detail is given");
        assert!(db.finish_routine_run(&run.id, "failed", Some("late".into()), 43).unwrap().is_none());

        // The next run's prompt says when the last good one was.
        let next = db.run_routine_now(&r.id, waw("2026-12-24 10:00:00"), &Warsaw).unwrap();
        assert_eq!(next.prompt, "News since Thu 24 Dec 2026, 09:00, please.");
        let failed = db.finish_routine_run(&next.run.id, "failed", Some(" model\nnot found ".into()), 50).unwrap().unwrap();
        assert_eq!(failed.detail.as_deref(), Some("model not found"));
    }

    #[test]
    fn reconcile_marks_what_was_left_running() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let run = db.run_routine_now(&r.id, waw("2026-12-21 07:00:00"), &Warsaw).unwrap().run;
        assert_eq!(db.reconcile_routine_runs(99).unwrap(), 1);
        let after = db.routine_runs(&r.id, 1).unwrap().remove(0);
        assert_eq!(after.id, run.id);
        assert_eq!((after.status.as_str(), after.finished_at), ("interrupted", Some(99)));
        assert_eq!(after.detail.as_deref(), Some(INTERRUPTED_DETAIL));
        assert_eq!(db.reconcile_routine_runs(100).unwrap(), 0);
    }

    #[test]
    fn same_chat_runs_share_one_chat_and_recreate_it_when_gone() {
        let (db, _dir) = fresh_db();
        let mut i = input(daily_8());
        i.output = "same_chat".into();
        let r = db.save_routine(i, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let first = db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        assert_eq!(first.session.title, "Morning briefing");
        db.finish_routine_run(&first.run.id, "succeeded", None, 1).unwrap();
        let second = db.run_routine_now(&r.id, waw("2026-12-20 14:00:00"), &Warsaw).unwrap();
        assert_eq!(second.session.id, first.session.id);
        db.finish_routine_run(&second.run.id, "succeeded", None, 2).unwrap();

        db.delete_session(&first.session.id).unwrap();
        let third = db.run_routine_now(&r.id, waw("2026-12-20 15:00:00"), &Warsaw).unwrap();
        assert_ne!(third.session.id, first.session.id);
        assert_eq!(db.get_routine(&r.id).unwrap().unwrap().session_id, Some(third.session.id));
    }

    #[test]
    fn a_same_chat_run_uses_the_routine_as_it_is_now() {
        let (db, _dir) = fresh_db();
        db.conn
            .lock()
            .execute(
                "INSERT INTO agents (id, name, icon, workspace_root, created_at, updated_at)
                 VALUES ('a1', 'Coder', 'code', 'C:\\proj', 0, 0)",
                [],
            )
            .unwrap();
        let mut i = input(daily_8());
        i.output = "same_chat".into();
        let r = db.save_routine(i.clone(), waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let mut hour = 12;
        let mut run = || {
            hour += 1;
            let c = db.run_routine_now(&r.id, waw(&format!("2026-12-20 {hour}:00:00")), &Warsaw).unwrap();
            db.finish_routine_run(&c.run.id, "succeeded", None, 1).unwrap();
            c
        };
        let first = run();
        assert!(!first.moved);
        // Set in the chat itself: kept, but for what the routine decides.
        db.conn
            .lock()
            .execute(
                r#"UPDATE sessions SET params_json = '{"temperature":0.2,"think":true}' WHERE id = ?1"#,
                [&first.session.id],
            )
            .unwrap();

        i.id = Some(r.id.clone());
        i.provider = "openai".into();
        i.model = "gpt-5".into();
        i.agent_id = Some("a1".into());
        i.think = None;
        db.save_routine(i, waw("2026-12-20 13:30:00"), &Warsaw).unwrap();
        let second = run();
        let s = &second.session;
        assert_eq!(s.id, first.session.id);
        assert_eq!((s.provider.as_str(), s.model.as_str(), s.agent_id.as_deref()), ("openai", "gpt-5", Some("a1")));
        assert_eq!(s.params_json.as_deref(), Some(r#"{"temperature":0.2}"#));
        assert_eq!(s.workspace_root.as_deref(), Some("C:\\proj"), "the agent's folder");
        assert!(second.moved);
        assert!(!run().moved);

        // The routine's folder reaches the chat, and leaves it, at once.
        let chat_folder = || db.get_session(&first.session.id).unwrap().unwrap().workspace_root;
        let saved = db.set_routine_workspace_root(&r.id, Some("D:\\own")).unwrap().unwrap();
        assert_eq!(saved.same_chat(), Some(first.session.id.as_str()));
        assert_eq!(chat_folder().as_deref(), Some("D:\\own"));
        db.set_routine_workspace_root(&r.id, None).unwrap();
        assert_eq!(chat_folder(), None);
        assert!(db.set_routine_workspace_root("gone", None).unwrap().is_none());
    }

    #[test]
    fn old_run_chats_are_archived_but_not_pinned_or_continued_ones() {
        let (db, _dir) = fresh_db();
        let mut i = input(daily_8());
        i.keep_runs = 2;
        let r = db.save_routine(i, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let mut chats = Vec::new();
        for hour in 13..=16 {
            let c = db.run_routine_now(&r.id, waw(&format!("2026-12-20 {hour}:00:00")), &Warsaw).unwrap();
            add_message(&db, &c.session.id, "user");
            add_message(&db, &c.session.id, "assistant");
            db.finish_routine_run(&c.run.id, "succeeded", None, 1).unwrap();
            chats.push(c.session.id);
            if hour == 13 {
                db.pin_session(&chats[0], true).unwrap();
            }
            if hour == 14 {
                add_message(&db, &chats[1], "user");
            }
        }
        let archived = |id: &str| db.get_session(id).unwrap().unwrap().archived_at.is_some();
        assert!(!archived(&chats[0]), "pinned");
        assert!(!archived(&chats[1]), "the user replied in it");
        // The 15:00 and 16:00 chats are the newest two the rule counts.
        assert!(!archived(&chats[2]));
        assert!(!archived(&chats[3]));
        let fifth = db.run_routine_now(&r.id, waw("2026-12-20 17:00:00"), &Warsaw).unwrap();
        assert!(archived(&chats[2]), "past the newest two");
        assert_eq!(fifth.archived, [chats[2].clone()], "the renderer takes it off its list");
        assert!(!archived(&chats[3]));
        assert!(!archived(&fifth.session.id));
    }

    #[test]
    fn a_deleted_folder_is_made_again_and_an_agents_folder_is_adopted() {
        let (db, _dir) = fresh_db();
        db.conn
            .lock()
            .execute(
                "INSERT INTO agents (id, name, icon, workspace_root, created_at, updated_at)
                 VALUES ('a1', 'Coder', 'code', 'C:\\proj', 0, 0)",
                [],
            )
            .unwrap();
        let mut i = input(daily_8());
        i.agent_id = Some("a1".into());
        let r = db.save_routine(i, waw("2026-12-20 12:00:00"), &Warsaw).unwrap();
        let first = db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        assert_eq!(first.session.workspace_root.as_deref(), Some("C:\\proj"));
        db.finish_routine_run(&first.run.id, "succeeded", None, 1).unwrap();

        db.delete_folder(&first.folder.id).unwrap();
        db.set_routine_workspace_root(&r.id, Some("D:\\own")).unwrap();
        let second = db.run_routine_now(&r.id, waw("2026-12-20 14:00:00"), &Warsaw).unwrap();
        assert_ne!(second.folder.id, first.folder.id);
        assert_eq!(second.session.folder_id.as_deref(), Some(second.folder.id.as_str()));
        assert_eq!(second.session.workspace_root.as_deref(), Some("D:\\own"), "the routine's own folder wins");
    }

    #[test]
    fn deleting_a_routine_keeps_its_chats_as_ordinary_ones() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let c = db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        db.delete_routine(&r.id).unwrap();
        assert!(db.get_routine(&r.id).unwrap().is_none());
        assert!(db.routine_runs(&r.id, 10).unwrap().is_empty(), "the history goes with it");
        assert_eq!(db.get_session(&c.session.id).unwrap().unwrap().routine_id, None);
    }

    #[test]
    fn only_a_running_run_in_its_own_chat_is_unattended() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let c = db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        let rule = |run: &str, chat: &str| db.routine_run_unattended(run, chat).unwrap();
        assert_eq!(rule(&c.run.id, &c.session.id), Some(routines::Unattended::Skip));
        assert_eq!(rule(&c.run.id, "another-chat"), None, "named from another chat");
        assert_eq!(rule("no-such-run", &c.session.id), None);

        let mut wait = input(daily_8());
        wait.id = Some(r.id.clone());
        wait.approvals = "wait".into();
        db.save_routine(wait, waw("2026-12-20 13:01:00"), &Warsaw).unwrap();
        assert_eq!(rule(&c.run.id, &c.session.id), Some(routines::Unattended::Wait));

        db.finish_routine_run(&c.run.id, "succeeded", None, 1).unwrap();
        assert_eq!(rule(&c.run.id, &c.session.id), None, "a finished run's chat is an ordinary one");
    }

    /// A routine whose Space was deleted made its chat's insert break the
    /// foreign key, and with it the whole claim: no routine ran again.
    #[test]
    fn a_routine_whose_space_was_deleted_doesnt_stop_the_others() {
        let (db, _dir) = fresh_db();
        let space = db.create_space("Work", "", "").unwrap();
        let mut i = input(daily_8());
        i.space_id = Some(space.id.clone());
        let start = waw("2026-12-20 12:00:00");
        let r = db.save_routine(i, start, &Warsaw).unwrap();
        let other = db.save_routine(input(daily_8()), start, &Warsaw).unwrap();
        db.delete_space(&space.id).unwrap();
        let due = waw("2026-12-21 08:00:10");
        let claim = db.claim_due_routines(due, start, &Warsaw).unwrap();
        assert_eq!(claim.runs.iter().map(|c| c.run.routine_id.as_str()).collect::<Vec<_>>(), [other.id.as_str()]);
        assert_eq!(claim.failed.len(), 1);
        let failed = &claim.failed[0];
        assert_eq!((failed.routine_id.as_str(), failed.status.as_str(), &failed.session_id), (r.id.as_str(), "failed", &None));
        assert!(failed.detail.as_deref().unwrap().contains("Space was deleted"));
        assert!(failed.finished_at.is_some());
        let refused = db.run_routine_now(&r.id, due, &Warsaw).unwrap_err().to_string();
        assert!(refused.contains("Space was deleted"), "{refused}");
    }

    /// As no agent, it would have run without that agent's tool limits.
    #[test]
    fn a_routine_whose_agent_was_deleted_doesnt_run_as_no_agent() {
        let (db, _dir) = fresh_db();
        let mut i = input(daily_8());
        i.agent_id = Some("gone".into());
        let start = waw("2026-12-20 12:00:00");
        let r = db.save_routine(i, start, &Warsaw).unwrap();
        let claim = db.claim_due_routines(waw("2026-12-21 08:00:10"), start, &Warsaw).unwrap();
        assert!(claim.runs.is_empty());
        assert!(claim.failed[0].detail.as_deref().unwrap().contains("agent was deleted"));
        assert!(db.run_routine_now(&r.id, start, &Warsaw).is_err());
        assert_eq!(count(&db, "sessions"), 0);
    }

    fn count(db: &Database, table: &str) -> i64 {
        db.conn.lock().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn an_export_carries_routines_and_a_restore_brings_them_back_without_a_missed_run() {
        let (db, _dir) = fresh_db();
        let mut i = input(daily_8());
        i.output = "same_chat".into();
        i.agent_id = Some("builtin:researcher".into());
        let r = db.save_routine(i, waw("2026-12-01 12:00:00"), &Warsaw).unwrap();
        db.set_routine_workspace_root(&r.id, Some("C:\\secret\\project")).unwrap();
        let c = db.run_routine_now(&r.id, waw("2026-12-01 13:00:00"), &Warsaw).unwrap();
        db.finish_routine_run(&c.run.id, "succeeded", None, 1).unwrap();

        let snap = db.snapshot().unwrap();
        let text = serde_json::to_string(&snap).unwrap();
        assert!(!text.contains("secret"), "the folder leaked into the export");
        assert!(snap.data.routines[0].last_run.is_none(), "the run history isn't exported");

        let (other, _dir2) = fresh_db();
        saved(&other); // replaced, like everything else
        assert_eq!(other.restore_snapshot(&snap).unwrap().routines, 1);
        let back = other.list_routines().unwrap();
        assert_eq!(back.len(), 1);
        let b = &back[0];
        assert_eq!((b.id.as_str(), b.name.as_str(), &b.schedule, b.enabled), (r.id.as_str(), r.name.as_str(), &r.schedule, true));
        assert_eq!(b.agent_id.as_deref(), Some("builtin:researcher"));
        assert_eq!((b.session_id.as_deref(), b.folder_id.as_deref()), (Some(c.session.id.as_str()), Some(c.folder.id.as_str())));
        assert!(b.next_run_at.unwrap() > Utc::now().timestamp_millis(), "nothing from before the restore is due");
        assert_eq!(other.get_session(&c.session.id).unwrap().unwrap().routine_id.as_deref(), Some(r.id.as_str()));
        assert_eq!(count(&other, "routine_runs"), 0);
        let now = Utc::now();
        assert!(other.claim_due_routines(now, now, &chrono::Local).unwrap().runs.is_empty(), "a restore fires nothing");
    }

    #[test]
    fn a_restore_screens_what_a_hand_edited_backup_says() {
        let (db, _dir) = fresh_db();
        saved(&db);
        let mut snap = db.snapshot().unwrap();
        let good = snap.data.routines[0].clone();
        let with = |id: &str, change: &dyn Fn(&mut Routine)| {
            let mut r = Routine { id: id.into(), ..good.clone() };
            change(&mut r);
            r
        };
        snap.data.routines = vec![
            with("path", &|r| r.workspace_root = Some("C:\\Users".into())),
            with("dangling", &|r| {
                r.agent_id = Some("gone".into());
                r.space_id = Some("gone".into());
                r.session_id = Some("gone".into());
                r.folder_id = Some("gone".into());
            }),
            with("past", &|r| r.schedule = serde_json::from_str(r#"{"kind":"once","at":"2020-01-01T09:00"}"#).unwrap()),
            with("path", &|r| r.name = "Same id again".into()),
            with("approve-all", &|r| r.approvals = "always".into()),
            with("every-minute", &|r| r.schedule = Schedule::Interval { minutes: 1 }),
            with("from-the-future", &|r| {
                r.schedule = Schedule::Interval { minutes: 60 };
                r.created_at = i64::MAX;
            }),
            with("", &|_| {}),
        ];
        let (other, _dir2) = fresh_db();
        assert_eq!(other.restore_snapshot(&snap).unwrap().routines, 4);
        let get = |id: &str| other.get_routine(id).unwrap().unwrap();
        assert_eq!(other.list_routines().unwrap().len(), 4);
        assert_eq!(get("path").workspace_root, None, "a backup granted a folder");
        assert_eq!(get("path").name, good.name);
        let refused = other.run_routine_now("dangling", Utc::now(), &chrono::Local).unwrap_err().to_string();
        assert!(refused.contains("agent was deleted"), "{refused}");
        assert_eq!((get("past").enabled, get("past").next_run_at), (false, None), "its time has gone");
        let hour = 3_600_000;
        assert!(get("from-the-future").next_run_at.unwrap() <= Utc::now().timestamp_millis() + hour);
    }

    #[test]
    fn a_chat_whose_routine_the_backup_lacks_is_an_ordinary_one() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        let c = db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
        let mut snap = db.snapshot().unwrap();
        snap.data.routines.clear();
        let (other, _dir2) = fresh_db();
        other.restore_snapshot(&snap).unwrap();
        assert_eq!(other.get_session(&c.session.id).unwrap().unwrap().routine_id, None);
    }

    /// Both erases empty the tables one by one: a table left off the list
    /// kept its rows, and an erased profile's routines went on running.
    #[test]
    fn erasing_removes_routines_and_their_history() {
        for erase in [Database::wipe_user_data, Database::wipe_all] {
            let (db, _dir) = fresh_db();
            let r = saved(&db);
            db.run_routine_now(&r.id, waw("2026-12-20 13:00:00"), &Warsaw).unwrap();
            erase(&db).unwrap();
            assert_eq!((count(&db, "routines"), count(&db, "routine_runs")), (0, 0));
        }
    }

    #[test]
    fn run_history_is_pruned_to_the_newest() {
        let (db, _dir) = fresh_db();
        let r = saved(&db);
        {
            let mut conn = db.conn.lock();
            let tx = conn.transaction().unwrap();
            for n in 0..RUNS_KEPT + 5 {
                let row = NewRun {
                    routine_id: &r.id,
                    session_id: None,
                    trigger: "scheduled",
                    scheduled_for: None,
                    status: "skipped",
                    detail: None,
                };
                insert_run(&tx, row, n).unwrap();
            }
            tx.commit().unwrap();
        }
        let runs = db.routine_runs(&r.id, 1_000).unwrap();
        assert_eq!(runs.len() as i64, RUNS_KEPT);
        assert_eq!(runs[0].started_at, RUNS_KEPT + 4, "newest kept");
        assert_eq!(runs.last().unwrap().started_at, 5, "oldest five pruned");
    }
}
