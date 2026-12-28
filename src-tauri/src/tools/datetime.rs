//! Built-in `datetime` tool — date parsing, formatting, arithmetic, and
//! timezone conversion the model can call instead of hallucinating.
//!
//! Local models routinely:
//!   * pick the wrong weekday for a given date,
//!   * misapply DST (e.g. `+2h` across a spring-forward),
//!   * fabricate ISO offsets that don't exist,
//!   * miscount business days beyond a week or two.
//!
//! Off-loading those to chrono / chrono-tz removes a whole class of
//! confident-but-wrong answers without the user having to wire up an
//! MCP server for a single function.

use std::fmt::Display;

use super::{err, ok};
use chrono::format::{Item, StrftimeItems};
use chrono::{
    DateTime, Datelike, Days, FixedOffset, LocalResult, Months, NaiveDate, NaiveDateTime, TimeZone,
    Utc, Weekday,
};
use chrono_tz::Tz;
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "datetime";

/// Hard ceiling on `add` / `business_days_from` amounts so a hostile prompt
/// can't ask us to walk a billion business days one at a time. 1e8 days is
/// ~270k years which is well past chrono's representable range anyway —
/// this is purely a guard against pathological iteration counts.
const MAX_AMOUNT_ABS: i64 = 100_000_000;

/// Formats we try in order when the input lacks an explicit offset.
/// `parse_from_rfc3339` and `parse_from_rfc2822` are tried first; this
/// list covers the everyday "human-typed" shapes that come up in chat.
const NAIVE_FORMATS: &[&str] = &[
    "%Y-%m-%dT%H:%M:%S%.f",
    "%Y-%m-%dT%H:%M:%S",
    "%Y-%m-%d %H:%M:%S%.f",
    "%Y-%m-%d %H:%M:%S",
    "%Y-%m-%dT%H:%M",
    "%Y-%m-%d %H:%M",
];

pub fn tool_description() -> &'static str {
    "Date, time and timezone maths. Use this rather than working out \
     weekdays, DST shifts or business days yourself. Operations: \
     `now` (the user's local time); \
     `parse` (to RFC 3339); \
     `format` (with a strftime pattern); \
     `add` (`amount` of a `unit`, negative to subtract: days and longer keep \
     the time of day across DST, hours and shorter are exact elapsed time); \
     `diff` (whole units from `from` to `to`, negative when `to` is earlier); \
     `tz_convert` (to `timezone`); \
     `weekday`; \
     `business_days_from` (`amount` working days from a date, Saturdays and \
     Sundays skipped, holidays not). \
     Datetimes are RFC 3339 (`2026-05-25T14:30:00+02:00`), the same without \
     an offset, or a date alone."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "op": {
                "type": "string",
                "enum": [
                    "now", "parse", "format", "add", "diff",
                    "tz_convert", "weekday", "business_days_from"
                ],
                "description": "Which operation to perform."
            },
            "input": { "type": "string", "description": "The datetime, for every operation but `now` and `diff`." },
            "from": { "type": "string", "description": "For `diff`." },
            "to": { "type": "string", "description": "For `diff`." },
            "timezone": { "type": "string", "description": "IANA name, e.g. `Europe/Warsaw`: the timezone of the result, and of an input without an offset. Default: the input's own offset, else the user's timezone (`parse`: always the user's)." },
            "source_timezone": { "type": "string", "description": "For `tz_convert`: the timezone of an `input` without an offset. Default: the user's." },
            "unit": {
                "type": "string",
                "enum": ["years", "months", "weeks", "days", "hours", "minutes", "seconds", "business_days"],
                "description": "For `add` and `diff`."
            },
            "amount": { "type": "integer", "description": "For `add` and `business_days_from`. Negative goes back." },
            "format": { "type": "string", "description": "For `format`, e.g. `%A, %B %-d, %Y`." }
        },
        "required": ["op"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    let op = match args.get("op").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `op` argument"),
    };
    match op {
        "now" => op_now(args),
        "parse" => op_parse(args),
        "format" => op_format(args),
        "add" => op_add(args),
        "diff" => op_diff(args),
        "tz_convert" => op_tz_convert(args),
        "weekday" => op_weekday(args),
        "business_days_from" => op_business_days_from(args),
        other => err(format!("unknown op `{other}` — see tool description for valid ops")),
    }
}

// ---------- operations ----------

/// Reject a strftime pattern chrono can't render before we hand it over.
///
/// chrono turns an unknown specifier into `Item::Error`, and formatting one
/// makes `Display` fail — which `.to_string()` answers with a panic. The
/// built-in dispatcher catches that (so it isn't a crash), but the model
/// just gets "internal error" with no hint that its own format string was at
/// fault, and every occurrence dumps a panic backtrace to stderr. `%` alone,
/// `%?` and `%🐟` all take this path.
fn validate_strftime(pattern: &str) -> Result<(), String> {
    if StrftimeItems::new(pattern).any(|item| item == Item::Error) {
        return Err(format!(
            "invalid strftime pattern `{pattern}` — check the format specifiers (e.g. %Y-%m-%d %H:%M)"
        ));
    }
    Ok(())
}

/// `formatted` written out. A parse-only specifier (`%#z`) passes
/// [`validate_strftime`] but can't be written: `to_string()` panicked on it,
/// and the model got "internal error".
fn render(formatted: impl std::fmt::Display, pattern: &str) -> McpCallResult {
    use std::fmt::Write as _;
    let mut s = String::new();
    match write!(s, "{formatted}") {
        Ok(()) => ok(s),
        Err(_) => err(format!(
            "invalid strftime pattern `{pattern}` — it has a specifier that can only be parsed, not \
             written (such as %#z)"
        )),
    }
}

