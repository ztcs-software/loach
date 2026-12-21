import { Brain } from "lucide-react";
import { layerParams, modelCanThink, modelSettingsLayer, parseOverrides, useChatStore } from "@/stores/chatStore";
import { useDefaultNumCtx, useModelsStore } from "@/stores/modelsStore";
import { isLocalKind, kindOf, useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { settingsKey } from "@/lib/modelSettings";
import { cn } from "@/lib/utils";

/**
 * The composer's Think toggle: bold while the chat thinks, plain while it
 * doesn't. Shows the chat's `think` as the send layers it (`layerParams`, as
 * the Parameters panel shows it) and saves a click as the chat's own
 * override — that key alone, as `/thinking on|off` does. Inert, with the
 * reason as its tooltip, before the chat exists (a Space's page) and for a
 * model that takes no switch. Not shown for a Claude chat, which always
 * thinks — as in the panel.
 */
export function ThinkToggle({ sessionId }: { sessionId: string | null }) {
  const session = useChatStore((s) =>
    sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined,
  );
  const setSessionParams = useChatStore((s) => s.setSessionParams);
  const kind = useProvidersStore((s) => (session ? kindOf(session.provider, s.connections) : undefined));
  const local = !!kind && isLocalKind(kind);
  const model = session?.model;
  const modelDefaults = useModelsStore((s) => (local && model ? s.modelDefaults[model] : undefined));
  const capabilities = useModelsStore((s) => (local && model ? s.modelCapabilities[model] : undefined));
  const settingsRow = useModelsStore((s) =>
    session ? s.modelSettings[settingsKey(session.provider, session.model)] : undefined,
  );
  const thinkingDefault = useSettingsStore((s) => s.thinking_default);
  const appNumCtx = useDefaultNumCtx(session?.provider, model);
  const spaceParamsJson = useSpaceStore((s) =>
    session?.space_id
      ? (s.spaces.find((x) => x.id === session.space_id)?.default_params_json ?? null)
      : null,
  );

  if (kind === "anthropic") return null;
  const own = modelSettingsLayer(settingsRow, kind).params;
  const overrides = parseOverrides(session?.params_json ?? null);
  const think = layerParams({
    provider: session?.provider,
    defaultNumCtx: appNumCtx,
    modelDefaults,
    thinkingDefault,
    modelSettings: own,
    spaceLayer: parseOverrides(spaceParamsJson),
    overrides,
  }).think;
  const supported = local && modelCanThink(capabilities, own);
  // Unset on a model that can think means on (Ollama's default), and an
  // inert toggle reads off — both as in the panel.
  const on = supported && (think ?? true);
  const disabledHint = !session
    ? "Send a message first to start this chat"
    : kind === "openai"
      ? "Ignored by OpenAI providers — chain-of-thought is internal to the model"
      : !model
        ? "Pick a model to see whether it supports a thinking step"
        : capabilities === undefined
          ? "Loading model capabilities…"
          : "This model doesn't support a thinking step";

  return (
    <button
      type="button"
      aria-pressed={on}
      // `aria-disabled`, not `disabled`: it keeps the tooltip saying why
      // reachable by mouse and keyboard.
      aria-disabled={!supported}
      title={
        !supported
          ? disabledHint
          : on
            ? "Thinking on: the model reasons before it replies. Click to turn it off."
            : "Thinking off. Click to let the model reason before it replies."
      }
      onClick={() => {
        if (session && supported) void setSessionParams(session.id, { ...overrides, think: !on });
      }}
      className={cn(
        "flex h-7 items-center gap-1 rounded-full px-2 text-xs text-foreground/65 transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        supported ? "hover:bg-foreground/10 hover:text-foreground" : "cursor-not-allowed opacity-55",
        on && "font-semibold text-foreground/90",
      )}
    >
      <Brain className="h-3.5 w-3.5" strokeWidth={on ? 2.5 : 2} />
      Think
    </button>
  );
}
