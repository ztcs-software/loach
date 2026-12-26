import { create } from "zustand";
import { logger } from "@/lib/logger";
import { deleteRoutine, listRoutines, runRoutineNow, saveRoutine, setRoutineEnabled } from "@/lib/tauri";
import type { RoutineTemplate } from "@/lib/routineTemplates";
import type { Routine, RoutineInput } from "@/types";
import { useChatStore } from "./chatStore";

/** The routine editor's pages. */
export type RoutineEditorTab = "prompt" | "schedule" | "run" | "behaviour" | "runs";

/** What the routine editor is open on: a saved routine, a copy of one, a
 *  template, or nothing (blank); and the page it opens at. */
export interface RoutineEditorTarget {
  routine: Routine | null;
  copyOf?: Routine;
  template?: RoutineTemplate;
  tab?: RoutineEditorTab;
}

/** The saved routines (Routines page) and the actions on them. The runs
 *  themselves start from the poller (`useRoutineRunner`) or Run now. */
interface RoutineState {
  routines: Routine[];
  loaded: boolean;
  /** Bumped by a change that can bring a run forward (a save, switching one
   *  on), so the poller checks at once rather than at its next tick. */
  changes: number;
  load: () => Promise<void>;
  /** Reload the list if it has been loaded, to show runs that started or
   *  ended and next run times that moved on. */
  refresh: () => Promise<void>;
  /** Create or update a routine. Rejects with a message to show. */
  save: (input: RoutineInput) => Promise<Routine>;
  remove: (id: string) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  /** Start a run now, in the background like a scheduled one. Rejects with
   *  why when it couldn't start. */
  runNow: (id: string) => Promise<void>;
  /** The open editor, or null. Here rather than in the page so `/routine`
   *  and a chat's routine badge can open it. */
  editor: RoutineEditorTarget | null;
  openEditor: (target: RoutineEditorTarget) => void;
  closeEditor: () => void;
}

function withRoutine(list: Routine[], saved: Routine): Routine[] {
  return list.some((r) => r.id === saved.id) ? list.map((r) => (r.id === saved.id ? saved : r)) : [...list, saved];
}

export const useRoutineStore = create<RoutineState>((set, get) => ({
  routines: [],
  loaded: false,
  changes: 0,

  load: async () => {
    const routines = await listRoutines();
    set({ routines, loaded: true });
  },

  refresh: async () => {
    if (!get().loaded) return;
    try {
      set({ routines: await listRoutines() });
    } catch (e) {
      logger.warn("couldn't reload the routines", e);
    }
  },

  save: async (input) => {
    const saved = await saveRoutine(input);
    set((s) => ({ routines: withRoutine(s.routines, saved), changes: s.changes + 1 }));
    return saved;
  },

  remove: async (id) => {
    const folderId = get().routines.find((r) => r.id === id)?.folder_id;
    await deleteRoutine(id);
    set((s) => ({ routines: s.routines.filter((r) => r.id !== id) }));
    // Its chats are ordinary ones now, as the backend has just made them.
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((c) => (c.routine_id === id ? { ...c, routine_id: null } : c)),
    }));
    // So is its folder. An empty one wasn't listed while it was the
    // routine's, and goes too rather than turning up among the user's.
    const { folders, sessions, removeFolder } = useChatStore.getState();
    if (folderId && folders.some((f) => f.id === folderId) && !sessions.some((c) => c.folder_id === folderId)) {
      await removeFolder(folderId).catch((e) => logger.warn("couldn't remove a deleted routine's folder", e));
    }
  },

  setEnabled: async (id, enabled) => {
    const saved = await setRoutineEnabled(id, enabled);
    set((s) => ({
      routines: saved ? withRoutine(s.routines, saved) : s.routines.filter((r) => r.id !== id),
      changes: s.changes + 1,
    }));
  },

  runNow: async (id) => {
    const claimed = await runRoutineNow(id);
    const failure = await useChatStore.getState().runRoutine(claimed);
    await get().refresh();
    if (failure) throw new Error(failure);
  },

  editor: null,
  openEditor: (editor) => set({ editor }),
  closeEditor: () => set({ editor: null }),
}));
