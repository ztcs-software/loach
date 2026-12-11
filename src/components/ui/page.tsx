import * as React from "react";
import { ChevronRight, MoreHorizontal, RefreshCw, Search, type LucideIcon } from "lucide-react";
import { Button } from "./button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./dropdown-menu";
import { Input } from "./input";
import { ScrollArea } from "./scroll-area";
import { cn } from "@/lib/utils";

/*
 * The pieces every full-page view is built from — Spaces, Snippets,
 * Library, Agents & Skills and Models, and the pages they open (a Space, a
 * dataset, a model). One width, one left edge, one header and one toolbar
 * row, so moving between them, or from a list into one of its items, keeps
 * everything where the eye left it. The lists used a wide column and their
 * items' pages a narrow centred one, so the title jumped on every click.
 */

/** Tiles on a page: one column, then two, then three. */
export const PAGE_GRID = "grid gap-4 sm:grid-cols-2 xl:grid-cols-3";

/** A page's column inside its scroll, for a page that lays out its own
 *  scroll rather than using `Page`. */
export const PAGE_COLUMN = "mx-auto w-full max-w-5xl px-8 pb-16 pt-8";

/** A full page: its scrolling column, and `after` for what sits outside the
 *  scroll (a dialog, a bar pinned to the bottom). `scrollKey` starts a new
 *  scroll at the top when it changes. */
export function Page({
  children,
  scrollKey,
  after,
  className,
  contentClassName,
  ...props
}: React.HTMLAttributes<HTMLElement> & {
  scrollKey?: string;
  after?: React.ReactNode;
  contentClassName?: string;
}) {
  return (
    <main className={cn("relative flex min-w-0 flex-1 flex-col", className)} {...props}>
      <ScrollArea key={scrollKey} className="flex-1">
        <div className={cn(PAGE_COLUMN, contentClassName)}>{children}</div>
      </ScrollArea>
      {after}
    </main>
  );
}

/**
 * A page's header: the way back (`back`, on an item's page), the icon and
 * title, a line on what it is, chips of facts about it (`meta`), and its
 * actions on the title's row — primary last.
 */
export function PageHeader({
  icon: Icon,
  title,
  description,
  meta,
  actions,
  back,
}: {
  icon: LucideIcon;
  title: string;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  back?: { label: string; onClick: () => void };
}) {
  return (
    <header className="mb-8">
      {back && (
        <nav aria-label="Breadcrumb" className="mb-5 flex min-w-0 items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={back.onClick}
            className="shrink-0 rounded text-foreground/45 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {back.label}
          </button>
          <ChevronRight aria-hidden className="h-3 w-3 shrink-0 text-foreground/30" />
          <span aria-current="page" className="truncate text-foreground/60">
            {title}
          </span>
        </nav>
      )}
      {/* The actions share the title's row only, so they never squeeze the
          description into a narrow column. */}
      <div className="flex items-center justify-between gap-6">
        <h1 className="flex min-w-0 items-center gap-3 text-3xl font-semibold tracking-tight text-foreground">
          <Icon aria-hidden className="h-7 w-7 shrink-0 text-foreground/55" strokeWidth={1.75} />
          {/* The title in its own span: `truncate` on the flex row draws no
              ellipsis. Its tooltip is for an item's long name. */}
          <span className="truncate" title={back ? title : undefined}>
            {title}
          </span>
        </h1>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {description && <div className="mt-2 max-w-2xl text-sm leading-relaxed text-foreground/55">{description}</div>}
      {meta && <div className="mt-3 flex flex-wrap items-center gap-1.5">{meta}</div>}
    </header>
  );
}

/** The row between a header and the page's content: what's shown (section
 *  tabs, or a count) at the start, search at the end. */
export function PageToolbar({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("mb-6 flex flex-wrap items-center justify-between gap-3", className)}>{children}</div>;
}

/** How many there are, at the start of a toolbar with nothing else there. */
export function PageCount({ count, one, many }: { count: number; one: string; many: string }) {
  return (
    <p className="text-sm tabular-nums text-foreground/50">
      {count} {count === 1 ? one : many}
    </p>
  );
}

/** A page's search box, at the end of its toolbar. */
export function PageSearch({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="relative w-full sm:w-64">
      <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-foreground/40" />
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={label}
        aria-label={label}
        className="h-10 rounded-2xl pl-9"
      />
    </div>
  );
}

/** Nothing matches the search. */
export function NoResults({ children }: { children: React.ReactNode }) {
  return <p className="py-12 text-center text-sm text-foreground/45">{children}</p>;
}

/** The heading over a group on a page ("Your agents", "Ollama"), with how
 *  many it holds, a note, and an action at the end of its row. */
export function SectionHeading({
  title,
  count,
  hint,
  action,
}: {
  title: string;
  count?: number;
  hint?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-3 flex min-h-8 items-center justify-between gap-3">
      <h2 className="flex min-w-0 items-baseline gap-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-foreground/55">
        {title}
        {count !== undefined && <span className="font-medium tabular-nums tracking-normal text-foreground/35">{count}</span>}
        {hint && <span className="truncate font-normal normal-case tracking-normal text-foreground/40">{hint}</span>}
      </h2>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/** A fact about the page's item, under its title. */
export function MetaChip({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-foreground/[0.06] px-2.5 py-0.5 text-[11px] font-medium text-foreground/70"
    >
      {children}
    </span>
  );
}

/** The ⋯ menu at the end of an item page's title row. */
export function PageMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} className="text-foreground/55 hover:text-foreground">
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A page, or a section of one, with nothing in it yet: what goes here, and
 *  the way to add the first. `compact`: one row, for a section with more of
 *  the page below it. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}) {
  if (compact) {
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-4 rounded-2xl border border-dashed border-foreground/10 bg-foreground/[0.015] px-5 py-4",
          className,
        )}
      >
        {icon && <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-foreground/[0.05]">{icon}</div>}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium text-foreground/85">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] leading-relaxed text-foreground/55">{description}</p>}
        </div>
        {action}
      </div>
    );
  }
  return (
    <div
      className={cn(
        "mx-auto flex max-w-md flex-col items-center rounded-3xl border border-dashed border-foreground/10 bg-foreground/[0.015] px-8 py-12 text-center",
        className,
      )}
    >
      {icon && <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-foreground/[0.05]">{icon}</div>}
      <h2 className="text-base font-semibold text-foreground/85">{title}</h2>
      {description && <p className="mt-2 text-sm leading-relaxed text-foreground/55">{description}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** What couldn't load, and Retry. */
export function ErrorState({
  title = "Couldn't load",
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center rounded-3xl border border-dashed border-destructive/25 bg-destructive/[0.04] px-8 py-12 text-center">
      <h2 className="text-base font-semibold text-foreground/85">{title}</h2>
      <p className="mt-2 text-sm leading-relaxed text-foreground/55">{message}</p>
      <Button onClick={onRetry} variant="outline" size="sm" className="mt-5">
        <RefreshCw />
        Retry
      </Button>
    </div>
  );
}

/** Tiles' places while they load. */
export function LoadingGrid({ count = 6 }: { count?: number }) {
  return (
    <div className={PAGE_GRID} aria-busy aria-label="Loading">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="h-36 animate-pulse rounded-2xl border border-foreground/10 bg-foreground/[0.03]" />
      ))}
    </div>
  );
}
