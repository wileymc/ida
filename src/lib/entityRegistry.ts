/**
 * Entity Registry — registration-based sync entity adapters.
 *
 * Instead of hardcoded switch/case branches in syncEngine.ts for each entity,
 * entities register adapters that define:
 * - How to convert wire data into a local record and upsert it (applyUpsert)
 * - Which store to delete from (storeName)
 * - Which sync domains to notify for query invalidation (queryDomains)
 * - How to build an HTTP push record for PushUserDataRequest (httpPushField / httpDeleteField)
 *
 * To add a new entity, call registerEntity() with the entity config and
 * it will automatically participate in:
 * - Inbound delta application (applyUpsert / applyDelete)
 * - Outbound mutation queueing
 * - Query invalidation via sync-data-changed events
 */

import type { StoreName, StoreTypes } from "./sqlitedb";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Scope of an entity for sync purposes. */
export type EntityScope = "user" | "vault";

/**
 * Configuration for a single syncable entity.
 *
 * Generic parameter S is the store name this entity maps to.
 */
export interface EntityAdapter<S extends StoreName = StoreName> {
  /** Wire protocol entity type name (e.g. "account_task"). */
  entityType: string;

  /** SQLite store to read/write records. */
  storeName: S;

  /** Sync scope: "user" entities come via user-data, "vault" entities via vault sync. */
  scope: EntityScope;

  /** Sync domains to include in sync-data-changed events. */
  queryDomains: string[];

  /**
   * Convert wire data into a typed local record suitable for sqlitedb.put().
   * `id` is the entity's primary key from the wire message.
   */
  fromWireData: (id: string, data: Record<string, unknown>) => StoreTypes[S];

  /**
   * Field name in PushUserDataRequest for upsert records.
   * If null, the entity doesn't support HTTP push (uses WS queue instead).
   */
  httpPushField: string | null;

  /**
   * Field name in PushUserDataRequest for deleted IDs.
   * If null, deletes are queued for WebSocket only.
   */
  httpDeleteField: string | null;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const registry = new Map<string, EntityAdapter>();

/**
 * Register a sync entity adapter.
 * After registration, the entity automatically participates in:
 * - syncEngine inbound delta handling (applyUpsert / applyDelete)
 * - syncEngine outbound HTTP push mapping
 * - Query invalidation via domain events
 */
export function registerEntity<S extends StoreName>(adapter: EntityAdapter<S>): void {
  if (registry.has(adapter.entityType)) {
    console.warn(`[entityRegistry] Overwriting existing adapter for "${adapter.entityType}"`);
  }
  registry.set(adapter.entityType, adapter as unknown as EntityAdapter);
}

/** Look up an adapter by wire entity type. */
export function getEntityAdapter(entityType: string): EntityAdapter | undefined {
  return registry.get(entityType);
}

/** Get all registered entity type names. */
export function getRegisteredEntityTypes(): string[] {
  return Array.from(registry.keys());
}

/** Get all registered adapters. */
export function getAllAdapters(): EntityAdapter[] {
  return Array.from(registry.values());
}

// ---------------------------------------------------------------------------
// Built-in entity registrations
// ---------------------------------------------------------------------------

import {
  STORE_ACCOUNTS,
  STORE_SESSIONS,
  STORE_SESSION_NOTES,
  STORE_ACCOUNT_NOTES,
  STORE_TRANSCRIPTIONS,
  STORE_PINNED_RESOURCES,
  STORE_ACCOUNT_TASKS,
  STORE_ACCOUNT_STAGE_TRANSITIONS,
  STORE_ACCOUNT_COMMENTS,
  STORE_TALK_TRACKS,
  STORE_PEOPLE,
  STORE_ACCOUNT_PEOPLE,
  STORE_SESSION_PEOPLE,
} from "./sqlitedb";
import type {
  LocalAccount,
  LocalSession,
  LocalSessionNote,
  LocalAccountNote,
  LocalTranscription,
  LocalPinnedResource,
  LocalAccountTask,
  LocalAccountStageTransition,
  LocalAccountComment,
  LocalTalkTrack,
  LocalPerson,
  LocalAccountPerson,
  LocalSessionPerson,
} from "./sqlitedb";

function normalizeNullableId(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeUnixSeconds(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value > 100_000_000_000) {
    return Math.floor(value / 1000);
  }
  return Math.floor(value);
}

function normalizeAssignees(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(
      new Set(
        value
          .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
          .filter(Boolean)
      )
    );
  }

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(
            parsed
              .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
              .filter(Boolean)
          )
        );
      }
    } catch {
      // ignore malformed assignees payload and fall through to empty.
    }
  }

  return [];
}

