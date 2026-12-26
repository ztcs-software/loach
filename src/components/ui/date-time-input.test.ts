// The days a month's page shows: always six weeks from a Monday, so the page
// keeps its height and the weekday headings stay over the right days.

import { describe, expect, it } from "vitest";
import { monthDays } from "./date-time-input";

const page = (year: number, month: number) => {
  const days = monthDays(year, month).map((d) => `${d.getMonth() + 1}/${d.getDate()}`);
  return { first: days[0], last: days[41], count: days.length };
};

describe("monthDays", () => {
  it("starts on the Monday before a month that begins midweek", () => {
    expect(page(2026, 11)).toEqual({ first: "11/30", last: "1/10", count: 42 });
  });

  it("starts on the 1st when that's a Monday, and six days back when it's a Sunday", () => {
    expect(page(2027, 1).first).toBe("2/1");
    expect(page(2026, 10).first).toBe("10/26");
  });

  it("has every day once across a clock change", () => {
    const days = monthDays(2027, 2).map((d) => d.toDateString());
    expect(new Set(days).size).toBe(42);
  });
});
