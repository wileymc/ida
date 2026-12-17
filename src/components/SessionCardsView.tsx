import { useState, useEffect, useCallback, useDeferredValue, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { invoke, listen, openUrl, writeClipboardText, askDialog, isDesktop } from "../lib/platform";
import {
  getUpcomingCalendarEvents,
  refreshLinkedCalendarEvent,
} from "../lib/calendarSyncCoordinator";
import { toast } from "sonner";
import { toastError } from "../utils/toastUtils";

import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { queryKeys } from "../lib/queryClient";
import {
  buildSessionsPagedQueryKey,
  canReuseSessionsPagedData,
} from "../lib/sessionQueryDefaults";
import { useAccountsListQuery } from "../hooks/queries/useAccountsQuery";
import {
  PlusIcon,
  SearchIcon,
  SessionIcon,
  NotesIcon,
  AccountIcon,
  TrashIcon,
  FilterIcon,
  CheckIcon,
  CloseIcon,
  CalendarIcon,
  LinkIcon,
  GongIcon,
  SettingsIcon,
  InfoCircleIcon,
  NavArrowLeftIcon,
  NavArrowRightIcon,
} from "./icons";
import { PresenceAvatars } from "./PresenceAvatars";
import { Tooltip } from "./Tooltip";
import { ActionIconButton } from "./ActionIconButton";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionGroup } from "./HeaderActionGroup";
import { HeaderActionRow } from "./HeaderActionRow";
import { HeaderSearch } from "./HeaderSearch";
import { MenuItem, MenuSubmenu } from "./shared/Menu";
import { useResponsiveHeaderActionLabels } from "./shared/useResponsiveHeaderActionLabels";
import {
  LuArrowUpDown,
  LuCalendarDays,
  LuList,
  LuListFilter,
  LuPlus,
} from "react-icons/lu";
import { KeyboardShortcutsModal } from "./KeyboardShortcutsModal";
import type { KeyboardShortcut } from "../hooks/useKeyboardShortcuts";
import { LinkCalendarEventModal } from "./modals/LinkCalendarEventModal";
import {
  SessionInternalBadge,
  useActiveWorkspaceBadgeIdentity,
} from "./SessionInternalBadge";
import { SessionAccountLogo } from "./SessionAccountLogo";
import type { Session, Account, CalendarEvent, EntityId, NullableEntityId } from "../types";
import {
  isPlaceholderSessionMetadata,
  markPlaceholderSessionDismissed,
} from "../utils/sessionPlaceholder";
import { resolveSessionTitle } from "../utils/sessionTitles";
import { hasGongDurationSource } from "../utils/sessionMetadata";
import {
  CALENDAR_SHOW_WEEKENDS_STORAGE_KEY,
  CALENDAR_VIEW_PREFERENCES_CHANGED_EVENT,
  readShowCalendarWeekends,
} from "../utils/calendarViewPreferences";
import "./AccountCardsView.css";
import "./shared/navigable-row.css";
import "./SessionCardsView.css";

type SortOption =
  | "date-desc"
  | "date-asc"
  | "updated-desc"
  | "title-asc"
  | "title-desc"
  | "duration-desc"
  | "duration-asc";
type SessionMeetingClassFilterOption = "external" | "internal" | "partner";
type FilterOption =
  | "all"
  | "has-notes"
  | "has-duration"
  | SessionMeetingClassFilterOption
  | `account-${string}`;
type TimeFilterOption = "all" | "upcoming" | "past";
type SessionViewMode = "list" | "calendar";
type CalendarViewMode = "month" | "week" | "day";
type CalendarTimelineMode = Exclude<CalendarViewMode, "month">;
type CalendarTimelineScrollPositions = Partial<
  Record<CalendarTimelineMode, { top: number; left: number }>
>;

const SESSIONS_SEARCH_QUERY_STORAGE_KEY = "sessions-search-query";
const SESSIONS_SORT_OPTION_STORAGE_KEY = "sessions-sort-option";
const SESSIONS_FILTER_OPTION_STORAGE_KEY = "sessions-filter-option";
const SESSIONS_INCLUDE_SHARED_STORAGE_KEY = "sessions-include-shared";
const SESSIONS_TIME_FILTER_STORAGE_KEY = "sessions-time-filter";
const SESSIONS_VIEW_MODE_STORAGE_KEY = "sessions-view-mode";
const SESSIONS_CALENDAR_MODE_STORAGE_KEY = "sessions-calendar-mode";
const SESSIONS_CALENDAR_DATE_STORAGE_KEY = "sessions-calendar-date";
const SESSIONS_CALENDAR_SCROLL_STORAGE_KEY = "sessions-calendar-scroll";

const CALENDAR_SHORTCUT_REFERENCE: KeyboardShortcut[] = [
  { key: "J / N", description: "Next date range", action: () => {}, category: "Calendar" },
  { key: "K / P", description: "Previous date range", action: () => {}, category: "Calendar" },
  { key: "T", description: "Go to today", action: () => {}, category: "Calendar" },
  { key: "1 / D", description: "Day view", action: () => {}, category: "Calendar" },
  { key: "2 / W", description: "Week view", action: () => {}, category: "Calendar" },
  { key: "3 / M", description: "Month view", action: () => {}, category: "Calendar" },
  { key: "5 / A", description: "List view", action: () => {}, category: "Calendar" },
  { key: "/", description: "Search meetings", action: () => {}, category: "Calendar" },
  { key: "C", description: "Create meeting", action: () => {}, category: "Calendar" },
  { key: "R", description: "Refresh meetings", action: () => {}, category: "Calendar" },
  { key: "S", description: "Calendar settings", action: () => {}, category: "Calendar" },
  { key: "?", description: "Show calendar shortcuts", action: () => {}, category: "Calendar" },
];

const SESSION_MEETING_CLASS_FILTER_OPTIONS = [
  "external",
  "internal",
  "partner",
] as const satisfies readonly SessionMeetingClassFilterOption[];

const SESSION_MEETING_CLASS_FILTER_LABELS: Record<
  SessionMeetingClassFilterOption,
  string
> = {
  external: "External",
  internal: "Internal",
  partner: "Partner",
};

function isSessionSortOption(value: string | null): value is SortOption {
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

function isSessionMeetingClassFilterOption(
  value: string | null,
): value is SessionMeetingClassFilterOption {
  return value === "external" || value === "internal" || value === "partner";
}

function isSessionFilterOption(value: string | null): value is FilterOption {
  if (!value) return false;
  if (
    value === "all" ||
    value === "has-notes" ||
    value === "has-duration" ||
    isSessionMeetingClassFilterOption(value)
  ) {
    return true;
  }
  return /^account-.+$/.test(value);
}

function isSessionTimeFilterOption(value: string | null): value is TimeFilterOption {
  return value === "all" || value === "upcoming" || value === "past";
}

function isSessionViewMode(value: string | null): value is SessionViewMode {
  return value === "list" || value === "calendar";
}

function isCalendarViewMode(value: string | null): value is CalendarViewMode {
  return value === "month" || value === "week" || value === "day";
}

function isTransientLocalReadError(error: unknown): boolean {
  const message = String(error ?? "").toLowerCase();
  return (
    message.includes("session db not initialized") ||
    message.includes("db not initialized") ||
    message.includes("sqlite") ||
    message.includes("database is locked") ||
    message.includes("busy") ||
    message.includes("vfs")
  );
}

interface SessionPageResult {
  sessions: Session[];
  session_ids_with_notes?: string[];
  total_count: number;
  unfiltered_count: number;
  has_more: boolean;
}

const SESSIONS_PAGE_SIZE = 100;
const SESSION_LIST_HEADER_ESTIMATE = 30;
const SESSION_LIST_ROW_ESTIMATE = 34;
const SESSION_LIST_RESPONSIVE_ROW_ESTIMATE = 128;
const SESSION_LIST_LOADER_ESTIMATE = 44;
const SESSION_LIST_OVERSCAN = 18;
const SESSION_LIST_PREFETCH_THRESHOLD = 24;

type SessionListItem =
  | {
      type: "header";
      key: string;
      groupLabel: string;
      groupSessions: Session[];
    }
  | {
      type: "session";
      key: string;
      groupLabel: string;
      groupSessions: Session[];
      session: Session;
    };

// Format duration
function formatDuration(seconds: number | null): string {
  if (!seconds) return "0m";
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remainingMins = mins % 60;
  return remainingMins > 0 ? `${hours}h ${remainingMins}m` : `${hours}h`;
}

// Format date for display
function formatDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

// Get the effective date for a session (stored calendar time > created_at)
// Returns Unix timestamp in seconds
function getSessionDate(session: Session): number {
  if (session.calendar_event_start) {
    // calendar_event_start is an ISO string, convert to Unix timestamp in seconds
    return Math.floor(new Date(session.calendar_event_start).getTime() / 1000);
  }
  return session.created_at;
}

function getSessionDateObject(session: Session): Date | null {
  if (session.calendar_event_start) {
    const calendarDate = new Date(session.calendar_event_start);
    if (Number.isFinite(calendarDate.getTime())) return calendarDate;
  }
  const createdDate = new Date(session.created_at * 1000);
  return Number.isFinite(createdDate.getTime()) ? createdDate : null;
}

function getLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function readPersistedCalendarDate(): Date {
  const saved = localStorage.getItem(SESSIONS_CALENDAR_DATE_STORAGE_KEY);
  const match = saved?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const date = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
    );
    if (getLocalDateKey(date) === saved) return date;
  }

  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function readCalendarTimelineScrollPositions(): CalendarTimelineScrollPositions {
  try {
    const saved = localStorage.getItem(SESSIONS_CALENDAR_SCROLL_STORAGE_KEY);
    if (!saved) return {};
    const parsed = JSON.parse(saved) as CalendarTimelineScrollPositions;
    const positions: CalendarTimelineScrollPositions = {};
    for (const mode of ["week", "day"] as const) {
      const position = parsed[mode];
      if (
        position &&
        Number.isFinite(position.top) &&
        Number.isFinite(position.left)
      ) {
        positions[mode] = {
          top: Math.max(0, position.top),
          left: Math.max(0, position.left),
        };
      }
    }
    return positions;
  } catch {
    return {};
  }
}

function writeCalendarTimelineScrollPositions(
  positions: CalendarTimelineScrollPositions,
): void {
  try {
    localStorage.setItem(
      SESSIONS_CALENDAR_SCROLL_STORAGE_KEY,
      JSON.stringify(positions),
    );
  } catch {
    // Persistence is best-effort when browser storage is unavailable.
  }
}

