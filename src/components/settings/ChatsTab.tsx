//! Settings -> Chats: what every new chat starts with (model, instructions,
//! tone) and what Loach does around it (the date, global memories, naming,
//! image scaling).

import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Drama,
  Image as ImageIcon,
  Info,
  PenLine,
} from "lucide-react";
import { canonicalToneId, DEFAULT_TONE_ID, TONES } from "@/lib/tones";
import { DefaultModelPicker } from "./DefaultModelPicker";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { InstructionsSize, SectionTitle, useBufferedSetting } from "./shared";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { GlobalMemoriesDialog } from "@/components/GlobalMemoriesDialog";
import { ImageScalingControl } from "@/components/ImageScalingControl";
import { DEFAULT_IMAGE_SCALING, resolveImageScaling } from "@/lib/imageScaling";
import { cn } from "@/lib/utils";
import { useGlobalMemoryStore } from "@/stores/globalMemoryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useEffect, useState } from "react";

export function ChatsTab({ open }: { open: boolean }) {
  const settings = useSettingsStore();
  const [tonesInfoOpen, setTonesInfoOpen] = useState(false);
  const [templateVarsOpen, setTemplateVarsOpen] = useState(false);
  const [globalMemoriesOpen, setGlobalMemoriesOpen] = useState(false);
  const systemPromptField = useBufferedSetting(
    "global_system_prompt",
    settings.global_system_prompt,
    settings.update,
    open,
  );
  const globalMemories = useGlobalMemoryStore((s) => s.memories);
  const ensureGlobalLoaded = useGlobalMemoryStore((s) => s.ensureLoaded);
  // Warm the count on the button; a failed read just leaves it off.
  useEffect(() => {
    void ensureGlobalLoaded().catch(() => {});
  }, [ensureGlobalLoaded]);
  const globalCount = globalMemories?.length ?? 0;
  return (
    <>
      <SectionTitle>Chats</SectionTitle>

      <div>
        <Label className="flex items-center gap-1.5">
          <Cpu className="h-3.5 w-3.5 text-foreground/60" />
          Default model
        </Label>
        <p className="mt-1 text-xs text-foreground/50">
          Which model new chats start in. "Use most recent" is
          usually the right pick — it just picks up wherever you
          left off.
        </p>
        <DefaultModelPicker className="mt-2.5" />
      </div>

      <Separator />

      <div>
        <Label htmlFor="settings-custom-instructions" className="flex items-center gap-1.5">
          <Info className="h-3.5 w-3.5 text-foreground/60" />
          Custom instructions
        </Label>
        <Textarea
          id="settings-custom-instructions"
          rows={10}
          className="mt-1.5 resize-none"
          value={systemPromptField.value}
          onChange={(e) => systemPromptField.onChange(e.target.value)}
          onBlur={systemPromptField.onBlur}
          placeholder="You are a helpful assistant…"
        />
        <p className="mt-1.5 text-xs text-foreground/50">
          Applied to every new chat. Individual chats can override
          this from per-chat or per-Space settings.
        </p>
        <InstructionsSize text={systemPromptField.value} />
        <div className="mt-3 rounded-xl border border-foreground/10 bg-foreground/[0.03] p-3 text-xs leading-relaxed text-foreground/60">
          <button
            type="button"
            onClick={() => setTemplateVarsOpen((v) => !v)}
            aria-expanded={templateVarsOpen}
            className="flex w-full items-center gap-1.5 text-left font-medium text-foreground/75 transition-colors hover:text-foreground"
          >
            {templateVarsOpen ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            Template variables
          </button>
          {templateVarsOpen && (
            <div className="mt-1.5 pl-5">
              <p>
                You may use these variables inside general custom
                instructions or in Spaces, Snippets and per-chat.
              </p>
              <ul className="mt-1.5 space-y-0.5 font-mono text-xs">
                <li>{"{{USER_NAME}}"} → your name, from General</li>
                <li>{"{{CURRENT_DATE}}"} → 2026-04-17</li>
                <li>{"{{CURRENT_TIME}}"} → 14:32</li>
                <li>{"{{CURRENT_WEEKDAY}}"} → Friday</li>
                <li>{"{{CURRENT_DATETIME}}"} → 2026-04-17 14:32</li>
                <li>{"{{CURRENT_TIMEZONE}}"} → Europe/Warsaw</li>
              </ul>
            </div>
          )}
        </div>
      </div>

      <Separator />

      <div>
        <Label className="flex items-center gap-1.5">
          <Drama className="h-3.5 w-3.5 text-foreground/60" />
          Default tone
        </Label>
        <p className="mt-1 mb-2.5 text-xs text-foreground/50">
          Style modifier appended to the system prompt of every new
          chat. Override per chat from the parameters sidebar.
        </p>
        <div className="flex flex-wrap gap-1.5">
          {TONES.map((t) => {
            const Icon = t.icon;
            const active =
              canonicalToneId(settings.default_tone_id || DEFAULT_TONE_ID) === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  settings.update("default_tone_id", t.id)
                }
                title={t.description}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs transition-colors",
                  active
                    ? "border-primary/50 bg-primary/10 font-semibold text-foreground"
                    : "border-foreground/10 bg-foreground/[0.04] font-medium text-foreground/75 hover:border-foreground/25 hover:bg-foreground/[0.08] hover:text-foreground",
                )}
              >
                <Icon className="h-3 w-3" />
                {t.label}
              </button>
            );
          })}
        </div>
        <div className="mt-3 rounded-xl border border-foreground/10 bg-foreground/[0.03] p-3 text-xs leading-relaxed text-foreground/60">
          <button
            type="button"
            onClick={() => setTonesInfoOpen((v) => !v)}
            aria-expanded={tonesInfoOpen}
            className="flex w-full items-center gap-1.5 text-left font-medium text-foreground/75 transition-colors hover:text-foreground"
          >
            {tonesInfoOpen ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            What each tone does
          </button>
          {tonesInfoOpen && (
            <ul className="mt-1.5 space-y-1 pl-5">
              {TONES.map((t) => {
                const Icon = t.icon;
                return (
                  <li
                    key={t.id}
                    className="flex items-center gap-1.5"
                  >
                    <Icon className="h-3 w-3 shrink-0 text-foreground/55" />
                    <span className="font-medium text-foreground/75">
                      {t.label}
                    </span>
                    <span className="text-foreground/55">
                      — {t.shortDescription}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <Separator />

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="setting-temporal-awareness" className="flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5 text-foreground/60" />
            Temporal awareness
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            Enable to inject the current date, weekday and
            timezone into every chat so models can answer questions
            like "What day is it today?".
          </p>
        </div>
        <Switch id="setting-temporal-awareness"
          checked={settings.temporal_awareness}
          onCheckedChange={(next) =>
            settings.update("temporal_awareness", next)
          }
          className="shrink-0"
          aria-label="Temporal awareness"
        />
      </div>

      <Separator />

      <div>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor="setting-global-memory" className="flex items-center gap-1.5">
              <BookMarked className="h-3.5 w-3.5 text-foreground/60" />
              Global memories
            </Label>
            <p className="mt-1 text-xs text-foreground/50">
              Remember facts about you across all chats. After each
              reply, an extra background request picks out what's
              worth keeping. The facts go with every chat, cloud
              providers included. Space chats keep their own memory
              but see these too. Never used in Private Chat.
            </p>
          </div>
          <Switch id="setting-global-memory"
            checked={settings.global_memory_enabled}
            onCheckedChange={(next) =>
              settings.update("global_memory_enabled", next)
            }
            className="shrink-0"
            aria-label="Global memories"
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setGlobalMemoriesOpen(true)}
          className="mt-3 rounded-xl"
        >
          <BookMarked className="h-3.5 w-3.5" />
          Manage global memories
          {globalCount > 0 ? ` (${globalCount})` : ""}
        </Button>
        <GlobalMemoriesDialog
          open={globalMemoriesOpen}
          onOpenChange={setGlobalMemoriesOpen}
        />
      </div>

      <Separator />

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="setting-auto-title" className="flex items-center gap-1.5">
            <PenLine className="h-3.5 w-3.5 text-foreground/60" />
            Name chats and documents automatically
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            After a new chat's first reply, the same model gives
            the chat a short title in a quick background request.
            Until then it's named after your first message. A
            Writer document without a title gets one from Writer's
            model once you pause or leave it; a cloud model names
            only documents you've asked it about. A title you set
            yourself is never replaced.
          </p>
        </div>
        <Switch id="setting-auto-title"
          checked={settings.auto_title_enabled}
          onCheckedChange={(next) =>
            settings.update("auto_title_enabled", next)
          }
          className="shrink-0"
          aria-label="Name chats and documents automatically"
        />
      </div>

      <Separator />

      <div>
        <Label className="flex items-center gap-1.5">
          <ImageIcon className="h-3.5 w-3.5 text-foreground/60" />
          Image scaling
        </Label>
        <p className="mt-1 text-xs text-foreground/50">
          How images are scaled down before they're sent to a model.
          A full-size photo costs thousands of image tokens, and many
          local models read it worse, not better. The original stays
          in your chat. Spaces and chats can set their own; Library
          images can too, in Settings&nbsp;→&nbsp;Library.
        </p>
        <div className="mt-3">
          <ImageScalingControl
            value={resolveImageScaling(settings.image_scaling)}
            inherited={DEFAULT_IMAGE_SCALING}
            onChange={(next) =>
              next && settings.update("image_scaling", JSON.stringify(next))
            }
          />
        </div>
      </div>
    </>
  );
}
