const TALK_TRACK_FIELDS = [
  "title",
  "content",
  "icon",
  "sort_order",
  "vault_id",
] as const;

type TalkTrackField = (typeof TALK_TRACK_FIELDS)[number];

type FieldMeta = {
  clock: number;
  actor: string;
};

type CrdtState = {
  version: number;
  fields: Partial<Record<TalkTrackField, FieldMeta>>;
};

export type TalkTrackSnapshot = Record<string, unknown> & {
  id?: string | number;
  title?: string;
  content?: string;
  icon?: string | null;
  sort_order?: number;
  vault_id?: string | null;
  crdt_state?: string | Record<string, unknown> | null;
  created_at?: number;
  updated_at?: number;
};

function normalizeClock(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value > 100_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
}

function parseState(raw: TalkTrackSnapshot["crdt_state"]): CrdtState | null {
  if (!raw) return null;

  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object") return null;

    const rawFields = (parsed as { fields?: unknown }).fields;
    if (!rawFields || typeof rawFields !== "object") return null;

    const fields: CrdtState["fields"] = {};
    for (const field of TALK_TRACK_FIELDS) {
      const rawMeta = (rawFields as Record<string, unknown>)[field];
      if (!rawMeta || typeof rawMeta !== "object") continue;

      const clock = normalizeClock((rawMeta as Record<string, unknown>).clock);
      const actor = (rawMeta as Record<string, unknown>).actor;
      if (clock > 0 && typeof actor === "string") {
        fields[field] = { clock, actor };
      }
    }

    return {
      version:
        typeof (parsed as { version?: unknown }).version === "number"
          ? (parsed as { version: number }).version
          : 1,
      fields,
    };
  } catch {
    return null;
  }
}

function fieldMeta(
  state: CrdtState | null,
  field: TalkTrackField,
  fallbackClock: number,
  fallbackActor: string,
): FieldMeta {
  return state?.fields[field] ?? { clock: fallbackClock, actor: fallbackActor };
}

function incomingWins(incoming: FieldMeta, local: FieldMeta): boolean {
  if (incoming.clock !== local.clock) return incoming.clock > local.clock;
  return incoming.actor.localeCompare(local.actor) >= 0;
}

/**
 * Merge a server talk-track snapshot into a local snapshot one field at a time.
 *
 * Realtime delivery can replay an older full-document payload with a newer
 * transport timestamp. A record-level LWW comparison would then erase newer
 * pasted content. Field clocks describe when the content itself changed, so
 * they must win over the envelope timestamp.
 */
export function mergeTalkTrackSnapshots(
  local: TalkTrackSnapshot,
  incoming: TalkTrackSnapshot,
  localFallbackActor = "local",
  incomingFallbackActor = "cloud",
): TalkTrackSnapshot {
  const localClock = normalizeClock(local.updated_at);
  const incomingClock = normalizeClock(incoming.updated_at);
  const localState = parseState(local.crdt_state);
  const incomingState = parseState(incoming.crdt_state);
  const mergedFields: CrdtState["fields"] = {};
  const merged: TalkTrackSnapshot = { ...local, ...incoming };

  for (const field of TALK_TRACK_FIELDS) {
    const localMeta = fieldMeta(localState, field, localClock, localFallbackActor);
    const remoteMeta = fieldMeta(
      incomingState,
      field,
      incomingClock,
      incomingFallbackActor,
    );
    const useIncoming = incomingWins(remoteMeta, localMeta);

    if (!useIncoming && field in local) {
      (merged as Record<string, unknown>)[field] = (
        local as Record<string, unknown>
      )[field];
    }
    mergedFields[field] = useIncoming ? remoteMeta : localMeta;
  }

  const localCreatedAt = normalizeClock(local.created_at);
  const incomingCreatedAt = normalizeClock(incoming.created_at);
  if (localCreatedAt > 0 && incomingCreatedAt > 0) {
    merged.created_at = Math.min(localCreatedAt, incomingCreatedAt);
  } else {
    merged.created_at = localCreatedAt || incomingCreatedAt;
  }
  merged.updated_at = Math.max(localClock, incomingClock);
  merged.crdt_state = JSON.stringify({ version: 1, fields: mergedFields });

  return merged;
}
