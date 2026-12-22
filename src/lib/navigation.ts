import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore, type SidebarTab } from "@/stores/uiStore";

/** Open a section on its own page: App prioritizes viewingSpaceId and
 *  viewingModel over sidebarTab, so those are cleared, and an open dataset
 *  too, so Library lands on its list the way Spaces lands on its grid. */
export function goToSection(tab: SidebarTab) {
  useSpaceStore.getState().setViewingSpace(null);
  useModelsStore.getState().setViewingModel(null);
  useLibraryStore.getState().setViewingDataset(null);
  useUIStore.getState().setSidebarTab(tab);
}

/** Show a routine run's chat, from wherever the app is: its own page, a
 *  notification. Without one, or once it's gone, the Routines page. */
export function openRoutineChat(sessionId: string | null) {
  if (sessionId && useChatStore.getState().sessions.some((s) => s.id === sessionId)) {
    goToSection("chats");
    void useChatStore.getState().selectSession(sessionId);
  } else {
    goToSection("routines");
  }
}
