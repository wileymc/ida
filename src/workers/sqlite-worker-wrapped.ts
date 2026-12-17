import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

(async () => {
  try {
    const sqlite3 = await sqlite3InitModule();
    sqlite3.initWorker1API();
  } catch (err) {
    // Surface worker init failures so the wrapped promiser can reject cleanly.
    console.error("[sqlite-worker-wrapped] init failed:", err);
    throw err;
  }
})();
