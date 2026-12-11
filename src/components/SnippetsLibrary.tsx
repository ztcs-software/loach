import { useMemo, useState } from "react";
import {
  Cpu,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  SlidersHorizontal,
  SquareTerminal,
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useConfirm } from "@/components/ConfirmDialog";
import { SpaceSubmenu } from "@/components/ChatSpaceMenu";
import { DEFAULT_MODEL_LABEL } from "@/components/DefaultModelPicker";
import { SnippetVariablesPanel } from "@/components/SnippetVariablesPanel";
import { useChatStore } from "@/stores/chatStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { expandAndPrimeSnippet } from "@/lib/runSnippet";
import { pickSuggestionSet } from "@/lib/homePills";
import { openExternal } from "@/lib/tauri";
import { cn, relativeTime } from "@/lib/utils";
import type { Snippet } from "@/types";

const PROMPT_GALLERY_URL = "https://loach.dev/prompt-gallery/";

/**
 * Full-canvas browse-and-act surface for saved prompts. Each snippet is a
 * tile with a prominent `Run` button so the dominant action (start a chat
 * pre-filled with this prompt) is always one click away. Edit / Delete sit
 * behind a `⋯` menu so they don't compete visually.
 *
 * Reached via the "Snippets" rail tab in the sidebar — when that tab is
 * active the sidebar collapses to its icon rail and this view fills the
 * canvas. See `App.tsx` for the routing.
 */
