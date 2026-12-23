//! Routines: saved prompts Loach sends on a schedule while it is running.
//!
//! Rust keeps the clock and the record; the renderer runs the turn. The
//! renderer asks `routines_claim_due` every 30 s or so, but only when it
//! could start a reply. Rust then works out in one transaction what is due
//! or missed, moves each routine's next run on, creates the run's chat and
//! logs the run (`db::routines`). The renderer sends the prompt into that
//! chat through its normal send path and reports how it ended
//! (`routine_finish_run`).
//!
//! A run counts as **missed** only when Loach wasn't polling at its time —
//! closed, asleep, locked at launch, or paused. One that waited because the
//! user's chat was busy is late, not missed. [`PollClock`] tells the two apart.

pub mod notify;
pub mod schedule;

use chrono::{DateTime, Duration, TimeZone, Utc};
use regex::{NoExpand, Regex};
use serde::Deserialize;

pub use schedule::Schedule;

/// The longest gap between two polls that still counts as Loach having
/// been watching throughout. The renderer polls every 30 s; a hidden
/// webview may stretch that to a minute.
const MAX_POLL_GAP: Duration = Duration::minutes(3);

/// How far back a missed run can still be caught up.
pub const CATCH_UP_WINDOW: Duration = Duration::days(7);

/// Most missed runs counted for a run's detail line.
pub const MISSED_COUNT_CAP: u32 = 999;

/// Run history kept per routine; older rows are pruned on insert.
pub const RUNS_KEPT: i64 = 200;

pub const OUTPUTS: &[&str] = &["new_chat", "same_chat"];
pub const APPROVALS: &[&str] = &["skip", "wait"];
pub const CATCH_UPS: &[&str] = &["once", "skip"];
pub const NOTIFY: &[&str] = &["always", "problems", "never"];
/// How a run can end, as the renderer reports it.
pub const FINISH_STATUSES: &[&str] = &["succeeded", "needs_attention", "failed", "cancelled", "timed_out"];

const MAX_NAME_CHARS: usize = 80;
const MAX_PROMPT_CHARS: usize = 20_000;
const MAX_ICON_CHARS: usize = 40;
const MAX_KEEP_RUNS: i64 = 500;
const MAX_TIME_LIMIT_MIN: i64 = 240;
const MAX_DETAIL_CHARS: usize = 500;

/// How an unattended routine run treats a tool call that needs approval
/// (`routines.approvals`). Either way it offers no `ask_user`: nobody is there
/// to answer a question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unattended {
    /// Refused at once, without a card, and the run is marked
    /// `needs_attention`.
    Skip,
    /// The normal card, which counts as refused if unanswered in time.
    Wait,
}

impl Unattended {
    /// The rule a routine's `approvals` value names; anything but `"wait"`
    /// skips, the side that runs nothing unasked.
    pub fn from_approvals(value: &str) -> Self {
        if value == "wait" {
            Self::Wait
        } else {
            Self::Skip
        }
    }
}

/// Whether Loach has been polling without a break, and since when. Kept in
/// memory: a restart, a sleep, a pause or a profile switch starts over, and
/// everything that came due before the new streak began was missed.
#[derive(Debug, Default)]
pub struct PollClock {
    last: Option<(DateTime<Utc>, u64)>,
    since: Option<DateTime<Utc>>,
}

impl PollClock {
    /// Record a poll at `now` against database `generation` and return the
    /// start of the unbroken streak it belongs to. A paused poll breaks the
    /// streak: runs that come due while paused count as missed on resume.
    pub fn poll(&mut self, now: DateTime<Utc>, generation: u64, paused: bool) -> DateTime<Utc> {
        let continues = !paused
            && matches!(self.last, Some((at, g)) if g == generation && now >= at && now - at <= MAX_POLL_GAP);
        if !continues {
            self.since = Some(now);
        }
        self.last = (!paused).then_some((now, generation));
        self.since.unwrap_or(now)
    }
}

/// A routine as the editor saves it. The folder is set apart, through the
/// native picker only (`routine_pick_folder`, `routine_claim_folder`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RoutineInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub icon: String,
    pub prompt: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub think: Option<bool>,
    pub schedule: Schedule,
    pub enabled: bool,
    pub output: String,
    pub keep_runs: i64,
    pub approvals: String,
    pub catch_up: String,
    pub notify: String,
    pub time_limit_min: i64,
    #[serde(default)]
    pub template_id: Option<String>,
}

