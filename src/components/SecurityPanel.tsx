import { useEffect, useMemo, useState } from "react";
import {
  Check,
  CircleAlert,
  KeyRound,
  Lock,
  MonitorOff,
  ShieldCheck,
  Timer,
  Trash2,
  WifiOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { SettingsCard, SettingsRow, SwitchRow } from "@/components/settings/shared";
import { useModelsStore } from "@/stores/modelsStore";
import { useSecurityStore } from "@/stores/securityStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { SHORTCUTS, formatShortcut } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { isTauri, windowCutOff, type LockMethod } from "@/lib/tauri";
import { saveWriter } from "@/stores/writerStore";
import type { LockIdleTimeout } from "@/types";

type PinLength = 4 | 6 | 8;
type Mode = "idle" | "setup" | "remove";

/**
 * Security tab body. Two layouts:
 *
 *   - **Idle / not configured**: short summary card + "Set up app lock" CTA.
 *   - **Setup**: a small wizard (method → credentials → optional hint →
 *     confirm) embedded inline. We don't open a separate dialog because
 *     Settings already lives in one — nesting modals reads as a bug.
 *
 * When a lock IS configured, the idle view gains a "Change" + "Remove"
 * action pair. Change just re-enters the setup flow with the current method
 * pre-selected; Remove asks for confirmation and wipes the keyring blob.
 */
export function SecurityPanel() {
  const status = useSecurityStore((s) => s.status);
  const hydrated = useSecurityStore((s) => s.hydrated);
  const hydrate = useSecurityStore((s) => s.hydrate);
  const setupAction = useSecurityStore((s) => s.setup);
  const clearAction = useSecurityStore((s) => s.clear);

  const [mode, setMode] = useState<Mode>("idle");

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  if (mode === "setup") {
    return (
      <SetupWizard
        initialMethod={status.method ?? "pin"}
        initialPinLength={(status.pin_length as PinLength) ?? 4}
        // Whether we're replacing an existing lock — controls whether the
        // wizard demands the user's CURRENT credentials before overwriting.
        replacing={status.configured}
        hasHint={status.configured && status.has_hint}
        configuredMethod={status.method}
        configuredPinLength={(status.pin_length as PinLength) ?? 4}
        onCancel={() => setMode("idle")}
        onSubmit={async (args) => {
          await setupAction(args);
          setMode("idle");
        }}
      />
    );
  }

  if (mode === "remove") {
    return (
      <RemoveConfirm
        method={status.method!}
        pinLength={(status.pin_length as PinLength) ?? 4}
        onCancel={() => setMode("idle")}
        onSubmit={async (args) => {
          await clearAction(args);
          setMode("idle");
        }}
      />
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-[13px] text-foreground/55">
        Lock the access to Loach with a PIN, a password, or both. Credentials
        are securely stored in your OS credential manager.
      </p>

      {status.configured ? (
        <>
          <ConfiguredCard
            method={status.method!}
            pinLength={status.pin_length}
            hasHint={status.has_hint}
            onChange={() => setMode("setup")}
            onRemove={() => setMode("remove")}
          />
          <AutoLockCard />
        </>
      ) : (
        <UnconfiguredCard onSetup={() => setMode("setup")} />
      )}
      <InternetCutoffCard />
    </div>
  );
}

/** Only WebView2's hosts are settled when the window opens. */
const WINDOW_NEEDS_RESTART = isTauri && /Windows/i.test(navigator.userAgent);

function InternetCutoffCard() {
  const checked = useSettingsStore((s) => s.internet_cutoff);
  const update = useSettingsStore((s) => s.update);

  const restart = async () => {
    await saveWriter();
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  };

  return (
    <SettingsCard>
      <SwitchRow
        id="setting-internet-cutoff"
        icon={WifiOff}
        title="Internet cutoff"
        description="Blocks everything that goes online, in every profile: cloud models, web search, links, downloads, updates and dictation. Scripts and local MCP servers are blocked too, as they could go online themselves. Models on this computer or your own network keep working."
        details="Switching it on stops replies and other requests under way, and pauses model downloads. A server on your network is reached by its address, or by a name like nas or nas.local. Links you click still open in your browser, and an Ollama that's already running isn't covered."
        checked={checked}
        onCheckedChange={(next) =>
          // Cloud models leave the model pickers, or come back.
          void update("internet_cutoff", next).then(() => useModelsStore.getState().refresh())
        }
      />
      {WINDOW_NEEDS_RESTART && checked !== windowCutOff && (
        <SettingsRow
          title={checked ? "Restart Loach to finish" : "Restart Loach to use dictation"}
          description={
            checked
              ? "Until then, the part of Windows that draws this window isn't closed off from Microsoft's servers, which dictation uses, and HTML previews keep their scripts off."
              : "This window was opened with Internet cutoff on, and can't go online until then."
          }
          control={
            <Button size="sm" variant="outline" className="shrink-0" onClick={() => void restart()}>
              Restart
            </Button>
          }
        />
      )}
    </SettingsCard>
  );
}

// ---------------------------------------------------------------------------
// Remove confirmation — collects the current credentials, then hands them to
// the backend. The backend rejects the call if they don't match the stored
// hashes, so a compromised UI can't silently disable the lock.
// ---------------------------------------------------------------------------

function RemoveConfirm({
  method,
  pinLength,
  onCancel,
  onSubmit,
}: {
  method: LockMethod;
  pinLength: PinLength;
  onCancel: () => void;
  onSubmit: (args: { pin?: string; password?: string }) => Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usesPin = method === "pin" || method === "both";
  const usesPassword = method === "password" || method === "both";

  const handleSubmit = async () => {
    setError(null);
    setBusy(true);
    try {
      await onSubmit({
        pin: usesPin ? pin : undefined,
        password: usesPassword ? password : undefined,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
      className="space-y-5"
    >
      <div className="rounded-2xl border border-destructive/30 bg-destructive/[0.05] p-5 space-y-4">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-destructive/15">
            <Trash2 className="h-5 w-5 text-destructive" />
          </div>
          <div>
            <h3 className="text-sm font-medium text-foreground/90">
              Confirm removal
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-foreground/65">
              Enter your current credentials to remove the app lock. Anyone
              with access to this machine will then be able to open Loach
              without authentication.
            </p>
          </div>
        </div>

        {usesPin && (
          <div>
            <Label htmlFor="remove-current-pin">Current PIN</Label>
            <Input
              id="remove-current-pin"
              className="mt-1.5 placeholder:text-foreground/35"
              type="password"
              inputMode="numeric"
              autoComplete="current-password"
              maxLength={pinLength}
              value={pin}
              onChange={(e) =>
                setPin(e.target.value.replace(/\D/g, "").slice(0, pinLength))
              }
              placeholder={"•".repeat(pinLength)}
            />
          </div>
        )}
        {usesPassword && (
          <div>
            <Label htmlFor="remove-current-password">Current password</Label>
            <Input
              id="remove-current-password"
              className="mt-1.5"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive"
        >
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={busy}
          variant="outline"
          className="gap-1.5 rounded-lg text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="h-4 w-4" />
          {busy ? "Removing…" : "Remove app lock"}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Auto-lock — only rendered alongside a CONFIGURED lock. Without credentials
// on file there is nothing to re-lock to, and `securityStore.lock()` no-ops,
// so offering the controls would be offering dead switches.
// ---------------------------------------------------------------------------

const IDLE_OPTIONS: { value: LockIdleTimeout; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "1m", label: "1 min" },
  { value: "5m", label: "5 min" },
  { value: "15m", label: "15 min" },
  { value: "30m", label: "30 min" },
];

function AutoLockCard() {
  const idleTimeout = useSettingsStore((s) => s.lock_idle_timeout);
  const lockOnHide = useSettingsStore((s) => s.lock_on_hide);
  const update = useSettingsStore((s) => s.update);

  // Read the binding off the shortcut table rather than hard-coding "Ctrl
  // Shift L" — the table is the single source of truth and already handles
  // the ⌘ / Ctrl split.
  const lockShortcut = useMemo(() => {
    const spec = SHORTCUTS.find((x) => x.action === "lock-now");
    return spec ? formatShortcut(spec) : null;
  }, []);

  return (
    <section aria-label="Auto-lock" className="space-y-3">
      <div>
        <h4 className="text-sm font-semibold text-foreground">Auto-lock</h4>
        <p className="mt-1 text-xs text-foreground/55">
          Without these, unlocking once lasts until you quit Loach. They apply to every profile.
        </p>
      </div>

      <SettingsCard>
        <SettingsRow
          icon={Timer}
          title="Lock after inactivity"
          description="After this long without typing, clicking or scrolling."
          details="Anything already streaming keeps running behind the lock screen."
        >
          {/* Toggle buttons, not a radiogroup: see `KeepAliveSwitch`. */}
          <div
            role="group"
            aria-label="Lock after inactivity"
            className="mt-3 grid grid-cols-5 gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-1"
          >
            {IDLE_OPTIONS.map((opt) => {
              const selected = idleTimeout === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => void update("lock_idle_timeout", opt.value)}
                  className={cn(
                    "flex items-center justify-center rounded-xl px-2 py-2 text-xs font-medium transition-colors",
                    selected
                      ? "bg-primary/10 text-foreground shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                      : "text-foreground/70 hover:bg-foreground/[0.05] hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </SettingsRow>
        <SwitchRow
          id="setting-lock-on-hide"
          icon={MonitorOff}
          title="Lock when minimized"
          description="As soon as the window is minimized or hidden. Its preview may still show the last screen."
          details="The preview can show it when Loach is minimized from outside (Win+D, ⌘M, the taskbar). Save and file dialogs don't count, so exporting or attaching a file won't lock you out mid-task."
          checked={lockOnHide}
          onCheckedChange={(next) => void update("lock_on_hide", next)}
        />
      </SettingsCard>

      {lockShortcut && (
        <p className="text-xs text-foreground/45">
          Press{" "}
          <kbd className="inline-flex h-5 items-center rounded-md border border-foreground/15 bg-foreground/[0.06] px-1.5 font-mono text-2xs font-medium tracking-wide text-foreground/70">
            {lockShortcut}
          </kbd>{" "}
          to lock right now.
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Idle state — summary cards
// ---------------------------------------------------------------------------

function UnconfiguredCard({ onSetup }: { onSetup: () => void }) {
  return (
    <div className="rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.06]">
          <Lock className="h-5 w-5 text-foreground/55" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium text-foreground/90">
            App lock is off
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-foreground/60">
            Anyone with access to this device can open Loach and read your
            chats. Set up a PIN or password to require authentication on
            launch.
          </p>
          <Button onClick={onSetup} className="mt-4 gap-1.5 rounded-lg">
            <KeyRound className="h-4 w-4" />
            Set up app lock
          </Button>
        </div>
      </div>
    </div>
  );
}

function ConfiguredCard({
  method,
  pinLength,
  hasHint,
  onChange,
  onRemove,
}: {
  method: LockMethod;
  pinLength: number | null;
  hasHint: boolean;
  onChange: () => void;
  onRemove: () => void;
}) {
  const summary = useMemo(() => {
    switch (method) {
      case "pin":
        return `${pinLength}-digit PIN`;
      case "password":
        return "Password";
      case "both":
        return `${pinLength}-digit PIN + password`;
    }
  }, [method, pinLength]);

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.04] p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15">
            <ShieldCheck className="h-5 w-5 text-emerald-500" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium text-foreground/90">
              App lock is on
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-foreground/65">
              Required at launch:{" "}
              <span className="font-medium text-foreground/85">{summary}</span>
              {hasHint && " · hint configured"}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                onClick={onChange}
                variant="outline"
                className="gap-1.5 rounded-lg"
              >
                <KeyRound className="h-4 w-4" />
                Change
              </Button>
              <Button
                onClick={onRemove}
                variant="outline"
                className="gap-1.5 rounded-lg text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="h-4 w-4" />
                Remove app lock
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Setup wizard — single-screen form. We deliberately don't paginate it; the
// total field count is small and seeing the whole shape at once helps users
// decide what they're actually committing to.
// ---------------------------------------------------------------------------

function SetupWizard({
  initialMethod,
  initialPinLength,
  replacing,
  hasHint,
  configuredMethod,
  configuredPinLength,
  onCancel,
  onSubmit,
}: {
  initialMethod: LockMethod;
  initialPinLength: PinLength;
  /** True when a lock is already configured — the wizard is being used to
   *  replace it. We then demand the user's CURRENT credentials too. */
  replacing: boolean;
  /** The lock being replaced has a hint, which the field starts with. */
  hasHint: boolean;
  configuredMethod?: LockMethod | null;
  configuredPinLength?: PinLength;
  onCancel: () => void;
  onSubmit: (args: {
    method: LockMethod;
    pin?: string;
    password?: string;
    pin_length?: PinLength;
    hint?: string;
    current_pin?: string;
    current_password?: string;
  }) => Promise<void>;
}) {
  const [method, setMethod] = useState<LockMethod>(initialMethod);
  const [pinLength, setPinLength] = useState<PinLength>(initialPinLength);
  const [pin, setPin] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [hint, setHint] = useState("");
  // Current credentials, only used when `replacing`.
  const [currentPin, setCurrentPin] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usesPin = method === "pin" || method === "both";
  const usesPassword = method === "password" || method === "both";
  const currentUsesPin =
    replacing && (configuredMethod === "pin" || configuredMethod === "both");
  const currentUsesPassword =
    replacing &&
    (configuredMethod === "password" || configuredMethod === "both");
  const currentPinLen = configuredPinLength ?? 4;

  // Setup stores whatever the hint field holds, so changing the lock with it
  // empty deleted the existing hint. Start from that hint instead, so it's
  // kept unless the user edits it.
  useEffect(() => {
    if (!hasHint) return;
    let live = true;
    useSecurityStore
      .getState()
      .getHint()
      .then((h) => {
        if (live && h) setHint((typed) => typed || h);
      })
      .catch(() => {
        if (live) setError("Couldn't read the current hint — type it again to keep it.");
      });
    return () => {
      live = false;
    };
  }, [hasHint]);

  // Reset PIN inputs when length changes — otherwise "1234" lingering from a
  // 4-digit choice would show up under a 6-digit selection.
  useEffect(() => {
    setPin("");
    setPinConfirm("");
  }, [pinLength, method]);

  const validate = (): string | null => {
    if (currentUsesPin && currentPin.length !== currentPinLen) {
      return "Enter your current PIN to change the lock.";
    }
    if (currentUsesPassword && currentPassword.length === 0) {
      return "Enter your current password to change the lock.";
    }
    if (usesPin) {
      if (pin.length !== pinLength) return `PIN must be ${pinLength} digits.`;
      if (!/^\d+$/.test(pin)) return "PIN must contain digits only.";
      if (pin !== pinConfirm) return "PIN and confirmation do not match.";
    }
    if (usesPassword) {
      // Mirror the Rust-side minimum in `security::setup`. Rust is the
      // source of truth — frontend check is a UX nicety so users see the
      // problem before the round-trip.
      if (password.length < 8)
        return "Password must be at least 8 characters.";
      if (password !== passwordConfirm)
        return "Password and confirmation do not match.";
    }
    return null;
  };

  const handleSubmit = async () => {
    const v = validate();
    if (v) {
      setError(v);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onSubmit({
        method,
        pin: usesPin ? pin : undefined,
        password: usesPassword ? password : undefined,
        pin_length: usesPin ? pinLength : undefined,
        hint: hint.trim() ? hint.trim() : undefined,
        current_pin: currentUsesPin ? currentPin : undefined,
        current_password: currentUsesPassword ? currentPassword : undefined,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
      className="space-y-5"
    >
      {replacing && (currentUsesPin || currentUsesPassword) && (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.04] p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/15">
              <ShieldCheck className="h-5 w-5 text-amber-500" />
            </div>
            <div>
              <h3 className="text-sm font-medium text-foreground/90">
                Confirm current credentials
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-foreground/65">
                Enter your current lock to authorise replacing it.
              </p>
            </div>
          </div>
          {currentUsesPin && (
            <div>
              <Label htmlFor="setup-current-pin">Current PIN</Label>
              <Input
                id="setup-current-pin"
                className="mt-1.5 placeholder:text-foreground/35"
                type="password"
                inputMode="numeric"
                autoComplete="current-password"
                maxLength={currentPinLen}
                value={currentPin}
                onChange={(e) =>
                  setCurrentPin(
                    e.target.value.replace(/\D/g, "").slice(0, currentPinLen),
                  )
                }
                placeholder={"•".repeat(currentPinLen)}
              />
            </div>
          )}
          {currentUsesPassword && (
            <div>
              <Label htmlFor="setup-current-password">Current password</Label>
              <Input
                id="setup-current-password"
                className="mt-1.5"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>
          )}
        </div>
      )}

      <div className="rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5 space-y-5">
        {/* Method picker */}
        <div>
          <Label>Lock method</Label>
          <div className="mt-2 grid gap-2 sm:grid-cols-3">
            <MethodTile
              title="PIN"
              hint="Quick — digits only"
              selected={method === "pin"}
              onClick={() => setMethod("pin")}
            />
            <MethodTile
              title="Password"
              hint="Standard"
              selected={method === "password"}
              onClick={() => setMethod("password")}
            />
            <MethodTile
              title="PIN + password"
              hint="Two factors"
              selected={method === "both"}
              onClick={() => setMethod("both")}
            />
          </div>
        </div>

        {usesPin && (
          <>
            <Separator />
            <div>
              <Label>PIN length</Label>
              <div className="mt-2 flex gap-2">
                {([4, 6, 8] as const).map((n) => (
                  <button
                    key={n}
                    type="button"
                    aria-pressed={pinLength === n}
                    onClick={() => setPinLength(n)}
                    className={cn(
                      "h-9 w-14 rounded-lg border text-sm font-medium transition-colors",
                      pinLength === n
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : "border-foreground/10 bg-foreground/[0.03] text-foreground/65 hover:bg-foreground/[0.07]",
                    )}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="setup-new-pin">New PIN</Label>
                <Input
                  id="setup-new-pin"
                  className="mt-1.5 placeholder:text-foreground/35"
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  maxLength={pinLength}
                  value={pin}
                  onChange={(e) =>
                    setPin(e.target.value.replace(/\D/g, "").slice(0, pinLength))
                  }
                  placeholder={"•".repeat(pinLength)}
                />
              </div>
              <div>
                <Label htmlFor="setup-confirm-pin">Confirm PIN</Label>
                <Input
                  id="setup-confirm-pin"
                  className="mt-1.5 placeholder:text-foreground/35"
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  maxLength={pinLength}
                  value={pinConfirm}
                  onChange={(e) =>
                    setPinConfirm(
                      e.target.value.replace(/\D/g, "").slice(0, pinLength),
                    )
                  }
                  placeholder={"•".repeat(pinLength)}
                />
              </div>
            </div>
          </>
        )}

        {usesPassword && (
          <>
            <Separator />
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="setup-new-password">New password</Label>
                <Input
                  id="setup-new-password"
                  className="mt-1.5"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 8 characters"
                />
              </div>
              <div>
                <Label htmlFor="setup-confirm-password">Confirm password</Label>
                <Input
                  id="setup-confirm-password"
                  className="mt-1.5"
                  type="password"
                  autoComplete="new-password"
                  value={passwordConfirm}
                  onChange={(e) => setPasswordConfirm(e.target.value)}
                  placeholder="Repeat password"
                />
              </div>
            </div>
          </>
        )}

        <Separator />

        <div>
          <Label htmlFor="setup-hint">
            Hint <span className="text-foreground/40">(optional)</span>
          </Label>
          <Input
            id="setup-hint"
            className="mt-1.5"
            value={hint}
            onChange={(e) => setHint(e.target.value)}
            placeholder="e.g. street I grew up on"
            maxLength={120}
          />
          <p className="mt-1.5 text-xs text-foreground/50">
            Shown on the lock screen via "Show hint". Don't put the actual
            secret in here.
          </p>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive"
        >
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex items-center justify-between">
        <p className="text-xs text-foreground/45">
          Lost credentials cannot be recovered — only the hint can help.
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy} className="gap-1.5">
            <Check className="h-4 w-4" />
            {busy ? "Saving…" : "Enable lock"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function MethodTile({
  title,
  hint,
  selected,
  onClick,
}: {
  title: string;
  hint: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
        selected
          ? "border-primary/60 bg-primary/10"
          : "border-foreground/10 bg-foreground/[0.03] hover:bg-foreground/[0.07]",
      )}
    >
      <span
        className={cn(
          "text-[13px] font-semibold",
          selected ? "text-foreground" : "text-foreground/85",
        )}
      >
        {title}
      </span>
      <span className="text-xs text-foreground/50">{hint}</span>
    </button>
  );
}