function normalizeCrdtState(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return null;
    }
  }

  return null;
}

// --- account ---
registerEntity<typeof STORE_ACCOUNTS>({
  entityType: "account",
  storeName: STORE_ACCOUNTS,
  scope: "user",
  queryDomains: ["accounts"],
  httpPushField: "accounts",
  httpDeleteField: "deleted_account_ids",
  fromWireData: (id, data): LocalAccount => ({
    id,
    slug: (data.slug as string) ?? null,
    name: (data.name as string) ?? "",
    domain: (data.domain as string) ?? null,
    industry: (data.industry as string) ?? null,
    stage: (data.stage as string) ?? null,
    disqualified_reason: (data.disqualified_reason as string) ?? null,
    estimated_deal_size: (data.estimated_deal_size as number) ?? null,
    priority: (data.priority as string) ?? null,
    people_overrides: (data.people_overrides as string) ?? null,
    custom_properties: (data.custom_properties as string) ?? null,
    assignees: normalizeAssignees(data.assignees),
    vault_id: (data.vault_id as string) ?? null,
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- session ---
registerEntity<typeof STORE_SESSIONS>({
  entityType: "session",
  storeName: STORE_SESSIONS,
  scope: "user",
  queryDomains: ["sessions"],
  httpPushField: "sessions",
  httpDeleteField: "deleted_session_ids",
  fromWireData: (id, data): LocalSession => ({
    id,
    account_id: normalizeNullableId(data.account_id),
    vault_id: normalizeNullableId(data.vault_id),
    owner_email: (data.owner_email as string) ?? null,
    title: (data.title as string) ?? null,
    slug: (data.slug as string) ?? null,
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    ended_at: (data.ended_at as number) ?? null,
    total_duration: (data.total_duration as number) ?? null,
    metadata: (data.metadata as string) ?? null,
    calendar_event_id: (data.calendar_event_id as string) ?? null,
    calendar_event_status: (data.calendar_event_status as string) ?? null,
    calendar_event_summary: (data.calendar_event_summary as string) ?? null,
    calendar_event_start: (data.calendar_event_start as string) ?? null,
    calendar_event_end: (data.calendar_event_end as string) ?? null,
    meeting_class: (data.meeting_class as "internal" | "partner" | "external" | null) ?? null,
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- session_note ---
registerEntity<typeof STORE_SESSION_NOTES>({
  entityType: "session_note",
  storeName: STORE_SESSION_NOTES,
  scope: "user",
  queryDomains: ["session_notes"],
  httpPushField: "session_notes",
  httpDeleteField: "deleted_session_note_ids",
  fromWireData: (id, data): LocalSessionNote => ({
    id,
    session_id: normalizeNullableId(data.session_id),
    title: (data.title as string) ?? null,
    content: (data.content as string) ?? "",
    crdt_state: normalizeCrdtState(data.crdt_state),
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- account_note ---
// NOTE: account notes live in a separate `account_notes` table (distinct from
// session `notes`). Route the adapter to STORE_ACCOUNT_NOTES so inbound deltas
// write to the correct table with the correct column shape.
registerEntity<typeof STORE_ACCOUNT_NOTES>({
  entityType: "account_note",
  storeName: STORE_ACCOUNT_NOTES,
  scope: "user",
  queryDomains: ["account_notes"],
  httpPushField: "account_notes",
  httpDeleteField: "deleted_note_ids",
  fromWireData: (id, data): LocalAccountNote => ({
    id,
    account_id: normalizeNullableId(data.account_id) ?? "",
    title: (data.title as string) ?? null,
    content: (data.content as string) ?? "",
    crdt_state: normalizeCrdtState(data.crdt_state),
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- transcription ---
registerEntity<typeof STORE_TRANSCRIPTIONS>({
  entityType: "transcription",
  storeName: STORE_TRANSCRIPTIONS,
  scope: "user",
  queryDomains: ["sessions"],
  httpPushField: "transcriptions",
  httpDeleteField: "deleted_transcription_ids",
  fromWireData: (id, data): LocalTranscription => ({
    id,
    session_id: (data.session_id as string) ?? "",
    speaker: (data.speaker as string) ?? "",
    content: (data.content as string) ?? "",
    timestamp: normalizeUnixSeconds(data.timestamp, 0),
  }),
});

// --- pinned_resource ---
registerEntity<typeof STORE_PINNED_RESOURCES>({
  entityType: "pinned_resource",
  storeName: STORE_PINNED_RESOURCES,
  scope: "user",
  queryDomains: ["pinned_resources"],
  httpPushField: "pinned_resources",
  httpDeleteField: "deleted_pinned_resource_ids",
  fromWireData: (id, data): LocalPinnedResource => ({
    id,
    session_id: (data.session_id as string) ?? null,
    account_id: (data.account_id as string) ?? null,
    resource_type: (data.resource_type as string) ?? "",
    title: (data.title as string) ?? "",
    content: (data.content as string) ?? "",
    url: (data.url as string) ?? null,
    timestamp: normalizeUnixSeconds(data.timestamp, 0),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- account_task ---
registerEntity<typeof STORE_ACCOUNT_TASKS>({
  entityType: "account_task",
  storeName: STORE_ACCOUNT_TASKS,
  scope: "user",
  queryDomains: ["account_tasks"],
  httpPushField: "account_tasks",
  httpDeleteField: "deleted_task_ids",
  fromWireData: (id, data): LocalAccountTask => {
    const rawAccountId =
      typeof data.account_id === "string" ? data.account_id.trim() : "";
    return {
      id,
      vault_id:
        typeof data.vault_id === "string" && data.vault_id.trim().length > 0
          ? data.vault_id.trim()
          : null,
      // Wire format encodes accountless ("inbox") tasks as an empty string;
      // normalize to null in local storage to match the shared SQLite schema.
      account_id: rawAccountId.length > 0 ? rawAccountId : null,
      title: (data.title as string) ?? "",
      details: (data.details as string) ?? null,
      due_date: (data.due_date as string) ?? null,
      status: (data.status as string) ?? "todo",
      completed: data.completed ? 1 : 0,
      assignees: normalizeAssignees(data.assignees),
      crdt_state: normalizeCrdtState(data.crdt_state),
      created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
      updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
    };
  },
});

// --- account_stage_transition ---
// Server-authored, append-only audit trail. Clients never push these —
// the server inserts a row whenever `upsert_account` detects a stage change,
// and fans it out via both HTTP pull and the realtime WS channel.
registerEntity<typeof STORE_ACCOUNT_STAGE_TRANSITIONS>({
  entityType: "account_stage_transition",
  storeName: STORE_ACCOUNT_STAGE_TRANSITIONS,
  scope: "user",
  queryDomains: ["account_stage_transitions", "accounts"],
  httpPushField: null,
  httpDeleteField: null,
  fromWireData: (id, data): LocalAccountStageTransition => ({
    id,
    account_id: (data.account_id as string) ?? "",
    from_stage: (data.from_stage as string) ?? null,
    to_stage: (data.to_stage as string) ?? null,
    transitioned_at: normalizeUnixSeconds(
      data.transitioned_at,
      Math.floor(Date.now() / 1000),
    ),
  }),
});

// --- account_comment ---
registerEntity<typeof STORE_ACCOUNT_COMMENTS>({
  entityType: "account_comment",
  storeName: STORE_ACCOUNT_COMMENTS,
  scope: "user",
  queryDomains: ["account_comments"],
  httpPushField: "account_comments",
  httpDeleteField: "deleted_comment_ids",
  fromWireData: (id, data): LocalAccountComment => ({
    id,
    account_id: (data.account_id as string) ?? "",
    parent_id: (data.parent_id as string) ?? null,
    author_email: (data.author_email as string) ?? null,
    content: (data.content as string) ?? "",
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- talk_track ---
registerEntity<typeof STORE_TALK_TRACKS>({
  entityType: "talk_track",
  storeName: STORE_TALK_TRACKS,
  scope: "vault",
  queryDomains: ["talk_tracks"],
  httpPushField: null,   // talk tracks use dedicated WS/HTTP path
  httpDeleteField: null,
  fromWireData: (id, data): LocalTalkTrack => ({
    id,
    title: (data.title as string) ?? "",
    content: (data.content as string) ?? "",
    icon: (data.icon as string) ?? null,
    sort_order: (data.sort_order as number) ?? 0,
    vault_id: (data.vault_id as string) ?? null,
    crdt_state: normalizeCrdtState(data.crdt_state),
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
  }),
});

// --- person ---
registerEntity<typeof STORE_PEOPLE>({
  entityType: "person",
  storeName: STORE_PEOPLE,
  scope: "vault",
  queryDomains: ["people"],
  httpPushField: null,
  httpDeleteField: null,
  fromWireData: (id, data): LocalPerson => ({
    id,
    vault_id: (data.vault_id as string) ?? "",
    canonical_email: ((data.canonical_email as string) ?? "").trim().toLowerCase(),
    person_identity: (data.person_identity as string) ?? null,
    name: (data.name as string) ?? null,
    title: (data.title as string) ?? null,
    is_internal: (data.is_internal as boolean) ? 1 : 0,
    internal_user_email: (data.internal_user_email as string) ?? null,
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
    deleted: 0,
  }),
});

// --- account_person ---
registerEntity<typeof STORE_ACCOUNT_PEOPLE>({
  entityType: "account_person",
  storeName: STORE_ACCOUNT_PEOPLE,
  scope: "vault",
  queryDomains: ["people"],
  httpPushField: null,
  httpDeleteField: null,
  fromWireData: (id, data): LocalAccountPerson => ({
    id,
    vault_id: (data.vault_id as string) ?? "",
    account_id: (data.account_id as string) ?? "",
    person_id: (data.person_id as string) ?? "",
    override_role: (data.override_role as string) ?? null,
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
    deleted: 0,
  }),
});

// --- session_person ---
registerEntity<typeof STORE_SESSION_PEOPLE>({
  entityType: "session_person",
  storeName: STORE_SESSION_PEOPLE,
  scope: "vault",
  queryDomains: ["people"],
  httpPushField: null,
  httpDeleteField: null,
  fromWireData: (id, data): LocalSessionPerson => ({
    id,
    vault_id: (data.vault_id as string) ?? "",
    session_id: (data.session_id as string) ?? "",
    person_id: (data.person_id as string) ?? "",
    response_status: (data.response_status as string) ?? null,
    is_self: (data.is_self as boolean) ? 1 : 0,
    attendees_omitted: (data.attendees_omitted as boolean) ? 1 : 0,
    source_event_id: (data.source_event_id as string) ?? null,
    created_at: normalizeUnixSeconds(data.created_at, Math.floor(Date.now() / 1000)),
    updated_at: normalizeUnixSeconds(data.updated_at, Math.floor(Date.now() / 1000)),
    deleted: 0,
  }),
});
