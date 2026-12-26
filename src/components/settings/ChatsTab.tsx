//! Settings -> Chats: what every new chat starts with (model, instructions,
//! tone) and what Loach does around it (the date, global memories, naming,
//! Writer's suggestions, image scaling).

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
  TextCursorInput,
} from "lucide-react";
import { canonicalToneId, DEFAULT_TONE_ID, TONES } from "@/lib/tones";
import { DefaultModelPicker } from "./DefaultModelPicker";
import { Button } from "@/components/ui/button";
import { InstructionsSize, SectionTitle, SettingsCard, SettingsRow, SwitchRow, useBufferedSetting } from "./shared";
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

      <SettingsCard>
        <SettingsRow
          icon={Cpu}
          title="Default model"
          description="The model new chats start with."
          details="“Use most recent” picks up wherever you left off."
        >
          <DefaultModelPicker className="mt-2.5" />
        </SettingsRow>

        <SettingsRow
          icon={Info}
          title="Custom instructions"
          htmlFor="settings-custom-instructions"
          description="Applied to every new chat. A Space or a chat can override them."
        >
          <Textarea
            id="settings-custom-instructions"
            rows={10}
            className="mt-2.5 resize-none"
            value={systemPromptField.value}
            onChange={(e) => systemPromptField.onChange(e.target.value)}
            onBlur={systemPromptField.onBlur}
            placeholder="You are a helpful assistant…"
          />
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
                <p>Filled in here, and in Space, chat and Snippet texts.</p>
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
        </SettingsRow>

        <SettingsRow
          icon={Drama}
          title="Default tone"
          description="A writing style added to every new chat's instructions. Each chat can change it in Parameters."
        >
          <div className="mt-2.5 flex flex-wrap gap-1.5">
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
        </SettingsRow>
      </SettingsCard>

      <SettingsCard>
        <SwitchRow
          id="setting-temporal-awareness"
          icon={Clock}
          title="Tell models the date"
          description="Adds the current date, weekday and time zone to every chat."
          details="So models can answer questions like “What day is it today?”."
          checked={settings.temporal_awareness}
          onCheckedChange={(next) => void settings.update("temporal_awareness", next)}
        />
        <SwitchRow
          id="setting-global-memory"
          icon={BookMarked}
          title="Global memories"
          description="After each reply, an extra request picks out facts about you. They go with every chat, cloud providers included; never in Private Chat."
          details="Chats in a Space keep their own memories but see these too."
          checked={settings.global_memory_enabled}
          onCheckedChange={(next) => void settings.update("global_memory_enabled", next)}
        >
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
        </SwitchRow>
        <SwitchRow
          id="setting-auto-title"
          icon={PenLine}
          title="Name chats and documents automatically"
          description="The model titles a chat after its first reply, and untitled Writer documents. A cloud model titles only documents you've asked it about."
          details="Until then a chat is named after your first message. A document gets its title from Writer's model once you pause or leave it. A title you set yourself is never replaced."
          checked={settings.auto_title_enabled}
          onCheckedChange={(next) => void settings.update("auto_title_enabled", next)}
        />
        <SwitchRow
          id="setting-writer-suggestions"
          icon={TextCursorInput}
          title="Suggest while typing in Writer"
          description="Pause in a sentence and the model shows how it could go on, in grey. Tab keeps it. Only with a local model, which works at every pause."
          details="Best with a model that runs on your graphics card: on the processor a suggestion takes seconds. Cloud models are never asked by themselves. Tab at the end of a paragraph works with this off, too."
          checked={settings.writer_suggestions}
          onCheckedChange={(next) => void settings.update("writer_suggestions", next)}
        />
        <SettingsRow
          icon={ImageIcon}
          title="Image scaling"
          description="Whether images are shrunk before they're sent to a model. Your originals stay as they are."
          details="A full-size photo costs thousands of image tokens, and many local models read it worse, not better. Spaces and chats can set their own; Library images can too, in Settings → Library."
        >
          <div className="mt-3">
            <ImageScalingControl
              value={resolveImageScaling(settings.image_scaling)}
              inherited={DEFAULT_IMAGE_SCALING}
              onChange={(next) =>
                next && settings.update("image_scaling", JSON.stringify(next))
              }
            />
          </div>
        </SettingsRow>
      </SettingsCard>
    </>
  );
}
