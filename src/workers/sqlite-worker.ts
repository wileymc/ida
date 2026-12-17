/**
 * Custom SQLite worker: install `opfs-sahpool` VFS, then expose the
 * library's standard Worker #1 message API.
 *
 * Why: the "opfs" VFS that ships as the default requires cross-origin
 * isolation (SharedArrayBuffer + Atomics) and silently falls back to
 * `:localStorage:` otherwise. The `opfs-sahpool` VFS uses synchronous
 * `FileSystemSyncAccessHandle` operations inside the worker and does NOT
 * need COOP/COEP, so it works reliably in dev, preview, and prod without
 * demanding cross-origin isolation headers on every deploy surface.
 *
 * Flow:
 *   1. `sqlite3InitModule()` loads the wasm into this worker.
 *   2. `installOpfsSAHPoolVfs()` registers a new VFS (default name:
 *      "opfs-sahpool") and creates its metadata dir in OPFS.
 *   3. `sqlite3.initWorker1API()` turns this worker into a full Worker #1
 *      dispatcher so the main thread's promiser can talk to it normally.
 *
 * The main-thread code opens its database with
 * `filename: "file:ida.sqlite3?vfs=opfs-sahpool"` to land on the new VFS.
 */

import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

type MaybeWithInstall = {
  installOpfsSAHPoolVfs?: (options?: {
    name?: string;
    directory?: string;
    initialCapacity?: number;
    clearOnInit?: boolean;
    forceReinitIfPreviouslyFailed?: boolean;
  }) => Promise<unknown>;
  initWorker1API: () => void;
};

(async () => {
  try {
    const sqlite3 = (await sqlite3InitModule()) as unknown as MaybeWithInstall;

    if (typeof sqlite3.installOpfsSAHPoolVfs === "function") {
      try {
        await sqlite3.installOpfsSAHPoolVfs({
          // Keep VFS name explicit so open(...?vfs=opfs-sahpool) always matches.
          name: "opfs-sahpool",
          // Keep the metadata directory stable so a repeat open returns
          // the same files. Anything under this dir is owned by the VFS.
          directory: ".ida-opfs-sahpool",
          // Small up-front pool; grows as needed. Each entry opens a real
          // file + sync handle, so don't pre-allocate hundreds.
          initialCapacity: 8,
          // Avoid destructive/locking reset behavior on worker startup when
          // another context may already hold access handles.
          clearOnInit: false,
          forceReinitIfPreviouslyFailed: false,
        });
      } catch (err) {
        console.warn(
          "[sqlite-worker] opfs-sahpool install failed — continuing with default VFSes only.",
          err,
        );
      }
    }

    sqlite3.initWorker1API();
  } catch (err) {
    // Surface init failures on the worker's error channel so the main
    // thread sees them instead of a silent hang.
    console.error("[sqlite-worker] init failed:", err);
    throw err;
  }
})();
