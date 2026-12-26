import * as React from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input, type InputProps } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const HOURS = Array.from({ length: 24 }, (_, h) => pad(h));
const MINUTES = Array.from({ length: 12 }, (_, i) => pad(i * 5));

/** The six weeks a month's page shows, from the Monday on or before its 1st. */
export function monthDays(year: number, month: number): Date[] {
  const before = (new Date(year, month, 1).getDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - before + i));
}

/** Focus on a group's picked cell, or its first. */
function focusPicked(group: Element | null | undefined, options?: FocusOptions) {
  const cell = group?.querySelector<HTMLElement>("[aria-checked=true]") ?? group?.querySelector<HTMLElement>("[aria-checked]");
  cell?.focus(options);
}

/** Arrow keys by where things are, not the menu's one long list: over the
 *  days as a grid, up and down a column, and sideways from one to the next. */
function moveByArrow(e: React.KeyboardEvent<HTMLElement>) {
  const sideways = e.key === "ArrowLeft" || e.key === "ArrowRight";
  if (!sideways && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  const group = (e.target as HTMLElement).closest<HTMLElement>("[data-cols]");
  if (!group) return;
  e.preventDefault();
  const dir = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
  const cols = Number(group.dataset.cols);
  const cells = [...group.querySelectorAll<HTMLElement>("[aria-checked]")];
  const i = cells.indexOf(e.target as HTMLElement);
  const col = (i % cols) + dir;
  if (sideways && (col < 0 || col >= cols)) {
    const groups = [...e.currentTarget.querySelectorAll("[data-cols]")];
    focusPicked(groups[groups.indexOf(group) + dir]);
  } else {
    cells[i + (sideways ? dir : dir * cols)]?.focus();
  }
}

function Cell({ picked, className, ...props }: React.ComponentProps<typeof DropdownMenuItem> & { picked: boolean }) {
  return (
    <DropdownMenuItem
      role="menuitemradio"
      aria-checked={picked}
      className={cn(
        "h-7 shrink-0 justify-center rounded-lg p-0 tabular-nums",
        picked &&
          "bg-primary text-primary-foreground focus:bg-primary/90 focus:text-primary-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground/50",
        className,
      )}
      {...props}
    />
  );
}

/** Hours or minutes, opened with the picked one in the middle. */
function Column({
  label,
  values,
  value,
  onPick,
}: {
  label: string;
  values: string[];
  value: string | undefined;
  onPick: (v: string, e: Event) => void;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const col = ref.current!;
    const cell = col.querySelector<HTMLElement>("[aria-checked=true]");
    if (cell) col.scrollTop = cell.offsetTop - (col.clientHeight - cell.offsetHeight) / 2;
  }, []);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      data-cols={1}
      className="scrollbar-hidden relative flex min-w-12 flex-1 flex-col overflow-y-auto"
    >
      {values.map((v) => (
        <Cell key={v} picked={v === value} onSelect={(e) => onPick(v, e)}>
          {v}
        </Cell>
      ))}
    </div>
  );
}

