import { describe, it, expect } from "vitest";
import { nextRunText, runLengthText, runTimeText, scheduleText } from "./routines";

describe("scheduleText", () => {
  it("names the days and times of a times schedule", () => {
    expect(scheduleText({ kind: "times", times: ["08:00"], days: [] })).toBe("Every day at 08:00");
    expect(scheduleText({ kind: "times", times: ["08:00"], days: [1, 2, 3, 4, 5] })).toBe("Weekdays at 08:00");
    expect(scheduleText({ kind: "times", times: ["10:00"], days: [7, 6] })).toBe("Weekends at 10:00");
    expect(scheduleText({ kind: "times", times: ["17:00"], days: [5] })).toBe("Fridays at 17:00");
    expect(scheduleText({ kind: "times", times: ["18:00", "08:00"], days: [1, 3, 5] })).toBe(
      "Mon, Wed and Fri at 08:00 and 18:00",
    );
    expect(scheduleText({ kind: "times", times: ["08:00"], days: [1, 2, 3, 4, 5, 6, 7] })).toBe("Every day at 08:00");
  });

  it("reads intervals in hours where it can", () => {
    expect(scheduleText({ kind: "interval", minutes: 60 })).toBe("Every hour");
    expect(scheduleText({ kind: "interval", minutes: 360 })).toBe("Every 6 hours");
    expect(scheduleText({ kind: "interval", minutes: 15 })).toBe("Every 15 minutes");
    expect(scheduleText({ kind: "interval", minutes: 90 })).toBe("Every 90 minutes");
  });

  it("covers one-offs and manual routines", () => {
    expect(scheduleText({ kind: "once", at: "2026-12-24T09:00" })).toBe("Once, Thu 24 Dec at 09:00");
    expect(scheduleText({ kind: "manual" })).toBe("Only when run by hand");
  });
});

describe("nextRunText", () => {
  const now = new Date(2026, 11, 21, 7, 0).getTime();
  const at = (h: number, m: number, day = 21) => new Date(2026, 11, day, h, m).getTime();

  it("counts down within the day", () => {
    expect(nextRunText(at(7, 12), now)).toBe("In 12 min");
    expect(nextRunText(at(7, 0, 21) + 20_000, now)).toBe("In 1 min");
    expect(nextRunText(at(9, 13), now)).toBe("In 2 h 13 min");
    expect(nextRunText(at(10, 0), now)).toBe("In 3 h");
  });

  it("names the day further out, and says when there's none", () => {
    expect(nextRunText(at(9, 0, 24), now)).toBe("Thu 24 Dec at 09:00");
    expect(nextRunText(now - 1, now)).toBe("Due now");
    expect(nextRunText(null, now)).toBe("Not scheduled");
  });
});

describe("runLengthText", () => {
  it("counts in minutes and hours once a run is that long", () => {
    expect(runLengthText(120)).toBe("1 s");
    expect(runLengthText(42_300)).toBe("42 s");
    expect(runLengthText(59_700)).toBe("1 min");
    expect(runLengthText(842_000)).toBe("14 min 2 s");
    expect(runLengthText(3_600_000)).toBe("1 h");
    expect(runLengthText(3_930_000)).toBe("1 h 5 min");
  });
});

describe("runTimeText", () => {
  const now = new Date(2026, 11, 21, 12, 0).getTime();
  it("says today and yesterday, else the date", () => {
    expect(runTimeText(new Date(2026, 11, 21, 8, 5).getTime(), now)).toBe("Today, 08:05");
    expect(runTimeText(new Date(2026, 11, 20, 18, 30).getTime(), now)).toBe("Yesterday, 18:30");
    expect(runTimeText(new Date(2026, 11, 14, 9, 0).getTime(), now)).toBe("Mon 14 Dec, 09:00");
  });
});
