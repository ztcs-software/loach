import { describe, expect, it } from "vitest";
import { CANVAS_MIN_WIDTH, clampCanvasWidth } from "./canvasStore";

// The canvas was limited to the window's width less the chat's minimum,
// without the icon rail and the chat list, so the chat could end up 76 px
// wide beside it.
describe("clampCanvasWidth", () => {
  it("leaves the chat 420 px beside the rail, the margins and the chat list", () => {
    expect(clampCanvasWidth(860, 1280, true)).toBe(1280 - 88 - 256 - 420);
    expect(clampCanvasWidth(860, 1280, false)).toBe(1280 - 88 - 420);
  });

  it("keeps the chosen width where it fits", () => {
    expect(clampCanvasWidth(860, 1920, true)).toBe(860);
  });

  it("never goes below its own minimum", () => {
    expect(clampCanvasWidth(860, 900, true)).toBe(CANVAS_MIN_WIDTH);
    expect(clampCanvasWidth(0, 1920, true)).toBe(CANVAS_MIN_WIDTH);
  });
});