fn op_now(args: &Value) -> McpCallResult {
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    let now = Utc::now().with_timezone(&tz);
    // Small models repeat this to the user as it is, so on the user's own
    // clock it goes without the offset: the other operations read it back on
    // that clock anyway.
    let own_clock = now.fixed_offset().offset() == now.with_timezone(&chrono::Local).offset();
    let plain = if own_clock { "%Y-%m-%d %H:%M:%S" } else { "%Y-%m-%d %H:%M:%S%:z" };
    let fmt = args.get("format").and_then(|v| v.as_str()).unwrap_or(plain);
    if let Err(e) = validate_strftime(fmt) {
        return err(e);
    }
    render(now.format(fmt), fmt)
}

fn op_parse(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    match parse_input(input, &tz) {
        Ok(dt) => ok(dt.with_timezone(&tz).to_rfc3339()),
        Err(e) => err(e),
    }
}

fn op_format(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let pattern = match args.get("format").and_then(|v| v.as_str()) {
        Some(s) if !s.is_empty() => s,
        _ => return err("missing required `format` argument (strftime pattern)"),
    };
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    if let Err(e) = validate_strftime(pattern) {
        return err(e);
    }
    match parse_input(input, &tz) {
        // Kept apart from the `Tz` path, where `%Z` is the zone's name.
        Ok(dt) => match own_offset(args, input) {
            Some(offset) => render(dt.with_timezone(&offset).format(pattern), pattern),
            None => render(dt.with_timezone(&tz).format(pattern), pattern),
        },
        Err(e) => err(e),
    }
}

fn op_add(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let unit = match args.get("unit").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `unit` argument"),
    };
    let amount = match crate::tools::lenient_i64(args, "amount") {
        Some(n) => n,
        None if args.get("amount").is_some() => return err("`amount` must be an integer"),
        None => return err("missing required `amount` argument (integer)"),
    };
    // The cap check compares unsigned magnitudes — `amount.unsigned_abs()`
    // returns a `u64` so it handles `i64::MIN` correctly (whereas `as i64`
    // would wrap to a negative value and bypass the cap). Same with
    // `amount.abs()` in the error message: that panics on `i64::MIN` in
    // debug builds, so we format the unsigned magnitude instead.
    let mag = amount.unsigned_abs();
    if mag > MAX_AMOUNT_ABS as u64 {
        return err(format!("amount magnitude {mag} exceeds cap of {MAX_AMOUNT_ABS}"));
    }
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    let start = match parse_input(input, &tz) {
        Ok(dt) => dt,
        Err(e) => return err(e),
    };
    // On the input's own offset, when it has one: in UTC, a month after
    // `2026-01-31T00:30:00+01:00` was March 1 there.
    let shifted = match own_offset(args, input) {
        Some(offset) => add_unit(start, &offset, unit, amount).map(|dt| dt.with_timezone(&offset).to_rfc3339()),
        None => add_unit(start, &tz, unit, amount).map(|dt| {
            let dt = dt.with_timezone(&tz);
            // No zone in, none out: like `now`, it's the user's own clock.
            match args.get("timezone").and_then(|v| v.as_str()) {
                Some(_) => dt.to_rfc3339(),
                None => dt.naive_local().to_string(),
            }
        }),
    };
    match shifted {
        Ok(text) => ok(text),
        Err(e) => err(e),
    }
}

fn op_diff(args: &Value) -> McpCallResult {
    let from = match string_arg(args, "from") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let to = match string_arg(args, "to") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let unit = match args.get("unit").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `unit` argument"),
    };
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    let from_dt = match parse_input(from, &tz) {
        Ok(dt) => dt,
        Err(e) => return err(format!("could not parse `from`: {e}")),
    };
    let to_dt = match parse_input(to, &tz) {
        Ok(dt) => dt,
        Err(e) => return err(format!("could not parse `to`: {e}")),
    };
    let clock = |text: &str, dt: DateTime<Utc>| {
        // A date alone counts from its midnight, also where the clocks skipped
        // that one (`start_of_day`): from 01:00 the next day was no day away.
        NaiveDate::parse_from_str(text.trim(), "%Y-%m-%d")
            .map_or_else(
                |_| calendar_view(dt, &tz, own_offset(args, text)).naive_local(),
                |date| date.and_time(chrono::NaiveTime::MIN),
            )
    };
    match diff_unit((from_dt, clock(from, from_dt)), (to_dt, clock(to, to_dt)), unit) {
        Ok(n) => ok(n.to_string()),
        Err(e) => err(e),
    }
}

fn op_tz_convert(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let target = match args.get("timezone").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return err("missing required `timezone` (target IANA timezone) for tz_convert"),
    };
    let target_tz = match resolve_tz(Some(target)) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    // Naïve inputs to tz_convert are interpreted in `source_timezone` (the
    // user's when absent), never in the *target* tz — that would silently read
    // `2026-05-25T14:30:00` as wall-clock time where it's being converted
    // to, which is the bug we're trying to prevent.
    let source_tz = match resolve_tz(args.get("source_timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    let dt = match parse_input(input, &source_tz) {
        Ok(dt) => dt,
        Err(e) => return err(e),
    };
    ok(dt.with_timezone(&target_tz).to_rfc3339())
}

fn op_weekday(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    match parse_input(input, &tz) {
        Ok(dt) => ok(weekday_name(calendar_view(dt, &tz, own_offset(args, input)).weekday())),
        Err(e) => err(e),
    }
}

