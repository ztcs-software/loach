import { describe, expect, it } from "vitest";
import { greetsByName, timeGreeting } from "./greeting";

describe("timeGreeting", () => {
  it.each([
    [0, "Good evening"],
    [4, "Good evening"],
    [5, "Good morning"],
    [11, "Good morning"],
    [12, "Good afternoon"],
    [17, "Good afternoon"],
    [18, "Good evening"],
    [23, "Good evening"],
  ])("at %i:00 says %s", (hour, text) => {
    expect(timeGreeting(hour)).toBe(text);
  });
});

describe("greetsByName", () => {
  it("is true for the first new chat only, also when it's shown again", () => {
    expect(greetsByName("first")).toBe(true);
    expect(greetsByName("second")).toBe(false);
    expect(greetsByName("first")).toBe(true);
  });
});
