// The settings are read only after the unlock, so the lock screen at launch
// was always dark, at the normal text size and in Aurora's accent. The look
// last in use is kept in localStorage for it.

import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted((): Record<string, string> => ({}));
const setSetting = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, getSettings: vi.fn(() => Promise.resolve(rows)), setSetting };
});

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
});

let classes: Set<string>;
vi.stubGlobal("window", { setTimeout: () => 0 }); // for the toast
vi.stubGlobal("document", {
  documentElement: {
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
    },
  },
});

/** A new page, as at launch: index.html's `dark` and a store in its defaults. */
async function launch() {
  classes = new Set(["dark"]);
  vi.resetModules();
  return import("./settingsStore");
}

describe("the look at launch", () => {
  beforeEach(() => {
    saved.clear();
    Object.assign(rows, { theme: "light", font_size: "large", background_style: "solid" });
  });

  it("is the one last in use, before any setting is read", async () => {
    await (await launch()).useSettingsStore.getState().hydrate();

    const { applySavedLook, useSettingsStore } = await launch();
    applySavedLook();
    expect([...classes].sort()).toEqual(["bg-solid", "font-size-large"]);
    // The backdrop behind the lock screen is drawn from the store.
    expect(useSettingsStore.getState()).toMatchObject({ background_style: "solid", hydrated: false });
  });

  it("follows a change that was saved, not one that couldn't be", async () => {
    const { useSettingsStore } = await launch();
    await useSettingsStore.getState().hydrate();
    await useSettingsStore.getState().update("theme", "dark");
    setSetting.mockRejectedValueOnce(new Error("disk full"));
    await useSettingsStore.getState().update("font_size", "small");

    (await launch()).applySavedLook();
    expect([...classes].sort()).toEqual(["bg-solid", "dark", "font-size-large"]);
  });

  it("stays the default with nothing usable saved", async () => {
    saved.set("loach:look", "{oops");
    (await launch()).applySavedLook();
    expect([...classes]).toEqual(["dark"]);
  });
});
