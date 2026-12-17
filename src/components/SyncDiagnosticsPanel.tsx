import React, { useState, useEffect, useCallback } from "react";
import type { SyncDiagnostics } from "../lib/syncEngine";
import { invoke } from "../lib/platform";

type BrowserSqliteHealth = {
  ok: boolean;
  sqliteVersion?: string;
  persistent?: boolean;
  vfs?: string;
  journalMode?: string;
  mainFilename?: string;
  quickCheck?: string;
  writeReadOk?: boolean;
  healthcheckRowCount?: number;
  marker?: string;
  checkedAt?: number;
  schemaOk?: boolean;
  missingTables?: string[];
  entityTableRowCounts?: Record<string, number>;
  entityRoundTripOk?: boolean;
  entityRoundTripError?: string | null;
  crossOriginIsolated?: boolean;
  hasSharedArrayBuffer?: boolean;
  error?: string;
  /** Populated when the main health check times out — tells us where init is stuck. */
  initProbe?: {
    stage: string;
    stageAgeMs: number;
    totalElapsedMs: number | null;
    error: string | null;
    handleReady: boolean;
    handleVfs: string | null;
    handlePersistent: boolean | null;
    crossOriginIsolated: boolean;
    hasSharedArrayBuffer: boolean;
    migrationSubStage: string | null;
    migrationSubStageAgeMs: number | null;
  };
};

const STATUS_COLORS: Record<string, string> = {
  ready: "#22c55e",
  authenticated: "#fbbf24",
  connecting: "#fbbf24",
  disconnected: "#ef4444",
};

const SYNC_STATUS_LABELS: Record<string, string> = {
  synced: "Synced",
  syncing: "Syncing",
  offline: "Offline",
  error: "Error",
};

