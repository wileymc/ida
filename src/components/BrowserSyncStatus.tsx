import { useEffect, useState } from "react";
import { invoke } from "../lib/platform";
import type { SyncStatus } from "../lib/syncEngine";
import "./BrowserSyncStatus.css";

/** Reserve a banner only when sync needs attention. */
export function BrowserSyncStatus() {
  const [status, setStatus] = useState<SyncStatus>("syncing");
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void import("../lib/syncEngine").then(({ syncEngine }) => {
      if (disposed) return;
      setStatus(syncEngine.getStatus());
      unsubscribe = syncEngine.onStatusChange(setStatus);
    });
    return () => { disposed = true; unsubscribe?.(); };
  }, []);

  if (status !== "error" && status !== "offline") return null;
  const retry = async () => {
    setRetrying(true);
    try { await invoke("trigger_sync", { force: true }); }
    finally { setRetrying(false); }
  };
  return (
    <div className="browser-sync-status" role="status" aria-live="polite">
      <span>{status === "offline" ? "Offline · Showing saved data" : "Couldn't update workspace · Showing saved data"}</span>
      <button disabled={retrying} onClick={() => { void retry().catch(() => setStatus("error")); }}>
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}
