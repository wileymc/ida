/**
 * Official sqlite-wasm storage layer for the Ida webapp.
 *
 * Uses `@sqlite.org/sqlite-wasm` with OPFS persistence, driven via
 * `sqlite3Worker1Promiser` so all database work happens on a dedicated
 * Web Worker and never blocks the main UI thread.
 *
 * Public API is a drop-in replacement for the prior wa-sqlite module so
 * existing callers (`syncEngine`, `entityRegistry`, hooks) don't change.
 */

import type { SearchResult } from "../types";
import { hasSessionNoteContent } from "../utils/sessionNoteContent";
import * as sqliteWasm from "@sqlite.org/sqlite-wasm";
import { buildInsertBatches, buildSyncBatch } from "./sqliteSyncBatch";

// Shared SQLite schema — single source of truth for desktop (rusqlite) and webapp.
// Keep this in lockstep with src-tauri/src/sessions.rs's SCHEMA_V2 include.
import searchAccountPeopleSql from "../../shared/sql/search_account_people.sql?raw";
import applyAccountMergeSql from "../../shared/sql/apply_account_merge.sql?raw";
import sharedSchemaV2 from "../../shared/sql/sqlite_schema_v2.sql?raw";

// ---------------------------------------------------------------------------
// Store entity types  (mirror the Cloud* Rust types from ida-shared)
// ---------------------------------------------------------------------------

export interface LocalSession {
  id: string;
  account_id: string | null;
  vault_id: string | null;
  owner_email: string | null;
  title: string | null;
  slug: string | null;
  created_at: number;
  ended_at: number | null;
  total_duration: number | null;
  metadata: string | null;
  calendar_event_id: string | null;
  calendar_event_status: string | null;
  calendar_event_summary: string | null;
  calendar_event_start: string | null;
  calendar_event_end: string | null;
  meeting_class: "internal" | "partner" | "external" | null;
  updated_at: number;
}

