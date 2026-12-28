import { useEffect, useState } from "react";
import { systemInfo } from "@/lib/tauri";

/** What the built-in engine's setup says of this computer. */
export interface HostCapacity {
  totalRamBytes: number;
  freeDiskBytes: number | null;
  /** Dedicated VRAM of a discrete GPU, or null when there is none (CPU-only,
   *  integrated graphics, or Apple's unified memory). */
  vramBytes: number | null;
}

/** Read the host's RAM / VRAM / free disk once per mount. Null while in flight,
 *  and stays null outside the Tauri shell or if the probe fails. */
export function useHostCapacity(): { host: HostCapacity | null; gpuName: string | null } {
  const [host, setHost] = useState<HostCapacity | null>(null);
  const [gpuName, setGpuName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void systemInfo()
      .then((info) => {
        if (cancelled || !info) return;
        setHost({
          totalRamBytes: info.total_ram_bytes,
          freeDiskBytes: info.free_disk_bytes,
          vramBytes: info.vram_bytes,
        });
        setGpuName(info.gpu_name);
      })
      .catch(() => {
        /* The setup leaves the line out. */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { host, gpuName };
}

