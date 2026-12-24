import { redo, undo } from "@codemirror/commands";
import type { StateCommand } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Italic,
  Link,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Quote,
  Redo2,
  Strikethrough,
  Undo2,
} from "lucide-react";
import { useConfirm } from "@/components/ConfirmDialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatShortcut, IS_MAC } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { linkAddress, setLines, setLink, toggleMark, toggleQuote } from "@/lib/writerFormat";
import { useWriterStore } from "@/stores/writerStore";

const MARKS = [
  { mark: "bold", label: "Bold", icon: Bold, keys: formatShortcut({ mod: true, keys: ["b"] }) },
  { mark: "italic", label: "Italic", icon: Italic, keys: formatShortcut({ mod: true, keys: ["i"] }) },
  { mark: "strike", label: "Strikethrough", icon: Strikethrough },
  { mark: "code", label: "Inline code", icon: Code },
] as const;

const LISTS = [
  { kind: "bullet", label: "Bulleted list", icon: List },
  { kind: "number", label: "Numbered list", icon: ListOrdered },
  { kind: "check", label: "Checklist", icon: ListChecks },
] as const;

const BUTTON =
  "flex h-7 min-w-7 items-center justify-center rounded-lg text-foreground/65 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

/** Undo and redo, and in a text document how the text looks. */
export function WriterToolbar({ isText, view }: { isText: boolean; view: React.RefObject<EditorView | null> }) {
  const format = useWriterStore((s) => s.format);
  const { prompt } = useConfirm();
  const { line } = format;
  const inCode = line === "code";

  const run = (command: StateCommand) => {
    if (!view.current) return;
    command(view.current);
    view.current.focus();
  };

  const link = async () => {
    if (!view.current) return;
    const old = linkAddress(view.current.state);
    const url = await prompt({
      title: old ? "Edit link" : "Add a link",
      body: old ? "Leave the address empty to remove the link." : undefined,
      defaultValue: old,
      placeholder: "https://example.com",
      confirmLabel: old ? "Save" : "Add link",
    });
    // Once the dialog has given the keyboard back.
    setTimeout(() => (url === null ? view.current?.focus() : run(setLink(url.trim()))));
  };

  const button = (label: string, Icon: LucideIcon, onClick: () => void, opts: { keys?: string; on?: boolean; disabled?: boolean } = {}) => (
    <button
      key={label}
      type="button"
      onClick={onClick}
      disabled={opts.disabled}
      aria-label={label}
      aria-pressed={opts.on}
      title={opts.keys ? `${label} (${opts.keys})` : label}
      className={cn(BUTTON, opts.on && "bg-foreground/10 text-foreground")}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
  const divider = <span aria-hidden className="mx-1 h-4 w-px bg-foreground/10" />;

  return (
    <div
      role="toolbar"
      aria-label={isText ? "Formatting" : "Editing"}
      // The editor keeps the keyboard, and what's selected in it.
      onMouseDown={(e) => e.preventDefault()}
      className="mx-auto mb-1.5 flex shrink-0 flex-wrap items-center gap-0.5 rounded-lg border border-foreground/10 bg-foreground/[0.05] p-1"
    >
      {button("Undo", Undo2, () => run(undo), { keys: formatShortcut({ mod: true, keys: ["z"] }), disabled: !format.undo })}
      {button("Redo", Redo2, () => run(redo), {
        keys: formatShortcut(IS_MAC ? { mod: true, shift: true, keys: ["z"] } : { mod: true, keys: ["y"] }),
        disabled: !format.redo,
      })}
      {isText && (
        <>
          {divider}
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={inCode}
              title="Text style"
              className={cn(BUTTON, "w-[6.5rem] justify-between gap-1 px-2 text-xs data-[state=open]:bg-foreground/10")}
            >
              {styleName(typeof line === "number" ? line : 0)}
              <ChevronDown className="h-3 w-3 opacity-60" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                view.current?.focus();
              }}
            >
              {[0, 1, 2, 3].map((level) => (
                <DropdownMenuItem key={level} onSelect={() => run(setLines(level || "text"))}>
                  <Check className={cn("h-3.5 w-3.5", line !== (level || "text") && "invisible")} />
                  <span className={STYLES[level]}>{styleName(level)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {divider}
          {MARKS.map((m) =>
            button(m.label, m.icon, () => run(toggleMark(m.mark)), {
              keys: "keys" in m ? m.keys : undefined,
              on: format[m.mark],
              disabled: inCode,
            }),
          )}
          {button("Link", Link, () => void link(), { on: format.link, disabled: inCode })}
          {divider}
          {LISTS.map((l) => button(l.label, l.icon, () => run(setLines(l.kind)), { on: line === l.kind, disabled: inCode }))}
          {button("Quote", Quote, () => run(toggleQuote), { on: format.quote })}
        </>
      )}
    </div>
  );
}

const STYLES = ["", "text-lg font-bold", "text-base font-bold", "font-bold"];

function styleName(level: number): string {
  return level ? `Heading ${level}` : "Text";
}