export interface LocalAccount {
  id: string;
  slug: string | null;
  name: string;
  domain: string | null;
  industry: string | null;
  stage: string | null;
  disqualified_reason: string | null;
  estimated_deal_size: number | null;
  priority: string | null;
  people_overrides: string | null;
  custom_properties: string | null;
  assignees: string[];
  vault_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface LocalVault {
  vault_id: string;
  name: string;
  slug: string | null;
  logo_url: string | null;
  fiscal_year_config: {
    enabled: boolean;
    start_month: number;
    start_day: number;
  } | null;
  account_stages: unknown | null;
  calendar_domain_rules: unknown | null;
  owner_email: string;
  org_id: string | null;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

export interface LocalTranscription {
  id: string;
  session_id: string;
  speaker: string;
  content: string;
  timestamp: number;
}

// Session notes: stored in the `session_notes` table. Per the v2 schema this
// table is session-scoped and has NO account_id column. Account notes live in
// their own `account_notes` table (see LocalAccountNote).
export interface LocalSessionNote {
  id: string;
  session_id: string | null;
  title: string | null;
  content: string;
  crdt_state: string | null;
  created_at: number;
  updated_at: number;
}

export interface LocalAccountNote {
  id: string;
  account_id: string;
  title: string | null;
  content: string;
  crdt_state: string | null;
  created_at: number;
  updated_at: number;
}

export interface LocalRecommendation {
  id: string;
  session_id: string;
  text: string;
  sources: { title: string; heading: string; url?: string; score: number }[];
  timestamp: number;
}

export interface LocalTalkTrack {
  id: string;
  title: string;
  content: string;
  icon: string | null;
  sort_order: number;
  vault_id: string | null;
  crdt_state: string | null;
  created_at: number;
  updated_at: number;
}

export interface LocalPinnedResource {
  id: string;
  session_id: string | null;
  account_id: string | null;
  resource_type: string;
  title: string;
  content: string;
  url: string | null;
  timestamp: number;
  updated_at: number;
}

export interface LocalAccountTask {
  id: string;
  /** Explicit workspace scope; missing legacy rows are never globally visible. */
  vault_id: string | null;
  /** Null for accountless ("inbox") tasks not yet assigned to any account. */
  account_id: string | null;
  title: string;
  details: string | null;
  due_date: string | null;
  status: string;
  completed: number; // 0 or 1 (SQLite boolean)
  assignees: string[];
  crdt_state: string | null;
  created_at: number;
  updated_at: number;
}

export interface LocalAccountComment {
  id: string;
  account_id: string;
  parent_id: string | null;
  author_email: string | null;
  content: string;
  created_at: number;
  updated_at: number;
}

export interface LocalAccountStageTransition {
  id: string;
  account_id: string;
  from_stage: string | null;
  to_stage: string | null;
  transitioned_at: number;
}

export interface LocalPerson {
  id: string;
  vault_id: string;
  canonical_email: string;
  person_identity?: string | null;
  name: string | null;
  title: string | null;
  is_internal: number; // 0 or 1 (SQLite boolean)
  internal_user_email: string | null;
  created_at: number;
  updated_at: number;
  deleted: number;
}

export interface LocalAccountPerson {
  id: string;
  vault_id: string;
  account_id: string;
  person_id: string;
  override_role: string | null;
  created_at: number;
  updated_at: number;
  deleted: number;
}

export interface LocalSessionPerson {
  id: string;
  vault_id: string;
  session_id: string;
  person_id: string;
  response_status: string | null;
  is_self: number;
  attendees_omitted: number;
  source_event_id: string | null;
  created_at: number;
  updated_at: number;
  deleted: number;
}

export interface SyncMeta {
  /** Entity type name, e.g. "sessions" */
  entity: string;
  last_sync_at: number;
  /** Opaque server cursor for delta sync */
  cursor: string | null;
}

/** A queued mutation that should be sent to the server when online. */
export interface QueuedMutation {
  /** Auto-incremented key */
  id?: number;
  /** JSON-serialized SyncMessage */
  payload: string;
  /** Timestamp when the mutation was created */
  created_at: number;
  /** Normalized auth identity that owns this queued write. */
  owner_context: string | null;
}

export interface SqliteHealthReport {
  ok: boolean;
  sqliteVersion: string;
  persistent: boolean;
  vfs: string;
  journalMode: string;
  mainFilename: string;
  quickCheck: string;
  writeReadOk: boolean;
  healthcheckRowCount: number;
  marker: string;
  checkedAt: number;
  /** True iff every expected entity table from the shared schema exists. */
  schemaOk: boolean;
  /** Names of expected entity tables missing from the live DB (empty when ok). */
  missingTables: string[];
  /** Per-table row counts for every expected entity table that exists. */
  entityTableRowCounts: Record<string, number>;
  /** True iff a real insert/select/delete round-trip against `accounts` succeeded. */
  entityRoundTripOk: boolean;
  /** Error from the entity round-trip, if any. */
  entityRoundTripError: string | null;
  /** Cross-origin isolation state (required by the OPFS VFS). */
  crossOriginIsolated: boolean;
  /** Whether SharedArrayBuffer is available (required by the OPFS VFS). */
  hasSharedArrayBuffer: boolean;
}

// ---------------------------------------------------------------------------
// Store name constants
// ---------------------------------------------------------------------------

export const STORE_SESSIONS = "sessions" as const;
export const STORE_ACCOUNTS = "accounts" as const;
export const STORE_VAULTS = "vaults" as const;
export const STORE_TRANSCRIPTIONS = "transcriptions" as const;
export const STORE_SESSION_NOTES = "session_notes" as const;
export const STORE_ACCOUNT_NOTES = "account_notes" as const;
export const STORE_RECOMMENDATIONS = "recommendations" as const;
export const STORE_TALK_TRACKS = "talk_tracks" as const;
export const STORE_PINNED_RESOURCES = "pinned_resources" as const;
export const STORE_ACCOUNT_TASKS = "account_tasks" as const;
export const STORE_ACCOUNT_STAGE_TRANSITIONS = "account_stage_transitions" as const;
export const STORE_ACCOUNT_COMMENTS = "account_comments" as const;
export const STORE_SYNC_META = "sync_meta" as const;
export const STORE_MUTATION_QUEUE = "mutation_queue" as const;
export const STORE_PEOPLE = "people" as const;
export const STORE_ACCOUNT_PEOPLE = "account_people" as const;
export const STORE_SESSION_PEOPLE = "session_people" as const;

export type StoreName =
  | typeof STORE_SESSIONS
  | typeof STORE_ACCOUNTS
  | typeof STORE_VAULTS
  | typeof STORE_TRANSCRIPTIONS
  | typeof STORE_SESSION_NOTES
  | typeof STORE_ACCOUNT_NOTES
  | typeof STORE_RECOMMENDATIONS
  | typeof STORE_TALK_TRACKS
  | typeof STORE_PINNED_RESOURCES
  | typeof STORE_ACCOUNT_TASKS
  | typeof STORE_ACCOUNT_STAGE_TRANSITIONS
  | typeof STORE_ACCOUNT_COMMENTS
  | typeof STORE_SYNC_META
  | typeof STORE_MUTATION_QUEUE
  | typeof STORE_PEOPLE
  | typeof STORE_ACCOUNT_PEOPLE
  | typeof STORE_SESSION_PEOPLE;

/** Map from store name to its record type */
export interface StoreTypes {
  sessions: LocalSession;
  accounts: LocalAccount;
  vaults: LocalVault;
  transcriptions: LocalTranscription;
  session_notes: LocalSessionNote;
  account_notes: LocalAccountNote;
  recommendations: LocalRecommendation;
  talk_tracks: LocalTalkTrack;
  pinned_resources: LocalPinnedResource;
  account_tasks: LocalAccountTask;
  account_stage_transitions: LocalAccountStageTransition;
  account_comments: LocalAccountComment;
  sync_meta: SyncMeta;
  mutation_queue: QueuedMutation;
  people: LocalPerson;
  account_people: LocalAccountPerson;
  session_people: LocalSessionPerson;
}

// ---------------------------------------------------------------------------
// Worker + promiser singleton
// ---------------------------------------------------------------------------

type SqlValue = string | number | null | bigint | Uint8Array;
type BindParams = readonly (string | number | null)[];

// We resolve the wrapped worker promiser lazily so non-browser test runtimes
// can still import this module without requiring browser worker globals.
interface PromiserConfig {
  worker?: Worker | (() => Worker);
  onready?: (promiser: unknown) => void | Promise<void>;
  onunhandled?: (event: MessageEvent) => void;
  debug?: (...args: unknown[]) => void;
  onerror?: (...args: unknown[]) => void;
}

type PromiserResult = {
  result?: {
    dbId?: string;
    persistent?: boolean;
    vfs?: string;
    filename?: string;
    version?: { libVersion?: string };
  };
};

type OpenResultPayload = {
  dbId: string;
  persistent: boolean;
  vfs: string;
  filename: string;
};

type Promiser = {
  (message: unknown): Promise<PromiserResult>;
  (messageType: unknown, messageArgs?: unknown): Promise<PromiserResult>;
};

type WorkerPromiserFactory = (config?: PromiserConfig) => Promise<Promiser>;

function getWrappedPromiserFactory(): WorkerPromiserFactory {
  const sqlite3Worker1Promiser = (sqliteWasm as unknown as {
    sqlite3Worker1Promiser?: unknown;
  }).sqlite3Worker1Promiser;

  if (typeof sqlite3Worker1Promiser !== "function") {
    throw new Error("[sqlitedb] sqlite3Worker1Promiser export unavailable in this runtime");
  }

  const maybeV2 = (sqlite3Worker1Promiser as { v2?: unknown }).v2;
  if (typeof maybeV2 === "function") {
    return maybeV2 as WorkerPromiserFactory;
  }

  return sqlite3Worker1Promiser as WorkerPromiserFactory;
}
interface DbHandle {
  promiser: Promiser;
  dbId: string;
  persistent: boolean;
  vfs: string;
}

async function closeHandle(handle: DbHandle, unlink: boolean): Promise<void> {
  await handle.promiser({
    type: "close",
    dbId: handle.dbId,
    args: { unlink },
  });
}

// Primary persistent path: official OPFS VFS used by wrapped Worker #1.
const OPFS_DB_FILENAME = "file:ida.sqlite3?vfs=opfs";
// Secondary persistent path: SAH pool VFS, installed by our custom worker.
const SAHPOOL_DB_FILENAME = "file:ida.sqlite3?vfs=opfs-sahpool";
// Last-resort fallback for environments without OPFS at all (e.g. private
// mode in Safari prior to OPFS support). Non-persistent.
const FALLBACK_DB_FILENAME = ":localStorage:";

// VFS names that are backed by OPFS and therefore persistent.
// The sqlite-wasm Worker #1 API only checks for the built-in "opfs" VFS when
// setting result.persistent; the "opfs-sahpool" VFS is equally persistent but
// the library doesn't recognise it.  We check the VFS name ourselves.
const PERSISTENT_VFS_NAMES = new Set(["opfs", "opfs-sahpool"]);

let dbReady: Promise<DbHandle> | null = null;
let activeHandle: DbHandle | null = null;
let dbResetInFlight: Promise<void> | null = null;

const SQLITE_PROMISER_INIT_TIMEOUT_MS = 12_000;
const SQLITE_OPEN_TIMEOUT_MS = 12_000;
const SQLITE_EXEC_TIMEOUT_MS = 15_000;
const SQLITE_MIGRATION_TIMEOUT_MS = 45_000;

// Worker selection policy:
// - Default to wrapped OPFS worker when runtime can support it.
// - Allow explicit opt-out with VITE_SQLITE_USE_WRAPPED_OPFS=0|false.
// - Allow explicit opt-in with VITE_SQLITE_USE_WRAPPED_OPFS=1|true.
const SQLITE_WRAPPED_OPFS_ENV = String(
  import.meta.env.VITE_SQLITE_USE_WRAPPED_OPFS ?? "",
).toLowerCase();
const FORCE_ENABLE_WRAPPED_OPFS_WORKER =
  SQLITE_WRAPPED_OPFS_ENV === "1" || SQLITE_WRAPPED_OPFS_ENV === "true";
const FORCE_DISABLE_WRAPPED_OPFS_WORKER =
  SQLITE_WRAPPED_OPFS_ENV === "0" || SQLITE_WRAPPED_OPFS_ENV === "false";

// ---------------------------------------------------------------------------
// Init-stage tracking for diagnostics when openDatabase is stuck
// ---------------------------------------------------------------------------

export type SqliteInitStage =
  | "not-started"
  | "spawning-wrapped-worker"
  | "spawning-sahpool-worker"
  | "reading-worker-config"
  | "opening-opfs"
  | "opening-sahpool"
  | "opening-localstorage-fallback"
  | "setting-pragmas"
  | "running-migrations"
  | "recovering-schema"
  | "ready"
  | "failed";

let initStage: SqliteInitStage = "not-started";
let initStageAt = Date.now();
let initStageError: string | null = null;
let initStartedAt: number | null = null;
let migrationSubStage: string | null = null;
let migrationSubStageAt: number | null = null;

function setInitStage(stage: SqliteInitStage, error?: unknown): void {
  initStage = stage;
  initStageAt = Date.now();
  if (error !== undefined) {
    initStageError = error instanceof Error ? error.message : String(error);
  }
  if (stage !== "running-migrations" && stage !== "recovering-schema") {
    migrationSubStage = null;
    migrationSubStageAt = null;
  }
}

function setMigrationSubStage(label: string): void {
  migrationSubStage = label;
  migrationSubStageAt = Date.now();
}

/**
 * Synchronous snapshot of the SQLite init pipeline. Safe to call even when
 * `openDatabase()` is still pending; used by the health check so a timeout
 * reports *where* we're stuck instead of a generic message.
 */
export function probeSqliteInit(): {
  stage: SqliteInitStage;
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
} {
  const now = Date.now();
  return {
    stage: initStage,
    stageAgeMs: now - initStageAt,
    totalElapsedMs: initStartedAt !== null ? now - initStartedAt : null,
    error: initStageError,
    handleReady: activeHandle !== null,
    handleVfs: activeHandle?.vfs ?? null,
    handlePersistent: activeHandle?.persistent ?? null,
    crossOriginIsolated:
      typeof self !== "undefined"
        ? Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated)
        : false,
    hasSharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
    migrationSubStage,
    migrationSubStageAgeMs:
      migrationSubStageAt !== null ? now - migrationSubStageAt : null,
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`[sqlitedb] Timed out after ${timeoutMs}ms: ${label}`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  });
}

