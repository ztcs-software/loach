//! Settings -> General: the app itself: your name, how it looks, and what
//! closing the window does.

import { ALargeSmall, AppWindow, Palette, SunMoon, User } from "lucide-react";
import { AppearanceTile, ColorModePreview, ThemePreview, resolveMode } from "./appearance";
import { FontSizeSwitch } from "./switches";
import { Input } from "@/components/ui/input";
import { SectionTitle, SettingsCard, SettingsRow, SwitchRow, useBufferedSetting } from "./shared";
import { IS_MAC } from "@/lib/shortcuts";
import { useTrayAvailable } from "@/lib/useTrayAvailable";
import { useSettingsStore } from "@/stores/settingsStore";

export function GeneralTab({ open }: { open: boolean }) {
  const settings = useSettingsStore();
  const trayAvailable = useTrayAvailable();
  const userNameField = useBufferedSetting("user_name", settings.user_name, settings.update, open);
  return (
    <>
      <SectionTitle>General</SectionTitle>

      <SettingsCard>
        <SettingsRow
          icon={User}
          title="Your name"
          htmlFor="settings-user-name"
          description={
            <>
              Optional. Greets you on the first new chat after Loach starts, and fills in <span className="font-mono">{"{{USER_NAME}}"}</span> in custom instructions.
            </>
          }
        >
          <Input
            id="settings-user-name"
            className="mt-2.5"
            value={userNameField.value}
            onChange={(e) => userNameField.onChange(e.target.value)}
            onBlur={userNameField.onBlur}
            placeholder="Your name"
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard>
        {/* ── Theme: Solid vs Aurora ────────────────────────────
             Naming note: we keep the persisted value names
             ("solid" / "gradient") unchanged for backwards
             compatibility with the SQLite KV store and only
             relabel in the UI ("Aurora" is the glass-mesh look). */}
        <SettingsRow icon={Palette} title="Theme">
          <div className="mt-3 grid grid-cols-2 gap-3">
            <AppearanceTile
              title="Solid"
              selected={settings.background_style === "solid"}
              onClick={() => settings.update("background_style", "solid")}
            >
              <ThemePreview variant="solid" mode={resolveMode(settings.theme)} />
            </AppearanceTile>
            <AppearanceTile
              title="Aurora"
              selected={settings.background_style === "gradient"}
              onClick={() => settings.update("background_style", "gradient")}
            >
              <ThemePreview variant="gradient" mode={resolveMode(settings.theme)} />
            </AppearanceTile>
          </div>
        </SettingsRow>

        <SettingsRow icon={SunMoon} title="Color mode">
          <div className="mt-3 grid grid-cols-3 gap-3">
            <AppearanceTile
              title="Light"
              selected={settings.theme === "light"}
              onClick={() => settings.update("theme", "light")}
            >
              <ColorModePreview mode="light" variant={settings.background_style} />
            </AppearanceTile>
            <AppearanceTile
              title="System"
              selected={settings.theme === "system"}
              onClick={() => settings.update("theme", "system")}
            >
              <ColorModePreview mode="system" variant={settings.background_style} />
            </AppearanceTile>
            <AppearanceTile
              title="Dark"
              selected={settings.theme === "dark"}
              onClick={() => settings.update("theme", "dark")}
            >
              <ColorModePreview mode="dark" variant={settings.background_style} />
            </AppearanceTile>
          </div>
        </SettingsRow>

        <SettingsRow icon={ALargeSmall} title="Font size">
          <FontSizeSwitch value={settings.font_size} onChange={(next) => settings.update("font_size", next)} />
        </SettingsRow>
      </SettingsCard>

      {!IS_MAC && (
        <SettingsCard>
          <SwitchRow
            id="settings-close-to-tray"
            icon={AppWindow}
            title="Keep running when closed"
            description="Closing hides Loach in the tray, so routines keep running. Quit it from the tray icon."
            details="Opening Loach again brings the window back."
            checked={settings.close_to_tray}
            onCheckedChange={(next) => void settings.update("close_to_tray", next)}
          >
            {!trayAvailable && (
              <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                This desktop has no tray, so closing the window quits Loach either way. On GNOME, the
                AppIndicator extension adds one.
              </p>
            )}
          </SwitchRow>
        </SettingsCard>
      )}
    </>
  );
}
