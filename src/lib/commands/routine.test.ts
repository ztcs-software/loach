// `/routine`: opens Routines, a new routine's editor, starts a run by name,
// and pauses or resumes them all.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Routine } from "@/types";
import { dispatch } from "./dispatch";
import { useRoutineStore } from "@/stores/routineStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";

const deps = { confirm: async () => true };
const runNow = vi.fn(async (_id: string) => {});

const routine = (id: string, name: string) => ({ id, name }) as Routine;

beforeEach(() => {
  runNow.mockClear();
  useUIStore.setState({ sidebarTab: "chats" });
  useRoutineStore.setState({
    routines: [routine("a", "Morning briefing"), routine("b", "Morning stretch"), routine("c", "Page watch")],
    loaded: true,
    editor: null,
    runNow,
  });
});

describe("/routine", () => {
  it("opens the Routines page, or a new routine's editor", async () => {
    expect(await dispatch("/routine", deps)).toMatchObject({ result: { kind: "noop" } });
    expect(useUIStore.getState().sidebarTab).toBe("routines");
    await dispatch("/routine new", deps);
    expect(useRoutineStore.getState().editor).toMatchObject({ routine: null, template: { id: "blank" } });
  });

  // A Space's page covers whatever section is picked: from its composer the
  // command switched sections underneath and seemed to do nothing.
  it("leaves an open Space's page", async () => {
    useSpaceStore.setState({ viewingSpaceId: "space-1" });
    await dispatch("/routine", deps);
    expect(useSpaceStore.getState().viewingSpaceId).toBeNull();
  });

  it("runs the routine a name picks, and lists the ones a vague name matches", async () => {
    await dispatch("/routine run page watch", deps);
    expect(runNow).toHaveBeenCalledWith("c");
    expect(await dispatch("/routine run morning", deps)).toMatchObject({ result: { kind: "list" } });
    expect(await dispatch("/routine run Morning briefing", deps)).toMatchObject({ result: { kind: "toast" } });
    expect(runNow).toHaveBeenLastCalledWith("a");
    expect(await dispatch("/routine run nothing like it", deps)).toMatchObject({ result: { kind: "toast", tone: "error" } });
  });

  it("pauses and resumes them all", async () => {
    await dispatch("/routine pause", deps);
    expect(useSettingsStore.getState().routines_paused).toBe(true);
    await dispatch("/routine resume", deps);
    expect(useSettingsStore.getState().routines_paused).toBe(false);
  });
});
