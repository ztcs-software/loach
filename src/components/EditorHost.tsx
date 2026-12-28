import { useState } from "react";
import { selectAll } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { ClipboardPaste, Copy, type LucideIcon, Scissors, TextSelect } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatShortcut } from "@/lib/shortcuts";
import { readClipboardText } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { notifyOnFail } from "@/stores/toastStore";

/** The element Writer's editor or the code canvas's goes in, with the
 *  right-click menu of its text. */
export function EditorHost({
  ref,
  viewRef,
  className,
}: {
  ref: React.Ref<HTMLDivElement>;
  viewRef: React.RefObject<EditorView | null>;
  className?: string;
}) {
  const [menuAt, setMenuAt] = useState({ x: 0, y: 0 });
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <div
      ref={ref}
      onContextMenu={(e) => {
        const view = viewRef.current;
        // The find bar's fields keep the web view's menu, and so does the
        // Menu key: that one has the spelling suggestions.
        if (e.button !== 2 || !view?.contentDOM.contains(e.target as Node)) return;
        e.preventDefault();
        // The editor may not know yet that the click moved the cursor.
        const at = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
        const { from, to } = view.state.selection.main;
        if (at < from || at > to) view.dispatch({ selection: { anchor: at } });
        const box = e.currentTarget.getBoundingClientRect();
        setMenuAt({ x: e.clientX - box.left, y: e.clientY - box.top });
        setMenuOpen(true);
      }}
      className={cn("relative", className)}
    >
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-hidden
            tabIndex={-1}
            className="pointer-events-none absolute h-0 w-0 opacity-0"
            style={{ left: menuAt.x, top: menuAt.y }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          collisionPadding={8}
          className="min-w-[200px]"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            viewRef.current?.focus();
          }}
        >
          <EditItems viewRef={viewRef} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** What the right-click menu does with the text. */
function EditItems({ viewRef }: { viewRef: React.RefObject<EditorView | null> }) {
  const view = viewRef.current;
  if (!view) return null;
  const { from, to } = view.state.selection.main;
  const copy = () => navigator.clipboard.writeText(view.state.sliceDoc(from, to));
  const replace = (text: string, userEvent: string) =>
    view.dispatch(view.state.replaceSelection(text), { userEvent, scrollIntoView: true });
  const paste = async () => {
    const text = await readClipboardText();
    if (text) replace(text, "input.paste");
  };
  const item = (label: string, Icon: LucideIcon, key: string, disabled: boolean, onSelect: () => void) => (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect}>
      <Icon className="h-4 w-4 text-foreground/60" />
      {label}
      <span className="ml-auto pl-6 text-xs text-foreground/45">{formatShortcut({ mod: true, keys: [key] })}</span>
    </DropdownMenuItem>
  );
  return (
    <>
      {item("Cut", Scissors, "x", from === to, () => notifyOnFail(copy().then(() => replace("", "delete.cut")), "cut"))}
      {item("Copy", Copy, "c", from === to, () => notifyOnFail(copy(), "copy"))}
      {item("Paste", ClipboardPaste, "v", false, () => notifyOnFail(paste(), "paste"))}
      <DropdownMenuSeparator />
      {item("Select all", TextSelect, "a", view.state.doc.length === 0, () => selectAll(view))}
    </>
  );
}
