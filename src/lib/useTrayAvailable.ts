import { useEffect, useState } from "react";
import { trayAvailable } from "@/lib/tauri";

/** `trayAvailable`, asked on mount; true until the backend answers. */
export function useTrayAvailable(): boolean {
  const [available, setAvailable] = useState(true);
  useEffect(() => {
    void trayAvailable().then(setAvailable, () => undefined);
  }, []);
  return available;
}
