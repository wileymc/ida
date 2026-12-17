import { useCallback, useEffect, useState } from "react";

/** Shared desktop preference; mobile drawers never change it. */
export function useSidebarVisibility(storageKey = "showLeftNav") {
  const [visible, setVisible] = useState(() => {
    try { return localStorage.getItem(storageKey) !== "false"; }
    catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem(storageKey, String(visible)); }
    catch { /* Keep the control usable when browser storage is unavailable. */ }
  }, [storageKey, visible]);
  const toggle = useCallback(() => setVisible(previous => !previous), []);
  return { visible, toggle };
}
