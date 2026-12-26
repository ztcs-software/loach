//! Settings → Providers: the named connections (`providersStore`). Ollama's
//! card is always there (it can be switched off, not removed); any number of
//! OpenAI-compatible connections can be added from a preset, edited, tested
//! and removed, each with its own API key in the OS keyring; and one
//! Anthropic connection, with a key or this computer's Anthropic sign-in.

import { useEffect, useRef, useState } from "react";
import { ChevronDown, FolderOpen, Loader2, Play, Plug, Plus, RotateCw, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useConfirm } from "@/components/ConfirmDialog";
import { EngineSetup } from "@/components/EngineSetup";
import { backendLabel, engineUsable, formatBytes } from "@/lib/engineSetup";
import { useEngineStore } from "@/stores/engineStore";
import {
  ANTHROPIC_FALLBACKS_URL,
  ANTHROPIC_KEY_URL,
  ANTHROPIC_SIGN_IN_URL,
  anthropicOptions,
  type AnthropicOptions,
} from "@/lib/anthropic";
import { ConnTestResult, type ConnTestState } from "@/components/settings/ConnTest";
import { SectionTitle, baseUrlProblem } from "@/components/settings/shared";
import { needsDefaultModel } from "@/lib/modelChoice";
import { PROVIDER_PRESETS, presetOf, type ProviderPreset } from "@/lib/providerPresets";
import {
  builtinModelsStorage,
  engineOpenLogs,
  engineStart,
  engineStop,
  engineUninstall,
  openExternal,
  providerTest,
} from "@/lib/tauri";
import { useModelsStore } from "@/stores/modelsStore";
import { sameServer, suggestedModelFor, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { ANTHROPIC_ID, type ProviderConnection, type ProviderId, type ProviderKind } from "@/types";

function toastError(title: string, e: unknown) {
  useToastStore.getState().push({ kind: "error", title, body: e instanceof Error ? e.message : String(e) });
}

/** Re-list the models, then make connection `id`'s suggested model (its
 *  preset's first recommendation it lists, else its first chat model) the
 *  default — only while "Use most recent" has no usable model yet (D21): a
 *  default the user already has never changes. */
async function adoptDefaultIfNone(id: ProviderId) {
  await useModelsStore.getState().refresh();
  const settings = useSettingsStore.getState();
  const { connections } = useProvidersStore.getState();
  if (!needsDefaultModel(settings.default_model_choice, settings.default_provider, settings.default_model ?? "", connections)) {
    return;
  }
  const model = suggestedModelFor(id, useModelsStore.getState().models, connections);
  if (model) await settings.setProviderDefault(id, model);
}

/** Under an API key field: what the key is for on this preset's server, and
 *  where to get one or read about it. */
function KeyHelp({ preset }: { preset: ProviderPreset | undefined }) {
  const url = preset?.key_url;
  return (
    <p className="mt-1.5 text-xs text-foreground/50">
      {!preset || !url
        ? "Leave blank for local servers (llama.cpp, LM Studio, vLLM). Only required for hosted providers."
        : preset.needs_key
          ? `${preset.label} needs an API key. `
          : "Leave blank unless you set up API keys on this server. "}
      {url && (
        <button
          type="button"
          onClick={() => void openExternal(url)}
          className="text-foreground/65 underline-offset-2 hover:text-foreground hover:underline"
        >
          {preset?.needs_key ? "Create an API key →" : "About its API keys →"}
        </button>
      )}
    </p>
  );
}

/** A new connection being filled in, from `preset`. */
interface Draft {
  preset: ProviderPreset;
  name: string;
  base_url: string;
  key: string;
}

export function ProvidersTab() {
  const connections = useProvidersStore((s) => s.connections);
  const save = useProvidersStore((s) => s.save);
  const [draft, setDraft] = useState<Draft | null>(null);
  const hasAnthropic = connections.some((c) => c.kind === "anthropic");

  // Added at once: its card is where the key or the sign-in is set, and
  // nothing is listed from it until one is.
  const addAnthropic = async () => {
    try {
      await save({ kind: "anthropic", name: "Anthropic", base_url: "", enabled: true });
    } catch (e) {
      toastError("Couldn't add Anthropic", e);
    }
  };

  return (
    <>
      <SectionTitle>Providers</SectionTitle>
      <p className="-mt-3 text-[13px] text-foreground/55">
        The servers Loach sends chats to. Each model picker lists the models of every connection switched on here.
      </p>

      <EngineCard connection={connections.find((c) => c.kind === "builtin")} />

      {connections.map((c) =>
        c.kind === "builtin" ? null : c.kind === "anthropic" ? (
          <AnthropicCard key={c.id} connection={c} />
        ) : (
          <ConnectionCard key={c.id} connection={c} />
        ),
      )}

      {draft ? (
        <DraftCard draft={draft} onChange={setDraft} onDone={() => setDraft(null)} />
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="gap-1.5">
              <Plus className="h-4 w-4" />
              Add a connection
              <ChevronDown className="h-4 w-4 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-72">
            {!hasAnthropic && (
              <DropdownMenuItem onSelect={() => void addAnthropic()} className="flex flex-col items-start gap-0.5">
                <span className="text-[13px]">Anthropic</span>
                <span className="text-xs text-foreground/55">Claude, through Anthropic's API</span>
              </DropdownMenuItem>
            )}
            {PROVIDER_PRESETS.map((p) => (
              <DropdownMenuItem
                key={p.id}
                onSelect={() => setDraft({ preset: p, name: p.label, base_url: p.base_url, key: "" })}
                className="flex flex-col items-start gap-0.5"
              >
                <span className="text-[13px]">{p.label}</span>
                {p.base_url && <span className="font-mono text-xs text-foreground/55">{p.base_url}</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

/** "Test connection" for a connection as typed. Results land only on the
 *  run the latest edit belongs to: `bump` on every change. */
function useConnTest() {
  const [state, setState] = useState<ConnTestState>({ kind: "idle" });
  // Bumped by every change to the card, so the old URL's answer can't
  // arrive after an edit as if current.
  const seq = useRef(0);
  const bump = () => {
    seq.current++;
    setState({ kind: "idle" });
  };
  const run = async (args: Parameters<typeof providerTest>[0]) => {
    const mine = ++seq.current;
    setState({ kind: "testing" });
    try {
      const models = await providerTest(args);
      if (seq.current === mine) setState({ kind: "ok", modelCount: models.length });
    } catch (e) {
      if (seq.current === mine) setState({ kind: "error", error: e instanceof Error ? e.message : String(e) });
    }
  };
  return { state, bump, run };
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="space-y-3 rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-4">{children}</div>;
}

function KindTag({ kind }: { kind: ProviderKind }) {
  return (
    <span className="shrink-0 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-[11px] font-medium text-foreground/55">
      {kind === "ollama"
        ? "Ollama"
        : kind === "builtin"
          ? "On this computer"
          : kind === "anthropic"
            ? "Anthropic"
            : "OpenAI-compatible"}
    </span>
  );
}

function TestButton({ test, disabled, onClick }: { test: ConnTestState; disabled?: boolean; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" onClick={onClick} disabled={disabled || test.kind === "testing"} className="gap-1.5">
      {test.kind === "testing" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />}
      Test connection
    </Button>
  );
}

/** What the engine is doing, in a few words. */
function engineState(status: ReturnType<typeof useEngineStore.getState>["status"]): string {
  switch (status?.state) {
    case "ready":
      return "Running";
    case "starting":
      return "Starting…";
    case "stopped":
      return "Stopped — it starts when a chat needs it";
    case "failed":
      return `Stopped after an error: ${status.error}`;
    case "installing":
      return "Installing…";
    default:
      return "";
  }
}

/**
 * The built-in engine: its setup while it isn't installed (the same screen
 * onboarding shows), else how it's doing — running or stopped, its version
 * and llama.cpp build, its models folder — with Start / Stop, its logs, an
 * update when this Loach pins a newer engine, and Uninstall. Its connection
 * (there while it's installed) can be renamed and switched off here too.
 */
function EngineCard({ connection: c }: { connection: ProviderConnection | undefined }) {
  const status = useEngineStore((s) => s.status);
  const setStatus = useEngineStore((s) => s.setStatus);
  const save = useProvidersStore((s) => s.save);
  const { confirm } = useConfirm();
  const [name, setName] = useState(c?.name ?? "Built-in");
  const [busy, setBusy] = useState(false);
  const [storage, setStorage] = useState<{ path: string; bytes: number } | null>(null);
  const usable = engineUsable(status);
  const onDisk = !!status && status.version !== null;

  useEffect(() => {
    if (c) setName(c.name);
  }, [c]);
  useEffect(() => {
    void builtinModelsStorage()
      .then(setStorage)
      .catch(() => setStorage(null));
  }, [onDisk]);

  const persist = async (fields: { name: string; enabled: boolean }) => {
    if (!c) return;
    setBusy(true);
    try {
      const saved = await save({ id: c.id, base_url: "", ...fields });
      setName(saved.name);
      void useModelsStore.getState().refresh();
    } catch (e) {
      toastError("Couldn't save the connection", e);
    } finally {
      setBusy(false);
    }
  };

  const run = async (what: string, action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toastError(what, e);
    } finally {
      setBusy(false);
    }
  };

  const onUninstall = async (removeModels: boolean) => {
    const ok = await confirm({
      title: removeModels ? "Uninstall the engine and delete its models?" : "Uninstall the built-in engine?",
      body: removeModels
        ? `The engine, its llama.cpp build and every downloaded model${storage ? ` (${formatBytes(storage.bytes)})` : ""} are deleted from this computer. Chats keep their messages.`
        : "The engine and its llama.cpp build are deleted; downloaded models stay, for a later reinstall (Settings → Data can delete them). Chats keep their messages.",
      confirmLabel: "Uninstall",
      destructive: true,
    });
    if (!ok) return;
    await run("Couldn't uninstall the engine", async () => setStatus(await engineUninstall(removeModels)));
  };

  const running = status?.state === "ready" || status?.state === "starting";
  return (
    <Card>
      <div className="flex items-center gap-2">
        {c ? (
          <Input
            aria-label="Connection name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (name.trim() && name.trim() !== c.name) void persist({ name: name.trim(), enabled: c.enabled });
            }}
            className="h-8 max-w-[240px] font-medium"
          />
        ) : (
          <span className="text-[13px] font-medium">Built-in engine</span>
        )}
        <KindTag kind="builtin" />
        {c && (
          <div className="ml-auto flex items-center gap-2">
            <Switch
              checked={c.enabled}
              disabled={busy}
              onCheckedChange={(next) => void persist({ name: c.name, enabled: next })}
              aria-label={`Use ${c.name}`}
            />
          </div>
        )}
      </div>
      <p className="text-xs text-foreground/50">
        Loach's own engine (Lemonade running llama.cpp), on this computer. It starts when a chat needs it.
      </p>

      {(!usable || status?.update_available) && <EngineSetup />}
      {status?.version === null && !!storage?.bytes && (
        <p className="text-xs text-foreground/50">
          {formatBytes(storage.bytes)} of models from an earlier install are still on this computer, ready for a
          reinstall. Settings → Data can delete them.
        </p>
      )}
      {onDisk && status.state !== "installing" && status.state !== "unsupported" && (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
            <dt className="text-foreground/50">Status</dt>
            <dd className="min-w-0 break-words">{engineState(status)}</dd>
            <dt className="text-foreground/50">Version</dt>
            <dd>
              Lemonade {status.version}
              {status.backend && ` · llama.cpp for ${backendLabel(status.backend)}`}
            </dd>
            {storage && (
              <>
                <dt className="text-foreground/50">Models</dt>
                <dd className="min-w-0 break-all">
                  {formatBytes(storage.bytes)} in <span className="font-mono text-xs">{storage.path}</span>
                </dd>
              </>
            )}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run("Couldn't stop the engine", async () => setStatus(await engineStop()))}
                  className="gap-1.5"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run("Couldn't restart the engine", async () => {
                      await engineStop();
                      setStatus(await engineStart());
                    })
                  }
                  className="gap-1.5"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  Restart
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void run("Couldn't start the engine", async () => setStatus(await engineStart()))}
                className="gap-1.5"
              >
                <Play className="h-3.5 w-3.5" />
                Start
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => void run("Couldn't open the logs", engineOpenLogs)} className="gap-1.5">
              <FolderOpen className="h-3.5 w-3.5" />
              Open logs
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="ghost" disabled={busy} className="gap-1.5 text-foreground/60">
                  <Trash2 className="h-3.5 w-3.5" />
                  Uninstall
                  <ChevronDown className="h-3.5 w-3.5 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem onSelect={() => void onUninstall(false)}>Uninstall, keep the models</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void onUninstall(true)}>Uninstall and delete the models</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </>
      )}
    </Card>
  );
}

/** A link under a field, opened in the browser. */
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

/** The Anthropic connection: no URL to edit, an API key or this computer's
 *  Anthropic sign-in, and the refusal-fallbacks switch (D8, on unless turned
 *  off), which says what it does and how it's billed. */
function AnthropicCard({ connection: c }: { connection: ProviderConnection }) {
  const save = useProvidersStore((s) => s.save);
  const remove = useProvidersStore((s) => s.remove);
  const setKey = useProvidersStore((s) => s.setKey);
  const clearKey = useProvidersStore((s) => s.clearKey);
  const keySet = useProvidersStore((s) => !!s.keySet[c.id]);
  const { confirm } = useConfirm();
  const options = anthropicOptions(c);

  const [name, setName] = useState(c.name);
  const [pendingKey, setPendingKey] = useState("");
  const [busy, setBusy] = useState(false);
  const test = useConnTest();

  const persist = async (fields: { name?: string; enabled?: boolean; options?: AnthropicOptions }) => {
    setBusy(true);
    try {
      const saved = await save({
        id: c.id,
        name: fields.name ?? c.name,
        base_url: "",
        enabled: fields.enabled ?? c.enabled,
        options: { ...(fields.options ?? options) },
      });
      setName(saved.name);
      test.bump();
      if (fields.options?.machine_auth !== undefined && fields.options.machine_auth !== options.machine_auth) {
        void adoptDefaultIfNone(c.id);
      } else {
        void useModelsStore.getState().refresh();
      }
    } catch (e) {
      toastError("Couldn't save the connection", e);
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    const ok = await confirm({
      title: `Remove ${c.name}?`,
      body: "Its API key is deleted from this computer. Chats, agents and Spaces using it keep their messages, and ask for another model on their next send.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove(c.id);
      void useModelsStore.getState().refresh();
    } catch (e) {
      toastError("Couldn't remove the connection", e);
    }
  };

  const onSaveKey = async () => {
    setBusy(true);
    try {
      await setKey(c.id, pendingKey);
      setPendingKey("");
      test.bump();
      void adoptDefaultIfNone(c.id);
    } catch (e) {
      toastError("Couldn't save API key", e);
    } finally {
      setBusy(false);
    }
  };

  const onClearKey = async () => {
    const ok = await confirm({
      title: "Remove the stored API key?",
      body: "Loach can't show it again: you'll need to paste it in again to use Anthropic with a key.",
      confirmLabel: "Remove key",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await clearKey(c.id);
      test.bump();
      void useModelsStore.getState().refresh();
    } catch (e) {
      toastError("Couldn't clear API key", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="flex items-center gap-2">
        <Input
          aria-label="Connection name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name.trim() && name.trim() !== c.name) void persist({ name: name.trim() });
          }}
          className="h-8 max-w-[240px] font-medium"
        />
        <KindTag kind={c.kind} />
        <div className="ml-auto flex items-center gap-2">
          <Switch
            checked={c.enabled}
            disabled={busy}
            onCheckedChange={(next) => void persist({ enabled: next })}
            aria-label={`Use ${c.name}`}
          />
          <Button variant="ghost" size="icon" className="h-8 w-8 text-foreground/55" onClick={() => void onRemove()} aria-label={`Remove ${c.name}`}>
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {!options.machine_auth && (
        <div>
          <Label htmlFor="provider-key-anthropic">API key</Label>
          <div className="mt-1.5 flex gap-2">
            <Input
              id="provider-key-anthropic"
              type="password"
              placeholder={keySet ? "•••••••• (stored)" : "sk-ant-…"}
              value={pendingKey}
              onChange={(e) => {
                setPendingKey(e.target.value);
                test.bump();
              }}
            />
            <Button disabled={busy || !pendingKey} onClick={() => void onSaveKey()}>
              Save
            </Button>
            {keySet && (
              <Button variant="outline" disabled={busy} onClick={() => void onClearKey()}>
                Clear
              </Button>
            )}
          </div>
          <p className="mt-1.5 text-xs text-foreground/50">
            Anthropic needs an API key or a sign-in. <HelpLink url={ANTHROPIC_KEY_URL}>Create an API key →</HelpLink>
          </p>
        </div>
      )}

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="anthropic-machine-auth">Use this computer's Anthropic sign-in</Label>
          <p className="mt-1 text-xs text-foreground/50">
            Instead of an API key: the sign-in from Anthropic's <code>ant auth login</code>, or ANTHROPIC_API_KEY set
            where Loach runs. <HelpLink url={ANTHROPIC_SIGN_IN_URL}>About signing in →</HelpLink>
          </p>
        </div>
        <Switch
          id="anthropic-machine-auth"
          checked={options.machine_auth}
          disabled={busy}
          onCheckedChange={(next) => void persist({ options: { ...options, machine_auth: next } })}
          className="shrink-0"
        />
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="anthropic-fallbacks">Retry declined requests on another model</Label>
          <p className="mt-1 text-xs text-foreground/50">
            When Claude's safety checks decline a request, Anthropic runs it again on the model it recommends for that
            case, in the same reply. That model's rates apply to its part. Models that don't offer this ignore it.{" "}
            <HelpLink url={ANTHROPIC_FALLBACKS_URL}>How it works →</HelpLink>
          </p>
        </div>
        <Switch
          id="anthropic-fallbacks"
          checked={options.fallbacks}
          disabled={busy}
          onCheckedChange={(next) => void persist({ options: { ...options, fallbacks: next } })}
          className="shrink-0"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <TestButton
          test={test.state}
          onClick={() =>
            void test.run({
              id: ANTHROPIC_ID,
              kind: "anthropic",
              base_url: c.base_url,
              api_key: options.machine_auth ? undefined : pendingKey || undefined,
              machine_auth: options.machine_auth,
            })
          }
        />
      </div>
      {test.state.kind !== "idle" && test.state.kind !== "testing" && (
        <ConnTestResult result={test.state} kind={c.kind} providerLabel={name.trim() || c.name} />
      )}
    </Card>
  );
}

function ConnectionCard({ connection: c }: { connection: ProviderConnection }) {
  const save = useProvidersStore((s) => s.save);
  const remove = useProvidersStore((s) => s.remove);
  const setKey = useProvidersStore((s) => s.setKey);
  const clearKey = useProvidersStore((s) => s.clearKey);
  const keySet = useProvidersStore((s) => !!s.keySet[c.id]);
  const autoLaunch = useSettingsStore((s) => s.ollama_auto_launch);
  const updateSetting = useSettingsStore((s) => s.update);
  const { confirm } = useConfirm();

  const [name, setName] = useState(c.name);
  const [url, setUrl] = useState(c.base_url);
  const [pendingKey, setPendingKey] = useState("");
  const [busy, setBusy] = useState(false);
  const test = useConnTest();

  const urlProblem = url.trim() === c.base_url ? null : baseUrlProblem(url.trim());
  const dirty = name.trim() !== c.name || url.trim() !== c.base_url;
  const takesKey = c.kind === "openai";

  // Anything that changes what the connection reaches refreshes the pickers'
  // lists and the Models page.
  const refreshModels = () => void useModelsStore.getState().refresh();

  const persist = async (fields: { name: string; base_url: string; enabled: boolean }) => {
    if (keySet && !sameServer(c.base_url, fields.base_url)) {
      const ok = await confirm({
        title: "Remove the stored API key?",
        body: `It was saved for ${c.base_url}. This address is another server, so saving it removes the key rather than send it there. You'll need to paste in a key for the new server.`,
        confirmLabel: "Save and remove key",
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const saved = await save({ id: c.id, ...fields });
      // The switch saves nothing typed, so what's typed stays to be saved.
      if (fields.enabled === c.enabled) {
        setName(saved.name);
        setUrl(saved.base_url);
      }
      refreshModels();
    } catch (e) {
      toastError("Couldn't save the connection", e);
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    const ok = await confirm({
      title: `Remove ${c.name}?`,
      body: "Its API key is deleted from this computer. Chats, agents and Spaces using it keep their messages, and ask for another model on their next send.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove(c.id);
      refreshModels();
    } catch (e) {
      toastError("Couldn't remove the connection", e);
    }
  };

  const onSaveKey = async () => {
    setBusy(true);
    try {
      await setKey(c.id, pendingKey);
      setPendingKey("");
      test.bump();
      void adoptDefaultIfNone(c.id);
    } catch (e) {
      // Keep `pendingKey` so the user can retry without retyping.
      toastError("Couldn't save API key", e);
    } finally {
      setBusy(false);
    }
  };

  const onClearKey = async () => {
    // Loach never shows a stored key, and most hosted providers won't show it
    // again either: right beside Save, one slip cost a new key.
    const ok = await confirm({
      title: "Remove the stored API key?",
      body: "Loach can't show it again: you'll need to paste it in again to use this endpoint.",
      confirmLabel: "Remove key",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await clearKey(c.id);
      test.bump();
      refreshModels();
    } catch (e) {
      toastError("Couldn't clear API key", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="flex items-center gap-2">
        <Input
          aria-label="Connection name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="h-8 max-w-[240px] font-medium"
        />
        <KindTag kind={c.kind} />
        <div className="ml-auto flex items-center gap-2">
          <Switch
            checked={c.enabled}
            disabled={busy}
            onCheckedChange={(next) => void persist({ name: c.name, base_url: c.base_url, enabled: next })}
            aria-label={`Use ${c.name}`}
          />
          {c.kind !== "ollama" && (
            <Button variant="ghost" size="icon" className="h-8 w-8 text-foreground/55" onClick={() => void onRemove()} aria-label={`Remove ${c.name}`}>
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <div>
        <Label htmlFor={`provider-url-${c.id}`}>Base URL</Label>
        <Input
          id={`provider-url-${c.id}`}
          className="mt-1.5"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            test.bump();
          }}
          placeholder={c.kind === "ollama" ? "http://localhost:11434" : "https://api.openai.com/v1"}
          aria-invalid={!!urlProblem}
          spellCheck={false}
        />
        {urlProblem && <p className="mt-1.5 text-xs text-destructive">{urlProblem}</p>}
        {c.kind === "ollama" && (
          <p className="mt-1.5 text-xs text-foreground/50">
            Auto-detected on app launch. Leave default unless you run Ollama remotely.
          </p>
        )}
      </div>

      {takesKey && (
        <div>
          <Label htmlFor={`provider-key-${c.id}`}>API key</Label>
          <div className="mt-1.5 flex gap-2">
            <Input
              id={`provider-key-${c.id}`}
              type="password"
              placeholder={keySet ? "•••••••• (stored)" : "sk-…"}
              value={pendingKey}
              onChange={(e) => setPendingKey(e.target.value)}
            />
            <Button disabled={busy || !pendingKey} onClick={() => void onSaveKey()}>
              Save
            </Button>
            {keySet && (
              <Button variant="outline" disabled={busy} onClick={() => void onClearKey()}>
                Clear
              </Button>
            )}
          </div>
          <KeyHelp preset={presetOf(c)} />
        </div>
      )}

      {c.kind === "ollama" && (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor="setting-ollama-auto-launch" className="flex items-center gap-1.5">
              <Play className="h-3.5 w-3.5 text-foreground/60" />
              Auto-launch Ollama
            </Label>
            <p className="mt-1 text-xs text-foreground/50">
              Start Ollama when Loach opens, if it isn't already running. Only works when the base URL above points at
              this computer. You can always start it by hand from the model picker.
            </p>
          </div>
          <Switch
            id="setting-ollama-auto-launch"
            checked={autoLaunch}
            onCheckedChange={(next) => void updateSetting("ollama_auto_launch", next)}
            className="shrink-0"
            aria-label="Auto-launch Ollama"
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <TestButton
          test={test.state}
          disabled={!!urlProblem}
          onClick={() =>
            void test.run({ id: c.id, kind: c.kind, base_url: url.trim(), api_key: pendingKey || undefined })
          }
        />
        {dirty && (
          <>
            <Button
              size="sm"
              disabled={busy || !!urlProblem || !name.trim()}
              onClick={() => void persist({ name: name.trim(), base_url: url.trim(), enabled: c.enabled })}
            >
              Save changes
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setName(c.name);
                setUrl(c.base_url);
                test.bump();
              }}
            >
              Cancel
            </Button>
          </>
        )}
      </div>
      {test.state.kind !== "idle" && test.state.kind !== "testing" && (
        <ConnTestResult result={test.state} kind={c.kind} providerLabel={name.trim() || c.name} />
      )}
    </Card>
  );
}

function DraftCard({
  draft,
  onChange,
  onDone,
}: {
  draft: Draft;
  onChange: (d: Draft) => void;
  onDone: () => void;
}) {
  const save = useProvidersStore((s) => s.save);
  const setKey = useProvidersStore((s) => s.setKey);
  const [busy, setBusy] = useState(false);
  const test = useConnTest();
  const url = draft.base_url.trim();
  const urlProblem = url ? baseUrlProblem(url) : null;

  const edit = (patch: Partial<Draft>) => {
    onChange({ ...draft, ...patch });
    test.bump();
  };

  const add = async () => {
    setBusy(true);
    try {
      const saved = await save({
        kind: "openai",
        preset: draft.preset.id,
        name: draft.name.trim(),
        base_url: url,
        enabled: true,
      });
      if (draft.key.trim()) {
        try {
          await setKey(saved.id, draft.key);
        } catch (e) {
          // The connection is there; only its key isn't. Its card offers Save.
          toastError(`${saved.name} was added, but its API key couldn't be saved`, e);
        }
      }
      void adoptDefaultIfNone(saved.id);
      onDone();
    } catch (e) {
      toastError("Couldn't add the connection", e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="flex items-center gap-2">
        <Input
          aria-label="Connection name"
          value={draft.name}
          onChange={(e) => edit({ name: e.target.value })}
          className="h-8 max-w-[240px] font-medium"
          autoFocus
        />
        <KindTag kind="openai" />
      </div>
      <div>
        <Label htmlFor="provider-url-new">Base URL</Label>
        <Input
          id="provider-url-new"
          className="mt-1.5"
          value={draft.base_url}
          onChange={(e) => edit({ base_url: e.target.value })}
          placeholder="https://…/v1"
          aria-invalid={!!urlProblem}
          spellCheck={false}
        />
        {urlProblem && <p className="mt-1.5 text-xs text-destructive">{urlProblem}</p>}
      </div>
      <div>
        <Label htmlFor="provider-key-new">API key</Label>
        <Input
          id="provider-key-new"
          className="mt-1.5"
          type="password"
          placeholder="sk-…"
          value={draft.key}
          onChange={(e) => edit({ key: e.target.value })}
        />
        <KeyHelp preset={draft.preset} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <TestButton
          test={test.state}
          disabled={!url || !!urlProblem}
          onClick={() => void test.run({ kind: "openai", base_url: url, api_key: draft.key || undefined })}
        />
        <Button size="sm" disabled={busy || !url || !!urlProblem || !draft.name.trim()} onClick={() => void add()}>
          Add connection
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
      {test.state.kind !== "idle" && test.state.kind !== "testing" && (
        <ConnTestResult result={test.state} kind="openai" providerLabel={draft.name.trim() || draft.preset.label} />
      )}
    </Card>
  );
}
