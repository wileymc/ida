/**
 * Background sync engine for the Ida webapp.
 *
 * Keeps IndexedDB in sync with the server via the existing realtime WebSocket
 * endpoint (/api/realtime/ws). On initial setup, performs a full sync via
 * HTTP endpoints and then listens for server-pushed delta updates.
 *
 * Local mutations are written to IndexedDB immediately and sent to the server
 * via WebSocket. If offline, mutations are persisted in a queue and retried
 * on reconnect.
 *
 * Conflict resolution: server wins (last-write-wins), except for entities
 * with per-field CRDT clocks (notes, tasks, and talk tracks).
 */

import * as db from "./sqlitedb";
import type {
  LocalTalkTrack,
  LocalVault,
} from "./sqlitedb";
import { getEntityAdapter } from "./entityRegistry";
import { readAdminWorkspaceAccessSession } from "./adminWorkspaceAccess";
import { mergeTalkTrackSnapshots } from "./talkTrackMerge";
import { readPersonIdentity } from "../utils/personIdentity";

// ---------------------------------------------------------------------------
// Types mirroring the ida_sync SyncMessage wire protocol (JSON-tagged enum)
// ---------------------------------------------------------------------------

interface SyncMessageAuth { type: "auth"; token: string }
interface SyncMessageAuthOk { type: "auth_ok"; email: string }
interface SyncMessageAuthError { type: "auth_error"; message: string }
interface SyncMessageConnected { type: "connected"; connection_id: string }
interface SyncMessagePing { type: "ping" }
interface SyncMessagePong { type: "pong" }
interface SyncMessageSubscribe { type: "subscribe"; vault_id: string }
interface SyncMessageSubscribed { type: "subscribed"; vault_id: string }
interface SyncMessageCatchUp {
  type: "catch_up";
  user_since_seq: number;
  vaults: { vault_id: string; since_seq: number }[];
}
interface SyncMessageCalendarChanged { type: "calendar_changed"; server_seq?: number }

interface SyncMessageAccount { type: "account"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageSession { type: "session"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageAccountNote { type: "account_note"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageSessionNote { type: "session_note"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageTranscription { type: "transcription"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessagePinnedResource { type: "pinned_resource"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageAccountTask { type: "account_task"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageAccountStageTransition { type: "account_stage_transition"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageAccountComment { type: "account_comment"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageTalkTrack { type: "talk_track"; action: string; id: string; data?: Record<string, unknown>; server_seq?: number }
interface SyncMessageSource {
  type: "source";
  action: string;
  vault_id: string;
  source_id: string;
  data?: Record<string, unknown>;
  origin_connection_id?: string;
  server_seq?: number;
}
interface SyncMessageChunk {
  type: "chunk";
  action: string;
  vault_id: string;
  chunk_id: string;
  data?: Record<string, unknown>;
  origin_connection_id?: string;
  server_seq?: number;
}

type SyncMessage =
  | SyncMessageAuth | SyncMessageAuthOk | SyncMessageAuthError
  | SyncMessageConnected | SyncMessagePing | SyncMessagePong
  | SyncMessageSubscribe | SyncMessageSubscribed | SyncMessageCatchUp
  | SyncMessageCalendarChanged
  | SyncMessageAccount | SyncMessageSession
  | SyncMessageAccountNote | SyncMessageSessionNote
  | SyncMessageTranscription | SyncMessagePinnedResource
  | SyncMessageAccountTask | SyncMessageAccountStageTransition | SyncMessageAccountComment
  | SyncMessageTalkTrack | SyncMessageSource | SyncMessageChunk
  | { type: string; [key: string]: unknown };

// ---------------------------------------------------------------------------
// Server HTTP response types
// ---------------------------------------------------------------------------

interface CloudVaultInfo {
  vault_id: string;
  name: string;
  slug?: string | null;
  logo_url: string | null;
  fiscal_year_config: { enabled: boolean; start_month: number; start_day: number } | null;
  account_stages: unknown | null;
  calendar_domain_rules: unknown | null;
  owner_email: string;
  org_id: string | null;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

interface UserDataSync {
  account_merges?: db.AccountMerge[];
  accounts: Record<string, unknown>[];
  account_notes: Record<string, unknown>[];
  account_comments: Record<string, unknown>[];
  account_tasks: Record<string, unknown>[];
  account_stage_transitions: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  session_notes: Record<string, unknown>[];
  transcriptions: Record<string, unknown>[];
  pinned_resources: Record<string, unknown>[];
  talk_tracks: Record<string, unknown>[];
  people: Record<string, unknown>[];
  account_people: Record<string, unknown>[];
  session_people: Record<string, unknown>[];
  deleted_account_ids: string[];
  deleted_note_ids: string[];
  deleted_comment_ids: string[];
  deleted_task_ids: string[];
  deleted_session_ids: string[];
  deleted_session_note_ids: string[];
  deleted_transcription_ids: string[];
  deleted_pinned_resource_ids: string[];
  deleted_talk_track_ids: string[];
  deleted_person_ids: string[];
  deleted_account_person_ids: string[];
  deleted_session_person_ids: string[];
  server_version: number;
}

interface CatchUpHeadResponse {
  head_seq: number;
}

interface FullSyncTalkTrack {
  id: string;
  title: string;
  content: string;
  icon?: string | null;
  sort_order: number;
  vault_id: string;
  crdt_state?: string | null;
  created_at: number;
  updated_at: number;
}

interface FullSyncPerson {
  id: string;
  vault_id: string;
  canonical_email: string;
  person_identity?: string | null;
  name?: string | null;
  title?: string | null;
  is_internal: boolean;
  internal_user_email?: string | null;
  created_at: number;
  updated_at: number;
}

interface FullSyncAccountPerson {
  id: string;
  vault_id: string;
  account_id: string;
  person_id: string;
  override_role?: string | null;
  created_at: number;
  updated_at: number;
}

interface FullSyncSessionPerson {
  id: string;
  vault_id: string;
  session_id: string;
  person_id: string;
  response_status?: string | null;
  is_self: boolean;
  attendees_omitted: boolean;
  source_event_id?: string | null;
  created_at: number;
  updated_at: number;
}

interface FullSyncVaultResponse {
  talk_tracks: FullSyncTalkTrack[];
  people?: FullSyncPerson[];
  account_people?: FullSyncAccountPerson[];
  session_people?: FullSyncSessionPerson[];
}

// ---------------------------------------------------------------------------
// Sync status
// ---------------------------------------------------------------------------

export type SyncStatus = "syncing" | "synced" | "offline" | "error";

export interface SyncDiagnostics {
  status: SyncStatus;
  connectionState: "ready" | "authenticated" | "connecting" | "disconnected";
  wsReady: boolean;
  queueLength: number;
  lastServerSeq: number;
  connectionId: string | null;
  subscribedVaults: string[];
  pendingVaults: string[];
  reconnectAttempt: number;
  flushAttempts: number;
  useCookieAuth: boolean;
  lastError: string | null;
}

type SyncStatusListener = (status: SyncStatus) => void;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Derive the API base URL from the current page location. */
function getApiBase(): string {
  const configuredOrigin = String(import.meta.env.VITE_API_ORIGIN ?? "").trim();
  if (configuredOrigin) {
    return configuredOrigin.replace(/\/+$/, "");
  }

  const hostname = window.location.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    const protocol = window.location.protocol || "http:";
    return `${protocol}//${window.location.hostname}:3000`;
  }

