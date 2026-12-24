import { Bookmark, BookmarkPlus, PenLine } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { openInWriter } from "@/lib/openInWriter";
import { useLibraryStore } from "@/stores/libraryStore";
import { useSnippetStore } from "@/stores/snippetStore";

const ITEM = "gap-2.5 px-3 py-2 text-foreground/85 focus:text-foreground";

/** A Library title for a saved message: its first heading or line, trimmed. */
function titleOf(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").replace(/[*_`]/g, "").trim())
      .find((l) => l.length > 0) ?? "Saved message";
  return line.length > 70 ? `${line.slice(0, 70).trimEnd()}…` : line;
}

/** The places a message's text can go, in its `…` menu: the same for the
 *  user's own messages, replies and Arena's replies. */
export function MessageTextItems({ text, streaming = false }: { text: string; streaming?: boolean }) {
  // Not while it's being written: they'd store what has arrived so far, and
  // saving the finished reply later made a second Library item.
  const wait = { disabled: streaming, title: streaming ? "Wait for the reply to finish" : undefined, className: ITEM };
  return (
    <>
      <DropdownMenuItem
        onSelect={() =>
          void useLibraryStore.getState().saveToLibrary({
            kind: "text",
            title: titleOf(text),
            mime: "text/markdown",
            media: "text",
            content: text,
            size: new TextEncoder().encode(text).length,
          })
        }
        {...wait}
      >
        <BookmarkPlus className="h-4 w-4 text-foreground/60" />
        Save to Library
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void openInWriter(text, "markdown")} {...wait}>
        <PenLine className="h-4 w-4 text-foreground/60" />
        Open in Writer
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => useSnippetStore.getState().openDialog({ seedPrompt: text })} {...wait}>
        <Bookmark className="h-4 w-4 text-foreground/60" />
        Save as Snippet
      </DropdownMenuItem>
    </>
  );
}