function sqlPreview(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 100);
}

function requireOpenResult(response: PromiserResult, label: string): OpenResultPayload {
  const result = response.result;
  if (!result?.dbId || !result.vfs || !result.filename) {
    throw new Error(`[sqlitedb] Invalid open response for ${label}`);
  }

  const vfs = String(result.vfs);
  return {
    dbId: result.dbId,
    persistent: Boolean(result.persistent) || PERSISTENT_VFS_NAMES.has(vfs),
    vfs,
    filename: String(result.filename),
  };
}

function createWrappedWorker(): Worker {
  return new Worker(
    new URL("../workers/sqlite-worker-wrapped.ts", import.meta.url),
    {
      type: "module",
      name: "ida-sqlite-wrapped",
    },
  );
}

function createSahpoolWorker(): Worker {
  return new Worker(new URL("../workers/sqlite-worker.ts", import.meta.url), {
    type: "module",
    name: "ida-sqlite",
  });
}

function getSqliteRuntimeCapabilities(): {
  crossOriginIsolated: boolean;
  hasSharedArrayBuffer: boolean;
  hasAtomics: boolean;
} {
  return {
    crossOriginIsolated:
      typeof self !== "undefined"
        ? Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated)
        : false,
    hasSharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
    hasAtomics: typeof Atomics !== "undefined",
  };
}

async function openDatabase(): Promise<DbHandle> {
  const promiserFactory = getWrappedPromiserFactory();
  const runtimeCaps = getSqliteRuntimeCapabilities();
  initStartedAt = Date.now();
  setInitStage("spawning-wrapped-worker");

  let promiser: Promiser;
  let usingWrappedWorker =
    !FORCE_DISABLE_WRAPPED_OPFS_WORKER &&
    runtimeCaps.crossOriginIsolated &&
    runtimeCaps.hasSharedArrayBuffer &&
    runtimeCaps.hasAtomics;

  if (FORCE_ENABLE_WRAPPED_OPFS_WORKER) {
    usingWrappedWorker =
      runtimeCaps.crossOriginIsolated &&
      runtimeCaps.hasSharedArrayBuffer &&
      runtimeCaps.hasAtomics;
  }

  if (usingWrappedWorker) {
    try {
      promiser = await withTimeout(
        promiserFactory({ worker: createWrappedWorker }),
        SQLITE_PROMISER_INIT_TIMEOUT_MS,
        "initialize sqlite wrapped worker promiser",
      );
    } catch (wrappedInitErr) {
      console.warn(
        "[sqlitedb] Wrapped worker init failed; falling back to custom opfs-sahpool worker.",
        wrappedInitErr,
      );
      setInitStage("spawning-sahpool-worker", wrappedInitErr);
      usingWrappedWorker = false;
      promiser = await withTimeout(
        promiserFactory({ worker: createSahpoolWorker }),
        SQLITE_PROMISER_INIT_TIMEOUT_MS,
        "initialize sqlite sahpool worker promiser",
      );
    }
  } else {
    if (FORCE_DISABLE_WRAPPED_OPFS_WORKER) {
      console.info(
        "[sqlitedb] Wrapped OPFS worker disabled via env; using sahpool worker.",
      );
    } else {
      console.info(
        "[sqlitedb] Skipping wrapped OPFS worker; runtime lacks cross-origin isolation for SharedArrayBuffer/Atomics.",
        runtimeCaps,
      );
    }
    setInitStage("spawning-sahpool-worker");
    promiser = await withTimeout(
      promiserFactory({ worker: createSahpoolWorker }),
      SQLITE_PROMISER_INIT_TIMEOUT_MS,
      "initialize sqlite sahpool worker promiser",
    );
  }

  let openResult: PromiserResult;
  let openedFilename = usingWrappedWorker ? OPFS_DB_FILENAME : SAHPOOL_DB_FILENAME;
  try {
    if (usingWrappedWorker) {
      setInitStage("reading-worker-config");
      await withTimeout(
        promiser("config-get", {}),
        SQLITE_OPEN_TIMEOUT_MS,
        "read sqlite worker config",
      );
    }

    setInitStage(usingWrappedWorker ? "opening-opfs" : "opening-sahpool");
    openResult = await withTimeout(
      promiser("open", { filename: openedFilename }),
      SQLITE_OPEN_TIMEOUT_MS,
      `open database (${openedFilename})`,
    );
  } catch (opfsErr) {
    if (usingWrappedWorker) {
      console.warn(
        "[sqlitedb] Wrapped OPFS worker failed; falling back to custom opfs-sahpool worker.",
        {
          ...runtimeCaps,
          error: opfsErr,
        },
      );
    } else {
      console.warn(
        "[sqlitedb] SAH pool open failed on primary attempt; trying additional fallbacks.",
        {
          ...runtimeCaps,
          error: opfsErr,
        },
      );
    }

    if (usingWrappedWorker) {
      setInitStage("spawning-sahpool-worker", opfsErr);
      promiser = await withTimeout(
        promiserFactory({ worker: createSahpoolWorker }),
        SQLITE_PROMISER_INIT_TIMEOUT_MS,
        "initialize sqlite sahpool worker promiser",
      );
    }

    usingWrappedWorker = false;
    openedFilename = SAHPOOL_DB_FILENAME;
    try {
      setInitStage("opening-sahpool");
      openResult = await withTimeout(
        promiser("open", { filename: openedFilename }),
        SQLITE_OPEN_TIMEOUT_MS,
        `open database (${openedFilename})`,
      );
    } catch (sahpoolErr) {
      // If sahpool cannot acquire sync handles (common when another context
      // already holds them), try built-in OPFS before giving up persistence.
      if (
        runtimeCaps.crossOriginIsolated &&
        runtimeCaps.hasSharedArrayBuffer &&
        runtimeCaps.hasAtomics
      ) {
        try {
          openedFilename = OPFS_DB_FILENAME;
          setInitStage("opening-opfs", sahpoolErr);
          openResult = await withTimeout(
            promiser("open", { filename: openedFilename }),
            SQLITE_OPEN_TIMEOUT_MS,
            `open database (${openedFilename})`,
          );
        } catch (opfsFallbackErr) {
          console.warn(
            "[sqlitedb] SAH pool + OPFS fallback failed; using non-persistent :localStorage:.",
            {
              ...runtimeCaps,
              sahpoolError: sahpoolErr,
              opfsError: opfsFallbackErr,
            },
          );
          openedFilename = FALLBACK_DB_FILENAME;
          setInitStage("opening-localstorage-fallback", opfsFallbackErr);
          openResult = await withTimeout(
            promiser("open", { filename: openedFilename }),
            SQLITE_OPEN_TIMEOUT_MS,
            `open database (${openedFilename})`,
          );
        }
      } else {
        console.warn(
          "[sqlitedb] SAH pool open failed; falling back to non-persistent :localStorage:.",
          {
            ...runtimeCaps,
            error: sahpoolErr,
          },
        );
        openedFilename = FALLBACK_DB_FILENAME;
        setInitStage("opening-localstorage-fallback", sahpoolErr);
        openResult = await withTimeout(
          promiser("open", { filename: openedFilename }),
          SQLITE_OPEN_TIMEOUT_MS,
          `open database (${openedFilename})`,
        );
      }
    }
  }

  const reportedVfs = String(openResult?.result?.vfs ?? "");
  const isPersistent =
    Boolean(openResult?.result?.persistent) || PERSISTENT_VFS_NAMES.has(reportedVfs);

  if (!isPersistent && openedFilename !== FALLBACK_DB_FILENAME) {
    console.warn(
      "[sqlitedb] Persistent SQLite unavailable; falling back to non-persistent :localStorage:.",
      {
        ...runtimeCaps,
        openedFilename,
        reportedFilename: openResult?.result?.filename,
        reportedVfs,
        usingWrappedWorker,
        wrappedWorkerEnabled: !FORCE_DISABLE_WRAPPED_OPFS_WORKER,
      },
    );
    openedFilename = FALLBACK_DB_FILENAME;
    setInitStage("opening-localstorage-fallback");
    openResult = await withTimeout(
      promiser("open", { filename: openedFilename }),
      SQLITE_OPEN_TIMEOUT_MS,
      `open database (${openedFilename})`,
    );
  }

  const { dbId, persistent, vfs } = requireOpenResult(
    openResult,
    openedFilename,
  );

  let handle: DbHandle = { promiser, dbId, persistent, vfs };

  setInitStage("setting-pragmas");
  // Pragmas: reasonable defaults for OPFS-backed SQLite.
  await execSQL(handle, "PRAGMA journal_mode=MEMORY;");
  await execSQL(handle, "PRAGMA busy_timeout=2000;");
  // FK enforcement is disabled on the webapp cache: the server is authoritative
  // and sync deltas legitimately arrive out of order (e.g. an account_comment
  // can arrive before its parent account row). Referential integrity is
  // guaranteed server-side; enforcing it on the client just drops valid data.
  await execSQL(handle, "PRAGMA foreign_keys=OFF;");

  setInitStage("running-migrations");
  try {
    await runMigrations(handle);
  } catch (migrationErr) {
    // Recovery path: if a persisted DB has become incompatible due to local
    // schema/index drift, wipe and recreate it so bootstrap can continue and
    // cloud sync can repopulate data.
    if (handle.persistent && openedFilename !== FALLBACK_DB_FILENAME) {
      setInitStage("recovering-schema", migrationErr);
      console.warn(
        "[sqlitedb] Migration failed on persisted DB; recreating local database.",
        migrationErr,
      );

      try {
        await closeHandle(handle, true);
      } catch (closeErr) {
        console.warn("[sqlitedb] Failed to close/unlink corrupted DB before recovery.", closeErr);
      }

      const reopened = await withTimeout(
        promiser("open", { filename: openedFilename }),
        SQLITE_OPEN_TIMEOUT_MS,
        `reopen database after recovery (${openedFilename})`,
      );
      const reopenedResult = requireOpenResult(
        reopened,
        `reopen database after recovery (${openedFilename})`,
      );
      handle = {
        promiser,
        dbId: reopenedResult.dbId,
        persistent: reopenedResult.persistent,
        vfs: String(reopenedResult.vfs ?? vfs),
      };

      await execSQL(handle, "PRAGMA journal_mode=MEMORY;");
      await execSQL(handle, "PRAGMA busy_timeout=2000;");
      await execSQL(handle, "PRAGMA foreign_keys=OFF;");
      await runMigrations(handle);
    } else {
      setInitStage("failed", migrationErr);
      throw migrationErr;
    }
  }

  activeHandle = handle;
  setInitStage("ready");
  return handle;
}

