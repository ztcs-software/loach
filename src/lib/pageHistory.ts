// Back and forward through the pages visited, for the mouse's side buttons and
// Alt+←/→ (`KeyboardShortcuts`). The app is one web page that never changes its
// address, so the webview has no history of it to step through.

import type { ProviderId } from "@/types";
import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore, type SidebarTab } from "@/stores/uiStore";
import { useWriterStore } from "@/stores/writerStore";

/** What App shows: a Space's or a model's page over any tab, else the tab
 *  with its open chat, dataset or document (`item`). */
interface Page {
  tab: SidebarTab;
  space: string | null;
  model: { provider: ProviderId; model: string } | null;
  item: string | null;
}

/** How long a page has to stay up to count as visited. Opening one can pass
 *  through another: a new chat from the Library shows the last chat until the
 *  new one is made. */
const SETTLED_MS = 300;

let visited: Page[] = [];
let at = -1;
let settling: ReturnType<typeof setTimeout> | undefined;

function currentPage(): Page {
  const tab = useUIStore.getState().sidebarTab;
  const space = useSpaceStore.getState().viewingSpaceId;
  const model = space ? null : useModelsStore.getState().viewingModel;
  let item: string | null = null;
  if (!space && !model) {
    if (tab === "chats") item = useChatStore.getState().activeSessionId;
    if (tab === "writer") item = useWriterStore.getState().openId;
    if (tab === "library") {
      // The Library shows its list for a dataset deleted while open.
      const { datasets, viewingDatasetId } = useLibraryStore.getState();
      item = datasets.find((d) => d.id === viewingDatasetId)?.id ?? null;
    }
  }
  return { tab, space, model, item };
}

function keyOf(p: Page): string {
  if (p.space) return `space:${p.space}`;
  if (p.model) return `model:${p.model.provider}/${p.model.model}`;
  return `${p.tab}:${p.item ?? ""}`;
}

/** Whether there's still something to show: not a deleted chat, say. */
function exists({ tab, space, model, item }: Page): boolean {
  if (space) return useSpaceStore.getState().spaces.some((s) => s.id === space);
  if (model) {
    return useModelsStore.getState().models.some((m) => m.provider === model.provider && m.id === model.model);
  }
  if (tab === "chats") {
    const { sessions } = useChatStore.getState();
    // "No chat open" is only worth going back to while there's no chat.
    return item ? sessions.some((s) => s.id === item) : !sessions.some((s) => !s.archived_at);
  }
  if (tab === "library" && item) return useLibraryStore.getState().datasets.some((d) => d.id === item);
  if (tab === "writer" && item) return useWriterStore.getState().documents.some((d) => d.id === item);
  return true;
}

function show({ tab, space, model, item }: Page) {
  useSpaceStore.getState().setViewingSpace(space);
  useModelsStore.getState().setViewingModel(model);
  useUIStore.getState().setSidebarTab(tab);
  if (space || model) return;
  if (tab === "chats") void useChatStore.getState().selectSession(item);
  if (tab === "library") useLibraryStore.getState().setViewingDataset(item);
  if (tab === "writer") {
    if (item) void useWriterStore.getState().open(item);
    else useWriterStore.getState().close();
  }
}

/** Add the page on screen, in place of those ahead of it. */
function visit() {
  clearTimeout(settling);
  const page = currentPage();
  if (visited[at] && keyOf(visited[at]) === keyOf(page)) return;
  visited = [...visited.slice(0, at + 1), page];
  at = visited.length - 1;
}

/** Remember the pages shown from here on, until the returned function is
 *  called. */
export function trackPages(): () => void {
  let last = "";
  const onChange = () => {
    // Until then the chat to land on isn't picked.
    if (!useChatStore.getState().hydrated) return;
    const key = keyOf(currentPage());
    if (key === last) return;
    last = key;
    clearTimeout(settling);
    settling = setTimeout(visit, SETTLED_MS);
  };
  const stores = [useUIStore, useSpaceStore, useModelsStore, useChatStore, useLibraryStore, useWriterStore];
  const stops = stores.map((store) => store.subscribe(onChange));
  onChange();
  return () => {
    clearTimeout(settling);
    for (const stop of stops) stop();
  };
}

/** Show the page visited before this one (-1) or after it (1), passing over
 *  those that are gone since. */
export function stepPage(step: 1 | -1) {
  visit();
  const here = keyOf(visited[at]);
  for (let i = at + step; visited[i]; i += step) {
    if (keyOf(visited[i]) === here || !exists(visited[i])) continue;
    at = i;
    show(visited[i]);
    return;
  }
}
