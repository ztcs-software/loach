// What the built-in engine's setup screen (`EngineSetup`) says: which steps an
// install goes through, what it will download, and what a failed install
// means for the user, from the backend's own messages (`engine/install.rs`,
// `engine/process.rs`).

import type { EnginePlan, EngineStatus } from "@/types";

export type InstallStepId = "download" | "verify" | "extract" | "start" | "backend";

/** An install's steps, in order (`engine::InstallStep`). */
export const INSTALL_STEPS: { id: InstallStepId; label: string }[] = [
  { id: "download", label: "Download the engine" },
  { id: "verify", label: "Check the download" },
  { id: "extract", label: "Unpack it" },
  { id: "start", label: "Start it" },
  { id: "backend", label: "Set up llama.cpp for this computer" },
];

/** The step a progress frame's status names (the backend's own words). */
export function stepOfStatus(status: string): InstallStepId | null {
  if (status.startsWith("Downloading the engine")) return "download";
  if (status.startsWith("Checking the download")) return "verify";
  if (status.startsWith("Unpacking the engine")) return "extract";
  if (status.startsWith("Starting the engine")) return "start";
  if (status.startsWith("Setting up llama.cpp") || status.startsWith("Downloading llama.cpp")) return "backend";
  return null;
}

/** The llama.cpp build the engine will most likely pick here: CUDA for an
 *  NVIDIA GPU, Metal on a Mac, Vulkan for another GPU, else the CPU one.
 *  Only for the summary: the engine decides from its own hardware probe. */
export function likelyBackend(gpuName: string | null, platform: string): string {
  if (platform === "macos") return "metal";
  if (gpuName && /nvidia|geforce|rtx|quadro|tesla/i.test(gpuName)) return "cuda";
  if (gpuName) return "vulkan";
  return "cpu";
}

/** What a backend is called in the summary. */
export function backendLabel(backend: string): string {
  switch (backend) {
    case "cuda":
      return "NVIDIA GPUs (CUDA)";
    case "rocm-stable":
      return "AMD GPUs (ROCm)";
    case "metal":
      return "Apple GPUs (Metal)";
    case "vulkan":
      return "other GPUs (Vulkan)";
    case "cpu":
      return "the CPU";
    default:
      return backend;
  }
}

/** The plan's download for `backend`: its size range, or null when the
 *  plan lists no such build (the CPU one then stands in). */
export function backendDownload(plan: EnginePlan, backend: string): { backend: string; min: number; max: number } | null {
  const b = plan.backends.find((x) => x.backend === backend) ?? plan.backends.find((x) => x.backend === "cpu");
  return b ? { backend: b.backend, min: b.min_bytes, max: b.max_bytes } : null;
}

/** A download's or a model's size: MB under a GB, else GB with one decimal.
 *  In 1000s, as Ollama and Hugging Face give model sizes; files use the
 *  `formatBytes` in `utils`, in 1024s as Windows shows them. */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** A size range as "about N MB", or "N–M MB" when the builds differ. */
export function formatRange(min: number, max: number): string {
  if (Math.abs(max - min) / Math.max(max, 1) < 0.05) return `about ${formatBytes(max)}`;
  return `${formatBytes(min)}–${formatBytes(max)}`;
}

export type InstallFailureKind = "offline" | "integrity" | "blocked" | "port" | "disk" | "unsupported" | "other";

/** A failed install's message as what went wrong and what to do about it.
 *  Each failure screen also offers "Connect a provider instead". */
export function installFailure(message: string): { kind: InstallFailureKind; title: string; hint: string } {
  const m = message.toLowerCase();
  if (/not enough space|no space left|os error 112\b|os error 28\b|disk (is )?full/.test(m)) {
    return {
      kind: "disk",
      title: "Not enough disk space",
      hint: "Free up space on the drive Loach keeps its data on, then try again.",
    };
  }
  if (/integrity check|sha-256|hash mismatch|checksum|bytes on the server, but|larger than the .* bytes loach expects/.test(m)) {
    return {
      kind: "integrity",
      title: "The download didn't match what Loach expects",
      hint: "Nothing was installed. Try again; if it keeps failing, something on the network may be changing downloads.",
    };
  }
  if (/needs a newer|needs openssl|needs libdrm|needs a library|isn't available for this platform|glibc|c\+\+ runtime/.test(m)) {
    return { kind: "unsupported", title: "This computer can't run the built-in engine", hint: message };
  }
  if (/antivirus|access is denied|os error 5\b|os error 225\b|virus|operation not permitted|permission denied/.test(m)) {
    return {
      kind: "blocked",
      title: "Something blocked the engine",
      hint: "Security software may have stopped or quarantined it. Allow Loach's engine folder, then try again.",
    };
  }
  if (/free port|address already in use|os error 10048\b|address in use|bind/.test(m)) {
    return {
      kind: "port",
      title: "The engine couldn't open a local port",
      hint: "Another program may be holding ports on this computer. Try again in a moment, or restart Loach.",
    };
  }
  if (/couldn't reach|error sending request|dns error|connection refused|timed out|timeout|was interrupted|ended after|network|http 5\d\d|http 4\d\d/.test(m)) {
    return {
      kind: "offline",
      title: "Couldn't download the engine",
      hint: "Check the internet connection and try again. The engine comes from GitHub.",
    };
  }
  return {
    kind: "other",
    title: "The install didn't finish",
    hint: "Try again. The engine's log may say more.",
  };
}

/** Whether the engine is on disk with a llama.cpp backend, ready to run
 *  models (it may be stopped: it starts when a chat needs it). */
export function engineUsable(status: EngineStatus | null): boolean {
  if (!status || status.version === null || status.backend === null) return false;
  return status.state !== "installing" && status.state !== "unsupported" && status.state !== "not_installed";
}