function formatCalendarEventTime(session: Session): string {
  const start = getSessionDateObject(session);
  if (!start) return "";
  return start.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function getSessionEndDateObject(session: Session): Date | null {
  if (session.calendar_event_end) {
    const calendarEnd = new Date(session.calendar_event_end);
    if (Number.isFinite(calendarEnd.getTime())) return calendarEnd;
  }
  const start = getSessionDateObject(session);
  if (!start) return null;
  if (typeof session.total_duration === "number" && session.total_duration > 0) {
    return new Date(start.getTime() + session.total_duration * 1000);
  }
  return new Date(start.getTime() + 30 * 60 * 1000);
}

function formatCalendarEventTimeRange(session: Session): string {
  const start = getSessionDateObject(session);
  if (!start) return "";
  const startLabel = formatCalendarEventTime(session);
  const end = getSessionEndDateObject(session);
  if (!end || !Number.isFinite(end.getTime())) return startLabel;
  return `${startLabel} – ${end.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

interface CalendarTimelineItem {
  session: Session;
  startMinute: number;
  endMinute: number;
  top: number;
  height: number;
  column: number;
  columnCount: number;
}

function layoutCalendarTimeline(sessions: Session[]): CalendarTimelineItem[] {
  const events = sessions
    .map((session) => {
      const start = getSessionDateObject(session);
      const end = getSessionEndDateObject(session);
      if (!start || !end) return null;
      const startMinute = start.getHours() * 60 + start.getMinutes();
      const rawEndMinute =
        getLocalDateKey(start) === getLocalDateKey(end)
          ? end.getHours() * 60 + end.getMinutes()
          : 24 * 60;
      const endMinute = Math.min(24 * 60, Math.max(startMinute + 1, rawEndMinute));
      return { session, startMinute, endMinute };
    })
    .filter((event): event is NonNullable<typeof event> => event !== null)
    .sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);

  const result: CalendarTimelineItem[] = [];
  let group: typeof events = [];
  let groupEnd = -1;

  const flushGroup = () => {
    if (group.length === 0) return;
    const laneEnds: number[] = [];
    const assigned = group.map((event) => {
      let column = laneEnds.findIndex((endMinute) => endMinute <= event.startMinute);
      if (column === -1) {
        column = laneEnds.length;
        laneEnds.push(event.endMinute);
      } else {
        laneEnds[column] = event.endMinute;
      }
      return { event, column };
    });
    const columnCount = Math.max(1, laneEnds.length);
    for (const { event, column } of assigned) {
      result.push({
        ...event,
        top: event.startMinute,
        height: Math.max(18, event.endMinute - event.startMinute),
        column,
        columnCount,
      });
    }
    group = [];
    groupEnd = -1;
  };

  for (const event of events) {
    if (group.length > 0 && event.startMinute >= groupEnd) flushGroup();
    group.push(event);
    groupEnd = Math.max(groupEnd, event.endMinute);
  }
  flushGroup();
  return result;
}

function isSessionCancelled(session: Session): boolean {
  const status = session.calendar_event_status?.trim().toLowerCase();
  return (
    status === "cancelled" ||
    status === "canceled" ||
    status === "deleted"
  );
}

function isSessionDeclined(session: Session): boolean {
  return session.calendar_event_status?.trim().toLowerCase() === "declined";
}

function isSessionHappeningNow(session: Session, nowMs: number): boolean {
  if (isSessionCancelled(session)) {
    return false;
  }
  if (!session.calendar_event_start || !session.calendar_event_end) {
    return false;
  }
  const startMs = new Date(session.calendar_event_start).getTime();
  const endMs = new Date(session.calendar_event_end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return false;
  }
  return startMs <= nowMs && nowMs <= endMs;
}

function isSessionUpcomingOrOngoing(session: Session, nowSeconds: number): boolean {
  if (isSessionCancelled(session)) {
    return false;
  }
  if (session.calendar_event_end) {
    const endMs = new Date(session.calendar_event_end).getTime();
    if (Number.isFinite(endMs)) {
      return Math.floor(endMs / 1000) >= nowSeconds;
    }
  }

  return getSessionDate(session) >= nowSeconds;
}

const getSessionMeetingClassBadge = (
  meetingClass: Session["meeting_class"],
): "Internal" | "Partner" | null => {
  if (meetingClass === "internal") return "Internal";
  if (meetingClass === "partner") return "Partner";
  return null;
};

const getCalendarMeetingScope = (
  meetingClass: Session["meeting_class"],
): "internal" | "external" =>
  meetingClass === "internal" ? "internal" : "external";

const getSessionsLoadingDelayMs = (): number => {
  if (!import.meta.env.DEV) return 0;
  const ms = Number((globalThis as any).__idaDebug?.sessionsLoadingDelayMs);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

interface WorkspaceConfig {
  active_vaults: Array<{ vault_id: string }>;
}

interface SessionCardsViewProps {
  onViewSession: (
    sessionId: EntityId,
    hint?: { title?: string | null; slug?: string | null; routeId?: string | null },
  ) => void;
  currentAccountId?: NullableEntityId;
  onClearAccountFilter?: () => void;
  onNewSession: (accountId?: NullableEntityId) => void;
  onOpenCalendarSettings?: () => void;
  emptyStateReady?: boolean;
  isActive?: boolean;
}

export function SessionCardsView({
  onViewSession,
  currentAccountId,
  onClearAccountFilter,
  onNewSession,
  onOpenCalendarSettings,
  emptyStateReady = true,
  isActive = true,
}: SessionCardsViewProps) {
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<EntityId>>(
    () => new Set(),
  );
  const selectionAnchorSessionIdRef = useRef<NullableEntityId>(null);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [linkingSessionId, setLinkingSessionId] = useState<NullableEntityId>(null);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([]);
  const [isLoadingCalendarEvents, setIsLoadingCalendarEvents] = useState(false);
  const [isBaseEmptyConfirmed, setIsBaseEmptyConfirmed] = useState(false);
  const [isSyncSettledForEmptyState, setIsSyncSettledForEmptyState] = useState(true);
  const [searchQuery, setSearchQuery] = useState(() => {
    return localStorage.getItem(SESSIONS_SEARCH_QUERY_STORAGE_KEY) ?? "";
  });
  const [sortOption, setSortOption] = useState<SortOption>(() => {
    const saved = localStorage.getItem(SESSIONS_SORT_OPTION_STORAGE_KEY);
    return isSessionSortOption(saved) ? saved : "date-desc";
  });
  const [filterOption, setFilterOption] = useState<FilterOption>(() => {
    const saved = localStorage.getItem(SESSIONS_FILTER_OPTION_STORAGE_KEY);
    return isSessionFilterOption(saved) ? saved : "all";
  });
  const [timeFilter, setTimeFilter] = useState<TimeFilterOption>(() => {
    const saved = localStorage.getItem(SESSIONS_TIME_FILTER_STORAGE_KEY);
    return isSessionTimeFilterOption(saved) ? saved : "all";
  });
  const [viewMode, setViewMode] = useState<SessionViewMode>(() => {
    const saved = localStorage.getItem(SESSIONS_VIEW_MODE_STORAGE_KEY);
    if (saved === "month" || saved === "week" || saved === "day") return "calendar";
    return isSessionViewMode(saved) ? saved : "list";
  });
  const [calendarViewMode, setCalendarViewMode] = useState<CalendarViewMode>(() => {
    const saved = localStorage.getItem(SESSIONS_CALENDAR_MODE_STORAGE_KEY);
    return isCalendarViewMode(saved) ? saved : "month";
  });
  const [showCalendarWeekends, setShowCalendarWeekends] = useState(
    readShowCalendarWeekends,
  );
  const [calendarDate, setCalendarDate] = useState(readPersistedCalendarDate);
  const [showCalendarShortcuts, setShowCalendarShortcuts] = useState(false);

  const [includeSharedSessions, setIncludeSharedSessions] = useState<boolean>(() => {
    return localStorage.getItem(SESSIONS_INCLUDE_SHARED_STORAGE_KEY) === "true";
  });
  const [showSortDropdown, setShowSortDropdown] = useState(false);
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const [sortMenuPosition, setSortMenuPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [filterMenuPosition, setFilterMenuPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [accountFilterQuery, setAccountFilterQuery] = useState("");
  const [showAccountSubmenu, setShowAccountSubmenu] = useState(false);
  const {
    headerRef: sessionsHeaderRef,
    showTextLabels: showSessionHeaderActionLabels,
  } = useResponsiveHeaderActionLabels<HTMLDivElement>(950);
  const sortDropdownRef = useRef<HTMLDivElement>(null);
  const filterDropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const calendarTimelineScrollPositionsRef = useRef<CalendarTimelineScrollPositions>(
    readCalendarTimelineScrollPositions(),
  );
  const sortMenuPortalRef = useRef<HTMLDivElement>(null);
  const filterMenuPortalRef = useRef<HTMLDivElement>(null);
  const accountSubmenuAnchorRef = useRef<HTMLButtonElement>(null);
  const accountSubmenuTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queryClient = useQueryClient();
  const { data: accountSummaries = [] } = useAccountsListQuery();
  // Derive the accounts list from the shared query cache instead of issuing a
  // second `get_all_accounts` IPC on every mount. AccountSummary.account is the
  // same Account shape, so consumers below can stay unchanged.
  const accounts = useMemo<Account[]>(
    () => accountSummaries.map((summary) => summary.account),
    [accountSummaries],
  );

  // Persist UI state across navigation (unmount/mount)
  useEffect(() => {
    localStorage.setItem(SESSIONS_SEARCH_QUERY_STORAGE_KEY, searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    localStorage.setItem(SESSIONS_SORT_OPTION_STORAGE_KEY, sortOption);
  }, [sortOption]);

  useEffect(() => {
    localStorage.setItem(SESSIONS_FILTER_OPTION_STORAGE_KEY, filterOption);
  }, [filterOption]);

  useEffect(() => {
    localStorage.setItem(SESSIONS_TIME_FILTER_STORAGE_KEY, timeFilter);
  }, [timeFilter]);

  useEffect(() => {
    localStorage.setItem(SESSIONS_VIEW_MODE_STORAGE_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    localStorage.setItem(SESSIONS_CALENDAR_MODE_STORAGE_KEY, calendarViewMode);
  }, [calendarViewMode]);

  useEffect(() => {
    localStorage.setItem(
      SESSIONS_CALENDAR_DATE_STORAGE_KEY,
      getLocalDateKey(calendarDate),
    );
  }, [calendarDate]);

  useEffect(() => {
    const handlePreferenceChange = (event: Event) => {
      const customEvent = event as CustomEvent<boolean>;
      setShowCalendarWeekends(
        typeof customEvent.detail === "boolean"
          ? customEvent.detail
          : readShowCalendarWeekends(),
      );
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === CALENDAR_SHOW_WEEKENDS_STORAGE_KEY) {
        setShowCalendarWeekends(readShowCalendarWeekends());
      }
    };
    window.addEventListener(
      CALENDAR_VIEW_PREFERENCES_CHANGED_EVENT,
      handlePreferenceChange,
    );
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(
        CALENDAR_VIEW_PREFERENCES_CHANGED_EVENT,
        handlePreferenceChange,
      );
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(
      SESSIONS_INCLUDE_SHARED_STORAGE_KEY,
      includeSharedSessions ? "true" : "false",
    );
  }, [includeSharedSessions]);

  // The meetings index stays mounted after its first visit so returning to the
  // tab can reuse the list DOM, measurements, and scroll position. Dismiss any
  // portalled/transient UI while it is hidden so it cannot leak into another
  // route.
  useEffect(() => {
    if (isActive) return;
    setShowSortDropdown(false);
    setSortMenuPosition(null);
    setShowFilterDropdown(false);
    setFilterMenuPosition(null);
    setShowAccountSubmenu(false);
    setShowCalendarShortcuts(false);
    setLinkingSessionId(null);
  }, [isActive]);

  const {
    data: workspaceConfig,
    isPending: isWorkspaceConfigPending,
  } = useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });
  const activeWorkspaceVaultId =
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const activeWorkspaceBadgeIdentity = useActiveWorkspaceBadgeIdentity(
    activeWorkspaceVaultId,
  );

  const getSafeViewportBottom = useCallback((): number => {
    const viewportPadding = 8;
    const bottomBar = document.querySelector(
      ".bottom-bar",
    ) as HTMLElement | null;
    const bottomBarTop = bottomBar
      ? bottomBar.getBoundingClientRect().top
      : window.innerHeight;
    // Some states (e.g. during resize) can report 0; fall back to innerHeight.
    const safeBottom = bottomBarTop > 0 ? bottomBarTop : window.innerHeight;
    return Math.max(viewportPadding, safeBottom - viewportPadding);
  }, []);

  const computeMenuPosition = useCallback(
    (anchorRect: DOMRect, menuWidth: number) => {
      const viewportWidth = window.innerWidth;
      const viewportPadding = 8;
      const gap = 4;
      const safeBottom = getSafeViewportBottom();

      const availableBelow = safeBottom - (anchorRect.bottom + gap);
      const availableAbove = anchorRect.top - gap - viewportPadding;

      const openAbove = availableBelow < 160 && availableAbove > availableBelow;
      const maxHeight = openAbove
        ? Math.max(140, Math.min(360, availableAbove))
        : Math.max(140, Math.min(360, availableBelow));

      const top = openAbove
        ? Math.max(viewportPadding, anchorRect.top - gap - maxHeight)
        : Math.min(
            Math.max(viewportPadding, anchorRect.bottom + gap),
            safeBottom - maxHeight,
          );

      // Right-align to trigger by default (like existing CSS `right: 0`).
      const desiredLeft = anchorRect.right - menuWidth;
      const left = Math.min(
        Math.max(viewportPadding, desiredLeft),
        viewportWidth - menuWidth - viewportPadding,
      );

      return { top, left, maxHeight };
    },
    [getSafeViewportBottom],
  );

  const deferredSearchQuery = useDeferredValue(searchQuery);
  const trimmedSearchQuery = deferredSearchQuery.trim();
  const sessionsPagedQueryKey = buildSessionsPagedQueryKey({
    activeVaultId: activeWorkspaceVaultId ?? "none",
    includeShared: includeSharedSessions,
    accountId: currentAccountId,
    filterOption,
    timeFilter,
    sortOption,
    searchQuery: trimmedSearchQuery,
  });

  const {
    data: sessionsPageData,
    isLoading,
    isFetched: sessionsQueryHasFetched,
    isError: sessionsQueryIsError,
    isFetching: sessionsQueryIsFetching,
    isFetchingNextPage,
    fetchNextPage,
    hasNextPage,
  } = useInfiniteQuery({
    queryKey: sessionsPagedQueryKey,
    queryFn: async ({ pageParam }) => {
      const delayMs = getSessionsLoadingDelayMs();
      if (delayMs > 0) await sleep(delayMs);
      if (!activeWorkspaceVaultId) {
        return {
          sessions: [],
          total_count: 0,
          unfiltered_count: 0,
          has_more: false,
        } as SessionPageResult;
      }
      return invoke<SessionPageResult>("get_sessions_page", {
        includeShared: includeSharedSessions,
        limit: SESSIONS_PAGE_SIZE,
        offset: pageParam,
        searchQuery: trimmedSearchQuery || null,
        accountId:
          currentAccountId !== null && currentAccountId !== undefined
            ? String(currentAccountId)
            : null,
        filterOption,
        timeFilter,
        sortOption,
      });
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      if (!lastPage) return undefined;
      if (!lastPage.has_more) return undefined;
      const loadedCount = pages.reduce(
        (sum, page) => sum + page.sessions.length,
        0,
      );
      return loadedCount;
    },
    // Avoid fetching against a placeholder vault while workspace config is
    // still loading. This prevents false empty-state flashes on refresh.
    enabled:
      !isWorkspaceConfigPending &&
      Boolean(activeWorkspaceVaultId),
    placeholderData: (previousData, previousQuery) =>
      activeWorkspaceVaultId &&
      canReuseSessionsPagedData(
        previousQuery?.queryKey,
        activeWorkspaceVaultId,
      )
        ? previousData
        : undefined,
    // Startup already seeds this exact query. Avoid an immediate duplicate
    // local read and retain query variants across normal tab navigation.
    staleTime: 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: (failureCount, error) =>
      isTransientLocalReadError(error) ? failureCount < 8 : failureCount < 2,
    retryDelay: (attemptIndex) => Math.min(150 * 2 ** attemptIndex, 2000),
  });

  const sessions = useMemo(
    () => sessionsPageData?.pages.flatMap((page) => page.sessions) ?? [],
    [sessionsPageData],
  );
  const sessionIdsWithNotes = useMemo(
    () => new Set(sessionsPageData?.pages.flatMap((page) => page.session_ids_with_notes ?? []) ?? []),
    [sessionsPageData],
  );
  const filteredSessions = sessions;
  const sortedSessions = useMemo(() => {
    const nowMs = Date.now();
    return [...filteredSessions].sort((a, b) => {
      if (sortOption.startsWith("date-")) {
        const aDeclined = isSessionDeclined(a);
        const bDeclined = isSessionDeclined(b);
        if (aDeclined !== bDeclined) return aDeclined ? 1 : -1;
      }

      const aIsNow = isSessionHappeningNow(a, nowMs);
      const bIsNow = isSessionHappeningNow(b, nowMs);
      if (aIsNow === bIsNow) {
        return 0;
      }
      return aIsNow ? -1 : 1;
    });
  }, [filteredSessions, sortOption]);
  const totalSessionCount = sessionsPageData?.pages[0]?.total_count ?? 0;
  const unfilteredSessionCount =
    sessionsPageData?.pages[0]?.unfiltered_count ?? totalSessionCount;
  const isMeetingListFiltered =
    trimmedSearchQuery.length > 0 ||
    filterOption !== "all" ||
    timeFilter !== "all" ||
    (currentAccountId !== null && currentAccountId !== undefined);
  const listMeetingCountLabel = isMeetingListFiltered
    ? `${totalSessionCount} of ${unfilteredSessionCount} meetings`
    : `${unfilteredSessionCount} ${unfilteredSessionCount === 1 ? "meeting" : "meetings"}`;

  // If we have any data (real or placeholder from the previous key), render it
  // immediately. Loading state is only for the cold case where there is truly
  // nothing to show — otherwise navigation to /sessions feels janky because we
  // hide perfectly-good cached rows behind a spinner while the new key fetches.
  const hasAnySessionsData = sessionsPageData !== undefined &&
    (emptyStateReady || filteredSessions.length > 0);
  const showLoading =
    !hasAnySessionsData &&
    (isWorkspaceConfigPending ||
      !activeWorkspaceVaultId ||
      !emptyStateReady ||
      !sessionsQueryHasFetched ||
      (sessionsQueryIsError && filteredSessions.length === 0) ||
      isLoading);

  const hasActiveFilters =
    filterOption !== "all" ||
    timeFilter !== "all" ||
    (currentAccountId !== null && currentAccountId !== undefined);
  const canClearFilters =
    filterOption !== "all" ||
    timeFilter !== "all" ||
    includeSharedSessions ||
    (!!onClearAccountFilter &&
      currentAccountId !== null &&
      currentAccountId !== undefined);

  const clearAllFilters = useCallback(() => {
    setFilterOption("all");
    setTimeFilter("all");
    setIncludeSharedSessions(false);
    if (onClearAccountFilter) onClearAccountFilter();
  }, [onClearAccountFilter]);

  useEffect(() => {
    const shouldConfirmBaseEmpty =
      !showLoading &&
      !searchQuery.trim() &&
      !hasActiveFilters &&
      filteredSessions.length === 0 &&
      Boolean(activeWorkspaceVaultId);

    if (!shouldConfirmBaseEmpty) {
      setIsBaseEmptyConfirmed(false);
      return;
    }

    let cancelled = false;
    setIsBaseEmptyConfirmed(false);

    const confirmFromSqlite = async () => {
      try {
        const localdb = await import("../lib/sqlitedb");
        await localdb.ensureReady();

        const readForVault = async () => {
          const allSessions = await localdb.getAll(localdb.STORE_SESSIONS);
          return allSessions.filter((session) => session.vault_id === activeWorkspaceVaultId);
        };

        const firstPass = await readForVault();
        if (cancelled) return;
        if (firstPass.length > 0) return;

        await new Promise<void>((resolve) => window.setTimeout(resolve, 200));
        const secondPass = await readForVault();
        if (cancelled) return;

        if (secondPass.length === 0) {
          setIsBaseEmptyConfirmed(true);
        }
      } catch (error) {
        if (!cancelled) {
          // Fail closed: never render a false empty-state placeholder if local
          // SQLite readiness is transiently delayed during startup.
          console.debug("[SessionCardsView] empty-state confirmation fallback:", error);
        }
      }
    };

    void confirmFromSqlite();
    return () => {
      cancelled = true;
    };
  }, [
    activeWorkspaceVaultId,
    hasActiveFilters,
    searchQuery,
    filteredSessions.length,
    showLoading,
  ]);

  const showBaseEmptyConfirmationLoading =
    !showLoading &&
    !searchQuery.trim() &&
    !hasActiveFilters &&
    sessions.length === 0 &&
    (!isBaseEmptyConfirmed || !isSyncSettledForEmptyState);

  useEffect(() => {
    const shouldWaitForSyncBeforeEmpty =
      !showLoading &&
      !searchQuery.trim() &&
      !hasActiveFilters &&
      filteredSessions.length === 0;

    if (!shouldWaitForSyncBeforeEmpty || isDesktop()) {
      setIsSyncSettledForEmptyState(true);
      return;
    }

    let cancelled = false;
    let timeoutId: number | null = null;
    let unsubscribe: (() => void) | null = null;
    setIsSyncSettledForEmptyState(false);

    const settle = () => {
      if (cancelled) return;
      setIsSyncSettledForEmptyState(true);
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    void (async () => {
      try {
        const { syncEngine } = await import("../lib/syncEngine");
        const status = syncEngine.getStatus();
        if (status === "synced" || status === "error" || status === "offline") {
          settle();
          return;
        }

        unsubscribe = syncEngine.onStatusChange((nextStatus) => {
          if (
            nextStatus === "synced" ||
            nextStatus === "error" ||
            nextStatus === "offline"
          ) {
            settle();
          }
        });
      } catch {
        settle();
      }
    })();

    timeoutId = window.setTimeout(() => {
      settle();
    }, 6000);

    return () => {
      cancelled = true;
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, [hasActiveFilters, searchQuery, filteredSessions.length, showLoading]);

  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const calendarTimelineRef = useRef<HTMLDivElement | null>(null);

  // A month view needs the complete filtered result set rather than only the
  // first paginated list page. Continue paging in the background while the
  // calendar is active.
  useEffect(() => {
    if (
      !isActive ||
      viewMode === "list" ||
      showLoading ||
      !hasNextPage ||
      sessionsQueryIsFetching
    ) {
      return;
    }
    void fetchNextPage();
  }, [
    fetchNextPage,
    hasNextPage,
    isActive,
    sessions.length,
    sessionsQueryIsFetching,
    showLoading,
    viewMode,
  ]);


  const dropdownAccountId = useMemo<number | null>(() => {
    if (!filterOption.startsWith("account-")) return null;
    const parsed = parseInt(filterOption.replace("account-", ""), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }, [filterOption]);

  const externalAccountName = useMemo(() => {
    if (currentAccountId === null || currentAccountId === undefined) return null;
    const account = accounts.find((a) => a.id === currentAccountId);
    return account?.name || "Account";
  }, [accounts, currentAccountId]);

  const dropdownAccountName = useMemo(() => {
    if (dropdownAccountId === null) return null;
    const account = accounts.find((a) => a.id === dropdownAccountId);
    return account?.name || "Account";
  }, [accounts, dropdownAccountId]);

  const accountsById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const account of accounts) {
      map.set(String(account.id), account);
    }
    return map;
  }, [accounts]);

  const accountSummaryById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const summary of accountSummaries) {
      map.set(String(summary.account.id), summary.account);
    }
    return map;
  }, [accountSummaries]);

  // Listen for session updates (DOM event from local changes)
  useEffect(() => {
    const handleSessionUpdated = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() });
    };
    window.addEventListener("session-updated", handleSessionUpdated);
    return () =>
      window.removeEventListener("session-updated", handleSessionUpdated);
  }, [queryClient]);

  // Listen for canonical realtime sync updates.
  useEffect(() => {
    let refreshTimer: number | null = null;

    const scheduleRefresh = () => {
      if (refreshTimer !== null) {
        return;
      }

      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() });
        // Account list may change because session-account links create/remove
        // accounts; invalidate the shared cache and let useAccountsListQuery
        // refetch in the background.
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
      }, 120);
    };

    const unlistenSaved = listen("data-saved", scheduleRefresh);
    const unsubscribe = listen<{
      reason?: string;
      domains?: Array<
        | "accounts"
        | "sessions"
        | "account_notes"
        | "session_notes"
        | "account_comments"
        | "pinned_resources"
        | "talk_tracks"
        | "vaults"
        | "sources"
        | "calendar"
        | "workspace"
      >;
    }>("sync-data-changed", (event) => {
      const domains = event.payload?.domains ?? [];
      if (!domains.includes("sessions") && !domains.includes("session_notes") && !domains.includes("workspace")) {
        return;
      }

      scheduleRefresh();
    });
    return () => {
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
      }
      unsubscribe.then((unsub) => unsub());
      unlistenSaved.then((unsub) => unsub()).catch(() => {});
    };
  }, [queryClient]);

  useEffect(() => {
    const unlistenWorkspaceChanged = listen("workspace-vault-changed", () => {
      console.log("[SessionCardsView] workspace-vault-changed event received");
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    });

    return () => {
       unlistenWorkspaceChanged.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [queryClient]);

  // Session-linked calendar details are refreshed by the shared calendar sync path.
  // Avoid per-session refresh-on-mount here because it dirties sessions during
  // startup and causes unnecessary sync churn across app launches.

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;

      if (
        sortDropdownRef.current &&
        !sortDropdownRef.current.contains(e.target as Node)
      ) {
        const isInsideSortMenu =
          !!sortMenuPortalRef.current &&
          sortMenuPortalRef.current.contains(target);
        if (!isInsideSortMenu) {
          setShowSortDropdown(false);
          setSortMenuPosition(null);
        }
      }
      const isInsideFilterMenu =
        !!filterMenuPortalRef.current &&
        filterMenuPortalRef.current.contains(target);
      const submenuEl = document.querySelector(
        ".sessions-dropdown__submenu--portal",
      );
      const isClickInsideSubmenu = submenuEl && submenuEl.contains(target);
      if (
        filterDropdownRef.current &&
        !filterDropdownRef.current.contains(target) &&
        !isInsideFilterMenu &&
        !isClickInsideSubmenu
      ) {
        setShowFilterDropdown(false);
        setFilterMenuPosition(null);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (!showFilterDropdown) {
      setShowAccountSubmenu(false);
      setFilterMenuPosition(null);
    }
  }, [showFilterDropdown]);

  useEffect(() => {
    if (!showSortDropdown) {
      setSortMenuPosition(null);
    }
  }, [showSortDropdown]);

  const closeSessionMenus = useCallback(() => {
    setShowSortDropdown(false);
    setSortMenuPosition(null);
    setShowFilterDropdown(false);
    setFilterMenuPosition(null);
    setShowAccountSubmenu(false);
  }, []);

  const handleNewSession = useCallback(() => {
    onNewSession(currentAccountId);
  }, [currentAccountId, onNewSession]);

  const handleDelete = async (sessionId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();
    const confirmed = await askDialog(
      "Are you sure you want to delete this meeting? This will delete all transcriptions, chat messages, and notes associated with it.",
      { title: "Delete Meeting", kind: "warning" },
    );

    if (!confirmed) return;

    try {
      const targetSession = sessions.find((s) => s.id === sessionId);
      await invoke("delete_session", { sessionId });
      if (isPlaceholderSessionMetadata(targetSession?.metadata ?? null)) {
        markPlaceholderSessionDismissed();
      }
      queryClient.invalidateQueries({
        queryKey: queryKeys.sessions.list(),
      });
      toast.success("Meeting deleted");
    } catch (error) {
      console.error("Failed to delete session:", error);
      toastError("Failed to delete meeting");
    }
  };

  const selectedCount = selectedSessionIds.size;

  const clearSelection = useCallback(() => {
    selectionAnchorSessionIdRef.current = null;
    setSelectedSessionIds(new Set());
  }, []);

  useEffect(() => {
    clearSelection();
    if (viewMode === "calendar") {
      setShowSortDropdown(false);
      setSortMenuPosition(null);
    }
  }, [clearSelection, viewMode]);

  const finishBulkSelection = useCallback(
    (successCount: number, failedSessionIds: EntityId[]) => {
      if (failedSessionIds.length > 0) {
        selectionAnchorSessionIdRef.current = null;
        setSelectedSessionIds(new Set(failedSessionIds));
        return;
      }

      if (successCount > 0) {
        clearSelection();
      }
    },
    [clearSelection],
  );

  const setSessionSelected = useCallback((sessionId: EntityId, selected: boolean) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);

  const setManySelected = useCallback((sessionIds: EntityId[], selected: boolean) => {
    if (sessionIds.length === 0) return;
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      for (const id of sessionIds) {
        if (selected) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const handleBulkDelete = useCallback(async () => {
    if (selectedSessionIds.size === 0) return;

    const ids = Array.from(selectedSessionIds);
    const deletingPlaceholder = sessions.some(
      (session) =>
        ids.includes(session.id) &&
        isPlaceholderSessionMetadata(session.metadata),
    );
    const confirmed = await askDialog(
      `Are you sure you want to delete ${ids.length} meeting${ids.length === 1 ? "" : "s"}? This will delete all transcriptions, chat messages, and notes associated with ${ids.length === 1 ? "it" : "them"}.`,
      { title: "Delete Meetings", kind: "warning" },
    );

    if (!confirmed) return;

    setIsBulkDeleting(true);
    const successIds = new Set<EntityId>();
    const failedSessionIds: EntityId[] = [];
    let failed = 0;

    try {
      for (const sessionId of ids) {
        try {
          await invoke("delete_session", { sessionId });
          successIds.add(sessionId);
        } catch (error) {
          failed += 1;
          failedSessionIds.push(sessionId);
          console.error("Failed to delete session:", sessionId, error);
        }
      }

      if (deletingPlaceholder && successIds.size > 0) {
        markPlaceholderSessionDismissed();
      }

      queryClient.invalidateQueries({
        queryKey: queryKeys.sessions.list(),
      });
      finishBulkSelection(successIds.size, failedSessionIds);

      if (successIds.size > 0 && failed === 0) {
        toast.success(
          `Deleted ${successIds.size} meeting${successIds.size === 1 ? "" : "s"}`,
        );
      } else if (successIds.size > 0 && failed > 0) {
        toastError(
          `Deleted ${successIds.size} meeting${successIds.size === 1 ? "" : "s"}. Failed to delete ${failed}.`,
        );
      } else {
        toastError("Failed to delete meetings");
      }
    } finally {
      setIsBulkDeleting(false);
    }
  }, [finishBulkSelection, queryClient, selectedSessionIds, sessions]);

  const handleCopySessionLink = async (
    sessionId: EntityId,
    e: React.MouseEvent,
  ) => {
    e.stopPropagation();
    try {
      const link = await invoke<string>("get_session_share_link", {
        sessionId,
      });
      try {
        await writeClipboardText(link);
      } catch (err) {
        await navigator.clipboard.writeText(link);
      }
      toast.success("Meeting link copied");
    } catch (error) {
      console.error("Failed to copy session link:", error);
      toastError("Failed to copy meeting link");
    }
  };

  const handleOpenCalendarEvent = useCallback(
    async (session: Session, e: React.MouseEvent) => {
      e.stopPropagation();
      if (!session.calendar_event_id) return;

      try {
        const result = await refreshLinkedCalendarEvent(
          session.id,
          session.calendar_event_id,
        );
        if (result.status !== "linked") {
          await queryClient.invalidateQueries({
            queryKey: queryKeys.sessions.list(),
          });
          queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
        }
        if (result.status === "unlinked") {
          toastError("Calendar event was deleted. Meeting unlinked.");
          return;
        }
        if (result.status === "cancelled") {
          toastError("This meeting was cancelled.");
          return;
        }
        if (result.status === "deleted") {
          toastError("This calendar event was deleted.");
          return;
        }
        if (result.event?.html_link) {
          openUrl(result.event.html_link);
        }
      } catch (err) {
        console.error("Failed to open calendar event:", err);
      }
    },
    [queryClient],
  );

  const handleLinkUpcomingCalendarEvent = useCallback(
    async (session: Session, e: React.MouseEvent) => {
      e.stopPropagation();
      setLinkingSessionId(session.id);
      setCalendarEvents([]);
      setIsLoadingCalendarEvents(true);

      try {
        const events = await getUpcomingCalendarEvents({ maxResults: 20 });
        setCalendarEvents(events);
      } catch (error) {
        console.error("Failed to fetch calendar events:", error);
        toastError("Failed to fetch calendar events");
      } finally {
        setIsLoadingCalendarEvents(false);
      }
    },
    [],
  );

  const handleSelectCalendarEvent = useCallback(
    async (sessionId: EntityId, event: CalendarEvent) => {
      try {
        await invoke("link_session_to_calendar_event", {
          sessionId,
          eventId: event.id,
          eventSummary: event.summary,
          eventStart: event.start,
          eventEnd: event.end,
        });

        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all }),
        ]);
        setLinkingSessionId(null);
        toast.success("Calendar event linked");
      } catch (error) {
        console.error("Failed to link calendar event:", error);
        toastError("Failed to link calendar event");
      }
    },
    [queryClient],
  );

  const visibleSessionIdsSignature = useMemo(
    () => sortedSessions.map((session) => String(session.id)).join(","),
    [sortedSessions],
  );
  const visibleSessionIds = useMemo(
    () => sortedSessions.map((session) => session.id),
    [visibleSessionIdsSignature],
  );

  // Keep selection scoped to the currently visible sessions (after filters/sort/search).
  // This avoids bulk-deleting items that are no longer visible.
  useEffect(() => {
    const visibleIds = new Set(visibleSessionIds);

    // If the anchor is no longer visible due to filtering/sorting, drop it.
    if (
      selectionAnchorSessionIdRef.current !== null &&
      !visibleIds.has(selectionAnchorSessionIdRef.current)
    ) {
      selectionAnchorSessionIdRef.current = null;
    }

    setSelectedSessionIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<EntityId>();
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleSessionIds]);

  // Group sessions by date (only when sorting by date)
  const groupedSessions = useMemo(() => {
    const isDateSort = sortOption.startsWith("date-");
    const declinedSessions = isDateSort
      ? sortedSessions.filter((session) => isSessionDeclined(session))
      : [];
    const rankableSessions =
      declinedSessions.length > 0
        ? sortedSessions.filter((session) => !isSessionDeclined(session))
        : sortedSessions;
    const placeholderSessions = rankableSessions.filter((session) =>
      isPlaceholderSessionMetadata(session.metadata),
    );
    const regularSessions =
      placeholderSessions.length > 0
        ? rankableSessions.filter(
            (session) => !isPlaceholderSessionMetadata(session.metadata),
          )
        : rankableSessions;

    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    const ongoing = regularSessions.filter((session) =>
      isSessionHappeningNow(session, nowMs),
    );
    const nonOngoingRegularSessions =
      ongoing.length > 0
        ? regularSessions.filter((session) => !isSessionHappeningNow(session, nowMs))
        : regularSessions;

    // Only group when sorting by date
    if (!isDateSort) {
      return [
        ...(placeholderSessions.length > 0
          ? [{ label: "Getting Started", sessions: placeholderSessions }]
          : []),
        ...(ongoing.length > 0 ? [{ label: "Happening now", sessions: ongoing }] : []),
        { label: "All Meetings", sessions: nonOngoingRegularSessions },
      ];
    }
    const upcoming: Session[] = [];
    const past: Session[] = [];

    nonOngoingRegularSessions.forEach((session) => {
      if (isSessionUpcomingOrOngoing(session, nowSeconds)) upcoming.push(session);
      else past.push(session);
    });

    // Clear, non-misleading grouping when using calendar-associated datetimes.
    if (sortOption === "date-asc") {
      return [
        ...(placeholderSessions.length > 0
          ? [{ label: "Getting Started", sessions: placeholderSessions }]
          : []),
        ...(ongoing.length > 0
          ? [{ label: "Happening now", sessions: ongoing }]
          : []),
        ...(past.length > 0 ? [{ label: "Past", sessions: past }] : []),
        ...(upcoming.length > 0
          ? [{ label: "Upcoming", sessions: upcoming }]
          : []),
        ...(declinedSessions.length > 0
          ? [{ label: "Declined", sessions: declinedSessions }]
          : []),
      ];
    }

    return [
      ...(placeholderSessions.length > 0
        ? [{ label: "Getting Started", sessions: placeholderSessions }]
        : []),
      ...(ongoing.length > 0
        ? [{ label: "Happening now", sessions: ongoing }]
        : []),
      ...(upcoming.length > 0
        ? [{ label: "Upcoming", sessions: upcoming }]
        : []),
      ...(past.length > 0 ? [{ label: "Past", sessions: past }] : []),
      ...(declinedSessions.length > 0
        ? [{ label: "Declined", sessions: declinedSessions }]
        : []),
    ];
  }, [sortedSessions, sortOption]);

  const orderedVisibleSessionIds = useMemo(
    () => groupedSessions.flatMap((group) => group.sessions.map((session) => session.id)),
    [groupedSessions],
  );

  const sessionListItems = useMemo<SessionListItem[]>(
    () =>
      groupedSessions.flatMap((group) => [
        {
          type: "header" as const,
          key: `header:${group.label}`,
          groupLabel: group.label,
          groupSessions: group.sessions,
        },
        ...group.sessions.map((session) => ({
          type: "session" as const,
          key: `session:${String(session.id)}`,
          groupLabel: group.label,
          groupSessions: group.sessions,
          session,
        })),
      ]),
    [groupedSessions],
  );

  const sessionListIndexBySessionId = useMemo(() => {
    const indexes = new Map<string, number>();
    sessionListItems.forEach((item, index) => {
      if (item.type === "session") {
        indexes.set(String(item.session.id), index);
      }
    });
    return indexes;
  }, [sessionListItems]);

  const estimateSessionListItemSize = useCallback(
    (index: number) => {
      const item = sessionListItems[index];
      if (!item) return SESSION_LIST_LOADER_ESTIMATE;
      if (item.type === "header") return SESSION_LIST_HEADER_ESTIMATE;

      const scrollWidth = contentScrollRef.current?.clientWidth ?? window.innerWidth;
      const usesResponsiveRows =
        document.documentElement.dataset.runtime === "web" && scrollWidth <= 950;
      return usesResponsiveRows
        ? SESSION_LIST_RESPONSIVE_ROW_ESTIMATE
        : SESSION_LIST_ROW_ESTIMATE;
    },
    [sessionListItems],
  );

  const sessionListVirtualizer = useVirtualizer({
    count:
      viewMode === "list"
        ? sessionListItems.length + (hasNextPage || isFetchingNextPage ? 1 : 0)
        : 0,
    getScrollElement: () => contentScrollRef.current,
    getItemKey: (index) => sessionListItems[index]?.key ?? "sessions-page-loader",
    estimateSize: estimateSessionListItemSize,
    measureElement: (element) => element.getBoundingClientRect().height,
    overscan: SESSION_LIST_OVERSCAN,
    isScrollingResetDelay: 100,
    useAnimationFrameWithResizeObserver: true,
    enabled: viewMode === "list" && !showLoading && sessionListItems.length > 0,
  });
  const virtualSessionListItems = sessionListVirtualizer.getVirtualItems();
  const sessionListPaddingTop = virtualSessionListItems[0]?.start ?? 0;
  const sessionListPaddingBottom = virtualSessionListItems.length
    ? Math.max(
        0,
        sessionListVirtualizer.getTotalSize() -
          virtualSessionListItems[virtualSessionListItems.length - 1].end,
      )
    : 0;

  const firstVisibleSessionListMeasurement =
    viewMode === "list" && sessionListItems.length > 0
      ? sessionListVirtualizer.getVirtualItemForOffset(
          sessionListVirtualizer.scrollOffset ?? 0,
        )
      : undefined;
  const firstVisibleSessionListItem = firstVisibleSessionListMeasurement
    ? sessionListItems[firstVisibleSessionListMeasurement.index]
    : undefined;
  const activeStickySessionGroup =
    firstVisibleSessionListItem?.type === "session"
      ? {
          label: firstVisibleSessionListItem.groupLabel,
          sessions: firstVisibleSessionListItem.groupSessions,
        }
      : null;

  useEffect(() => {
    const lastVirtualItem = virtualSessionListItems.at(-1);
    if (
      !isActive ||
      !lastVirtualItem ||
      !hasNextPage ||
      sessionsQueryIsFetching ||
      lastVirtualItem.index <
        Math.max(0, sessionListItems.length - SESSION_LIST_PREFETCH_THRESHOLD)
    ) {
      return;
    }
    void fetchNextPage();
  }, [
    fetchNextPage,
    hasNextPage,
    isActive,
    sessionListItems.length,
    sessionsQueryIsFetching,
    virtualSessionListItems,
  ]);

  useEffect(() => {
    if (viewMode !== "list") return;
    sessionListVirtualizer.scrollToOffset(0);
  }, [
    currentAccountId,
    filterOption,
    includeSharedSessions,
    sessionListVirtualizer,
    sortOption,
    timeFilter,
    trimmedSearchQuery,
    viewMode,
  ]);

  const focusSessionRow = useCallback(
    (sessionId: EntityId) => {
      const listIndex = sessionListIndexBySessionId.get(String(sessionId));
      if (listIndex === undefined) return;

      const focusRenderedRow = () => {
        const rows = contentScrollRef.current?.querySelectorAll<HTMLElement>(
          ".session-row[data-session-id]",
        );
        const row = rows
          ? Array.from(rows).find(
              (candidate) => candidate.dataset.sessionId === String(sessionId),
            )
          : undefined;
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: "nearest" });
        return Boolean(row);
      };

      if (focusRenderedRow()) return;
      sessionListVirtualizer.scrollToIndex(listIndex, { align: "auto" });
      window.requestAnimationFrame(() => {
        if (focusRenderedRow()) return;
        window.requestAnimationFrame(focusRenderedRow);
      });
    },
    [sessionListIndexBySessionId, sessionListVirtualizer],
  );

  useEffect(() => {
    if (!isActive) return;

    const isInteractiveTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      return Boolean(
        target.closest(
          "input, textarea, select, button, a, [contenteditable='true']",
        ),
      );
    };

    const handleSessionRowKeyDown = (event: KeyboardEvent) => {
      if (
        !["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape"].includes(
          event.key,
        ) ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      const focusedRow = active?.closest<HTMLElement>(".session-row") ?? null;
      const focusedId = focusedRow?.dataset.sessionId;
      const focusedIndex = focusedId
        ? orderedVisibleSessionIds.findIndex((id) => String(id) === focusedId)
        : -1;

      if (event.key === "Escape") {
        if (focusedRow) {
          event.preventDefault();
          focusedRow.blur();
        }
        return;
      }
      if (event.key === "Enter") {
        if (focusedRow) {
          event.preventDefault();
          focusedRow.click();
        }
        return;
      }
      if (orderedVisibleSessionIds.length === 0) return;

      event.preventDefault();
      if (event.key === "Home") {
        focusSessionRow(orderedVisibleSessionIds[0]);
      } else if (event.key === "End") {
        focusSessionRow(orderedVisibleSessionIds[orderedVisibleSessionIds.length - 1]);
      } else if (event.key === "ArrowDown") {
        const nextIndex =
          focusedIndex < 0
            ? 0
            : Math.min(focusedIndex + 1, orderedVisibleSessionIds.length - 1);
        focusSessionRow(orderedVisibleSessionIds[nextIndex]);
      } else {
        const nextIndex = focusedIndex <= 0 ? 0 : focusedIndex - 1;
        focusSessionRow(orderedVisibleSessionIds[nextIndex]);
      }
    };

    window.addEventListener("keydown", handleSessionRowKeyDown, true);
    return () => window.removeEventListener("keydown", handleSessionRowKeyDown, true);
  }, [focusSessionRow, isActive, orderedVisibleSessionIds]);

  const calendarDays = useMemo(() => {
    const firstOfMonth = new Date(
      calendarDate.getFullYear(),
      calendarDate.getMonth(),
      1,
    );
    const gridStart = new Date(firstOfMonth);
    gridStart.setDate(firstOfMonth.getDate() - firstOfMonth.getDay());

    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(gridStart);
      date.setDate(gridStart.getDate() + index);
      return date;
    });
  }, [calendarDate]);

  const visibleCalendarDays = useMemo(
    () =>
      showCalendarWeekends
        ? calendarDays
        : calendarDays.filter((date) => date.getDay() !== 0 && date.getDay() !== 6),
    [calendarDays, showCalendarWeekends],
  );

  const calendarWeekDays = useMemo(() => {
    const weekStart = new Date(
      calendarDate.getFullYear(),
      calendarDate.getMonth(),
      calendarDate.getDate() - calendarDate.getDay(),
    );
    return Array.from({ length: 7 }, (_, index) => {
      const date = new Date(weekStart);
      date.setDate(weekStart.getDate() + index);
      return date;
    });
  }, [calendarDate]);

  const visibleCalendarWeekDays = useMemo(
    () =>
      showCalendarWeekends
        ? calendarWeekDays
        : calendarWeekDays.filter(
            (date) => date.getDay() !== 0 && date.getDay() !== 6,
          ),
    [calendarWeekDays, showCalendarWeekends],
  );

  const calendarSessionsByDate = useMemo(() => {
    const byDate = new Map<string, Session[]>();
    for (const session of sortedSessions) {
      const date = getSessionDateObject(session);
      if (!date) continue;
      const key = getLocalDateKey(date);
      const existing = byDate.get(key);
      if (existing) existing.push(session);
      else byDate.set(key, [session]);
    }

    for (const daySessions of byDate.values()) {
      daySessions.sort((a, b) => {
        const aTime = getSessionDateObject(a)?.getTime() ?? 0;
        const bTime = getSessionDateObject(b)?.getTime() ?? 0;
        return aTime - bTime;
      });
    }
    return byDate;
  }, [sortedSessions]);

  const calendarDaySessions = useMemo(
    () => calendarSessionsByDate.get(getLocalDateKey(calendarDate)) ?? [],
    [calendarDate, calendarSessionsByDate],
  );

  const calendarVisibleMeetingCount = useMemo(() => {
    const visibleDates =
      calendarViewMode === "month"
        ? visibleCalendarDays
        : calendarViewMode === "week"
          ? visibleCalendarWeekDays
          : [calendarDate];

    return visibleDates.reduce(
      (count, date) =>
        count +
        (calendarSessionsByDate.get(getLocalDateKey(date))?.length ?? 0),
      0,
    );
  }, [
    calendarDate,
    calendarSessionsByDate,
    calendarViewMode,
    visibleCalendarDays,
    visibleCalendarWeekDays,
  ]);

  const meetingCountLabel =
    viewMode === "calendar"
      ? `${calendarVisibleMeetingCount} ${calendarVisibleMeetingCount === 1 ? "meeting" : "meetings"}`
      : listMeetingCountLabel;

  const calendarDayTimeline = useMemo(
    () => layoutCalendarTimeline(calendarDaySessions),
    [calendarDaySessions],
  );

  const calendarWeekTimelines = useMemo(() => {
    const timelines = new Map<string, CalendarTimelineItem[]>();
    for (const date of visibleCalendarWeekDays) {
      const key = getLocalDateKey(date);
      timelines.set(
        key,
        layoutCalendarTimeline(calendarSessionsByDate.get(key) ?? []),
      );
    }
    return timelines;
  }, [calendarSessionsByDate, visibleCalendarWeekDays]);

  const calendarRangeLabel = useMemo(() => {
    if (calendarViewMode === "day") {
      return calendarDate.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      });
    }
    if (calendarViewMode === "week") {
      const first = visibleCalendarWeekDays[0];
      const last = visibleCalendarWeekDays[visibleCalendarWeekDays.length - 1];
      if (!first || !last) return "";
      const sameYear = first.getFullYear() === last.getFullYear();
      const sameMonth = sameYear && first.getMonth() === last.getMonth();
      const firstMonthDay = first.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      });

      if (sameMonth) {
        return `${firstMonthDay} – ${last.getDate()}, ${last.getFullYear()}`;
      }

      const lastMonthDay = last.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      });
      if (sameYear) {
        return `${firstMonthDay} – ${lastMonthDay}, ${last.getFullYear()}`;
      }

      return `${firstMonthDay}, ${first.getFullYear()} – ${lastMonthDay}, ${last.getFullYear()}`;
    }
    return calendarDate.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });
  }, [calendarDate, calendarViewMode, visibleCalendarWeekDays]);

  const moveCalendarRange = useCallback((offset: number) => {
    setCalendarDate((current) => {
      if (calendarViewMode === "month") {
        return new Date(current.getFullYear(), current.getMonth() + offset, 1);
      }
      const dayOffset = calendarViewMode === "week" ? offset * 7 : offset;
      return new Date(
        current.getFullYear(),
        current.getMonth(),
        current.getDate() + dayOffset,
      );
    });
  }, [calendarViewMode]);

  const resetCalendarToToday = useCallback(() => {
    const today = new Date();
    setCalendarDate(new Date(today.getFullYear(), today.getMonth(), today.getDate()));
  }, []);

  useEffect(() => {
    if (!isActive) return;

    const handleCalendarShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      const key = event.key.toLowerCase();
      if (showCalendarShortcuts) {
        if (key === "escape") {
          event.preventDefault();
          setShowCalendarShortcuts(false);
        }
        return;
      }

      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable='true'], [role='dialog']",
        ) ||
        document.querySelector(
          ".modal-overlay, .sessions-dropdown__menu--portal, .sessions-dropdown__submenu--portal",
        )
      ) {
        return;
      }
      if (event.shiftKey && key !== "?") return;

      const selectCalendarView = (mode: CalendarViewMode) => {
        setViewMode("calendar");
        setCalendarViewMode(mode);
      };

      switch (key) {
        case "j":
        case "n":
          if (viewMode !== "calendar") return;
          event.preventDefault();
          moveCalendarRange(1);
          break;
        case "k":
        case "p":
          if (viewMode !== "calendar") return;
          event.preventDefault();
          moveCalendarRange(-1);
          break;
        case "t":
          if (viewMode !== "calendar") return;
          event.preventDefault();
          resetCalendarToToday();
          break;
        case "1":
        case "d":
          event.preventDefault();
          selectCalendarView("day");
          break;
        case "2":
        case "w":
          event.preventDefault();
          selectCalendarView("week");
          break;
        case "3":
        case "m":
          event.preventDefault();
          selectCalendarView("month");
          break;
        case "5":
        case "a":
          event.preventDefault();
          setViewMode("list");
          break;
        case "/":
          if (!searchInputRef.current) return;
          event.preventDefault();
          searchInputRef.current.focus();
          searchInputRef.current.select();
          break;
        case "c":
          event.preventDefault();
          handleNewSession();
          break;
        case "r":
          event.preventDefault();
          void queryClient.invalidateQueries({
            queryKey: queryKeys.sessions.list(),
          });
          break;
        case "s":
          if (!onOpenCalendarSettings) return;
          event.preventDefault();
          onOpenCalendarSettings();
          break;
        case "?":
          event.preventDefault();
          setShowCalendarShortcuts(true);
          break;
      }
    };

    window.addEventListener("keydown", handleCalendarShortcut, true);
    return () =>
      window.removeEventListener("keydown", handleCalendarShortcut, true);
  }, [
    handleNewSession,
    isActive,
    moveCalendarRange,
    onOpenCalendarSettings,
    queryClient,
    resetCalendarToToday,
    showCalendarShortcuts,
    viewMode,
  ]);

  useEffect(() => {
    if (
      viewMode !== "calendar" ||
      calendarViewMode === "month" ||
      showLoading
    ) {
      return;
    }

    const timeline = calendarTimelineRef.current;
    if (!timeline) return;
    const mode = calendarViewMode;
    let persistenceFrame: number | null = null;

    const capturePosition = () => {
      calendarTimelineScrollPositionsRef.current[mode] = {
        top: timeline.scrollTop,
        left: timeline.scrollLeft,
      };
    };
    const persistPosition = () => {
      capturePosition();
      writeCalendarTimelineScrollPositions(
        calendarTimelineScrollPositionsRef.current,
      );
      persistenceFrame = null;
    };
    const handleTimelineScroll = () => {
      capturePosition();
      if (persistenceFrame === null) {
        persistenceFrame = window.requestAnimationFrame(persistPosition);
      }
    };

    timeline.addEventListener("scroll", handleTimelineScroll, { passive: true });
    return () => {
      timeline.removeEventListener("scroll", handleTimelineScroll);
      if (persistenceFrame !== null) {
        window.cancelAnimationFrame(persistenceFrame);
      }
      persistPosition();
    };
  }, [calendarViewMode, showLoading, viewMode]);

  useEffect(() => {
    if (
      viewMode !== "calendar" ||
      calendarViewMode === "month" ||
      showLoading
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const timeline = calendarTimelineRef.current;
      if (!timeline) return;

      const today = new Date();
      const selectedRangeIncludesToday =
        calendarViewMode === "day"
          ? getLocalDateKey(calendarDate) === getLocalDateKey(today)
          : visibleCalendarWeekDays.some(
              (date) => getLocalDateKey(date) === getLocalDateKey(today),
            );
      const persistedPosition =
        calendarTimelineScrollPositionsRef.current[calendarViewMode];
      if (persistedPosition && !selectedRangeIncludesToday) {
        timeline.scrollTop = persistedPosition.top;
        timeline.scrollLeft = persistedPosition.left;
        return;
      }
      if (persistedPosition) {
        timeline.scrollLeft = persistedPosition.left;
      }

      const firstMeetingMinute =
        calendarViewMode === "day"
          ? calendarDayTimeline[0]?.startMinute
          : Math.min(
              ...Array.from(calendarWeekTimelines.values())
                .flat()
                .map((item) => item.startMinute),
            );
      const focusMinute = selectedRangeIncludesToday
        ? today.getHours() * 60 + today.getMinutes()
        : Number.isFinite(firstMeetingMinute)
          ? firstMeetingMinute
          : 8 * 60;
      timeline.scrollTop = Math.max(0, focusMinute - 90);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    calendarDate,
    calendarDayTimeline,
    calendarViewMode,
    calendarWeekTimelines,
    showLoading,
    visibleCalendarWeekDays,
    viewMode,
  ]);

  const handleSessionSelectionChange = useCallback(
    (sessionId: EntityId, e: React.ChangeEvent<HTMLInputElement>) => {
      const selected = e.target.checked;
      const native = e.nativeEvent as unknown as MouseEvent;
      const isShift = Boolean((native as any)?.shiftKey);

      if (isShift && selectionAnchorSessionIdRef.current !== null) {
        const anchorId = selectionAnchorSessionIdRef.current;
        const anchorIndex = orderedVisibleSessionIds.indexOf(anchorId);
        const clickedIndex = orderedVisibleSessionIds.indexOf(sessionId);

        if (anchorIndex !== -1 && clickedIndex !== -1) {
          const start = Math.min(anchorIndex, clickedIndex);
          const end = Math.max(anchorIndex, clickedIndex);
          const rangeIds = orderedVisibleSessionIds.slice(start, end + 1);
          setManySelected(rangeIds, selected);
          selectionAnchorSessionIdRef.current = sessionId;
          return;
        }
      }

      setSessionSelected(sessionId, selected);
      selectionAnchorSessionIdRef.current = sessionId;
    },
    [orderedVisibleSessionIds, setManySelected, setSessionSelected],
  );

  const renderSessionGroupHeaderContents = (
    groupLabel: string,
    groupSessions: Session[],
  ) => (
    <>
      <input
        type="checkbox"
        className="session-list__group-select"
        disabled={isBulkDeleting || groupSessions.length === 0}
        checked={
          groupSessions.length > 0 &&
          groupSessions.every((session) => selectedSessionIds.has(session.id))
        }
        ref={(element) => {
          if (!element) return;
          const selectedInGroup = groupSessions.reduce(
            (sum, session) =>
              sum + (selectedSessionIds.has(session.id) ? 1 : 0),
            0,
          );
          element.indeterminate =
            selectedInGroup > 0 && selectedInGroup < groupSessions.length;
        }}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          setManySelected(
            groupSessions.map((session) => session.id),
            event.target.checked,
          );
        }}
        title="Select group"
        aria-label={`Select ${groupLabel} meetings`}
      />
      <span className="session-list__group-label">{groupLabel}</span>
      <span className="session-list__group-count">{groupSessions.length}</span>
    </>
  );

  // Get sort option label
  const getSortLabel = (option: SortOption): string => {
    switch (option) {
      case "date-desc":
        return "Next Up";
      case "date-asc":
        return "Date (Oldest)";
      case "updated-desc":
        return "Recently Updated";
      case "title-asc":
        return "Title (A-Z)";
      case "title-desc":
        return "Title (Z-A)";
      case "duration-desc":
        return "Duration (Longest)";
      case "duration-asc":
        return "Duration (Shortest)";
    }
  };

  // Get filter option label - also considers external currentAccountId filter
  const getFilterLabel = (option: FilterOption): string => {
    // If there's an external account filter, show that account name
    if (currentAccountId !== null && currentAccountId !== undefined) {
      const account = accounts.find((a) => a.id === currentAccountId);
      return account?.name || "Account";
    }
    if (option === "all") return "All";
    if (option === "has-notes") return "Has Notes";
    if (option === "has-duration") return "Has Duration";
    if (isSessionMeetingClassFilterOption(option)) {
      return SESSION_MEETING_CLASS_FILTER_LABELS[option];
    }
    if (option.startsWith("account-")) {
      const accountId = parseInt(option.replace("account-", ""), 10);
      const account = accounts.find((a) => a.id === accountId);
      return account?.name || "Account";
    }
    return "All";
  };

  // Check if any filter is active (external or dropdown)
  const isFilterActive =
    currentAccountId !== null ||
    filterOption !== "all" ||
    timeFilter !== "all" ||
    includeSharedSessions;

  const filteredAccounts = useMemo(() => {
    const query = accountFilterQuery.trim().toLowerCase();
    if (!query) return accounts;
    return accounts.filter((account) =>
      account.name.toLowerCase().includes(query),
    );
  }, [accounts, accountFilterQuery]);

  const showAccountsSubmenu = useCallback(() => {
    if (accountSubmenuTimeoutRef.current) {
      clearTimeout(accountSubmenuTimeoutRef.current);
    }
    setShowAccountSubmenu(true);
  }, []);

  const hideAccountsSubmenu = useCallback(() => {
    if (accountSubmenuTimeoutRef.current) {
      clearTimeout(accountSubmenuTimeoutRef.current);
    }
    accountSubmenuTimeoutRef.current = setTimeout(() => {
      setShowAccountSubmenu(false);
    }, 120);
  }, []);

  const cancelHideAccountsSubmenu = useCallback(() => {
    if (accountSubmenuTimeoutRef.current) {
      clearTimeout(accountSubmenuTimeoutRef.current);
    }
  }, []);

  const renderCalendarEvent = (session: Session) => {
    const sessionAccount =
      session.account_id == null
        ? null
        : (accountSummaryById.get(String(session.account_id)) ??
          accountsById.get(String(session.account_id)) ??
          null);
    const sessionAccountName = session.account_name ?? sessionAccount?.name ?? null;
    const statusClass = isSessionCancelled(session)
      ? "session-calendar__event--cancelled"
      : isSessionDeclined(session)
        ? "session-calendar__event--declined"
        : "";
    const title = resolveSessionTitle(session);
    const meetingScope = getCalendarMeetingScope(session.meeting_class);

    return (
      <button
        key={session.id}
        type="button"
        className={`session-calendar__event session-calendar__event--${meetingScope} ${statusClass}`}
        onClick={() =>
          onViewSession(session.id, {
            title: session.title,
            slug: session.slug,
            routeId: String(session.slug ?? session.id ?? "").trim() || null,
          })
        }
        title={[
          formatCalendarEventTime(session),
          title,
          meetingScope === "internal" ? "Internal" : "External",
          sessionAccountName,
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        <span className="session-calendar__event-time">
          {formatCalendarEventTime(session)}
        </span>
        <span className="session-calendar__event-title">{title}</span>
      </button>
    );
  };

  const renderTimelineEvent = (
    item: CalendarTimelineItem,
    variant: "week" | "day",
  ) => {
    const { session } = item;
    const sessionAccount =
      session.account_id == null
        ? null
        : (accountSummaryById.get(String(session.account_id)) ??
          accountsById.get(String(session.account_id)) ??
          null);
    const sessionAccountName = session.account_name ?? sessionAccount?.name ?? null;
    const statusClass = isSessionCancelled(session)
      ? "session-calendar__event--cancelled"
      : isSessionDeclined(session)
        ? "session-calendar__event--declined"
        : "";
    const laneWidth = 100 / item.columnCount;
    const laneLeft = laneWidth * item.column;
    const title = resolveSessionTitle(session);
    const meetingScope = getCalendarMeetingScope(session.meeting_class);

    return (
      <button
        key={session.id}
        type="button"
        className={`session-calendar__timeline-event session-calendar__event--${meetingScope} session-calendar__timeline-event--${variant} ${statusClass}`}
        style={{
          top: `${item.top}px`,
          height: `${item.height}px`,
          left: `calc(${laneLeft}% + 2px)`,
          width: `calc(${laneWidth}% - 4px)`,
        }}
        onClick={() =>
          onViewSession(session.id, {
            title: session.title,
            slug: session.slug,
            routeId: String(session.slug ?? session.id ?? "").trim() || null,
          })
        }
        title={[
          formatCalendarEventTimeRange(session),
          title,
          meetingScope === "internal" ? "Internal" : "External",
          sessionAccountName,
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        <span className="session-calendar__timeline-event-time">
          {formatCalendarEventTimeRange(session)}
        </span>
        <span className="session-calendar__timeline-event-title">{title}</span>
        {variant === "day" && item.height >= 52 && sessionAccountName && (
          <span className="session-calendar__timeline-event-account">
            {sessionAccountName}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="session-cards-view">
      <div className="sessions-breadcrumb-bar" ref={sessionsHeaderRef}>
        <div className="sessions-breadcrumb">
          <span className="sessions-breadcrumb__label">Meetings</span>
          <span className="breadcrumb-pill sessions-breadcrumb__pill">
            {meetingCountLabel}
          </span>
        </div>
        <HeaderActionRow
          className={`sessions-breadcrumb__actions ${viewMode === "calendar" ? "sessions-breadcrumb__actions--calendar" : ""}`}
        >
          <PresenceAvatars />
          {unfilteredSessionCount > 0 && (
            <>
              <HeaderSearch
                ref={searchInputRef}
                value={searchQuery}
                onValueChange={setSearchQuery}
                label="Search meetings"
                title="Search meetings (/)"
              />

              {/* Filter Dropdown */}
              <div className="sessions-dropdown" ref={filterDropdownRef}>
                <HeaderActionButton
                  label="Filter"
                  tooltip={`Filter meetings: ${getFilterLabel(filterOption)}`}
                  icon={<LuListFilter />}
                  iconOnly={!showSessionHeaderActionLabels}
                  selected={isFilterActive || showFilterDropdown}
                  aria-label="Filter meetings"
                  aria-expanded={showFilterDropdown}
                  onClick={() => {
                    const next = !showFilterDropdown;
                    setShowFilterDropdown(next);
                    setShowSortDropdown(false);
                    setSortMenuPosition(null);
                    if (next) {
                      const rect = (
                        filterDropdownRef.current?.querySelector(
                          ".header-action-button",
                        ) as HTMLElement | null
                      )?.getBoundingClientRect();
                      if (rect) {
                        setFilterMenuPosition(computeMenuPosition(rect, 220));
                      }
                    } else {
                      setFilterMenuPosition(null);
                    }
                  }}
                />
              </div>

              {showFilterDropdown &&
                filterMenuPosition &&
                createPortal(
                  <div
                    ref={filterMenuPortalRef}
                    className="sessions-dropdown__menu sessions-dropdown__menu--portal"
                    role="dialog"
                    aria-label="Filter meetings"
                    style={{
                      top: filterMenuPosition.top,
                      left: filterMenuPosition.left,
                      maxHeight: filterMenuPosition.maxHeight,
                    }}
                  >
                    <div className="sessions-dropdown__mobile-header">
                      <span>Filter meetings</span>
                      <button type="button" onClick={closeSessionMenus} aria-label="Close filters">
                        <CloseIcon width={18} height={18} />
                      </button>
                    </div>
                    <button
                      className={`sessions-dropdown__item ${filterOption === "all" && !currentAccountId ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setFilterOption("all");
                        setTimeFilter("all");
                        if (onClearAccountFilter) onClearAccountFilter();
                        setShowFilterDropdown(false);
                        setFilterMenuPosition(null);
                      }}
                    >
                      {filterOption === "all" && !currentAccountId && (
                        <CheckIcon width={12} height={12} />
                      )}
                      <span>All Meetings</span>
                    </button>
                    <button
                      className={`sessions-dropdown__item ${filterOption === "has-notes" ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setFilterOption("has-notes");
                        closeSessionMenus();
                      }}
                    >
                      {filterOption === "has-notes" && <CheckIcon width={12} height={12} />}
                      <span>Has Notes</span>
                    </button>
                    <button
                      className={`sessions-dropdown__item ${filterOption === "has-duration" ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setFilterOption("has-duration");
                        setShowFilterDropdown(false);
                        setFilterMenuPosition(null);
                      }}
                    >
                      {filterOption === "has-notes" && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Notes</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__single">Has Notes</span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setFilterOption("all")}
                title="Clear notes filter"
                aria-label="Clear notes filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "has-duration" && (
                        <CheckIcon width={12} height={12} />
                      )}
                      <span>Has Duration</span>
                    </button>

                    <div className="sessions-dropdown__divider" />
                    {SESSION_MEETING_CLASS_FILTER_OPTIONS.map((option) => (
                      <button
                        key={option}
                        className={`sessions-dropdown__item ${filterOption === option ? "sessions-dropdown__item--active" : ""}`}
                        onClick={() => {
                          setFilterOption(option);
                          setShowFilterDropdown(false);
                          setFilterMenuPosition(null);
                        }}
                      >
                        {filterOption === option && (
                          <CheckIcon width={12} height={12} />
                        )}
                        <span>
                          {SESSION_MEETING_CLASS_FILTER_LABELS[option]} Meetings
                        </span>
                      </button>
                    ))}

                    <div className="sessions-dropdown__divider" />
                    <button
                      className={`sessions-dropdown__item ${timeFilter === "upcoming" ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setTimeFilter("upcoming");
                        setShowFilterDropdown(false);
                        setFilterMenuPosition(null);
                      }}
                    >
                      {timeFilter === "upcoming" && (
                        <CheckIcon width={12} height={12} />
                      )}
                      <span>Upcoming Only</span>
                    </button>
                    <button
                      className={`sessions-dropdown__item ${timeFilter === "past" ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setTimeFilter("past");
                        setShowFilterDropdown(false);
                        setFilterMenuPosition(null);
                      }}
                    >
                      {timeFilter === "past" && (
                        <CheckIcon width={12} height={12} />
                      )}
                      <span>Past Only</span>
                    </button>

                    <div className="sessions-dropdown__divider" />
                    <button
                      className={`sessions-dropdown__item ${includeSharedSessions ? "sessions-dropdown__item--active" : ""}`}
                      onClick={() => {
                        setIncludeSharedSessions((prev) => !prev);
                      }}
                      title="Show meetings created by other workspace members"
                    >
                      {includeSharedSessions && <CheckIcon width={12} height={12} />}
                      <span>Include Shared Meetings</span>
                    </button>
                    {accounts.length > 0 && (
                      <>
                        <div className="sessions-dropdown__divider" />
                        <div
                          className="sessions-dropdown__category"
                          onMouseEnter={showAccountsSubmenu}
                          onMouseLeave={hideAccountsSubmenu}
                        >
                          <MenuItem
                            ref={accountSubmenuAnchorRef}
                            className="sessions-dropdown__item"
                            label="Accounts"
                            trailing={<span className="sessions-dropdown__arrow">›</span>}
                            aria-haspopup="menu"
                            aria-expanded={showAccountSubmenu}
                            onClick={(event) => {
                              event.stopPropagation();
                              showAccountsSubmenu();
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "ArrowRight") {
                                event.preventDefault();
                                showAccountsSubmenu();
                              }
                            }}
                          />
                        </div>
                      </>
                    )}
                  </div>,
                  document.body,
                )}

              {viewMode === "list" && (
                <>
                  {/* Sort Dropdown */}
                  <div className="sessions-dropdown" ref={sortDropdownRef}>
                    <HeaderActionButton
                      label="Sort"
                      tooltip={`Sort meetings: ${getSortLabel(sortOption)}`}
                      icon={<LuArrowUpDown />}
                      iconOnly={!showSessionHeaderActionLabels}
                      selected={showSortDropdown}
                      aria-label="Sort meetings"
                      aria-expanded={showSortDropdown}
                      onClick={() => {
                        const next = !showSortDropdown;
                        setShowSortDropdown(next);
                        setShowFilterDropdown(false);
                        setFilterMenuPosition(null);
                        if (next) {
                          const rect = (
                            sortDropdownRef.current?.querySelector(
                            ".header-action-button",
                            ) as HTMLElement | null
                          )?.getBoundingClientRect();
                          if (rect) {
                            setSortMenuPosition(computeMenuPosition(rect, 220));
                          }
                        } else {
                          setSortMenuPosition(null);
                        }
                      }}
                    />
                  </div>

                  {showSortDropdown &&
                    sortMenuPosition &&
                    createPortal(
                      <div
                        ref={sortMenuPortalRef}
                        className="sessions-dropdown__menu sessions-dropdown__menu--portal"
                        role="dialog"
                        aria-label="Sort meetings"
                        style={{
                          top: sortMenuPosition.top,
                          left: sortMenuPosition.left,
                          maxHeight: sortMenuPosition.maxHeight,
                        }}
                      >
                        <div className="sessions-dropdown__mobile-header">
                          <span>Sort meetings</span>
                          <button
                            type="button"
                            onClick={closeSessionMenus}
                            aria-label="Close sorting"
                          >
                            <CloseIcon width={18} height={18} />
                          </button>
                        </div>
                        {(
                          [
                            "date-desc",
                            "date-asc",
                            "updated-desc",
                            "title-asc",
                            "title-desc",
                            "duration-desc",
                            "duration-asc",
                          ] as SortOption[]
                        ).map((option) => (
                          <button
                            key={option}
                            className={`sessions-dropdown__item ${sortOption === option ? "sessions-dropdown__item--active" : ""}`}
                            onClick={() => {
                              setSortOption(option);
                              setShowSortDropdown(false);
                              setSortMenuPosition(null);
                            }}
                          >
                            {sortOption === option && (
                              <CheckIcon width={12} height={12} />
                            )}
                            <span>{getSortLabel(option)}</span>
                          </button>
                        ))}
                      </div>,
                      document.body,
                    )}
                </>
              )}
            </>
          )}
          <MenuSubmenu
            open={showAccountSubmenu}
            anchorRef={accountSubmenuAnchorRef}
            ariaLabel="Filter meetings by account"
            className="sessions-dropdown__submenu sessions-dropdown__submenu--portal"
            getViewportBottom={getSafeViewportBottom}
            onMouseEnter={cancelHideAccountsSubmenu}
            onMouseLeave={hideAccountsSubmenu}
            onEscape={() => setShowAccountSubmenu(false)}
          >
                <div className="sessions-dropdown__mobile-header">
                  <button
                    type="button"
                    className="sessions-dropdown__mobile-back"
                    onClick={() => {
                      setShowAccountSubmenu(false);
                    }}
                  >
                    ‹ <span>Filters</span>
                  </button>
                  <span>Choose account</span>
                  <button type="button" onClick={closeSessionMenus} aria-label="Close account filter">
                    <CloseIcon width={18} height={18} />
                  </button>
                </div>
                <div className="sessions-dropdown__submenu-search">
                  <SearchIcon width={12} height={12} />
                  <input
                    type="text"
                    placeholder="Search accounts..."
                    value={accountFilterQuery}
                    onChange={(e) => setAccountFilterQuery(e.target.value)}
                  />
                </div>
                <div className="sessions-dropdown__list">
                  {filteredAccounts.length > 0 ? (
                    filteredAccounts.map((account) => (
                      <MenuItem
                        key={account.id}
                        label={
                          <span className="sessions-dropdown__account-label">
                            <SessionAccountLogo
                              name={account.name}
                              domain={account.domain}
                            />
                            <span>{account.name}</span>
                          </span>
                        }
                        selected={filterOption === `account-${account.id}`}
                        leading={
                          filterOption === `account-${account.id}` ? (
                            <CheckIcon width={12} height={12} />
                          ) : undefined
                        }
                        className={`sessions-dropdown__item ${filterOption === `account-${account.id}` ? "sessions-dropdown__item--active" : ""}`}
                        onClick={() => {
                          setFilterOption(`account-${account.id}`);
                          closeSessionMenus();
                        }}
                      />
                    ))
                  ) : (
                    <div className="sessions-dropdown__empty">
                      No matching accounts
                    </div>
                  )}
                </div>
          </MenuSubmenu>
          {unfilteredSessionCount > 0 && (
            <div className="accounts-view-toggle sessions-view-toggle">
              <HeaderActionGroup label="Meeting view">
                <HeaderActionButton
                  label="List view"
                  icon={<LuList />}
                  selected={viewMode === "list"}
                  onClick={() => setViewMode("list")}
                  aria-label="List view"
                  aria-pressed={viewMode === "list"}
                  tooltip="List view (A or 5)"
                />
                <HeaderActionButton
                  label="Calendar view"
                  icon={<LuCalendarDays />}
                  selected={viewMode === "calendar"}
                  onClick={() => setViewMode("calendar")}
                  aria-label="Calendar view"
                  aria-pressed={viewMode === "calendar"}
                  tooltip="Calendar view (D, W, or M)"
                />
              </HeaderActionGroup>
            </div>
          )}
          <HeaderActionButton
            label="New meeting"
            icon={<LuPlus />}
            iconOnly={false}
            tone="primary"
            onClick={handleNewSession}
            aria-label="New meeting"
          />
        </HeaderActionRow>
      </div>

      {(showFilterDropdown || showSortDropdown) &&
        createPortal(
          <button
            type="button"
            className="sessions-dropdown__mobile-backdrop"
            onClick={closeSessionMenus}
            aria-label="Close meeting menu"
          />,
          document.body,
        )}

      {isFilterActive && (
        <div className="accounts-filter-bar" role="group" aria-label="Active meeting filters">
          {currentAccountId !== null && currentAccountId !== undefined && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Account</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__stage accounts-filter-pill__stage--account" aria-hidden="true">
                  <AccountIcon width={12} height={12} />
                </span>
                <span className="accounts-filter-pill__single">{externalAccountName || "Account"}</span>
              </span>
              {onClearAccountFilter && (
                <button
                  className="accounts-filter-pill__close"
                  onClick={onClearAccountFilter}
                  title="Clear account filter"
                  aria-label="Clear account filter"
                >
                  <CloseIcon width={10} height={10} />
                </button>
              )}
            </div>
          )}

          {filterOption === "has-duration" && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Duration</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__single">Has Duration</span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setFilterOption("all")}
                title="Clear duration filter"
                aria-label="Clear duration filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {isSessionMeetingClassFilterOption(filterOption) && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Type</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__single">
                  {SESSION_MEETING_CLASS_FILTER_LABELS[filterOption]}
                </span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setFilterOption("all")}
                title="Clear meeting type filter"
                aria-label="Clear meeting type filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {timeFilter !== "all" && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">When</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__single">
                  {timeFilter === "upcoming" ? "Upcoming" : "Past"}
                </span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setTimeFilter("all")}
                title="Clear time filter"
                aria-label="Clear time filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {dropdownAccountId !== null && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Account</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__stage accounts-filter-pill__stage--account" aria-hidden="true">
                  <AccountIcon width={12} height={12} />
                </span>
                <span className="accounts-filter-pill__single">{dropdownAccountName || "Account"}</span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setFilterOption("all")}
                title="Clear account filter"
                aria-label="Clear account filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {includeSharedSessions && (
            <div className="accounts-filter-pill accounts-filter-pill--grouped">
              <span className="accounts-filter-pill__category">Visibility</span>
              <span className="accounts-filter-pill__values">
                <span className="accounts-filter-pill__single">Include Shared</span>
              </span>
              <button
                className="accounts-filter-pill__close"
                onClick={() => setIncludeSharedSessions(false)}
                title="Turn off shared meetings"
                aria-label="Turn off shared meetings"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {canClearFilters && (
            <button
              className="accounts-filter-bar__clear"
              onClick={clearAllFilters}
              title="Clear all filters"
            >
              Clear all
            </button>
          )}
        </div>
      )}

      <div
        ref={contentScrollRef}
        className={`session-cards-view__content ${!showLoading && filteredSessions.length === 0 ? "session-cards-view__content--padded" : ""}`}
      >
        {showLoading || showBaseEmptyConfirmationLoading ? null : filteredSessions.length === 0 ? (
          <div className="session-cards-view__empty">
            {searchQuery ? (
              <p>No meetings match "{searchQuery}"</p>
            ) : hasActiveFilters ? (
              <>
                <FilterIcon width={48} height={48} />
                <p>
                  {unfilteredSessionCount > 0
                    ? `${unfilteredSessionCount} ${unfilteredSessionCount === 1 ? "meeting" : "meetings"} in workspace, none match current filters`
                    : "No meetings match current filters"}
                </p>
                {canClearFilters && (
                  <button
                    className="session-cards-view__empty-btn"
                    onClick={clearAllFilters}
                  >
                    Clear filters
                  </button>
                )}
              </>
            ) : (
              <>
                <div className="session-cards-view__empty-art" aria-hidden="true">
                  <svg viewBox="20 0 220 170" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <defs>
                      <linearGradient id="sessionCardGrad" x1="110" y1="30" x2="110" y2="120" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--surface-1)" />
                        <stop offset="1" stopColor="var(--surface-2)" />
                      </linearGradient>
                      <linearGradient id="sessionAccentGrad" x1="110" y1="20" x2="110" y2="130" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--accent-color)" stopOpacity="0.15" />
                        <stop offset="1" stopColor="var(--accent-color)" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>

                    {/* Floor Shadow */}
                    <ellipse cx="128" cy="136" rx="72" ry="8" fill="color-mix(in srgb, var(--accent-color) 10%, transparent)" />

                    {/* Background card (tilted right) */}
                    <rect x="95" y="32" width="76" height="96" rx="12" transform="rotate(6 133 80)" fill="url(#sessionAccentGrad)" stroke="color-mix(in srgb, var(--accent-color) 20%, transparent)" strokeWidth="1.5" />

                    {/* Foreground card */}
                    <rect x="85" y="24" width="86" height="104" rx="12" fill="url(#sessionCardGrad)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />

                    {/* Audio Waveform */}
                    <g transform="translate(5, 10)">
                      <rect x="100" y="56" width="6" height="20" rx="3" fill="color-mix(in srgb, var(--accent-color) 40%, transparent)" />
                      <rect x="110" y="46" width="6" height="40" rx="3" fill="var(--accent-color)" />
                      <rect x="120" y="36" width="6" height="60" rx="3" fill="var(--accent-color)" opacity="0.8" />
                      <rect x="130" y="46" width="6" height="40" rx="3" fill="var(--accent-color)" opacity="0.6" />
                      <rect x="140" y="56" width="6" height="20" rx="3" fill="color-mix(in srgb, var(--accent-color) 40%, transparent)" />
                    </g>

                    <circle cx="157" cy="40" r="4" fill="var(--text-tertiary)" opacity="0.4" />

                  </svg>
                </div>
                <h3>No meetings yet</h3>
                <p>Record and review your customer calls and meetings.</p>
                <button
                  className="session-cards-view__empty-btn"
                  onClick={handleNewSession}
                >
                  <PlusIcon width={16} height={16} />
                  Create Session
                </button>
              </>
            )}
          </div>
        ) : viewMode !== "list" ? (
          <div className="session-calendar">
            <div className="session-calendar__toolbar">
              <div className="session-calendar__heading">
                <h2>{calendarRangeLabel}</h2>
                <Tooltip
                  position="bottom"
                  content={
                    <div className="session-calendar__legend-tooltip">
                      <span className="session-calendar__legend-item">
                        <i className="session-calendar__legend-dot session-calendar__legend-dot--external" />
                        External meeting
                      </span>
                      <span className="session-calendar__legend-item">
                        <i className="session-calendar__legend-dot session-calendar__legend-dot--internal" />
                        Internal meeting
                      </span>
                    </div>
                  }
                >
                  <button
                    type="button"
                    className="session-calendar__legend-trigger"
                    aria-label="Meeting color key"
                  >
                    <InfoCircleIcon width={15} height={15} />
                  </button>
                </Tooltip>
                {isFetchingNextPage && (
                  <span className="session-calendar__syncing">Loading meetings…</span>
                )}
              </div>
              <div
                className="session-calendar__mode-toggle"
                role="group"
                aria-label="Calendar range"
              >
                {(["month", "week", "day"] as CalendarViewMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`session-calendar__mode-button ${calendarViewMode === mode ? "session-calendar__mode-button--active" : ""}`}
                    onClick={() => setCalendarViewMode(mode)}
                    aria-pressed={calendarViewMode === mode}
                    title={`${mode[0]?.toUpperCase()}${mode.slice(1)} view (${mode === "day" ? "1 or D" : mode === "week" ? "2 or W" : "3 or M"})`}
                  >
                    {mode[0]?.toUpperCase()}{mode.slice(1)}
                  </button>
                ))}
              </div>
              <div className="session-calendar__navigation" role="group" aria-label="Calendar navigation">
                <button
                  type="button"
                  className="session-calendar__today"
                  onClick={resetCalendarToToday}
                  title="Go to today (T)"
                >
                  Today
                </button>
                <button
                  type="button"
                  className="session-calendar__nav-button"
                  onClick={() => moveCalendarRange(-1)}
                  aria-label={`Previous ${calendarViewMode}`}
                  title={`Previous ${calendarViewMode} (K or P)`}
                >
                  <NavArrowLeftIcon width={16} height={16} />
                </button>
                <button
                  type="button"
                  className="session-calendar__nav-button"
                  onClick={() => moveCalendarRange(1)}
                  aria-label={`Next ${calendarViewMode}`}
                  title={`Next ${calendarViewMode} (J or N)`}
                >
                  <NavArrowRightIcon width={16} height={16} />
                </button>
                {onOpenCalendarSettings && (
                  <button
                    type="button"
                    className="session-calendar__nav-button session-calendar__settings-button"
                    onClick={onOpenCalendarSettings}
                    aria-label="Calendar settings"
                    title="Calendar settings (S)"
                  >
                    <SettingsIcon width={14} height={14} />
                  </button>
                )}
              </div>
            </div>

            {calendarViewMode === "month" ? (
            <div className={`session-calendar__grid ${!showCalendarWeekends ? "session-calendar__grid--weekdays" : ""}`} role="grid" aria-label={`${calendarRangeLabel} meetings`}>
              {(showCalendarWeekends
                ? (["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const)
                : (["Mon", "Tue", "Wed", "Thu", "Fri"] as const)
              ).map((weekday) => (
                <div key={weekday} className="session-calendar__weekday" role="columnheader">
                  {weekday}
                </div>
              ))}
              {visibleCalendarDays.map((date) => {
                const dateKey = getLocalDateKey(date);
                const daySessions = calendarSessionsByDate.get(dateKey) ?? [];
                const isCurrentMonth =
                  date.getMonth() === calendarDate.getMonth() &&
                  date.getFullYear() === calendarDate.getFullYear();
                const isToday = dateKey === getLocalDateKey(new Date());

                return (
                  <div
                    key={dateKey}
                    className={`session-calendar__day ${!isCurrentMonth ? "session-calendar__day--outside" : ""} ${isToday ? "session-calendar__day--today" : ""}`}
                    role="gridcell"
                    aria-label={date.toLocaleDateString("en-US", {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                    })}
                  >
                    <div className="session-calendar__day-header">
                      <span className="session-calendar__day-number">{date.getDate()}</span>
                      {daySessions.length > 0 && (
                        <span className="session-calendar__day-count">
                          {daySessions.length}
                        </span>
                      )}
                    </div>
                    <div className="session-calendar__events">
                      {daySessions.map((session) => renderCalendarEvent(session))}
                    </div>
                  </div>
                );
              })}
            </div>
            ) : calendarViewMode === "week" ? (
              <div className={`session-calendar__week-timeline ${!showCalendarWeekends ? "session-calendar__week-timeline--weekdays" : ""}`}>
                <div className="session-calendar__week-headers">
                  <div className="session-calendar__week-header-spacer" />
                  {visibleCalendarWeekDays.map((date) => {
                    const isToday = getLocalDateKey(date) === getLocalDateKey(new Date());
                    return (
                      <div
                        key={getLocalDateKey(date)}
                        className={`session-calendar__week-header ${isToday ? "session-calendar__week-header--today" : ""}`}
                      >
                        <span>{date.toLocaleDateString("en-US", { weekday: "short" })}</span>
                        <strong>{date.getDate()}</strong>
                      </div>
                    );
                  })}
                </div>
                <div ref={calendarTimelineRef} className="session-calendar__timeline-scroll">
                  <div className="session-calendar__week-canvas">
                    <div className="session-calendar__time-axis" aria-hidden="true">
                      {Array.from({ length: 24 }, (_, hour) => (
                        <span key={hour} style={{ top: `${hour * 60}px` }}>
                          {new Date(2000, 0, 1, hour).toLocaleTimeString("en-US", {
                            hour: "numeric",
                          })}
                        </span>
                      ))}
                    </div>
                    <div className="session-calendar__week-columns">
                      {visibleCalendarWeekDays.map((date) => {
                        const dateKey = getLocalDateKey(date);
                        const timeline = calendarWeekTimelines.get(dateKey) ?? [];
                        const isToday = dateKey === getLocalDateKey(new Date());
                        const now = new Date();
                        const nowMinute = now.getHours() * 60 + now.getMinutes();
                        return (
                          <div key={dateKey} className="session-calendar__week-column">
                            <div className="session-calendar__hour-lines" aria-hidden="true">
                              {Array.from({ length: 24 }, (_, hour) => (
                                <i key={hour} style={{ top: `${hour * 60}px` }} />
                              ))}
                            </div>
                            {isToday && (
                              <div
                                className="session-calendar__now-line"
                                style={{ top: `${nowMinute}px` }}
                                aria-hidden="true"
                              />
                            )}
                            <div className="session-calendar__timeline-events">
                              {timeline.map((item) => renderTimelineEvent(item, "week"))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="session-calendar__day-view">
                <div className="session-calendar__day-summary">
                  <span>
                    {calendarDaySessions.length} {calendarDaySessions.length === 1 ? "meeting" : "meetings"}
                  </span>
                </div>
                <div ref={calendarTimelineRef} className="session-calendar__timeline-scroll">
                  <div className="session-calendar__day-canvas">
                    <div className="session-calendar__time-axis" aria-hidden="true">
                      {Array.from({ length: 24 }, (_, hour) => (
                        <span key={hour} style={{ top: `${hour * 60}px` }}>
                          {new Date(2000, 0, 1, hour).toLocaleTimeString("en-US", {
                            hour: "numeric",
                          })}
                        </span>
                      ))}
                    </div>
                    <div className="session-calendar__day-column">
                      <div className="session-calendar__hour-lines" aria-hidden="true">
                        {Array.from({ length: 24 }, (_, hour) => (
                          <i key={hour} style={{ top: `${hour * 60}px` }} />
                        ))}
                      </div>
                      {getLocalDateKey(calendarDate) === getLocalDateKey(new Date()) && (
                        <div
                          className="session-calendar__now-line"
                          style={{
                            top: `${new Date().getHours() * 60 + new Date().getMinutes()}px`,
                          }}
                          aria-hidden="true"
                        />
                      )}
                      <div className="session-calendar__timeline-events">
                        {calendarDayTimeline.map((item) =>
                          renderTimelineEvent(item, "day"),
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="session-list session-list--virtual" role="list">
            {activeStickySessionGroup && (
              <div className="session-list__sticky-slot">
                <div className="session-list__group-header session-list__group-header--virtual-sticky">
                  {renderSessionGroupHeaderContents(
                    activeStickySessionGroup.label,
                    activeStickySessionGroup.sessions,
                  )}
                </div>
              </div>
            )}
            {sessionListPaddingTop > 0 && (
              <div
                className="session-list__virtual-spacer"
                style={{ height: `${sessionListPaddingTop}px` }}
                aria-hidden="true"
              />
            )}
            {virtualSessionListItems.map((virtualItem) => {
              const item = sessionListItems[virtualItem.index];
              if (!item) {
                return (
                  <div
                    key="sessions-page-loader"
                    ref={sessionListVirtualizer.measureElement}
                    data-index={virtualItem.index}
                    className="session-list__loading-more"
                    aria-live="polite"
                  >
                    {isFetchingNextPage ? "Loading more meetings..." : ""}
                  </div>
                );
              }

              if (item.type === "header") {
                return (
                  <div
                    key={item.key}
                    ref={sessionListVirtualizer.measureElement}
                    data-index={virtualItem.index}
                    className="session-list__group-header"
                  >
                    {renderSessionGroupHeaderContents(
                      item.groupLabel,
                      item.groupSessions,
                    )}
                  </div>
                );
              }

              const session = item.session;
                  const sessionDate = getSessionDate(session);
                  const nowSeconds = Math.floor(Date.now() / 1000);
                  const isDeclinedSession = isSessionDeclined(session);
                  const isUpcomingSession =
                    !isDeclinedSession && isSessionUpcomingOrOngoing(session, nowSeconds);
                  const sessionAccount =
                    session.account_id == null
                      ? null
                      : (accountSummaryById.get(String(session.account_id)) ??
                        accountsById.get(String(session.account_id)) ??
                        null);
                  const sessionAccountName =
                    session.account_name ?? sessionAccount?.name ?? null;
                  const hasDuration =
                    typeof session.total_duration === "number" &&
                    session.total_duration > 0;
                  const hasGongDuration =
                    hasDuration && hasGongDurationSource(session.metadata);

                  return (
                    <div
                      key={item.key}
                      ref={sessionListVirtualizer.measureElement}
                      data-index={virtualItem.index}
                      data-session-id={String(session.id)}
                      tabIndex={-1}
                      role="listitem"
                      className={`session-row navigable-row ${selectedSessionIds.has(session.id) ? "session-row--selected" : ""}`}
                      onClick={() =>
                        onViewSession(session.id, {
                          title: session.title,
                          slug: session.slug,
                          routeId:
                            String(session.slug ?? session.id ?? "").trim() ||
                            null,
                        })
                      }
                    >
                    <div className="session-row__left">
                      <input
                        type="checkbox"
                        className="session-row__select"
                        checked={selectedSessionIds.has(session.id)}
                        disabled={isBulkDeleting}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => handleSessionSelectionChange(session.id, e)}
                        aria-label={`Select meeting ${resolveSessionTitle(session)}`}
                      />
                      <SessionIcon
                        width={14}
                        height={14}
                        className="session-row__icon"
                      />
                      <span className="session-row__title">
                        {resolveSessionTitle(session)}
                      </span>
                      {session.meeting_class !== "internal" &&
                        getSessionMeetingClassBadge(session.meeting_class) && (
                        <span
                          className={`session-row__badge session-row__badge--${session.meeting_class}`}
                        >
                          {getSessionMeetingClassBadge(session.meeting_class)}
                        </span>
                      )}
                    </div>
                    <div className="session-row__right">
                      <div className="session-row__meta-line">
                        <div className="session-row__account-col">
                          {sessionAccountName ? (
                            <span className="session-account-pill">
                              <SessionAccountLogo
                                name={sessionAccountName}
                                domain={sessionAccount?.domain ?? null}
                              />
                              {sessionAccountName}
                            </span>
                          ) : session.meeting_class === "internal" ? (
                            <SessionInternalBadge
                              workspace={activeWorkspaceBadgeIdentity}
                            />
                          ) : null}
                        </div>
                        <span className="session-row__notes">
                          {sessionIdsWithNotes.has(String(session.id)) && (
                            <Tooltip content="Has notes" position="top">
                              <span role="img" aria-label="Has notes" className="session-row__notes-indicator">
                                <NotesIcon width={14} height={14} aria-hidden="true" />
                              </span>
                            </Tooltip>
                          )}
                        </span>
                        <span className="session-row__duration">
                          {hasDuration ? formatDuration(session.total_duration) : "-"}
                          {hasGongDuration && (
                            <GongIcon
                              width={10}
                              height={10}
                              className="session-row__duration-source"
                              title="Duration from Gong"
                            />
                          )}
                        </span>
                        <span
                          className={`session-row__date ${isUpcomingSession ? "session-row__date--upcoming" : ""} ${isDeclinedSession ? "session-row__date--declined" : ""}`}
                        >
                          {formatDate(sessionDate)}
                          {session.calendar_event_start && (
                            <span className="session-row__time">
                              {new Date(session.calendar_event_start).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                              {session.calendar_event_end && (
                                <>
                                  {" - "}
                                  {new Date(session.calendar_event_end).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                                </>
                              )}
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="session-row__actions">
                        {session.calendar_event_id ? (
                          <ActionIconButton
                            label="Go to Calendar Event"
                            size="compact"
                            className="session-row__action"
                            onClick={(e) => {
                              void handleOpenCalendarEvent(session, e);
                            }}
                          >
                            <CalendarIcon width={12} height={12} />
                            <span className="session-row__action-label">Calendar</span>
                          </ActionIconButton>
                        ) : (
                          <ActionIconButton
                            label="Link upcoming calendar event"
                            size="compact"
                            className="session-row__action"
                            onClick={(e) => {
                              void handleLinkUpcomingCalendarEvent(session, e);
                            }}
                          >
                            <CalendarIcon width={12} height={12} />
                            <span className="session-row__action-label">Link event</span>
                          </ActionIconButton>
                        )}
                        <ActionIconButton
                          label="Copy meeting link"
                          size="compact"
                          className="session-row__action"
                          onClick={(e) => handleCopySessionLink(session.id, e)}
                        >
                          <LinkIcon width={12} height={12} />
                          <span className="session-row__action-label">Copy link</span>
                        </ActionIconButton>
                        <ActionIconButton
                          label="Delete"
                          size="compact"
                          tone="danger"
                          className="session-row__action"
                          onClick={(e) => handleDelete(session.id, e)}
                        >
                          <TrashIcon width={12} height={12} />
                          <span className="session-row__action-label">Delete</span>
                        </ActionIconButton>
                      </div>
                    </div>
                    </div>
                  );
            })}
            {sessionListPaddingBottom > 0 && (
              <div
                className="session-list__virtual-spacer"
                style={{ height: `${sessionListPaddingBottom}px` }}
                aria-hidden="true"
              />
            )}
          </div>
        )}
      </div>
      {selectedCount > 0 && (
        <div className="sessions-floating-toolbar">
          <span className="sessions-floating-toolbar__count">
            {selectedCount} selected
          </span>
          <button
            className="btn-action sessions-floating-toolbar__delete"
            onClick={handleBulkDelete}
            disabled={isBulkDeleting}
            title="Delete selected meetings"
          >
            <TrashIcon width={12} height={12} />
            Delete
          </button>
          <button
            className="btn-action"
            onClick={clearSelection}
            disabled={isBulkDeleting}
            title="Clear selection"
          >
            Clear
          </button>
        </div>
      )}
      {linkingSessionId !== null &&
        createPortal(
          <LinkCalendarEventModal
            isOpen={true}
            title="Link Upcoming Event"
            isLoading={isLoadingCalendarEvents}
            events={calendarEvents}
            onClose={() => setLinkingSessionId(null)}
            onSelectEvent={(event) => {
              void handleSelectCalendarEvent(linkingSessionId, event);
            }}
          />,
          document.body,
        )}
      {showCalendarShortcuts && (
        <KeyboardShortcutsModal
          shortcuts={CALENDAR_SHORTCUT_REFERENCE}
          onClose={() => setShowCalendarShortcuts(false)}
        />
      )}
    </div>
  );
}