export const SyncDiagnosticsPanel: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [diag, setDiag] = useState<SyncDiagnostics | null>(null);
  const [debugEnabled, setDebugEnabled] = useState(false);
  const [sqliteHealth, setSqliteHealth] = useState<BrowserSqliteHealth | null>(null);
  const [sqliteHealthLoading, setSqliteHealthLoading] = useState(false);
  const [diagLoading, setDiagLoading] = useState(true);
  const [diagError, setDiagError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setDiagLoading(true);
    setDiagError(null);
    try {
      const { syncEngine } = await import("../lib/syncEngine");
      const d = await Promise.race([
        syncEngine.getDiagnostics(),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Diagnostics request timed out after 3000ms")), 3000);
        }),
      ]);
      setDiag(d);
      setDebugEnabled(syncEngine.isDebugEnabled());
    } catch (error) {
      setDiagError(error instanceof Error ? error.message : String(error ?? "Unknown error"));
    } finally {
      setDiagLoading(false);
    }
  }, []);

  useEffect(() => {
    let unsub: (() => void) | null = null;
    let mounted = true;

    (async () => {
      try {
        const { syncEngine } = await import("../lib/syncEngine");
        if (!mounted) return;
        setDebugEnabled(syncEngine.isDebugEnabled());
        unsub = syncEngine.onDiagnosticsChange((d) => {
          if (!mounted) return;
          setDiag(d);
          setDiagLoading(false);
          setDiagError(null);
        });
      } catch (error) {
        if (!mounted) return;
        setDiagError(error instanceof Error ? error.message : String(error ?? "Unknown error"));
        setDiagLoading(false);
      }
    })();

    return () => {
      mounted = false;
      unsub?.();
    };
  }, []);

  // Refresh queue length on interval since it doesn't emit on every change
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const handleToggleDebug = async () => {
    const { syncEngine } = await import("../lib/syncEngine");
    syncEngine.setDebugEnabled(!debugEnabled);
    setDebugEnabled(!debugEnabled);
  };

  const runSqliteHealthCheck = async () => {
    setSqliteHealthLoading(true);
    try {
      const report = await Promise.race([
        invoke<BrowserSqliteHealth>("get_browser_sqlite_health"),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("SQLite health check timed out after 10s — worker may be busy")), 10_000),
        ),
      ]);
      setSqliteHealth(report);
    } catch (error) {
      // Health check is blocked waiting on getDB(). Probe the init pipeline
      // synchronously so we can see *where* it's stuck (worker spawn, open,
      // migrations, etc.) instead of a generic timeout message.
      let initProbe: BrowserSqliteHealth["initProbe"];
      try {
        const mod = await import("../lib/sqlitedb");
        if (typeof mod.probeSqliteInit === "function") {
          initProbe = mod.probeSqliteInit();
        }
      } catch (probeErr) {
        console.warn("[diagnostics] probeSqliteInit failed", probeErr);
      }
      setSqliteHealth({
        ok: false,
        error: error instanceof Error ? error.message : String(error ?? "Unknown error"),
        initProbe,
      });
    } finally {
      setSqliteHealthLoading(false);
    }
  };

  const connColor = STATUS_COLORS[diag?.connectionState ?? "disconnected"] ?? "#888";

  return (
    <div style={styles.panel}>
      <div style={styles.header}>
        <span style={styles.title}>Sync Diagnostics</span>
        <button style={styles.closeBtn} onClick={onClose} aria-label="Close diagnostics">
          ✕
        </button>
      </div>

      <div style={styles.grid}>
        {diag ? (
          <>
            <Row label="Status" value={SYNC_STATUS_LABELS[diag.status] ?? diag.status} />
            <Row
              label="Connection"
              value={
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: "50%", background: connColor, display: "inline-block", flexShrink: 0 }} />
                  {diag.connectionState}
                </span>
              }
            />
            <Row label="WS Ready" value={diag.wsReady ? "Yes" : "No"} />
            <Row label="Queue Length" value={String(diag.queueLength)} highlight={diag.queueLength > 0} />
            <Row label="Last Server Seq" value={String(diag.lastServerSeq)} />
            <Row label="Connection ID" value={diag.connectionId ?? "—"} mono />
            <Row label="Subscribed Vaults" value={diag.subscribedVaults.length > 0 ? diag.subscribedVaults.join(", ") : "—"} mono />
            {diag.pendingVaults.length > 0 && (
              <Row label="Pending Vaults" value={diag.pendingVaults.join(", ")} mono />
            )}
            <Row label="Reconnect Attempts" value={String(diag.reconnectAttempt)} />
            <Row label="Flush Attempts" value={String(diag.flushAttempts)} />
            <Row label="Auth Mode" value={diag.useCookieAuth ? "Cookie" : "Bearer Token"} />
            {diag.lastError && (
              <Row label="Last Error" value={diag.lastError} error />
            )}
          </>
        ) : (
          <>
            <Row label="Status" value={diagLoading ? "Loading diagnostics..." : "Unavailable"} />
            {diagError && <Row label="Error" value={diagError} error />}
          </>
        )}
      </div>

      <div style={styles.sqliteHealthSection}>
        <div style={styles.sqliteHealthHeader}>
          <span style={styles.sqliteHealthTitle}>SQLite Health</span>
          <button
            style={styles.refreshBtn}
            onClick={runSqliteHealthCheck}
            disabled={sqliteHealthLoading}
          >
            {sqliteHealthLoading ? "Checking..." : "Run Check"}
          </button>
        </div>
        {sqliteHealth && (
          <div style={{ position: "relative" }}>
            <button
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                padding: "2px 6px",
                fontSize: 10,
                background: "rgba(255,255,255,0.1)",
                border: "1px solid rgba(255,255,255,0.2)",
                borderRadius: 3,
                color: "#ccc",
                cursor: "pointer",
              }}
              onClick={() => {
                navigator.clipboard.writeText(JSON.stringify(sqliteHealth, null, 2));
              }}
            >
              Copy
            </button>
            <pre style={styles.sqliteHealthPre}>
              {JSON.stringify(sqliteHealth, null, 2)}
            </pre>
          </div>
        )}
      </div>

      <div style={styles.footer}>
        <label style={styles.debugLabel}>
          <input
            type="checkbox"
            checked={debugEnabled}
            onChange={handleToggleDebug}
            style={styles.checkbox}
          />
          Debug logging
        </label>
        <button style={styles.refreshBtn} onClick={refresh}>
          Refresh
        </button>
      </div>
    </div>
  );
};

