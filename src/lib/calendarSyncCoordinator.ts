import type { CalendarEvent } from "../types";
import { invoke } from "./platform";

type CalendarMetricsConfig = object;

type UpcomingCalendarCache = {
  events: CalendarEvent[];
  fetchedAt: number;
  maxResults: number;
};

type CalendarEventRefreshResult = {
  status:
    | "linked"
    | "updated"
    | "unlinked"
    | "cancelled"
    | "declined"
    | "deleted";
  event: CalendarEvent | null;
};

export type CalendarSyncRunResult = {
  changed_session_count: number;
  fetched_event_count: number;
  materialized_session_count: number;
};

type CalendarSyncRunOptions = {
  skipLocalHydration?: boolean;
  force?: boolean;
};

const UPCOMING_EVENTS_CACHE_TTL_MS = 60 * 1000;
const WATCH_MIN_REGISTRATION_INTERVAL_MS = 15 * 60 * 1000;

let upcomingEventsCache: UpcomingCalendarCache | null = null;
let upcomingEventsInFlight: Promise<UpcomingCalendarCache> | null = null;
let syncEventTimesInFlight: Promise<number> | null = null;
let forcedSyncEventTimesInFlight: Promise<number> | null = null;
let autoLinkEventsInFlight: Promise<number> | null = null;
let autoLinkEventsDetailedInFlight: Promise<CalendarSyncRunResult> | null = null;
let registerWatchInFlight: Promise<number | null> | null = null;
let lastWatchRegistrationAt = 0;

function clampMaxResults(value: number | null | undefined, fallback: number): number {
  if (!Number.isFinite(value ?? NaN)) {
    return fallback;
  }
  return Math.max(1, Math.min(250, Math.floor(value ?? fallback)));
}

function sliceUpcomingCache(cache: UpcomingCalendarCache, maxResults: number): CalendarEvent[] {
  return cache.events.slice(0, maxResults);
}

function isUpcomingCacheFresh(cache: UpcomingCalendarCache | null, maxResults: number): cache is UpcomingCalendarCache {
  return Boolean(
    cache &&
      Date.now() - cache.fetchedAt < UPCOMING_EVENTS_CACHE_TTL_MS &&
      cache.maxResults >= maxResults,
  );
}

export function invalidateCalendarSyncCache(): void {
  upcomingEventsCache = null;
}

export async function getUpcomingCalendarEvents(options: {
  maxResults?: number;
  forceRefresh?: boolean;
} = {}): Promise<CalendarEvent[]> {
  const maxResults = clampMaxResults(options.maxResults, 20);

  if (!options.forceRefresh && isUpcomingCacheFresh(upcomingEventsCache, maxResults)) {
    return sliceUpcomingCache(upcomingEventsCache, maxResults);
  }

  if (upcomingEventsInFlight) {
    const cache = await upcomingEventsInFlight;
    return sliceUpcomingCache(cache, maxResults);
  }

  const requestMaxResults = Math.max(maxResults, upcomingEventsCache?.maxResults ?? 0);
  upcomingEventsInFlight = (async () => {
    try {
      const events = await invoke<CalendarEvent[]>("get_upcoming_calendar_events", {
        maxResults: requestMaxResults,
      });
      const cache = {
        events,
        fetchedAt: Date.now(),
        maxResults: requestMaxResults,
      };
      upcomingEventsCache = cache;
      return cache;
    } catch (error) {
      if (upcomingEventsCache) {
        return upcomingEventsCache;
      }
      throw error;
    } finally {
      upcomingEventsInFlight = null;
    }
  })();

  const cache = await upcomingEventsInFlight;
  return sliceUpcomingCache(cache, maxResults);
}

export async function syncCalendarEventTimes(
  options: CalendarSyncRunOptions = {},
): Promise<number> {
  const args = {
    ...(options.skipLocalHydration ? { skipLocalHydration: true } : {}),
    ...(options.force ? { forceRefresh: true } : {}),
  };

  if (options.force) {
    if (forcedSyncEventTimesInFlight) {
      return forcedSyncEventTimesInFlight;
    }

    forcedSyncEventTimesInFlight = invoke<number>(
      "sync_calendar_event_times",
      args,
    ).finally(() => {
      forcedSyncEventTimesInFlight = null;
    });

    return forcedSyncEventTimesInFlight;
  }

  if (syncEventTimesInFlight) {
    return syncEventTimesInFlight;
  }

  syncEventTimesInFlight = invoke<number>(
    "sync_calendar_event_times",
    args,
  )
    .finally(() => {
      syncEventTimesInFlight = null;
    });

  return syncEventTimesInFlight;
}

export async function handleCalendarChanged(): Promise<number> {
  invalidateCalendarSyncCache();
  return syncCalendarEventTimes({ force: true });
}

export async function autoLinkCalendarEvents(
  calendarMetricsConfig?: CalendarMetricsConfig,
  options: CalendarSyncRunOptions = {},
): Promise<number> {
  if (autoLinkEventsInFlight) {
    return autoLinkEventsInFlight;
  }

  autoLinkEventsInFlight = invoke<number>(
    "auto_link_calendar_events",
    {
      ...(calendarMetricsConfig ? { calendarMetricsConfig } : {}),
      ...(options.skipLocalHydration ? { skipLocalHydration: true } : {}),
      ...(options.force ? { forceRefresh: true } : {}),
    },
  ).finally(() => {
    autoLinkEventsInFlight = null;
  });

  return autoLinkEventsInFlight;
}

export async function autoLinkCalendarEventsDetailed(
  calendarMetricsConfig?: CalendarMetricsConfig,
  options: CalendarSyncRunOptions = {},
): Promise<CalendarSyncRunResult> {
  if (!options.force && autoLinkEventsDetailedInFlight) {
    return autoLinkEventsDetailedInFlight;
  }

  const runPromise = invoke<CalendarSyncRunResult>(
    "auto_link_calendar_events_detailed",
    {
      ...(calendarMetricsConfig ? { calendarMetricsConfig } : {}),
      ...(options.skipLocalHydration ? { skipLocalHydration: true } : {}),
      ...(options.force ? { forceRefresh: true } : {}),
    },
  );

  if (options.force) {
    return runPromise;
  }

  autoLinkEventsDetailedInFlight = runPromise.finally(() => {
    autoLinkEventsDetailedInFlight = null;
  });

  return autoLinkEventsDetailedInFlight;
}

export async function registerCalendarWatch(options: {
  force?: boolean;
} = {}): Promise<number | null> {
  const now = Date.now();
  if (
    !options.force &&
    now - lastWatchRegistrationAt < WATCH_MIN_REGISTRATION_INTERVAL_MS
  ) {
    return null;
  }

  if (registerWatchInFlight) {
    return registerWatchInFlight;
  }

  registerWatchInFlight = invoke<number | null>("register_calendar_watch")
    .then((expiration) => {
      lastWatchRegistrationAt = Date.now();
      return expiration;
    })
    .finally(() => {
      registerWatchInFlight = null;
    });

  return registerWatchInFlight;
}

export async function refreshLinkedCalendarEvent(
  sessionId: string | number,
  eventId: string,
): Promise<CalendarEventRefreshResult> {
  const result = await invoke<CalendarEventRefreshResult>(
    "refresh_linked_calendar_event",
    {
      sessionId,
      eventId,
    },
  );

  if (result.status !== "linked") {
    invalidateCalendarSyncCache();
  }

  return result;
}