  return window.location.origin;
}

function getWsBase(): string {
  const apiBase = getApiBase();
  try {
    const apiUrl = new URL(apiBase);
    const proto = apiUrl.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${apiUrl.host}`;
  } catch {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}`;
  }
}

function normalizeComparableTimestamp(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // Some paths historically used milliseconds; normalize to unix seconds.
  if (value > 100_000_000_000) {
    return Math.floor(value / 1000);
  }
  return Math.floor(value);
}

function extractComparableTimestamp(record: Record<string, unknown> | null | undefined): number | null {
  if (!record) return null;
  const updatedAt = normalizeComparableTimestamp(record.updated_at);
  if (updatedAt !== null) return updatedAt;
  const timestamp = normalizeComparableTimestamp(record.timestamp);
  if (timestamp !== null) return timestamp;
  return null;
}

type CrdtFieldMeta = { clock: number; actor: string };

function parseCrdtFieldMeta(
  record: Record<string, unknown> | null | undefined,
  field: string,
): CrdtFieldMeta | null {
  if (!record) return null;

  const rawState = record.crdt_state;
  let parsedState: unknown = null;
  if (typeof rawState === "string" && rawState.trim()) {
    try {
      parsedState = JSON.parse(rawState);
    } catch {
      return null;
    }
  } else if (rawState && typeof rawState === "object") {
    parsedState = rawState;
  }

  if (!parsedState || typeof parsedState !== "object") return null;
  const fields = (parsedState as { fields?: unknown }).fields;
  if (!fields || typeof fields !== "object") return null;
  const rawMeta = (fields as Record<string, unknown>)[field];
  if (!rawMeta || typeof rawMeta !== "object") return null;

  const clock = normalizeComparableTimestamp((rawMeta as Record<string, unknown>).clock);
  const actor = (rawMeta as Record<string, unknown>).actor;
  if (clock === null || typeof actor !== "string") return null;

  return { clock, actor };
}

function compareCrdtMeta(incoming: CrdtFieldMeta, local: CrdtFieldMeta): number {
  if (incoming.clock !== local.clock) return incoming.clock - local.clock;
  return incoming.actor.localeCompare(local.actor);
}

function shouldApplyAccountTaskDespiteTimestamp(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown>,
  incomingTs: number,
  localTs: number,
): boolean {
  if (!existing) return false;

  // Equal timestamps are common with second-level clocks; don't drop a
  // legitimate task mutation just because it landed in the same second.
  if (incomingTs === localTs) {
    return true;
  }

  const changedFields = [
    "status",
    "completed",
    "assignees",
    "title",
    "details",
    "due_date",
    "account_id",
  ];

  for (const field of changedFields) {
    const incomingValue = incoming[field];
    const existingValue = existing[field];
    if (JSON.stringify(incomingValue) === JSON.stringify(existingValue)) continue;

    const incomingMeta = parseCrdtFieldMeta(incoming, field);
    const localMeta = parseCrdtFieldMeta(existing, field);

    if (incomingMeta && localMeta && compareCrdtMeta(incomingMeta, localMeta) >= 0) {
      return true;
    }

    if (incomingMeta && !localMeta) {
      return true;
    }
  }

  return false;
}

function isEffectivelyEmptySessionNoteContent(value: unknown): boolean {
  if (typeof value !== "string") return true;
  if (value.trim().length === 0) return true;
  if (value.length > 250) return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    const hasText = (node: unknown): boolean => {
      if (!node || typeof node !== "object") return false;
      if (Array.isArray(node)) return node.some(hasText);
      const record = node as Record<string, unknown>;
      if (typeof record.text === "string" && record.text.length > 0) {
        return true;
      }
      return Object.values(record).some(hasText);
    };
    return !hasText(parsed);
  } catch {
    // Non-empty plain text is meaningful note content.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sync Engine
// ---------------------------------------------------------------------------

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const PING_INTERVAL_MS = 25_000;
const COOKIE_FULL_SYNC_COOLDOWN_MS = 60_000;
const HTTP_SYNC_TIMEOUT_MS = 15_000;
const WS_HANDSHAKE_TIMEOUT_MS = 8_000;
const DIAGNOSTICS_QUEUE_TIMEOUT_MS = 1_500;

class SyncEngine {
  private ws: WebSocket | null = null;
  private connectionId: string | null = null;
  private deviceId: string;
  // Preserve inbound mutation ordering to avoid out-of-order local writes.
  private inboundDeltaQueue: Promise<void> = Promise.resolve();
  private token: string | null = null;
  private useCookieAuth = false;
  private authenticated = false;
  private wsReady = false;
  private pendingVaults: Set<string> = new Set();
  private subscribedVaults: Set<string> = new Set();
  private status: SyncStatus = "offline";
  private listeners: Set<SyncStatusListener> = new Set();
  private diagnosticsListeners: Set<(d: SyncDiagnostics) => void> = new Set();
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedVaultKey: string | null = null;
  private flushing = false;
  private flushAttempts = 0;
  private lastServerSeq = 0;
  private destroyed = false;
  private debugEnabled = false;
  private lastError: string | null = null;
  private startPromise: Promise<void> | null = null;
  private calendarReconcilePromise: Promise<void> | null = null;
  private calendarReconcilePending = false;
  private startKey: string | null = null;
  private lastCookieStartKey: string | null = null;
  private lastCookieSyncAt = 0;
  private persistedSyncStateLoaded = false;
  // Set to true once the HTTP bootstrap (full sync or incremental) finishes.
  // WS subscribed handler checks this before marking status as "synced".
  private httpBootstrapComplete = false;
  /** Non-null while rendering a super-admin's isolated, read-only snapshot. */
  private adminWorkspaceId: string | null = null;
  /** Normalized authenticated user that owns this engine and its outbox rows. */
  private actorContext: string | null = null;

  constructor() {
    this.deviceId = this.getOrCreateDeviceId();
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  private buildStartKey(mode: "token" | "cookie", vaultIds: string[]): string {
    const normalizedVaults = [...new Set(vaultIds)].sort();
    return `${mode}:${normalizedVaults.join(",")}`;
  }

  /** Start the sync engine: perform full sync, then connect WebSocket. */
  async start(token: string, vaultIds: string[]): Promise<void> {
    const startKey = `${this.buildStartKey("token", vaultIds)}:${token}`;
    if (this.startPromise && this.startKey === startKey) {
      return this.startPromise;
    }

    const run = (async () => {
    this.token = token;
    this.destroyed = false;
    this.setStatus("syncing");

    try {
      // 1. Load persisted server_seq so reconnects resume from the last
      //    applied realtime delta instead of replaying the entire vault
      //    history from seq=0.
      await this.loadPersistedSyncState();

      // 2. Fetch head seq so we know where to start delta sync
      const headSeq = await this.fetchHeadSeq();

      // 3. Full sync: populate IndexedDB from HTTP endpoints
      await this.fullSync(vaultIds);

      // 4. Record starting seq for delta sync — advance forward only so we
      //    don't regress past deltas already applied locally.
      if (headSeq > this.lastServerSeq) {
        this.lastServerSeq = headSeq;
        await db.setSyncMeta({
          entity: "__server_seq",
          last_sync_at: Date.now(),
          cursor: String(headSeq),
        });
      }

      // 5. Connect WebSocket for realtime deltas
      this.connect(vaultIds);
    } catch (err) {
      console.error("[syncEngine] Full sync failed:", err);
      this.lastError = String(err);
      this.setStatus("error");
      this.emitDiagnostics();
    }
    })();

    this.startPromise = run;
    this.startKey = startKey;
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
        this.startKey = null;
      }
    }

  }

  /**
   * Start the sync engine using cookie-based auth (browser mode).
   * Performs HTTP full sync only — WebSocket requires token auth.
   */
  async startWithCookies(
    vaultIds: string[],
    options?: {
      activeVaultIds?: string[];
      force?: boolean;
      adminWorkspaceId?: string;
      actorEmail?: string;
    },
  ): Promise<void> {
    const claimedActorContext = this.normalizeActorContext(options?.actorEmail);
    const actorContext = await this.fetchCookieActorContext();
    if (claimedActorContext && claimedActorContext !== actorContext) {
      console.warn(
        "[syncEngine] Cached UI identity differed from the authenticated cookie; using /api/auth/me as authoritative",
        { claimedActorContext, actorContext },
      );
    }
    const storedAdminWorkspaceId =
      readAdminWorkspaceAccessSession()?.workspace.vault_id?.trim() || null;
    const adminWorkspaceId =
      options?.adminWorkspaceId?.trim() || storedAdminWorkspaceId;
    const effectiveVaultIds = adminWorkspaceId ? [adminWorkspaceId] : vaultIds;
    const startKey = `${this.buildStartKey("cookie", effectiveVaultIds)}|actor=${actorContext}|admin=${adminWorkspaceId ?? ""}`;
    if (this.startPromise && this.startKey === startKey) {
      if (!options?.force) {
        return this.startPromise;
      }

      const inFlightStart = this.startPromise;
      await inFlightStart.catch(() => {
        // The existing start path records its own sync error. A forced
        // calendar reconciliation should still get a fresh pull afterward.
      });
      if (this.startPromise === inFlightStart) {
        this.startPromise = null;
        this.startKey = null;
      }

      const nextStartPromise = this.startPromise;
      if (nextStartPromise !== null) {
        return this.startWithCookies(effectiveVaultIds, options);
      }
    }

    // Serialize mode changes. In particular, an actor bootstrap that was
    // already in flight must finish before the admin snapshot clears the
    // shared local tables and becomes authoritative.
    if (this.startPromise) {
      const inFlightStart = this.startPromise;
      await inFlightStart.catch(() => undefined);
      if (this.startPromise === inFlightStart) {
        this.startPromise = null;
        this.startKey = null;
      }
    }

    await this.transitionActorContext(actorContext);

    // Use active vault IDs for data-presence checks (bootstrap recovery),
    // but subscribe to the full vault set for realtime fanout.
    const activeVaultIds = adminWorkspaceId
      ? [adminWorkspaceId]
      : (options?.activeVaultIds?.length ?? 0) > 0
      ? options!.activeVaultIds!
      : effectiveVaultIds;

    // Web app can call trigger_sync from several startup/workspace paths.
    // If we recently synced the same vault set, skip another expensive full sync.
    const now = Date.now();
    const recentlySyncedSameVaults =
      this.lastCookieStartKey === startKey
      && this.lastCookieSyncAt > 0
      && (now - this.lastCookieSyncAt) < COOKIE_FULL_SYNC_COOLDOWN_MS;
    if (
      !options?.force &&
      recentlySyncedSameVaults &&
      (this.status === "syncing" || this.status === "synced")
    ) {
      const hasLocalBootstrapState =
        await this.hasLocalBootstrapState(activeVaultIds);
      if (hasLocalBootstrapState) {
        this.useCookieAuth = true;
        if (
          !this.ws ||
          this.ws.readyState === WebSocket.CLOSED ||
          this.ws.readyState === WebSocket.CLOSING
        ) {
          this.connect(effectiveVaultIds);
        }
        return;
      }

      console.warn(
        "[syncEngine] Recent cookie sync cache is warm but local OPFS data is missing; forcing bootstrap sync",
      );
    }

    const leavingAdminWorkspace = !adminWorkspaceId && this.adminWorkspaceId !== null;
    const run = (async () => {
    if (leavingAdminWorkspace) {
      await this.clearLocalUserDataForAdminSnapshot();
      await db.setSyncMeta({
        entity: "__user_data_version",
        last_sync_at: Date.now(),
        cursor: "0",
      });
    }
    this.adminWorkspaceId = adminWorkspaceId;
    this.useCookieAuth = true;
    this.token = null;
    this.destroyed = false;
    this.httpBootstrapComplete = false;
    this.setStatus("syncing");

    // Admin access is an isolated HTTP snapshot. Close any actor socket before
    // loading it so realtime, queued writes, and calendar webhooks cannot mix
    // the actor's workspace into the snapshot.
    if (adminWorkspaceId) {
      this.disconnectRealtimeForAdminAccess();
    }

    // Load the persisted server_seq BEFORE connecting the WebSocket so once
    // catch_up is requested we start from a stable local high-water mark.
    if (!adminWorkspaceId) {
      await this.loadPersistedSyncState();
    }

    // Connect WebSocket immediately (in parallel with HTTP bootstrap) so
    // realtime deltas can arrive while the initial data-hydration is still
    // in progress.  This matches the Tauri desktop flow and avoids the
    // "connecting = never" hang that occurs when SQLite writes during
    // bootstrap are slow.
    if (!adminWorkspaceId) {
      this.connect(effectiveVaultIds);
    }

    try {
      const headSeq = adminWorkspaceId ? this.lastServerSeq : await this.fetchHeadSeq();
      const userDataCursor = await this.getPersistedUserDataCursor();
      // Admin workspace access is an explicit snapshot view. Never reuse the
      // actor's ordinary user-data cursor for another workspace.
      const hasWarmBootstrapState = userDataCursor > 0 && !adminWorkspaceId;
      let incrementalUserData: UserDataSync | null = null;
      let completedFullSnapshot = false;

      if (hasWarmBootstrapState) {
        incrementalUserData = await this.incrementalBootstrapSync(
          userDataCursor,
          adminWorkspaceId,
        );
      } else {
        if (!adminWorkspaceId) await this.primeActiveWorkspace(activeVaultIds);
        await this.fullSync(effectiveVaultIds, adminWorkspaceId);
        completedFullSnapshot = true;
      }

      // If we resumed from a persisted cursor but have no local records for the
      // currently active vault(s), force a full bootstrap to recover from stale
      // cursor/workspace drift.
      // IMPORTANT: check against activeVaultIds (the user's current workspace),
      // not the full subscription set, so recovery triggers when the active
      // vault has no data even if other vaults do.
      if (hasWarmBootstrapState) {
        let didForceFullSync = false;
        const hasLocalVaultData = await this.hasVaultScopedLocalData(activeVaultIds);
        if (!hasLocalVaultData) {
          console.warn(
            "[syncEngine] Incremental bootstrap produced no local data for active vaults; forcing full sync",
          );
          await this.fullSync(effectiveVaultIds, adminWorkspaceId);
          didForceFullSync = true;
          completedFullSnapshot = true;
        }

        // Incremental user-data sync can legitimately omit older records.
        // If local notes contain stale empty shells and incremental returned
        // no session_note rows, force a full snapshot to recover canonical
        // server note content.
        // Skip if we already ran a full sync above — a since=0 pull returns
        // everything the server has; re-running won't recover further.
        if (
          !didForceFullSync &&
          (incrementalUserData?.session_notes?.length ?? 0) === 0
        ) {
          const hasStaleEmptyNotes = await this.hasStaleEmptySessionNotes();
          if (hasStaleEmptyNotes) {
            console.warn(
              "[syncEngine] Incremental bootstrap returned no session notes while stale empty local notes exist; forcing full sync",
            );
            await this.fullSync(effectiveVaultIds, adminWorkspaceId);
            didForceFullSync = true;
            completedFullSnapshot = true;
          }
        }
      }

      // Final safety net: after all sync operations, verify the active vault
      // actually has session data. If it doesn't (e.g. due to OPFS data loss,
      // wa-sqlite reinit, or vault scope drift), force one last full sync.
      // This ensures sessions are NEVER blank after a refresh when the server
      // has data.
      if (!completedFullSnapshot) {
        const hasDataAfterSync = await this.hasVaultScopedLocalData(activeVaultIds);
        if (!hasDataAfterSync) {
          console.warn(
            "[syncEngine] Post-bootstrap: active vault still has no local data; forcing recovery full sync",
          );
          await this.fullSync(effectiveVaultIds, adminWorkspaceId);
        }
      }

      // Only advance lastServerSeq forward — never regress past seq numbers
      // we've already applied via realtime WS deltas during bootstrap.
      if (!adminWorkspaceId && headSeq > this.lastServerSeq) {
        this.lastServerSeq = headSeq;
        await db.setSyncMeta({
          entity: "__server_seq",
          last_sync_at: Date.now(),
          cursor: String(headSeq),
        });
      }

      this.lastCookieStartKey = startKey;
      this.lastCookieSyncAt = Date.now();
      this.httpBootstrapComplete = true;

      // Bootstrap complete. If WebSocket is already authenticated and
      // subscribed the status will already be "synced"; otherwise mark
      // bootstrap as done and let WS handshake drive the final transition.
      if (adminWorkspaceId) {
        this.setStatus("synced");
      } else if (this.wsReady) {
        if (this.authenticated) {
          this.requestCatchUp(effectiveVaultIds);
        }
        this.setStatus("synced");
      }

      // Emit sync-data-changed so components reload data that may have been
      // populated by the full sync.
      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "full-sync",
            domains: [
              "accounts",
              "sessions",
              "session_notes",
              "account_notes",
              "account_comments",
              "account_tasks",
              "pinned_resources",
              "people",
              "talk_tracks",
            ],
          },
        }),
      );
    } catch (err) {
      console.error("[syncEngine] Cookie-based sync failed:", err);
      this.lastError = String(err);
      this.setStatus("error");
      this.emitDiagnostics();
    }
    })();

