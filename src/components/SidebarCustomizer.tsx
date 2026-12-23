import { useState } from "react";
import { flushSync } from "react-dom";
import {
  Archive,
  Bot,
  CalendarClock,
  Check,
  Cpu,
  GripVertical,
  Layers,
  Library,
  MessagesSquare,
  PenLine,
  SquareTerminal,
  Swords,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { moveNavEntry, setOnRail, type NavId, type NavLayout } from "@/lib/sidebarNav";
import type { SidebarTab } from "@/stores/uiStore";
import { cn } from "@/lib/utils";

/** The rail's movable entries. `section` is the page an entry opens; one
 *  without opens something else (Archive: its Settings tab). */
export const NAV_ITEMS: Record<NavId, { label: string; icon: LucideIcon; section?: SidebarTab }> = {
  agents: { label: "Agents", icon: Bot, section: "agents" },
  spaces: { label: "Spaces", icon: Layers, section: "spaces" },
  library: { label: "Library", icon: Library, section: "library" },
  models: { label: "Models", icon: Cpu, section: "models" },
  snippets: { label: "Snippets", icon: SquareTerminal, section: "snippets" },
  arena: { label: "Arena", icon: Swords, section: "arena" },
  writer: { label: "Writer", icon: PenLine, section: "writer" },
  routines: { label: "Routines", icon: CalendarClock, section: "routines" },
  archive: { label: "Archive", icon: Archive },
};

/** Stamped on a row's drag so nothing else in the app takes it as a drop. */
const NAV_DRAG_MIME = "application/x-loach-nav";

/**
 * Picks which entries sit on the rail and which under More, and their order:
 * checked ones are on the rail, the rest under More, and dragging a row, or
 * ↑ and ↓ on its handle, moves it. Every change applies as it's made. Opened
 * by right-clicking the rail and from the More menu.
 */
export function SidebarCustomizer({
  open,
  onOpenChange,
  layout,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  layout: NavLayout;
  onChange: (layout: NavLayout) => void;
}) {
  const [dragging, setDragging] = useState<NavId | null>(null);

  const moveByKey = (e: React.KeyboardEvent<HTMLButtonElement>, id: NavId, index: number) => {
    const by = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (!by) return;
    e.preventDefault();
    const handle = e.currentTarget;
    flushSync(() => onChange(moveNavEntry(layout, id, index + by)));
    // Moved in the DOM too, the row may have lost the focus.
    handle.focus();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Customize sidebar</DialogTitle>
          <DialogDescription>
            Unchecked items move under More. Drag to change the order, or press ↑ or ↓ on a row's handle.
          </DialogDescription>
        </DialogHeader>

        <ul className="-mx-2 select-none">
          {/* Chats is the app's own page: always first, never moved. */}
          <li className={cn(ROW, "p-2")} title="Chats always stays first in the sidebar">
            <Box checked disabled label="Chats" />
            <MessagesSquare className="h-[18px] w-[18px] text-foreground/45" />
            <span className="text-sm text-foreground/55">Chats</span>
          </li>
          {layout.order.map((id, index) => {
            const { label, icon: Icon } = NAV_ITEMS[id];
            const onRail = !layout.more.includes(id);
            return (
              <li
                key={id}
                draggable
                onDragStart={(e) => {
                  setDragging(id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData(NAV_DRAG_MIME, id);
                }}
                // The dragged row takes the place of the one under the
                // pointer as soon as it's over it, so the list shows where
                // it lands.
                onDragOver={(e) => {
                  if (!dragging || !e.dataTransfer.types.includes(NAV_DRAG_MIME)) return;
                  e.preventDefault();
                  if (dragging !== id) onChange(moveNavEntry(layout, dragging, index));
                }}
                // Moved here too: a quick drag can let go before the last
                // dragover's move has rendered.
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragging && dragging !== id) onChange(moveNavEntry(layout, dragging, index));
                  setDragging(null);
                }}
                onDragEnd={() => setDragging(null)}
                className={cn(
                  ROW,
                  "group hover:bg-foreground/[0.05]",
                  dragging === id && "opacity-40",
                )}
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 pl-2">
                  <Box checked={onRail} label={`Show ${label} in the sidebar`} onToggle={() => onChange(setOnRail(layout, id, !onRail))} />
                  <Icon className="h-[18px] w-[18px] text-foreground/70" />
                  <span className="text-sm text-foreground/85">{label}</span>
                </label>
                <button
                  type="button"
                  aria-label={`Move ${label}, ${index + 1} of ${layout.order.length}`}
                  aria-keyshortcuts="ArrowUp ArrowDown"
                  title="Drag, or press ↑ or ↓"
                  onKeyDown={(e) => moveByKey(e, id, index)}
                  className="mr-1 cursor-grab rounded-md p-1 text-foreground/30 transition-colors focus-visible:text-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing group-hover:text-foreground/55"
                >
                  <GripVertical className="h-4 w-4" />
                </button>
              </li>
            );
          })}
        </ul>

        <DialogFooter>
          <Button className="rounded-lg" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ROW = "flex items-center gap-3 rounded-xl";

/** A check box drawn like the Library's, the real one underneath for the
 *  keyboard and screen readers. A click reaches it through the row's label. */
function Box({
  checked,
  disabled = false,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle?: () => void;
}) {
  return (
    <span className={cn("relative inline-flex shrink-0", disabled && "opacity-50")}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={onToggle}
        className="peer sr-only"
      />
      <span
        aria-hidden
        className={cn(
          "flex h-5 w-5 items-center justify-center rounded-md border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background",
          checked ? "border-primary bg-primary text-primary-foreground" : "border-foreground/25",
        )}
      >
        {checked && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
      </span>
    </span>
  );
}
