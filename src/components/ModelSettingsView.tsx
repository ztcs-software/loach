import { useEffect, useId, useMemo, useState } from "react";
import { Brain, ChevronDown, Cpu, HardDrive, Info, Loader2, RotateCcw, Save, Sliders, SquarePen, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NumberInput } from "@/components/ui/number-input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { MetaChip, Page, PageHeader, PageMenu, SectionHeading } from "@/components/ui/page";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ConfirmDialog";
import { layerParams, parseOverrides, useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { isLocalKind, kindOf, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { defaultNumCtx, parseModelParameters } from "@/lib/modelParams";
import { hasField, paramsForKind, settingsKey, type ModelSettingsField } from "@/lib/modelSettings";
import { modelDetails } from "@/lib/tauri";
import { formatBytes } from "@/lib/engineSetup";
import { cn, radioGroupKeys } from "@/lib/utils";
import type { GenerationParams, ModelDetails } from "@/types";

/** Unsaved edits by `settingsKey`, for as long as the app runs. Back and New
 *  chat ask before dropping them, but the sidebar, a shortcut, search and the
 *  app lock leave this page too: the edits are there again on the way back. */
const drafts = new Map<string, { prompt: string; params: Partial<GenerationParams> }>();

/**
 * Model settings: one model's own system prompt and defaults, stored in Loach
 * (`model_settings`) for any kind of connection — the provider-neutral
 * replacement for 1.8's Modelfile editor. A send layers them over the
 * provider's own defaults and under the Space's and the chat's
 * (`chatStore.layerParams`); the system prompt joins every chat's.
 *
 * The fields are the ones the connection's kind takes
 * (`MODEL_SETTINGS_FIELDS`): GPU layers and threads for Ollama only, Thinking
 * for the local kinds. An empty field follows the layers below, whose value
 * it shows as its placeholder.
 */
export function ModelSettingsView() {
  const { confirm } = useConfirm();
  const viewing = useModelsStore((s) => s.viewingModel);
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const deleteModel = useModelsStore((s) => s.deleteModel);
  const saveModelSettings = useModelsStore((s) => s.saveModelSettings);
  const ensureModelSettings = useModelsStore((s) => s.ensureModelSettings);
  const row = useModelsStore((s) => (viewing ? s.modelSettings[settingsKey(viewing.provider, viewing.model)] : undefined));
  const listed = useModelsStore((s) =>
    viewing ? s.models.find((m) => m.provider === viewing.provider && m.id === viewing.model) : undefined,
  );
  const connection = useProvidersStore((s) => s.connections.find((c) => c.id === viewing?.provider));
  const kind = useProvidersStore((s) => (viewing ? kindOf(viewing.provider, s.connections) : undefined));
  const newSession = useChatStore((s) => s.newSession);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  const appNumCtx = useSettingsStore((s) => s.default_num_ctx);
  const thinkingDefault = useSettingsStore((s) => s.thinking_default);

  // The form follows the stored row: on opening, unless edits were left here,
  // and after a save.
  const storedPrompt = row?.system_prompt ?? "";
  const storedParams = useMemo(() => parseOverrides(row?.params_json ?? null), [row?.params_json]);
  const draftKey = viewing ? settingsKey(viewing.provider, viewing.model) : "";
  const [prompt, setPrompt] = useState(() => drafts.get(draftKey)?.prompt ?? storedPrompt);
  const [params, setParams] = useState(() => drafts.get(draftKey)?.params ?? storedParams);

  const [details, setDetails] = useState<ModelDetails | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    void ensureModelSettings();
  }, [ensureModelSettings]);

  useEffect(() => {
    const draft = drafts.get(draftKey);
    setPrompt(draft?.prompt ?? storedPrompt);
    setParams(draft?.params ?? storedParams);
    setSaveError(null);
  }, [storedPrompt, storedParams, draftKey]);

  // Filed as they're made. After the effect above, which reads the last ones.
  const dirty = prompt !== storedPrompt || !sameParams(params, storedParams);
  useEffect(() => {
    if (dirty) drafts.set(draftKey, { prompt, params });
    else drafts.delete(draftKey);
  }, [draftKey, dirty, prompt, params]);

  // What the provider says of the model: capabilities, its own defaults,
  // its window, a few facts. A reply for another model (the user moved on)
  // is ignored.
  useEffect(() => {
    if (!viewing) return;
    let cancelled = false;
    setDetails(null);
    setDetailsError(null);
    modelDetails(viewing.provider, viewing.model)
      .then((d) => !cancelled && setDetails(d))
      .catch((e: unknown) => !cancelled && setDetailsError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [viewing]);

  // The values under this model's settings: app defaults, Settings' window
  // (capped at the model's), the global Thinking default, the provider's
  // own defaults. Shown in empty fields.
  const inherited = useMemo<GenerationParams>(
    () =>
      layerParams({
        provider: viewing?.provider,
        defaultNumCtx: defaultNumCtx(appNumCtx, details?.context_max ?? undefined),
        modelDefaults: parseModelParameters(details?.parameters ?? null),
        thinkingDefault,
        modelSettings: {},
        spaceLayer: {},
        overrides: {},
      }),
    [viewing?.provider, appNumCtx, details, thinkingDefault],
  );

  if (!viewing) return null;
  const { provider, model } = viewing;
  const local = !!kind && isLocalKind(kind);
  const shows = (f: ModelSettingsField) => hasField(kind, f);
  const canThinkListed = details?.capabilities?.includes("thinking") ?? false;
  const isEmbedding = listed?.capabilities?.includes("embedding") ?? false;

  /** Whether this page may close: nothing unsaved, or the user drops it. */
  const mayLeave = async (): Promise<boolean> => {
    if (saving) return false;
    if (
      dirty &&
      !(await confirm({
        title: "Discard unsaved changes?",
        body: "Your edits to this model's settings haven't been saved.",
        confirmLabel: "Discard",
        cancelLabel: "Keep editing",
        destructive: true,
      }))
    ) {
      return false;
    }
    drafts.delete(draftKey);
    return true;
  };

  const handleBack = async () => {
    if (!(await mayLeave())) return;
    setViewingModel(null);
    setSidebarTab("models");
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    // The form follows the stored row once it's saved, not these edits.
    drafts.delete(draftKey);
    try {
      // Only what this kind takes: a field it doesn't show (a restored
      // row's) doesn't linger.
      await saveModelSettings(provider, model, shows("system_prompt") ? prompt : "", paramsForKind(params, kind));
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      drafts.set(draftKey, { prompt, params });
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: `Delete “${model}”?`,
      body: "This removes the model files from disk and cannot be undone. Its settings here are kept, for if you download it again.",
      confirmLabel: "Delete model",
      destructive: true,
    });
    if (ok) await deleteModel(model, provider);
  };

  const handleNewChat = async () => {
    if (!(await mayLeave())) return;
    setViewingSpace(null);
    setViewingModel(null);
    await newSession({ spaceId: null, provider, model });
    setSidebarTab("chats");
  };

  const setParam = <K extends keyof GenerationParams>(key: K, value: GenerationParams[K] | undefined) =>
    setParams((p) => {
      const next = { ...p };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });

  return (
    <Page>
      <PageHeader
        back={{ label: "Models", onClick: () => void handleBack() }}
        icon={Cpu}
        title={model}
        meta={
          <>
            {connection && <MetaChip>{connection.name}</MetaChip>}
            {(details?.facts ?? []).map((f) => (
              <MetaChip key={f} title={f}>
                {f}
              </MetaChip>
            ))}
            {listed?.size ? (
              <MetaChip>
                <HardDrive className="h-3 w-3" />
                {formatBytes(listed.size)}
              </MetaChip>
            ) : null}
          </>
        }
        actions={
          <>
            {dirty && (
              <Button
                variant="ghost"
                onClick={() => {
                  setPrompt(storedPrompt);
                  setParams(storedParams);
                  setSaveError(null);
                }}
                disabled={saving}
              >
                <RotateCcw />
                Revert
              </Button>
            )}
            <Button onClick={() => void handleSave()} disabled={saving || !dirty}>
              {saving ? <Loader2 className="animate-spin" /> : <Save />}
              {saved && !dirty ? "Saved" : "Save"}
            </Button>
            {!isEmbedding && (
              <Button variant="outline" onClick={() => void handleNewChat()}>
                <SquarePen />
                New chat
              </Button>
            )}
            {local && (
              <PageMenu label="Model actions">
                <DropdownMenuItem
                  onSelect={() => void handleDelete()}
                  className="text-destructive focus:text-destructive"
                >
                  <Trash2 className="h-4 w-4" /> Delete model
                </DropdownMenuItem>
              </PageMenu>
            )}
          </>
        }
      />

      <p className="-mt-2 mb-6 text-sm leading-relaxed text-foreground/60">
        Defaults for every chat with this model, kept in Loach. A Space or a chat can still change any of them in its
        Parameters panel. Empty fields follow {local && details?.parameters ? "the model's own defaults and " : ""}
        Loach's app defaults.
      </p>
      {saveError && (
        <p className="mb-6 rounded-xl border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">
          {saveError}
        </p>
      )}
      {detailsError && (
        <p className="mb-6 rounded-xl border border-foreground/10 bg-foreground/[0.03] px-3 py-2 text-xs text-foreground/60">
          Couldn't read the model's details ({detailsError}). Its settings can still be saved.
        </p>
      )}

      <div className="space-y-8">
        {shows("system_prompt") && (
          <section>
            <Label htmlFor="model-system-prompt" className="flex items-center gap-1.5">
              <Info className="h-3.5 w-3.5 text-foreground/60" />
              System prompt
            </Label>
            <Textarea
              id="model-system-prompt"
              className="mt-1.5 min-h-32 resize-y text-sm"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. Answer in British English."
            />
            <p className="mt-1.5 text-xs leading-relaxed text-foreground/50">
              Joins the system prompt of every chat with this model, ahead of the chat's own instructions, the
              Space's, or your Custom instructions.
            </p>
          </section>
        )}

        {shows("think") && (
          <>
            <Separator />
            <ThinkingSection
              value={params.think}
              inherited={inherited.think ?? false}
              listed={canThinkListed}
              known={details !== null || detailsError !== null}
              onChange={(v) => setParam("think", v)}
            />
          </>
        )}

        <Separator />

        <ParamsGrid
          shows={shows}
          params={params}
          inherited={inherited}
          contextMax={details?.context_max ?? null}
          onChange={setParam}
        />

      </div>
    </Page>
  );
}

/**
 * The model's Thinking default: follow the app-wide one (Settings → Local models),
 * or on, or off. A model whose capabilities don't list thinking can still be
 * given one, for one that reasons without saying so: setting it here is what
 * gives its chats a Thinking switch at all.
 */
function ThinkingSection({
  value,
  inherited,
  listed,
  known,
  onChange,
}: {
  value: boolean | undefined;
  inherited: boolean;
  listed: boolean;
  known: boolean;
  onChange: (v: boolean | undefined) => void;
}) {
  const options: { label: string; v: boolean | undefined }[] = [
    { label: listed ? `App default (${inherited ? "on" : "off"})` : "Not set", v: undefined },
    { label: "On", v: true },
    { label: "Off", v: false },
  ];
  return (
    <section>
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground/85">
        <Brain className="h-4 w-4 text-foreground/60" />
        Thinking
      </div>
      <div role="radiogroup" aria-label="Thinking default for this model" onKeyDown={radioGroupKeys} className="inline-flex rounded-lg border border-foreground/10 bg-foreground/[0.03] p-0.5">
        {options.map((o) => (
          <button
            key={o.label}
            type="button"
            role="radio"
            aria-checked={value === o.v}
            tabIndex={value === o.v ? 0 : -1}
            onClick={() => onChange(o.v)}
            className={cn(
              "rounded-md px-3 py-1 text-xs font-medium transition-colors",
              value === o.v ? "bg-foreground/[0.12] text-foreground" : "text-foreground/60 hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/55">
        {!known
          ? "Reading the model's capabilities…"
          : listed
            ? "Whether new chats with this model think before they answer. A chat's own Thinking switch still wins."
            : "This model doesn't say it can think, so its chats have no Thinking switch. Set On or Off only if you know it reasons."}
      </p>
    </section>
  );
}

/** The same settings, whatever order their keys were set in. */
function sameParams(a: Partial<GenerationParams>, b: Partial<GenerationParams>): boolean {
  const ka = Object.keys(a) as (keyof GenerationParams)[];
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** Section order for the grid; mirrors the Parameters panel's. */
const PARAM_GROUPS = ["Sampling", "Length", "Repetition", "Performance", "Reproducibility"] as const;

type NumericKey = Exclude<keyof GenerationParams, "think">;

const NUMERIC_FIELDS: {
  key: NumericKey;
  field: ModelSettingsField;
  label: string;
  group: (typeof PARAM_GROUPS)[number];
  about: string;
  step: number;
  /** Whole numbers only: what the chat request types as `u32` / `i64`. */
  integer?: boolean;
  min?: number;
  /** Specialist: under "Show more" unless it has a value. */
  advanced?: boolean;
}[] = [
  { key: "temperature", field: "sampling", label: "Temperature", group: "Sampling", about: "How random replies are: lower is focused, higher is more varied. 0–2.", step: 0.05, min: 0 },
  { key: "top_p", field: "sampling", label: "Top-P", group: "Sampling", about: "Picks from the likeliest tokens whose chances add up to this. 0–1.", step: 0.01, min: 0 },
  { key: "top_k", field: "sampling", label: "Top-K", group: "Sampling", about: "Picks from only this many of the likeliest tokens.", step: 1, integer: true, min: 0 },
  { key: "min_p", field: "sampling", label: "Min-P", group: "Sampling", about: "Drops tokens less likely than this share of the likeliest one. 0–1.", step: 0.01, min: 0 },
  { key: "num_ctx", field: "num_ctx", label: "Context length", group: "Length", about: "Tokens the model can see at once — the prompt and the reply together.", step: 1024, integer: true, min: 1 },
  { key: "max_tokens", field: "max_tokens", label: "Max tokens", group: "Length", about: "The longest a reply can be, in tokens.", step: 256, integer: true, min: 1 },
  { key: "repeat_penalty", field: "sampling", label: "Repeat penalty", group: "Repetition", about: "How strongly repeated tokens are held back. 1 turns it off.", step: 0.05, min: 0 },
  // A negative penalty favours repeats, so the two penalties have no minimum.
  { key: "frequency_penalty", field: "sampling", label: "Frequency penalty", group: "Repetition", about: "Holds back a token the more often it has appeared.", step: 0.05, advanced: true },
  { key: "presence_penalty", field: "sampling", label: "Presence penalty", group: "Repetition", about: "Holds back any token that has appeared at all.", step: 0.05, advanced: true },
  { key: "num_gpu", field: "num_gpu", label: "GPU layers", group: "Performance", about: "How many layers run on the GPU. 0 runs the model on the CPU.", step: 1, integer: true, min: 0 },
  { key: "num_thread", field: "num_thread", label: "CPU threads", group: "Performance", about: "How many threads it runs on.", step: 1, integer: true, min: 1 },
  { key: "seed", field: "sampling", label: "Seed", group: "Reproducibility", about: "The same seed and prompt give the same reply.", step: 1, integer: true, advanced: true },
];

/** The placeholder of an empty field: what it follows. */
function inheritedLabel(key: NumericKey, inherited: GenerationParams): string {
  const v = inherited[key];
  if (v === undefined || v === null) {
    return key === "seed" ? "Random" : key === "num_gpu" || key === "num_thread" ? "Auto" : "Default";
  }
  return String(v);
}

function ParamsGrid({
  shows,
  params,
  inherited,
  contextMax,
  onChange,
}: {
  shows: (f: ModelSettingsField) => boolean;
  params: Partial<GenerationParams>;
  inherited: GenerationParams;
  contextMax: number | null;
  onChange: <K extends keyof GenerationParams>(key: K, value: GenerationParams[K] | undefined) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const fields = NUMERIC_FIELDS.filter((f) => shows(f.field));
  const visible = (f: (typeof NUMERIC_FIELDS)[number]) => showAll || !f.advanced || params[f.key] != null;
  const hidden = fields.filter((f) => !visible(f)).length;
  if (fields.length === 0) return null;
  return (
    <section>
      <div className="mb-5 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground/85">
            <Sliders className="h-4 w-4 text-foreground/60" />
            Parameters
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-foreground/55">
            Leave a field empty to follow the value shown in it.
          </p>
        </div>
        {(showAll || hidden > 0) && (
          <Button variant="ghost" size="sm" onClick={() => setShowAll((v) => !v)} className="shrink-0">
            {showAll ? "Show fewer" : `Show ${hidden} more`}
            <ChevronDown className={cn("transition-transform", showAll && "rotate-180")} />
          </Button>
        )}
      </div>
      <div className="space-y-6">
        {PARAM_GROUPS.map((group) => {
          const rows = fields.filter((f) => f.group === group && visible(f));
          if (rows.length === 0) return null;
          return (
            <div key={group}>
              <SectionHeading title={group} level={3} />
              <div className="divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]">
                {rows.map((f) => (
                  <ParamRow
                    key={f.key}
                    field={f}
                    about={
                      f.key === "num_ctx" && contextMax
                        ? `${f.about} This model takes up to ${contextMax.toLocaleString()}.`
                        : f.about
                    }
                    value={(params[f.key] as number | null | undefined) ?? null}
                    placeholder={inheritedLabel(f.key, inherited)}
                    onChange={(v) => onChange(f.key, v ?? undefined)}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** One parameter: its name and key, what it does, and its value — empty to
 *  follow the layers below, ✕ to go back to that. */
function ParamRow({
  field,
  about,
  value,
  placeholder,
  onChange,
}: {
  field: (typeof NUMERIC_FIELDS)[number];
  about: string;
  value: number | null;
  placeholder: string;
  onChange: (v: number | null) => void;
}) {
  const { key, label, step, integer, min } = field;
  const fieldId = useId();
  // The raw text, so "0." isn't coerced away mid-typing; committed on blur.
  const [text, setText] = useState<string>(value === null ? "" : String(value));
  useEffect(() => {
    setText(value === null ? "" : String(value));
  }, [value]);

  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === "") {
      onChange(null);
      return;
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || (integer && !Number.isSafeInteger(n)) || (min !== undefined && n < min)) {
      // Back to the value it had, not a silent zero.
      setText(value === null ? "" : String(value));
      return;
    }
    onChange(n);
  };

  return (
    <div className="flex items-center gap-6 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <label htmlFor={fieldId} className="text-sm font-medium text-foreground/90">
            {label}
          </label>
          <code className="font-mono text-xs text-foreground/40">{key}</code>
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-foreground/50">{about}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {value !== null && (
          <button
            type="button"
            onClick={() => {
              onChange(null);
              document.getElementById(fieldId)?.focus();
            }}
            aria-label={`Clear ${label}`}
            title="Clear — follow the value below again"
            className="rounded-md p-1.5 text-foreground/40 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <NumberInput
          id={fieldId}
          inputMode="decimal"
          step={step}
          min={min}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            // The Enter that confirms an IME candidate isn't a commit.
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          placeholder={placeholder}
          className="h-9 w-32 text-sm"
        />
      </div>
    </div>
  );
}
