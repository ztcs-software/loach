import type { RoutineSchedule } from "@/types";

// How a routine's schedule and next run read on the Routines page. English
// names on purpose, not the locale's: the rest of the app's text is English,
// and "Mon 21 Dec" matches the run chats' titles the backend writes.

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAYS_PLURAL = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "a, b and c". */
function listOf(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `date` in local time as "Thu 24 Dec at 09:00". */
function dayAndTime(date: Date): string {
  const weekday = WEEKDAYS[(date.getDay() + 6) % 7];
  return `${weekday} ${date.getDate()} ${MONTHS[date.getMonth()]} at ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A `once` schedule's `"YYYY-MM-DDTHH:MM"` as a local date. */
function localDateTime(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

/** The days a `times` schedule runs on: "Every day", "Weekdays",
 *  "Fridays", "Mon, Wed and Fri". */
function daysText(days: number[]): string {
  const set = [...new Set(days)].filter((d) => d >= 1 && d <= 7).sort();
  const key = set.join("");
  if (set.length === 0 || set.length === 7) return "Every day";
  if (key === "12345") return "Weekdays";
  if (key === "67") return "Weekends";
  if (set.length === 1) return WEEKDAYS_PLURAL[set[0] - 1];
  return listOf(set.map((d) => WEEKDAYS[d - 1]));
}

/** A schedule in a few words: "Weekdays at 08:00", "Every day at 08:00
 *  and 18:00", "Every 6 hours", "Once, Thu 24 Dec at 09:00". */
export function scheduleText(schedule: RoutineSchedule): string {
  switch (schedule.kind) {
    case "manual":
      return "Only when run by hand";
    case "once": {
      const at = localDateTime(schedule.at);
      return at ? `Once, ${dayAndTime(at)}` : "Once";
    }
    case "times":
      return `${daysText(schedule.days)} at ${listOf([...schedule.times].sort())}`;
    case "interval": {
      const { minutes } = schedule;
      if (minutes % 60 !== 0) return `Every ${minutes} minutes`;
      const hours = minutes / 60;
      return hours === 1 ? "Every hour" : `Every ${hours} hours`;
    }
  }
}

/** When a routine runs next, from `now`: "In 12 min", "In 2 h 13 min",
 *  "Thu 24 Dec at 09:00"; "Not scheduled" without a next run. */
export function nextRunText(nextRunAt: number | null, now: number): string {
  if (nextRunAt === null) return "Not scheduled";
  const minutes = Math.ceil((nextRunAt - now) / 60_000);
  if (minutes <= 0) return "Due now";
  if (minutes < 60) return `In ${minutes} min`;
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? `In ${h} h` : `In ${h} h ${m} min`;
  }
  return dayAndTime(new Date(nextRunAt));
}

/** How long a run took: "42 s", "14 min 2 s", "1 h 5 min". */
export function runLengthText(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/** When a run happened, from `now`: "Today, 08:00", "Yesterday, 18:30",
 *  "Mon 21 Dec, 08:00". */
export function runTimeText(at: number, now: number): string {
  const date = new Date(at);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(date)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${WEEKDAYS[(date.getDay() + 6) % 7]} ${date.getDate()} ${MONTHS[date.getMonth()]}, ${time}`;
}
