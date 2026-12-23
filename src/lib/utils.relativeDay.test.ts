// The chat list's groups counted back in 24-hour steps, so after a clock
// change a chat from just past midnight fell in the group before its own.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relativeDay } from "./utils";

describe("relativeDay across a clock change", () => {
  const zone = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "Europe/Warsaw";
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("goes by calendar days when the clocks went back (a 25-hour day)", () => {
    vi.setSystemTime(new Date(2026, 9, 26, 12));
    expect(relativeDay(new Date(2026, 9, 25, 0, 30).getTime())).toBe("yesterday");
    expect(relativeDay(new Date(2026, 9, 19, 0, 30).getTime())).toBe("week");
    expect(relativeDay(new Date(2026, 9, 18, 23, 30).getTime())).toBe("older");
  });

  it("goes by calendar days when the clocks went forward (a 23-hour day)", () => {
    vi.setSystemTime(new Date(2026, 2, 30, 12));
    expect(relativeDay(new Date(2026, 2, 28, 23, 30).getTime())).toBe("week");
    expect(relativeDay(new Date(2026, 2, 22, 23, 30).getTime())).toBe("older");
  });
});
