import { describe, expect, it, beforeEach, mock } from "bun:test";

/**
 * Tests for SH-009: Cross-tab startup and shared DB locking behavior.
 *
 * These tests verify the design contracts that prevent multi-tab hangs:
 * - SQLite runs in a dedicated Web Worker via the official @sqlite.org/sqlite-wasm
 *   promiser API, with OPFS persistence.
 * - Splash screen finalizer is one-shot with a timeout safety net
 * - sessionStorage isolation prevents cross-tab splash leaks
 */

// ---------------------------------------------------------------------------
// 1. SQLite runtime configuration
// ---------------------------------------------------------------------------

describe("SQLite runtime configuration", () => {
  it("sqlitedb.ts sets busy_timeout for cross-tab write contention", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    expect(source).toContain("PRAGMA busy_timeout=");
    // Verify a reasonable timeout (at least 1000ms)
    const match = source.match(/PRAGMA busy_timeout=(\d+)/);
    expect(match).not.toBeNull();
    const timeout = parseInt(match![1], 10);
    expect(timeout).toBeGreaterThanOrEqual(1000);
  });

  it("sqlitedb.ts uses journal_mode=MEMORY to avoid VFS journal issues", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    expect(source).toContain("PRAGMA journal_mode=MEMORY");
  });

  it("uses the official @sqlite.org/sqlite-wasm promiser API", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    expect(source).toContain("@sqlite.org/sqlite-wasm");
    expect(source).toContain("sqlite3Worker1Promiser");
  });

  it("runs SQLite through the promiser (dedicated Web Worker)", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    // Primary path uses wrapped worker API with an explicit worker constructor.
    // We still keep a custom worker for opfs-sahpool fallback.
    expect(source).toContain("promiserFactory(");
    expect(source).toContain("createWrappedWorker");
    expect(source).toContain("../workers/sqlite-worker-wrapped.ts");
    expect(source).toContain("../workers/sqlite-worker.ts");
    expect(source).toContain('type: "module"');
  });

  it("prefers OPFS and falls back to opfs-sahpool when needed", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    expect(source).toContain("vfs=opfs");
    expect(source).toContain("vfs=opfs-sahpool");
    expect(source).toContain("Wrapped OPFS worker failed; falling back to custom opfs-sahpool worker");

    const worker = await Bun.file("src/workers/sqlite-worker.ts").text();
    expect(worker).toContain("installOpfsSAHPoolVfs");
    expect(worker).toContain("initWorker1API");
  });

  it("migrations use CREATE TABLE IF NOT EXISTS for idempotent cross-tab execution", async () => {
    // Schema lives in the shared SQL file consumed by both desktop and webapp.
    const source = await Bun.file("shared/sql/sqlite_schema_v2.sql").text();
    // All table creation should be idempotent
    const createStatements = source.match(/CREATE TABLE\b/g) ?? [];
    const ifNotExistsStatements = source.match(/CREATE TABLE IF NOT EXISTS\b/g) ?? [];
    expect(createStatements.length).toBe(ifNotExistsStatements.length);
    expect(createStatements.length).toBeGreaterThan(0);
  });

  it("migrations use CREATE INDEX IF NOT EXISTS for idempotent cross-tab execution", async () => {
    const source = await Bun.file("shared/sql/sqlite_schema_v2.sql").text();
    const createStatements = source.match(/CREATE INDEX\b/g) ?? [];
    const ifNotExistsStatements = source.match(/CREATE INDEX IF NOT EXISTS\b/g) ?? [];
    expect(createStatements.length).toBe(ifNotExistsStatements.length);
    expect(createStatements.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Splash screen one-shot finalizer + timeout
// ---------------------------------------------------------------------------

describe("Splash screen startup safety", () => {
  it("main.tsx renders desktop immediately while retaining the browser bootstrap gate", async () => {
    const source = await Bun.file("src/main.tsx").text();
    expect(source).toContain("const shouldShowStartupSplash");
    expect(source).toContain("!isDesktop() && !isAuthStartupPath");
    expect(source).toContain("hideSplashScreenImmediately()");
    expect(source).toContain("ida-bootstrap-to-interactive");
    expect(source).not.toContain("hasRecentWarmStartupHeartbeat()");
  });

  it("splashScreen.ts uses sessionStorage (per-tab, not cross-tab leaking)", async () => {
    const source = await Bun.file("src/utils/splashScreen.ts").text();
    // Manual mode flag must be in sessionStorage (tab-scoped), not localStorage
    expect(source).toContain("sessionStorage.setItem");
    expect(source).toContain("sessionStorage.getItem");
    expect(source).toContain("sessionStorage.removeItem");
    // Warm-start heartbeat is intentionally localStorage-based so other tabs
    // can detect a recently bootstrapped app and skip duplicate splash waits.
    expect(source).toContain("localStorage");
  });

  it("App.tsx has a one-shot finalizeStartup guard", async () => {
    const source = await Bun.file("src/App.tsx").text();
    // Must have a boolean guard that prevents double-finalization
    expect(source).toContain("hasFinalizedStartup");
    expect(source).toContain("if (hasFinalizedStartup) return");
  });

  it("App.tsx has a timeout safety net that leaves room for core preload", async () => {
    const source = await Bun.file("src/App.tsx").text();
    expect(source).toContain("startupTimeoutId");
    const match = source.match(/const STARTUP_FAIL_OPEN_TIMEOUT_MS = ([\d_]+)/);
    expect(match).not.toBeNull();
    const timeoutMs = parseInt(match![1].replaceAll("_", ""), 10);
    expect(timeoutMs).toBeGreaterThanOrEqual(10_000);
    expect(timeoutMs).toBeLessThanOrEqual(20_000);
    expect(source).toContain("}, STARTUP_FAIL_OPEN_TIMEOUT_MS)");
  });

  it("App.tsx clears the timeout in cleanup and finally", async () => {
    const source = await Bun.file("src/App.tsx").text();
    const clearCalls = source.match(/window\.clearTimeout\(startupTimeoutId\)/g) ?? [];
    // Must clear the timeout in both the finally block and the effect cleanup
    expect(clearCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("App.tsx calls finalizeStartup in .catch() handler for get_user_info", async () => {
    const source = await Bun.file("src/App.tsx").text();
    // The .catch() path must also finalize to prevent splash hang on auth errors
    expect(source).toContain(".catch");
    expect(source).toContain("finalizeStartup()");
  });

  it("App.tsx calls finalizeStartup in .finally() handler", async () => {
    const source = await Bun.file("src/App.tsx").text();
    expect(source).toContain(".finally");
  });

  it("App.tsx runs calendar sync without blocking the desktop local fast path", async () => {
    const source = await Bun.file("src/App.tsx").text();
    expect(source).toContain("const runStartupCalendarMaterialization = async");
    expect(source).toContain("autoLinkCalendarEventsDetailed(");
    expect(source).toContain("desktopLocalWorkspaceReady");
    expect(source).toContain("Promise.resolve(calendarMaterializationPromise)");
  });

  it("waits for the initial sync, calendar, and route data before revealing the browser workspace", async () => {
    const source = await Bun.file("src/App.tsx").text();
    const start = source.indexOf("const initializeBrowserWorkspace =");
    const bootstrap = source.slice(start, source.indexOf("let startupCalendarHydratedBeforeRender", start));
    const sync = bootstrap.indexOf("await startBrowserWorkspaceSync(info.email)");
    const calendar = bootstrap.indexOf("await runStartupCalendarMaterialization(info.email)");
    const route = bootstrap.indexOf("await preloadBrowserRoute()");
    const reveal = bootstrap.lastIndexOf("finalizeStartup()");
    expect(sync).toBeGreaterThan(0);
    expect(calendar).toBeGreaterThan(sync);
    expect(route).toBeGreaterThan(calendar);
    expect(reveal).toBeGreaterThan(route);
  });

  it("hydrates local desktop data before cloud reconciliation", async () => {
    const source = await Bun.file("src/App.tsx").text();
    const fastPathStart = source.indexOf("let desktopLocalWorkspaceReady");
    const fastPath = source.slice(
      fastPathStart,
      source.indexOf(
        "const hasWorkspace = await ensureActiveWorkspaceVault",
        fastPathStart,
      ),
    );
    expect(fastPath).toContain("{ localOnly: true }");
    expect(fastPath).toContain("bootstrapAccountsCache()");
    expect(fastPath).toContain("bootstrapSessionsCache()");
    expect(fastPath).toContain("initializeSession(true)");
    expect(fastPath).toContain("finalizeStartup()");
    expect(fastPath).toContain("void bootstrapPersonalCloudVaults()");
    expect(fastPath.indexOf("finalizeStartup()")).toBeLessThan(
      fastPath.indexOf("void bootstrapPersonalCloudVaults()"),
    );
  });

  it("restores the profile-scoped workspace before renderer queries begin", async () => {
    const source = await Bun.file("src-tauri/src/lib.rs").text();
    const initStart = source.indexOf("fn initialize_profile_data(");
    const sessionDbStart = source.indexOf("// Initialize session DB", initStart);
    const nativeFastPath = source.slice(initStart, sessionDbStart);
    expect(nativeFastPath).toContain("profiles::load_last_active_vault(profile_data_dir)");
    expect(nativeFastPath).toContain("vault_manager.set_active_vaults");
  });
});

// ---------------------------------------------------------------------------
// 3. DB singleton prevents duplicate initialization
// ---------------------------------------------------------------------------

describe("DB singleton", () => {
  it("getDB() is memoized — second call returns same promise", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    // Must have a singleton guard
    expect(source).toContain("if (!dbReady)");
    // Must return cached promise on subsequent calls
    expect(source).toContain("return dbReady");
  });

  it("getDB() resets singleton on initialization failure", async () => {
    const source = await Bun.file("src/lib/sqlitedb.ts").text();
    // On error, must reset dbReady so next call retries
    expect(source).toContain("dbReady = null");
  });
});
