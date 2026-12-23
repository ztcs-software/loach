// What the built-in engine's setup screen says (`engineSetup.ts`): the step
// a progress frame is on, the download summary, and what each kind of failed
// install tells the user, from the messages `engine/install.rs` and
// `engine/process.rs` actually produce.

import { describe, expect, it } from "vitest";
import type { EnginePlan, EngineStatus } from "@/types";
import {
  backendDownload,
  engineUsable,
  formatBytes,
  formatRange,
  installFailure,
  likelyBackend,
  stepOfStatus,
} from "./engineSetup";

const plan: EnginePlan = {
  version: "2026.51.5",
  engine_bytes: 10_584_958,
  engine_repo: "lemonade-sdk/lemonade",
  backends: [
    { backend: "cuda", min_bytes: 499_000_000, max_bytes: 504_310_345 },
    { backend: "vulkan", min_bytes: 38_600_000, max_bytes: 38_600_000 },
    { backend: "cpu", min_bytes: 25_600_000, max_bytes: 25_600_000 },
  ],
  folder: "C:/Users/u/AppData/Local/dev.loach.app/engine",
  models_folder: "C:/Users/u/AppData/Local/dev.loach.app/models",
};

const status = (fields: Partial<EngineStatus> & Pick<EngineStatus, "state">): EngineStatus =>
  ({ version: null, pinned_version: "2026.51.5", update_available: false, backend: null, ...fields }) as EngineStatus;

describe("the install's steps", () => {
  it("follow the backend's own progress words", () => {
    expect(stepOfStatus("Downloading the engine")).toBe("download");
    expect(stepOfStatus("Checking the download")).toBe("verify");
    expect(stepOfStatus("Unpacking the engine")).toBe("extract");
    expect(stepOfStatus("Starting the engine")).toBe("start");
    expect(stepOfStatus("Setting up llama.cpp")).toBe("backend");
    expect(stepOfStatus("Downloading llama.cpp (cuda)")).toBe("backend");
    expect(stepOfStatus("Starting the install")).toBeNull();
  });
});

describe("the download summary", () => {
  it("guesses the llama.cpp build from the GPU, only to say how large it is", () => {
    expect(likelyBackend("NVIDIA GeForce RTX 4060", "other")).toBe("cuda");
    expect(likelyBackend("AMD Radeon RX 7800 XT", "other")).toBe("vulkan");
    expect(likelyBackend(null, "other")).toBe("cpu");
    expect(likelyBackend(null, "macos")).toBe("metal");
  });

  it("sizes that build from the plan, or the CPU one when the plan lacks it", () => {
    expect(backendDownload(plan, "cuda")).toEqual({ backend: "cuda", min: 499_000_000, max: 504_310_345 });
    expect(backendDownload(plan, "metal")).toEqual({ backend: "cpu", min: 25_600_000, max: 25_600_000 });
  });

  it("states sizes plainly", () => {
    expect(formatBytes(10_584_958)).toBe("11 MB");
    expect(formatBytes(2_010_000_000)).toBe("2.0 GB");
    expect(formatBytes(9_608_350_718)).toBe("9.6 GB");
    expect(formatBytes(0)).toBe("0 MB");
    expect(formatRange(499_000_000, 504_310_345)).toBe("about 504 MB");
    expect(formatRange(25_600_000, 504_310_345)).toBe("26 MB–504 MB");
  });
});

describe("a failed install", () => {
  it("names what went wrong, from the backend's messages", () => {
    expect(installFailure("couldn't reach https://github.com/x: error sending request").kind).toBe("offline");
    expect(installFailure("download of lemonade.zip was interrupted: connection reset").kind).toBe("offline");
    expect(
      installFailure("lemonade.zip failed its integrity check (SHA-256 aa, expected bb); nothing was installed").kind,
    ).toBe("integrity");
    expect(installFailure("The engine couldn't be started (Access is denied. (os error 5)). An antivirus may have blocked it.").kind).toBe(
      "blocked",
    );
    expect(installFailure("couldn't find a free port for the engine").kind).toBe("port");
    expect(installFailure("couldn't write C:/x/engine/current.json: There is not enough space on the disk. (os error 112)").kind).toBe("disk");
    expect(installFailure("The built-in engine needs OpenSSL 3. On Fedora 45 and newer, install the openssl3-libs package.").kind).toBe(
      "unsupported",
    );
    expect(installFailure("something nobody planned for").kind).toBe("other");
  });

  it("shows an unsupported system's own reason as what to do", () => {
    const why = "The built-in engine needs a newer C++ runtime (libstdc++ from GCC 13, as in Ubuntu 24.04 or newer).";
    expect(installFailure(why).hint).toBe(why);
  });
});

describe("whether the engine can run models", () => {
  it("needs the engine and its llama.cpp build, stopped or running", () => {
    expect(engineUsable(null)).toBe(false);
    expect(engineUsable(status({ state: "not_installed" }))).toBe(false);
    expect(engineUsable(status({ state: "stopped", version: "2026.51.5" }))).toBe(false);
    expect(engineUsable(status({ state: "stopped", version: "2026.51.5", backend: "cuda" }))).toBe(true);
    expect(engineUsable(status({ state: "ready", port: 1, version: "2026.51.5", backend: "cuda" }))).toBe(true);
    expect(engineUsable(status({ state: "installing", step: "backend", version: "2026.51.5", backend: "cuda" }))).toBe(false);
  });
});
