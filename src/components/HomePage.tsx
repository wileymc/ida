import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke, listen, openUrl } from "../lib/platform";
import { getUpcomingCalendarEvents } from "../lib/calendarSyncCoordinator";
import {
  SessionInternalBadge,
  useActiveWorkspaceBadgeIdentity,
} from "./SessionInternalBadge";
import { SessionAccountLogo } from "./SessionAccountLogo";
import { useWorkspaceConfigQuery } from "../hooks/queries/useVaultsQuery";
import { StageIcon as SharedStageIcon, stageBadgeStyle } from "./StageIcon";
import type {
  Account,
  CalendarEvent,
  Session,
  StageConfig,
  UserInfo,
} from "../types";
import { normalizeStageConfigs } from "../utils/accountStages";
import "./HomePage.css";

const DEFAULT_HOME_COMING_UP_LIMIT = 5;
const MIN_HOME_COMING_UP_LIMIT = 1;
const MAX_HOME_COMING_UP_LIMIT = 20;
const RECENT_SESSIONS_LIMIT = 10;
const RECENT_SESSION_DAYS_VISIBLE = 3;
const HOME_SESSIONS_PAGE_SIZE = 25;
const HOME_SESSIONS_MAX_PAGES = 6;

interface SessionPageResult {
  sessions: Session[];
  total_count: number;
  has_more: boolean;
}

interface SyncManagerStatus {
  calendar_sync_enabled: boolean;
}

interface HomePageProps {
  onStartSessionRecording?: (session: Session) => void | Promise<void>;
}

function normalizeHomeComingUpLimit(value: unknown): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_HOME_COMING_UP_LIMIT;
  }

  return Math.min(
    MAX_HOME_COMING_UP_LIMIT,
    Math.max(MIN_HOME_COMING_UP_LIMIT, Math.trunc(Number(value))),
  );
}