function Calendar({ value, onPick }: { value: string; onPick: (day: string, e: Event) => void }) {
  const [shown, setShown] = React.useState(() => {
    const d = new Date(`${value}T00:00`);
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const month = shown.getMonth();
  const today = isoDay(new Date());
  const turn = (by: number) => setShown(new Date(shown.getFullYear(), month + by, 1));
  return (
    <div
      onKeyDownCapture={(e) => {
        if (e.key !== "PageUp" && e.key !== "PageDown") return;
        e.preventDefault();
        turn(e.key === "PageUp" ? -1 : 1);
      }}
    >
      <div className="flex h-8 items-center gap-1 pl-2">
        <span aria-live="polite" className="mr-auto text-sm font-medium">
          {shown.toLocaleDateString("en", { month: "long", year: "numeric" })}
        </span>
        {([-1, 1] as const).map((by) => (
          <button
            key={by}
            type="button"
            tabIndex={-1}
            aria-label={by < 0 ? "Previous month" : "Next month"}
            // Focus stays on the day it was on.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => turn(by)}
            className="grid h-7 w-7 place-items-center rounded-lg text-foreground/50 transition-colors hover:bg-foreground/10 hover:text-foreground"
          >
            {by < 0 ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        ))}
      </div>
      <div aria-hidden className="grid h-6 grid-cols-7 place-items-center text-[11px] text-foreground/45">
        {WEEKDAYS.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div role="group" aria-label="Day" data-cols={7} className="grid grid-cols-7">
        {monthDays(shown.getFullYear(), month).map((d, i) => {
          const day = isoDay(d);
          return (
            <Cell
              key={i}
              picked={day === value}
              aria-label={d.toLocaleDateString("en", { dateStyle: "full" })}
              aria-current={day === today ? "date" : undefined}
              onSelect={(e) => onPick(day, e)}
              className={cn(
                "w-8",
                day !== value && d.getMonth() !== month && "text-foreground/35",
                day === today && "ring-1 ring-inset ring-foreground/20",
              )}
            >
              {d.getDate()}
            </Cell>
          );
        })}
      </div>
    </div>
  );
}

/** What the menu holds: a calendar when there's a date to pick, then the
 *  hours and minutes. Only the minutes, the last step, close it. */
function Picker({ value, dated, onChange }: { value: string; dated: boolean; onChange: (v: string) => void }) {
  const ref = React.useRef<HTMLDivElement>(null);
  // Opens on the picked day or hour. A tick late: until the menu has taken
  // the focus itself, a dialog the field sits in pulls it back.
  React.useEffect(() => {
    const t = window.setTimeout(() => focusPicked(ref.current?.querySelector("[data-cols]"), { preventScroll: true }), 0);
    return () => window.clearTimeout(t);
  }, []);

  const [day, time] = dated ? [value.slice(0, 10) || isoDay(new Date()), value.slice(11)] : ["", value];
  const [hour, minute] = time ? time.split(":") : [];
  const set = (d: string, h = "09", m = "00") => onChange(`${dated ? `${d}T` : ""}${h}:${m}`);
  const minutes = minute && !MINUTES.includes(minute) ? [...MINUTES, minute].sort() : MINUTES;

  return (
    <div ref={ref} onKeyDownCapture={moveByArrow} className="flex h-56 gap-1">
      {dated && (
        <>
          <Calendar
            value={day}
            onPick={(d, e) => {
              e.preventDefault();
              set(d, hour, minute);
            }}
          />
          <div className="mx-1 w-px bg-foreground/10" />
        </>
      )}
      <Column
        label="Hour"
        values={HOURS}
        value={hour}
        onPick={(h, e) => {
          e.preventDefault();
          set(day, h, minute);
        }}
      />
      <Column label="Minute" values={minutes} value={minute} onPick={(m) => set(day, hour, m)} />
    </div>
  );
}

export type DateTimeInputProps = Omit<InputProps, "type" | "value" | "onChange"> & {
  type: "time" | "datetime-local";
  value: string;
  onChange: (value: string) => void;
};

/**
 * A time, or date and time, field with a menu of Loach's own in place of the
 * browser's popup, a grey native box no CSS reaches. Typing is still the
 * browser's, and takes any minute; the menu goes by fives.
 * `className` sizes the field (height, width, margins).
 */
export function DateTimeInput({ type, value, onChange, className, onKeyDown, ...props }: DateTimeInputProps) {
  const [open, setOpen] = React.useState(false);
  const dated = type === "datetime-local";
  const Icon = dated ? CalendarDays : Clock;
  return (
    <div className={cn("relative h-10 w-full shrink-0", className)}>
      <Input
        {...props}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          // The keys that open the browser's popup, hidden button or not.
          if (e.key === " " || e.key === "F4" || (e.altKey && e.key === "ArrowDown")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="h-full pr-9 [&::-webkit-calendar-picker-indicator]:hidden"
      />
      <DropdownMenu open={open} onOpenChange={setOpen}>
        {/* As big as the field, so the menu lines up with it, but only the
            icon takes the mouse. */}
        <DropdownMenuTrigger
          type="button"
          aria-label={dated ? "Pick a date and time" : "Pick a time"}
          className="pointer-events-none absolute inset-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="pointer-events-auto absolute inset-y-1.5 right-1.5 grid w-7 place-items-center rounded-xl text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground">
            <Icon className="h-4 w-4" />
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[--radix-dropdown-menu-trigger-width]">
          <Picker value={value} dated={dated} onChange={onChange} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
