import { useId, useMemo } from "react";
import { Info, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { GpuLayersRow, SeedRow, Section, SliderRow, ThinkingRow } from "@/components/ParameterPanel";
import { layerParams, modelSettingsLayer } from "@/stores/chatStore";
import { useArenaStore, type ArenaSideId } from "@/stores/arenaStore";
import { useDefaultNumCtx, useModelsStore } from "@/stores/modelsStore";
import { kindOf, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { modelCanThink, settingsKey } from "@/lib/modelSettings";
import type { GenerationParams } from "@/types";

/** The context-length stops the chat's Parameters panel snaps to. */
const CTX_STOPS = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576];

function formatK(n: number) {
  if (n >= 1024 * 1024) {
    const m = n / 1024 / 1024;
    return `${m % 1 === 0 ? m : m.toFixed(1)}M`;
  }
  if (n >= 1024) return `${Math.round(n / 1024)}K`;
  return String(n);
}

/**
 * An Arena side's Parameters tab: its instructions, then the chat Parameters
 * panel's controls, each showing the value the side's next turn sends — the
 * model's own layers as a new chat would have them (`layerParams`, without a
 * Space), under what's been set here. Only what's changed here is kept, so
 * switching the side's model keeps those changes and nothing else.
 */
export function ArenaParams({ side: id }: { side: ArenaSideId }) {
  const promptId = useId();
  const provider = useArenaStore((s) => s.sides[id].provider);
  const model = useArenaStore((s) => s.sides[id].model);
  const overrides = useArenaStore((s) => s.sides[id].params);
  const systemPrompt = useArenaStore((s) => s.sides[id].systemPrompt);
  const setParams = useArenaStore((s) => s.setParams);
  const setSystemPrompt = useArenaStore((s) => s.setSystemPrompt);

  const kind = useProvidersStore((s) => (provider ? kindOf(provider, s.connections) : undefined));
  const local = kind === "ollama" || kind === "builtin";
  const modelDefaults = useModelsStore((s) => (local && model ? s.modelDefaults[model] : undefined));
  const capabilities = useModelsStore((s) => (local && model ? s.modelCapabilities[model] : undefined));
  const settingsRow = useModelsStore((s) => (provider && model ? s.modelSettings[settingsKey(provider, model)] : undefined));
  const own = useMemo(() => modelSettingsLayer(settingsRow, kind), [settingsRow, kind]);
  const thinkingDefault = useSettingsStore((s) => s.thinking_default);
  const appNumCtx = useDefaultNumCtx(provider ?? undefined, model || undefined);
  const params = useMemo<GenerationParams>(
    () =>
      layerParams({
        provider: provider ?? undefined,
        defaultNumCtx: appNumCtx,
        modelDefaults,
        thinkingDefault,
        modelSettings: own.params,
        spaceLayer: {},
        overrides,
      }),
    [provider, appNumCtx, modelDefaults, thinkingDefault, own.params, overrides],
  );

  const update = (patch: Partial<GenerationParams>) => setParams(id, { ...overrides, ...patch });
  const hasOverrides = Object.keys(overrides).length > 0;
  const isOpenAI = kind === "openai";
  // Claude takes none of the sampling settings and always thinks: only Max
  // Tokens is left to set, as in the chat's panel.
  const isAnthropic = kind === "anthropic";
  const supportsThinking = local && modelCanThink(capabilities, own.params);
  const inheritedNumGpu = own.params.num_gpu ?? modelDefaults?.num_gpu;

  return (
    <div className="scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-2">
      <div className="mx-auto max-w-md space-y-6">
        <div>
          <Label htmlFor={promptId} className="text-sm font-semibold normal-case tracking-normal text-foreground/85">
            Instructions
          </Label>
          <Textarea
            id={promptId}
            rows={5}
            placeholder="A system prompt for this side only — set the other side's differently to compare them…"
            className="mt-2 resize-none border-foreground/10 bg-foreground/[0.04] text-sm focus-visible:border-foreground/25"
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(id, e.target.value)}
          />
          <p className="mt-1.5 text-xs leading-relaxed text-foreground/50">
            Sent after the model's own system prompt from Model settings. Arena adds no custom instructions, memory or
            tools of its own.
          </p>
        </div>

        {!model ? (
          <p className="text-xs text-foreground/50">Pick a model to set its parameters.</p>
        ) : (
          <>
            <div className="flex items-start gap-1.5 rounded-lg bg-foreground/[0.04] px-2.5 py-2 text-xs text-foreground/65">
              <Info className="mt-0.5 h-3 w-3 shrink-0 text-foreground/45" />
              <span className="leading-snug">
                {hasOverrides
                  ? "Custom — adjusted for this side."
                  : isAnthropic
                    ? "Claude takes no sampling settings and always thinks. Its context window is the model's own."
                    : "As a new chat with this model starts: its Model settings and defaults."}
              </span>
            </div>

            {!isAnthropic && (
              <ThinkingRow
                checked={supportsThinking && (params.think ?? true)}
                disabled={!supportsThinking}
                disabledHint={
                  isOpenAI
                    ? "Ignored by OpenAI providers — chain-of-thought is internal to the model."
                    : capabilities === undefined
                      ? "Loading model capabilities…"
                      : "This model doesn't support a thinking step."
                }
                onChange={(think) => update({ think })}
              />
            )}

            {!isAnthropic && (
              <Section title="Sampling">
                <SliderRow
                  label="Temperature"
                  value={params.temperature ?? 0.7}
                  min={0}
                  max={1}
                  step={0.05}
                  onChange={(v) => update({ temperature: v })}
                  hint="Controls randomness. Lower stays focused and predictable; higher gets more creative and varied."
                />
                <SliderRow
                  label="Top-P"
                  value={params.top_p ?? 0.95}
                  min={0}
                  max={1}
                  step={0.01}
                  onChange={(v) => update({ top_p: v })}
                />
                <SliderRow
                  label="Top-K"
                  value={params.top_k ?? 40}
                  min={0}
                  max={200}
                  step={1}
                  precision={0}
                  onChange={(v) => update({ top_k: Math.round(v) })}
                  hint={isOpenAI ? "Ignored by OpenAI providers." : undefined}
                  dimmed={isOpenAI}
                />
                <SliderRow
                  label="Min-P"
                  value={params.min_p ?? 0.05}
                  min={0}
                  max={0.5}
                  step={0.01}
                  onChange={(v) => update({ min_p: v })}
                  hint={isOpenAI ? "Ignored by OpenAI providers." : undefined}
                  dimmed={isOpenAI}
                />
              </Section>
            )}

            <Section title="Length">
              {!isAnthropic && (
                <SliderRow
                  label="Context Length"
                  value={params.num_ctx ?? 8192}
                  min={0}
                  max={0}
                  step={1}
                  onChange={(v) => update({ num_ctx: Math.round(v) })}
                  stops={CTX_STOPS}
                  format={formatK}
                  hint={isOpenAI ? "Not sent to OpenAI providers — the server decides." : undefined}
                />
              )}
              <SliderRow
                label="Max Tokens"
                value={params.max_tokens ?? 4096}
                min={128}
                max={isAnthropic ? 128000 : 32768}
                step={128}
                precision={0}
                onChange={(v) => update({ max_tokens: Math.round(v) })}
                hint="Hard cap on the length of a single reply."
              />
            </Section>

            {!isAnthropic && (
              <Section title="Repetition">
                <SliderRow
                  label="Repeat Penalty"
                  value={params.repeat_penalty ?? 1.1}
                  min={0.8}
                  max={2}
                  step={0.05}
                  onChange={(v) => update({ repeat_penalty: v })}
                  hint={isOpenAI ? "Ignored by OpenAI providers." : undefined}
                  dimmed={isOpenAI}
                />
                <SliderRow
                  label="Frequency Penalty"
                  value={params.frequency_penalty ?? 0}
                  min={-2}
                  max={2}
                  step={0.05}
                  onChange={(v) => update({ frequency_penalty: v })}
                />
                <SliderRow
                  label="Presence Penalty"
                  value={params.presence_penalty ?? 0}
                  min={-2}
                  max={2}
                  step={0.05}
                  onChange={(v) => update({ presence_penalty: v })}
                />
              </Section>
            )}

            {/* GPU layers are Ollama's: the built-in engine offloads on its own. */}
            {kind === "ollama" && (
              <Section title="Performance">
                <GpuLayersRow
                  value={params.num_gpu ?? null}
                  inherited={inheritedNumGpu ?? null}
                  // Cleared, the side follows the model's count again.
                  onChange={(num_gpu) => {
                    if (num_gpu !== null) return update({ num_gpu });
                    const { num_gpu: _cleared, ...rest } = overrides;
                    setParams(id, rest);
                  }}
                  isOpenAI={false}
                />
              </Section>
            )}

            {!isAnthropic && (
              <Section title="Reproducibility">
                <SeedRow value={params.seed ?? null} onChange={(seed) => update({ seed })} />
              </Section>
            )}

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setParams(id, {})}
              disabled={!hasOverrides}
              className="h-8 w-full gap-1.5 rounded-lg border-foreground/20 bg-foreground/[0.04] px-3 text-xs font-semibold text-foreground/90 hover:border-foreground/30 hover:bg-foreground/[0.10] hover:text-foreground disabled:opacity-40"
              title="Drop the changes made here and follow the model's own settings again."
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset to model defaults
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
