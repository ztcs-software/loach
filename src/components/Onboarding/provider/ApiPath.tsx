// Onboarding's "Connect a provider" paths for APIs: OpenAI, Google Gemini or
// any other OpenAI-compatible server (a base URL and, where it needs one, a
// key), and Anthropic (a key, or this computer's Anthropic sign-in). Each
// checks the connection as typed before it saves anything, then shows the
// model new chats will start on.

import { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Check, Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ANTHROPIC_DEFAULT_MODELS, ANTHROPIC_KEY_URL, ANTHROPIC_SIGN_IN_URL, anthropicOptions } from "@/lib/anthropic";
import { rankChatModels } from "@/lib/modelChoice";
import { type ProviderPreset } from "@/lib/providerPresets";
import { openExternal, providerTest } from "@/lib/tauri";
import { useModelsStore } from "@/stores/modelsStore";
import { connectionOf, sameServer, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { ANTHROPIC_ID, type ModelInfo, type ProviderConnection, type ProviderId } from "@/types";
import { baseUrlProblem } from "@/components/settings/shared";
import { OnboardingDefaultPicker } from "./shared";

/** A reachable endpoint with nothing to chat with — LM Studio with no model
 *  loaded answers `{"data":[]}`. "You're ready to chat" there ended the wizard
 *  with no model. */
const NO_MODELS = "Connected, but this server lists no models — load one, then verify again.";

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Pin `best` as the default model on `provider`, unless the default already
 *  is one of `listed` there (a pick from the picker below, or an earlier
 *  verify): re-verifying mustn't stamp the user's choice back to the top. */
async function pinUnlessPicked(provider: ProviderId, listed: ModelInfo[], best: string) {
  const settings = useSettingsStore.getState();
  const picked = settings.default_provider === provider && listed.some((m) => m.id === settings.default_model);
  if (!picked) await settings.setProviderDefault(provider, best);
}

function KeyField({
  id,
  value,
  onChange,
  stored,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  stored: boolean;
  placeholder: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative flex-1">
      <Input
        id={id}
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={stored ? "•••••••• (stored)" : placeholder}
        className="h-9 pr-9 font-mono text-[13px]"
      />
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        className="absolute right-1 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-foreground/55 hover:bg-foreground/[0.06] hover:text-foreground"
        aria-label={show ? "Hide key" : "Show key"}
      >
        {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

/** Submits the form it's in, as Enter in its fields does. */
function VerifyButton({ busy, disabled }: { busy: boolean; disabled?: boolean }) {
  return (
    <Button size="sm" type="submit" disabled={busy || disabled} className="gap-1.5">
      {busy ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : (
        // Arrow (not Check) before the click — Check would read as "already
        // verified". The success line below owns the check-mark.
        <ArrowRight className="h-3.5 w-3.5" />
      )}
      {busy ? "Verifying" : "Verify & save"}
    </Button>
  );
}

function Outcome({ error, verified, keyStored }: { error: string | null; verified: boolean; keyStored: boolean }) {
  if (error) {
    return (
      <p role="alert" className="flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        {error}
      </p>
    );
  }
  if (verified) {
    return (
      <p role="status" className="flex items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-[13px] text-emerald-800 dark:text-emerald-300">
        <Check className="h-3.5 w-3.5" />
        Connection verified — you're ready to chat.
      </p>
    );
  }
  if (keyStored) {
    return (
      <p className="flex items-center gap-1.5 rounded-lg border border-foreground/10 bg-foreground/[0.03] px-3 py-2 text-[13px] text-foreground/65">
        <KeyRound className="h-3.5 w-3.5" />
        Key stored — not verified yet.
      </p>
    );
  }
  return null;
}

function HelpLink({ url, children }: { url: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(url)}
      className="text-foreground/65 underline-offset-2 hover:text-foreground hover:underline"
    >
      {children}
    </button>
  );
}

/** The connection a preset's path sets up: the one added from that preset
 *  (OpenAI's is 1.8's `openai`), if there is one. */
function connectionFor(preset: ProviderPreset, connections: ProviderConnection[]): ProviderConnection | undefined {
  return connections.find((c) => c.kind === "openai" && (c.preset === preset.id || c.id === preset.id));
}

/**
 * An OpenAI-compatible connection from a preset: its base URL (the preset's,
 * or the connection's own if it has one) and a key where the server needs
 * one. A typed key is checked as typed, before anything is saved, so a
 * failed check leaves a working pair as it was.
 */
export function KeyPath({
  preset,
  onProvisioned,
  onUnprovisioned,
}: {
  preset: ProviderPreset;
  onProvisioned: () => void;
  onUnprovisioned: () => void;
}) {
  const connection = useProvidersStore((s) => connectionFor(preset, s.connections));
  const keyStored = useProvidersStore((s) => !!connection && !!s.keySet[connection.id]);
  const pinnedModel = useSettingsStore((s) => s.default_model);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);

  const [url, setUrl] = useState(connection?.base_url ?? preset.base_url);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  /** Models the verified server listed, best chat model first. */
  const [catalog, setCatalog] = useState<ModelInfo[]>([]);
  // Set once Verify & save starts: its result is the one that counts.
  const superseded = useRef(false);

  // A stored key isn't a verified one — it may have been revoked since — so
  // a connection set up before (the user came back to this step) is checked
  // once on mount; its answer re-enables Continue and refills the picker.
  // Mount-only on purpose: the parent passes `onProvisioned` inline.
  useEffect(() => {
    const c = connection;
    if (!c || !(useProvidersStore.getState().keySet[c.id] || !preset.needs_key)) return;
    void providerTest({ id: c.id, kind: "openai", base_url: c.base_url })
      .then((list) => {
        if (superseded.current) return;
        const ranked = rankChatModels(list, preset.default_models);
        setCatalog(ranked);
        if (ranked.length === 0) return setError(NO_MODELS);
        setVerified(true);
        onProvisioned();
      })
      .catch(() => {
        // Quietly: nothing was typed yet, so there's nothing to blame.
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSave = async () => {
    const typed = key.trim();
    const target = url.trim();
    const problem = baseUrlProblem(target);
    if (problem) {
      setError(problem);
      setVerified(false);
      return;
    }
    superseded.current = true;
    setError(null);
    setBusy(true);
    try {
      // The stored key goes along only while the URL is still the saved one,
      // and saving another server's removes it.
      const list = await providerTest({ id: connection?.id, kind: "openai", base_url: target, api_key: typed || undefined });
      const store = useProvidersStore.getState();
      const saved =
        connection && connection.base_url === target
          ? connection
          : await store.save(
              connection
                ? { id: connection.id, name: connection.name, base_url: target, enabled: true }
                : { kind: "openai", preset: preset.id, name: preset.id === "custom" ? "OpenAI-compatible" : preset.label, base_url: target, enabled: true },
            );
      if (typed) {
        try {
          await store.setKey(saved.id, typed);
        } catch (e) {
          // The key just worked: it's the OS credential store that refused it.
          setError(`Couldn't store the key in the OS credential manager: ${message(e)}`);
          setVerified(false);
          return;
        }
      }
      const ranked = rankChatModels(list, preset.default_models);
      setCatalog(ranked);
      if (ranked.length === 0) {
        setKey("");
        setVerified(false);
        setError(NO_MODELS);
        onUnprovisioned();
        return;
      }
      await pinUnlessPicked(saved.id, ranked, ranked[0].id);
      await useModelsStore.getState().refresh();
      setVerified(true);
      setKey("");
      onProvisioned();
    } catch (e) {
      setError(`${message(e)}. ${typed || keyStored ? "Double-check the key and base URL." : "Double-check the base URL."}`);
      setVerified(false);
    } finally {
      setBusy(false);
    }
  };

  const keyHint = preset.needs_key
    ? `${preset.label} needs an API key.`
    : "Local servers like LM Studio usually need no key — leave it blank.";
  return (
    <div className="space-y-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
        className="space-y-4 rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-4"
      >
        <div>
          <Label htmlFor="onboarding-api-url">Base URL</Label>
          <Input
            id="onboarding-api-url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://…/v1"
            className="mt-1.5 h-9"
            spellCheck={false}
          />
          {preset.id === "custom" && (
            <p className="mt-1 text-xs text-foreground/50">
              vLLM, LM Studio, llama.cpp's server, LiteLLM, OpenRouter, or any OpenAI-compatible proxy.
            </p>
          )}
          {connection && keyStored && !key.trim() && !sameServer(connection.base_url, url.trim()) && (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
              Your stored API key was saved for another server. Saving this address removes it.
            </p>
          )}
        </div>
        <div>
          <Label htmlFor="onboarding-api-key">API key</Label>
          <div className="mt-1.5 flex gap-2">
            <KeyField id="onboarding-api-key" value={key} onChange={setKey} stored={keyStored} placeholder="sk-…" />
            <VerifyButton busy={busy} disabled={!url.trim()} />
          </div>
          <p className="mt-1.5 text-xs text-foreground/50">
            {keyHint} Keys are stored in your OS credential manager, never written to disk in plain text.{" "}
            {preset.key_url && <HelpLink url={preset.key_url}>{preset.needs_key ? "Create an API key →" : "About its API keys →"}</HelpLink>}
          </p>
        </div>
        <Outcome error={error} verified={verified} keyStored={keyStored} />
      </form>
      {catalog.length > 0 && connection && (
        <OnboardingDefaultPicker
          models={catalog}
          value={pinnedModel}
          onSelect={(id) => void setProviderDefault(connection.id, id)}
          hint={`${catalog.length} models available. Used for new chats — change it any time from the model dropdown.`}
        />
      )}
    </div>
  );
}

/**
 * Anthropic: a key, or this computer's Anthropic sign-in (`ant auth login`,
 * or ANTHROPIC_API_KEY in the environment). Adds the connection on the first
 * successful check.
 */
export function AnthropicPath({
  onProvisioned,
  onUnprovisioned,
}: {
  onProvisioned: () => void;
  onUnprovisioned: () => void;
}) {
  const connection = useProvidersStore((s) => s.connections.find((c) => c.id === ANTHROPIC_ID));
  const keyStored = useProvidersStore((s) => !!s.keySet[ANTHROPIC_ID]);
  const pinnedModel = useSettingsStore((s) => s.default_model);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);

  const [machineAuth, setMachineAuth] = useState(() => anthropicOptions(connection).machine_auth);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [catalog, setCatalog] = useState<ModelInfo[]>([]);
  // As in `KeyPath`: a connection set up before is checked once on mount.
  // Verify & save, or the other way of signing in, makes that moot.
  const superseded = useRef(false);
  useEffect(() => {
    if (!connection || !(keyStored || machineAuth)) return;
    void providerTest({ id: ANTHROPIC_ID, kind: "anthropic", base_url: connection.base_url, machine_auth: machineAuth })
      .then((list) => {
        const ranked = rankChatModels(list, ANTHROPIC_DEFAULT_MODELS);
        if (superseded.current || ranked.length === 0) return;
        setCatalog(ranked);
        setVerified(true);
        onProvisioned();
      })
      .catch(() => {
        // Quietly: nothing was typed yet, so there's nothing to blame.
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSave = async () => {
    superseded.current = true;
    setError(null);
    setBusy(true);
    const typed = machineAuth ? "" : key.trim();
    try {
      const list = await providerTest({
        id: connection ? ANTHROPIC_ID : undefined,
        kind: "anthropic",
        base_url: connection?.base_url ?? "https://api.anthropic.com",
        api_key: typed || undefined,
        machine_auth: machineAuth,
      });
      const store = useProvidersStore.getState();
      const options = { ...anthropicOptions(connectionOf(ANTHROPIC_ID)), machine_auth: machineAuth };
      const existing = connectionOf(ANTHROPIC_ID);
      await store.save(
        existing
          ? { id: ANTHROPIC_ID, name: existing.name, base_url: "", enabled: true, options: { ...options } }
          : { kind: "anthropic", name: "Anthropic", base_url: "", enabled: true, options: { ...options } },
      );
      if (typed) {
        try {
          await store.setKey(ANTHROPIC_ID, typed);
        } catch (e) {
          setError(`Couldn't store the key in the OS credential manager: ${message(e)}`);
          setVerified(false);
          return;
        }
      }
      const ranked = rankChatModels(list, ANTHROPIC_DEFAULT_MODELS);
      setCatalog(ranked);
      if (ranked.length === 0) {
        setVerified(false);
        setError("Connected, but Anthropic listed no models for these credentials.");
        onUnprovisioned();
        return;
      }
      await pinUnlessPicked(ANTHROPIC_ID, ranked, ranked[0].id);
      await useModelsStore.getState().refresh();
      setVerified(true);
      setKey("");
      onProvisioned();
    } catch (e) {
      setError(message(e));
      setVerified(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
        className="space-y-4 rounded-xl border border-foreground/[0.08] bg-foreground/[0.015] p-4"
      >
        {!machineAuth && (
          <div>
            <Label htmlFor="onboarding-anthropic-key">API key</Label>
            <div className="mt-1.5 flex gap-2">
              <KeyField id="onboarding-anthropic-key" value={key} onChange={setKey} stored={keyStored} placeholder="sk-ant-…" />
              <VerifyButton busy={busy} />
            </div>
            <p className="mt-1.5 text-xs text-foreground/50">
              Stored in your OS credential manager, never written to disk in plain text.{" "}
              <HelpLink url={ANTHROPIC_KEY_URL}>Create an API key →</HelpLink>
            </p>
          </div>
        )}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor="onboarding-anthropic-machine-auth">Use this computer's Anthropic sign-in instead</Label>
            <p className="mt-1 text-xs text-foreground/50">
              The sign-in from Anthropic's <code>ant auth login</code>, or ANTHROPIC_API_KEY set where Loach runs.{" "}
              <HelpLink url={ANTHROPIC_SIGN_IN_URL}>About signing in →</HelpLink>
            </p>
          </div>
          <Switch
            id="onboarding-anthropic-machine-auth"
            checked={machineAuth}
            onCheckedChange={(next) => {
              superseded.current = true;
              setMachineAuth(next);
              setVerified(false);
              setError(null);
            }}
            className="shrink-0"
          />
        </div>
        {machineAuth && (
          <div>
            <VerifyButton busy={busy} />
          </div>
        )}
        <p className="text-xs text-foreground/50">
          When Claude's safety checks decline a request, Anthropic retries it on the model it recommends for that case,
          at that model's rates. You can turn this off in Settings → Providers.
        </p>
        <Outcome error={error} verified={verified} keyStored={keyStored && !machineAuth} />
      </form>
      {catalog.length > 0 && (
        <OnboardingDefaultPicker
          models={catalog}
          value={pinnedModel}
          onSelect={(id) => void setProviderDefault(ANTHROPIC_ID, id)}
          hint={`${catalog.length} models available. Used for new chats — change it any time from the model dropdown.`}
        />
      )}
    </div>
  );
}
