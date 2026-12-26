//! Settings -> General: the app itself: your name, how it looks, and what
//! closing the window does.

import { AppearanceTile, ColorModePreview, ThemePreview, resolveMode } from "./appearance";
import { FontSizeSwitch } from "./switches";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SectionTitle, useBufferedSetting } from "./shared";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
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

                <div>
                  <Label htmlFor="settings-user-name">Your name</Label>
                  <Input
                    id="settings-user-name"
                    className="mt-1.5"
                    value={userNameField.value}
                    onChange={(e) => userNameField.onChange(e.target.value)}
                    onBlur={userNameField.onBlur}
                    placeholder="Your name"
                  />
                  <p className="mt-1.5 text-xs text-foreground/50">
                    Optional. Available as the{" "}
                    <span className="font-mono">{"{{USER_NAME}}"}</span> variable in custom instructions.
                  </p>
                </div>

                <Separator />

                {/* ── Theme: Solid vs Aurora ────────────────────────────
                     Naming note: we keep the persisted value names
                     ("solid" / "gradient") unchanged for backwards
                     compatibility with the SQLite KV store and only
                     relabel in the UI ("Aurora" is the glass-mesh look). */}
                <div>
                  <Label>Theme</Label>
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
                </div>

                <Separator />

                {/* ── Color mode: Light / System / Dark ───────────────── */}
                <div>
                  <Label>Color mode</Label>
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
                </div>

                <Separator />

                {/* ── Font size: Small / Normal / Large ────────────────── */}
                <div>
                  <Label>Font size</Label>
                  <FontSizeSwitch
                    value={settings.font_size}
                    onChange={(next) => settings.update("font_size", next)}
                  />
                </div>

                {!IS_MAC && (
                  <>
                    <Separator />

                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <Label htmlFor="settings-close-to-tray">Keep running when closed</Label>
                        <p className="mt-1 text-xs text-foreground/50">
                          Closing the window hides Loach in the tray, so routines keep running. Quit it from the
                          tray icon's menu; opening Loach again brings the window back.
                        </p>
                        {!trayAvailable && (
                          <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                            This desktop has no tray, so closing the window quits Loach either way. On GNOME, the
                            AppIndicator extension adds one.
                          </p>
                        )}
                      </div>
                      <Switch
                        id="settings-close-to-tray"
                        checked={settings.close_to_tray}
                        onCheckedChange={(next) => void settings.update("close_to_tray", next)}
                        className="shrink-0"
                      />
                    </div>
                  </>
                )}

    </>
  );
}
