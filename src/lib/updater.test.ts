// The updater plugin goes online by itself, past the backend's Internet cutoff
// check, so the check for updates has to hold back here.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ check: vi.fn(), download: vi.fn() }));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  isTauri: true,
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "1.0.0" }));

import { checkForUpdate, installPendingUpdate } from "./updater";
import { useSettingsStore } from "@/stores/settingsStore";

describe("updates with Internet cutoff on", () => {
  beforeEach(() => {
    mocks.check.mockReset().mockResolvedValue({ version: "2.0.0", download: mocks.download });
    mocks.download.mockReset();
  });

  it("neither checks for one nor downloads one found before", async () => {
    useSettingsStore.setState({ internet_cutoff: false });
    const info = await checkForUpdate();
    expect(info?.version).toBe("2.0.0");

    useSettingsStore.setState({ internet_cutoff: true });
    await expect(checkForUpdate()).rejects.toThrow("Internet cutoff is on");
    expect(mocks.check).toHaveBeenCalledTimes(1);
    await expect(installPendingUpdate(info!)).rejects.toThrow("Internet cutoff is on");
    expect(mocks.download).not.toHaveBeenCalled();
  });
});