    this.startPromise = run;
    this.startKey = startKey;
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
        this.startKey = null;
      }
    }
  }

  /** Pull only user-data deltas after an HTTP mutation already ran on the server. */
  async refreshUserDataAfterServerMutation(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
    }

    this.useCookieAuth = true;
    this.token = null;
    const since = await this.getPersistedUserDataCursor();
    const headers = this.authHeaders();
    await this.fetchAndApplyUserData(since, this.fetchInit(headers));
    window.dispatchEvent(
      new CustomEvent("ida:sync-data-changed", {
        detail: {
          reason: "server-mutation-refresh",
          domains: ["accounts", "sessions", "people"],
        },
      }),
    );
  }

  /** Stop the sync engine and close WebSocket. */
  destroy(): void {
    this.destroyed = true;
    this.authenticated = false;
    this.wsReady = false;
    this.connectedVaultKey = null;
    this.httpBootstrapComplete = false;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.setStatus("offline");
    this.emitDiagnostics();
  }

  /** Subscribe to sync status changes. Returns unsubscribe function. */
  onStatusChange(listener: SyncStatusListener): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => this.listeners.delete(listener);
  }

  /** Get the current sync status. */
  getStatus(): SyncStatus {
    return this.status;
  }

  /** Return current diagnostics used by the debug panel. */
  async getDiagnostics(): Promise<SyncDiagnostics> {
    const queueLength = await this.getQueueLengthForDiagnostics();
    const connectionState: SyncDiagnostics["connectionState"] = this.wsReady
      ? "ready"
      : this.authenticated
        ? "authenticated"
        : this.ws
          ? "connecting"
          : "disconnected";

    return {
      status: this.status,
      connectionState,
      wsReady: this.wsReady,
      queueLength,
      lastServerSeq: this.lastServerSeq,
      connectionId: this.connectionId,
      subscribedVaults: Array.from(this.subscribedVaults),
      pendingVaults: Array.from(this.pendingVaults),
      reconnectAttempt: this.reconnectAttempt,
      flushAttempts: this.flushAttempts,
      useCookieAuth: this.useCookieAuth,
      lastError: this.lastError,
    };
  }

