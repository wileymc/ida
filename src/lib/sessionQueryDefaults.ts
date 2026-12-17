import { queryKeys } from "./queryClient";

export type SessionSortOption =
  | "date-desc"
  | "date-asc"
  | "updated-desc"
  | "title-asc"
  | "title-desc"
  | "duration-desc"
  | "duration-asc";

export type SessionMeetingClassFilterOption =
  "external" | "internal" | "partner";

export type SessionFilterOption =
  | "all"
  | "has-notes"
  | "has-duration"
  | SessionMeetingClassFilterOption
  | `account-${string}`;

export type SessionTimeFilterOption = "all" | "upcoming" | "past";

export const SESSIONS_PAGE_SIZE = 100;
export const DEFAULT_SESSIONS_SORT_OPTION: SessionSortOption = "date-desc";
export const DEFAULT_SESSIONS_FILTER_OPTION: SessionFilterOption = "all";
export const DEFAULT_SESSIONS_TIME_FILTER: SessionTimeFilterOption = "all";
export const DEFAULT_SESSIONS_SEARCH_QUERY = "";

export const SESSIONS_SEARCH_QUERY_STORAGE_KEY = "sessions-search-query";
export const SESSIONS_SORT_OPTION_STORAGE_KEY = "sessions-sort-option";
export const SESSIONS_FILTER_OPTION_STORAGE_KEY = "sessions-filter-option";
export const SESSIONS_INCLUDE_SHARED_STORAGE_KEY = "sessions-include-shared";
export const SESSIONS_TIME_FILTER_STORAGE_KEY = "sessions-time-filter";

export function isSessionSortOption(
  value: string | null,
): value is SessionSortOption {
  return (
    value === "date-desc" ||
    value === "date-asc" ||
    value === "updated-desc" ||
    value === "title-asc" ||
    value === "title-desc" ||
    value === "duration-desc" ||
    value === "duration-asc"
  );
}

export function isSessionMeetingClassFilterOption(
  value: string | null,
): value is SessionMeetingClassFilterOption {
  return value === "external" || value === "internal" || value === "partner";
}

export function isSessionFilterOption(
  value: string | null,
): value is SessionFilterOption {
  if (!value) return false;
  return (
    value === "all" ||
    value === "has-notes" ||
    value === "has-duration" ||
    isSessionMeetingClassFilterOption(value) ||
    /^account-.+$/.test(value)
  );
}

export function isSessionTimeFilterOption(
  value: string | null,
): value is SessionTimeFilterOption {
  return value === "all" || value === "upcoming" || value === "past";
}

export interface SessionListQueryPreferences {
  includeShared: boolean;
  filterOption: SessionFilterOption;
  timeFilter: SessionTimeFilterOption;
  sortOption: SessionSortOption;
  searchQuery: string;
}

export function readSessionListQueryPreferences(): SessionListQueryPreferences {
  const savedSort = localStorage.getItem(SESSIONS_SORT_OPTION_STORAGE_KEY);
  const savedFilter = localStorage.getItem(SESSIONS_FILTER_OPTION_STORAGE_KEY);
  const savedTimeFilter = localStorage.getItem(
    SESSIONS_TIME_FILTER_STORAGE_KEY,
  );

  return {
    includeShared:
      localStorage.getItem(SESSIONS_INCLUDE_SHARED_STORAGE_KEY) === "true",
    filterOption: isSessionFilterOption(savedFilter)
      ? savedFilter
      : DEFAULT_SESSIONS_FILTER_OPTION,
    timeFilter: isSessionTimeFilterOption(savedTimeFilter)
      ? savedTimeFilter
      : DEFAULT_SESSIONS_TIME_FILTER,
    sortOption: isSessionSortOption(savedSort)
      ? savedSort
      : DEFAULT_SESSIONS_SORT_OPTION,
    searchQuery:
      localStorage.getItem(SESSIONS_SEARCH_QUERY_STORAGE_KEY)?.trim() ??
      DEFAULT_SESSIONS_SEARCH_QUERY,
  };
}

export function buildSessionsPagedQueryKey({
  activeVaultId,
  includeShared,
  accountId,
  filterOption,
  timeFilter,
  sortOption,
  searchQuery,
}: SessionListQueryPreferences & {
  activeVaultId: string;
  accountId?: string | number | null;
}) {
  return [
    ...queryKeys.sessions.list(),
    "paged",
    activeVaultId,
    includeShared ? "includeShared" : "mineOnly",
    String(accountId ?? "all"),
    filterOption,
    timeFilter,
    sortOption,
    searchQuery.trim().toLowerCase(),
  ] as const;
}

export function getSessionsPagedQueryVaultId(
  queryKey: readonly unknown[] | undefined,
): string | null {
  if (!queryKey) return null;

  const prefix = [...queryKeys.sessions.list(), "paged"] as const;
  const hasPagedSessionsPrefix = prefix.every(
    (segment, index) => queryKey[index] === segment,
  );
  if (!hasPagedSessionsPrefix) return null;

  const vaultId = queryKey[prefix.length];
  return typeof vaultId === "string" && vaultId.length > 0 ? vaultId : null;
}

/**
 * Retaining prior results makes search, sort, and filter changes feel instant,
 * but data must never cross a workspace boundary while the next key loads.
 */
export function canReuseSessionsPagedData(
  previousQueryKey: readonly unknown[] | undefined,
  activeVaultId: string,
): boolean {
  return getSessionsPagedQueryVaultId(previousQueryKey) === activeVaultId;
}
