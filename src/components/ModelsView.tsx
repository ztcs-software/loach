import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Brain,
  ChevronDown,
  Cpu,
  Eye,
  EyeOff,
  HardDrive,
  Info,
  Loader2,
  Save,
  Sliders,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { MetaChip, Page, PageHeader, PageMenu, SectionHeading } from "@/components/ui/page";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ConfirmDialog";
import { useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import { buildModelfile, escapeStop, parseParamsBlock, unescapeStop } from "@/lib/modelfile";
import { fullOllamaTag } from "@/lib/modelChoice";
import { cn, formatBytes } from "@/lib/utils";
import type {
  ModelInfo,
  ModelfileForm,
  ModelfileParams,
  OllamaShowResponse,
} from "@/types";

/**
 * Main-area editor for a single Ollama model. Lets the user:
 *   - Inspect the model's Modelfile / system prompt / template / parameters
 *   - Tweak any of those knobs and save the result as a *new* derived model
 *     via `POST /api/create` (`Save as…`). We never overwrite the base
 *     model — that matches Ollama's own Modelfile workflow and means the
 *     "FROM" line is always a valid base the user can fall back to.
 *   - Delete the current model
 *   - Launch a fresh chat pre-selected to this model
 *
 * The form is prefilled from `/api/show`, and fields left blank (null-ish)
 * are omitted from the emitted Modelfile so the derived model inherits
 * those defaults from its base.
 */
export function ModelsView() {
  const { confirm } = useConfirm();
  const viewingModel = useModelsStore((s) => s.viewingModel);
  const setViewingModel = useModelsStore((s) => s.setViewingModel);
  const showModel = useModelsStore((s) => s.showModel);
  const deleteModel = useModelsStore((s) => s.deleteModel);
  const createModel = useModelsStore((s) => s.createModel);
  const models = useModelsStore((s) => s.models);

  const newSession = useChatStore((s) => s.newSession);
  const setViewingSpace = useSpaceStore((s) => s.setViewingSpace);
  const setSidebarTab = useUIStore((s) => s.setSidebarTab);
  // Per-model thinking preference. Stored in modelsStore so the chat-send
  // path (`readSessionParams`) and the per-chat ParameterPanel both pick
  // it up automatically — this view just exposes the lever.
  const thinkPref = useModelsStore((s) =>
    viewingModel ? s.modelThinkPrefs[viewingModel] : undefined,
  );
  const setThinkPref = useModelsStore((s) => s.setModelThinkPref);

  const [details, setDetails] = useState<OllamaShowResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [form, setForm] = useState<ModelfileForm>(() => emptyForm(""));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const baseInfo = useMemo<ModelInfo | undefined>(
    () => models.find((m) => m.id === viewingModel && m.provider === "ollama"),
    [models, viewingModel],
  );

  // Pull fresh details on mount / model change. Prefill the form with the
  // existing values so hitting Save without any edits rebuilds the same
  // model under a new tag (the safe identity transform).
  const detailReq = useRef(0);
  useEffect(() => {
    if (!viewingModel) return;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setDetails(null);
    // Monotonic token so a response that lost the race is ignored.
    // `setViewingModel` can switch targets mid-flight (Save-as does exactly
    // that), and the slower reply would otherwise land last and prefill the
    // form — including `name` and `from` — for the wrong model. The sibling
    // pickers in ModelsTab and PrivateChat already guard this way.
    const req = ++detailReq.current;
    void showModel(viewingModel)
      .then((d) => {
        if (req !== detailReq.current) return;
        setDetails(d);
        setForm(formFromDetails(viewingModel, d));
      })
      .catch((e) => {
        if (req !== detailReq.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (req === detailReq.current) setLoading(false);
      });
  }, [viewingModel, showModel]);

  const previewText = useMemo(() => {
    try {
      return buildModelfile(form);
    } catch (e) {
      return `# Modelfile preview unavailable\n# ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
  }, [form]);

  if (!viewingModel) return null;

  const handleBack = () => {
    setViewingModel(null);
    setSidebarTab("models");
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: `Delete “${viewingModel}”?`,
      body: "This removes the model files from disk and cannot be undone.",
      confirmLabel: "Delete model",
      destructive: true,
    });
    if (!ok) return;
    await deleteModel(viewingModel);
  };

  const handleSave = async () => {
    setSaveError(null);
    let modelfile: string;
    try {
      modelfile = buildModelfile(form);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
      return;
    }
    const targetName = form.name.trim();
    if (!targetName) {
      setSaveError("Give the new model a tag, e.g. `my-llama:v1`.");
      return;
    }
    // Ollama's create replaces whatever is under the tag already — the base
    // model itself, if the tag is its FROM. Ask first. A bare name is
    // Ollama's `:latest`.
    const isBase = fullOllamaTag(targetName) === fullOllamaTag(form.from.trim());
    if (
      (isBase || models.some((m) => m.provider === "ollama" && fullOllamaTag(m.id) === fullOllamaTag(targetName))) &&
      !(await confirm({
        title: `Replace “${targetName}”?`,
        body: isBase
          ? "That's the base model this one is built from. Saving replaces it with the customized version."
          : "A model with this tag already exists. Saving replaces it with this one.",
        confirmLabel: "Replace",
        destructive: true,
      }))
    ) {
      return;
    }
    // The editor the save started from. The user may open another model's
    // editor while it runs; the result mustn't pull them back to this one
    // (discarding that form) or land its error there.
    const editing = viewingModel;
    const stillHere = () => useModelsStore.getState().viewingModel === editing;
    setSaving(true);
    try {
      const run = await createModel(targetName, modelfile);
      if (run?.finished === "ok") {
        // Land the user on the freshly-created model so they can immediately
        // iterate on it or try it in a new chat — under the id Ollama lists
        // it by (`x:latest`), as everything else names it. Landing on the
        // bare name as typed filed this page's Thinking pref, and its "New
        // chat", under a name no listed model has.
        const listed = useModelsStore
          .getState()
          .models.find((m) => m.provider === "ollama" && fullOllamaTag(m.id) === fullOllamaTag(targetName));
        if (stillHere()) setViewingModel(listed?.id ?? fullOllamaTag(targetName));
      } else if (run?.finished === "error") {
        // The create reached a terminal error — surface the real reason
        // instead of navigating to a model that was never created.
        if (stillHere()) setSaveError(run.error ?? "Couldn't create the model.");
      }
      // `cancelled` → the user aborted; stay on the form with no error.
    } catch (e) {
      if (stillHere()) setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleRunInChat = async () => {
    setViewingSpace(null);
    setViewingModel(null);
    await newSession({
      spaceId: null,
      provider: "ollama",
      model: viewingModel,
    });
    setSidebarTab("chats");
  };

  const facts = [
    ...new Set([baseInfo?.family, ...detailFacts(details)].filter((f): f is string => !!f)),
  ];

  return (
    <Page>
      <PageHeader
        back={{ label: "Models", onClick: handleBack }}
        icon={Cpu}
        title={viewingModel}
        meta={
          facts.length > 0 || baseInfo?.size ? (
            <>
              {facts.map((f) => (
                <MetaChip key={f}>{f}</MetaChip>
              ))}
              {baseInfo?.size ? (
                <MetaChip>
                  <HardDrive className="h-3 w-3" />
                  {formatBytes(baseInfo.size)}
                </MetaChip>
              ) : null}
            </>
          ) : undefined
        }
        actions={
          <>
            <Button variant="outline" onClick={() => void handleRunInChat()}>
              <SquarePen />
              New chat
            </Button>
            <PageMenu label="Model actions">
              <DropdownMenuItem
                onSelect={() => void handleDelete()}
                className="text-destructive focus:text-destructive"
              >
                <Trash2 className="h-4 w-4" /> Delete model
              </DropdownMenuItem>
            </PageMenu>
          </>
        }
      />

      {loading && (
        <div className="flex items-center gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.03] px-4 py-6 text-sm text-foreground/50">
          <Loader2 className="h-4 w-4 animate-spin" />
          Reading model details…
        </div>
      )}

      {loadError && (
        <div className="rounded-2xl border border-destructive/30 bg-destructive/[0.06] px-4 py-3 text-[13px] text-destructive">
          {loadError}
        </div>
      )}

      {!loading && !loadError && (
        <div className="space-y-8">
          {/* Save-as card */}
          <section className="rounded-2xl border border-foreground/10 bg-foreground/[0.02] p-5">
            <div className="mb-4 flex items-center gap-2 text-sm font-semibold text-foreground/85">
              <Save className="h-4 w-4 text-foreground/60" />
              Save as new model
            </div>
            <p className="mb-3 text-xs text-foreground/55">
              Customizations are stored as a{" "}
              <span className="font-mono">derived model</span>. The base
              model ({form.from}) is untouched — pick a new tag below and
              Loach will call{" "}
              <span className="font-mono">POST /api/create</span> for you.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="modelfile-new-tag">New model tag</Label>
                <Input
                  id="modelfile-new-tag"
                  className="mt-1.5"
                  value={form.name}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, name: e.target.value }))
                  }
                  placeholder="my-llama:v1"
                />
              </div>
              <div>
                <Label htmlFor="modelfile-base-model">Base model (FROM)</Label>
                <Input
                  id="modelfile-base-model"
                  className="mt-1.5"
                  value={form.from}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, from: e.target.value }))
                  }
                  placeholder="llama3.1:8b"
                />
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button
                onClick={() => void handleSave()}
                disabled={saving || !form.name.trim() || !form.from.trim()}
                className="gap-1.5"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowPreview((v) => !v)}
                className="gap-1.5 text-foreground/60"
              >
                {showPreview ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
                {showPreview ? "Hide" : "Preview"} Modelfile
              </Button>
              {saveError && (
                <span className="text-xs text-destructive">{saveError}</span>
              )}
            </div>
            {showPreview && (
              <pre className="mt-4 max-h-80 overflow-auto rounded-xl border border-foreground/10 bg-foreground/[0.04] p-3 font-mono text-xs leading-relaxed text-foreground/80">
                {previewText}
              </pre>
            )}
          </section>

          {/* System prompt */}
          <section>
            <Label htmlFor="modelfile-system-prompt" className="flex items-center gap-1.5">
              <Info className="h-3.5 w-3.5 text-foreground/60" />
              System prompt
            </Label>
            <Textarea
              id="modelfile-system-prompt"
              className="mt-1.5 min-h-32 resize-y font-mono text-xs"
              value={form.system}
              onChange={(e) =>
                setForm((f) => ({ ...f, system: e.target.value }))
              }
              placeholder="You are a helpful assistant…"
            />
            <p className="mt-1.5 text-xs text-foreground/50">
              Baked into the model via the{" "}
              <span className="font-mono">SYSTEM</span> directive. Per-chat
              overrides still win at runtime.
            </p>
          </section>

          {/* Template */}
          <section>
            <Label htmlFor="modelfile-template">Prompt template</Label>
            <Textarea
              id="modelfile-template"
              className="mt-1.5 min-h-28 resize-y font-mono text-xs"
              value={form.template}
              onChange={(e) =>
                setForm((f) => ({ ...f, template: e.target.value }))
              }
              placeholder="{{ if .System }}<|system|>{{ .System }}<|end|>{{ end }}…"
            />
            <p className="mt-1.5 text-xs text-foreground/50">
              Go-template syntax. Leave blank to inherit the base model's
              template.
            </p>
          </section>

          <Separator />

          {/* Thinking — request-time toggle, not a Modelfile thing.
              Sits above Parameters because it's a coarser switch
              (whether to reason at all) than the fine-grained sliders
              below. The toggle is disabled when the model's
              `/api/show` capabilities don't list "thinking", because
              flipping it would just be ignored by Ollama at chat time. */}
          <section>
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground/85">
              <Brain className="h-4 w-4 text-foreground/60" />
              Thinking
            </div>
            <ThinkingSection
              capabilities={details?.capabilities ?? null}
              pref={thinkPref}
              onChange={(next) => {
                if (!viewingModel) return;
                setThinkPref(viewingModel, next);
              }}
            />
          </section>

          <Separator />

          <ParamsGrid
            params={form.params}
            onChange={(patch) => setForm((f) => ({ ...f, params: { ...f.params, ...patch } }))}
          />

          <Separator />

          {/* Raw Modelfile (read-only peek at what's live on the daemon) */}
          <section>
            <button
              type="button"
              onClick={() => setShowRaw((v) => !v)}
              className="flex items-center gap-1.5 eyebrow text-foreground/45 transition-colors hover:text-foreground/70"
            >
              {showRaw ? (
                <EyeOff className="h-3 w-3" />
              ) : (
                <Eye className="h-3 w-3" />
              )}
              {showRaw ? "Hide" : "Show"} live Modelfile
            </button>
            {showRaw && (
              <pre className="mt-3 max-h-80 overflow-auto rounded-xl border border-foreground/10 bg-foreground/[0.04] p-3 font-mono text-xs leading-relaxed text-foreground/80">
                {details?.modelfile?.trim() ||
                  "# (daemon returned no Modelfile for this model)"}
              </pre>
            )}
          </section>
        </div>
      )}
    </Page>
  );
}

function emptyForm(name: string): ModelfileForm {
  return {
    name,
    from: "",
    system: "",
    template: "",
    params: { stop: [] },
  };
}

/** Build the editor state from a `/api/show` response. We:
 *   - Suggest a new tag based on the source name (`source-custom`) so the
 *     user can save without thinking.
 *   - Prefill `FROM` with the source tag so an identity build works.
 *   - Pull the system prompt / template / parameters verbatim. */
function formFromDetails(
  sourceName: string,
  d: OllamaShowResponse,
): ModelfileForm {
  const slug = sourceName.includes(":") ? sourceName.split(":")[0] : sourceName;
  return {
    name: `${slug}-custom`,
    from: sourceName,
    system: d.system ?? "",
    template: d.template ?? "",
    params: parseParamsBlock(d.parameters),
  };
}

/** What `/api/show` says the model is: family, size, quantization, format. */
function detailFacts(d: OllamaShowResponse | null): string[] {
  if (!d) return [];
  const bits: string[] = [];
  const dt = d.details as Record<string, unknown> | null | undefined;
  if (dt) {
    const fam = asString(dt.family);
    const psize = asString(dt.parameter_size);
    const qlevel = asString(dt.quantization_level);
    const fmt = asString(dt.format);
    if (fam) bits.push(fam);
    if (psize) bits.push(psize);
    if (qlevel) bits.push(qlevel);
    if (fmt) bits.push(fmt);
  }
  return bits;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

// ---------------------------------------------------------------------------
// Params grid
// ---------------------------------------------------------------------------

/** Section order for the params grid. Mirrors the Parameter sidebar's
 *  Advanced sections (Sampling / Length / Repetition / Performance /
 *  Reproducibility) so the two surfaces read as siblings. */
const PARAM_GROUPS = [
  "Sampling",
  "Length",
  "Repetition",
  "Performance",
  "Reproducibility",
] as const;

/** Metadata drives the field list so we don't drift between the types and
 *  the UI. `about` is the line under the name: what it does, and its range
 *  where it has one, so nobody needs Ollama's docs open. `advanced` ones
 *  show only under "Show more", unless they have a value. Ordered by group
 *  (one list per PARAM_GROUPS entry). */
const NUMERIC_FIELDS: {
  key: Exclude<keyof ModelfileParams, "stop">;
  label: string;
  group: (typeof PARAM_GROUPS)[number];
  about: string;
  advanced?: boolean;
  step?: number;
  /** Whole numbers only. Set on the fields every chat with the model sends
   *  as its defaults, where the chat request types them as whole numbers
   *  (`u32`, `i64` for the seed) — Ollama itself takes e.g. `num_predict
   *  -1`, but a chat can't carry it, so the editor refuses what a chat
   *  couldn't send — and on the ones Ollama parses as integers, where `1.5`
   *  failed the create at Save instead of at the field. */
  integer?: boolean;
  min?: number;
}[] = [
  {
    key: "temperature",
    label: "Temperature",
    group: "Sampling",
    about: "How random replies are: lower is focused, higher is more varied. 0–2.",
    step: 0.05,
    min: 0,
  },
  {
    key: "top_p",
    label: "Top-P",
    group: "Sampling",
    about: "Picks from the likeliest tokens whose chances add up to this. 0–1.",
    step: 0.01,
    min: 0,
  },
  {
    key: "top_k",
    label: "Top-K",
    group: "Sampling",
    about: "Picks from only this many of the likeliest tokens.",
    step: 1,
    integer: true,
    min: 0,
  },
  {
    key: "min_p",
    label: "Min-P",
    group: "Sampling",
    about: "Drops tokens less likely than this share of the likeliest one. 0–1.",
    step: 0.01,
    min: 0,
  },
  {
    key: "tfs_z",
    label: "Tail-free sampling",
    group: "Sampling",
    about: "Trims unlikely tokens from the tail. 1 turns it off.",
    advanced: true,
    step: 0.05,
    min: 0,
  },
  {
    key: "typical_p",
    label: "Typical-P",
    group: "Sampling",
    about: "Keeps tokens about as surprising as expected. 1 turns it off.",
    advanced: true,
    step: 0.01,
    min: 0,
  },
  {
    key: "mirostat",
    label: "Mirostat",
    group: "Sampling",
    about: "Steers towards a steady level of surprise, in place of Top-K and Top-P. 0 off, 1 or 2 on.",
    advanced: true,
    step: 1,
    integer: true,
    min: 0,
  },
  {
    key: "mirostat_eta",
    label: "Mirostat eta",
    group: "Sampling",
    about: "How quickly Mirostat adjusts to the text so far.",
    advanced: true,
    step: 0.05,
    min: 0,
  },
  {
    key: "mirostat_tau",
    label: "Mirostat tau",
    group: "Sampling",
    about: "Mirostat's target: lower is focused, higher is more varied.",
    advanced: true,
    step: 0.5,
    min: 0,
  },
  {
    key: "num_ctx",
    label: "Context length",
    group: "Length",
    about: "Tokens the model can see at once — the prompt and the reply together.",
    step: 256,
    integer: true,
    min: 0,
  },
  {
    key: "num_predict",
    label: "Max tokens",
    group: "Length",
    about: "The longest a reply can be, in tokens.",
    step: 16,
    integer: true,
    min: 0,
  },
  {
    key: "repeat_penalty",
    label: "Repeat penalty",
    group: "Repetition",
    about: "How strongly repeated tokens are held back. 1 turns it off.",
    step: 0.05,
    min: 0,
  },
  // -1 is "the whole context", so no minimum.
  {
    key: "repeat_last_n",
    label: "Repeat look-back",
    group: "Repetition",
    about: "How many recent tokens count towards repeats. 0 turns it off, −1 uses the whole context.",
    advanced: true,
    step: 8,
    integer: true,
  },
  // A negative penalty favours repeats, so the two penalties have no minimum.
  {
    key: "frequency_penalty",
    label: "Frequency penalty",
    group: "Repetition",
    about: "Holds back a token the more often it has appeared.",
    advanced: true,
    step: 0.05,
  },
  {
    key: "presence_penalty",
    label: "Presence penalty",
    group: "Repetition",
    about: "Holds back any token that has appeared at all.",
    advanced: true,
    step: 0.05,
  },
  {
    key: "num_batch",
    label: "Batch size",
    group: "Performance",
    about: "Prompt tokens read per step. Larger is faster and takes more memory.",
    advanced: true,
    step: 8,
    integer: true,
    min: 0,
  },
  {
    key: "num_gpu",
    label: "GPU layers",
    group: "Performance",
    about: "How many layers run on the GPU. 0 runs the model on the CPU.",
    advanced: true,
    step: 1,
    integer: true,
    min: 0,
  },
  {
    key: "num_thread",
    label: "CPU threads",
    group: "Performance",
    about: "How many threads it runs on. Inherited lets Ollama choose.",
    advanced: true,
    step: 1,
    integer: true,
    min: 0,
  },
  {
    key: "seed",
    label: "Seed",
    group: "Reproducibility",
    about: "The same seed and prompt give the same reply. Inherited means a new one each time.",
    step: 1,
    integer: true,
  },
];

/**
 * Thinking toggle row for ModelsView. Three states the user might land in:
 *
 *   - **Capabilities still loading** (caps === null) — toggle disabled with
 *     a "loading" hint so the row doesn't briefly flash as "unsupported"
 *     between mount and the `/api/show` round-trip.
 *   - **Model doesn't support thinking** — toggle disabled with a
 *     "this model doesn't support thinking" explanation. Common case for
 *     non-reasoning models like llama3.x or mistral.
 *   - **Model supports thinking** — toggle live. With no pref of its own it
 *     shows the app-wide Thinking default (Settings → Features), which is
 *     what a new chat sends: it used to read ON regardless, so with the
 *     default off, flipping it "off" recorded a pref that changed nothing.
 *
 * The pref is stored in modelsStore (persisted to localStorage,
 * `loach:model-think-prefs`) and feeds into `chatStore.readSessionParams`
 * so all new chats with this model pick it up. Per-chat overrides via the
 * Parameter sidebar still win.
 */
function ThinkingSection({
  capabilities,
  pref,
  onChange,
}: {
  capabilities: string[] | null;
  pref: boolean | undefined;
  onChange: (next: boolean | null) => void;
}) {
  const loading = capabilities === null;
  const supports = !loading && capabilities.includes("thinking");
  const thinkingDefault = useSettingsStore((s) => s.thinking_default);
  // Without a preference of its own the model follows the app-wide Thinking
  // default, as `readSessionParams` layers it; a model that can't think just
  // shows the toggle off (and disabled).
  const checked = pref ?? (supports && thinkingDefault);
  const hint = loading
    ? "Reading model capabilities…"
    : supports
      ? pref === undefined
        ? "Following the app-wide Thinking default (Settings → Features). Toggle to set it for this model."
        : "Default for new chats with this model. Per-chat overrides still apply via the Parameters sidebar."
      : "This model doesn't list a thinking capability — flipping the toggle would have no effect.";

  return (
    <div className={!supports || loading ? "opacity-65" : undefined}>
      <div className="flex items-center justify-between gap-3">
        <Label>
          {supports ? "Allow thinking step" : "Thinking — not supported"}
        </Label>
        <div className="flex items-center gap-2">
          {pref !== undefined && supports && (
            <button
              type="button"
              onClick={() => onChange(null)}
              className="rounded-md px-2 py-0.5 text-xs font-medium text-foreground/55 transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              title="Clear the override and follow the app-wide Thinking default"
            >
              Reset
            </button>
          )}
          <Switch
            checked={checked}
            disabled={!supports || loading}
            onCheckedChange={(next) => onChange(next)}
            aria-label="Thinking for this model"
          />
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/55">
        {hint}
      </p>
    </div>
  );
}

/** A framed list of rows, as the parameter groups and stop sequences sit in. */
const PARAM_LIST =
  "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-foreground/10 bg-foreground/[0.02]";

/**
 * The model's parameters: one framed list per group, a row per parameter.
 * The common ones show; the specialist ones wait behind "Show more", except
 * any that has a value — a value is never hidden.
 */
function ParamsGrid({
  params,
  onChange,
}: {
  params: ModelfileParams;
  onChange: (patch: Partial<ModelfileParams>) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  // Specialist rows emptied while folded stay until it's folded or unfolded
  // again: gone at once, a row took the keyboard focus with it and read as
  // the setting having been lost.
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const shown = (f: (typeof NUMERIC_FIELDS)[number]) =>
    showAll || !f.advanced || params[f.key] != null || kept.has(f.key);
  const hidden = NUMERIC_FIELDS.filter((f) => !shown(f)).length;
  return (
    <section>
      <div className="mb-5 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground/85">
            <Sliders className="h-4 w-4 text-foreground/60" />
            Parameters
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-foreground/55">
            Each becomes a <span className="font-mono">PARAMETER</span> line in the Modelfile. Empty ones keep
            the base model's value.
          </p>
        </div>
        {(showAll || hidden > 0) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setShowAll((v) => !v);
              setKept(new Set());
            }}
            className="shrink-0"
          >
            {showAll ? "Show fewer" : `Show ${hidden} more`}
            <ChevronDown className={cn("transition-transform", showAll && "rotate-180")} />
          </Button>
        )}
      </div>

      <div className="space-y-6">
        {PARAM_GROUPS.map((group) => {
          const fields = NUMERIC_FIELDS.filter((f) => f.group === group && shown(f));
          if (fields.length === 0) return null;
          return (
            <div key={group}>
              <SectionHeading title={group} level={3} />
              <div className={PARAM_LIST}>
                {fields.map((f) => (
                  <ParamRow
                    key={f.key}
                    field={f}
                    value={params[f.key] ?? null}
                    onChange={(v) => {
                      if (v === null && f.advanced) setKept((k) => new Set(k).add(f.key));
                      onChange({ [f.key]: v } as Partial<ModelfileParams>);
                    }}
                  />
                ))}
              </div>
            </div>
          );
        })}

        <StopEditor values={params.stop ?? []} onChange={(stop) => onChange({ stop })} />
      </div>
    </section>
  );
}

/** One parameter: its name and Modelfile key, what it does, and its value
 *  — empty to inherit, ✕ to go back to that. */
function ParamRow({
  field,
  value,
  onChange,
}: {
  field: (typeof NUMERIC_FIELDS)[number];
  value: number | null;
  onChange: (v: number | null) => void;
}) {
  const { key, label, about, step, integer, min } = field;
  const fieldId = useId();
  // Keep the raw string in local state so a user typing "0." doesn't get
  // clobbered by a premature coerce. We only push a committed number up on
  // blur or when the parse is unambiguous.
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
    if (
      !Number.isFinite(n) ||
      (integer && !Number.isSafeInteger(n)) ||
      (min !== undefined && n < min)
    ) {
      // Revert on garbage (or out-of-range) input rather than silently
      // zeroing the field.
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
              // This button goes with the value: the focus moves to the field.
              document.getElementById(fieldId)?.focus();
            }}
            aria-label={`Clear ${label}`}
            title="Clear — keep the base model's value"
            className="rounded-md p-1.5 text-foreground/40 transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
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
          placeholder="Inherited"
          className="h-9 w-32 text-sm"
        />
      </div>
    </div>
  );
}

function StopEditor({
  values,
  onChange,
}: {
  values: string[];
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    // Typed as the chips show stops: `\n` for a newline (`escapeStop`).
    const v = unescapeStop(draft.trim());
    if (!v) return;
    if (values.includes(v)) {
      setDraft("");
      return;
    }
    onChange([...values, v]);
    setDraft("");
  };
  return (
    <div>
      <SectionHeading title="Stop sequences" level={3} />
      <div className={cn(PARAM_LIST, "focus-within:border-foreground/25")}>
        {values.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 px-4 py-3">
            {values.map((v, idx) => (
              <span
                key={`${v}-${idx}`}
                className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.08] py-1 pl-2.5 pr-1.5 font-mono text-xs text-foreground/80"
              >
                {escapeStop(v)}
                <button
                  type="button"
                  onClick={() => onChange(values.filter((_, i) => i !== idx))}
                  className="rounded-full p-0.5 text-foreground/50 hover:bg-foreground/10 hover:text-foreground"
                  aria-label={`Remove stop sequence ${escapeStop(v)}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2 py-1.5 pl-4 pr-1.5">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // The Enter that confirms an IME candidate isn't an add.
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
            placeholder="Add one, e.g. <|eot_id|>"
            aria-label="Add a stop sequence"
            className="h-8 min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-foreground/35"
          />
          <Button size="sm" variant="ghost" onClick={add} disabled={!draft.trim()}>
            Add
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/50">
        The reply ends when the model writes one. Each becomes a{" "}
        <span className="font-mono">PARAMETER stop</span> line; type <span className="font-mono">\n</span> for a new
        line.
      </p>
    </div>
  );
}
