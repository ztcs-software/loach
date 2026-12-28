import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Check,
  Folder as FolderIcon,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitFork,
  Layers,
  Loader2,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChatLabelDot, ChatLabelSubmenu } from "@/components/ChatLabelMenu";
import { ChatSpaceSubmenu } from "@/components/ChatSpaceMenu";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { goToSection } from "@/lib/navigation";
import { NAV_ITEMS, SidebarCustomizer } from "@/components/SidebarCustomizer";
import { useConfirm } from "@/components/ConfirmDialog";
import { deleteChatConfirm } from "@/lib/confirmations";
import { findChatLabel } from "@/lib/labels";
import { MAX_FOLDER_NAME_LENGTH, MAX_TITLE_LENGTH, useChatStore } from "@/stores/chatStore";
import { useToastStore } from "@/stores/toastStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useRoutineStore } from "@/stores/routineStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import type { SidebarTab } from "@/stores/uiStore";
import { cn, relativeDay } from "@/lib/utils";
import { useGrowingWindow } from "@/lib/useGrowingWindow";
import {
  moreEntries,
  NAV_LAYOUT_KEY,
  parseNavLayout,
  railEntries,
  type NavId,
  type NavLayout,
} from "@/lib/sidebarNav";
import type { Folder, Session } from "@/types";

/**
 * The icon rail on the far left, on the background layer under the card.
 * Always shown: it's the app's primary navigation. On the Chats view the
 * chat list is the column beside it, on the background too (`ChatColumn`),
 * which the title bar's toggle hides.
 *
 *   ┌──────┐
 *   │  ▣   │  Chats
 *   │  ☺   │  Agents
 *   │  ▢   │  Spaces
 *   │  ▥   │  Library
 *   │  ⌘   │  Models
 *   │  ⋯   │  More ▸ Snippets, Arena, Writer, Routines, Archive
 *   │      │
 *   │  ⚙   │  Settings
 *   └──────┘
 *
 * That's the default: right-clicking the rail, or More's Customize, picks
 * which entries sit on the rail and which under More, and their order
 * (`SidebarCustomizer`). Chats stays first and Settings at the foot. An entry
 * under More sits on the rail too, just above More, while its page is open.
 */
