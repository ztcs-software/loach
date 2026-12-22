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
import { useChatStore } from "@/stores/chatStore";
import { holdLibraryItems } from "@/stores/libraryStore";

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
    // As before a restore: nothing more of this profile's is written — no
    // memory extraction, no queued send, no file of an upload — into the
    // database being swapped. The backend stops the chat streams itself.
    const resumeMemory = haltMemoryExtraction();
    useChatStore.getState().setQueueHeld(true);
    const resumeLibrary = await holdLibraryItems();
    try {
      await profileSwitch(id);
    } catch (e) {
      resumeMemory();
      resumeLibrary();
      useChatStore.getState().setQueueHeld(false);
      throw e;
    }
    keepUnlockedThroughReload();
    window.location.reload();
  },
}));
