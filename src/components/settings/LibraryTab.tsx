import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Download, Image as ImageIcon, Loader2, RefreshCw, Search, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/ConfirmDialog";
import { ImageScalingControl } from "@/components/ImageScalingControl";
import { parseImageScaling, resolveImageScaling } from "@/lib/imageScaling";
import { ragReindex, setSetting } from "@/lib/tauri";
import { pullPercent, useLivePullFor } from "@/lib/usePullRuns";
import { cn } from "@/lib/utils";
import { useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { labelOf, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { logger } from "@/lib/logger";
import { BUILTIN_ID, OLLAMA_ID, type ProviderId } from "@/types";
import { SectionTitle, SettingsCard, SettingsRow } from "./shared";

/** Embedding models worth suggesting on Ollama. Tags only — sizes change
 *  between releases, and the Models page shows the real ones. EmbeddingGemma
 *  2's `270m` is its text-only build (the Library embeds text), on the same
 *  task prefixes as the first; it needs an Ollama new enough to run it. */
const OLLAMA_SUGGESTIONS: { tag: string; note: string }[] = [
  { tag: "embeddinggemma", note: "Small, multilingual — a good default" },
  { tag: "embeddinggemma-2:270m", note: "Newer, better with code — needs a recent Ollama" },
  { tag: "qwen3-embedding:0.6b", note: "Multilingual, strong on retrieval" },
  { tag: "bge-m3", note: "Multilingual, handles long passages" },
  { tag: "nomic-embed-text", note: "Compact, English-focused" },
];
/** The built-in engine's: names from its catalog (Lemonade's
 *  `server_models.json`), smallest first. */
const BUILTIN_SUGGESTIONS: { tag: string; note: string }[] = [
  { tag: "nomic-embed-text-v1-GGUF", note: "Tiny (78 MB), English-focused — a good default" },
  { tag: "Qwen3-Embedding-0.6B-GGUF", note: "Multilingual, strong on retrieval" },
  { tag: "nomic-embed-text-v2-moe-GGUF", note: "Multilingual" },
];
const OPENAI_SUGGESTIONS: { tag: string; note: string }[] = [
  { tag: "text-embedding-3-small", note: "OpenAI — cheap and fast" },
  { tag: "text-embedding-3-large", note: "OpenAI — most accurate" },
];

/** Strip `:latest` so `nomic-embed-text` and `nomic-embed-text:latest`
 *  compare equal, as Ollama treats them (no built-in engine name ends so). */
function sameModel(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/:latest$/, "");
  return norm(a) === norm(b);
}

/**
 * Settings → Library: the embedding model behind search-by-meaning, the
 * state of the retrieval index built over Library items and Space sources,
 * and how Library images are scaled.
 */
function toastError(title: string, e: unknown) {
  useToastStore.getState().push({
    kind: "error",
    title,
    body: e instanceof Error ? e.message : String(e),
  });
}

export function LibraryTab() {
  const savedProvider = useSettingsStore((s) => s.embedding_provider);
  const model = useSettingsStore((s) => s.embedding_model);
  const imageScaling = useSettingsStore((s) => s.image_scaling);
  const libraryImageScaling = useSettingsStore((s) => s.library_image_scaling);
  const update = useSettingsStore((s) => s.update);
  const status = useLibraryStore((s) => s.indexStatus);
  const installed = useModelsStore((s) => s.models);
  const pullModel = useModelsStore((s) => s.pullModel);
  const connections = useProvidersStore((s) => s.connections);
  // With no model chosen, the saved provider is only the default, Ollama:
  // start on the built-in engine instead when it's there. Saved with the
  // first model chosen on it.
  const [unset, setUnset] = useState(savedProvider === OLLAMA_ID && !model);
  const provider =
    unset && connections.some((c) => c.id === BUILTIN_ID && c.enabled) ? BUILTIN_ID : savedProvider;
  // One choice per switched-on connection, and the one in use whatever its
  // switch says, so the toggle never shows nothing selected. Not Anthropic,
  // which has no embedding models.
  const choices = connections.filter((c) => (c.enabled && c.kind !== "anthropic") || c.id === provider);
  const providerName = labelOf(provider, connections);
  // The indexer embeds nothing on a connection that's off or gone, and
  // reports no error for it.
  const connection = connections.find((c) => c.id === provider);
  const usable = connection?.enabled === true;
  const { confirm } = useConfirm();
  const [draft, setDraft] = useState(model);
  const [rebuilding, setRebuilding] = useState(false);

  useEffect(() => setDraft(model), [model]);

  // Models Loach downloads itself: the built-in engine's and Ollama's.
  const local = provider === OLLAMA_ID || provider === BUILTIN_ID;
  const livePull = useLivePullFor(local ? provider : null, model || null);
  // A finished download of the chosen model: nudge the indexer right away
  // instead of waiting out its retry timer. Re-writing the setting wakes it.
  const wasPulling = useRef(false);
  useEffect(() => {
    // Only a nudge — the indexer retries on its own timer — so a failure is
    // logged, not shown.
    if (wasPulling.current && !livePull && model) {
      setSetting("embedding_model", model).catch((e) => logger.warn("couldn't wake the indexer", e));
    }
    wasPulling.current = !!livePull;
  }, [livePull, model]);

  const isInstalled = (tag: string) =>
    installed.some((m) => m.provider === provider && sameModel(m.id, tag));

  const choose = async (tag: string) => {
    setDraft(tag);
    // The provider first: with no model saved yet, nothing is embedded in
    // between.
    if (provider !== savedProvider) {
      await update("embedding_provider", provider);
      if (useSettingsStore.getState().embedding_provider !== provider) return;
    }
    await update("embedding_model", tag);
  };

  const download = async (tag: string) => {
    await choose(tag);
    await pullModel(tag, provider).catch((e) => toastError(`Couldn't download ${tag}`, e));
  };

  const setProvider = async (p: ProviderId) => {
    if (p === provider) return;
    // Model first: each write wakes the indexer, which in the other order
    // briefly sent Library text to the new provider's endpoint under the
    // old provider's model name.
    await update("embedding_model", "");
    // `update` reverts and toasts on a failed write instead of throwing: if
    // the model didn't clear, switching now is the very leak the order
    // prevents.
    if (useSettingsStore.getState().embedding_model !== "") return;
    await update("embedding_provider", p);
    setUnset(false);
  };

  const rebuild = async () => {
    const ok = await confirm({
      title: "Rebuild the search index?",
      body: "Every source is embedded again with the current model. Search by keyword keeps working meanwhile.",
      confirmLabel: "Rebuild",
    });
    if (!ok) return;
    setRebuilding(true);
    try {
      await ragReindex();
      // Reissued under the current key: re-read the per-item counts, or
      // every item still reads as indexed (no busy edge if a pass was on).
      void useLibraryStore.getState().refreshItems();
    } catch (e) {
      toastError("Couldn't rebuild the search index", e);
    } finally {
      setRebuilding(false);
    }
  };

  const suggestions =
    provider === OLLAMA_ID ? OLLAMA_SUGGESTIONS : provider === BUILTIN_ID ? BUILTIN_SUGGESTIONS : OPENAI_SUGGESTIONS;
  const installedEmbedders = installed.filter(
    (m) =>
      local &&
      m.provider === provider &&
      (m.capabilities ? m.capabilities.includes("embedding") : /embed|bge|e5|gte|minilm/i.test(m.id)) &&
      !suggestions.some((s) => sameModel(s.tag, m.id)),
  );
  const pct = status && status.total > 0 ? Math.round((status.embedded / status.total) * 100) : 0;
  const localMissing = usable && local && !!model && !isInstalled(model) && !livePull;

  return (
    <>
      <SectionTitle>Library</SectionTitle>
      <p className="text-[13px] text-foreground/55">
        Sources too big to give a model whole are searched, and only the relevant parts are sent.
        An embedding model adds search by meaning, which finds passages that don't share your words.
      </p>

      {/* Index status */}
      <div className="rounded-2xl border border-foreground/10 bg-foreground/[0.03] p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={cn(
                "mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
                status?.error
                  ? "bg-amber-500/[0.12] text-amber-600 dark:text-amber-300"
                  : status?.model
                    ? "bg-primary/[0.12] text-primary"
                    : "bg-foreground/[0.06] text-foreground/55",
              )}
            >
              {status?.error ? (
                <AlertTriangle className="h-4 w-4" />
              ) : status?.model ? (
                <Sparkles className="h-4 w-4" />
              ) : (
                <Search className="h-4 w-4" />
              )}
            </span>
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground/85">
                {!status?.model
                  ? "Keyword search only"
                  : status.error
                    ? "Embedding is paused"
                    : status.embedded < status.total
                      ? "Indexing…"
                      : "Search by meaning and keyword"}
              </div>
              <p className="mt-0.5 text-xs text-foreground/50 [overflow-wrap:anywhere]">
                {!status
                  ? "Waiting for the indexer…"
                  : status.error
                    ? status.error
                    : status.model
                      ? `${status.embedded.toLocaleString()} of ${status.total.toLocaleString()} excerpts embedded`
                      : `${status.total.toLocaleString()} excerpts indexed for keyword search`}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {status?.error && (
              <Button
                size="sm"
                variant="outline"
                className="rounded-lg"
                onClick={() =>
                  void setSetting("embedding_model", model).catch((e) => toastError("Couldn't retry indexing", e))
                }
              >
                Retry
              </Button>
            )}
            {status?.model && (
              <Button
                size="sm"
                variant="ghost"
                className="gap-1.5 rounded-lg text-foreground/65"
                disabled={rebuilding}
                onClick={() => void rebuild()}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", rebuilding && "animate-spin")} />
                Rebuild
              </Button>
            )}
          </div>
        </div>
        {status?.model && status.total > 0 && (
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-foreground/[0.07]">
            <div
              className={cn("h-full rounded-full transition-[width] duration-500", status.error ? "bg-amber-400/80" : "bg-primary/70")}
              style={{ width: `${Math.max(2, pct)}%` }}
            />
          </div>
        )}
      </div>

      <SettingsCard>
        <SettingsRow
          icon={Sparkles}
          title="Embedding model"
          description={
            provider === OLLAMA_ID
              ? "Runs on your Ollama. Changing it re-embeds every source in the background."
              : provider === BUILTIN_ID
                ? "Runs on the built-in engine. Changing it re-embeds every source in the background."
                : `Sends your sources and searches to ${providerName} (Settings → Providers).`
          }
        >
          <div className="mt-3 space-y-3">
            <div className="inline-flex flex-wrap rounded-xl border border-foreground/10 bg-foreground/[0.04] p-0.5">
              {choices.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={provider === c.id}
                  onClick={() => void setProvider(c.id)}
                  className={cn(
                    "rounded-[10px] px-3 py-1 text-xs font-medium transition-colors",
                    provider === c.id ? "bg-foreground/[0.10] text-foreground" : "text-foreground/55 hover:text-foreground",
                  )}
                >
                  {c.name}
                </button>
              ))}
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void choose(draft.trim());
              }}
            >
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                aria-label="Embedding model"
                placeholder={
                  provider === OLLAMA_ID
                    ? "e.g. embeddinggemma"
                    : provider === BUILTIN_ID
                      ? "e.g. nomic-embed-text-v1-GGUF"
                      : "e.g. text-embedding-3-small"
                }
                spellCheck={false}
                className="h-9"
              />
              <Button type="submit" size="sm" variant="outline" disabled={draft.trim() === model} className="rounded-lg">
                Use
              </Button>
              {model && (
                <Button type="button" size="sm" variant="ghost" className="rounded-lg text-foreground/60" onClick={() => void choose("")}>
                  Turn off
                </Button>
              )}
            </form>
            {livePull && (
              <p className="flex items-center gap-1.5 text-xs text-foreground/55">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Downloading {model}
                {pullPercent(livePull) !== null && ` — ${pullPercent(livePull)}%`}
              </p>
            )}
            {!usable && (
              <p className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {connection
                  ? `${providerName} is switched off in Settings → Providers`
                  : provider === BUILTIN_ID
                    ? "The built-in engine isn't installed"
                    : "This connection was removed"}
                , so your Library is searched by keyword only.
              </p>
            )}
            {localMissing && (
              <p className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                {model} isn't installed in {providerName}.
                <button
                  type="button"
                  onClick={() => void pullModel(model, provider).catch((e) => toastError(`Couldn't download ${model}`, e))}
                  className="underline underline-offset-2"
                >
                  Download it
                </button>
              </p>
            )}
          </div>
        </SettingsRow>

        <ul className="divide-y divide-foreground/[0.06]">
          {[...suggestions, ...installedEmbedders.map((m) => ({ tag: m.id, note: "Installed" }))].map((s) => {
            const active = !!model && sameModel(model, s.tag);
            const have = !local || isInstalled(s.tag);
            return (
              <li key={s.tag} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-sm text-foreground/85">{s.tag}</div>
                  <div className="text-xs text-foreground/45">{s.note}</div>
                </div>
                {active ? (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 text-xs font-medium",
                      usable && !localMissing ? "text-primary-text" : "text-foreground/55",
                    )}
                  >
                    <Check className="h-3.5 w-3.5" />
                    {usable && !localMissing ? "In use" : "Selected"}
                  </span>
                ) : have ? (
                  <Button size="sm" variant="outline" disabled={!usable} className="h-7 rounded-lg text-xs" onClick={() => void choose(s.tag)}>
                    Use
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={!usable} className="h-7 gap-1 rounded-lg text-xs" onClick={() => void download(s.tag)}>
                    <Download className="h-3 w-3" />
                    Download & use
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </SettingsCard>

      <SettingsCard>
        <SettingsRow
          icon={ImageIcon}
          title="Images"
          description="Whether Library images are shrunk before they're sent to a model. Your originals stay as they are."
          details="For chats and Spaces that don't set their own."
        >
          <div className="mt-3">
            <ImageScalingControl
              value={parseImageScaling(libraryImageScaling)}
              inherited={resolveImageScaling(imageScaling)}
              inheritFrom="the app's setting (Settings → Chats)"
              onChange={(next) => void update("library_image_scaling", next ? JSON.stringify(next) : "")}
            />
          </div>
        </SettingsRow>
      </SettingsCard>
    </>
  );
}
