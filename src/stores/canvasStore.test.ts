import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { canvasDraft, CANVAS_MIN_WIDTH, clampCanvasWidth, useCanvasStore } from "./canvasStore";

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

// What the user changes in the canvas is saved nowhere, so the canvas has to
// keep it: through another block, the preview and closing.
describe("editing", () => {
  const canvas = () => useCanvasStore.getState();
  const open = (code: string) => canvas().open({ code, language: "python" });
  /** Type `text` at the start of the block on show, as its editor would. */
  const type = (text: string) => {
    const { original, edit } = canvas();
    const state = canvasDraft(original)?.state ?? EditorState.create({ doc: original, extensions: history() });
    edit(state.update({ changes: { from: 0, insert: text }, userEvent: "input.type" }).state);
  };

  it("keeps each block's changes when another is opened and the canvas closed", () => {
    open("a = 1\n");
    type("# mine\n");
    open("b = 2\n");
    expect(canvas()).toMatchObject({ code: "b = 2\n", original: "b = 2\n" });
    canvas().close();
    open("a = 1\n");
    expect(canvas()).toMatchObject({ code: "# mine\na = 1\n", original: "a = 1\n" });
  });

  it("finds them again for a block that was followed while it streamed, without its last newline", () => {
    canvas().freeze("c = 3", "python");
    type("# mine\n");
    open("c = 3\n");
    expect(canvas().code).toBe("# mine\nc = 3");
  });

  it("goes back to the original, and undo brings the changes back", () => {
    open("d = 4\n");
    type("# mine\n");
    canvas().revert(null);
    expect(canvas().code).toBe("d = 4\n");
    undo({ state: canvasDraft("d = 4\n")!.state, dispatch: (tr) => canvas().edit(tr.state) });
    expect(canvas().code).toBe("# mine\nd = 4\n");
  });

  it("keeps a file's Windows line endings", () => {
    open("echo 1\r\necho 2\r\n");
    type("@echo off\n");
    expect(canvas().code).toBe("@echo off\r\necho 1\r\necho 2\r\n");
    canvas().revert(null);
    expect(canvas().code).toBe(canvas().original);
  });
});