  private async getQueueLengthForDiagnostics(): Promise<number> {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      const rows = await Promise.race([
        db.getAll(db.STORE_MUTATION_QUEUE),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            reject(
              new Error(
                `[syncEngine] Diagnostics queue read timed out after ${DIAGNOSTICS_QUEUE_TIMEOUT_MS}ms`,
              ),
            );
          }, DIAGNOSTICS_QUEUE_TIMEOUT_MS);
        }),
      ]);
      return rows.length;
    } catch (error) {
      if (this.debugEnabled) {
        console.warn("[syncEngine] Diagnostics queue read failed", error);
      }
      return -1;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  onDiagnosticsChange(listener: (d: SyncDiagnostics) => void): () => void {
    this.diagnosticsListeners.add(listener);
    void this.getDiagnostics().then((d) => listener(d));
    return () => this.diagnosticsListeners.delete(listener);
  }

  isDebugEnabled(): boolean {
    return this.debugEnabled;
  }

  setDebugEnabled(enabled: boolean): void {
    this.debugEnabled = enabled;
    this.emitDiagnostics();
  }

  async importTranscript(records: db.LocalTranscription[]): Promise<void> {
    if (this.adminWorkspaceId || readAdminWorkspaceAccessSession()) {
      throw new Error("Super-admin workspace access is read-only; sync mutations are disabled.");
    }
    const ownerContext = await this.requireCurrentMutationContext();
    const payloads = records.map((record) => JSON.stringify({
      type: "transcription", action: "create", id: record.id,
      data: { ...record, updated_at: record.timestamp },
      device_id: this.deviceId, client_ts: Date.now(), mutation_id: crypto.randomUUID(),
      origin_connection_id: this.connectionId,
    }));
    await db.storeImportedTranscript(records, payloads, ownerContext);
    // The committed queue survives disconnects; sending does not affect import success.
    void this.flushMutationQueue().catch((error) => console.warn("Transcript sync deferred", error));
  }

  /**
   * Queue a local mutation: write to IndexedDB immediately, then send to
   * the server via WebSocket.
   *
   * Both webapp (cookie auth) and Tauri (token auth) use the identical
   * WS-first mutation mechanics: enqueue durably, send over WS if open,
   * otherwise leave in the queue to be flushed by `flushMutationQueue` on
   * WS (re)connect. Postgres (written by the server's `handle_mutation`
   * path) is the single source of truth; HTTP `push_user_data` is reserved
   * for bootstrap / catch-up only.
   */
  async sendMutation(message: Record<string, unknown>): Promise<void> {
    if (this.adminWorkspaceId || readAdminWorkspaceAccessSession()) {
      throw new Error(
        "Super-admin workspace access is read-only; sync mutations are disabled.",
      );
    }
    const ownerContext = await this.requireCurrentMutationContext();
    // Enrich with client metadata
    if (!message.device_id) message.device_id = this.deviceId;
    if (!message.client_ts) message.client_ts = Date.now();
    if (!message.mutation_id) message.mutation_id = crypto.randomUUID();
    if (!message.origin_connection_id && this.connectionId) {
      message.origin_connection_id = this.connectionId;
    }

    const payload = JSON.stringify(message);
    const queuedId = await this.enqueueMutation(payload, ownerContext);
    this.logQueueOp("enqueue", String(message.mutation_id));
    this.emitDiagnostics();

    if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (this.actorContext !== ownerContext) {
        this.logQueueOp("context-changed-before-send", String(message.mutation_id));
        return;
      }
      try {
        this.ws.send(payload);
        if (queuedId > 0) {
          await db.del(db.STORE_MUTATION_QUEUE, queuedId);
        }
        this.logQueueOp("delivered", String(message.mutation_id));
        this.emitDiagnostics();
        return;
      } catch {
        this.logQueueOp("send-failed", String(message.mutation_id));
      }
    }

    // WS not ready: leave in queue for flushMutationQueue on reconnect.
    this.logQueueOp("queued-for-ws", String(message.mutation_id));
  }

  // -----------------------------------------------------------------------
  // Full sync via HTTP
  // -----------------------------------------------------------------------

  private async loadPersistedSyncState(): Promise<void> {
    if (this.persistedSyncStateLoaded) return;

    try {
      const serverSeqMeta = await db.getSyncMeta("__server_seq");
      const persistedSeq = Number.parseInt(serverSeqMeta?.cursor ?? "", 10);
      if (Number.isFinite(persistedSeq) && persistedSeq > this.lastServerSeq) {
        this.lastServerSeq = persistedSeq;
      }
    } catch {
      // Best effort only.
    } finally {
      this.persistedSyncStateLoaded = true;
    }
  }

  private async getPersistedUserDataCursor(): Promise<number> {
    try {
      // Older web clients advanced this cursor without applying talk tracks.
      // Replay a complete snapshot once before trusting their high-water mark.
      const talkTrackCoverage = await db.getSyncMeta("__talk_tracks_user_data_v1");
      if (talkTrackCoverage?.cursor !== "1") return 0;
      const meta = await db.getSyncMeta("__user_data_version");
      const cursor = Number.parseInt(meta?.cursor ?? "", 10);
      return Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Check if local session notes contain empty shells that predate the last
   * successful full sync. Notes confirmed empty by a full sync (since=0) are
   * canonically empty on the server and should not trigger further recovery.
   */
  private async hasStaleEmptySessionNotes(): Promise<boolean> {
    try {
      // If a full sync (since=0) has already been completed, the server sent
      // every session note it has. Any notes still empty after that are
      // canonically empty — re-running full sync won't help.
      try {
        const meta = await db.getSyncMeta("__full_sync");
        if (meta?.last_sync_at && Number(meta.last_sync_at) > 0) {
          return false;
        }
      } catch {
        // If we can't read the marker, fall through to the heuristic.
      }

      const notes = await db.getAll(db.STORE_SESSION_NOTES);
      if (notes.length === 0) return false;

      for (const note of notes) {
        if (isEffectivelyEmptySessionNoteContent(note.content)) {
          return true;
        }
      }
    } catch {
      // Best effort heuristic only.
    }

    return false;
  }

  private async fetchAndStoreVaults(init: RequestInit): Promise<void> {
    const vaultsRes = await this.fetchWithTimeout(
      `${getApiBase()}/api/sync/vaults`,
      init,
      HTTP_SYNC_TIMEOUT_MS,
      "vault list",
    );
    if (!vaultsRes.ok) throw new Error(`Failed to fetch vaults: ${vaultsRes.status}`);
    const vaultsData = (await vaultsRes.json()) as { vaults: CloudVaultInfo[] };
    const vaults: LocalVault[] = vaultsData.vaults.map((v) => ({
      vault_id: v.vault_id,
      name: v.name,
      slug: v.slug ?? null,
      logo_url: v.logo_url,
      fiscal_year_config: v.fiscal_year_config,
      account_stages: v.account_stages,
      calendar_domain_rules: v.calendar_domain_rules ?? null,
      owner_email: v.owner_email,
      org_id: v.org_id,
      permission: v.permission,
      chunk_count: v.chunk_count,
      last_modified: v.last_modified,
    }));
    await db.putMany(db.STORE_VAULTS, vaults);
  }

  private async fetchAndApplyUserData(
    since: number,
    init: RequestInit,
    adminWorkspaceId?: string | null,
  ): Promise<UserDataSync> {
    const startedAt = performance.now();
    const userDataPath = adminWorkspaceId
      ? `/api/admin/workspaces/${encodeURIComponent(adminWorkspaceId)}/data`
      : "/api/sync/user-data";
    const userDataRes = await this.fetchWithTimeout(
      `${getApiBase()}${userDataPath}?since=${since}`,
      init,
      HTTP_SYNC_TIMEOUT_MS,
      `${adminWorkspaceId ? "admin workspace" : "user"} data since=${since}`,
    );
    if (!userDataRes.ok) throw new Error(`Failed to fetch user data: ${userDataRes.status}`);
    const userData = (await userDataRes.json()) as UserDataSync;
    const receivedAt = performance.now();
    await this.applyUserData(userData);
    console.info("[perf] Browser sync", {
      mode: since === 0 ? "snapshot" : "incremental",
      fetchMs: Math.round(receivedAt - startedAt),
      applyMs: Math.round(performance.now() - receivedAt),
      accounts: userData.accounts.length,
      sessions: userData.sessions.length,
      transcriptions: userData.transcriptions.length,
    });
    if (!adminWorkspaceId) {
      if (since === 0 && Array.isArray(userData.talk_tracks)) {
        await db.setSyncMeta({
          entity: "__talk_tracks_user_data_v1",
          last_sync_at: Date.now(),
          cursor: "1",
        });
      }
      await db.setSyncMeta({
        entity: "__user_data_version",
        last_sync_at: Date.now(),
        cursor: String(userData.server_version ?? since),
      });
    }

    return userData;
  }

  private async incrementalBootstrapSync(
    since: number,
    adminWorkspaceId?: string | null,
  ): Promise<UserDataSync> {
    const headers = this.authHeaders();
    const init = this.fetchInit(headers);

    if (!adminWorkspaceId) {
      await this.fetchAndStoreVaults(init);
    }
    const userData = await this.fetchAndApplyUserData(
      since,
      init,
      adminWorkspaceId,
    );

    await db.setSyncMeta({
      entity: "__incremental_bootstrap_sync",
      last_sync_at: Date.now(),
      cursor: String(since),
    });

    return userData;
  }

  private async fullSync(
    vaultIds: string[],
    adminWorkspaceId?: string | null,
  ): Promise<void> {
    const headers = this.authHeaders();
    const init = this.fetchInit(headers);

    if (!adminWorkspaceId) {
      await this.fetchAndStoreVaults(init);
    }
    if (adminWorkspaceId) {
      await this.clearLocalUserDataForAdminSnapshot();
    }
    const userData = await this.fetchAndApplyUserData(0, init, adminWorkspaceId);

    // Admin data already includes the complete workspace snapshot. Do not
    // call ordinary member endpoints while the snapshot is active.
    if (!adminWorkspaceId && !Array.isArray(userData.talk_tracks)) {
      for (const vaultId of vaultIds) {
        await this.syncVaultTalkTracks(vaultId, headers);
      }
    }

    await db.setSyncMeta({
      entity: "__full_sync",
      last_sync_at: Date.now(),
      cursor: null,
    });
    await db.del(db.STORE_SYNC_META, "__workspace_preview_pending");
    for (const vaultId of vaultIds) {
      await db.setSyncMeta({
        entity: `__empty_vault:${this.actorContext ?? ""}:${vaultId}`,
        last_sync_at: Date.now(),
        cursor: await db.hasVaultData([vaultId]) ? "0" : "1",
      });
    }
  }

  /** A bounded preview is not a sync checkpoint. History still pulls from
   * since=0, and only its successful application may advance the global cursor. */
  private async primeActiveWorkspace(vaultIds: string[]): Promise<void> {
    const vaultId = vaultIds[0];
    if (!vaultId) return;
    try {
      const response = await this.fetchWithTimeout(
        `${getApiBase()}/api/sync/user-data?since=0&bootstrap_vault_id=${encodeURIComponent(vaultId)}`,
        this.fetchInit(this.authHeaders()),
        5_000,
        "workspace preview",
      );
      // Older servers ignore unknown query parameters. Never apply their full
      // response twice or mistake it for a bounded preview during rollout.
      if (!response.ok) return;
      const data = (await response.json()) as UserDataSync & { bootstrap_preview?: boolean };
      if (data.bootstrap_preview !== true) return;
      await db.setSyncMeta({ entity: "__workspace_preview_pending", last_sync_at: Date.now(), cursor: this.actorContext });
      await this.applyUserData(data);
      window.dispatchEvent(new CustomEvent("ida:sync-data-changed", {
        detail: { reason: "workspace-preview", domains: ["accounts", "sessions", "account_tasks"] },
      }));
    } catch (error) {
      console.warn("[syncEngine] Workspace preview unavailable; continuing full sync", error);
    }
  }

  /** A preview intentionally omits bodies. Never expose that omission as an
   * empty editable note or transcript while the initial snapshot is arriving. */
  async ensurePreviewDetailsReady(): Promise<void> {
    if (!(await db.getSyncMeta("__workspace_preview_pending"))) return;
    if (this.startPromise) await this.startPromise;
    if (await db.getSyncMeta("__workspace_preview_pending")) {
      throw new Error("Workspace details are still updating. Please retry.");
    }
  }

  /**
   * Admin snapshots must never share user-data tables with the actor's normal
   * cache. The actor's cache is restored by a fresh sync after admin exit.
   */
  private async clearLocalUserDataForAdminSnapshot(): Promise<void> {
    const stores = [
      db.STORE_ACCOUNT_NOTES,
      db.STORE_ACCOUNT_TASKS,
      db.STORE_ACCOUNT_COMMENTS,
      db.STORE_ACCOUNT_STAGE_TRANSITIONS,
      db.STORE_SESSION_NOTES,
      db.STORE_TRANSCRIPTIONS,
      db.STORE_PINNED_RESOURCES,
      db.STORE_ACCOUNT_PEOPLE,
      db.STORE_SESSION_PEOPLE,
      db.STORE_PEOPLE,
      db.STORE_TALK_TRACKS,
      db.STORE_SESSIONS,
      db.STORE_ACCOUNTS,
    ] as const;
    for (const store of stores) {
      await db.clear(store);
    }
  }

  private disconnectRealtimeForAdminAccess(): void {
    this.authenticated = false;
    this.wsReady = false;
    this.connectedVaultKey = null;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(4000, "admin-read-only-snapshot");
      this.ws = null;
    }
  }

  private async syncVaultTalkTracks(
    vaultId: string,
    headers: Record<string, string>,
  ): Promise<void> {
    try {
      const fullRes = await this.fetchWithTimeout(
        `${getApiBase()}/api/sync/full`,
        {
          ...this.fetchInit(headers),
          method: "POST",
          body: JSON.stringify({ vault_id: vaultId }),
        },
        HTTP_SYNC_TIMEOUT_MS,
        `vault full sync ${vaultId}`,
      );
      if (!fullRes.ok) {
        console.warn(`[syncEngine] Failed to full-sync talk tracks for vault ${vaultId}: ${fullRes.status}`);
        return;
      }

      const fullData = (await fullRes.json()) as FullSyncVaultResponse;
      const remoteTracks = fullData.talk_tracks ?? [];
      const remotePeople = fullData.people ?? [];
      const remoteAccountPeople = fullData.account_people ?? [];
      const remoteSessionPeople = fullData.session_people ?? [];
      const localTracks = await db.getAll(db.STORE_TALK_TRACKS);
      const localById = new Map(localTracks.map((track) => [String(track.id), track]));

      // Merge non-destructively and by CRDT field clock. A delayed full-sync
      // response can have a newer envelope timestamp while still carrying an
      // older content field; record-level LWW would erase local pasted text.
      const merged: LocalTalkTrack[] = [];
      for (const track of remoteTracks) {
        const local = localById.get(String(track.id));
        if (
          local &&
          !local.crdt_state &&
          !track.crdt_state &&
          local.updated_at >= track.updated_at
        ) {
          continue;
        }

        const remoteRecord: LocalTalkTrack = {
          id: track.id,
          title: track.title,
          content: track.content,
          icon: track.icon ?? null,
          sort_order: track.sort_order,
          vault_id: track.vault_id,
          crdt_state: track.crdt_state ?? null,
          created_at: track.created_at,
          updated_at: track.updated_at,
        };
        merged.push(
          local
            ? (mergeTalkTrackSnapshots(
                local as unknown as Record<string, unknown>,
                remoteRecord as unknown as Record<string, unknown>,
              ) as unknown as LocalTalkTrack)
            : remoteRecord,
        );
      }

      if (merged.length > 0) {
        await db.putMany(db.STORE_TALK_TRACKS, merged);
      }

      if (remotePeople.length > 0) {
        // A full snapshot can arrive after a merge and primary-address change.
        // Remove redirected cards first to release their old unique email keys.
        for (const person of remotePeople) {
          for (const id of readPersonIdentity(person).merged_ids) {
            const local = await db.getById(db.STORE_PEOPLE, id);
            if (local?.vault_id === person.vault_id) await this.applyDelete("person", id);
          }
        }
        await db.putMany(
          db.STORE_PEOPLE,
          remotePeople.map((person) => ({
            id: person.id,
            vault_id: person.vault_id,
            canonical_email: String(person.canonical_email ?? "").trim().toLowerCase(),
            person_identity: person.person_identity ?? null,
            name: person.name ?? null,
            title: person.title ?? null,
            is_internal: person.is_internal ? 1 : 0,
            internal_user_email: person.internal_user_email ?? null,
            created_at: person.created_at,
            updated_at: person.updated_at,
            deleted: 0,
          })),
        );
      }

      if (remoteAccountPeople.length > 0) {
        await db.putMany(
          db.STORE_ACCOUNT_PEOPLE,
          remoteAccountPeople.map((link) => ({
            id: link.id,
            vault_id: link.vault_id,
            account_id: link.account_id,
            person_id: link.person_id,
            override_role: link.override_role ?? null,
            created_at: link.created_at,
            updated_at: link.updated_at,
            deleted: 0,
          })),
        );
      }

      if (remoteSessionPeople.length > 0) {
        await db.putMany(
          db.STORE_SESSION_PEOPLE,
          remoteSessionPeople.map((link) => ({
            id: link.id,
            vault_id: link.vault_id,
            session_id: link.session_id,
            person_id: link.person_id,
            response_status: link.response_status ?? null,
            is_self: link.is_self ? 1 : 0,
            attendees_omitted: link.attendees_omitted ? 1 : 0,
            source_event_id: link.source_event_id ?? null,
            created_at: link.created_at,
            updated_at: link.updated_at,
            deleted: 0,
          })),
        );
      }
    } catch {
      // Non-fatal: realtime catch-up can still reconcile eventually.
    }
  }

  private async applyUserData(
    data: UserDataSync,
  ): Promise<void> {
    const upsertUserData = async (entityType: string, records: Record<string, unknown>[]) => {
      if (records.length === 0) return;

      const adapter = getEntityAdapter(entityType);
      if (adapter && (entityType === "transcription" || entityType === "account_comment")) {
        // Keep malformed/legacy timestamps on the existing compatibility path.
        // Ordinary rows compare and write atomically in batches on the worker.
        const batch: Array<db.LocalTranscription | db.LocalAccountComment> = [];
        for (const record of records) {
          const id = String(record.id ?? "").trim();
          if (!id) continue;
          const converted = adapter.fromWireData(id, record);
          if (extractComparableTimestamp(record) !== null &&
              extractComparableTimestamp(record) === extractComparableTimestamp(converted as unknown as Record<string, unknown>)) {
            batch.push(converted as db.LocalTranscription | db.LocalAccountComment);
          } else {
            // Flush before the fallback to preserve order for duplicate IDs.
            await db.putSyncBatch(entityType === "transcription" ? db.STORE_TRANSCRIPTIONS : db.STORE_ACCOUNT_COMMENTS, batch);
            batch.length = 0;
            await this.applyUpsert(entityType, id, record);
          }
        }
        await db.putSyncBatch(entityType === "transcription" ? db.STORE_TRANSCRIPTIONS : db.STORE_ACCOUNT_COMMENTS, batch);
        return;
      }

      for (const record of records) {
        const id = String(record.id ?? "").trim();
        if (!id) continue;
        try {
          await this.applyUpsert(entityType, id, record);
        } catch (rowErr) {
          console.warn(
            `[syncEngine] applyUpsert failed for ${entityType} id=${id} vault_id=${String(record.vault_id ?? "")}:`,
            rowErr,
          );
          // Never advance a checkpoint past a row that failed to persist.
          throw rowErr;
        }
      }
    };

    for (const merge of data.account_merges ?? []) await db.prepareAccountMerge(merge);
    await upsertUserData("account", data.accounts);
    for (const merge of data.account_merges ?? []) await db.applyAccountMerge(merge);
    await upsertUserData("session", data.sessions);
    await upsertUserData("session_note", data.session_notes);
    await upsertUserData("account_note", data.account_notes);
    await upsertUserData("transcription", data.transcriptions);
    await upsertUserData("pinned_resource", data.pinned_resources);
    await upsertUserData("talk_track", data.talk_tracks ?? []);
    // Release retired primary-address uniqueness before applying a merged person's new primary.
    for (const id of data.deleted_person_ids ?? []) await this.applyDelete("person", id);
    await upsertUserData("person", data.people ?? []);
    await upsertUserData("account_person", data.account_people ?? []);
    await upsertUserData("session_person", data.session_people ?? []);
    await upsertUserData("account_task", data.account_tasks ?? []);
    await upsertUserData(
      "account_stage_transition",
      data.account_stage_transitions ?? [],
    );
    await upsertUserData("account_comment", data.account_comments ?? []);

    // Handle deletions
    for (const id of data.deleted_account_ids ?? []) await db.del(db.STORE_ACCOUNTS, id);
    for (const id of data.deleted_session_ids ?? []) await db.del(db.STORE_SESSIONS, id);
    // `deleted_note_ids` = account notes (v2 schema has distinct account_notes table).
    for (const id of data.deleted_note_ids ?? []) await db.del(db.STORE_ACCOUNT_NOTES, id);
    for (const id of data.deleted_session_note_ids ?? []) await db.del(db.STORE_SESSION_NOTES, id);
    for (const id of data.deleted_transcription_ids ?? []) await db.del(db.STORE_TRANSCRIPTIONS, id);
    for (const id of data.deleted_pinned_resource_ids ?? []) await db.del(db.STORE_PINNED_RESOURCES, id);
    for (const id of data.deleted_talk_track_ids ?? []) await this.applyDelete("talk_track", id);
    for (const id of data.deleted_account_person_ids ?? []) await db.del(db.STORE_ACCOUNT_PEOPLE, id);
    for (const id of data.deleted_session_person_ids ?? []) await db.del(db.STORE_SESSION_PEOPLE, id);
    for (const id of ((data as unknown as Record<string, string[]>).deleted_task_ids ?? [])) await db.del(db.STORE_ACCOUNT_TASKS, id);
    for (const id of ((data as unknown as Record<string, string[]>).deleted_comment_ids ?? [])) await db.del(db.STORE_ACCOUNT_COMMENTS, id);
  }

  // -----------------------------------------------------------------------
  // WebSocket connection
  // -----------------------------------------------------------------------

  private connect(vaultIds: string[]): void {
    if (this.destroyed || this.adminWorkspaceId || readAdminWorkspaceAccessSession()) return;

    const requestedVaultIds = [...new Set(vaultIds)].sort();
    const requestedVaultKey = requestedVaultIds.join(",");

    // Reuse only when current connection already targets the same vault set.
    // Workspace slug navigation can switch vaults while a socket is in flight.
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      if (this.connectedVaultKey === requestedVaultKey) {
        return;
      }

      try {
        this.ws.onclose = null;
        this.ws.close(4000, "vault-set-changed");
      } catch {
        // Ignore close errors before reconnecting.
      }
      this.ws = null;
      this.connectionId = null;
      this.clearHandshakeTimer();
      this.clearTimers();
    }

    this.authenticated = false;
    this.wsReady = false;
    this.pendingVaults = new Set(requestedVaultIds);
    this.subscribedVaults.clear();
    this.connectedVaultKey = requestedVaultKey;
    this.emitDiagnostics();

    const wsUrl = this.token
      ? `${getWsBase()}/api/realtime/ws?token=${encodeURIComponent(this.token)}`
      : `${getWsBase()}/api/realtime/ws`;
    this.ws = new WebSocket(wsUrl);

    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      if (this.destroyed) return;
      if (this.wsReady) return;

      const mode = this.useCookieAuth ? "cookie" : "token";
      this.lastError = `Realtime handshake timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms (${mode} auth)`;
      this.setStatus("error");
      this.emitDiagnostics();

      try {
        this.ws?.close(4001, "handshake-timeout");
      } catch {
        // Ignore close errors.
      }
    }, WS_HANDSHAKE_TIMEOUT_MS);

    this.ws.onopen = () => {
      console.log("[syncEngine] WebSocket connected");
      this.reconnectAttempt = 0;
      this.startPing();
      this.emitDiagnostics();
    };

    this.ws.onmessage = (event) => {
      this.handleMessage(event.data as string, vaultIds);
    };

    this.ws.onclose = () => {
      console.log("[syncEngine] WebSocket closed");
      this.connectedVaultKey = null;
      this.authenticated = false;
      this.wsReady = false;
      this.clearHandshakeTimer();
      this.clearTimers();
      this.setStatus("offline");
      this.scheduleReconnect(vaultIds);
      this.emitDiagnostics();
    };

    this.ws.onerror = (err) => {
      console.error("[syncEngine] WebSocket error:", err);
      this.lastError = String(err);
      this.emitDiagnostics();
    };
  }

  private reconcileCalendarFromWebhook(): void {
    if (this.adminWorkspaceId || readAdminWorkspaceAccessSession()) return;
    if (this.calendarReconcilePromise) {
      this.calendarReconcilePending = true;
      return;
    }

    this.calendarReconcilePromise = (async () => {
      do {
        this.calendarReconcilePending = false;
        try {
          const { handleCalendarChanged } = await import("./calendarSyncCoordinator");
          await handleCalendarChanged();
          window.dispatchEvent(
            new CustomEvent("ida:calendar-updated", {
              detail: { source: "websocket-calendar-reconciled" },
            }),
          );
        } catch (error) {
          console.warn("[syncEngine] CalendarChanged reconciliation failed:", error);
          window.dispatchEvent(
            new CustomEvent("ida:calendar-updated", {
              detail: { source: "websocket-calendar-reconcile-failed" },
            }),
          );
        }
      } while (this.calendarReconcilePending);

      this.calendarReconcilePromise = null;
    })();

    void this.calendarReconcilePromise;
  }

  private handleMessage(raw: string, vaultIds: string[]): void {
    let msg: SyncMessage;
    try {
      msg = JSON.parse(raw) as SyncMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "connected":
        this.connectionId = (msg as SyncMessageConnected).connection_id;
        this.authenticated = false;
        this.wsReady = false;
        this.emitDiagnostics();
        break;

      case "auth_ok":
        // Authenticated: subscribe to vaults and request catchup
        {
          const authenticatedActor = this.normalizeActorContext(
            (msg as SyncMessageAuthOk).email,
          );
          if (!authenticatedActor || authenticatedActor !== this.actorContext) {
            this.lastError =
              "Realtime authenticated as a different user; queued writes were quarantined.";
            this.authenticated = false;
            this.wsReady = false;
            try {
              this.ws?.close(4003, "auth-context-mismatch");
            } catch {
              // Ignore close errors while fencing a stale identity.
            }
            this.setStatus("error");
            this.emitDiagnostics();
            break;
          }
        }
        this.clearHandshakeTimer();
        this.authenticated = true;
        this.wsReady = false;
        this.pendingVaults = new Set(vaultIds);
        this.subscribedVaults.clear();
        this.lastError = null;
        this.emitDiagnostics();
        for (const vaultId of vaultIds) {
          this.wsSend({ type: "subscribe", vault_id: vaultId });
        }
        // In cookie mode, defer catch-up until HTTP bootstrap finishes so we
        // don't replay massive historical deltas while initial hydration is
        // still in progress.
        if (!this.useCookieAuth || this.httpBootstrapComplete) {
          this.requestCatchUp(vaultIds);
        }
        if (this.pendingVaults.size === 0) {
          this.wsReady = true;
          this.setStatus("synced");
          this.flushMutationQueue();
          this.emitDiagnostics();
        }
        break;

      case "auth_error":
        console.error("[syncEngine] Auth error:", (msg as SyncMessageAuthError).message);
        this.clearHandshakeTimer();
        this.authenticated = false;
        this.wsReady = false;
        this.lastError = (msg as SyncMessageAuthError).message;
        this.setStatus("error");
        this.emitDiagnostics();
        break;

      case "subscribed":
        const subscribedVaultId = (msg as SyncMessageSubscribed).vault_id;
        this.subscribedVaults.add(subscribedVaultId);
        this.pendingVaults.delete(subscribedVaultId);
        // Only mark "synced" once both WS subscription AND HTTP bootstrap are
        // complete. If HTTP bootstrap is still running, it will set "synced"
        // itself after writing all records to SQLite.
        if (this.authenticated && this.pendingVaults.size === 0) {
          this.clearHandshakeTimer();
          this.wsReady = true;
          if (this.httpBootstrapComplete || !this.useCookieAuth) {
            this.setStatus("synced");
          }
          this.flushMutationQueue();
        }
        this.emitDiagnostics();
        break;

      case "pong":
        break;

      case "calendar_changed": {
        console.log("[syncEngine] CalendarChanged received via WebSocket; reconciling calendar");
        const serverSeq = (msg as SyncMessageCalendarChanged).server_seq;
        this.updateServerSeq(serverSeq);
        this.reconcileCalendarFromWebhook();
        break;
      }

      // Entity mutations - apply to IndexedDB
      case "account_merged":
      case "account":
      case "session":
      case "account_note":
      case "session_note":
      case "account_task":
      case "account_stage_transition":
      case "account_comment":
      case "transcription":
      case "pinned_resource":
      case "person":
      case "account_person":
      case "session_person":
      case "talk_track":
        this.enqueueInboundDelta(msg);
        break;

      case "source":
      case "chunk":
        this.enqueueInboundDelta(msg as SyncMessageSource | SyncMessageChunk);
        break;

      case "vault": {
        // Vault metadata mutation — apply shared vault config if present
        const vaultMsg = msg as {
          type: string;
          action: string;
          id: string;
          data?: {
            account_stages?: unknown | null;
            calendar_domain_rules?: unknown | null;
            name?: string;
          };
          origin_connection_id?: string;
          server_seq?: number;
        };
        // Skip echoes from our own connection
        if (vaultMsg.origin_connection_id && vaultMsg.origin_connection_id === this.connectionId) {
          this.updateServerSeq(vaultMsg.server_seq);
          break;
        }
        this.updateServerSeq(vaultMsg.server_seq);
        if (vaultMsg.data?.account_stages !== undefined && vaultMsg.data.account_stages !== null) {
          this.applyVaultAccountStages(vaultMsg.id, vaultMsg.data.account_stages);
        }
        if (
          vaultMsg.data?.calendar_domain_rules !== undefined
          && vaultMsg.data.calendar_domain_rules !== null
        ) {
          this.applyVaultCalendarDomainRules(
            vaultMsg.id,
            vaultMsg.data.calendar_domain_rules,
          );
        }
        break;
      }

      default:
        // Ignore unsupported message types (presence, etc.)
        break;
    }
  }

  async installAccountMerges(redirects: db.AccountMerge[], account: Record<string, unknown>) {
    if (!redirects.length) throw new Error("Missing account merge redirects");
    for (const redirect of redirects) await db.prepareAccountMerge(redirect);
    await this.applyUpsert("account", redirects[0].target_id, account);
    for (const redirect of redirects) await db.applyAccountMerge(redirect);
    window.dispatchEvent(new CustomEvent("ida:sync-data-changed", { detail: { reason: "account-merge", domains: ["accounts","sessions","account_tasks","account_comments","account_notes","account_stage_transitions","pinned_resources","people"] } }));
  }

  private enqueueInboundDelta(msg: SyncMessage): void {
    this.inboundDeltaQueue = this.inboundDeltaQueue
      .then(async () => {
        const type = (msg as { type?: string }).type;
        if (type === "source" || type === "chunk") {
          this.applyVaultDocsDelta(msg as SyncMessageSource | SyncMessageChunk);
          return;
        }
        if (type === "account_merged") {
          if (this.adminWorkspaceId || readAdminWorkspaceAccessSession()) return;
          const { redirect, account, server_seq } = msg as unknown as {
            redirect: db.AccountMerge; account: Record<string, unknown>; server_seq: number;
          };
          await this.installAccountMerges([redirect], account);
          this.updateServerSeq(server_seq);
          return;
        }
        await this.applyDelta(msg);
      })
      .catch((error) => {
        console.error("[syncEngine] inbound delta queue error:", error);
      });
  }

  private async applyDelta(msg: SyncMessage): Promise<void> {
    if (this.adminWorkspaceId || readAdminWorkspaceAccessSession()) return;
    const m = msg as { type: string; action: string; id: string; data?: Record<string, unknown>; server_seq?: number };

    if (typeof m.data?.account_id === "string" && m.data.account_id) {
      const target = await db.resolveMergedAccount(m.data.account_id, typeof m.data.vault_id === "string" ? m.data.vault_id : null);
      if (target) m.data = { ...m.data, account_id: target };
    }

    const isDebugType = m.type === "account" || m.type === "session" || m.type === "account_task";

    // Track server_seq for catch-up cursors, but do NOT drop messages with
    // lower seq numbers. Mutations can arrive out of order because the same
    // data may be delivered via WebSocket broadcast AND HTTP-push NOTIFY on
    // different paths with different seq values. The LWW timestamp check in
    // applyUpsert safely handles duplicates.
    // We still update the high-water mark so catch-up requests start from the
    // right cursor.

    // Skip echoes from our own connection
    if (
      "origin_connection_id" in msg &&
      (msg as Record<string, unknown>).origin_connection_id === this.connectionId
    ) {
      if (isDebugType && this.debugEnabled) {
        console.warn(`[syncEngine:applyDelta] DROPPED echo type=${m.type} id=${m.id}`);
      }
      this.updateServerSeq(m.server_seq);
      return;
    }

    // Do not suppress by device_id. Browser tabs share the same device_id via
    // localStorage, so device-level suppression breaks cross-tab propagation.
    // origin_connection_id already handles self-echo suppression safely.

    let applied = false;
    try {
      if (m.action === "delete") {
        await this.applyDelete(m.type, m.id);
        applied = true;
      } else if (m.data) {
        // The server computes a canonical updated_at from server_ts but the
        // broadcast payload still carries the original client timestamp. Stamp
        // the server-authoritative timestamp into the data so the LWW check in
        // applyUpsert sees the newer value and doesn't silently drop the update.
        const serverTs = (msg as Record<string, unknown>).server_ts;
        if (typeof serverTs === "number" && serverTs > 0) {
          const serverUpdatedAt = serverTs > 100_000_000_000 ? Math.floor(serverTs / 1000) : serverTs;
          const dataUpdatedAt = normalizeComparableTimestamp(m.data.updated_at);
          if (dataUpdatedAt === null || serverUpdatedAt > dataUpdatedAt) {
            m.data = { ...m.data, updated_at: serverUpdatedAt };
          }
        }
        await this.applyUpsert(m.type, m.id, m.data);
        applied = true;
      } else if (m.type === "talk_track") {
        // Defensive recovery: some deployments can deliver lightweight realtime
        // signals without inline mutation data. Rehydrate talk tracks from the
        // server so cross-tab edits still materialize immediately.
        await this.rehydrateTalkTracksFromServer();
        applied = true;
      }
    } catch (err) {
      console.error(`[syncEngine] Failed to apply delta ${m.type}/${m.id}:`, err);
    }

    if (!applied) {
      this.updateServerSeq(m.server_seq);
      return;
    }

    // Notify UI components about the data change
    const adapter = getEntityAdapter(m.type);
    if (adapter?.queryDomains?.length) {
      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: { reason: "realtime-delta", domains: adapter.queryDomains },
        }),
      );
    }

    this.updateServerSeq(m.server_seq);
  }

  private async rehydrateTalkTracksFromServer(): Promise<void> {
    const headers = this.authHeaders();
    const subscribedVaultIds = Array.from(this.subscribedVaults);
    const localVaultIds = subscribedVaultIds.length > 0
      ? subscribedVaultIds
      : (await db.getAll(db.STORE_VAULTS)).map((v) => v.vault_id);

    for (const vaultId of localVaultIds) {
      await this.syncVaultTalkTracks(vaultId, headers);
    }
  }

  private async applyUpsert(
    entityType: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const adapter = getEntityAdapter(entityType);
    if (!adapter) return;

    const existingById = (await db.getById(adapter.storeName, id)) as
      | Record<string, unknown>
      | null
      | undefined;
    let sessionNoteAliases: Record<string, unknown>[] = [];
    if (entityType === "session_note") {
      const sessionId = String(data.session_id ?? "").trim();
      if (sessionId) {
        sessionNoteAliases = (await db.getAllByIndex(
          db.STORE_SESSION_NOTES,
          "by_session_id",
          sessionId,
        )) as unknown as Record<string, unknown>[];
      }
    }
    const existing =
      existingById ??
      sessionNoteAliases
        .slice()
        .sort(
          (a, b) =>
            Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0),
        )[0];
    const canonicalizesSessionNoteAlias =
      entityType === "session_note" &&
      sessionNoteAliases.some((note) => String(note.id) !== id);
    const incomingTs = extractComparableTimestamp(data);
    const localTs = extractComparableTimestamp(existing ?? null);
    const allowSessionNoteRecovery = (() => {
      if (entityType !== "session_note" || !existing) return false;
      const localEmpty = isEffectivelyEmptySessionNoteContent(existing.content);
      const incomingEmpty = isEffectivelyEmptySessionNoteContent(data.content);
      return localEmpty && !incomingEmpty;
    })();

    // Prefer local state when it's at least as recent as the incoming data.
    // This prevents full-sync or delayed realtime payloads from overwriting
    // local mutations that haven't propagated to the server yet (e.g.
    // link_session_to_account followed by immediate page refresh).
    if (incomingTs !== null && localTs !== null && incomingTs <= localTs) {
      const allowAccountTaskApply =
        entityType === "account_task" &&
        shouldApplyAccountTaskDespiteTimestamp(existing ?? null, data, incomingTs, localTs);
      const allowApply =
        allowAccountTaskApply ||
        allowSessionNoteRecovery ||
        canonicalizesSessionNoteAlias ||
        entityType === "talk_track";

      if (allowAccountTaskApply && this.debugEnabled) {
        console.warn(
          `[syncEngine:applyUpsert] OVERRIDE LWW via CRDT type=${entityType} id=${id} incomingTs=${incomingTs} localTs=${localTs} existing_status=${String(existing?.status ?? "n/a")} incoming_status=${String(data.status ?? "n/a")}`,
        );
      }

      if (!allowApply) {
      if (
        this.debugEnabled &&
        (entityType === "account" || entityType === "session" || entityType === "account_task")
      ) {
        console.warn(`[syncEngine:applyUpsert] DROPPED LWW type=${entityType} id=${id} incomingTs=${incomingTs} localTs=${localTs} existing_status=${String(existing?.status ?? existing?.stage ?? "n/a")} incoming_status=${String(data.status ?? data.stage ?? "n/a")}`);
      }
      return;
      }
    }

    if (entityType === "talk_track" && existing) {
      data = mergeTalkTrackSnapshots(existing, data);
    }

    if (
      this.debugEnabled &&
      (entityType === "account" || entityType === "session" || entityType === "account_task")
    ) {
      console.warn(`[syncEngine:applyUpsert] APPLYING type=${entityType} id=${id} incomingTs=${incomingTs} localTs=${localTs} hasExisting=${!!existing} status=${String(data.status ?? "n/a")}`);
    }

    if (entityType === "account") {
      const incomingVaultId = String(data.vault_id ?? "").trim();
      if (!incomingVaultId) {
        const existingVaultId = String(existing?.vault_id ?? "").trim();
        if (existingVaultId) {
          data = { ...data, vault_id: existingVaultId };
        } else {
          if (this.debugEnabled) {
            console.warn(
              `[syncEngine:applyUpsert] skipping account without vault_id id=${id}`,
            );
          }
          return;
        }
      }

      const existingCustomPropertiesRaw =
        typeof existing?.custom_properties === "string"
          ? existing.custom_properties
          : "";
      const existingCustomProperties = existingCustomPropertiesRaw.trim();
      if (
        existingCustomProperties &&
        (data.custom_properties === undefined || data.custom_properties === null)
      ) {
        data = { ...data, custom_properties: existingCustomPropertiesRaw };
      }
    }

    // Deduplicate sessions by owner-scoped calendar_event_id. Google event ids
    // are not authoritative across users' calendar copies, so never collapse
    // another user's linked session into this one.
    if (entityType === "session" && !existing) {
      const eventId = String(data.calendar_event_id ?? "").trim();
      const incomingOwner = String(data.owner_email ?? "").trim().toLowerCase();
      if (eventId && incomingOwner) {
        const locals = await db.getAllByIndex(db.STORE_SESSIONS, "calendar_event_id", eventId);
        for (const dup of locals) {
          const dupId = String((dup as unknown as Record<string, unknown>).id);
          const dupOwner = String((dup as unknown as Record<string, unknown>).owner_email ?? "")
            .trim()
            .toLowerCase();
          if (dupId !== id && dupOwner === incomingOwner) {
            await db.del(db.STORE_SESSIONS, dupId);
          }
        }
      }
    }

    if (entityType === "person" && existing && data.person_identity == null) {
      data = { ...data, person_identity: existing.person_identity };
    }
    const record = adapter.fromWireData(id, data);
    await db.put(adapter.storeName, record);

    if (entityType === "session_note") {
      for (const alias of sessionNoteAliases) {
        const aliasId = String(alias.id ?? "");
        if (aliasId && aliasId !== id) {
          await db.del(db.STORE_SESSION_NOTES, aliasId);
        }
      }
    }
  }

  private async applyDelete(entityType: string, id: string): Promise<void> {
    const adapter = getEntityAdapter(entityType);
    if (!adapter) return;

    await db.del(adapter.storeName, id);

    if (entityType === "person") {
      const accountPeople = await db.getAll(db.STORE_ACCOUNT_PEOPLE);
      for (const link of accountPeople) {
        if (link.person_id === id) {
          await db.del(db.STORE_ACCOUNT_PEOPLE, link.id);
        }
      }

      const sessionPeople = await db.getAll(db.STORE_SESSION_PEOPLE);
      for (const link of sessionPeople) {
        if (link.person_id === id) {
          await db.del(db.STORE_SESSION_PEOPLE, link.id);
        }
      }
    }
  }

  private applyVaultDocsDelta(msg: SyncMessageSource | SyncMessageChunk): void {
    if (msg.origin_connection_id && msg.origin_connection_id === this.connectionId) {
      this.updateServerSeq(msg.server_seq);
      return;
    }

    window.dispatchEvent(
      new CustomEvent("ida:sync-data-changed", {
        detail: { reason: "realtime-vault-docs-delta", domains: ["sources", "workspace"] },
      }),
    );
    window.dispatchEvent(new CustomEvent("ida:sources-updated", { detail: {} }));

    this.updateServerSeq(msg.server_seq);
  }

  // -----------------------------------------------------------------------
  // CatchUp: request missed mutations via WS
  // -----------------------------------------------------------------------

  private requestCatchUp(vaultIds: string[]): void {
    const catchUp: SyncMessageCatchUp = {
      type: "catch_up",
      user_since_seq: this.lastServerSeq,
      vaults: vaultIds.map((vault_id) => ({ vault_id, since_seq: this.lastServerSeq })),
    };
    this.wsSend(catchUp);
  }

  // -----------------------------------------------------------------------
  // Mutation queue (offline support)
  // -----------------------------------------------------------------------

  private async enqueueMutation(
    payload: string,
    ownerContext: string,
  ): Promise<number> {
    return db.enqueueQueuedMutation(payload, Date.now(), ownerContext);
  }

  private async flushMutationQueue(): Promise<void> {
    if (!this.wsReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.flushing) return;

    this.flushing = true;
    this.flushAttempts++;
    this.emitDiagnostics();

    let delivered = 0;
    let failed = 0;

    try {
      const ownerContext = this.actorContext;
      if (!ownerContext) return;
      const queued = await db.getQueuedMutationsOrdered(ownerContext);
      console.info(`[syncEngine:flush] queueLength=${queued.length} attempt=${this.flushAttempts}`);

      for (const item of queued) {
        if (!this.wsReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
          break;
        }

        try {
          this.ws.send(item.payload);
          const parsed = JSON.parse(item.payload) as { mutation_id?: string };
          this.logQueueOp("flush-delivered", String(parsed.mutation_id ?? "unknown"));
          delivered++;
          if (item.id != null) {
            await db.del(db.STORE_MUTATION_QUEUE, item.id);
          }
          this.emitDiagnostics();
        } catch {
          const parsed = JSON.parse(item.payload) as { mutation_id?: string };
          this.logQueueOp("flush-send-failed", String(parsed.mutation_id ?? "unknown"));
          failed++;
          break;
        }
      }

      console.info(`[syncEngine:flush] delivered=${delivered} failed=${failed} lastSeq=${this.lastServerSeq}`);
    } finally {
      this.flushing = false;
    }
  }

  private logQueueOp(op: string, mutationId: string): void {
    if (this.debugEnabled) {
      console.info(`[syncEngine:queue] op=${op} mutation=${mutationId}`);
    }
  }

  // -----------------------------------------------------------------------
  // Server seq tracking
  // -----------------------------------------------------------------------

  private updateServerSeq(seq?: number): void {
    if (seq != null && seq > this.lastServerSeq) {
      this.lastServerSeq = seq;
      // Persist async, don't block
      db.setSyncMeta({
        entity: "__server_seq",
        last_sync_at: Date.now(),
        cursor: String(seq),
      }).catch(() => {});
      this.emitDiagnostics();
    }
  }

  /**
   * Apply account_stages from a realtime vault mutation to local config.
   */
  private applyVaultAccountStages(vaultId: string, accountStages: unknown): void {
    try {
      const raw = localStorage.getItem("ida_workspace_config");
      if (!raw) return;
      const config = JSON.parse(raw) as {
        active_vaults?: Array<{ vault_id?: string }>;
        account_stages?: unknown;
        [key: string]: unknown;
      };
      // Only apply if this vault is our active vault
      const activeVaultId = config.active_vaults?.[0]?.vault_id;
      if (activeVaultId !== vaultId) return;

      config.account_stages = accountStages;
      localStorage.setItem("ida_workspace_config", JSON.stringify(config));

      // Patch the in-memory cloud vault cache so the next get_workspace_config
      // call doesn't overwrite this realtime update with stale cached data.
      import("./platform").then(({ patchCachedCloudVaultStages }) => {
        patchCachedCloudVaultStages(vaultId, accountStages);
      }).catch(() => {});

      window.dispatchEvent(new CustomEvent("workspace-config-updated", { detail: {} }));
      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: { reason: "vault-stages-updated", domains: ["accounts"] },
        }),
      );
      console.log("[syncEngine] Applied realtime account_stages update for vault", vaultId);
    } catch (e) {
      console.warn("[syncEngine] Failed to apply vault account_stages:", e);
    }
  }

  /**
   * Apply calendar_domain_rules from a realtime vault mutation to local config.
   */
  private applyVaultCalendarDomainRules(vaultId: string, calendarDomainRules: unknown): void {
    try {
      const raw = localStorage.getItem("ida_workspace_config");
      if (!raw) return;
      const config = JSON.parse(raw) as {
        active_vaults?: Array<{ vault_id?: string }>;
        calendar_domain_rules?: unknown;
        [key: string]: unknown;
      };
      const activeVaultId = config.active_vaults?.[0]?.vault_id;
      if (activeVaultId !== vaultId) return;

      config.calendar_domain_rules = calendarDomainRules;
      localStorage.setItem("ida_workspace_config", JSON.stringify(config));

      import("./platform").then(({ patchCachedCloudVaultDomainRules }) => {
        patchCachedCloudVaultDomainRules(vaultId, calendarDomainRules);
      }).catch(() => {});

      window.dispatchEvent(new CustomEvent("workspace-config-updated", { detail: {} }));
      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: { reason: "vault-calendar-domain-rules-updated", domains: ["calendar", "accounts"] },
        }),
      );
      console.log("[syncEngine] Applied realtime calendar_domain_rules update for vault", vaultId);
    } catch (e) {
      console.warn("[syncEngine] Failed to apply vault calendar_domain_rules:", e);
    }
  }

  private async fetchHeadSeq(): Promise<number> {
    const headers = this.authHeaders();
    const res = await this.fetchWithTimeout(
      `${getApiBase()}/api/sync/catchup/head`,
      this.fetchInit(headers),
      HTTP_SYNC_TIMEOUT_MS,
      "catchup head",
    );
    if (!res.ok) return 0;
    const data = (await res.json()) as CatchUpHeadResponse;
    return data.head_seq;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    label: string,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") {
        throw new Error(`Sync request timed out after ${timeoutMs}ms (${label})`);
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  private async hasVaultScopedLocalData(vaultIds: string[]): Promise<boolean> {
    const scopedIds = vaultIds.filter((vaultId) => vaultId.trim().length > 0);
    if (await db.hasVaultData(scopedIds)) return true;
    if (!scopedIds.length) return false;
    const emptyMarkers = await Promise.all(scopedIds.map((vaultId) =>
      db.getSyncMeta(`__empty_vault:${this.actorContext ?? ""}:${vaultId}`),
    ));
    return emptyMarkers.every((marker) => marker?.cursor === "1");
  }

  private async hasLocalBootstrapState(vaultIds: string[]): Promise<boolean> {
    try {
      if (await this.hasVaultScopedLocalData(vaultIds)) {
        return true;
      }

      const [fullSyncMeta, userDataMeta] = await Promise.all([
        db.getSyncMeta("__full_sync").catch(() => null),
        db.getSyncMeta("__user_data_version").catch(() => null),
      ]);

      return Boolean(
        (fullSyncMeta?.last_sync_at && Number(fullSyncMeta.last_sync_at) > 0) ||
        (userDataMeta?.last_sync_at && Number(userDataMeta.last_sync_at) > 0)
      );
    } catch {
      return false;
    }
  }

  // -----------------------------------------------------------------------
  // WebSocket helpers
  // -----------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private wsSend(msg: Record<string, any>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private startPing(): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      this.wsSend({ type: "ping" });
    }, PING_INTERVAL_MS);
  }

  private scheduleReconnect(vaultIds: string[]): void {
    if (this.destroyed || this.adminWorkspaceId || readAdminWorkspaceAccessSession()) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this.reconnectAttempt,
      RECONNECT_MAX_MS,
    );
    this.reconnectAttempt++;
    console.log(`[syncEngine] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);
    this.emitDiagnostics();
    this.reconnectTimer = setTimeout(() => {
      this.connect(vaultIds);
    }, delay);
  }

  private emitDiagnostics(): void {
    if (this.diagnosticsListeners.size === 0) return;
    void this.getDiagnostics().then((d) => {
      for (const listener of this.diagnosticsListeners) {
        try {
          listener(d);
        } catch {
          // Ignore listener errors
        }
      }
    });
  }

  private clearTimers(): void {
    this.clearPingTimer();
    this.clearHandshakeTimer();
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer != null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer != null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  // -----------------------------------------------------------------------
  // Auth / device helpers
  // -----------------------------------------------------------------------

  private authHeaders(): Record<string, string> {
    if (this.useCookieAuth) {
      return { "Content-Type": "application/json" };
    }
    return {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
    };
  }

  /** Returns fetch init options — includes credentials for cookie auth. */
  private fetchInit(headers: Record<string, string>): RequestInit {
    const init: RequestInit = { headers };
    if (this.useCookieAuth) init.credentials = "include";
    return init;
  }

  private normalizeActorContext(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return normalized.length > 0 ? normalized : null;
  }

  private async fetchCookieActorContext(): Promise<string> {
    const response = await fetch(`${getApiBase()}/api/auth/me`, {
      credentials: "include",
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(
        `Cannot establish sync identity (/api/auth/me returned ${response.status})`,
      );
    }
    const body = (await response.json()) as { email?: unknown };
    const actorContext = this.normalizeActorContext(body.email);
    if (!actorContext) {
      throw new Error("Cannot establish sync identity: authenticated email is missing");
    }
    return actorContext;
  }

  private closeRealtimeForContextChange(reason: string): void {
    this.authenticated = false;
    this.wsReady = false;
    this.connectedVaultKey = null;
    this.connectionId = null;
    this.pendingVaults.clear();
    this.subscribedVaults.clear();
    this.clearTimers();
    this.clearHandshakeTimer();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close(4002, reason);
      } catch {
        // Best effort: the ownership fence below still prevents queue replay.
      }
      this.ws = null;
    }
  }

  private async transitionActorContext(nextActorContext: string): Promise<void> {
    const persistedActor =
      (await db.getSyncMeta("__actor_context"))?.cursor ?? null;
    const actorChanged =
      (this.actorContext !== null && this.actorContext !== nextActorContext) ||
      persistedActor !== nextActorContext;

    if (actorChanged) {
      this.closeRealtimeForContextChange("actor-context-changed");
      this.persistedSyncStateLoaded = false;
      this.lastServerSeq = 0;
      this.lastCookieStartKey = null;
      this.lastCookieSyncAt = 0;
      this.httpBootstrapComplete = false;
      await db.setSyncMeta({ entity: "__full_sync", last_sync_at: 0, cursor: null });
      await db.setSyncMeta({
        entity: "__server_seq",
        last_sync_at: Date.now(),
        cursor: "0",
      });
      await db.setSyncMeta({
        entity: "__user_data_version",
        last_sync_at: Date.now(),
        cursor: "0",
      });
    }

    this.actorContext = nextActorContext;
    await db.setSyncMeta({
      entity: "__actor_context",
      last_sync_at: Date.now(),
      cursor: nextActorContext,
    });
  }

  private async requireCurrentMutationContext(): Promise<string> {
    const expectedActor = this.actorContext;
    if (!expectedActor) {
      throw new Error("Sync identity is not initialized; mutation was not queued");
    }

    if (this.useCookieAuth) {
      const authenticatedActor = await this.fetchCookieActorContext();
      if (authenticatedActor !== expectedActor) {
        this.closeRealtimeForContextChange("actor-context-mismatch");
        this.lastError =
          `Sync identity changed from ${expectedActor} to ${authenticatedActor}; ` +
          "the write was fenced until the new profile finishes loading.";
        this.setStatus("error");
        this.emitDiagnostics();
        throw new Error(this.lastError);
      }
    }

    return expectedActor;
  }

  private getOrCreateDeviceId(): string {
    const key = "ida_device_id";
    let id = localStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(key, id);
    }
    return id;
  }

  // -----------------------------------------------------------------------
  // Status management
  // -----------------------------------------------------------------------

  private setStatus(newStatus: SyncStatus): void {
    if (this.status === newStatus) return;
    this.status = newStatus;
    for (const listener of this.listeners) {
      try {
        listener(newStatus);
      } catch {
        // Ignore listener errors
      }
    }
    // Emit browser events so BottomBar and other components pick up the change
    window.dispatchEvent(new CustomEvent("ida:realtime-status-changed", { detail: { status: newStatus } }));
    if (newStatus === "synced") {
      window.dispatchEvent(new CustomEvent("ida:sync-completed", { detail: {} }));
    }
    this.emitDiagnostics();
  }
}

// ---------------------------------------------------------------------------
// Singleton export
// ---------------------------------------------------------------------------

/** The global sync engine instance. */
export const syncEngine = new SyncEngine();
