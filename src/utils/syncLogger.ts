type SyncLogMeta = unknown;

type SyncLogLevel = "debug" | "info" | "warn" | "error";

function isSyncDebugEnabled(): boolean {
  if (import.meta.env.DEV) {
    return true;
  }

  if (typeof window === "undefined") {
    return false;
  }

  try {
    return window.localStorage.getItem("ida.sync.debug") === "1";
  } catch {
    return false;
  }
}

function write(level: SyncLogLevel, scope: string, message: string, meta?: SyncLogMeta): void {
  if (level === "debug" && !isSyncDebugEnabled()) {
    return;
  }

  const prefix = `[sync][${scope}]`;
  if (meta !== undefined) {
    console[level](`${prefix} ${message}`, meta);
  } else {
    console[level](`${prefix} ${message}`);
  }
}

export interface SyncLogger {
  debug: (message: string, meta?: SyncLogMeta) => void;
  info: (message: string, meta?: SyncLogMeta) => void;
  warn: (message: string, meta?: SyncLogMeta) => void;
  error: (message: string, meta?: SyncLogMeta) => void;
}

export function createSyncLogger(scope: string): SyncLogger {
  return {
    debug: (message, meta) => write("debug", scope, message, meta),
    info: (message, meta) => write("info", scope, message, meta),
    warn: (message, meta) => write("warn", scope, message, meta),
    error: (message, meta) => write("error", scope, message, meta),
  };
}
