// The step the number fields' own up/down buttons and arrow keys take, in
// place of the browser's spinner: it has to land on the step grid without
// float drift, and never leave min–max (a negative context length could be
// spun in before).

import { describe, expect, it } from "vitest";
import { stepValue } from "./number-input";

describe("stepValue", () => {
  it("steps decimals without float drift", () => {
    expect(stepValue("0.1", 1, 0.05)).toBe("0.15");
    expect(stepValue("0.3", 1, 0.05)).toBe("0.35");
    expect(stepValue("0.3", -1, 0.05)).toBe("0.25");
  });

  it("snaps a value off the grid to the next step in that direction", () => {
    expect(stepValue("3000", 1, 1024)).toBe("3072");
    expect(stepValue("3000", -1, 1024)).toBe("2048");
  });

  it("starts an empty field from 0", () => {
    expect(stepValue("", 1, 1024, 256, 1_048_576)).toBe("1024");
    expect(stepValue("", 1, 0.05, 0, 2)).toBe("0.05");
  });

  it("stays within min and max", () => {
    expect(stepValue("", -1, 1024, 256)).toBe("256");
    expect(stepValue("0", -1, 0.05, 0)).toBe("0");
    expect(stepValue("-3072", 1, 1024, 256)).toBe("256");
    expect(stepValue("2", 1, 0.05, 0, 2)).toBe("2");
  });

  it("goes below zero when nothing stops it", () => {
    expect(stepValue("0", -1, 8)).toBe("-8");
  });
});
