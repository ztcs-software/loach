import { useEffect, useState } from "react";
import { systemInfo } from "@/lib/tauri";
import type { HostCapacity } from "@/lib/modelChoice";

/** Read the host's RAM / VRAM / free disk once per mount. Null while in flight,
 *  and stays null outside the Tauri shell or if the probe fails — every
 *  consumer treats that as "no fit hints", never as "zero RAM". `gpuName` is
 *  display-only, so it rides alongside rather than inside `HostCapacity`
 *  (which the pure sizing helpers own). */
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
        /* No hardware hints — the catalog still works unaided. */
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return { host, gpuName };
}

