import { useState } from "react";
import { Cpu, HardDrive, Plug2 } from "lucide-react";
import { useOnboardingStore } from "@/stores/onboardingStore";
import { useEngineStore } from "@/stores/engineStore";
import { PROVIDER_PRESETS, type ProviderPreset } from "@/lib/providerPresets";
import { StepShell } from "./StepShell";
import { AnthropicPath, KeyPath } from "./provider/ApiPath";
import { BuiltinPath } from "./provider/BuiltinPath";
import { OllamaPath } from "./provider/OllamaPath";
import { PathSwitch, ProviderCard } from "./provider/shared";

/**
 * Provider configuration — the only step the user can't skip past without
 * consequence. The first screen recommends the built-in engine (Lemonade
 * running llama.cpp, which Loach downloads and runs itself) and offers to
 * connect a provider instead:
 *
 *   - Built-in (`provider/BuiltinPath`): what the install downloads, from
 *     where, how large and into which folder, then the install, then a model
 *     sized for this machine. Nothing downloads before Install.
 *   - Connect a provider: Ollama (`provider/OllamaPath`: find it, start it or
 *     wait for its install, pick or pull a model), or an API
 *     (`provider/ApiPath`): OpenAI, Anthropic, Google Gemini, or any other
 *     OpenAI-compatible server.
 *
 * Continue unlocks once the chosen path has something to chat with: a model
 * installed or downloading, or a verified connection. The X behaviour
 * (`onClose`) bubbles up to the controller so it can show the "Skip setup?"
 * confirmation; the local state stays intact if the user cancels the dismiss.
 */

type Phase = "choose" | "builtin" | "connect";

/** What "Connect a provider" sets up. */
type Target = "ollama" | "anthropic" | "openai" | "gemini" | "custom";

const TARGETS: { id: Target; label: string }[] = [
  { id: "ollama", label: "Ollama" },
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "gemini", label: "Google Gemini" },
  { id: "custom", label: "Other (OpenAI-compatible)" },
];

function presetFor(target: Target): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === target) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
}

export function ProviderStep({ onClose }: { onClose: () => void }) {
  const goNext = useOnboardingStore((s) => s.goNext);
  const goBack = useOnboardingStore((s) => s.goBack);
  const unsupported = useEngineStore((s) => (s.status?.state === "unsupported" ? s.status.reason : null));

  const [phase, setPhase] = useState<Phase>("choose");
  const [target, setTarget] = useState<Target>("ollama");
  // Whether the open path has something to chat with yet.
  const [provisioned, setProvisioned] = useState(false);
  const paths = {
    onProvisioned: () => setProvisioned(true),
    onUnprovisioned: () => setProvisioned(false),
  };
  const open = (p: Phase) => {
    if (p === phase) return;
    setProvisioned(false);
    setPhase(p);
  };

  return (
    <StepShell
      step="provider"
      title="Pick a provider"
      subtitle="Run models on this computer with Loach's built-in engine, or connect Ollama, Anthropic, OpenAI, Gemini or any OpenAI-compatible server."
      primaryLabel="Continue"
      primaryDisabled={!provisioned}
      // Say why Continue is dead instead of leaving a greyed-out mystery.
      // The ✕ route through "Skip setup?" stays available on every branch.
      primaryHint={
        phase === "builtin"
          ? "Continue unlocks once a model is downloading — or close (✕) to finish setup later."
          : phase === "connect" && target === "ollama"
            ? "Continue unlocks once Ollama has a model — or close (✕) to finish setup later."
            : phase === "connect"
              ? "Continue unlocks once the connection is verified — or close (✕) to finish setup later."
              : "Pick a provider to continue — or close (✕) to finish setup later."
      }
      onPrimary={goNext}
      canGoBack={phase === "choose"}
      onBack={goBack}
      onClose={onClose}
    >
      {phase === "choose" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <ProviderCard
            title="Built-in engine"
            tagline="On this computer · private · free"
            description="Loach downloads and runs its own engine (Lemonade with llama.cpp). Nothing else to install."
            icon={<Cpu className="h-5 w-5" />}
            recommended={!unsupported}
            disabledReason={unsupported ?? undefined}
            onClick={() => open("builtin")}
          />
          <ProviderCard
            title="Connect a provider"
            tagline="Ollama · Anthropic · OpenAI · Gemini"
            description="Use Ollama on this computer or a server you run, or a cloud API with your own key."
            icon={<Plug2 className="h-5 w-5" />}
            onClick={() => open("connect")}
          />
        </div>
      ) : (
        <div className="space-y-4">
          <PathSwitch
            label="Provider"
            value={phase}
            options={[
              { id: "builtin" as const, label: "Built-in engine", icon: <Cpu className="h-3.5 w-3.5" /> },
              { id: "connect" as const, label: "Connect a provider", icon: <HardDrive className="h-3.5 w-3.5" /> },
            ]}
            onChange={open}
          />
          {phase === "builtin" ? (
            <BuiltinPath {...paths} onConnectProvider={() => open("connect")} />
          ) : (
            <>
              <PathSwitch
                label="Connect"
                value={target}
                options={TARGETS}
                onChange={(t) => {
                  if (t === target) return;
                  setProvisioned(false);
                  setTarget(t);
                }}
              />
              {target === "ollama" ? (
                <OllamaPath {...paths} />
              ) : target === "anthropic" ? (
                <AnthropicPath {...paths} />
              ) : (
                <KeyPath key={target} preset={presetFor(target)} {...paths} />
              )}
            </>
          )}
        </div>
      )}
    </StepShell>
  );
}
