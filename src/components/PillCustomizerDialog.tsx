import { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Plus, Search, Shuffle, SquareTerminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSnippetStore } from "@/stores/snippetStore";
import { useUIStore } from "@/stores/uiStore";
import {
  DEFAULT_PILL_LAYOUT,
  livePillLayout,
  parsePillLayout,
  pinSnippet,
  serializePillLayout,
  SUGGESTION_SETS,
  swapSlots,
  type PillLayout,
} from "@/lib/homePills";
import { cn } from "@/lib/utils";

/** More snippets than this and the list gets a search box. */
const SEARCH_FROM = 6;

/**
 * Picks what the pills under a new chat's message box show: a snippet pinned
 * to each slot, or that visit's suggestion — or switches them off. Opened
 * from the welcome screen's **Customize** and the Snippets page. Every change
 * is saved as it's made, so the preview is always what the next new chat
 * shows.
 */
export function PillCustomizerDialog() {
  const setIndex = useUIStore((s) => s.pillCustomizerSet);
  const close = () => useUIStore.getState().setPillCustomizerSet(null);
  return (
    <Dialog open={setIndex !== null} onOpenChange={(o) => !o && close()}>
      {/* As wide as the welcome screen's column, so the preview's pills wrap
          where the real ones do. */}
      <DialogContent className="max-w-3xl">
        {setIndex !== null && <Customizer setIndex={setIndex} onDone={close} />}
      </DialogContent>
    </Dialog>
  );
}

