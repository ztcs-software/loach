// Onboarding's built-in path: install the engine (what it downloads, from
// where and how large is said first; nothing downloads before Install), then
// download a model sized for this machine. Continue unlocks as soon as a
// download runs: it carries on through the rest of the wizard.

import { useEffect, useMemo, useRef } from "react";
import { EngineSetup } from "@/components/EngineSetup";
import { BUILTIN_CATALOG } from "@/lib/builtinCatalog";
import { engineUsable } from "@/lib/engineSetup";
import { useHostCapacity } from "@/lib/useHostCapacity";
import { useLivePulls } from "@/lib/usePullRuns";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { BUILTIN_ID } from "@/types";
import { ModelCatalog } from "./ModelRecommendation";
import { OnboardingDefaultPicker } from "./shared";

export function BuiltinPath({
  onProvisioned,
  onUnprovisioned,
  onConnectProvider,
}: {
  onProvisioned: () => void;
  onUnprovisioned: () => void;
  onConnectProvider: () => void;
}) {
  const usable = useEngineStore((s) => engineUsable(s.status));
  const models = useModelsStore((s) => s.models);
  const installed = useMemo(() => models.filter((m) => m.provider === BUILTIN_ID), [models]);
  const pinnedModel = useSettingsStore((s) => s.default_model);
  const setProviderDefault = useSettingsStore((s) => s.setProviderDefault);
  const { host, gpuName } = useHostCapacity();
  const livePulls = useLivePulls().filter((p) => p.run.provider === BUILTIN_ID).length;

  // Models already there (an engine kept from before): the first becomes the
  // default unless one of them already is.
  useEffect(() => {
    if (!usable || installed.length === 0) return;
    const s = useSettingsStore.getState();
    if (!(s.default_provider === BUILTIN_ID && installed.some((m) => m.id === s.default_model))) {
      void setProviderDefault(BUILTIN_ID, installed[0].id);
    }
    onProvisioned();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usable, installed.length]);

  // A download running is reason enough to go on; when the last one ends
  // with nothing installed (failed, cancelled), Continue locks again.
  const hadPull = useRef(livePulls > 0);
  useEffect(() => {
    const ended = hadPull.current && livePulls === 0;
    hadPull.current = livePulls > 0;
    if (livePulls > 0) onProvisioned();
    else if (ended) {
      void useModelsStore
        .getState()
        .refresh()
        .then(() => {
          if (!useModelsStore.getState().models.some((m) => m.provider === BUILTIN_ID)) onUnprovisioned();
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePulls]);

  return (
    <div className="space-y-4">
      <EngineSetup onConnectProvider={onConnectProvider} />
      {usable && installed.length > 0 && (
        <OnboardingDefaultPicker
          models={installed}
          value={pinnedModel}
          onSelect={(id) => void setProviderDefault(BUILTIN_ID, id)}
          hint="Used for new chats. Change it any time from the model dropdown."
        />
      )}
      {usable && installed.length === 0 && (
        <ModelCatalog provider={BUILTIN_ID} families={BUILTIN_CATALOG} host={host} gpuName={gpuName} onPulled={onProvisioned} />
      )}
    </div>
  );
}