impl RoutineInput {
    /// The input trimmed and with its schedule normalized, or why it can't be
    /// saved. Provider, agent and Space ids are the caller's to check.
    pub fn screened(mut self) -> Result<Self, String> {
        self.name = self.name.split_whitespace().collect::<Vec<_>>().join(" ");
        if self.name.is_empty() {
            return Err("Give the routine a name.".into());
        }
        if self.name.chars().count() > MAX_NAME_CHARS {
            return Err(format!("Keep the name under {MAX_NAME_CHARS} characters."));
        }
        if self.prompt.trim().is_empty() {
            return Err("Write the prompt the routine sends.".into());
        }
        if self.prompt.chars().count() > MAX_PROMPT_CHARS {
            return Err(format!("Keep the prompt under {MAX_PROMPT_CHARS} characters."));
        }
        if self.icon.is_empty()
            || self.icon.len() > MAX_ICON_CHARS
            || !self.icon.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err("invalid icon".into());
        }
        if self.provider.trim().is_empty() || self.model.trim().is_empty() {
            return Err("Pick the model the routine runs with.".into());
        }
        for (value, allowed, what) in [
            (&self.output, OUTPUTS, "output"),
            (&self.approvals, APPROVALS, "approvals"),
            (&self.catch_up, CATCH_UPS, "catch_up"),
            (&self.notify, NOTIFY, "notify"),
        ] {
            if !allowed.contains(&value.as_str()) {
                return Err(format!("invalid {what} `{value}`"));
            }
        }
        if !(0..=MAX_KEEP_RUNS).contains(&self.keep_runs) {
            return Err(format!("Keep from 0 (all) to {MAX_KEEP_RUNS} run chats."));
        }
        if !(1..=MAX_TIME_LIMIT_MIN).contains(&self.time_limit_min) {
            return Err(format!("Pick a time limit from 1 to {MAX_TIME_LIMIT_MIN} minutes."));
        }
        self.schedule = self.schedule.normalized()?;
        self.agent_id = self.agent_id.filter(|s| !s.is_empty());
        self.space_id = self.space_id.filter(|s| !s.is_empty());
        self.template_id = self.template_id.filter(|s| !s.is_empty());
        Ok(self)
    }
}

/// A finished run's detail, on one line and of sane length: an error text
/// from a provider can be long and multi-line.
pub fn screen_detail(detail: Option<String>) -> Option<String> {
    let flat = detail?.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    Some(match flat.char_indices().nth(MAX_DETAIL_CHARS) {
        Some((at, _)) => format!("{}…", &flat[..at]),
        None => flat,
    })
}

/// A run chat's title: the routine's name and the local time the run was
/// for (`"Morning briefing · Mon 21 Dec, 08:00"`).
pub fn run_title<Tz: TimeZone>(name: &str, at: DateTime<Utc>, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    format!("{name} · {}", at.with_timezone(tz).format("%a %-d %b, %H:%M"))
}

/// What `{{LAST_RUN}}` in a prompt becomes: the last successful run's local
/// date and time, or "never".
pub fn last_run_text<Tz: TimeZone>(at: Option<DateTime<Utc>>, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    at.map_or_else(|| "never".to_string(), |t| t.with_timezone(tz).format("%a %-d %b %Y, %H:%M").to_string())
}

/// `prompt` with each `{{LAST_RUN}}` replaced by `text`. Spaces inside the
/// braces are fine, as in the placeholders the renderer fills.
pub fn fill_last_run(prompt: &str, text: &str) -> String {
    Regex::new(r"\{\{\s*LAST_RUN\s*\}\}").expect("valid regex").replace_all(prompt, NoExpand(text)).into_owned()
}

