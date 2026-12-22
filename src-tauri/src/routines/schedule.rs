//! When a routine runs: its schedule, and the next time it comes due.
//!
//! Times are local wall-clock times ("08:00 on weekdays"), turned into an
//! instant in whatever time zone the machine is in when the next run is
//! worked out, so a routine keeps its local time across a daylight-saving
//! switch or a trip. Everything here is generic over [`TimeZone`]: the app
//! passes `chrono::Local`, the tests a fixed IANA zone.

use chrono::{DateTime, Datelike, Duration, NaiveDateTime, NaiveTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};

/// Shortest gap an `interval` schedule may have.
pub const MIN_INTERVAL_MINUTES: u32 = 15;
/// Longest gap an `interval` schedule may have.
pub const MAX_INTERVAL_MINUTES: u32 = 24 * 60;
/// Most times of day one `times` schedule may list.
pub const MAX_TIMES: usize = 12;

/// How far past a time that falls in a daylight-saving gap the first valid
/// instant is looked for. Real gaps are an hour, a few historical ones two.
const GAP_SEARCH_MINUTES: i64 = 4 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Schedule {
    /// Only when the user presses Run now.
    Manual,
    /// Once, at this local date and time (`"2026-12-24T09:00"`).
    Once {
        #[serde(with = "local_minute")]
        at: NaiveDateTime,
    },
    /// At each of `times` (`"08:00"`) on each of `days` (ISO weekdays,
    /// Monday 1 to Sunday 7; empty means every day).
    Times {
        #[serde(with = "hhmm_list")]
        times: Vec<NaiveTime>,
        #[serde(default)]
        days: Vec<u8>,
    },
    /// Every `minutes`, counted from when the routine was created.
    Interval { minutes: u32 },
}

impl Schedule {
    /// The schedule in its canonical form (times and days sorted, repeats
    /// dropped), or why it can't be used.
    pub fn normalized(&self) -> Result<Schedule, String> {
        match self {
            Schedule::Manual | Schedule::Once { .. } => Ok(self.clone()),
            Schedule::Times { times, days } => {
                let mut times = times.clone();
                times.sort();
                times.dedup();
                if times.is_empty() {
                    return Err("Pick at least one time of day.".into());
                }
                if times.len() > MAX_TIMES {
                    return Err(format!("A routine can run at most {MAX_TIMES} times a day."));
                }
                let mut days = days.clone();
                days.sort();
                days.dedup();
                if days.iter().any(|d| !(1..=7).contains(d)) {
                    return Err("Days must be 1 (Monday) to 7 (Sunday).".into());
                }
                // All seven is the same as every day.
                if days.len() == 7 {
                    days.clear();
                }
                Ok(Schedule::Times { times, days })
            }
            Schedule::Interval { minutes } => {
                if (MIN_INTERVAL_MINUTES..=MAX_INTERVAL_MINUTES).contains(minutes) {
                    Ok(self.clone())
                } else {
                    Err(format!(
                        "Pick an interval from {MIN_INTERVAL_MINUTES} minutes to {} hours.",
                        MAX_INTERVAL_MINUTES / 60
                    ))
                }
            }
        }
    }

    /// The first time this schedule comes due strictly after `after`, or
    /// `None` when it never will again. `anchor` is what an `interval`
    /// counts from: the routine's creation.
    pub fn next_after<Tz: TimeZone>(&self, after: DateTime<Utc>, anchor: DateTime<Utc>, tz: &Tz) -> Option<DateTime<Utc>> {
        match self {
            Schedule::Manual => None,
            Schedule::Once { at } => resolve(tz, *at).filter(|t| *t > after),
            Schedule::Interval { minutes } => {
                let step = Duration::minutes(i64::from(*minutes));
                // Runs are anchor + k·step for k ≥ 1: none at the moment the
                // routine is created.
                let elapsed = (after - anchor).num_milliseconds();
                let k = if elapsed < 0 { 1 } else { elapsed / step.num_milliseconds() + 1 };
                Some(anchor + step * i32::try_from(k).ok()?)
            }
            Schedule::Times { times, days } => {
                let first_day = after.with_timezone(tz).date_naive();
                // Eight days reach the same weekday a week on, and one more
                // for a time that the zone's offset pushed past midnight.
                (0..=8)
                    .filter_map(|d| first_day.checked_add_signed(Duration::days(d)))
                    .filter(|date| days.is_empty() || days.contains(&(date.weekday().number_from_monday() as u8)))
                    .flat_map(|date| times.iter().filter_map(move |t| resolve(tz, date.and_time(*t))))
                    .filter(|t| *t > after)
                    .min()
            }
        }
    }