fn op_business_days_from(args: &Value) -> McpCallResult {
    let input = match string_arg(args, "input") {
        Ok(s) => s,
        Err(e) => return err(e),
    };
    let amount = match crate::tools::lenient_i64(args, "amount") {
        Some(n) => n,
        None if args.get("amount").is_some() => return err("`amount` must be an integer"),
        None => return err("missing required `amount` argument (integer, negative goes backward)"),
    };
    // Same `i64::MIN`-safe cap check as `op_add` — compare unsigned
    // magnitudes so a wrap on cast back to i64 can't bypass the limit.
    let mag = amount.unsigned_abs();
    if mag > MAX_AMOUNT_ABS as u64 {
        return err(format!("amount magnitude {mag} exceeds cap of {MAX_AMOUNT_ABS}"));
    }
    let tz = match resolve_tz(args.get("timezone").and_then(|v| v.as_str())) {
        Ok(tz) => tz,
        Err(e) => return err(e),
    };
    let start = match parse_input(input, &tz) {
        Ok(dt) => dt,
        Err(e) => return err(e),
    };
    let date = calendar_view(start, &tz, own_offset(args, input)).date_naive();
    let end = match add_business_days(date, amount) {
        Some(d) => d,
        None => return err("business-day arithmetic overflowed chrono's representable range"),
    };
    ok(end.format("%Y-%m-%d").to_string())
}

// ---------- helpers ----------

/// The offset `input` states itself (`…T00:30:00+01:00`, RFC 2822's
/// `+0100`), when no `timezone` was given: the calendar to read a weekday,
/// a date or a format off. `2026-11-16T00:30:00+01:00` is a Monday — taken
/// in another zone, such as UTC, it was the Sunday before, so a datetime
/// `now` returned in a zone came back a day off from `weekday`.
fn own_offset(args: &Value, input: &str) -> Option<FixedOffset> {
    if args.get("timezone").and_then(|v| v.as_str()).is_some() {
        return None;
    }
    let s = input.trim();
    let dt = DateTime::parse_from_rfc3339(s).or_else(|_| DateTime::parse_from_rfc2822(s)).ok()?;
    Some(*dt.offset())
}

/// `dt` on the clock its calendar is read on: the input's own offset when
/// [`own_offset`] found one, else `tz`.
fn calendar_view(dt: DateTime<Utc>, tz: &Tz, own: Option<FixedOffset>) -> DateTime<FixedOffset> {
    match own {
        Some(offset) => dt.with_timezone(&offset),
        None => dt.with_timezone(tz).fixed_offset(),
    }
}

fn parse_input(s: &str, fallback_tz: &Tz) -> Result<DateTime<Utc>, String> {
    let s = s.trim();
    if s.is_empty() {
        return Err("datetime input is empty".to_string());
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Ok(dt.with_timezone(&Utc));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(s) {
        return Ok(dt.with_timezone(&Utc));
    }
    for fmt in NAIVE_FORMATS {
        if let Ok(naive) = NaiveDateTime::parse_from_str(s, fmt) {
            return resolve_naive(naive, fallback_tz);
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return start_of_day(date, fallback_tz);
    }
    Err(format!(
        "could not parse `{s}` as a datetime (try RFC 3339, ISO 8601, or `YYYY-MM-DD`)"
    ))
}

/// The first instant of `date` in `tz`, which a date given alone stands for.
/// That's midnight almost everywhere, but where the clocks spring forward at
/// 00:00 (Africa/Cairo, America/Santiago, Havana, Asunción) midnight doesn't
/// exist, and a bare date there failed as a DST gap: the day starts where the
/// gap ends instead. Clocks change on whole minutes (bar a few local-mean-time
/// switches before 1972), so the first minute that exists is that start.
fn start_of_day(date: NaiveDate, tz: &Tz) -> Result<DateTime<Utc>, String> {
    for minute in 0..24 * 60 {
        let naive = date
            .and_hms_opt(minute / 60, minute % 60, 0)
            .expect("a minute of the day is always a valid time");
        // A repeated midnight takes its earlier occurrence, as in `resolve_naive`.
        if let Some(dt) = tz.from_local_datetime(&naive).earliest() {
            return Ok(dt.with_timezone(&Utc));
        }
    }
    Err(format!(
        "date `{date}` does not exist in timezone `{tz}` — its clocks skipped the whole day"
    ))
}

fn resolve_naive(naive: NaiveDateTime, tz: &Tz) -> Result<DateTime<Utc>, String> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Ok(dt.with_timezone(&Utc)),
        // DST spring-forward leaves no valid local time; fall-back ambiguity
        // (autumn-back) has two — we pick the earlier instant, which is
        // chrono's `earliest()`. Documented in the description.
        LocalResult::Ambiguous(early, _late) => Ok(early.with_timezone(&Utc)),
        LocalResult::None => Err(format!(
            "local time `{naive}` does not exist in timezone `{tz}` (likely a DST gap)"
        )),
    }
}

/// This computer's timezone, or UTC when the system doesn't name one we know.
fn local_tz() -> Tz {
    iana_time_zone::get_timezone().ok().and_then(|n| n.parse().ok()).unwrap_or(Tz::UTC)
}

/// The timezone called `name`. Without one it's the user's: a model that
/// leaves it out is after their time, and UTC came back to them as an
/// answer hours off.
fn resolve_tz(name: Option<&str>) -> Result<Tz, String> {
    let Some(n) = name else { return Ok(local_tz()) };
    n.parse::<Tz>()
        .map_err(|_| format!("unknown timezone `{n}` — use an IANA name like `America/New_York`"))
}