function getDB(): Promise<DbHandle> {
  const waitForReset = dbResetInFlight ?? Promise.resolve();
  return waitForReset.then(() => {
    if (!dbReady) {
      dbReady = openDatabase().catch((err) => {
        setInitStage("failed", err);
        dbReady = null;
        activeHandle = null;
        throw err;
      });
    }
    return dbReady;
  });
}

export async function ensureReady(): Promise<void> {
  await getDB();
}

/**
 * Expected entity tables from the shared SQLite schema (sqlite_schema_v2.sql).
 * Kept in sync with STORE_* constants plus the extra tables the schema defines.
 */
const EXPECTED_ENTITY_TABLES: readonly string[] = [
  "sync_meta",
  "mutation_queue",
  "vaults",
  "accounts",
  "account_notes",
  "account_comments",
  "account_tasks",
  "account_stage_transitions",
  "sessions",
  "session_notes",
  "transcriptions",
  "recommendations",
  "talk_tracks",
  "pinned_resources",
  "people",
  "account_people",
  "session_people",
] as const;

/**
 * Returns a runtime health report proving sqlite-wasm can open/read/write
 * in the current browser context.
 *
 * Verifies:
 *   1. The wasm runtime is alive (version, journal mode, database_list).
 *   2. `PRAGMA quick_check` passes.
 *   3. The shared schema is fully applied (every expected entity table exists).
 *   4. A write/read round-trip on the internal healthcheck table works.
 *   5. A real insert/select/delete round-trip on the `accounts` entity table
 *      works end-to-end — i.e. the wasm layer can actually persist vault data.
 */
