// The primary modifier is Cmd alone on macOS, so Ctrl+K / Ctrl+N / Ctrl+F
// reach the text field as Cocoa's editing bindings instead of firing Loach
// shortcuts. `IS_MAC` is read once at import, so each case loads the module
// afresh under a stubbed `navigator`.

import { afterEach, describe, expect, it, vi } from "vitest";

async function loadOn(platform: string) {
  vi.stubGlobal("navigator", { platform });
  vi.resetModules();
  return import("./shortcuts");
}

const press = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods }) as KeyboardEvent;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("primary modifier", () => {
  it("is Cmd only on macOS", async () => {
    const { SHORTCUTS, matches } = await loadOn("MacIntel");
    const newChat = SHORTCUTS.find((s) => s.action === "new-chat")!;
    expect(matches(newChat, press("n", { metaKey: true }))).toBe(true);
    expect(matches(newChat, press("n", { ctrlKey: true }))).toBe(false);
  });

  it("is Ctrl on Windows and Linux", async () => {
    for (const platform of ["Win32", "Linux x86_64"]) {
      const { SHORTCUTS, matches } = await loadOn(platform);
      const newChat = SHORTCUTS.find((s) => s.action === "new-chat")!;
      expect(matches(newChat, press("n", { ctrlKey: true })), platform).toBe(true);
      expect(matches(newChat, press("n")), platform).toBe(false);
    }
  });
});

// Back and forward take the keys the platform's browsers do. On macOS
// Option+arrow moves the caret by a word, so it's left to the text field.
describe("back and forward", () => {
  it("are Alt with an arrow on Windows and Linux", async () => {
    const { SHORTCUTS, matches, formatShortcut } = await loadOn("Win32");
    const back = SHORTCUTS.find((s) => s.action === "go-back")!;
    expect(matches(back, press("ArrowLeft", { altKey: true }))).toBe(true);
    expect(matches(back, press("ArrowLeft"))).toBe(false);
    expect(matches(back, press("ArrowLeft", { altKey: true, ctrlKey: true }))).toBe(false);
    expect(matches(back, press("ArrowLeft", { altKey: true, shiftKey: true }))).toBe(false);
    expect(formatShortcut(back)).toBe("Alt ←");
  });

  it("are Cmd with a bracket on macOS", async () => {
    const { SHORTCUTS, matches, formatShortcut } = await loadOn("MacIntel");
    const forward = SHORTCUTS.find((s) => s.action === "go-forward")!;
    expect(matches(forward, press("]", { metaKey: true }))).toBe(true);
    expect(matches(forward, press("ArrowRight", { altKey: true }))).toBe(false);
    expect(formatShortcut(forward)).toBe("⌘]");
  });

  it("leave the other shortcuts strict on Alt", async () => {
    const { SHORTCUTS, matches } = await loadOn("Win32");
    const newChat = SHORTCUTS.find((s) => s.action === "new-chat")!;
    expect(matches(newChat, press("n", { ctrlKey: true, altKey: true }))).toBe(false);
  });
});

// `/` needs Shift on German, Nordic and French layouts, and layouts without
// Latin letters (Cyrillic, Greek) report their own character in `e.key`.
describe("keyboard layouts", () => {
  async function load() {
    const { SHORTCUTS, matches } = await loadOn("Win32");
    const spec = (action: string) => SHORTCUTS.find((s) => s.action === action)!;
    return { matches, help: spec("show-shortcuts"), newChat: spec("new-chat"), sidebar: spec("toggle-sidebar") };
  }

  it("takes Ctrl+/ where `/` itself needs Shift", async () => {
    const { matches, help } = await load();
    expect(matches(help, press("/", { code: "Digit7", ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(matches(help, press("/", { code: "Slash", ctrlKey: true }))).toBe(true);
  });

  it("stays strict on Shift for letters", async () => {
    const { matches, newChat, sidebar } = await load();
    expect(matches(newChat, press("N", { code: "KeyN", ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(matches(sidebar, press("s", { code: "KeyS", ctrlKey: true }))).toBe(false);
  });

  it("reads the key's position on a layout without Latin letters", async () => {
    const { matches, newChat, sidebar } = await load();
    // The N key types "т" on Russian, "ν" on Greek.
    expect(matches(newChat, press("т", { code: "KeyN", ctrlKey: true }))).toBe(true);
    expect(matches(newChat, press("ν", { code: "KeyN", ctrlKey: true }))).toBe(true);
    expect(matches(sidebar, press("Ы", { code: "KeyS", ctrlKey: true, shiftKey: true }))).toBe(true);
  });

  it("goes by the character on a Latin layout, not the key's position", async () => {
    const { matches, help, newChat } = await load();
    // Dvorak types "n" on the L key and "b" on the N key; German has "-"
    // where US has "/".
    expect(matches(newChat, press("n", { code: "KeyL", ctrlKey: true }))).toBe(true);
    expect(matches(newChat, press("b", { code: "KeyN", ctrlKey: true }))).toBe(false);
    expect(matches(help, press("-", { code: "Slash", ctrlKey: true }))).toBe(false);
  });
});

describe("dialogEnter", () => {
  const key = (tagName: "INPUT" | "TEXTAREA", mods: Partial<KeyboardEvent> = {}) => {
    const e = {
      key: "Enter",
      shiftKey: false,
      currentTarget: { tagName } as HTMLElement,
      nativeEvent: { isComposing: false, keyCode: 13, ctrlKey: false, metaKey: false, ...mods } as KeyboardEvent,
      preventDefault: vi.fn(),
    };
    return e;
  };

  it("submits from a one-line field, and from a multi-line one only with Ctrl", async () => {
    const { dialogEnter } = await loadOn("Win32");
    const submit = vi.fn();
    expect(dialogEnter(key("INPUT"), submit, { ready: true })).toBe(true);
    expect(dialogEnter(key("TEXTAREA"), submit, { ready: true })).toBe(false);
    expect(dialogEnter(key("TEXTAREA", { ctrlKey: true }), submit, { ready: true })).toBe(true);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("moves on to the field still to fill instead of submitting an incomplete form", async () => {
    const { dialogEnter } = await loadOn("Win32");
    const submit = vi.fn();
    const next = { focus: vi.fn() } as unknown as HTMLElement;
    expect(dialogEnter(key("INPUT"), submit, { ready: false, next })).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect(next.focus).toHaveBeenCalled();
  });

  it("leaves the Enter that confirms an IME candidate alone", async () => {
    const { dialogEnter } = await loadOn("Win32");
    const submit = vi.fn();
    expect(dialogEnter(key("INPUT", { isComposing: true }), submit, { ready: true })).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });
});