export function Sidebar() {
  const section = useSection();
  const openSettingsTab = useUIStore((s) => s.openSettingsTab);
  // Primitive selector so the rail only re-renders when the count changes,
  // not on every sessions-array identity change mid-stream.
  const archivedCount = useChatStore((s) =>
    s.sessions.reduce((n, x) => n + (x.archived_at ? 1 : 0), 0),
  );
  const [layout, setLayout] = useState(() => parseNavLayout(window.localStorage.getItem(NAV_LAYOUT_KEY)));
  const [customizing, setCustomizing] = useState(false);
  // Where the rail was right-clicked, relative to it: the anchor of its menu.
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);

  const saveLayout = (next: NavLayout) => {
    setLayout(next);
    window.localStorage.setItem(NAV_LAYOUT_KEY, JSON.stringify(next));
  };
  const open = (id: NavId) => {
    const target = NAV_ITEMS[id].section;
    // Archived chats live in Settings → Archive; without this entry an
    // archived chat looks gone for good.
    if (target) goToSection(target);
    else openSettingsTab("archive");
  };
  const count = (id: NavId) => (id === "archive" && archivedCount > 0 ? archivedCount : undefined);
  // A routine's run finished in a chat not opened since: runs happen in the
  // background, so the way to them says there's something to see.
  const routineNews = useChatStore((s) => s.sessions.some((x) => !!x.routine_id && !x.archived_at && !!s.unread[x.id]));
  const news = (id: NavId) => id === "routines" && routineNews;
  const more = moreEntries(layout);
  const openFromMore = more.find((id) => NAV_ITEMS[id].section === section);
  // The last one open, so its tile still has its contents while it closes.
  const [tile, setTile] = useState(openFromMore);
  if (openFromMore && openFromMore !== tile) setTile(openFromMore);

  // z-10: above the chat card's `.shell-dim`, which darkens the background
  // under the rail but must not dim its contents.
  return (
    <aside
      onContextMenu={(e) => {
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        setMenuAt({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      }}
      className="relative z-10 flex h-full w-[72px] shrink-0 flex-col items-center pb-2"
    >
      {/* Scrolls when the window is too short for its entries, so Settings
          under it always stays in reach. Its last 32px fade out, over
          padding unless there's more below. */}
      <nav
        aria-label="Sections"
        className="flex min-h-0 w-full flex-col items-center gap-1.5 overflow-y-auto pb-8 pt-2 scroll-pb-8 [mask-image:linear-gradient(to_bottom,black_calc(100%-32px),transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <RailItem icon={MessagesSquare} label="Chats" active={section === "chats"} onClick={() => goToSection("chats")} />
        {railEntries(layout).map((id) => (
          <RailItem
            key={id}
            icon={NAV_ITEMS[id].icon}
            label={NAV_ITEMS[id].label}
            active={NAV_ITEMS[id].section === section}
            count={count(id)}
            news={news(id)}
            onClick={() => open(id)}
          />
        ))}
        {/* Always there, so it can open and close. The margins, in and out,
            are half the list's gap: they take it up while it's closed, and
            leave room for the focus ring. */}
        <div data-open={!!openFromMore} className="rail-tile -my-[0.1875rem] w-full">
          <div className="min-h-0 overflow-hidden">
            {tile && (
              <RailItem
                icon={NAV_ITEMS[tile].icon}
                label={NAV_ITEMS[tile].label}
                active={tile === openFromMore}
                news={news(tile)}
                onClick={() => open(tile)}
                className="mx-auto my-[0.1875rem]"
              />
            )}
          </div>
        </div>
        {/* There with nothing under it too: it's the way to Customize. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <RailItem
              icon={MoreHorizontal}
              label="More"
              news={more.some((id) => id !== openFromMore && news(id))}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="grid min-w-0 grid-cols-2 gap-1.5">
            {more.map((id) => {
              const { icon: Icon, label } = NAV_ITEMS[id];
              const n = count(id);
              return (
                <DropdownMenuItem key={id} onSelect={() => open(id)} className={MORE_TILE}>
                  <Icon className="h-5 w-5" />
                  <span className="leading-none">{label}</span>
                  {news(id) && <NewsDot className="right-2 top-2" />}
                  {n !== undefined && (
                    <span className="absolute right-1.5 top-1.5 text-2xs leading-none tabular-nums text-foreground/45">
                      {n}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
            {/* Top right, over the tiles; last in the DOM so the keyboard
                reaches the tiles first. */}
            <DropdownMenuItem
              onSelect={() => setCustomizing(true)}
              className="order-first col-span-2 justify-self-end gap-1 px-2 py-1 text-[11px] font-medium text-foreground/55 focus:text-foreground"
            >
              <SlidersHorizontal className="h-3 w-3" />
              Customize
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </nav>

      <div className="flex-1" />

      <RailItem icon={Settings} label="Settings" onClick={() => openSettingsTab("general")} />

      <DropdownMenu open={menuAt !== null} onOpenChange={(o) => !o && setMenuAt(null)}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-hidden
            tabIndex={-1}
            className="pointer-events-none absolute h-0 w-0 opacity-0"
            style={{ left: menuAt?.x ?? 0, top: menuAt?.y ?? 0 }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" collisionPadding={8}>
          <DropdownMenuItem onSelect={() => setCustomizing(true)}>
            <SlidersHorizontal className="h-4 w-4 text-foreground/60" />
            Customize
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <SidebarCustomizer open={customizing} onOpenChange={setCustomizing} layout={layout} onChange={saveLayout} />
    </aside>
  );
}

/** An entry of the rail's More menu: a tile on a translucent wash, the icon
 *  above its name, as the rail's own entries are. */
const MORE_TILE =
  "w-[76px] flex-col gap-1.5 bg-foreground/[0.06] px-2 py-3 text-[11px] font-medium text-foreground/75 focus:bg-foreground/[0.12]";

/** The section on screen. A Space's or a model's page belongs to Spaces or
 *  Models whatever tab it was opened from: App shows them over any tab. */
export function useSection(): SidebarTab {
  const tab = useUIStore((s) => s.sidebarTab);
  const space = useSpaceStore((s) => s.viewingSpaceId !== null);
  const model = useModelsStore((s) => s.viewingModel !== null);
  return space ? "spaces" : model ? "models" : tab;
}

/** The accent dot of an unread chat, on a rail entry or a More tile. */
function NewsDot({ className }: { className: string }) {
  return (
    <span className={cn("absolute h-1.5 w-1.5 rounded-full bg-primary", className)}>
      <span className="sr-only">(new results)</span>
    </span>
  );
}

/** A rail entry: the icon on a tile, filled while its section is open, and
 *  its name under it, with `count` in its corner when given (Archive's).
 *  Takes a ref and props so it can be a menu trigger. */
function RailItem({
  icon: Icon,
  label,
  active = false,
  count,
  news = false,
  className,
  ...props
}: React.ComponentProps<"button"> & {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  count?: number;
  /** Something new behind it: the accent dot. */
  news?: boolean;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      className={cn(
        "group/rail relative flex w-16 flex-col items-center gap-1 rounded-lg py-1 text-[11px] font-medium transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active ? "text-foreground" : "text-foreground/65 hover:text-foreground",
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          "grid h-9 w-9 place-items-center rounded-xl transition-colors",
          active
            ? "bg-foreground text-background"
            : "group-hover/rail:bg-foreground/[0.08] group-data-[state=open]/rail:bg-foreground/[0.08]",
        )}
      >
        <Icon className="h-[18px] w-[18px]" />
      </span>
      <span className="leading-none">{label}</span>
      {news && <NewsDot className="right-3 top-0.5" />}
      {count !== undefined && (
        <span className="absolute right-1 top-0.5 text-2xs leading-none tabular-nums text-foreground/45">
          {count}
        </span>
      )}
    </button>
  );
}

/**
 * The chat list, on the Chats view: on the background beside the rail, so
 * all the navigation is on one layer and the card holds only the chat. New
 * chat on top, level with the chat's header, then the chats.
 */
export function ChatColumn() {
  const open = useUIStore((s) => s.sidebarOpen);
  if (!open) return null;
  // z-10, as the rail: above the chat card's `.shell-dim`.
  return (
    <div className="relative z-10 flex w-64 shrink-0 flex-col">
      <div className="flex h-12 shrink-0 items-center px-2">
        <button
          type="button"
          onClick={() => void useChatStore.getState().newSession({ spaceId: null })}
          className="group/link flex w-full items-center gap-3 rounded-lg px-3 py-2 text-[13px] font-medium text-foreground/75 transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
        >
          <SquarePen className="h-4 w-4 shrink-0 text-foreground/55 group-hover/link:text-foreground/80" />
          <span className="min-w-0 flex-1 truncate text-left">New chat</span>
        </button>
      </div>
      <ChatScroller />
      {/* The hairline between the rail and the list, fading out at both ends. */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-2 left-0 w-px bg-[linear-gradient(to_bottom,transparent,hsl(var(--foreground)/0.12)_12%,hsl(var(--foreground)/0.12)_88%,transparent)]"
      />
    </div>
  );
}

/** Caption classes shared by the list's section captions and the pinned
 *  copy `ChatScroller` lays over the top of the list. */
const CAPTION = "px-3 pt-1 pb-1 select-none eyebrow text-foreground/40";

/**
 * The chat list's scroller. Once a section's caption scrolls off the top, a
 * copy of it stays pinned there and the rows passing under it are masked out.
 * Not a sticky caption: the rows behind one have to be hidden somehow, and a
 * blurred backdrop smears their text into a light band behind the caption.
 */
function ChatScroller() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState<string | null>(null);

  useEffect(() => {
    const viewport = rootRef.current?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]");
    if (!viewport) return;
    const onScroll = () => {
      // The last caption at or above the top edge names the section the
      // top of the list is in. None while the list is at its very top: the
      // first caption is on screen in its own place then.
      let label: string | null = null;
      if (viewport.scrollTop > 0) {
        const top = viewport.getBoundingClientRect().top;
        for (const caption of viewport.querySelectorAll<HTMLElement>("[data-caption]")) {
          if (caption.getBoundingClientRect().top > top) break;
          label = caption.dataset.caption ?? null;
        }
      }
      setPinned(label);
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <ScrollArea
        ref={rootRef}
        className={cn(
          "flex-1 px-2 pb-2",
          // Clear under the pinned caption, fading back in just below it.
          pinned && "[mask-image:linear-gradient(to_bottom,transparent_20px,black_32px)]",
        )}
      >
        <ChatList />
      </ScrollArea>
      {pinned && (
        <div aria-hidden className={cn("pointer-events-none absolute inset-x-2 top-0", CAPTION)}>
          {pinned}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chat drag-and-drop. Dropping one chat row onto another groups them into a
// folder; dropping a foldered chat onto a date group pulls it back out.
//
// Tauri requires `dragDropEnabled: false` in tauri.conf.json for HTML5 drag
// events to reach the webview at all — it's already off for ChatInput's file
// drop, and these rows ride on the same setting.
// ---------------------------------------------------------------------------

/** MIME type stamped on the drag so the composer's textarea (which accepts
 *  `text/plain` and `Files`) refuses a chat row as a drop. The payload is
 *  never read back — see `draggedChatId`. */
const CHAT_DRAG_MIME = "application/x-loach-chat";

/** Id of the chat being dragged, or null when no in-app drag is running.
 *  Module state rather than `dataTransfer` because `getData()` is blocked
 *  during `dragover` (only `types` is exposed there), and we need the
 *  dragged chat's *identity* to decide whether a target is even a valid
 *  drop. A drag never spans windows, so one slot is enough. Also acts as
 *  the "is this our drag?" flag: a file drag leaves it null and every
 *  target below declines. */
let draggedChatId: string | null = null;

/** Wire an element up as a drop target for a chat-row drag.
 *  `canDrop` decides per-drag whether this target is live — declining lets
 *  the event bubble to an enclosing target instead. Returns the props to
 *  spread plus an `over` flag for the highlight. */
function useChatDrop(
  canDrop: (dragged: Session) => boolean,
  onDrop: (dragged: Session) => void,
) {
  const [over, setOver] = useState(false);

  const resolve = (e: React.DragEvent): Session | null => {
    // The MIME type is the authority on "is this our drag?", not
    // `draggedChatId` alone. If the source row unmounts mid-drag (it
    // regroups the moment its store write lands), the native `dragend`
    // fires on a detached node and never reaches React's delegated
    // listener, so the module flag can outlive its drag — and a later
    // FILE drop onto a chat row would otherwise resolve that stale
    // session and silently file it into a folder.
    if (!draggedChatId || !e.dataTransfer.types.includes(CHAT_DRAG_MIME)) {
      return null;
    }
    const dragged = useChatStore
      .getState()
      .sessions.find((s) => s.id === draggedChatId);
    return dragged && canDrop(dragged) ? dragged : null;
  };

  return {
    over,
    dropProps: {
      onDragOver: (e: React.DragEvent) => {
        if (!resolve(e)) return;
        // preventDefault is what makes this a valid drop target at all;
        // stopPropagation keeps an enclosing target (the folder block, a
        // date group) from claiming the same drop underneath us.
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: (e: React.DragEvent) => {
        // `dragleave` also fires when the pointer crosses into a CHILD of
        // this element, which would flicker the highlight off and on as
        // the cursor passes over the icons and the title.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setOver(false);
      },
      onDrop: (e: React.DragEvent) => {
        setOver(false);
        const dragged = resolve(e);
        if (!dragged) return;
        e.preventDefault();
        e.stopPropagation();
        onDrop(dragged);
      },
    },
  };
}

/** Tailwind for a live drop target. */
const DROP_RING = "ring-1 ring-inset ring-primary/50 bg-primary/[0.08]";

/** Which folders are expanded, persisted so they reopen as the user left
 *  them. Stored directly in localStorage rather than in a store: it's one
 *  list of ids that only the sidebar reads, every profile's folders in it.
 *  Mirrors ParameterPanel's `viewMode`. */
const OPEN_FOLDERS_KEY = "loach:open-folders";

function readOpenFolders(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(OPEN_FOLDERS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string")
        : [],
    );
  } catch {
    // Corrupt or hand-edited value: fall back to all-collapsed rather than
    // taking the sidebar down with it.
    return new Set();
  }
}

// ---------------------------------------------------------------------------
// Chat list — grouped by relativeDay, with "Pinned" on top and "Folders" and
// "Routines" between the two. This is the bulk of the sidebar content;
// everything else is chrome.
// ---------------------------------------------------------------------------

function ChatList() {
  const sessions = useChatStore((s) => s.sessions);
  const folders = useChatStore((s) => s.folders);
  const routines = useRoutineStore((s) => s.routines);
  const hydrated = useChatStore((s) => s.hydrated);
  const loadError = useChatStore((s) => s.loadError);
  // The open chat's row is highlighted only while that chat is what's on
  // screen. On Spaces, the Library, Snippets, Models or a Space's page the
  // section's own entry is the highlight — two at once read as two places.
  const openId = useChatStore((s) => s.activeSessionId);
  const onChatsTab = useUIStore((s) => s.sidebarTab === "chats");
  const viewingSpace = useSpaceStore((s) => s.viewingSpaceId !== null);
  const viewingModel = useModelsStore((s) => s.viewingModel !== null);
  const activeId = onChatsTab && !viewingSpace && !viewingModel ? openId : null;
  const select = useChatStore((s) => s.selectSession);
  const moveToFolder = useChatStore((s) => s.moveToFolder);
  const createFolderWith = useChatStore((s) => s.createFolderWith);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  const { prompt } = useConfirm();

  const [openFolders, setOpenFolders] = useState<Set<string>>(readOpenFolders);
  useEffect(() => {
    // Ids that name no folder here may be another profile's; a deleted
    // folder's is taken out as it's deleted (`FolderRow`).
    window.localStorage.setItem(OPEN_FOLDERS_KEY, JSON.stringify([...openFolders]));
  }, [openFolders]);

  const visible = useMemo(
    () => sessions.filter((s) => !s.archived_at),
    [sessions],
  );

  const { pinned, byFolder, groups, empty } = useMemo(() => {
    const known = new Set(folders.map((f) => f.id));
    const pinnedArr = visible
      .filter((s) => s.pinned_at)
      .sort((a, b) => (b.pinned_at ?? 0) - (a.pinned_at ?? 0));

    const bf = new Map<string, Session[]>(folders.map((f) => [f.id, []]));
    const gs: Record<string, Session[]> = {
      today: [],
      yesterday: [],
      week: [],
      older: [],
    };
    for (const s of visible) {
      // A `folder_id` pointing at a folder that isn't there (only reachable
      // via a hand-edited snapshot) is treated as loose, so the chat still
      // renders somewhere instead of vanishing into a section that never
      // draws.
      if (s.folder_id && known.has(s.folder_id)) {
        bf.get(s.folder_id)?.push(s);
        // Foldered chats never fall through to the date groups. Pinned ones
        // still appear in "Pinned" as well — a pin is a shortcut to the top
        // of the sidebar, and filing a chat shouldn't silently revoke it.
        continue;
      }
      if (s.pinned_at) continue;
      gs[relativeDay(s.updated_at)].push(s);
    }
    return {
      pinned: pinnedArr,
      byFolder: bf,
      groups: gs,
      empty: visible.length === 0,
    };
  }, [visible, folders]);

  const handleSelect = useCallback(
    (id: string) => {
      setViewingSpace(null);
      setViewingModel(null);
      setSidebarTab("chats");
      void select(id);
    },
    [setViewingSpace, setViewingModel, setSidebarTab, select],
  );

  const toggleFolder = useCallback((id: string) => {
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // A folder made from a chat's menu (`ChatFolderSubmenu`) opens too.
  useEffect(() => {
    const openFolder = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      setOpenFolders((prev) => new Set(prev).add(id));
    };
    window.addEventListener("loach:open-folder", openFolder);
    return () => window.removeEventListener("loach:open-folder", openFolder);
  }, []);

  /** Chat dropped on another chat. If the target already lives in a folder
   *  the dragged chat joins it; otherwise this is the create-a-folder
   *  gesture and we ask for a name first. */
  const handleDropOnChat = useCallback(
    (dragged: Session, target: Session) => {
      void (async () => {
        const known = useChatStore.getState().folders;
        const targetFolder =
          target.folder_id && known.some((f) => f.id === target.folder_id)
            ? target.folder_id
            : null;
        if (targetFolder) {
          await moveToFolder(dragged.id, targetFolder);
          return;
        }
        const name = await prompt({
          title: "New folder",
          body: `“${target.title || "Untitled"}” and “${dragged.title || "Untitled"}” will be grouped into it.`,
          defaultValue: "New folder",
          placeholder: "Folder name",
          maxLength: MAX_FOLDER_NAME_LENGTH,
          confirmLabel: "Create folder",
        });
        const trimmed = name?.trim();
        if (!trimmed) return;
        const folder = await createFolderWith(trimmed, [target.id, dragged.id]);
        // Open it: the two chats just left the list the user was looking at,
        // and a collapsed folder would read as "where did they go?". This
        // persists like any other toggle, so it's collapsed-by-default from
        // the next launch onward only if the user collapses it.
        setOpenFolders((prev) => new Set(prev).add(folder.id));
      })();
    },
    [moveToFolder, createFolderWith, prompt],
  );

  const handleDropInFolder = useCallback(
    (dragged: Session, folder: Folder) => {
      void moveToFolder(dragged.id, folder.id);
    },
    [moveToFolder],
  );

  /** Chat dropped on a date group — pull it out of whatever folder it's in. */
  const handleDropOut = useCallback(
    (dragged: Session) => {
      void moveToFolder(dragged.id, null);
    },
    [moveToFolder],
  );

  if (empty) {
    // Not before the chats have loaded (the chat pane shows the skeleton
    // meanwhile), and not as an empty history when the load failed.
    if (!hydrated) return null;
    return (
      <p className="px-3 py-4 text-xs text-foreground/40">
        {loadError ? "Couldn't load your chats." : "Your conversations will appear here."}
      </p>
    );
  }

  // Each routine files its run chats in a folder of its own. Listed apart
  // from the user's, and only while there are chats in it.
  const routineFolderIds = new Set(routines.map((r) => r.folder_id));
  const ownFolders = folders.filter((f) => !routineFolderIds.has(f.id));
  const routineFolders = folders.filter((f) => routineFolderIds.has(f.id) && byFolder.get(f.id)?.length);
  const folderProps = {
    byFolder,
    openFolders,
    activeId,
    onToggle: toggleFolder,
    onSelect: handleSelect,
    onDropOnChat: handleDropOnChat,
    onDropInFolder: handleDropInFolder,
  };

  return (
    <div className="space-y-3 pt-1">
      {pinned.length > 0 && (
        <Group label="Pinned" sessions={pinned} activeId={activeId} onSelect={handleSelect} onDropOnChat={handleDropOnChat} />
      )}
      {ownFolders.length > 0 && <FolderSection label="Folders" folders={ownFolders} {...folderProps} />}
      {routineFolders.length > 0 && <FolderSection label="Routines" folders={routineFolders} {...folderProps} />}
      {groups.today.length > 0 && (
        <Group label="Today" sessions={groups.today} activeId={activeId} onSelect={handleSelect} onDropOnChat={handleDropOnChat} onDropOut={handleDropOut} />
      )}
      {groups.yesterday.length > 0 && (
        <Group label="Yesterday" sessions={groups.yesterday} activeId={activeId} onSelect={handleSelect} onDropOnChat={handleDropOnChat} onDropOut={handleDropOut} />
      )}
      {groups.week.length > 0 && (
        <Group label="This week" sessions={groups.week} activeId={activeId} onSelect={handleSelect} onDropOnChat={handleDropOnChat} onDropOut={handleDropOut} />
      )}
      {groups.older.length > 0 && (
        <Group label="Older chats" sessions={groups.older} activeId={activeId} onSelect={handleSelect} onDropOnChat={handleDropOnChat} onDropOut={handleDropOut} />
      )}
    </div>
  );
}

function Group({
  label,
  sessions,
  activeId,
  onSelect,
  onDropOnChat,
  onDropOut,
}: {
  label: string;
  sessions: Session[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onDropOnChat: (dragged: Session, target: Session) => void;
  /** Passed for the date groups only. Dropping a foldered chat on one of
   *  them files it back out to the loose list. "Pinned" doesn't take drops
   *  — dropping there would read as "pin this", which isn't what happens. */
  onDropOut?: (dragged: Session) => void;
}) {
  const { over, dropProps } = useChatDrop(
    (dragged) => !!onDropOut && dragged.folder_id !== null,
    (dragged) => onDropOut?.(dragged),
  );
  // "Older" can hold thousands of chats: mounted as they're scrolled to.
  const rows = useGrowingWindow(sessions.length, 60, label);

  return (
    <div>
      {/* The caption — not the whole group — is the drop target. Rows inside
          take drops too, but they mean something else (group these two into
          a folder), so ringing the entire group would promise a behaviour
          most of its area doesn't have. */}
      <div
        {...dropProps}
        data-caption={label}
        className={cn("-mt-1 rounded", CAPTION, over && DROP_RING)}
      >
        {label}
      </div>
      <ul className="space-y-0.5">
        {sessions.slice(0, rows.count).map((s) => (
          <SessionRow
            key={s.id}
            session={s}
            active={s.id === activeId}
            onSelect={onSelect}
            onDropOnChat={onDropOnChat}
          />
        ))}
        {rows.more && <li key={rows.count} ref={rows.sentinelRef} aria-hidden className="h-px" />}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Folders — a section between "Pinned" and the date groups. Folders are
// created by dragging one chat row onto another, are flat (never nested),
// and start collapsed; the open set is persisted in localStorage. The ones
// routines file their runs in are listed the same way, under "Routines".
// ---------------------------------------------------------------------------

function FolderSection({
  label,
  folders,
  byFolder,
  openFolders,
  activeId,
  onToggle,
  onSelect,
  onDropOnChat,
  onDropInFolder,
}: {
  label: string;
  folders: Folder[];
  byFolder: Map<string, Session[]>;
  openFolders: Set<string>;
  activeId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  onDropOnChat: (dragged: Session, target: Session) => void;
  onDropInFolder: (dragged: Session, folder: Folder) => void;
}) {
  return (
    <div>
      <div data-caption={label} className="px-3 pb-1 select-none eyebrow text-foreground/40">
        {label}
      </div>
      <ul className="space-y-0.5">
        {folders.map((f) => (
          <FolderRow
            key={f.id}
            folder={f}
            sessions={byFolder.get(f.id) ?? []}
            open={openFolders.has(f.id)}
            activeId={activeId}
            onToggle={onToggle}
            onSelect={onSelect}
            onDropOnChat={onDropOnChat}
            onDropInFolder={onDropInFolder}
          />
        ))}
      </ul>
    </div>
  );
}

function FolderRow({
  folder,
  sessions,
  open,
  activeId,
  onToggle,
  onSelect,
  onDropOnChat,
  onDropInFolder,
}: {
  folder: Folder;
  sessions: Session[];
  open: boolean;
  activeId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  onDropOnChat: (dragged: Session, target: Session) => void;
  onDropInFolder: (dragged: Session, folder: Folder) => void;
}) {
  const renameFolder = useChatStore((s) => s.renameFolder);
  const removeFolder = useChatStore((s) => s.removeFolder);
  const { confirm, prompt } = useConfirm();
  const [menuOpen, setMenuOpen] = useState(false);

  // The whole block — header plus the expanded children — takes drops, so
  // the user doesn't have to hit the header exactly. Rows inside stop
  // propagation when they accept a drop themselves.
  const { over, dropProps } = useChatDrop(
    (dragged) => dragged.folder_id !== folder.id,
    (dragged) => onDropInFolder(dragged, folder),
  );

  const count = `${sessions.length} chat${sessions.length === 1 ? "" : "s"}`;
  const unread = useChatStore((s) => sessions.some((x) => s.unread[x.id]));

  return (
    <li {...dropProps} className={cn("rounded-lg", over && DROP_RING)}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`${open ? "Collapse" : "Expand"} folder: ${folder.name} (${count})${unread ? " — unread reply" : ""}`}
        className={cn(
          "group/row relative flex items-center rounded-lg px-3 py-2 text-[13px] font-medium text-foreground/75 cursor-pointer transition-colors hover:bg-foreground/[0.07] hover:text-foreground overflow-hidden",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
        onClick={() => onToggle(folder.id)}
        onKeyDown={(e) => {
          if (
            e.target === e.currentTarget &&
            (e.key === "Enter" || e.key === " ")
          ) {
            e.preventDefault();
            onToggle(folder.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuOpen(true);
        }}
      >
        {open ? (
          <ChevronDown className="mr-1 h-3.5 w-3.5 shrink-0 text-foreground/45" />
        ) : (
          <ChevronRight className="mr-1 h-3.5 w-3.5 shrink-0 text-foreground/45" />
        )}
        {open ? (
          <FolderOpen className="mr-1.5 h-4 w-4 shrink-0 text-foreground/55" />
        ) : (
          <FolderIcon className="mr-1.5 h-4 w-4 shrink-0 text-foreground/55" />
        )}
        <span className={cn("min-w-0 flex-1 truncate", unread ? "mr-9" : "mr-6")}>{folder.name}</span>

        {/* Chat count, after the dot of an unread chat inside. They share the
            right slot with the kebab, the way that dot does on a chat row:
            visible at rest, out of the way on hover. */}
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center gap-1.5 text-2xs tabular-nums text-foreground/40 transition-opacity",
            menuOpen ? "opacity-0" : "opacity-100 group-hover/row:opacity-0",
          )}
        >
          {unread && <UnreadDot />}
          {sessions.length}
        </span>

        <span
          className={cn(
            "pointer-events-none absolute right-0 top-0 h-full w-10 bg-gradient-to-l from-foreground/[0.07] to-transparent transition-opacity",
            menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
          )}
        />
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              className={cn(
                "absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 hover:bg-foreground/10 transition-opacity z-10",
                menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
              )}
              onClick={(e) => e.stopPropagation()}
              aria-label={`Actions for folder: ${folder.name}`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuLabel>Folder</DropdownMenuLabel>
            <DropdownMenuItem
              onSelect={() =>
                void (async () => {
                  const name = await prompt({
                    title: "Rename folder",
                    defaultValue: folder.name,
                    placeholder: "Folder name",
                    maxLength: MAX_FOLDER_NAME_LENGTH,
                    confirmLabel: "Rename",
                  });
                  const trimmed = name?.trim();
                  if (trimmed && trimmed !== folder.name) {
                    await renameFolder(folder.id, trimmed);
                  }
                })()
              }
            >
              <Pencil className="h-4 w-4" /> Rename
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() =>
                void (async () => {
                  const ok = await confirm({
                    title: "Delete this folder?",
                    body:
                      sessions.length > 0
                        ? `“${folder.name}” will be removed. The ${count} inside ${sessions.length === 1 ? "is" : "are"} kept — ${sessions.length === 1 ? "it moves" : "they move"} back to the main list.`
                        : `“${folder.name}” is empty and will be removed.`,
                    confirmLabel: "Delete folder",
                    destructive: true,
                  });
                  if (!ok) return;
                  await removeFolder(folder.id);
                  if (open) onToggle(folder.id);
                })()
              }
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-4 w-4" /> Delete folder
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {open &&
        (sessions.length > 0 ? (
          <ul className="space-y-0.5 pl-3">
            {sessions.map((s) => (
              <SessionRow
                key={s.id}
                session={s}
                active={s.id === activeId}
                onSelect={onSelect}
                onDropOnChat={onDropOnChat}
              />
            ))}
          </ul>
        ) : (
          <p className="py-1.5 pl-9 pr-3 text-xs text-foreground/40">
            Empty — drag a chat here.
          </p>
        ))}
    </li>
  );
}

/** "Move to folder ▸": every folder, a new one, and out of the one it's in.
 *  Dragging and `/folder` were the only ways in, neither of them from the
 *  keyboard or the menu. Mounted only while the menu is open, so the rows
 *  don't each subscribe to the folder list. */
function ChatFolderSubmenu({ session }: { session: Pick<Session, "id" | "title" | "folder_id"> }) {
  const folders = useChatStore((s) => s.folders);
  const { prompt } = useConfirm();

  const move = async (folderId: string | null) => {
    if (folderId === session.folder_id) return;
    try {
      await useChatStore.getState().moveToFolder(session.id, folderId);
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't move this chat",
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };
  const newFolder = async () => {
    const name = await prompt({
      title: "New folder",
      body: `“${session.title || "Untitled"}” will be moved into it.`,
      defaultValue: "New folder",
      placeholder: "Folder name",
      maxLength: MAX_FOLDER_NAME_LENGTH,
      confirmLabel: "Create folder",
    });
    const trimmed = name?.trim();
    if (!trimmed) return;
    try {
      const folder = await useChatStore.getState().createFolderWith(trimmed, [session.id]);
      // Opened, as one made by dropping a chat on another is (`ChatList`).
      window.dispatchEvent(new CustomEvent("loach:open-folder", { detail: folder.id }));
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't create the folder",
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <FolderInput className="h-4 w-4" />
        Move to folder
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-72 min-w-[180px] overflow-y-auto">
        {folders.map((f) => (
          <DropdownMenuItem
            key={f.id}
            role="menuitemradio"
            aria-checked={session.folder_id === f.id}
            onSelect={() => void move(f.id)}
          >
            <span className="min-w-0 truncate">{f.name}</span>
            {session.folder_id === f.id && <Check className="ml-auto h-3.5 w-3.5 shrink-0" />}
          </DropdownMenuItem>
        ))}
        {folders.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => void newFolder()}>
          <FolderPlus className="h-4 w-4" /> New folder…
        </DropdownMenuItem>
        {session.folder_id && (
          <DropdownMenuItem onSelect={() => void move(null)}>
            <FolderMinus className="h-4 w-4" /> Remove from folder
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The accent dot of a chat with an unread reply, and of a folder with one
 *  inside. */
function UnreadDot() {
  return <span className="block h-2 w-2 rounded-full bg-primary shadow-[0_0_4px_hsl(var(--primary)/0.55)]" />;
}

const SessionRow = memo(function SessionRowImpl({
  session,
  active,
  onSelect,
  onDropOnChat,
}: {
  session: Session;
  active: boolean;
  onSelect: (id: string) => void;
  onDropOnChat: (dragged: Session, target: Session) => void;
}) {
  // Actions, read without subscribing: every subscription's selector runs
  // on each store write (each streaming flush), times every row.
  const { rename, pin: pinChat, setLabel, archive: archiveChat, remove } = useChatStore.getState();
  const labelDef = findChatLabel(session.label);
  const { confirm } = useConfirm();
  const [dragging, setDragging] = useState(false);
  const { over, dropProps } = useChatDrop(
    (dragged) =>
      dragged.id !== session.id &&
      // Already in the same folder — the drop would be a no-op, so decline
      // and let the folder block underneath show the (also inert) state.
      !(dragged.folder_id !== null && dragged.folder_id === session.folder_id),
    (dragged) => onDropOnChat(dragged, session),
  );
  // Per-row activity flags. `generating` is true if this session has the
  // running stream OR is parked in the queue waiting for it. `unread` is
  // a sticky flag set by the store when an assistant turn finishes on a
  // session the user wasn't viewing — cleared by `selectSession`.
  // We keep generating winning over unread: a chat that's still streaming
  // hasn't produced a "new reply to read" yet, so the spinner is the
  // truthful signal.
  const generating = useChatStore(
    (s) =>
      (s.runningTask?.sessionId === session.id && s.isStreaming) ||
      s.queue.some((t) => t.sessionId === session.id),
  );
  const unread = useChatStore((s) => !!s.unread[session.id]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  const [menuOpen, setMenuOpen] = useState(false);
  // The title the row mounted with: one that changes after (the model's
  // title replacing the first message's) fades in instead of jumping.
  const [mountedTitle] = useState(session.title);

  // Seed the draft from the live title at the moment editing begins. Rows
  // mount before a new chat is auto-titled, so the initial
  // `useState(session.title)` ("New chat") would otherwise be committed on a
  // click-away the user never meant as a rename — silently reverting the
  // auto-title. Done in the trigger (not an effect on `session.title`) so an
  // auto-title or a rename from another surface landing MID-edit can't
  // clobber a half-typed draft.
  const beginRename = () => {
    setDraft(session.title);
    setEditing(true);
  };

  if (editing) {
    return (
      <li>
        <Input
          autoFocus
          maxLength={MAX_TITLE_LENGTH}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            setEditing(false);
            if (draft.trim() && draft !== session.title) {
              void rename(session.id, draft.trim());
            }
          }}
          onKeyDown={(e) => {
            // The Enter that confirms an IME candidate isn't the rename's.
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") {
              setDraft(session.title);
              setEditing(false);
            }
          }}
          className="h-8 text-sm"
        />
      </li>
    );
  }

  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        draggable
        {...dropProps}
        onDragStart={(e) => {
          draggedChatId = session.id;
          setDragging(true);
          // Backstop for the row's own `onDragEnd`: this row may unmount
          // mid-drag (it regroups as soon as the move persists), and React's
          // delegated handler never fires for a detached node. The window
          // listener outlives the row, so the module flag can't be stranded
          // into the next drag.
          window.addEventListener(
            "dragend",
            () => {
              draggedChatId = null;
            },
            { once: true, capture: true },
          );
          // The payload is never read back (see `draggedChatId`), but a
          // drag needs *some* data to start, and this custom type keeps
          // the composer's textarea from accepting the row as text.
          e.dataTransfer.setData(CHAT_DRAG_MIME, session.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => {
          draggedChatId = null;
          setDragging(false);
        }}
        // The dot's own `role="img"` label never reaches a screen reader
        // here — an explicit aria-label on a role="button" replaces its
        // contents — so the colour has to be spelled out in this string.
        aria-label={`Open chat: ${session.title || "Untitled"}${
          labelDef ? ` (${labelDef.name} label)` : ""
        }${generating ? " — generating reply" : unread ? " — unread reply" : ""}`}
        className={cn(
          "group/row relative flex items-center rounded-lg px-3 py-2 text-[13px] text-foreground/75 cursor-pointer transition-colors hover:bg-foreground/[0.07] hover:text-foreground overflow-hidden",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          active && "bg-foreground/[0.10] text-foreground",
          dragging && "opacity-40",
          over && DROP_RING,
        )}
        onClick={() => onSelect(session.id)}
        onKeyDown={(e) => {
          // Only when the row itself is focused — not when Enter/Space bubbles
          // up from the nested kebab trigger (Radix activates it on those keys).
          if (
            e.target === e.currentTarget &&
            (e.key === "Enter" || e.key === " ")
          ) {
            e.preventDefault();
            onSelect(session.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuOpen(true);
        }}
      >
        <ChatLabelDot label={session.label} className="mr-1.5" />
        {session.pinned_at && (
          <Pin className="mr-1.5 h-3 w-3 shrink-0 text-foreground/35" />
        )}
        {session.forked_from_session_id && !session.pinned_at && (
          <GitFork
            className="mr-1.5 h-3 w-3 shrink-0 text-foreground/35"
            aria-label="Forked chat"
          />
        )}
        {session.space_id &&
          !session.pinned_at &&
          !session.forked_from_session_id && (
            <Layers className="mr-1.5 h-3 w-3 shrink-0 text-foreground/35" />
          )}
        <span
          key={session.title}
          className={cn(
            "min-w-0 flex-1 truncate",
            session.title !== mountedTitle && "animate-in fade-in duration-500",
          )}
        >
          {session.title}
        </span>

        {/* Activity indicator — shares the right-side slot with the kebab.
            When the row isn't hovered (and the menu isn't open), this is
            visible: a spinner if the chat is still generating, an accent
            dot if it has unread assistant content. On hover the kebab
            takes the slot and the indicator fades out. */}
        {(generating || unread) && (
          <span
            // `aria-hidden` wins over `aria-label`, so the label here was
            // dead code and the state never reached assistive tech at all.
            // It's folded into the row's own `aria-label` instead — see
            // the `role="button"` above.
            aria-hidden
            className={cn(
              "pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 transition-opacity",
              menuOpen
                ? "opacity-0"
                : "opacity-100 group-hover/row:opacity-0",
            )}
          >
            {generating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            ) : (
              <UnreadDot />
            )}
          </span>
        )}

        {/* Fade gradient under the kebab so the truncated title doesn't
            butt up against the icon when it appears on hover. */}
        <span
          className={cn(
            "pointer-events-none absolute right-0 top-0 h-full w-10 bg-gradient-to-l to-transparent transition-opacity",
            active ? "from-foreground/[0.10]" : "from-foreground/[0.07]",
            menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
          )}
        />
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              className={cn(
                "absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 hover:bg-foreground/10 transition-opacity z-10",
                menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
              )}
              onClick={(e) => e.stopPropagation()}
              // Distinguish from the chat-header kebab which carries the
              // same icon and lives on the same page. Screen readers
              // otherwise hear three "Chat actions" buttons (two sidebar
              // rows + the header) with no way to tell which one's which.
              aria-label={`Actions for chat: ${session.title || "Untitled"}`}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuLabel>Chat</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => pinChat(session.id, !session.pinned_at)}>
              {session.pinned_at ? (
                <>
                  <PinOff className="h-4 w-4" /> Unpin
                </>
              ) : (
                <>
                  <Pin className="h-4 w-4" /> Pin this chat
                </>
              )}
            </DropdownMenuItem>
            <ChatLabelSubmenu
              value={session.label}
              onSelect={(label) => void setLabel(session.id, label)}
            />
            <ChatSpaceSubmenu session={session} />
            <DropdownMenuItem onSelect={beginRename}>
              <Pencil className="h-4 w-4" /> Rename
            </DropdownMenuItem>
            <ChatFolderSubmenu session={session} />
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void archiveChat(session.id, true)}>
              <Archive className="h-4 w-4" /> Move to archive
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void (async () => {
                  const ok = await confirm(deleteChatConfirm(session.title));
                  if (ok) await remove(session.id);
                })()
              }
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
});
