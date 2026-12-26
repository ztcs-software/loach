//! Settings -> Local models: how the built-in engine and Ollama run their
//! models. No other provider reads any of these, which the page says once.

import { Brain, Clock, Gauge } from "lucide-react";
import { DefaultModelPreloadToggle } from "./DefaultModelPicker";
import { ContextLengthSwitch, KeepAliveSwitch } from "./switches";
import { SectionTitle, SettingsCard, SettingsRow, SwitchRow } from "./shared";
import { useSettingsStore } from "@/stores/settingsStore";

export function LocalModelsTab() {
  const settings = useSettingsStore();
  return (
    <>
      <SectionTitle>Local models</SectionTitle>
      <p className="-mt-3 text-[13px] text-foreground/55">
        For the built-in engine's and Ollama's models. Other providers ignore these.
      </p>

      <SettingsCard>
        <SettingsRow
          icon={Gauge}
          title="Default context length"
          description="How much of the conversation the model sees at once. More uses more VRAM, and replies slow down once it no longer fits."
          details="Capped at the model's own maximum. A chat, Space or model with its own setting keeps it."
        >
          <ContextLengthSwitch
            value={settings.default_num_ctx}
            onChange={(next) => settings.update("default_num_ctx", next)}
          />
        </SettingsRow>
        <SwitchRow
          id="setting-thinking-default"
          icon={Brain}
          title="Thinking"
          description="Starts new chats with Thinking on, if the model can think."
          details="The Thinking switch in a chat's settings overrides it."
          checked={settings.thinking_default}
          onCheckedChange={(next) => void settings.update("thinking_default", next)}
        />
        <SettingsRow
          icon={Clock}
          title="Keep models loaded"
          description="How long a model stays in VRAM after a reply. Longer saves reloading it, but keeps the VRAM in use."
          details="Always keeps it loaded until you unload it. Quitting Loach unloads the built-in engine's models, not Ollama's, and switching between the two unloads the other's."
        >
          <KeepAliveSwitch
            value={settings.ollama_keep_alive}
            onChange={(next) => settings.update("ollama_keep_alive", next)}
          />
        </SettingsRow>
        <DefaultModelPreloadToggle />
      </SettingsCard>
    </>
  );
}
