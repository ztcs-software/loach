import { Fragment } from "react";
import { Check, ChevronDown, CircleAlert, CircleCheck, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { emptyConnectionLabel, useProviderModels } from "@/lib/useProviderModels";
import { cn } from "@/lib/utils";
import { pickerLabel, useProvidersStore } from "@/stores/providersStore";
import type { ProviderId } from "@/types";

/** What a snippet or Space without a pinned model shows — on its card, its
 *  meta chip and this picker alike. */
export const DEFAULT_MODEL_LABEL = "Default model";

/**
 * Pin a model, or go back to the default, for a snippet or a Space. One
 * component for both so they read and behave the same: they had drifted
 * apart ("No default model" with a Clear button in the snippet dialog,
 * "Select a model" with a "Clear selection" item on a Space's page).
 * An agent unpinned keeps the chat's model instead, so it names that
 * choice its own way (`unpinnedLabel`, `unpinnedHint`).
 */
export function DefaultModelPicker({
  provider,
  model,
  onChange,
  unpinnedLabel = DEFAULT_MODEL_LABEL,
  unpinnedHint = "from Settings",
  allowUnpinned = true,
  id,
  className,
}: {
  provider: ProviderId | null;
  model: string | null;
  /** `(null, null)` unpins — the snippet or Space uses the default again. */
  onChange: (provider: ProviderId | null, model: string | null) => void;
  unpinnedLabel?: string;
  unpinnedHint?: string;
  /** Offer the unpinned choice. Off where a model is required (a routine):
   *  `unpinnedLabel` then only says none is picked yet. */
  allowUnpinned?: boolean;
  /** The button's id. */
  id?: string;
  className?: string;
}) {
  const { groups, loading, refresh } = useProviderModels();
  // As the chat header's model button names it.
  const providerName = useProvidersStore((s) => pickerLabel(provider, s.connections));
  const pinned = !!(provider && model);
  const isCurrent = (p: ProviderId, id: string) => provider === p && model === id;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          id={id}
          variant="outline"
          className={cn(
            "h-11 w-full justify-between gap-2 rounded-xl border-foreground/10 bg-foreground/[0.03] px-4 text-left font-normal hover:bg-foreground/[0.06]",
            className,
          )}
        >
          {pinned ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-foreground/90">{model}</span>
              {/* Cut short before the model's name is. */}
              <span className="min-w-0 shrink-[9999] truncate text-xs text-foreground/45">{providerName}</span>
            </span>
          ) : (
            <span className="text-foreground/55">{unpinnedLabel}</span>
          )}
          <ChevronDown className="h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[--radix-dropdown-menu-trigger-width]">
        <div className="flex items-center justify-between px-2 py-1.5">
          <DropdownMenuLabel className="p-0">Models</DropdownMenuLabel>
          {/* An item, not a bare button: the menu moves focus only between
              its items and swallows Tab. Kept open on select. */}
          <DropdownMenuItem
            onSelect={(e) => {
              e.preventDefault();
              refresh();
            }}
            className="rounded p-1"
            aria-label="Refresh models"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </DropdownMenuItem>
        </div>
        {/* Each connection's group brings its own separator. */}
        {allowUnpinned && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onChange(null, null)}>
              <Check className={cn("h-4 w-4 shrink-0", pinned && "opacity-0")} />
              {unpinnedLabel}
              <span className="ml-auto pl-3 text-xs text-foreground/45">{unpinnedHint}</span>
            </DropdownMenuItem>
          </>
        )}
        {groups.map((g) => (
          <Fragment key={g.connection.id}>
            <DropdownMenuSeparator />
            {g.connection.kind === "ollama" ? (
              <>
                <DropdownMenuLabel className="flex items-center gap-1.5">
                  {/* Neutral until the first listing answers: `null` read as
                      down, and the picker said "Not running" for a running
                      Ollama. */}
                  {g.up === null ? (
                    <Loader2 className="h-3 w-3 animate-spin text-foreground/45" />
                  ) : g.up ? (
                    <CircleCheck className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <CircleAlert className="h-3 w-3 text-amber-500" />
                  )}
                  {g.connection.name}
                </DropdownMenuLabel>
                {g.models.length === 0 && (
                  <DropdownMenuItem disabled>
                    {g.up === null ? "Checking…" : g.up ? "No chat models installed" : "Not running"}
                  </DropdownMenuItem>
                )}
              </>
            ) : (
              <>
                <DropdownMenuLabel>{pickerLabel(g.connection.id)}</DropdownMenuLabel>
                {g.models.length === 0 && <DropdownMenuItem disabled>{emptyConnectionLabel(g)}</DropdownMenuItem>}
              </>
            )}
            {g.models.map((m) => (
              <DropdownMenuItem key={`${g.connection.id}:${m.id}`} onSelect={() => onChange(g.connection.id, m.id)}>
                <Check className={cn("h-4 w-4 shrink-0", !isCurrent(g.connection.id, m.id) && "opacity-0")} />
                {m.label}
              </DropdownMenuItem>
            ))}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