export function SnippetsLibrary() {
  const { confirm } = useConfirm();
  const snippets = useSnippetStore((s) => s.snippets);
  const openDialog = useSnippetStore((s) => s.openDialog);
  const remove = useSnippetStore((s) => s.remove);
  const hydrated = useSnippetStore((s) => s.hydrated);
  const loadError = useSnippetStore((s) => s.error);
  const hydrate = useSnippetStore((s) => s.hydrate);
  const newSession = useChatStore((s) => s.newSession);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);

  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const sorted = useMemo(
    () =>
      [...snippets]
        .filter((s) => !q || s.title.toLowerCase().includes(q) || s.prompt.toLowerCase().includes(q))
        .sort((a, b) => b.updated_at - a.updated_at),
    [snippets, q],
  );

  // `spaceId` runs it in a new chat inside that Space ("Run in Space ▸"),
  // so the chat also gets the Space's instructions, sources and memory. A
  // model pinned on the snippet still wins over the Space's default.
  const runSnippet = async (snippet: Snippet, spaceId: string | null = null) => {
    // `expandAndPrimeSnippet` substitutes built-ins + custom globals; if any
    // `{{VAR}}` is still unresolved it opens the fill-blanks dialog first.
    // The chat is only created once the prompt is final, so cancelling that
    // dialog leaves the user here instead of in an empty chat.
    await expandAndPrimeSnippet(snippet, async () => {
      // Land the user on the chats canvas so primeComposer's draft has a
      // place to render. Without this the new session would mount under the
      // still-active "snippets" tab and the chat surface would never appear.
      setViewingSpace(null);
      setSidebarTab("chats");
      await newSession({
        spaceId,
        provider: snippet.provider ?? undefined,
        model: snippet.model ?? undefined,
      });
    });
  };

  const handleDelete = async (snippet: Snippet) => {
    const ok = await confirm({
      title: `Delete “${snippet.title}”?`,
      body: "This snippet will be removed permanently.",
      confirmLabel: "Delete snippet",
      destructive: true,
    });
    if (ok) void remove(snippet.id);
  };

  return (
    <Page>
      <PageHeader
        icon={SquareTerminal}
        title="Snippets"
        description="Reusable prompts. Run one to start a fresh chat with the prompt filled in — and its model already picked, if it has one."
        actions={
          <>
            <Button variant="ghost" onClick={() => void openExternal(PROMPT_GALLERY_URL)}>
              Prompt gallery
              <ExternalLink />
            </Button>
            <Button
              variant="outline"
              onClick={() => useUIStore.getState().setPillCustomizerSet(pickSuggestionSet())}
              title="Pin snippets to the pills under the message box on a new chat"
            >
              <SlidersHorizontal />
              New-chat pills
            </Button>
            <Button onClick={() => openDialog("new")}>
              <Plus />
              New snippet
            </Button>
          </>
        }
      />

      <SnippetVariablesPanel />

      {!hydrated ? (
        <LoadingGrid />
      ) : loadError ? (
        <ErrorState message={loadError} onRetry={() => void hydrate()} />
      ) : snippets.length === 0 ? (
        <EmptyState
          icon={<SquareTerminal className="h-7 w-7 text-foreground/45" />}
          title="No snippets yet"
          description="Save a prompt you send often — code review checklists, summary templates, persona setups — and run it with one click later."
          action={
            <Button onClick={() => openDialog("new")}>
              <Plus />
              Create your first snippet
            </Button>
          }
        />
      ) : (
        <>
          <PageToolbar>
            <PageCount count={snippets.length} one="snippet" many="snippets" />
            <PageSearch value={query} onChange={setQuery} label="Search snippets" />
          </PageToolbar>
          {sorted.length === 0 ? (
            <NoResults>No snippets match your search.</NoResults>
          ) : (
            <div className={PAGE_GRID}>
              {sorted.map((snippet) => (
                <SnippetCard
                  key={snippet.id}
                  snippet={snippet}
                  onRun={() => void runSnippet(snippet)}
                  onRunInSpace={(spaceId) => void runSnippet(snippet, spaceId)}
                  onEdit={() => openDialog(snippet)}
                  onDelete={() => handleDelete(snippet)}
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

function SnippetCard({
  snippet,
  onRun,
  onRunInSpace,
  onEdit,
  onDelete,
}: {
  snippet: Snippet;
  onRun: () => void;
  onRunInSpace: (spaceId: string) => void;
  /** Tile body click + kebab "Edit" both use this — opens the snippet
   *  editor dialog. The "Run" footer button is the dominant verb so it
   *  stays separate. */
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <article
      className={cn(
        "group relative flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025]",
        "p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]",
      )}
    >
      {/* Edit is a button stretched over the card, under its Run and ⋯
          buttons: the card itself as a `role="button"` flattened them into
          it, and a screen reader never reached them. */}
      <button
        type="button"
        onClick={onEdit}
        aria-label={`Edit snippet: ${snippet.title}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      />
      {/* Title + actions menu */}
      <header className="flex items-start justify-between gap-2">
        <h3 className="line-clamp-1 flex-1 text-[15px] font-semibold text-foreground/90">
          {snippet.title}
        </h3>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Snippet actions"
              className={cn(
                "relative -m-1 rounded-md p-1 text-foreground/45 transition-opacity hover:bg-foreground/10 hover:text-foreground",
                menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onRun}>
              <Play className="h-4 w-4" /> Run
            </DropdownMenuItem>
            <SpaceSubmenu
              label="Run in Space"
              icon={<Play className="h-4 w-4" />}
              onSelect={onRunInSpace}
            />
            <DropdownMenuItem onSelect={onEdit}>
              <Pencil className="h-4 w-4" /> Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={onDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {/* Prompt body — fenced look so it reads as code/template, not chrome. */}
      <p className="mt-3 line-clamp-4 whitespace-pre-wrap text-[12.5px] leading-relaxed text-foreground/60">
        {snippet.prompt}
      </p>

      {/* Spacer keeps the footer pinned to the bottom even when prompts vary in
          length, so the Run buttons line up across rows. */}
      <div className="flex-1" />

      {/* Footer: meta on the left, Run on the right */}
      <footer className="mt-4 flex items-center justify-between gap-2 border-t border-foreground/[0.06] pt-3">
        <div className="flex min-w-0 items-center gap-2 text-[10.5px] text-foreground/45">
          {snippet.provider && snippet.model ? (
            <span
              className="inline-flex max-w-[16ch] items-center gap-1 truncate rounded-full bg-foreground/[0.06] px-2 py-0.5 text-foreground/65"
              title={`${snippet.provider} · ${snippet.model}`}
            >
              <Cpu className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{snippet.model}</span>
            </span>
          ) : (
            <span className="italic text-foreground/40">{DEFAULT_MODEL_LABEL}</span>
          )}
          <span aria-hidden className="text-foreground/25">
            ·
          </span>
          <span className="truncate" title={new Date(snippet.updated_at).toLocaleString()}>
            {relativeTime(snippet.updated_at)}
          </span>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={onRun}
          className="relative h-8 gap-1 rounded-lg px-3 text-xs"
        >
          <Play className="h-3 w-3 fill-current" />
          Run
        </Button>
      </footer>
    </article>
  );
}