/// Calendar-aware add for the date-ish units (years, months, weeks, days,
/// business_days): wall-clock time in `tz` is preserved across the shift,
/// so "+1 day" across a DST boundary stays at the same hour locally.
/// Duration-ish units (hours, minutes, seconds) add to the absolute
/// instant — `+2h` is exactly two hours of elapsed time, which may shift
/// the wall clock if it crosses a DST transition.
fn add_unit<Z: TimeZone + Display>(start: DateTime<Utc>, tz: &Z, unit: &str, amount: i64) -> Result<DateTime<Utc>, String> {
    let neg = amount < 0;
    let mag = amount.unsigned_abs();
    let local = start.with_timezone(tz);
    match unit {
        "years" => {
            let months = mag.checked_mul(12).ok_or_else(|| "years × 12 overflowed".to_string())?;
            let months = u32::try_from(months).map_err(|_| "year amount too large for chrono".to_string())?;
            apply_months_local(local, tz, months, neg)
        }
        "months" => {
            let months = u32::try_from(mag).map_err(|_| "month amount too large for chrono".to_string())?;
            apply_months_local(local, tz, months, neg)
        }
        "weeks" => {
            let days = mag.checked_mul(7).ok_or_else(|| "weeks × 7 overflowed".to_string())?;
            apply_days_local(local, tz, days, neg)
        }
        "days" => apply_days_local(local, tz, mag, neg),
        "hours" => {
            let secs = (mag as i64).checked_mul(3600).ok_or_else(|| "hours × 3600 overflowed".to_string())?;
            apply_seconds(start, secs, neg)
        }
        "minutes" => {
            let secs = (mag as i64).checked_mul(60).ok_or_else(|| "minutes × 60 overflowed".to_string())?;
            apply_seconds(start, secs, neg)
        }
        "seconds" => apply_seconds(start, mag as i64, neg),
        "business_days" => {
            // Wall-clock-preserving like the rest of the calendar units —
            // walk dates in the local tz, then recombine with the original
            // local time.
            let date = local.date_naive();
            let signed = if neg { -(mag as i64) } else { mag as i64 };
            let new_date = add_business_days(date, signed)
                .ok_or_else(|| "business-day arithmetic overflowed".to_string())?;
            shifted_to_utc(new_date.and_time(local.time()), tz)
        }
        other => Err(format!("unknown unit `{other}`")),
    }
}

/// The instant a calendar shift lands on, from its local wall-clock time:
/// an hour the fall-back repeats resolves to its earlier occurrence, and
/// one the spring-forward skips is an error that says so. chrono's own
/// `DateTime::checked_add_*` give up on both, which surfaced as a
/// misleading "outside chrono's supported range".
fn shifted_to_utc<Z: TimeZone + Display>(naive: NaiveDateTime, tz: &Z) -> Result<DateTime<Utc>, String> {
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Ok(dt.with_timezone(&Utc)),
        LocalResult::Ambiguous(early, _) => Ok(early.with_timezone(&Utc)),
        LocalResult::None => Err(format!(
            "result lands on a DST gap in `{tz}` ({naive})"
        )),
    }
}

fn apply_months_local<Z: TimeZone + Display>(
    local: DateTime<Z>,
    tz: &Z,
    months: u32,
    neg: bool,
) -> Result<DateTime<Utc>, String> {
    let m = Months::new(months);
    let naive = local.naive_local();
    let out = if neg {
        naive.checked_sub_months(m)
    } else {
        naive.checked_add_months(m)
    };
    let shifted = out.ok_or_else(|| "result is outside chrono's supported range".to_string())?;
    shifted_to_utc(shifted, tz)
}

fn apply_days_local<Z: TimeZone + Display>(
    local: DateTime<Z>,
    tz: &Z,
    days: u64,
    neg: bool,
) -> Result<DateTime<Utc>, String> {
    let d = Days::new(days);
    let naive = local.naive_local();
    let out = if neg {
        naive.checked_sub_days(d)
    } else {
        naive.checked_add_days(d)
    };
    let shifted = out.ok_or_else(|| "result is outside chrono's supported range".to_string())?;
    shifted_to_utc(shifted, tz)
}

fn apply_seconds(start: DateTime<Utc>, secs: i64, neg: bool) -> Result<DateTime<Utc>, String> {
    let signed = if neg { -secs } else { secs };
    let dur = chrono::Duration::try_seconds(signed)
        .ok_or_else(|| "second amount overflowed chrono::Duration".to_string())?;
    start
        .checked_add_signed(dur)
        .ok_or_else(|| "result is outside chrono's supported range".to_string())
}

/// `from` and `to` each as an instant and the local wall clock then.
fn diff_unit(
    (from, from_local): (DateTime<Utc>, NaiveDateTime),
    (to, to_local): (DateTime<Utc>, NaiveDateTime),
    unit: &str,
) -> Result<i64, String> {
    // Calendar units have to be read in the caller's timezone: "how many
    // months apart" depends on which *local* date each instant lands on, and
    // the UTC date can sit a day either side of it. Reading the UTC fields
    // instead made e.g. a Fri→Mon `business_days` diff in America/New_York
    // answer 2 (UTC sees Sat→Tue) where the local answer is 1. Duration units
    // are frame-independent, so those keep using the UTC instants directly.
    //
    // Calendar units count whole periods elapsed on the local wall clock,
    // the inverse of `add`: what `add` would reach from `from` without
    // passing `to`. Subtracting the year/month fields instead counted
    // boundaries crossed (Dec 31 → Jan 1 was a year), and an absolute
    // day count came up an hour short of every day a spring-forward is in.
    let wall_clock = to_local - from_local;
    match unit {
        "years" => Ok(whole_months_between(from_local, to_local)? / 12),
        "months" => whole_months_between(from_local, to_local),
        "weeks" => Ok(wall_clock.num_weeks()),
        "days" => Ok(wall_clock.num_days()),
        "hours" => Ok(to.signed_duration_since(from).num_hours()),
        "minutes" => Ok(to.signed_duration_since(from).num_minutes()),
        "seconds" => Ok(to.signed_duration_since(from).num_seconds()),
        "business_days" => {
            let from_date = from_local.date();
            let to_date = to_local.date();
            // Mirror the magnitude cap `op_add` / `op_business_days_from`
            // enforce: `business_days_between` walks the span one day at a
            // time, so an uncapped diff between two far-apart (but individually
            // valid) dates would spin through millions of iterations. Reject an
            // over-cap span up front rather than walk it.
            let span = (to_date - from_date).num_days().unsigned_abs();
            if span > MAX_AMOUNT_ABS as u64 {
                return Err(format!(
                    "date span of {span} days exceeds cap of {MAX_AMOUNT_ABS}"
                ));
            }
            Ok(business_days_between(from_date, to_date))
        }
        other => Err(format!("unknown unit `{other}`")),
    }
}