/// The detail line of a missed-run row or of the catch-up run standing in
/// for them.
pub fn missed_text(count: u32, catch_up: bool) -> String {
    let n = if count >= MISSED_COUNT_CAP { format!("{MISSED_COUNT_CAP}+") } else { count.to_string() };
    match (catch_up, count) {
        (true, 0 | 1) => "Ran late: Loach wasn't running at the scheduled time.".into(),
        (true, _) => format!("Ran once for {n} runs missed while Loach wasn't running."),
        (false, 0 | 1) => "Missed: Loach wasn't running at the scheduled time.".into(),
        (false, _) => format!("Missed {n} runs while Loach wasn't running."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::Europe::Warsaw;

    fn t(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn the_streak_holds_across_regular_polls_and_breaks_on_a_gap() {
        let mut clock = PollClock::default();
        let start = t("2026-12-21T08:00:00Z");
        assert_eq!(clock.poll(start, 0, false), start, "the first poll of a launch starts a streak");
        assert_eq!(clock.poll(t("2026-12-21T08:00:30Z"), 0, false), start);
        assert_eq!(clock.poll(t("2026-12-21T08:02:30Z"), 0, false), start, "a throttled two-minute gap still counts");
        // Asleep for an hour: a new streak from the wake-up poll.
        let woke = t("2026-12-21T09:02:30Z");
        assert_eq!(clock.poll(woke, 0, false), woke);
    }

    #[test]
    fn a_profile_switch_or_a_pause_starts_a_new_streak() {
        let mut clock = PollClock::default();
        clock.poll(t("2026-12-21T08:00:00Z"), 0, false);
        let switched = t("2026-12-21T08:00:30Z");
        assert_eq!(clock.poll(switched, 1, false), switched, "another profile's file");
        clock.poll(t("2026-12-21T08:01:00Z"), 1, true);
        let resumed = t("2026-12-21T08:01:30Z");
        assert_eq!(clock.poll(resumed, 1, false), resumed, "the first poll after a pause");
        assert_eq!(clock.poll(t("2026-12-21T08:02:00Z"), 1, false), resumed);
    }

    #[test]
    fn a_clock_set_back_breaks_the_streak() {
        let mut clock = PollClock::default();
        clock.poll(t("2026-12-21T08:00:00Z"), 0, false);
        let earlier = t("2026-12-21T07:00:00Z");
        assert_eq!(clock.poll(earlier, 0, false), earlier);
    }

    fn input() -> RoutineInput {
        serde_json::from_value(serde_json::json!({
            "name": "  Morning   briefing ",
            "icon": "sun",
            "prompt": "News, please.",
            "provider": "ollama",
            "model": "gemma4:e4b",
            "agent_id": "",
            "schedule": { "kind": "times", "times": ["08:00"], "days": [5, 1] },
            "enabled": true,
            "output": "new_chat",
            "keep_runs": 20,
            "approvals": "skip",
            "catch_up": "once",
            "notify": "problems",
            "time_limit_min": 15
        }))
        .unwrap()
    }

    #[test]
    fn screened_tidies_what_it_keeps() {
        let ok = input().screened().unwrap();
        assert_eq!(ok.name, "Morning briefing");
        assert_eq!(ok.agent_id, None, "an empty id is no agent");
        assert_eq!(ok.schedule, serde_json::from_value(serde_json::json!({ "kind": "times", "times": ["08:00"], "days": [1, 5] })).unwrap());
    }

    #[test]
    fn screened_refuses_what_cant_be_saved() {
        let bad: [fn(&mut RoutineInput); 9] = [
            |i| i.name = "   ".into(),
            |i| i.prompt = " \n ".into(),
            |i| i.icon = "../x".into(),
            |i| i.model = "".into(),
            |i| i.output = "email".into(),
            |i| i.approvals = "always".into(),
            |i| i.keep_runs = -1,
            |i| i.time_limit_min = 0,
            |i| i.schedule = Schedule::Interval { minutes: 5 },
        ];
        for (n, spoil) in bad.iter().enumerate() {
            let mut i = input();
            spoil(&mut i);
            assert!(i.screened().is_err(), "case {n} was accepted");
        }
    }

    #[test]
    fn details_are_one_short_line() {
        assert_eq!(screen_detail(Some("  model\n  not found ".into())), Some("model not found".into()));
        assert_eq!(screen_detail(Some(" \n".into())), None);
        let long = screen_detail(Some("x".repeat(2_000))).unwrap();
        assert_eq!(long.chars().count(), MAX_DETAIL_CHARS + 1);
    }

    #[test]
    fn titles_and_last_run_use_local_time() {
        let at = t("2026-12-21T07:00:00Z");
        assert_eq!(run_title("Morning briefing", at, &Warsaw), "Morning briefing · Mon 21 Dec, 08:00");
        assert_eq!(last_run_text(Some(at), &Warsaw), "Mon 21 Dec 2026, 08:00");
        assert_eq!(last_run_text(None, &Warsaw), "never");
        let filled = fill_last_run("{{LAST_RUN}}, {{ LAST_RUN }}, {{LAST_RUNS}}, {{CURRENT_DATE}}", "never");
        assert_eq!(filled, "never, never, {{LAST_RUNS}}, {{CURRENT_DATE}}");
    }

    #[test]
    fn anything_but_wait_skips() {
        assert_eq!(Unattended::from_approvals("wait"), Unattended::Wait);
        assert_eq!(Unattended::from_approvals("skip"), Unattended::Skip);
        assert_eq!(Unattended::from_approvals("WAIT"), Unattended::Skip);
    }

    #[test]
    fn missed_text_says_how_many() {
        assert_eq!(missed_text(1, true), "Ran late: Loach wasn't running at the scheduled time.");
        assert_eq!(missed_text(3, true), "Ran once for 3 runs missed while Loach wasn't running.");
        assert_eq!(missed_text(5, false), "Missed 5 runs while Loach wasn't running.");
        assert_eq!(missed_text(MISSED_COUNT_CAP, false), "Missed 999+ runs while Loach wasn't running.");
    }
}
