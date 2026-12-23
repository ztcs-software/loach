import { create } from "zustand";
import {
  profileCreate,
  profileDelete,
  profileRename,
  profileSwitch,
  profilesList,
  type DestructiveAuth,
  type Profile,
} from "@/lib/tauri";
import { haltMemoryExtraction } from "@/lib/memory";
import { DEFAULT_PROFILE_ID, keepUnlockedThroughReload, setActiveProfileId } from "@/lib/profiles";
import { replyWritesDone, useChatStore } from "@/stores/chatStore";
import { holdLibraryItems } from "@/stores/libraryStore";
import { useSecurityStore } from "@/stores/securityStore";
import { holdWriter, saveWriter } from "@/stores/writerStore";

/**
 * Profiles: separate sets of everything Loach keeps — chats, Spaces,
 * snippets, the Library, agents, MCP servers, providers and settings — of
 * which one is open at a time (`src-tauri/src/profiles.rs`). Opening another
 * moves the backend to its database and reloads the window, as a restore
 * does, so every store reads the new profile from scratch.
 */
interface ProfileState {
  /** Default first, then the others in the order they were added. */
  profiles: Profile[];
  activeId: string;
  hydrate: () => Promise<void>;
  /** Add a profile and open it. Throws the backend's message (a name taken,
   *  empty or too long) for the caller to show. */
  create: (name: string) => Promise<void>;
  rename: (id: string, name: string) => Promise<void>;
  /** Delete a profile other than Default and the open one, with its data.
   *  `auth`: the app lock's credentials, when one is configured. */
  remove: (id: string, auth?: DestructiveAuth) => Promise<void>;
  /** Open profile `id`. On success the window reloads. */
  switchTo: (id: string) => Promise<void>;
}

export const useProfileStore = create<ProfileState>((set, get) => ({
  profiles: [{ id: DEFAULT_PROFILE_ID, name: "Default" }],
  activeId: DEFAULT_PROFILE_ID,

  hydrate: async () => {
    const { active, profiles } = await profilesList();
    setActiveProfileId(active);
    set({ profiles, activeId: active });
  },

  create: async (name) => {
    const profile = await profileCreate(name);
    set((s) => ({ profiles: [...s.profiles, profile] }));
    await get().switchTo(profile.id);
  },

  rename: async (id, name) => {
    await profileRename(id, name);
    const trimmed = name.trim();
    set((s) => ({ profiles: s.profiles.map((p) => (p.id === id ? { ...p, name: trimmed } : p)) }));
  },

  remove: async (id, auth) => {
    await profileDelete(id, auth);
    set((s) => ({ profiles: s.profiles.filter((p) => p.id !== id) }));
  },

  switchTo: async (id) => {
    if (id === get().activeId) return;
    // The reload takes what Writer couldn't save.
    if (!(await saveWriter())) throw new Error("A document in Writer couldn't be saved. Copy its text elsewhere first.");
    // As before a restore: nothing more of this profile's is written — no
    // memory extraction, no queued send, no file of an upload — into the
    // database being swapped.
    const resumeMemory = haltMemoryExtraction();
    const resumeWriter = holdWriter();
    useChatStore.getState().setQueueHeld(true);
    const resumeLibrary = await holdLibraryItems();
    try {
      // Stopped as by Stop, and saved whole, while its chat is still in the
      // open database: left to the backend, its last words were lost.
      const { runningTask, cancelForSession } = useChatStore.getState();
      if (runningTask) await cancelForSession(runningTask.sessionId);
      await replyWritesDone();
      await profileSwitch(id);
    } catch (e) {
      resumeMemory();
      resumeWriter();
      resumeLibrary();
      useChatStore.getState().setQueueHeld(false);
      throw e;
    }
    // Not when Loach was locked meanwhile (idle, minimized, the shortcut).
    if (useSecurityStore.getState().unlocked) keepUnlockedThroughReload();
    window.location.reload();
  },
}));