/// Whole months from `from` to `to`: the most `add` can move `from` forward
/// without passing `to`, so a month counts once the same day of the month
/// comes round — or the last day of a month too short to have it (Jan 31 →
/// Feb 28 is one month). Negative when `to` is earlier, by the size of the
/// span the other way round.
fn whole_months_between(from: NaiveDateTime, to: NaiveDateTime) -> Result<i64, String> {
    if to < from {
        return whole_months_between(to, from).map(|n| -n);
    }
    let crossed = (to.year() as i64 - from.year() as i64) * 12 + to.month() as i64 - from.month() as i64;
    // `crossed` lands in `to`'s own month, so it's either right or one too
    // many — when that month's day and time haven't come round yet.
    let reached = u32::try_from(crossed)
        .ok()
        .and_then(|n| from.checked_add_months(Months::new(n)))
        .ok_or_else(|| "date span is outside chrono's supported range".to_string())?;
    Ok(if reached > to { crossed - 1 } else { crossed })
}

/// Add `n` business days (Mon–Fri) to `date`. Negative `n` walks backward.
/// Iterative because there's no fast closed-form once you respect the start
/// weekday — but capped by [`MAX_AMOUNT_ABS`] in the public ops.
fn add_business_days(mut date: NaiveDate, n: i64) -> Option<NaiveDate> {
    let step: i64 = if n >= 0 { 1 } else { -1 };
    let mut remaining = n.unsigned_abs();
    while remaining > 0 {
        date = if step > 0 {
            date.succ_opt()?
        } else {
            date.pred_opt()?
        };
        if !is_weekend(date.weekday()) {
            remaining -= 1;
        }
    }
    Some(date)
}

/// Count business days between two dates (sign preserved): the weekdays
/// after the earlier date up to and including the later one, negative when
/// `to` is the earlier. `from == to` is zero; same-week Mon→Fri is 4.
/// Swapping the ends only flips the sign — walking backward used to count
/// the days it walked *to*, so with a weekend at one end Sat→Mon was 1 but
/// Mon→Sat 0.
fn business_days_between(from: NaiveDate, to: NaiveDate) -> i64 {
    if to < from {
        return -business_days_between(to, from);
    }
    let mut cur = from;
    let mut count: i64 = 0;
    while cur != to {
        cur = match cur.succ_opt() {
            Some(d) => d,
            None => return count,
        };
        if !is_weekend(cur.weekday()) {
            count += 1;
        }
    }
    count
}

fn is_weekend(w: Weekday) -> bool {
    matches!(w, Weekday::Sat | Weekday::Sun)
}

fn weekday_name(w: Weekday) -> String {
    match w {
        Weekday::Mon => "Monday",
        Weekday::Tue => "Tuesday",
        Weekday::Wed => "Wednesday",
        Weekday::Thu => "Thursday",
        Weekday::Fri => "Friday",
        Weekday::Sat => "Saturday",
        Weekday::Sun => "Sunday",
    }
    .to_string()
}