    /// How many times the schedule comes due in `(after, until]`, counting
    /// at most `cap`, and the last of those it counted.
    pub fn occurrences<Tz: TimeZone>(
        &self,
        after: DateTime<Utc>,
        until: DateTime<Utc>,
        anchor: DateTime<Utc>,
        tz: &Tz,
        cap: u32,
    ) -> (u32, Option<DateTime<Utc>>) {
        let (mut count, mut last, mut cursor) = (0, None, after);
        while count < cap {
            match self.next_after(cursor, anchor, tz) {
                Some(t) if t <= until => {
                    count += 1;
                    last = Some(t);
                    cursor = t;
                }
                _ => break,
            }
        }
        (count, last)
    }
}

/// The instant a local date and time names in `tz`. An ambiguous one (the
/// hour repeated when clocks go back) is its earlier instant; one that
/// doesn't exist (skipped when clocks go forward) is the first valid instant
/// after it.
fn resolve<Tz: TimeZone>(tz: &Tz, local: NaiveDateTime) -> Option<DateTime<Utc>> {
    (0..=GAP_SEARCH_MINUTES)
        .find_map(|m| tz.from_local_datetime(&(local + Duration::minutes(m))).earliest())
        .map(|t| t.with_timezone(&Utc))
}

/// `NaiveDateTime` as `"YYYY-MM-DDTHH:MM"`, the value of an HTML
/// `datetime-local` input.
mod local_minute {
    use chrono::NaiveDateTime;
    use serde::{Deserialize, Deserializer, Serializer};

    const FORMAT: &str = "%Y-%m-%dT%H:%M";

    pub fn serialize<S: Serializer>(value: &NaiveDateTime, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&value.format(FORMAT).to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<NaiveDateTime, D::Error> {
        let raw = String::deserialize(d)?;
        NaiveDateTime::parse_from_str(&raw, FORMAT).map_err(serde::de::Error::custom)
    }
}

/// `Vec<NaiveTime>` as `["HH:MM", …]`, the value of HTML `time` inputs.
mod hhmm_list {
    use chrono::NaiveTime;
    use serde::{Deserialize, Deserializer, Serializer};

    const FORMAT: &str = "%H:%M";

