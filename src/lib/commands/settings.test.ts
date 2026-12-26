// `/settings <tab>` knows every Settings tab. Its list was written out by hand
// and missed "library", so `/settings library` refused a real tab.

import { describe, it, expect } from "vitest";
import { dispatch } from "./dispatch";
import { useUIStore } from "@/stores/uiStore";

const deps = { confirm: async () => true };

describe("/settings", () => {
  it("opens the Library tab", async () => {
    useUIStore.setState({ settingsOpen: false, settingsTab: "general" });
    expect(await dispatch("/settings library", deps)).toMatchObject({ result: { kind: "noop" } });
    expect(useUIStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "library" });
  });

  it("opens Local models with a space or a hyphen", async () => {
    for (const arg of ["local models", "local-models"]) {
      useUIStore.setState({ settingsOpen: false, settingsTab: "general" });
      await dispatch(`/settings ${arg}`, deps);
      expect(useUIStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "local-models" });
    }
  });

  it("still takes the names of tabs that were merged into others", async () => {
    for (const [former, tab] of [["features", "chats"], ["appearance", "general"], ["updates", "about"]]) {
      await dispatch(`/settings ${former}`, deps);
      expect(useUIStore.getState().settingsTab).toBe(tab);
    }
  });

  it("refuses an unknown tab", async () => {
    expect(await dispatch("/settings bogus", deps)).toMatchObject({
      result: { kind: "toast", tone: "error" },
    });
  });
});