export async function getSqliteHealthReport(): Promise<SqliteHealthReport> {
  const handle = await getDB();
  const checkedAt = Date.now();
  const marker = `hc-${checkedAt}-${Math.random().toString(36).slice(2, 8)}`;

  const versionRows = await query<{ version: string }>(
    "SELECT sqlite_version() AS version;",
  );
  const sqliteVersion = String(versionRows[0]?.version ?? "unknown");

  const journalRows = await query<{ journal_mode: string }>("PRAGMA journal_mode;");
  const journalMode = String(journalRows[0]?.journal_mode ?? "unknown");

  const dbRows = await query<{ name: string; file: string }>("PRAGMA database_list;");
  const mainDb = dbRows.find((row) => String(row.name) === "main");
  const mainFilename = String(mainDb?.file ?? "");

  const quickCheckRows = await query<{ quick_check: string }>("PRAGMA quick_check;");
  const quickCheck = String(quickCheckRows[0]?.quick_check ?? "unknown");

  // Internal write/read round-trip on a disposable table.
  await run(
    "CREATE TABLE IF NOT EXISTS __sqlite_healthcheck (id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL);",
  );
  await run(
    "INSERT OR REPLACE INTO __sqlite_healthcheck (id, checked_at) VALUES (?, ?);",
    [marker, checkedAt],
  );
  const writeRows = await query<{ id: string }>(
    "SELECT id FROM __sqlite_healthcheck WHERE id = ? LIMIT 1;",
    [marker],
  );
  const writeReadOk = String(writeRows[0]?.id ?? "") === marker;
  const countRows = await query<{ count: number | string }>(
    "SELECT COUNT(*) AS count FROM __sqlite_healthcheck;",
  );
  const healthcheckRowCount = Number(countRows[0]?.count ?? 0) || 0;

  // Schema verification: every expected entity table must exist and be readable.
  const existingTableRows = await query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;",
  );
  const existingTables = new Set(existingTableRows.map((r) => String(r.name)));
  const missingTables = EXPECTED_ENTITY_TABLES.filter(
    (name) => !existingTables.has(name),
  );
  const entityTableRowCounts: Record<string, number> = {};
  for (const tableName of EXPECTED_ENTITY_TABLES) {
    if (!existingTables.has(tableName)) continue;
    try {
      const rows = await query<{ c: number | string }>(
        `SELECT COUNT(*) AS c FROM ${tableName};`,
      );
      entityTableRowCounts[tableName] = Number(rows[0]?.c ?? 0) || 0;
    } catch {
      entityTableRowCounts[tableName] = -1;
    }
  }
  const schemaOk = missingTables.length === 0;

  // End-to-end round-trip on a real entity table (`accounts`) to prove the
  // wasm layer can persist vault data, not just scratch tables.
  let entityRoundTripOk = false;
  let entityRoundTripError: string | null = null;
  if (existingTables.has("accounts")) {
    const probeId = `__healthcheck_${marker}`;
    const probeVault = `__healthcheck_vault_${marker}`;
    try {
      await run(
        `INSERT OR REPLACE INTO accounts
          (id, name, vault_id, cloud_sync_version, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?);`,
        [probeId, "Healthcheck Probe", probeVault, checkedAt, checkedAt],
      );
      const probeRows = await query<{ id: string; name: string }>(
        "SELECT id, name FROM accounts WHERE id = ? LIMIT 1;",
        [probeId],
      );
      const readBack =
        String(probeRows[0]?.id ?? "") === probeId
        && String(probeRows[0]?.name ?? "") === "Healthcheck Probe";
      await run("DELETE FROM accounts WHERE id = ?;", [probeId]);
      const afterDelete = await query<{ c: number | string }>(
        "SELECT COUNT(*) AS c FROM accounts WHERE id = ?;",
        [probeId],
      );
      const deletedOk = Number(afterDelete[0]?.c ?? -1) === 0;
      entityRoundTripOk = readBack && deletedOk;
      if (!entityRoundTripOk) {
        entityRoundTripError = `readBack=${readBack}, deletedOk=${deletedOk}`;
      }
    } catch (err) {
      entityRoundTripError = err instanceof Error ? err.message : String(err);
    }
  } else {
    entityRoundTripError = "accounts table missing";
  }

  const crossOriginIsolated =
    typeof self !== "undefined"
      ? Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated)
      : false;
  const hasSharedArrayBuffer = typeof SharedArrayBuffer !== "undefined";

  return {
    ok:
      quickCheck === "ok"
      && writeReadOk
      && schemaOk
      && entityRoundTripOk,
    sqliteVersion,
    persistent: handle.persistent,
    vfs: handle.vfs,
    journalMode,
    mainFilename,
    quickCheck,
    writeReadOk,
    healthcheckRowCount,
    marker,
    checkedAt,
    schemaOk,
    missingTables,
    entityTableRowCounts,
    entityRoundTripOk,
    entityRoundTripError,
    crossOriginIsolated,
    hasSharedArrayBuffer,
  };
}

// ---------------------------------------------------------------------------
// SQL helpers (worker promiser)
// ---------------------------------------------------------------------------

function unwrapSqliteError(err: unknown, sql: string): Error {
  // The sqlite-wasm worker1 promiser rejects with the raw envelope
  // `{ type: 'error', result: { message, errorClass, ... }, ... }`
  // rather than a real Error. Convert to a proper Error so the real
  // SQLite message (e.g. "no such table: accounts") actually shows up
  // in logs instead of the opaque envelope object.
  if (err instanceof Error) return err;
  if (err && typeof err === "object") {
    const envelope = err as {
      type?: string;
      result?: { message?: string; errorClass?: string };
    };
    const message =
      envelope.result?.message
      ?? (typeof (err as { message?: string }).message === "string"
        ? (err as { message?: string }).message
        : null);
    const klass = envelope.result?.errorClass;
    const preview = sqlPreview(sql);
    const wrapped = new Error(
      `[sqlitedb] SQL error${klass ? ` (${klass})` : ""}: ${
        message ?? JSON.stringify(err)
      } | sql: ${preview}`,
    );
    (wrapped as Error & { cause?: unknown }).cause = err;
    return wrapped;
  }
  return new Error(`[sqlitedb] SQL error: ${String(err)} | sql: ${sqlPreview(sql)}`);
}

/**
 * Run an idempotent `ALTER TABLE ... ADD COLUMN ...` statement. SQLite does
 * not support `ADD COLUMN IF NOT EXISTS`, so the backfill logic here probes
 * `PRAGMA table_info(...)` first. On some worker builds that PRAGMA may
 * return results in a shape we don't recognize, leading to a false negative
 * and a `duplicate column name` error on the subsequent ALTER. To make the
 * backfill bulletproof, swallow that specific error — it means the column
 * is already there, which is exactly what we want.
 */
async function execAlterAddColumnIdempotent(
  handle: DbHandle,
  sql: string,
): Promise<void> {
  try {
    await execSQL(handle, sql);
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "";
    if (/duplicate column name/i.test(message)) {
      return;
    }
    throw err;
  }
}

async function execSQL(
  handle: DbHandle,
  sql: string,
  bind: BindParams = [],
  timeoutMs: number = SQLITE_EXEC_TIMEOUT_MS,
): Promise<void> {
  try {
    await withTimeout(
      handle.promiser({
        type: "exec",
        dbId: handle.dbId,
        args: {
          sql,
          bind: bind.length > 0 ? (bind as unknown as SqlValue[]) : undefined,
        },
      }),
      timeoutMs,
      `exec SQL: ${sqlPreview(sql)}`,
    );
  } catch (err) {
    throw unwrapSqliteError(err, sql);
  }
}

async function queryWithHandle<T = Record<string, unknown>>(
  handle: DbHandle,
  sql: string,
  bind: BindParams = [],
): Promise<T[]> {
  try {
    const response = (await withTimeout(
      handle.promiser({
        type: "exec",
        dbId: handle.dbId,
        args: {
          sql,
          bind: bind.length > 0 ? (bind as unknown as SqlValue[]) : undefined,
          rowMode: "object",
          // NOTE: resultRows must be passed so the worker populates it, but
          // since postMessage structured-clones the args we cannot read the
          // rows from this local array. The promiser sends the populated
          // rows back via the response envelope at `result.resultRows`.
          resultRows: [] as unknown as (
            | SqlValue[]
            | Record<string, SqlValue>
            | SqlValue
          )[],
        },
      }),
      SQLITE_EXEC_TIMEOUT_MS,
      `query SQL: ${sqlPreview(sql)}`,
    )) as PromiserResult & {
      result?: {
        resultRows?: Record<string, SqlValue>[];
      };
    };
    const rows = response?.result?.resultRows ?? [];
    return rows as unknown as T[];
  } catch (err) {
    throw unwrapSqliteError(err, sql);
  }
}

// A transaction spans several worker calls. Serialize callers so realtime and
// UI writes cannot accidentally join another caller's transaction/rollback.
let operationQueue: Promise<unknown> = Promise.resolve();
function withDbOperation<T>(operation: (handle: DbHandle) => Promise<T>): Promise<T> {
  const result = operationQueue.then(async () => operation(await getDB()));
  operationQueue = result.catch(() => undefined);
  return result;
}

