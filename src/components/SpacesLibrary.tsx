import { useMemo, useState } from "react";
import {
  Layers,
  MessageSquareText,
  MoreHorizontal,
  Plus,
  SquarePen,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorState,
  LoadingGrid,
  NoResults,
  PAGE_GRID,
  Page,
  PageCount,
  PageHeader,
  PageSearch,
  PageToolbar,
} from "@/components/ui/page";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ConfirmDialog";
import { useChatStore } from "@/stores/chatStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { cn, relativeTime } from "@/lib/utils";
import type { Space } from "@/types";
import { deleteSpaceConfirm } from "@/lib/confirmations";
import { notifyOnFail } from "@/stores/toastStore";

/**
 * Full-canvas browse surface for Spaces, built from the shared page pieces
 * (`ui/page`) like every other page. The dominant action here is `Open`
 * (drop into the Space's detail view), so that's the tile itself.
 *
 * Reached via the "Spaces" rail tab in the sidebar — when active the sidebar
 * collapses to the icon rail so the library is the only thing competing for
 * the user's attention. See `App.tsx` for the routing decision.
 */
export function SpacesLibrary() {
  const { confirm } = useConfirm();
  const spaces = useSpaceStore((s) => s.spaces);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setFormOpen = useSpaceStore((s) => s.setSpaceFormOpen);
  const removeSpace = useSpaceStore((s) => s.deleteSpace);
  const hydrated = useSpaceStore((s) => s.hydrated);
  const loadError = useSpaceStore((s) => s.error);
  const hydrate = useSpaceStore((s) => s.hydrate);
  const sessions = useChatStore((s) => s.sessions);
  const newSession = useChatStore((s) => s.newSession);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);

  // Per-space chat counts (live conversations only — archived chats aren't a
  // useful "freshness" signal). Memoized once per session list so we don't
  // re-walk the array per tile render.
  const chatCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of sessions) {
      if (s.archived_at) continue;
      if (!s.space_id) continue;
      counts[s.space_id] = (counts[s.space_id] ?? 0) + 1;
    }
    return counts;
  }, [sessions]);

  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const sorted = useMemo(
    () =>
      [...spaces]
        .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .sort((a, b) => b.updated_at - a.updated_at),
    [spaces, q],
  );

  const handleDelete = async (space: Space) => {
    const ok = await confirm(deleteSpaceConfirm(space.name));
    if (ok) void removeSpace(space.id);
  };

  // Land on the chats canvas first so the new session's composer has a place
  // to render, then create the session bound to this space. The setViewingSpace
  // call clears any leftover space-detail state — we don't want to drop into
  // SpaceView, we want the chat itself.
  const newChatInSpace = (space: Space) => {
    setViewingSpace(null);
    setSidebarTab("chats");
    notifyOnFail(newSession({ spaceId: space.id }), "start a chat in this Space");
  };

  return (
    <Page>
      <PageHeader
        icon={Layers}
        title="Spaces"
        description="Group chats around a project. Chats in a Space share its instructions, reference sources and memory — for ongoing work that needs the same context every time."
        actions={
          <Button onClick={() => setFormOpen(true)}>
            <Plus />
            New Space
          </Button>
        }
      />

      {!hydrated ? (
        <LoadingGrid />
      ) : loadError ? (
        <ErrorState message={loadError} onRetry={() => void hydrate()} />
      ) : spaces.length === 0 ? (
        <EmptyState
          icon={<Layers className="h-7 w-7 text-foreground/45" />}
          title="No Spaces yet"
          description="Create a Space for a project, a topic, or a long-running thread of work. Drop in reference sources and Loach will pull from them in every chat inside the Space."
          action={
            <Button onClick={() => setFormOpen(true)}>
              <Plus />
              Create your first Space
            </Button>
          }
        />
      ) : (
        <>
          <PageToolbar>
            <PageCount count={spaces.length} one="Space" many="Spaces" />
            <PageSearch value={query} onChange={setQuery} label="Search Spaces" />
          </PageToolbar>
          {sorted.length === 0 ? (
            <NoResults>No Spaces match your search.</NoResults>
          ) : (
            <div className={PAGE_GRID}>
              {sorted.map((space) => (
                <SpaceCard
                  key={space.id}
                  space={space}
                  chatCount={chatCounts[space.id] ?? 0}
                  onOpen={() => setViewingSpace(space.id)}
                  onNewChat={() => newChatInSpace(space)}
                  onDelete={() => handleDelete(space)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Tile
// ---------------------------------------------------------------------------

function SpaceCard({
  space,
  chatCount,
  onOpen,
  onNewChat,
  onDelete,
}: {
  space: Space;
  chatCount: number;
  /** Tile body click + kebab "Open" both use this — drops the user
   *  into SpaceView for the space's instructions / files / chat list. */
  onOpen: () => void;
  /** Footer button — creates a fresh chat scoped to this space and lands
   *  the user on the chat canvas. */
  onNewChat: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const hasInstructions = space.instructions.trim().length > 0;
  // "Clickable card with nested menu" is a WAI-flagged pattern (interactive
  // descendants inside an interactive parent). We accept the trade-off
  // here because the alternative — a stretched-link overlay button — adds
  // a separate tab stop per tile that does nothing useful. To keep screen
  // readers from getting confused, the parent uses `role="button"` with an
  // explicit aria-label naming the space, the kebab button below uses
  // `aria-label="Space actions"` and `e.stopPropagation()` so it doesn't
  // double-fire `onOpen`, and the menu items announce themselves
  // individually via their own labels.
  return (
    <article
      role="button"
      tabIndex={0}
      aria-label={`Open Space: ${space.name}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        // Only the card's own keys: Enter on its New chat or ⋯ button (or a
        // menu item, which bubbles here through the portal) belongs to that
        // control — a keyboard Delete used to open the Space as well.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "group relative flex h-full cursor-pointer flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025]",
        "p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
      )}
    >
      {/* Title + actions menu */}
      <header className="flex items-start justify-between gap-2">
        <h3 className="line-clamp-1 flex-1 text-[15px] font-semibold text-foreground/90">
          {space.name}
        </h3>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Space actions"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                "-m-1 rounded-md p-1 text-foreground/45 transition-opacity hover:bg-foreground/10 hover:text-foreground",
                menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem onSelect={onOpen}>
              <Layers className="h-4 w-4" /> Open
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onNewChat}>
              <SquarePen className="h-4 w-4" /> New chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={onDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {/* Description (or a quiet placeholder when empty so cards stay aligned) */}
      <p
        className={cn(
          "mt-2 line-clamp-3 text-[13px] leading-relaxed",
          space.description ? "text-foreground/60" : "italic text-foreground/35",
        )}
      >
        {space.description || "No description"}
      </p>

      <div className="flex-1" />

      {/* Footer: meta on the left, Open on the right */}
      <footer className="mt-4 flex items-center justify-between gap-2 border-t border-foreground/[0.06] pt-3">
        <div className="flex min-w-0 items-center gap-2 text-[10.5px] text-foreground/45">
          <span
            className="inline-flex items-center gap-1 truncate"
            title={`${chatCount} live chat${chatCount === 1 ? "" : "s"} in this Space`}
          >
            <MessageSquareText className="h-3 w-3 shrink-0" />
            {chatCount}
          </span>
          {hasInstructions && (
            <>
              <span aria-hidden className="text-foreground/25">
                ·
              </span>
              <span className="truncate" title="Has custom instructions">
                Instructions
              </span>
            </>
          )}
          <span aria-hidden className="text-foreground/25">
            ·
          </span>
          <span
            className="truncate"
            title={new Date(space.updated_at).toLocaleString()}
          >
            {relativeTime(space.updated_at)}
          </span>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={(e) => {
            // Stop propagation so the tile-level onClick doesn't ALSO
            // navigate to the SpaceView — the user wants the chat canvas,
            // not the space's detail page.
            e.stopPropagation();
            onNewChat();
          }}
          className="h-8 gap-1 rounded-lg px-3 text-xs"
        >
          <SquarePen className="h-3 w-3" />
          New chat
        </Button>
      </footer>
    </article>
  );
}
