//! Settings -> Local models: how the built-in engine and Ollama run their
//! models. No other provider reads any of these, which the page says once.

import { Brain, Clock, Gauge } from "lucide-react";
import { DefaultModelPreloadToggle } from "./DefaultModelPicker";
import { ContextLengthSwitch, KeepAliveSwitch } from "./switches";
import { Label } from "@/components/ui/label";
import { SectionTitle } from "./shared";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useSettingsStore } from "@/stores/settingsStore";

export function LocalModelsTab() {
  const settings = useSettingsStore();
  return (
    <>
      <SectionTitle>Local models</SectionTitle>
      <p className="-mt-3 text-[13px] text-foreground/55">
        For the built-in engine's and Ollama's models. Other providers ignore these.
      </p>

      <div>
        <Label className="flex items-center gap-1.5">
          <Gauge className="h-3.5 w-3.5 text-foreground/60" />
          Default context length
        </Label>
        <p className="mt-1 text-xs text-foreground/50">
          How much of the conversation the model can see at once.
          Bigger remembers more but uses more VRAM, and replies slow
          down once it no longer fits. Capped at the model's own
          maximum; a chat, Space or model with its own setting keeps
          it.
        </p>
        <ContextLengthSwitch
          value={settings.default_num_ctx}
          onChange={(next) =>
            settings.update("default_num_ctx", next)
          }
        />
      </div>

      <Separator />

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="setting-thinking-default" className="flex items-center gap-1.5">
            <Brain className="h-3.5 w-3.5 text-foreground/60" />
            Thinking
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            Default state of the per-chat Thinking toggle for new
            chats. Thinking switch in chat settings overrides this.
            Only applies to thinking-capable models.
          </p>
        </div>
        <Switch id="setting-thinking-default"
          checked={settings.thinking_default}
          onCheckedChange={(next) =>
            settings.update("thinking_default", next)
          }
          className="shrink-0"
          aria-label="LLM Thinking by default"
        />
      </div>

      <Separator />

      <div>
        <Label className="flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-foreground/60" />
          Keep models loaded
        </Label>
        <p className="mt-1 text-xs text-foreground/50">
          How long a model stays in VRAM after a reply. Longer means
          the next message skips the multi-second cold reload, at the
          cost of pinning VRAM while idle.{" "}
          <span className="font-medium text-foreground/70">
            Always
          </span>{" "}
          keeps it resident until you unload it. Quitting Loach
          unloads the built-in engine's models, not Ollama's, and
          switching between the two unloads the other's.
        </p>
        <KeepAliveSwitch
          value={settings.ollama_keep_alive}
          onChange={(next) =>
            settings.update("ollama_keep_alive", next)
          }
        />
      </div>

      <Separator />

      <DefaultModelPreloadToggle />
    </>
  );
}