async function query<T = Record<string, unknown>>(
  sql: string,
  bind: BindParams = [],
): Promise<T[]> {
  return withDbOperation((handle) => queryWithHandle<T>(handle, sql, bind));
}

async function run(sql: string, bind: BindParams = []): Promise<void> {
  await withDbOperation((handle) => execSQL(handle, sql, bind));
}

// ---------------------------------------------------------------------------
// Schema migrations
// ---------------------------------------------------------------------------

async function runMigrations(handle: DbHandle): Promise<void> {
  // Pre-schema rename: the v2 schema renamed the session-scoped `notes` table
  // to `session_notes` for parity with `account_notes`. For OPFS DBs created
  // against the old schema, rename in place BEFORE the shared schema runs so
  // the `CREATE TABLE IF NOT EXISTS session_notes` becomes a no-op instead of
  // creating an empty sibling table. Safe on fresh DBs (sqlite_master lookup
  // returns 0 rows → no-op).
  setMigrationSubStage("rename-notes-to-session-notes");
  const renameCheck = await queryWithHandle<{ has_old: number; has_new: number }>(
    handle,
    `SELECT
       (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='notes') AS has_old,
       (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='session_notes') AS has_new;`,
  );
  const hasOld = Number(renameCheck[0]?.has_old ?? 0) > 0;
  const hasNew = Number(renameCheck[0]?.has_new ?? 0) > 0;
  if (hasOld && !hasNew) {
    await execSQL(handle, "ALTER TABLE notes RENAME TO session_notes;");
    // The renamed index keeps its old name; drop it so the shared schema can
    // create `idx_session_notes_session` cleanly.
    await execSQL(handle, "DROP INDEX IF EXISTS idx_notes_session;").catch(
      () => {
        /* index may not exist on very old DBs */
      },
    );
  }

  // Feed the shared schema DDL to the worker in a single exec call; the
  // sqlite3 shell parses multi-statement SQL (including trigger bodies with
  // embedded `;`) correctly.
  setMigrationSubStage("exec-shared-schema");
  await execSQL(handle, sharedSchemaV2, [], SQLITE_MIGRATION_TIMEOUT_MS);
  await execSQL(handle, "DROP INDEX IF EXISTS ux_sessions_calendar_event_id;");
  await execSQL(
    handle,
    `CREATE INDEX IF NOT EXISTS idx_sessions_calendar_event_id
     ON sessions(calendar_event_id)
     WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';`,
  );
  await execSQL(
    handle,
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_owner_calendar_event
     ON sessions(owner_email, calendar_event_id)
     WHERE calendar_event_id IS NOT NULL AND calendar_event_id != '';`,
  );

  // Record schema v2 marker so downstream code can detect the DB generation.
  setMigrationSubStage("write-schema-version-marker");
  await execSQL(
    handle,
    `INSERT OR REPLACE INTO sync_meta (entity, last_sync_at, cursor)
     VALUES ('__schema_version_v2__', ?, NULL);`,
    [Date.now()],
  );

  // Backfill migrations for older OPFS DBs. For freshly-created DBs these
  // columns are already present from `sharedSchemaV2`, so every ALTER is a
  // no-op. For pre-existing DBs that predate a column, the ALTER adds it.
  //
  // SQLite has no `ADD COLUMN IF NOT EXISTS`, so we rely on
  // `execAlterAddColumnIdempotent` which swallows "duplicate column name"
  // errors. This avoids brittle PRAGMA-based probes whose row shape can
  // vary between sqlite-wasm builds.
  setMigrationSubStage("probe-vaults-columns");
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE vaults ADD COLUMN calendar_domain_rules TEXT;",
  );

  setMigrationSubStage("probe-accounts-columns");
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE accounts ADD COLUMN slug TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE accounts ADD COLUMN stage_entered_at INTEGER;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE accounts ADD COLUMN priority TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE accounts ADD COLUMN custom_properties TEXT;",
  );

  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE account_tasks ADD COLUMN crdt_state TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE account_tasks ADD COLUMN vault_id TEXT;",
  );
  await execSQL(
    handle,
    "CREATE INDEX IF NOT EXISTS idx_account_tasks_vault_id ON account_tasks(vault_id);",
  );

  // Older browser databases predate talk-track field clocks. Without this
  // column, writes silently lose the conflict metadata needed to prevent a
  // delayed full-document snapshot from replacing newer local content.
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE talk_tracks ADD COLUMN crdt_state TEXT;",
  );

  // pinned_resources.updated_at is slightly special: when added, we also
  // backfill it from the legacy `timestamp` column. Detect newly-added via
  // the thrown error to decide whether to run the backfill UPDATE.
  let pinnedUpdatedAtAdded = false;
  try {
    await execSQL(
      handle,
      "ALTER TABLE pinned_resources ADD COLUMN updated_at INTEGER;",
    );
    pinnedUpdatedAtAdded = true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/duplicate column name/i.test(message)) throw err;
  }
  if (pinnedUpdatedAtAdded) {
    await execSQL(
      handle,
      "UPDATE pinned_resources SET updated_at = timestamp WHERE updated_at IS NULL;",
    );
  }

  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN slug TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN calendar_event_status TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN calendar_event_summary TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN calendar_event_start TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN calendar_event_end TEXT;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE sessions ADD COLUMN meeting_class TEXT;",
  );
  await execSQL(
    handle,
    `UPDATE sessions
     SET meeting_class = CASE
       WHEN metadata LIKE '%"meeting_class":"internal"%' OR metadata LIKE '%"meeting_class": "internal"%' THEN 'internal'
       WHEN metadata LIKE '%"meeting_class":"partner"%' OR metadata LIKE '%"meeting_class": "partner"%' THEN 'partner'
       WHEN metadata LIKE '%"meeting_class":"external"%' OR metadata LIKE '%"meeting_class": "external"%' THEN 'external'
       WHEN metadata LIKE '%"internal_meeting":true%' OR metadata LIKE '%"internal_meeting": true%' THEN 'internal'
       WHEN metadata LIKE '%"internal_meeting":false%' OR metadata LIKE '%"internal_meeting": false%' THEN 'external'
       ELSE meeting_class
     END
     WHERE meeting_class IS NULL;`,
  ).catch(() => {
    /* best-effort legacy metadata backfill */
  });

  await execSQL(
    handle,
    "DROP TABLE IF EXISTS calendar_event_cache;",
  ).catch(() => {
    /* best-effort cleanup of pre-server calendar sync tables */
  });
  await execSQL(
    handle,
    "DROP TABLE IF EXISTS calendar_sync_state;",
  ).catch(() => {
    /* best-effort cleanup of pre-server calendar sync tables */
  });

  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE transcriptions ADD COLUMN turn_order INTEGER;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE transcriptions ADD COLUMN turn_is_formatted INTEGER;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE transcriptions ADD COLUMN end_of_turn INTEGER;",
  );

  // `deleted` backfills use NOT NULL DEFAULT 0, which SQLite accepts for
  // ADD COLUMN as long as the table is not part of a view or foreign-key
  // cycle that would force a rewrite. Safe here.
  await execAlterAddColumnIdempotent(handle, "ALTER TABLE people ADD COLUMN person_identity TEXT;");
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE people ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;",
  );
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE account_people ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;",
  );
  setMigrationSubStage("probe-session-people-columns");
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE session_people ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;",
  );
  setMigrationSubStage("probe-mutation-queue-columns");
  await execAlterAddColumnIdempotent(
    handle,
    "ALTER TABLE mutation_queue ADD COLUMN owner_context TEXT;",
  );
  await execSQL(
    handle,
    "CREATE INDEX IF NOT EXISTS idx_mutation_queue_owner_created ON mutation_queue(owner_context, created_at ASC, id ASC);",
  );
  setMigrationSubStage("done");
}

// ---------------------------------------------------------------------------
// Store → table mapping
// ---------------------------------------------------------------------------

const STORE_CONFIG: Record<StoreName, { table: string; pk: string }> = {
  sessions: { table: "sessions", pk: "id" },
  accounts: { table: "accounts", pk: "id" },
  vaults: { table: "vaults", pk: "vault_id" },
  transcriptions: { table: "transcriptions", pk: "id" },
  session_notes: { table: "session_notes", pk: "id" },
  account_notes: { table: "account_notes", pk: "id" },
  recommendations: { table: "recommendations", pk: "id" },
  talk_tracks: { table: "talk_tracks", pk: "id" },
  pinned_resources: { table: "pinned_resources", pk: "id" },
  account_tasks: { table: "account_tasks", pk: "id" },
  account_stage_transitions: { table: "account_stage_transitions", pk: "id" },
  account_comments: { table: "account_comments", pk: "id" },
  sync_meta: { table: "sync_meta", pk: "entity" },
  mutation_queue: { table: "mutation_queue", pk: "id" },
  people: { table: "people", pk: "id" },
  account_people: { table: "account_people", pk: "id" },
  session_people: { table: "session_people", pk: "id" },
};

const INDEX_MAP: Record<string, string> = {
  by_vault_id: "vault_id",
  by_account_id: "account_id",
  by_session_id: "session_id",
  by_slug: "slug",
};

// ---------------------------------------------------------------------------
// Serialization / deserialization
// ---------------------------------------------------------------------------

const JSON_FIELDS: Record<string, Set<string>> = {
  accounts: new Set(["assignees"]),
  account_tasks: new Set(["assignees"]),
  vaults: new Set(["fiscal_year_config", "account_stages", "calendar_domain_rules"]),
  recommendations: new Set(["sources"]),
};

// Per-store column allow-list. When set, `serialize` drops any record keys not
// in this list so TS types (which may carry vestigial fields across merged
// shapes) can't produce SQL referencing columns that don't exist on the target
// table. Stores not listed here pass through all keys unchanged.
const TABLE_COLUMNS: Partial<Record<StoreName, Set<string>>> = {
  session_notes: new Set([
    "id",
    "session_id",
    "title",
    "content",
    "crdt_state",
    "cloud_sync_version",
    "created_at",
    "updated_at",
  ]),
  account_notes: new Set([
    "id",
    "account_id",
    "title",
    "content",
    "crdt_state",
    "cloud_sync_version",
    "created_at",
    "updated_at",
  ]),
};

function serialize(
  storeName: StoreName,
  record: Record<string, unknown>,
): Record<string, string | number | null> {
  const allowed = TABLE_COLUMNS[storeName];
  const result: Record<string, string | number | null> = {};
  for (const [key, value] of Object.entries(record)) {
    if (allowed && !allowed.has(key)) continue;
    if (value === undefined || value === null) {
      result[key] = null;
    } else if (typeof value === "object") {
      result[key] = JSON.stringify(value);
    } else {
      result[key] = value as string | number;
    }
  }
  return result;
}

function deserialize(
  storeName: StoreName,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const jsonFields = JSON_FIELDS[storeName];
  if (!jsonFields) return row;
  const result = { ...row };
  for (const field of jsonFields) {
    if (typeof result[field] === "string") {
      try {
        result[field] = JSON.parse(result[field] as string);
      } catch {
        /* keep as string */
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Exported CRUD functions
// ---------------------------------------------------------------------------

/** Get all records from a store. */
export async function getAll<S extends StoreName>(
  storeName: S,
): Promise<StoreTypes[S][]> {
  const { table } = STORE_CONFIG[storeName];
  const rows = await query(`SELECT * FROM ${table}`);
  return rows.map((row) =>
    deserialize(storeName, row),
  ) as unknown as StoreTypes[S][];
}

/** Get a single record by its primary key. */
export async function getById<S extends StoreName>(
  storeName: S,
  key: IDBValidKey,
): Promise<StoreTypes[S] | undefined> {
  const { table, pk } = STORE_CONFIG[storeName];
  const rows = await query(`SELECT * FROM ${table} WHERE ${pk} = ?`, [
    key as string | number,
  ]);
  if (rows.length === 0) return undefined;
  return deserialize(storeName, rows[0]) as unknown as StoreTypes[S];
}

/** Get all records matching an index value. */
export async function getAllByIndex<S extends StoreName>(
  storeName: S,
  indexName: string,
  value: IDBValidKey,
): Promise<StoreTypes[S][]> {
  const { table } = STORE_CONFIG[storeName];
  const column = INDEX_MAP[indexName] ?? indexName;
  const rows = await query(`SELECT * FROM ${table} WHERE ${column} = ?`, [
    value as string | number,
  ]);
  return rows.map((row) =>
    deserialize(storeName, row),
  ) as unknown as StoreTypes[S][];
}

export async function searchAccountPeople(vaultIds: string[], text: string, limit: number): Promise<SearchResult[]> {
  return query<SearchResult>(searchAccountPeopleSql, [JSON.stringify(vaultIds), text, limit]);
}

/** Read meaningful note presence for the supplied sessions in one local query. */
export async function getSessionIdsWithNotes(sessionIds: string[]): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const rows = await query<{ session_id: string; content: string }>(
    "SELECT session_id, content FROM session_notes WHERE session_id IN (SELECT value FROM json_each(?))",
    [JSON.stringify(sessionIds)],
  );
  return [...new Set(rows.filter((row) => hasSessionNoteContent(row.content)).map((row) => row.session_id))];
}

export interface AccountMerge {
  vault_id: string;
  source_id: string;
  target_id: string;
  source_slug: string | null;
}

export async function prepareAccountMerge(redirect: AccountMerge) {
  await run("UPDATE accounts SET slug=NULL WHERE vault_id=? AND id=?", [redirect.vault_id, redirect.source_id]);
}

export async function applyAccountMerge(redirect: AccountMerge) {
  const rows = await query(applyAccountMergeSql + " RETURNING target_id", [
    redirect.vault_id, redirect.source_id, redirect.target_id, redirect.source_slug,
  ]);
  if (!rows.length) throw new Error("Missing target for account merge");
}

export async function resolveMergedAccount(idOrSlug: string, vault: string | null) {
  const rows = await query<{target_id: string}>(
    "SELECT target_id FROM account_merge_aliases WHERE (source_id=?1 OR source_slug=?1) AND (?2 IS NULL OR vault_id=?2) LIMIT 2",
    [idOrSlug, vault],
  );
  return rows.length === 1 ? rows[0].target_id : null;
}

/** Create a prospect without replacing an account materialized by another writer. */
export async function insertProspectAccount(account: LocalAccount): Promise<void> {
  const fields = serialize(STORE_ACCOUNTS, { ...account });
  const keys = Object.keys(fields);
  const rows = await query(
    `INSERT INTO accounts (${keys.join(", ")})
     SELECT ${keys.map(() => "?").join(", ")}
     WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE vault_id = ?
       AND (? IS NULL OR COALESCE(TRIM(domain), '') = '') AND LOWER(TRIM(name)) = LOWER(TRIM(?)))
     ON CONFLICT DO NOTHING RETURNING id`,
    [...Object.values(fields), account.vault_id, account.domain, account.name],
  );
  if (!rows.length) throw new Error(`Duplicate: ${account.name}`);
}

/** Merge a prospect action only if its source properties are still current. */
export async function updateProspectProperties(
  id: string, vaultId: string, expected: string, next: string, timestamp: number,
): Promise<LocalAccount> {
  const rows = await query(
    `UPDATE accounts SET custom_properties = ?, updated_at = MAX(updated_at + 1, ?)
     WHERE id = ? AND vault_id = ? AND COALESCE(custom_properties, '') = ?
     RETURNING *`,
    [next, timestamp, id, vaultId, expected],
  );
  if (!rows.length) throw new Error("Account properties changed");
  return deserialize(STORE_ACCOUNTS, rows[0]) as unknown as LocalAccount;
}

/** Insert or update a single record (put semantics). */
export async function put<S extends StoreName>(
  storeName: S,
  record: StoreTypes[S],
): Promise<void> {
  const { table } = STORE_CONFIG[storeName];
  const serialized = serialize(
    storeName,
    record as unknown as Record<string, unknown>,
  );
  const keys = Object.keys(serialized);
  const values = Object.values(serialized);
  const placeholders = keys.map(() => "?").join(", ");
  await run(
    `INSERT OR REPLACE INTO ${table} (${keys.join(", ")}) VALUES (${placeholders})`,
    values,
  );
}

/** Insert or update many records in a single transaction. */
export async function putMany<S extends StoreName>(
  storeName: S,
  records: StoreTypes[S][],
): Promise<void> {
  if (records.length === 0) return;
  const batches = buildInsertBatches(STORE_CONFIG[storeName].table, records.map(
    (record) => serialize(storeName, record as unknown as Record<string, unknown>),
  ));
  await withDbOperation(async (handle) => {
    await execSQL(handle, "BEGIN");
    try {
      for (const batch of batches) await execSQL(handle, batch.sql, batch.bind);
      await execSQL(handle, "COMMIT");
    } catch (e) {
      await execSQL(handle, "ROLLBACK");
      throw e;
    }
  });
}

/** Bulk LWW sync for the high-volume entities without field-level merges.
 * Each chunk commits inside SQLite in one worker call, with no read/write race.
 * Notes, tasks, people and talk tracks keep their specialized merge paths. */
export async function putSyncBatch(
  storeName: typeof STORE_TRANSCRIPTIONS | typeof STORE_ACCOUNT_COMMENTS,
  records: Array<LocalTranscription | LocalAccountComment>,
): Promise<void> {
  for (let offset = 0; offset < records.length; offset += 100) {
    const batch = buildSyncBatch(storeName, records.slice(offset, offset + 100).map(
      (record) => serialize(storeName, record as unknown as Record<string, unknown>),
    ));
    if (batch) await run(batch.sql, batch.bind);
  }
}

/** Indexed existence probe; never transfers the entire history to the UI. */
export async function hasVaultData(vaultIds: string[]): Promise<boolean> {
  if (!vaultIds.length) return false;
  const placeholders = vaultIds.map(() => "?").join(",");
  const rows = await query<{ found: number }>(
    `SELECT EXISTS(SELECT 1 FROM accounts WHERE vault_id IN (${placeholders}))
      OR EXISTS(SELECT 1 FROM sessions WHERE vault_id IN (${placeholders})) AS found`,
    [...vaultIds, ...vaultIds],
  );
  return Boolean(rows[0]?.found);
}

/** Delete a single record by primary key. */
export async function del<S extends StoreName>(
  storeName: S,
  key: IDBValidKey,
): Promise<void> {
  const { table, pk } = STORE_CONFIG[storeName];
  await run(`DELETE FROM ${table} WHERE ${pk} = ?`, [
    key as string | number,
  ]);
}

/** Delete all records matching an indexed column value. */
export async function deleteAllByIndex<S extends StoreName>(
  storeName: S,
  indexName: string,
  value: IDBValidKey,
): Promise<void> {
  const { table } = STORE_CONFIG[storeName];
  const column = INDEX_MAP[indexName] ?? indexName;
  await run(`DELETE FROM ${table} WHERE ${column} = ?`, [
    value as string | number,
  ]);
}

/** Clear all records in a store. */
export async function clear<S extends StoreName>(
  storeName: S,
): Promise<void> {
  const { table } = STORE_CONFIG[storeName];
  await run(`DELETE FROM ${table}`);
}

// ---------------------------------------------------------------------------
// Sync metadata helpers
// ---------------------------------------------------------------------------

/** Get the sync cursor/timestamp for an entity type. */
export async function getSyncMeta(
  entity: string,
): Promise<SyncMeta | undefined> {
  return getById(STORE_SYNC_META, entity);
}

/** Update the sync cursor/timestamp for an entity type. */
export async function setSyncMeta(meta: SyncMeta): Promise<void> {
  return put(STORE_SYNC_META, meta);
}

/** Enqueue a durable outbound mutation and return its queue row id. */
export async function enqueueQueuedMutation(
  payload: string,
  createdAt: number,
  ownerContext: string,
): Promise<number> {
  return withDbOperation(async (handle) => {
    await execSQL(handle,
      "INSERT INTO mutation_queue (payload, created_at, owner_context) VALUES (?, ?, ?)",
      [payload, createdAt, ownerContext],
    );
    const rows = await queryWithHandle<{ id: number }>(handle,
      "SELECT last_insert_rowid() AS id",
    );
    return Number(rows[0]?.id ?? 0);
  });
}

/** Store an imported transcript and its outbound queue in the same transaction. */
export async function storeImportedTranscript(
  records: LocalTranscription[],
  payloads: string[],
  ownerContext: string,
): Promise<void> {
  const batches = buildInsertBatches("transcriptions", records.map(
    (record) => serialize(STORE_TRANSCRIPTIONS, record as unknown as Record<string, unknown>),
  ));
  const queuedAt = Date.now();
  const queueBatches = buildInsertBatches("mutation_queue", payloads.map((payload) => ({
    payload, created_at: queuedAt, owner_context: ownerContext,
  })));
  await withDbOperation(async (handle) => {
    await execSQL(handle, "BEGIN");
    try {
      for (const batch of [...batches, ...queueBatches]) await execSQL(handle, batch.sql, batch.bind);
      await execSQL(handle, "COMMIT");
    } catch (error) {
      await execSQL(handle, "ROLLBACK");
      throw error;
    }
  });
}

/** Read queued mutations in stable FIFO order. */
export async function getQueuedMutationsOrdered(
  ownerContext: string,
): Promise<QueuedMutation[]> {
  const rows = await query<QueuedMutation>(
    `SELECT id, payload, created_at, owner_context
     FROM mutation_queue
     WHERE owner_context = ?
     ORDER BY created_at ASC, id ASC`,
    [ownerContext],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Teardown (useful for tests / logout)
// ---------------------------------------------------------------------------

/** Close and delete the entire database. */
export async function destroyDB(): Promise<void> {
  if (dbResetInFlight) {
    await dbResetInFlight;
    return;
  }

  const resetPromise = (async () => {
    const readySnapshot = dbReady;
    let handle = activeHandle;

    if (!handle && readySnapshot) {
      try {
        handle = await readySnapshot;
      } catch {
        handle = null;
      }
    }

    if (handle) {
      try {
        await closeHandle(handle, true);
      } catch (err) {
        console.warn("[sqlitedb] Failed to close/unlink SQLite db:", err);
      }
    }

    activeHandle = null;
    dbReady = null;
  })();

  dbResetInFlight = resetPromise;
  try {
    await resetPromise;
  } finally {
    dbResetInFlight = null;
  }
}