const Row: React.FC<{
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  error?: boolean;
  highlight?: boolean;
}> = ({ label, value, mono, error, highlight }) => (
  <div style={styles.row}>
    <span style={styles.label}>{label}</span>
    <span
      style={{
        ...styles.value,
        ...(mono ? styles.mono : {}),
        ...(error ? styles.error : {}),
        ...(highlight ? styles.highlight : {}),
      }}
    >
      {value}
    </span>
  </div>
);

const styles: Record<string, React.CSSProperties> = {
  panel: {
    position: "fixed",
    bottom: 28,
    right: 8,
    width: 340,
    maxHeight: 420,
    background: "rgba(24, 24, 28, 0.98)",
    border: "1px solid rgba(255, 255, 255, 0.12)",
    borderRadius: 10,
    boxShadow: "0 12px 48px rgba(0, 0, 0, 0.5)",
    zIndex: 9999,
    fontSize: 11,
    color: "rgba(235, 235, 240, 0.85)",
    overflow: "hidden",
    backdropFilter: "blur(20px)",
    WebkitBackdropFilter: "blur(20px)",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "10px 12px 8px",
    borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
  },
  title: {
    fontWeight: 600,
    fontSize: 12,
    letterSpacing: "0.02em",
  },
  closeBtn: {
    background: "transparent",
    border: "none",
    color: "rgba(200, 200, 210, 0.6)",
    cursor: "pointer",
    fontSize: 14,
    padding: "2px 4px",
    borderRadius: 4,
    lineHeight: 1,
  },
  grid: {
    padding: "6px 0",
    maxHeight: 300,
    overflowY: "auto" as const,
  },
  row: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    padding: "4px 12px",
    gap: 8,
  },
  label: {
    color: "rgba(200, 200, 210, 0.55)",
    flexShrink: 0,
    whiteSpace: "nowrap" as const,
  },
  value: {
    textAlign: "right" as const,
    wordBreak: "break-all" as const,
    maxWidth: 200,
  },
  mono: {
    fontFamily: "ui-monospace, SFMono-Regular, SF Mono, Menlo, monospace",
    fontSize: 10,
  },
  error: {
    color: "#f87171",
  },
  highlight: {
    color: "#fbbf24",
  },
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "8px 12px",
    borderTop: "1px solid rgba(255, 255, 255, 0.08)",
  },
  debugLabel: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    cursor: "pointer",
    color: "rgba(200, 200, 210, 0.7)",
    fontSize: 11,
  },
  checkbox: {
    width: 14,
    height: 14,
    cursor: "pointer",
  },
  refreshBtn: {
    background: "rgba(255, 255, 255, 0.06)",
    border: "1px solid rgba(255, 255, 255, 0.1)",
    borderRadius: 4,
    color: "rgba(235, 235, 240, 0.8)",
    padding: "4px 10px",
    fontSize: 10,
    cursor: "pointer",
  },
  sqliteHealthSection: {
    borderTop: "1px solid rgba(255, 255, 255, 0.08)",
    padding: "8px 12px",
  },
  sqliteHealthHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  sqliteHealthTitle: {
    fontSize: 11,
    color: "rgba(200, 200, 210, 0.7)",
  },
  sqliteHealthPre: {
    margin: 0,
    maxHeight: 120,
    overflow: "auto",
    background: "rgba(255,255,255,0.03)",
    border: "1px solid rgba(255,255,255,0.08)",
    borderRadius: 6,
    padding: 8,
    fontSize: 10,
    lineHeight: 1.4,
    color: "rgba(235, 235, 240, 0.8)",
    fontFamily: "ui-monospace, SFMono-Regular, SF Mono, Menlo, monospace",
  },
};

export default SyncDiagnosticsPanel;