function Customizer({ setIndex, onDone }: { setIndex: number; onDone: () => void }) {
  const raw = useSettingsStore((s) => s.home_pills);
  const update = useSettingsStore((s) => s.update);
  const snippets = useSnippetStore((s) => s.snippets);
  const openSnippetDialog = useSnippetStore((s) => s.openDialog);
  const suggestions = SUGGESTION_SETS[setIndex] ?? SUGGESTION_SETS[0]!;

  // Edits apply to the stored layout; the preview shows it without pins to
  // deleted snippets. Saving the cleaned-up one instead would drop every pin
  // when the snippets failed to load.
  const stored = useMemo(() => parsePillLayout(raw), [raw]);
  const live = useMemo(() => livePillLayout(stored, snippets), [stored, snippets]);
  const isDefault = serializePillLayout(live) === "";
  const hidden = !stored.show;
  const save = (next: PillLayout) => void update("home_pills", serializePillLayout(next));

  // Start on the first open slot: opening this is most often to pin something.
  const [slot, setSlot] = useState(() => Math.max(0, live.slots.indexOf(null)));
  const [query, setQuery] = useState("");

  const move = (by: -1 | 1) => {
    save(swapSlots(stored, slot, slot + by));
    setSlot(slot + by);
  };

  const q = query.trim().toLowerCase();
  const listed = useMemo(
    () =>
      [...snippets]
        .filter((s) => !q || s.title.toLowerCase().includes(q) || s.prompt.toLowerCase().includes(q))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [snippets, q],
  );
  const current = live.slots[slot] ?? null;
  const titleOf = (id: string) => snippets.find((s) => s.id === id)?.title ?? "";

  return (
    <>
      <DialogHeader>
        <DialogTitle>Customize new-chat pills</DialogTitle>
        <DialogDescription>
          Pin your snippets to the pills under the message box on a new chat.
          Open slots show suggestions that change with each new chat.
        </DialogDescription>
      </DialogHeader>

      {/* A miniature of the welcome screen's pills, each one a slot to pick.
          Dimmed, like the slot below, while the pills are switched off. */}
      <section
        aria-label="Preview"
        inert={hidden}
        className={cn(
          "rounded-2xl border border-foreground/10 bg-foreground/[0.03] px-5 pb-4 pt-3",
          hidden && "opacity-40",
        )}
      >
        <p className="mb-3 eyebrow text-foreground/40">
          Preview
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {live.slots.map((id, i) => {
            const selected = i === slot;
            const label = id ? titleOf(id) : live.suggestions ? suggestions[i]?.label : "Empty";
            return (
              <button
                key={i}
                type="button"
                onClick={() => setSlot(i)}
                aria-pressed={selected}
                aria-label={`Slot ${i + 1}: ${id ? `snippet ${label}` : live.suggestions ? `suggestion ${label}` : "empty"}`}
                className={cn(
                  "inline-flex max-w-xs items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium transition-colors",
                  id
                    ? "chip-glass"
                    : "border border-dashed border-foreground/25 text-foreground/50 hover:border-foreground/40 hover:text-foreground/70",
                  selected && "ring-2 ring-primary/70 ring-offset-2 ring-offset-background",
                )}
              >
                <span className="text-2xs tabular-nums text-foreground/40">{i + 1}</span>
                {id && <SquareTerminal className="h-3 w-3 shrink-0 opacity-60" />}
                <span className={cn("truncate", !id && !live.suggestions && "italic")}>{label}</span>
              </button>
            );
          })}
        </div>
        {!live.suggestions && (
          <p className="mt-3 text-center text-xs text-foreground/40">
            Empty slots aren't shown — the other pills close up.
          </p>
        )}
      </section>

      {/* What the picked slot holds. */}
      <section
        aria-label={`Slot ${slot + 1}`}
        inert={hidden}
        className={cn("space-y-2", hidden && "opacity-40")}
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground/85">Slot {slot + 1}</h3>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              disabled={slot === 0}
              onClick={() => move(-1)}
            >
              <ArrowLeft className="!size-3.5" /> Move left
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs"
              disabled={slot === live.slots.length - 1}
              onClick={() => move(1)}
            >
              Move right <ArrowRight className="!size-3.5" />
            </Button>
          </div>
        </div>

        <div className="max-h-64 overflow-y-auto rounded-2xl border border-foreground/10 p-1.5">
          <Option
            selected={current === null}
            onClick={() => save(pinSnippet(stored, slot, null))}
            icon={<Shuffle className="h-3.5 w-3.5" />}
            title={live.suggestions ? "Suggestion" : "Empty"}
            detail={
              live.suggestions
                ? "Changes with each new chat"
                : "Nothing shows here while suggestions are off"
            }
          />
          {snippets.length > SEARCH_FROM && (
            <div className="relative my-1.5 px-1">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-foreground/40" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search snippets"
                aria-label="Search snippets"
                className="h-9 rounded-xl pl-9"
              />
            </div>
          )}
          {snippets.length === 0 ? (
            <div className="flex flex-col items-center gap-3 px-4 py-6 text-center">
              <p className="max-w-sm text-xs leading-relaxed text-foreground/50">
                No snippets yet. Save a prompt you send often as a snippet, then pin it here.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5 rounded-lg"
                onClick={() => openSnippetDialog("new")}
              >
                <Plus className="h-3.5 w-3.5" /> New snippet
              </Button>
            </div>
          ) : listed.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-foreground/45">
              No snippets match your search.
            </p>
          ) : (
            listed.map((s) => {
              const at = live.slots.indexOf(s.id);
              return (
                <Option
                  key={s.id}
                  selected={at === slot}
                  onClick={() => at !== slot && save(pinSnippet(stored, slot, s.id))}
                  icon={<SquareTerminal className="h-3.5 w-3.5" />}
                  title={s.title}
                  detail={s.prompt}
                  badge={at >= 0 && at !== slot ? `Slot ${at + 1}` : undefined}
                />
              );
            })
          )}
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-foreground/[0.08] pt-4">
        <div className="flex flex-col gap-2.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground/80">
            <Switch
              checked={stored.show}
              onCheckedChange={(on) => save({ ...stored, show: on })}
            />
            Show pills on new chats
          </label>
          <label
            className={cn(
              "flex items-center gap-2.5 text-sm",
              hidden ? "text-foreground/40" : "cursor-pointer text-foreground/80",
            )}
          >
            <Switch
              checked={stored.suggestions}
              disabled={hidden}
              onCheckedChange={(on) => save({ ...stored, suggestions: on })}
            />
            Fill open slots with suggestions
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            className="rounded-lg"
            disabled={isDefault}
            onClick={() => save(DEFAULT_PILL_LAYOUT)}
          >
            Reset
          </Button>
          <Button className="rounded-lg" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
    </>
  );
}

function Option({
  selected,
  onClick,
  icon,
  title,
  detail,
  badge,
}: {
  selected: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  detail: string;
  /** The other slot this snippet is pinned to — picking it here moves it. */
  badge?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors",
        selected ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.05]",
      )}
    >
      <span className="shrink-0 text-foreground/50">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-foreground/90">{title}</span>
        <span className="block truncate text-xs text-foreground/45">{detail}</span>
      </span>
      {badge && (
        <span className="shrink-0 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-2xs text-foreground/55">
          {badge}
        </span>
      )}
      {selected && <Check className="h-4 w-4 shrink-0 text-primary" />}
    </button>
  );
}