function formatEventTimeLabel(iso: string): string {
  const date = new Date(iso);
  return date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatSessionTimeRange(session: Session): string {
  if (session.calendar_event_start && session.calendar_event_end) {
    return `${formatEventTimeLabel(session.calendar_event_start)} - ${formatEventTimeLabel(session.calendar_event_end)}`;
  }
  if (session.calendar_event_start) {
    return formatEventTimeLabel(session.calendar_event_start);
  }
  return "Time TBD";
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

const START_NOW_WINDOW_MS = 3 * 60 * 1000;

function isSessionStartingSoon(session: Session, nowMs: number): boolean {
  if (isSessionCancelled(session)) return false;
  if (!session.calendar_event_start) return false;
  const startMs = new Date(session.calendar_event_start).getTime();
  if (!Number.isFinite(startMs)) return false;
  return startMs > nowMs && startMs - nowMs <= START_NOW_WINDOW_MS;
}

function extractMeetingLink(event: CalendarEvent | undefined): string | undefined {
  if (!event) return undefined;
  if (event.hangout_link) return event.hangout_link;
  const haystack = `${event.html_link ?? ""} ${(event as unknown as { description?: string }).description ?? ""} ${(event as unknown as { location?: string }).location ?? ""}`;
  const zoom = haystack.match(/https?:\/\/[\w.-]*zoom\.us\/[^\s"<>)]+/i);
  if (zoom) return zoom[0];
  const teams = haystack.match(/https?:\/\/teams\.(microsoft|live)\.com\/[^\s"<>)]+/i);
  if (teams) return teams[0];
  const meet = haystack.match(/https?:\/\/meet\.google\.com\/[^\s"<>)]+/i);
  if (meet) return meet[0];
  return undefined;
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

  const sessionSeconds = getSessionDate(session);
  return sessionSeconds >= nowSeconds;
}

function isSessionVisibleInComingUp(session: Session, nowSeconds: number): boolean {
  return !isSessionDeclined(session) && isSessionUpcomingOrOngoing(session, nowSeconds);
}

function isSessionPrevious(session: Session, nowSeconds: number): boolean {
  if (isSessionCancelled(session)) {
    return false;
  }
  if (session.calendar_event_end) {
    const endMs = new Date(session.calendar_event_end).getTime();
    if (Number.isFinite(endMs)) {
      return Math.floor(endMs / 1000) < nowSeconds;
    }
  }
  return getSessionDate(session) < nowSeconds;
}

function shouldIncludeHomeSession(session: Session, currentUserEmail: string | null): boolean {
  if (!currentUserEmail) {
    return true;
  }

  const ownerEmail = session.owner_email?.trim().toLowerCase() ?? "";
  if (ownerEmail) {
    return ownerEmail === currentUserEmail;
  }

  // Legacy/manual sessions may not have owner_email. Calendar-created sessions
  // must be owner-scoped so teammate calendar links do not appear on Home.
  return !session.calendar_event_id?.trim();
}

function getSessionMeetingClassBadge(
  meetingClass: Session["meeting_class"],
): "Internal" | "Partner" | null {
  if (meetingClass === "internal") return "Internal";
  if (meetingClass === "partner") return "Partner";
  return null;
}

function getSessionEndMs(session: Session): number | null {
  if (!session.calendar_event_end) return null;
  const endMs = new Date(session.calendar_event_end).getTime();
  return Number.isFinite(endMs) ? endMs : null;
}

function getSessionDate(session: Session): number {
  if (session.calendar_event_start) {
    const calendarMs = new Date(session.calendar_event_start).getTime();
    if (Number.isFinite(calendarMs)) {
      return Math.floor(calendarMs / 1000);
    }
  }
  return session.created_at;
}

function getCurrentVaultSlug(): string {
  if (typeof window === "undefined") {
    return "";
  }
  const parts = window.location.pathname.split("/").filter(Boolean);
  return parts[0] ?? "";
}

function getSessionRouteHref(session: Session, vaultSlug: string): string {
  const routeId =
    session.slug?.trim() ||
    session.cloud_id?.trim() ||
    String(session.id);
  return `/${encodeURIComponent(vaultSlug)}/sessions/${encodeURIComponent(routeId)}`;
}

function formatGroupHeader(date: Date): string {
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);

  const dateKey = date.toDateString();
  if (dateKey === today.toDateString()) return "Today";
  if (dateKey === tomorrow.toDateString()) return "Tomorrow";

  return date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

function getAccountStageLabel(account: Account | undefined): string | null {
  const stage = account?.stage?.trim();
  return stage && stage.length > 0 ? stage : null;
}

export function HomePage({ onStartSessionRecording }: HomePageProps = {}) {
  const queryClient = useQueryClient();
  const { data: workspaceConfig } = useWorkspaceConfigQuery();
  const activeWorkspaceBadgeIdentity = useActiveWorkspaceBadgeIdentity(
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null,
  );
  const homeComingUpLimit = useMemo(
    () => normalizeHomeComingUpLimit(workspaceConfig?.home_coming_up_limit),
    [workspaceConfig?.home_coming_up_limit],
  );
  const [showAllPreviousSessionDays, setShowAllPreviousSessionDays] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const update = () => setNowTick(Date.now());
    const intervalId = window.setInterval(update, 30 * 1000);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") update();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", update);
    };
  }, []);

  const { data: currentUser, isFetched: hasLoadedCurrentUser } = useQuery({
    queryKey: ["home", "current-user"],
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
  });

  const currentUserEmail = useMemo(() => {
    const email = currentUser?.email?.trim().toLowerCase();
    return email && email.length > 0 ? email : null;
  }, [currentUser?.email]);

  const activeHomeVaultIdsKey = useMemo(
    () =>
      workspaceConfig?.active_vaults
        ?.map((vault) => vault.vault_id)
        .filter(Boolean)
        .join(",") || "none",
    [workspaceConfig?.active_vaults],
  );

  const { data: syncStatus } = useQuery({
    queryKey: ["home", "sync-status"],
    queryFn: () => invoke<SyncManagerStatus>("get_sync_manager_status"),
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnMount: "always",
  });

  const { data: sessions = [], isLoading } = useQuery({
    queryKey: [
      "home",
      "sessions",
      activeHomeVaultIdsKey,
      currentUserEmail ?? "anonymous",
      RECENT_SESSIONS_LIMIT,
      homeComingUpLimit,
    ],
    enabled: hasLoadedCurrentUser,
    queryFn: async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const collected: Session[] = [];
      let offset = 0;

      for (let page = 0; page < HOME_SESSIONS_MAX_PAGES; page += 1) {
        const result = await invoke<SessionPageResult>("get_sessions_page", {
          includeShared: false,
          limit: HOME_SESSIONS_PAGE_SIZE,
          offset,
          sortOption: "date-desc",
        });

        if (result.sessions.length === 0) {
          break;
        }

        const visibleSessions = result.sessions.filter((session) =>
          shouldIncludeHomeSession(session, currentUserEmail),
        );
        collected.push(...visibleSessions);

        const previousCount = collected.filter((session) => isSessionPrevious(session, nowSeconds)).length;
        const upcomingCount = collected.filter((session) => isSessionVisibleInComingUp(session, nowSeconds)).length;
        const hasEnoughPrevious = previousCount >= RECENT_SESSIONS_LIMIT;
        const hasEnoughUpcoming = upcomingCount >= homeComingUpLimit;

        if ((hasEnoughPrevious && hasEnoughUpcoming) || !result.has_more) {
          break;
        }

        offset += result.sessions.length;
      }

      return collected;
    },
    staleTime: 20 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnMount: "always",
  });

  const { data: upcomingEvents = [] } = useQuery({
    queryKey: ["home", "upcoming-calendar-events"],
    queryFn: () => getUpcomingCalendarEvents({ maxResults: 20 }),
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnMount: "always",
  });

  const meetingLinkByEventId = useMemo(() => {
    const map = new Map<string, string>();
    for (const event of upcomingEvents) {
      const link = extractMeetingLink(event);
      if (link) map.set(event.id, link);
    }
    return map;
  }, [upcomingEvents]);

  const { data: accounts = [] } = useQuery({
    queryKey: ["home", "accounts"],
    queryFn: () => invoke<Account[]>("get_all_accounts"),
    staleTime: 60 * 1000,
    refetchOnMount: "always",
  });

  useEffect(() => {
    let invalidateTimeoutId: number | null = null;
    const handler = () => {
      if (invalidateTimeoutId !== null) {
        window.clearTimeout(invalidateTimeoutId);
      }
      invalidateTimeoutId = window.setTimeout(() => {
        invalidateTimeoutId = null;
        void queryClient.invalidateQueries({ queryKey: ["home"] });
      }, 120);
    };

    window.addEventListener("ida:data-saved", handler);
    window.addEventListener("ida:sessions-updated", handler);
    window.addEventListener("session-updated", handler);
    window.addEventListener("account-updated", handler);

    const unlistenSyncDataChanged = listen<{
      domains?: string[];
    }>("sync-data-changed", (event) => {
      const domains = event.payload?.domains ?? [];
      if (
        domains.length === 0 ||
        domains.includes("sessions") ||
        domains.includes("accounts") ||
        domains.includes("calendar")
      ) {
        handler();
      }
    });
    const unlistenSessionsUpdated = listen("sessions-updated", handler);

    return () => {
      window.removeEventListener("ida:data-saved", handler);
      window.removeEventListener("ida:sessions-updated", handler);
      window.removeEventListener("session-updated", handler);
      window.removeEventListener("account-updated", handler);
      if (invalidateTimeoutId !== null) {
        window.clearTimeout(invalidateTimeoutId);
      }
      unlistenSyncDataChanged.then((unlisten) => unlisten()).catch(() => {});
      unlistenSessionsUpdated.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [queryClient]);

  const upcomingSessions = useMemo(() => {
    const nowMs = nowTick;
    const nowSeconds = Math.floor(nowMs / 1000);
    return [...sessions]
      .filter((session) => isSessionVisibleInComingUp(session, nowSeconds))
      .sort((a, b) => {
        const aIsNow = isSessionHappeningNow(a, nowMs);
        const bIsNow = isSessionHappeningNow(b, nowMs);
        if (aIsNow !== bIsNow) {
          return aIsNow ? -1 : 1;
        }

        if (aIsNow && bIsNow) {
          const aEndMs = getSessionEndMs(a) ?? Number.POSITIVE_INFINITY;
          const bEndMs = getSessionEndMs(b) ?? Number.POSITIVE_INFINITY;
          if (aEndMs !== bEndMs) {
            return aEndMs - bEndMs;
          }
        }

        return getSessionDate(a) - getSessionDate(b);
      })
      .slice(0, homeComingUpLimit);
  }, [sessions, nowTick, homeComingUpLimit]);

  const comingUpGroups = useMemo(() => {
    const groups = new Map<string, Session[]>();
    upcomingSessions.forEach((session) => {
      const date = new Date(getSessionDate(session) * 1000);
      const key = date.toDateString();
      const items = groups.get(key) ?? [];
      items.push(session);
      groups.set(key, items);
    });

    const todayKey = new Date(nowTick).toDateString();
    return Array.from(groups.entries()).map(([key, items]) => {
      const date = new Date(key);
      const isToday = key === todayKey;
      return {
        key,
        dayNumber: date.getDate(),
        month: date.toLocaleDateString("en-US", { month: "short" }),
        weekday: date.toLocaleDateString("en-US", { weekday: "short" }),
        isToday,
        items,
      };
    });
  }, [upcomingSessions, nowTick]);

  const previousSessions = useMemo(() => {
    const nowSeconds = Math.floor(nowTick / 1000);
    return sessions.filter((session) => isSessionPrevious(session, nowSeconds));
  }, [sessions, nowTick]);

  const sessionBuckets = useMemo(() => {
    const sorted = [...previousSessions]
      .sort((a, b) => getSessionDate(b) - getSessionDate(a))
      .slice(0, RECENT_SESSIONS_LIMIT);

    const grouped = new Map<string, Session[]>();
    sorted.forEach((session) => {
      const date = new Date(getSessionDate(session) * 1000);
      const key = date.toDateString();
      const bucket = grouped.get(key) ?? [];
      bucket.push(session);
      grouped.set(key, bucket);
    });

    return Array.from(grouped.entries()).map(([dateKey, items]) => ({
      dateKey,
      label: formatGroupHeader(new Date(dateKey)),
      items,
    }));
  }, [previousSessions, nowTick]);

  const visibleSessionBuckets = useMemo(
    () => (showAllPreviousSessionDays ? sessionBuckets : sessionBuckets.slice(0, RECENT_SESSION_DAYS_VISIBLE)),
    [sessionBuckets, showAllPreviousSessionDays],
  );

  const hasHiddenSessionBuckets = sessionBuckets.length > RECENT_SESSION_DAYS_VISIBLE;

  const vaultSlug = useMemo(() => getCurrentVaultSlug(), []);
  const calendarSettingsHref = useMemo(
    () => `/${encodeURIComponent(vaultSlug)}/settings/calendar`,
    [vaultSlug],
  );
  const isCalendarSyncDisabled = syncStatus?.calendar_sync_enabled === false;
  const configuredStageConfigs = useMemo<StageConfig[]>(
    () => normalizeStageConfigs(workspaceConfig?.account_stages ?? null),
    [workspaceConfig?.account_stages],
  );
  const accountsById = useMemo(() => {
    const map = new Map<string, Account>();
    accounts.forEach((account) => {
      map.set(String(account.id), account);
    });
    return map;
  }, [accounts]);
  const emptySessionsState = !isLoading && previousSessions.length === 0;

  return (
    <div className="home-page">
      <div className="home-next-up-heading">
        <h2 id="home-next-up-title">Coming up</h2>
      </div>

        {isLoading ? (
          <div className="home-next-up-state">Loading upcoming meetings...</div>
        ) : upcomingSessions.length === 0 ? (
          <div className="home-next-up-state">
            {isCalendarSyncDisabled ? (
              <>
                No upcoming meetings right now.
                {" "}
                <a href={calendarSettingsHref} className="home-next-up-state__link">Open Settings &gt; Calendar</a>
                {" "}
                to turn on calendar sync.
              </>
            ) : (
              "No upcoming meetings right now."
            )}
          </div>
        ) : (
          <section className="home-next-up-card" aria-labelledby="home-next-up-title">
          <div className="home-coming-up-calendar" role="list" aria-label="Upcoming meetings">
            {comingUpGroups.map((group) => (
              <div key={group.key} className="home-coming-up-group" role="listitem">
                <div className="home-coming-up-date">
                  <span className="home-coming-up-date__day">{group.dayNumber}</span>
                  <div className="home-coming-up-date__meta">
                    <span>{group.month}</span>
                    <span>
                      {group.weekday}
                      {group.isToday ? <i className="home-coming-up-date__dot" aria-hidden="true" /> : null}
                    </span>
                  </div>
                </div>
                <div className="home-coming-up-events">
                  {group.items.map((session) => {
                    const nowMs = Date.now();
                    const isNow = isSessionHappeningNow(session, nowMs);
                    const startingSoon = isSessionStartingSoon(session, nowMs);
                    const showStartNow = isNow || startingSoon;
                    const meetingLink = session.calendar_event_id
                      ? meetingLinkByEventId.get(session.calendar_event_id)
                      : undefined;
                    const timeLabel = formatSessionTimeRange(session);
                    const account =
                      session.account_id !== null && session.account_id !== undefined
                        ? accountsById.get(String(session.account_id))
                        : undefined;
                    const accountStageLabel = getAccountStageLabel(account);
                    const meetingClassBadge = getSessionMeetingClassBadge(session.meeting_class);
                    return (
                      <div
                        key={String(session.id)}
                        className="home-coming-up-row"
                      >
                        <span className="home-coming-up-row__rail" aria-hidden="true" />
                        <a
                          href={getSessionRouteHref(session, vaultSlug)}
                          className="home-coming-up-row__content"
                        >
                          <div className="home-coming-up-row__title-wrap">
                            <span className="home-coming-up-row__title-line">
                              <span className="home-coming-up-row__title">{session.title || "Untitled meeting"}</span>
                              {meetingClassBadge && session.meeting_class !== "internal" ? (
                                <span className={`home-meeting-class-badge home-meeting-class-badge--${session.meeting_class}`}>
                                  {meetingClassBadge}
                                </span>
                              ) : null}
                            </span>
                          </div>
                          <div className="home-coming-up-row__meta">
                            <span className={`home-coming-up-row__time ${isNow ? "home-coming-up-row__time--ongoing" : ""}`}>
                              {isNow ? "Now: " : ""}
                              {timeLabel}
                            </span>
                            {session.account_name ? (
                              <span className="session-account-pill home-coming-up-row__account-pill">
                                <SessionAccountLogo
                                  name={session.account_name}
                                  domain={account?.domain ?? null}
                                />
                                {session.account_name}
                              </span>
                            ) : session.meeting_class === "internal" ? (
                              <SessionInternalBadge
                                workspace={activeWorkspaceBadgeIdentity}
                                className="home-coming-up-row__account-pill"
                              />
                            ) : null}
                            {session.account_name && accountStageLabel ? (
                              <>
                                <span className="home-session-meta-separator" aria-hidden="true">•</span>
                                <span
                                  className="home-session-stage-badge"
                                  style={stageBadgeStyle(accountStageLabel, configuredStageConfigs)}
                                >
                                  <SharedStageIcon
                                    stage={accountStageLabel}
                                    configs={configuredStageConfigs}
                                    size={10}
                                  />
                                  {accountStageLabel}
                                </span>
                              </>
                            ) : null}
                          </div>
                        </a>
                        {showStartNow && onStartSessionRecording ? (
                          <button
                            type="button"
                            className="home-coming-up-row__cta"
                            onClick={() => {
                              if (meetingLink) {
                                void openUrl(meetingLink).catch((error) => {
                                  console.error("Failed to open meeting link", error);
                                });
                              }
                              void onStartSessionRecording?.(session);
                            }}
                            aria-label={`Start recording ${session.title || "meeting"}`}
                          >
                            Start now
                          </button>
                        ) : showStartNow ? (
                          <span className="home-coming-up-row__cta">Start now</span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
        )}

      <section className="home-session-groups" aria-label="Meetings by date">
        {emptySessionsState ? (
          <div/>
        ) : (
          <div className="home-session-groups__list">
            {visibleSessionBuckets.map((bucket) => (
              <div key={bucket.dateKey} className="home-session-group">
                <div className="home-session-group__header">{bucket.label}</div>
                <div className="home-session-group__items">
                  {bucket.items.map((session) => (
                    (() => {
                      const account =
                        session.account_id !== null && session.account_id !== undefined
                          ? accountsById.get(String(session.account_id))
                          : undefined;
                      const accountStageLabel = getAccountStageLabel(account);
                      const meetingClassBadge = getSessionMeetingClassBadge(session.meeting_class);
                      return (
                        <a
                          key={`${bucket.dateKey}-${String(session.id)}`}
                          href={getSessionRouteHref(session, vaultSlug)}
                          className="home-session-link"
                        >
                          <span className="home-session-link__title-line">
                            <span className="home-session-link__title">{session.title || "Untitled meeting"}</span>
                            {meetingClassBadge && session.meeting_class !== "internal" ? (
                              <span className={`home-meeting-class-badge home-meeting-class-badge--${session.meeting_class}`}>
                                {meetingClassBadge}
                              </span>
                            ) : null}
                          </span>
                          <div className="home-session-link__meta-row">
                            <span className="home-session-link__time">{formatSessionTimeRange(session)}</span>
                            {session.account_name ? (
                              <span className="session-account-pill home-session-link__account-pill">
                                <SessionAccountLogo
                                  name={session.account_name}
                                  domain={account?.domain ?? null}
                                />
                                {session.account_name}
                              </span>
                            ) : session.meeting_class === "internal" ? (
                              <SessionInternalBadge
                                workspace={activeWorkspaceBadgeIdentity}
                                className="home-session-link__account-pill"
                              />
                            ) : (
                              <span className="home-session-link__meta">Unassigned</span>
                            )}
                            {session.account_name && accountStageLabel ? (
                              <>
                                <span className="home-session-meta-separator" aria-hidden="true">•</span>
                                <span
                                  className="home-session-stage-badge"
                                  style={stageBadgeStyle(accountStageLabel, configuredStageConfigs)}
                                >
                                  <SharedStageIcon
                                    stage={accountStageLabel}
                                    configs={configuredStageConfigs}
                                    size={10}
                                  />
                                  {accountStageLabel}
                                </span>
                              </>
                            ) : null}
                          </div>
                        </a>
                      );
                    })()
                  ))}
                </div>
              </div>
            ))}
            {hasHiddenSessionBuckets ? (
              <button
                type="button"
                className="home-session-groups__show-more"
                onClick={() => setShowAllPreviousSessionDays((current) => !current)}
              >
                {showAllPreviousSessionDays ? "Show less" : "Show more"}
              </button>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}