fn string_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    match args.get(key).and_then(|v| v.as_str()) {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(format!("missing required `{key}` argument (string)")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Models call `now` with nothing else, and a small one repeats what it
    /// got: a routine answered with `2026-12-28T12:10:22.100776900+00:00` at
    /// ten past one in Warsaw.
    #[test]
    fn now_is_the_users_local_time_to_the_second() {
        let r = dispatch(&json!({"op": "now"}));
        assert!(!r.is_error, "{}", r.content_text);
        let now = NaiveDateTime::parse_from_str(&r.content_text, "%Y-%m-%d %H:%M:%S").unwrap();
        let since = (chrono::Local::now().naive_local() - now).num_seconds();
        assert!((0..60).contains(&since), "{} is {since} s ago", r.content_text);
        // The other operations read it back as the same moment.
        let diff = dispatch(&json!({
            "op": "diff", "unit": "seconds", "from": r.content_text, "to": Utc::now().to_rfc3339(),
        }));
        assert!((0..60).contains(&diff.content_text.parse::<i64>().unwrap()), "{}", diff.content_text);
        // The user's own zone by name is the same clock; another one says so.
        let r = dispatch(&json!({"op": "now", "timezone": local_tz().name()}));
        assert_eq!(r.content_text.len(), "2026-12-28 13:10:22".len(), "{}", r.content_text);
        let r = dispatch(&json!({"op": "now", "timezone": "Asia/Kathmandu"}));
        assert!(r.content_text.ends_with("+05:45"), "{}", r.content_text);
    }

    #[test]
    fn add_writes_an_offset_only_when_a_zone_was_named() {
        let mut args = json!({"op": "add", "input": "2026-07-04 22:30:00", "unit": "hours", "amount": 3});
        assert_eq!(dispatch(&args).content_text, "2026-07-05 01:30:00");
        args["timezone"] = json!("Asia/Kathmandu");
        assert_eq!(dispatch(&args).content_text, "2026-07-05T01:30:00+05:45");
    }

    #[test]
    fn weekday_is_correct_for_a_known_date() {
        // 2026-05-25 is a Monday in any sane calendar.
        let r = dispatch(&json!({"op": "weekday", "input": "2026-05-25"}));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "Monday");
    }

    /// With no `timezone`, an input's own offset decides its calendar date:
    /// 00:30 on Monday in Warsaw is still Sunday in UTC (B6-05).
    /// Counted in UTC, whose date is another one near midnight, these came
    /// out a day or a month off.
    #[test]
    fn add_and_diff_count_on_the_inputs_own_offset() {
        let add = |input: &str, unit: &str| {
            dispatch(&json!({"op": "add", "input": input, "unit": unit, "amount": 1})).content_text
        };
        assert_eq!(add("2026-01-31T00:30:00+01:00", "months"), "2026-02-28T00:30:00+01:00");
        assert_eq!(add("2026-05-29T21:00:00-04:00", "business_days"), "2026-06-01T21:00:00-04:00");
        assert_eq!(add("2026-05-29T21:00:00-04:00", "hours"), "2026-05-29T22:00:00-04:00");
        let diff = |from: &str, to: &str, unit: &str| {
            dispatch(&json!({"op": "diff", "from": from, "to": to, "unit": unit})).content_text
        };
        assert_eq!(diff("2026-05-29T21:00:00-04:00", "2026-06-01T21:00:00-04:00", "business_days"), "1");
        assert_eq!(diff("2026-01-31T00:30:00+01:00", "2026-02-28T00:30:00+01:00", "months"), "1");
        // The clocks changed in between: each on its own.
        assert_eq!(diff("2026-03-01T00:30:00+01:00", "2026-04-01T00:30:00+02:00", "days"), "31");
        assert_eq!(diff("2026-03-01T00:30:00+01:00", "2026-04-01T00:30:00+02:00", "hours"), "743");
        // A `timezone` still decides.
        let r = dispatch(&json!({"op": "add", "input": "2026-01-31T00:30:00+01:00", "unit": "months", "amount": 1, "timezone": "UTC"}));
        assert_eq!(r.content_text, "2026-02-28T23:30:00+00:00");
    }

    #[test]
    fn calendar_ops_read_the_inputs_own_offset() {
        let input = "2026-11-16T00:30:00+01:00";
        let run = |extra: Value| {
            let mut args = json!({ "input": input });
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            let r = dispatch(&args);
            assert!(!r.is_error, "{}", r.content_text);
            r.content_text
        };
        assert_eq!(run(json!({"op": "weekday"})), "Monday");
        assert_eq!(run(json!({"op": "format", "format": "%Y-%m-%d %H:%M %z"})), "2026-11-16 00:30 +0100");
        assert_eq!(run(json!({"op": "business_days_from", "amount": 1})), "2026-11-17");
        // A `timezone` still wins, and an input without an offset is read as it is.
        assert_eq!(run(json!({"op": "weekday", "timezone": "UTC"})), "Sunday");
        let r = dispatch(&json!({"op": "weekday", "input": "2026-11-16T00:30:00"}));
        assert_eq!(r.content_text, "Monday");
        // `%Z` keeps the zone's name when one is given.
        assert_eq!(run(json!({"op": "format", "format": "%Z", "timezone": "Europe/Warsaw"})), "CET");
    }

    #[test]
    fn business_days_skip_weekends() {
        // 2026-05-25 is Monday. +5 business days lands on the *following*
        // Monday (skip Sat/Sun), i.e. 2026-06-01.
        let r = dispatch(&json!({
            "op": "business_days_from",
            "input": "2026-05-25",
            "amount": 5,
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2026-06-01");
    }

    #[test]
    fn business_days_negative_walks_backward() {
        let r = dispatch(&json!({
            "op": "business_days_from",
            "input": "2026-05-25",
            "amount": -5,
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2026-05-18");
    }

    #[test]
    fn add_days_preserves_wall_clock_across_dst() {
        // Adding 1 day across a spring-forward in Europe/Warsaw keeps the
        // wall-clock time at 10:00 — the offset changes from +01:00 to
        // +02:00, so the absolute instant shifts by 23 hours, not 24.
        // This is the right behaviour for "schedule for tomorrow at the
        // same time of day"; for "exactly 24 hours from now", use hours.
        let r = dispatch(&json!({
            "op": "add",
            "input": "2026-03-28T10:00:00",
            "timezone": "Europe/Warsaw",
            "unit": "days",
            "amount": 1,
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2026-03-29T10:00:00+02:00");
    }

    #[test]
    fn add_hours_is_absolute_duration() {
        // Contrast with the previous test: `+24h` across a spring-forward
        // shifts the wall-clock by an extra hour because the absolute
        // duration is preserved, not the local time-of-day.
        let r = dispatch(&json!({
            "op": "add",
            "input": "2026-03-28T10:00:00",
            "timezone": "Europe/Warsaw",
            "unit": "hours",
            "amount": 24,
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2026-03-29T11:00:00+02:00");
    }

    #[test]
    fn diff_days_signed() {
        let r = dispatch(&json!({
            "op": "diff",
            "from": "2026-05-25",
            "to": "2026-05-30",
            "unit": "days",
        }));
        assert!(!r.is_error);
        assert_eq!(r.content_text, "5");
    }

    fn diff(from: &str, to: &str, unit: &str, tz: &str) -> String {
        let r = dispatch(&json!({ "op": "diff", "from": from, "to": to, "unit": unit, "timezone": tz }));
        assert!(!r.is_error, "{from} → {to} in {unit}: {}", r.content_text);
        r.content_text
    }

    /// Calendar diffs count whole periods elapsed, not boundaries crossed:
    /// someone born on 1990-12-31 is 35 on 2026-01-01, not 36.
    #[test]
    fn diff_years_and_months_count_whole_periods() {
        assert_eq!(diff("1990-12-31", "2026-01-01", "years", "UTC"), "35");
        assert_eq!(diff("1990-12-31", "2025-12-31", "years", "UTC"), "35");
        assert_eq!(diff("1990-12-31", "2025-12-30", "years", "UTC"), "34");
        assert_eq!(diff("2026-01-15", "2026-02-14", "months", "UTC"), "0");
        assert_eq!(diff("2026-01-15", "2026-02-15", "months", "UTC"), "1");
        assert_eq!(diff("2026-01-31", "2026-02-01", "months", "UTC"), "0");
        // The time of day counts too: the month isn't up until 10:00.
        assert_eq!(diff("2026-01-15T10:00:00", "2026-02-15T09:59:00", "months", "UTC"), "0");
        // Reversed spans are negative, with the same magnitude.
        assert_eq!(diff("2026-01-01", "1990-12-31", "years", "UTC"), "-35");
        assert_eq!(diff("2026-02-14", "2026-01-15", "months", "UTC"), "0");
    }

    /// The end-of-month convention matches `add`, which clamps Jan 31 + 1
    /// month to Feb 28: reaching the last day of a shorter month counts.
    #[test]
    fn diff_months_counts_a_short_months_last_day() {
        assert_eq!(diff("2026-01-31", "2026-02-28", "months", "UTC"), "1");
        assert_eq!(diff("2026-01-31", "2026-02-27", "months", "UTC"), "0");
        assert_eq!(diff("2026-01-31", "2026-03-30", "months", "UTC"), "1");
        assert_eq!(diff("2026-01-31", "2026-03-31", "months", "UTC"), "2");
        assert_eq!(diff("2028-02-29", "2029-02-28", "years", "UTC"), "1");
        let added = dispatch(&json!({ "op": "add", "input": "2026-01-31", "unit": "months", "amount": 1, "timezone": "UTC" }));
        assert_eq!(added.content_text, "2026-02-28T00:00:00+00:00");
    }

    /// `days` and `weeks` count wall-clock days in `timezone`, as `add`
    /// moves by them: a span holding the spring-forward has a 23-hour day
    /// in it, and an absolute count came up one short.
    #[test]
    fn diff_days_and_weeks_follow_the_wall_clock_across_dst() {
        assert_eq!(diff("2026-03-01", "2026-04-01", "days", "Europe/Warsaw"), "31");
        assert_eq!(diff("2026-03-02", "2026-03-30", "weeks", "Europe/Warsaw"), "4");
        assert_eq!(diff("2026-04-01", "2026-03-01", "days", "Europe/Warsaw"), "-31");
        // Less than a whole day of wall-clock time is still zero days.
        assert_eq!(diff("2026-05-25T10:00:00", "2026-05-26T09:00:00", "days", "UTC"), "0");
        // Hours stay absolute: that March has one hour fewer.
        assert_eq!(diff("2026-03-01", "2026-04-01", "hours", "Europe/Warsaw"), "743");
    }

    /// From a day whose midnight the clocks skipped, which starts at 01:00,
    /// every whole day and month came out one short.
    #[test]
    fn diff_counts_from_a_date_without_a_midnight() {
        assert_eq!(diff("2026-04-24", "2026-04-25", "days", "Africa/Cairo"), "1");
        assert_eq!(diff("2026-04-24", "2026-05-24", "days", "Africa/Cairo"), "30");
        assert_eq!(diff("2026-04-24", "2026-05-24", "months", "Africa/Cairo"), "1");
        assert_eq!(diff("2026-09-06", "2026-09-07", "days", "America/Santiago"), "1");
        assert_eq!(diff("2018-11-04", "2018-12-04", "months", "America/Sao_Paulo"), "1");
        // The day itself is an hour short, and a time given counts as given.
        assert_eq!(diff("2026-04-24", "2026-04-25", "hours", "Africa/Cairo"), "23");
        assert_eq!(diff("2026-04-24T01:00:00", "2026-04-25", "days", "Africa/Cairo"), "0");
    }

    #[test]
    fn diff_business_days_uses_the_requested_timezone() {
        // Fri 21:00 EDT → Mon 21:00 EDT is one business day apart. Both
        // instants land on the *next* UTC day (EDT is UTC-4), so reading the
        // UTC calendar instead saw Sat → Tue and answered 2.
        let r = dispatch(&json!({
            "op": "diff",
            "from": "2026-05-29T21:00:00",
            "to": "2026-06-01T21:00:00",
            "timezone": "America/New_York",
            "unit": "business_days",
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "1");
    }

    #[test]
    fn diff_months_uses_the_requested_timezone() {
        // 20:00 on Jan 31 in New York is already Feb 1 in UTC, and the
        // clocks spring forward before Mar 31: read in UTC, the two-month
        // mark fell at 21:00 local and this span came out as one month.
        let r = dispatch(&json!({
            "op": "diff",
            "from": "2026-01-31T20:00:00-05:00",
            "to": "2026-03-31T20:30:00-04:00",
            "timezone": "America/New_York",
            "unit": "months",
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2");
    }

    /// A calendar add that lands in the hour the fall-back repeats takes its
    /// earlier occurrence, as the business-day path did; one that lands in
    /// the skipped spring-forward hour says so. chrono's own `checked_add_*`
    /// refused both as "outside chrono's supported range".
    #[test]
    fn calendar_adds_resolve_dst_ambiguity_and_name_the_gap() {
        for (input, unit) in [("2026-09-25T02:30:00", "months"), ("2026-10-24T02:30:00", "days")] {
            let r = dispatch(&json!({
                "op": "add", "input": input, "timezone": "Europe/Warsaw", "unit": unit, "amount": 1,
            }));
            assert!(!r.is_error, "{unit}: {}", r.content_text);
            assert_eq!(r.content_text, "2026-10-25T02:30:00+02:00", "{unit}");
        }
        for (input, unit) in [("2025-03-29T02:30:00", "years"), ("2026-03-22T02:30:00", "weeks")] {
            let r = dispatch(&json!({
                "op": "add", "input": input, "timezone": "Europe/Warsaw", "unit": unit, "amount": 1,
            }));
            assert!(r.is_error, "{unit}: {}", r.content_text);
            assert!(r.content_text.contains("DST gap"), "{unit}: {}", r.content_text);
        }
    }

    #[test]
    fn add_accepts_float_shaped_integers() {
        // Models routinely emit `5.0` where the schema says integer; that
        // used to be reported as a missing argument.
        let r = dispatch(&json!({
            "op": "add",
            "input": "2026-05-25T00:00:00Z",
            "unit": "days",
            "amount": 5.0,
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.starts_with("2026-05-30"), "got: {}", r.content_text);
    }

    #[test]
    fn tz_convert_keeps_instant() {
        // 2026-07-04T12:00:00Z is 08:00 EDT (UTC-4).
        let r = dispatch(&json!({
            "op": "tz_convert",
            "input": "2026-07-04T12:00:00Z",
            "timezone": "America/New_York",
        }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.starts_with("2026-07-04T08:00:00-04:00"), "got: {}", r.content_text);
    }

    /// An offset-less input is read in `source_timezone` — the user's without
    /// one, never the target `timezone` — and an explicit offset wins over it.
    #[test]
    fn tz_convert_reads_a_naive_input_in_the_source_timezone() {
        let convert = |args: Value| {
            let r = dispatch(&args);
            assert!(!r.is_error, "{}", r.content_text);
            r.content_text
        };
        assert_eq!(
            convert(json!({
                "op": "tz_convert", "input": "2026-07-04T09:00:00",
                "source_timezone": "Europe/Warsaw", "timezone": "America/New_York",
            })),
            "2026-07-04T03:00:00-04:00"
        );
        assert_eq!(
            convert(json!({ "op": "tz_convert", "input": "2026-07-04T09:00:00", "timezone": "America/New_York" })),
            convert(json!({
                "op": "tz_convert", "input": "2026-07-04T09:00:00",
                "source_timezone": local_tz().name(), "timezone": "America/New_York",
            }))
        );
        assert_eq!(
            convert(json!({
                "op": "tz_convert", "input": "2026-07-04T09:00:00Z",
                "source_timezone": "Europe/Warsaw", "timezone": "America/New_York",
            })),
            "2026-07-04T05:00:00-04:00"
        );
        let bad = dispatch(&json!({
            "op": "tz_convert", "input": "2026-07-04T09:00:00",
            "source_timezone": "Middle/Earth", "timezone": "UTC",
        }));
        assert!(bad.is_error && bad.content_text.contains("unknown timezone"), "{}", bad.content_text);
    }

    #[test]
    fn unknown_op_is_an_error() {
        let r = dispatch(&json!({"op": "teleport"}));
        assert!(r.is_error);
        assert!(r.content_text.contains("unknown op"));
    }

    #[test]
    fn unknown_timezone_is_an_error() {
        let r = dispatch(&json!({"op": "now", "timezone": "Middle/Earth"}));
        assert!(r.is_error);
        assert!(r.content_text.contains("unknown timezone"));
    }

    #[test]
    fn add_rejects_i64_min_amount() {
        // Regression: `amount.unsigned_abs() as i64` wraps `i64::MIN` to
        // `i64::MIN` (negative), which would slip past the cap. The unsigned
        // comparison guards against it.
        let r = dispatch(&json!({
            "op": "add",
            "input": "2026-05-25",
            "unit": "business_days",
            "amount": i64::MIN,
        }));
        assert!(r.is_error, "got: {}", r.content_text);
        assert!(r.content_text.contains("exceeds cap"), "got: {}", r.content_text);
    }

    #[test]
    fn business_days_from_rejects_i64_min_amount() {
        let r = dispatch(&json!({
            "op": "business_days_from",
            "input": "2026-05-25",
            "amount": i64::MIN,
        }));
        assert!(r.is_error, "got: {}", r.content_text);
        assert!(r.content_text.contains("exceeds cap"), "got: {}", r.content_text);
    }

    #[test]
    fn diff_business_days_rejects_over_cap_span() {
        // `business_days_between` walks the span one day at a time, so the
        // `diff` arm must refuse an over-cap span up front instead of walking
        // it. Years beyond 9999 need an explicit sign for chrono's `%Y` —
        // these two parse fine and sit ~190M days apart, over the 100M cap.
        let r = dispatch(&json!({
            "op": "diff",
            "from": "-260000-01-01",
            "to": "+260000-01-01",
            "unit": "business_days",
        }));
        assert!(r.is_error, "got: {}", r.content_text);
        assert!(r.content_text.contains("exceeds cap"), "got: {}", r.content_text);
    }

    #[test]
    fn business_days_between_same_week() {
        // Monday → Friday is 4 business days apart.
        assert_eq!(
            business_days_between(
                NaiveDate::from_ymd_opt(2026, 5, 25).unwrap(),
                NaiveDate::from_ymd_opt(2026, 5, 29).unwrap(),
            ),
            4
        );
    }

    /// Reversing a span only flips the sign, a weekend end included.
    #[test]
    fn business_days_diff_is_antisymmetric() {
        // 2026-05-30 is a Saturday, 2026-06-01 the Monday after it.
        for (from, to, want) in [
            ("2026-05-30", "2026-06-01", "1"),
            ("2026-06-01", "2026-05-30", "-1"),
            ("2026-05-29", "2026-05-31", "0"),
            ("2026-05-31", "2026-05-29", "0"),
            ("2026-05-25", "2026-06-06", "9"),
            ("2026-06-06", "2026-05-25", "-9"),
        ] {
            assert_eq!(diff(from, to, "business_days", "UTC"), want, "{from} → {to}");
        }
    }

    /// Egypt springs forward at midnight, so 2026-04-24 has no 00:00 in
    /// Cairo: a bare date there is the first minute it does have.
    #[test]
    fn a_date_starts_after_a_midnight_dst_gap() {
        let r = dispatch(&json!({ "op": "parse", "input": "2026-04-24", "timezone": "Africa/Cairo" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(r.content_text, "2026-04-24T01:00:00+03:00");
        let r = dispatch(&json!({ "op": "weekday", "input": "2026-04-24", "timezone": "Africa/Cairo" }));
        assert_eq!(r.content_text, "Friday");
        // An ordinary midnight is still midnight.
        let r = dispatch(&json!({ "op": "parse", "input": "2026-04-23", "timezone": "Africa/Cairo" }));
        assert_eq!(r.content_text, "2026-04-23T00:00:00+02:00");
        // Samoa skipped 2011-12-30 outright when it crossed the date line.
        let r = dispatch(&json!({ "op": "parse", "input": "2011-12-30", "timezone": "Pacific/Apia" }));
        assert!(r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("skipped the whole day"), "{}", r.content_text);
    }
}