    pub fn serialize<S: Serializer>(value: &[NaiveTime], s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(value.iter().map(|t| t.format(FORMAT).to_string()))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<NaiveTime>, D::Error> {
        Vec::<String>::deserialize(d)?
            .iter()
            .map(|raw| NaiveTime::parse_from_str(raw, FORMAT).map_err(serde::de::Error::custom))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::{America::New_York, Europe::Warsaw};

    /// `local` (`"YYYY-MM-DD HH:MM"`) in Warsaw, as UTC.
    fn waw(local: &str) -> DateTime<Utc> {
        let ndt = NaiveDateTime::parse_from_str(local, "%Y-%m-%d %H:%M").unwrap();
        Warsaw.from_local_datetime(&ndt).earliest().unwrap().with_timezone(&Utc)
    }

    fn utc(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    fn times(list: &[&str], days: &[u8]) -> Schedule {
        serde_json::from_value(serde_json::json!({ "kind": "times", "times": list, "days": days })).unwrap()
    }

    fn next(s: &Schedule, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        s.next_after(after, waw("2026-01-01 00:00"), &Warsaw)
    }

    #[test]
    fn a_daily_time_comes_due_later_that_day_then_the_next_day() {
        let daily = times(&["08:00"], &[]);
        assert_eq!(next(&daily, waw("2026-12-21 07:00")), Some(waw("2026-12-21 08:00")));
        // Exactly at the time is not "after" it.
        assert_eq!(next(&daily, waw("2026-12-21 08:00")), Some(waw("2026-12-22 08:00")));
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        let weekdays = times(&["08:00"], &[1, 2, 3, 4, 5]);
        // Friday 18 December 2026, after the run: next is Monday.
        assert_eq!(next(&weekdays, waw("2026-12-18 09:00")), Some(waw("2026-12-21 08:00")));
    }

    #[test]
    fn several_times_a_day_take_the_next_one() {
        let twice = times(&["18:00", "08:00"], &[]);
        assert_eq!(next(&twice, waw("2026-12-21 12:00")), Some(waw("2026-12-21 18:00")));
        assert_eq!(next(&twice, waw("2026-12-21 19:00")), Some(waw("2026-12-22 08:00")));
    }

    #[test]
    fn weekly_runs_on_its_day_a_week_on() {
        let fridays = times(&["17:00"], &[5]);
        assert_eq!(next(&fridays, waw("2026-12-18 17:00")), Some(waw("2026-12-25 17:00")));
    }

    #[test]
    fn an_interval_counts_from_its_anchor_and_never_fires_at_it() {
        let six_hours = Schedule::Interval { minutes: 360 };
        let anchor = waw("2026-12-21 10:00");
        let n = |after| six_hours.next_after(after, anchor, &Warsaw);
        assert_eq!(n(anchor), Some(waw("2026-12-21 16:00")));
        assert_eq!(n(waw("2026-12-21 15:59")), Some(waw("2026-12-21 16:00")));
        assert_eq!(n(waw("2026-12-21 16:00")), Some(waw("2026-12-21 22:00")));
        assert_eq!(n(waw("2026-12-21 09:00")), Some(waw("2026-12-21 16:00")));
    }

    #[test]
    fn once_is_due_until_its_time_has_passed() {
        let once: Schedule = serde_json::from_value(serde_json::json!({ "kind": "once", "at": "2026-12-24T09:00" })).unwrap();
        assert_eq!(next(&once, waw("2026-12-21 10:00")), Some(waw("2026-12-24 09:00")));
        assert_eq!(next(&once, waw("2026-12-24 09:00")), None);
        assert_eq!(next(&Schedule::Manual, waw("2026-12-21 10:00")), None);
    }

    #[test]
    fn a_time_skipped_by_spring_forward_runs_when_the_clocks_resume() {
        // 29 March 2026, Warsaw: 02:00 CET jumps to 03:00 CEST.
        let s = times(&["02:30"], &[]);
        assert_eq!(next(&s, utc("2026-03-28T23:00:00Z")), Some(utc("2026-03-29T01:00:00Z")));
        // The day after is a normal 02:30 CEST.
        assert_eq!(next(&s, utc("2026-03-29T01:00:00Z")), Some(utc("2026-03-30T00:30:00Z")));
    }

    #[test]
    fn a_time_repeated_by_fall_back_runs_once_at_its_first_instant() {
        // 25 October 2026, Warsaw: 03:00 CEST goes back to 02:00 CET, so
        // 02:30 happens at 00:30Z and again at 01:30Z.
        let s = times(&["02:30"], &[]);
        assert_eq!(next(&s, utc("2026-10-24T23:00:00Z")), Some(utc("2026-10-25T00:30:00Z")));
        // Not again at 01:30Z: the next run is the following day.
        assert_eq!(next(&s, utc("2026-10-25T00:30:00Z")), Some(utc("2026-10-26T01:30:00Z")));
    }

    #[test]
    fn the_same_schedule_follows_the_zone_it_is_worked_out_in() {
        let s = times(&["08:00"], &[]);
        let after = utc("2026-12-21T00:00:00Z");
        let anchor = after;
        assert_eq!(s.next_after(after, anchor, &Warsaw), Some(utc("2026-12-21T07:00:00Z")));
        assert_eq!(s.next_after(after, anchor, &New_York), Some(utc("2026-12-21T13:00:00Z")));
    }

    #[test]
    fn occurrences_counts_up_to_the_cap_and_keeps_the_last() {
        let hourly = Schedule::Interval { minutes: 60 };
        let anchor = waw("2026-12-21 00:00");
        let (count, last) = hourly.occurrences(waw("2026-12-21 00:30"), waw("2026-12-21 05:10"), anchor, &Warsaw, 100);
        assert_eq!((count, last), (5, Some(waw("2026-12-21 05:00"))));
        let (count, last) = hourly.occurrences(waw("2026-12-21 00:30"), waw("2026-12-21 05:10"), anchor, &Warsaw, 2);
        assert_eq!((count, last), (2, Some(waw("2026-12-21 02:00"))));
    }

    #[test]
    fn normalized_sorts_and_rejects_what_cant_run() {
        assert_eq!(times(&["18:00", "08:00", "08:00"], &[5, 1, 1]).normalized(), Ok(times(&["08:00", "18:00"], &[1, 5])));
        assert_eq!(times(&["08:00"], &[1, 2, 3, 4, 5, 6, 7]).normalized(), Ok(times(&["08:00"], &[])));
        assert!(times(&[], &[]).normalized().is_err());
        assert!(times(&["08:00"], &[8]).normalized().is_err());
        assert!(times(&["00:00", "01:00", "02:00", "03:00", "04:00", "05:00", "06:00", "07:00", "08:00", "09:00", "10:00", "11:00", "12:00"], &[]).normalized().is_err());
        assert!(Schedule::Interval { minutes: 10 }.normalized().is_err());
        assert!(Schedule::Interval { minutes: 15 }.normalized().is_ok());
        assert!(Schedule::Interval { minutes: 24 * 60 + 1 }.normalized().is_err());
    }

    #[test]
    fn schedules_round_trip_through_json() {
        for s in [
            Schedule::Manual,
            times(&["08:00", "18:30"], &[1, 5]),
            Schedule::Interval { minutes: 90 },
            serde_json::from_value(serde_json::json!({ "kind": "once", "at": "2026-12-24T09:00" })).unwrap(),
        ] {
            let json = serde_json::to_string(&s).unwrap();
            assert_eq!(serde_json::from_str::<Schedule>(&json).unwrap(), s, "{json}");
        }
        assert_eq!(
            serde_json::to_value(times(&["08:00"], &[1])).unwrap(),
            serde_json::json!({ "kind": "times", "times": ["08:00"], "days": [1] })
        );
        assert!(serde_json::from_str::<Schedule>(r#"{"kind":"times","times":["8 o'clock"]}"#).is_err());
    }
}
