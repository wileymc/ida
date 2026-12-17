import { queryClient, queryKeys } from "../lib/queryClient";
import type { NullableEntityId, Session } from "../types";

type SessionsPage = {
  sessions?: Session[];
};

type InfiniteSessionsData = {
  pages?: SessionsPage[];
  pageParams?: unknown[];
};

function isSession(value: unknown): value is Session {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value
  );
}

function findSessionInData(data: unknown, sessionId: NullableEntityId): Session | null {
  if (sessionId === null) return null;

  if (Array.isArray(data)) {
    const match = data.find(
      (item) => isSession(item) && String(item.id) === String(sessionId),
    );
    return match ?? null;
  }

  if (typeof data === "object" && data !== null && "pages" in data) {
    const pages = (data as InfiniteSessionsData).pages;
    if (!Array.isArray(pages)) return null;
    for (const page of pages) {
      const sessions = page?.sessions;
      if (!Array.isArray(sessions)) continue;
      const match = sessions.find((item) => String(item.id) === String(sessionId));
      if (match) return match;
    }
  }

  return null;
}

export function mapSessionsInCachedQueryData(
  data: unknown,
  mapper: (session: Session) => Session,
): unknown {
  if (Array.isArray(data)) {
    return data.map((item) => (isSession(item) ? mapper(item) : item));
  }

  if (typeof data === "object" && data !== null && "pages" in data) {
    const typedData = data as InfiniteSessionsData;
    const pages = Array.isArray(typedData.pages) ? typedData.pages : [];
    return {
      ...typedData,
      pages: pages.map((page) => {
        if (!page || !Array.isArray(page.sessions)) {
          return page;
        }
        return {
          ...page,
          sessions: page.sessions.map((session) => mapper(session)),
        };
      }),
    };
  }

  return data;
}

/**
 * Look up a session object from the React Query sessions-list cache.
 */
export function getSessionFromCache(
  sessionId: NullableEntityId,
): Session | null {
  if (sessionId === null) return null;

  const cachedQueries = queryClient.getQueriesData<Session[]>({
    queryKey: queryKeys.sessions.all,
  });
  for (const [, data] of cachedQueries) {
    const match = findSessionInData(data, sessionId);
    if (match) return match;
  }
  return null;
}

/**
 * Synchronously resolve a session title from the React Query cache.
 *
 * This replaces the old `currentSessionTitle` useState – which was a stale
 * copy of data that already lives in the sessions-list cache – and eliminates
 * the "flash of old title" on navigation.
 */
export function getSessionTitleFromCache(
  sessionId: NullableEntityId,
): string | null {
  const session = getSessionFromCache(sessionId);
  return session?.title ?? session?.calendar_event_summary ?? null;
}

/**
 * Synchronously resolve a session's account info from the React Query cache.
 */
export function getSessionAccountFromCache(
  sessionId: NullableEntityId,
): { accountId: NullableEntityId; accountName: string | null } {
  const session = getSessionFromCache(sessionId);
  return {
    accountId: session?.account_id ?? null,
    accountName: session?.account_name ?? null,
  };
}

/**
 * Resolve the canonical session route id from cache.
 * `id` is the canonical UUID; fall back to slug.
 */
export function getSessionRouteIdFromCache(
  sessionId: NullableEntityId,
): string | null {
  const session = getSessionFromCache(sessionId);
  if (!session) return null;
  return String(session.id ?? session.slug ?? "").trim() || null;
}
