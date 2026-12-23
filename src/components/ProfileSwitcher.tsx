import { useRef, useState } from "react";
import { Check, ChevronDown, Pencil, Plus, Trash2, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConfirm } from "@/components/ConfirmDialog";
import { DEFAULT_PROFILE_ID } from "@/lib/profiles";
import type { Profile } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chatStore";
import { useProfileStore } from "@/stores/profileStore";
import { useSecurityStore } from "@/stores/securityStore";
import { useToastStore } from "@/stores/toastStore";

function failed(title: string, e: unknown) {
  useToastStore.getState().push({
    kind: "error",
    title,
    body: e instanceof Error ? e.message : String(e),
  });
}

/** The title bar's profile dropdown: the profiles, the open one ticked; a
 *  click opens another (the window reloads). Each row renames (F2) and,
 *  but for Default and the open one, deletes (Delete); "Add profile" makes
 *  an empty one and opens it. */
export function ProfileSwitcher({ disabled }: { disabled: boolean }) {
  const profiles = useProfileStore((s) => s.profiles);
  const activeId = useProfileStore((s) => s.activeId);
  const { confirm, prompt } = useConfirm();
  const [deleting, setDeleting] = useState<Profile | null>(null);
  const active = profiles.find((p) => p.id === activeId) ?? profiles[0];
  // A row's rename or delete button, clicked: the row's own select (which
  // closes the menu) runs it in place of opening the profile.
  const rowAction = useRef<(() => void) | null>(null);

  /** Ask before a switch cuts off a reply; `true` to go on. */
  const mayLeave = async () => {
    const { runningTask, queue } = useChatStore.getState();
    if (!runningTask && queue.length === 0) return true;
    return confirm({
      title: "Switch profile during a reply?",
      body: `A reply is still being written. It stops, and the part written so far is kept.${
        queue.length > 0 ? " Messages waiting for their turn don't get a reply." : ""
      }`,
      confirmLabel: "Stop and switch",
    });
  };

  const open = async (id: string) => {
    if (id !== activeId && !(await mayLeave())) return;
    try {
      await useProfileStore.getState().switchTo(id);
    } catch (e) {
      failed("Couldn't open the profile", e);
    }
  };

  const add = async () => {
    const name = await prompt({
      title: "Add profile",
      body: "A new profile starts empty, with its own chats, Spaces, snippets, providers and settings.",
      placeholder: "Profile name",
      confirmLabel: "Add profile",
    });
    if (!name?.trim() || !(await mayLeave())) return;
    try {
      await useProfileStore.getState().create(name);
    } catch (e) {
      failed("Couldn't add the profile", e);
    }
  };

  const rename = async (profile: Profile) => {
    const name = await prompt({
      title: "Rename profile",
      defaultValue: profile.name,
      placeholder: "Profile name",
      confirmLabel: "Rename",
    });
    if (!name?.trim() || name.trim() === profile.name) return;
    try {
      await useProfileStore.getState().rename(profile.id, name);
    } catch (e) {
      failed("Couldn't rename the profile", e);
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={disabled}
          aria-label={`Profile: ${active.name}`}
          title="Switch profile"
          className="inline-flex h-7 max-w-[11rem] items-center gap-1.5 rounded-md px-2 text-foreground/55 transition-colors hover:bg-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-foreground/10 data-[state=open]:text-foreground"
        >
          <UserRound className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate text-xs">{active.name}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel>Profiles</DropdownMenuLabel>
          {profiles.map((p) => {
            const isActive = p.id === activeId;
            const deletable = p.id !== DEFAULT_PROFILE_ID && !isActive;
            const act = (action: () => void) => {
              rowAction.current = action;
            };
            return (
              <DropdownMenuItem
                key={p.id}
                className="group pr-1"
                aria-keyshortcuts={deletable ? "F2 Delete" : "F2"}
                onSelect={() => {
                  const action = rowAction.current;
                  rowAction.current = null;
                  if (action) action();
                  else void open(p.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === "F2") act(() => void rename(p));
                  else if (e.key === "Delete" && deletable) act(() => setDeleting(p));
                  else return;
                  e.preventDefault();
                  e.currentTarget.click();
                }}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", !isActive && "invisible")} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-data-[highlighted]:opacity-100">
                  <RowButton label={`Rename “${p.name}” (F2)`} onClick={() => act(() => void rename(p))}>
                    <Pencil className="h-3 w-3" />
                  </RowButton>
                  {deletable && (
                    <RowButton
                      label={`Delete “${p.name}” (Delete)`}
                      onClick={() => act(() => setDeleting(p))}
                      className="hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </RowButton>
                  )}
                </span>
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void add()}>
            <Plus className="h-3.5 w-3.5 shrink-0" />
            Add profile
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {deleting && <DeleteProfileDialog profile={deleting} onClose={() => setDeleting(null)} />}
    </>
  );
}

/** Confirms deleting `profile`. With an app lock set up it asks for the
 *  current credentials too, which the backend checks, as before an erase. */
function DeleteProfileDialog({ profile, onClose }: { profile: Profile; onClose: () => void }) {
  const { configured, method, pin_length } = useSecurityStore((s) => s.status);
  const usesPin = configured && (method === "pin" || method === "both");
  const usesPassword = configured && (method === "password" || method === "both");
  const pinLength = pin_length ?? 4;
  const [pin, setPin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const credsOk = (!usesPin || pin.length === pinLength) && (!usesPassword || password.length > 0);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await useProfileStore.getState().remove(
        profile.id,
        configured ? { pin: usesPin ? pin : undefined, password: usesPassword ? password : undefined } : undefined,
      );
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-w-md" role="alertdialog">
        <DialogHeader>
          <DialogTitle>Delete “{profile.name}”?</DialogTitle>
          <DialogDescription className="text-foreground/70">
            Its chats, Spaces, snippets, Library, agents, memories, providers, API keys and settings are deleted for
            good.
          </DialogDescription>
        </DialogHeader>
        {usesPin && (
          <div>
            <Label htmlFor="delete-profile-pin">Current PIN</Label>
            <Input
              id="delete-profile-pin"
              className="mt-1.5 placeholder:text-foreground/35"
              type="password"
              inputMode="numeric"
              autoComplete="current-password"
              autoFocus
              maxLength={pinLength}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, pinLength))}
              placeholder={"•".repeat(pinLength)}
              disabled={busy}
            />
          </div>
        )}
        {usesPassword && (
          <div>
            <Label htmlFor="delete-profile-password">Current password</Label>
            <Input
              id="delete-profile-password"
              className="mt-1.5"
              type="password"
              autoComplete="current-password"
              autoFocus={!usesPin}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
            />
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive"
          >
            {error}
          </div>
        )}
        <DialogFooter className="mt-2">
          {/* On Cancel first without a lock, as every destructive confirm is. */}
          <Button variant="ghost" onClick={onClose} disabled={busy} autoFocus={!configured}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void remove()} disabled={busy || !credsOk}>
            {busy ? "Deleting…" : "Delete profile"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A rename / delete button on a profile row. Its click goes on to the row,
 *  whose select runs what this one set. Out of the tab order: the menu is
 *  walked with the arrow keys, and the row's F2 / Delete do the same. */
function RowButton({
  label,
  onClick,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 w-6 items-center justify-center rounded-md text-foreground/50 hover:bg-foreground/10 hover:text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}
