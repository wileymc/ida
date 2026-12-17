import { useState, useEffect, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { invoke, askDialog, openUrl, writeClipboardText } from "../lib/platform";
import {
  getUpcomingCalendarEvents,
  refreshLinkedCalendarEvent,
} from "../lib/calendarSyncCoordinator";
import { toast } from "sonner";
import { toastError, getErrorMessage } from "../utils/toastUtils";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryClient";
import { SessionIcon, CloseIcon, CalendarIcon, AccountIcon, SearchIcon } from "./icons";
import {
  SessionInternalBadge,
  useActiveWorkspaceBadgeIdentity,
} from "./SessionInternalBadge";
import type { Session, CalendarEvent, Account, EntityId, NullableEntityId } from "../types";
import {
  isPlaceholderSessionMetadata,
  markPlaceholderSessionDismissed,
} from "../utils/sessionPlaceholder";
import { resolveSessionTitle, UNTITLED_SESSION_LABEL } from "../utils/sessionTitles";
import { LinkCalendarEventModal } from "./modals/LinkCalendarEventModal";
import "./SessionDropdown.css";

const getSessionMeetingClassBadge = (
  meetingClass: Session["meeting_class"],
): "Internal" | "Partner" | null => {
  if (meetingClass === "internal") return "Internal";
  if (meetingClass === "partner") return "Partner";
  return null;
};

function isSessionDbNotReadyError(error: unknown): boolean {
  return String(error ?? "").includes("Session DB not initialized");
}

export function SessionDropdown({
  currentSessionId,
  onSessionSelect,
  isAuthenticated = false,
  currentAccountId = null,
  onNewSession,
}: {
  currentSessionId: NullableEntityId;
  onSessionSelect: (sessionId: EntityId) => void;
  isAuthenticated?: boolean;
  currentAccountId?: NullableEntityId;
  onNewSession?: () => void;
}) {
  const queryClient = useQueryClient();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [editingId, setEditingId] = useState<NullableEntityId>(null);
  const [editingText, setEditingText] = useState("");
  const [openMenuId, setOpenMenuId] = useState<NullableEntityId>(null);
  const [menuPosition, setMenuPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [linkingSessionId, setLinkingSessionId] = useState<NullableEntityId>(null);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [linkingToAccountSessionId, setLinkingToAccountSessionId] = useState<NullableEntityId>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showSharedSessions, setShowSharedSessions] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeWorkspaceBadgeIdentity = useActiveWorkspaceBadgeIdentity();

  useEffect(() => {
    loadSessions();
    loadAccounts();
  }, []);

  // Refresh accounts when dropdown opens to pick up any newly created accounts
  useEffect(() => {
    if (isOpen) {
      loadAccounts();
    }
  }, [isOpen]);

  useEffect(() => {
    if (currentSessionId !== null) {
      loadSessions();
    }
  }, [currentSessionId]);

  const loadAccounts = async () => {
    try {
      const all = await invoke<Account[]>("get_all_accounts");
      setAccounts(all);
    } catch (error) {
      if (isSessionDbNotReadyError(error)) {
        return;
      }
      console.error("Failed to load accounts:", error);
    }
  };

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      const element = target instanceof Element ? target : target.parentElement;
      // Don't close if clicking inside the dropdown OR inside the portal menu
      const inPortalMenu = element?.closest(".session-menu-popup-portal");
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node) &&
        !inPortalMenu
      ) {
        setIsOpen(false);
        setOpenMenuId(null);
      }
    };

    if (isOpen) {
      document.addEventListener("mousedown", handleClick);
    }
    return () => document.removeEventListener("mousedown", handleClick);
  }, [isOpen]);

  useEffect(() => {
    const handleMenuOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      // Handle case where target is a text node (not an Element)
      const element = target instanceof Element ? target : target.parentElement;
      const inMenu = element?.closest(
        ".session-menu-container, .session-menu-popup-portal"
      );
      if (!inMenu) {
        setOpenMenuId(null);
        setMenuPosition(null);
      }
    };

    if (openMenuId !== null) {
      document.addEventListener("mousedown", handleMenuOutsideClick);
    }
    return () =>
      document.removeEventListener("mousedown", handleMenuOutsideClick);
  }, [openMenuId]);

  useEffect(() => {
    return () => {
      /* noop */
    };
  }, []);

  const loadSessions = async () => {
    try {
      const all = await invoke<Session[]>("get_all_sessions", {
        includeShared: showSharedSessions,
      });
      setSessions(all);
    } catch (error) {
      console.error("Failed to load sessions:", error);
    }
  };

  useEffect(() => {
    loadSessions();
  }, [showSharedSessions]);

  const formatDate = (timestamp: number) => {
    const date = new Date(timestamp * 1000);
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));

    if (days === 0) {
      return date.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      });
    } else if (days === 1) {
      return "Yesterday";
    } else if (days < 7) {
      return date.toLocaleDateString("en-US", { weekday: "short" });
    } else {
      return date.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      });
    }
  };

  // Prefer the associated calendar event start time when available.
  // Returns a Unix timestamp in seconds.
  const getSessionEffectiveDate = (session: Session): number => {
    if (session.calendar_event_start) {
      const ms = new Date(session.calendar_event_start).getTime();
      if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
    }
    return session.created_at;
  };

  const formatDuration = (seconds: number | null) => {
    if (!seconds) return "";
    const mins = Math.floor(seconds / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remainingMins = mins % 60;
    return `${hours}h ${remainingMins}m`;
  };

  const handleNewSession = async () => {
    if (onNewSession) {
      onNewSession();
      setIsOpen(false);
      return;
    }
    // Fallback if not provided (shouldn't happen)
    try {
      const sessionId = await invoke<number>("create_session", {
        title: null,
        metadata: JSON.stringify({
          startTime: new Date().toISOString(),
          manuallyCreated: true,
        }),
      });
      window.dispatchEvent(new CustomEvent("session-updated"));
      onSessionSelect(sessionId);
      loadSessions();
      setIsOpen(false);
      toast.success("New meeting created");
    } catch (error) {
      console.error("Failed to create session:", error);
      toastError(`Failed to create meeting: ${getErrorMessage(error)}`);
    }
  };

  const handleSessionClick = (sessionId: EntityId) => {
    onSessionSelect(sessionId);
    setIsOpen(false);
    setOpenMenuId(null);
  };

  const handleRename = (session: Session, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(session.id);
    setEditingText(resolveSessionTitle(session));
    setOpenMenuId(null);
  };

  const handleSaveRename = async (sessionId: EntityId) => {
    if (!editingText.trim()) {
      setEditingId(null);
      return;
    }
    try {
      await invoke("update_session_title", {
        sessionId,
        title: editingText.trim(),
      });
      await loadSessions();
    } catch (error) {
      console.error("Failed to rename session:", error);
    } finally {
      setEditingId(null);
    }
  };

  const handleDelete = async (sessionId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();
    const confirmed = await askDialog(
      "Are you sure you want to delete this meeting? This will delete all transcriptions, chat messages, and notes associated with it.",
      { title: "Delete Meeting", kind: "warning" }
    );

    if (!confirmed) return;

    try {
      const targetSession = sessions.find((s) => s.id === sessionId);
      await invoke("delete_session", { sessionId });
      if (isPlaceholderSessionMetadata(targetSession?.metadata ?? null)) {
        markPlaceholderSessionDismissed();
      }
      if (currentSessionId === sessionId) {
        const remaining = sessions.filter((s) => s.id !== sessionId);
        if (remaining.length > 0) {
          onSessionSelect(remaining[0].id);
        }
      }
      await loadSessions();
    } catch (error) {
      console.error("Failed to delete session:", error);
    }
    setOpenMenuId(null);
  };

  const handleLinkCalendarClick = async (
    session: Session,
    e: React.MouseEvent
  ) => {
    e.stopPropagation();
    setLinkingSessionId(session.id);
    setOpenMenuId(null);
    setLoadingEvents(true);

    try {
      const events = await getUpcomingCalendarEvents({ maxResults: 20 });
      setCalendarEvents(events);
    } catch (error) {
      console.error("Failed to fetch calendar events:", error);
      toastError("Failed to fetch calendar events");
    } finally {
      setLoadingEvents(false);
    }
  };

  const handleSelectCalendarEvent = async (
    sessionId: EntityId,
    event: CalendarEvent
  ) => {
    try {
      await invoke("link_session_to_calendar_event", {
        sessionId,
        eventId: event.id,
        eventSummary: event.summary,
        eventStart: event.start,
        eventEnd: event.end,
      });
      await loadSessions();
      // Refetch accounts to update next meeting times
      queryClient.refetchQueries({ queryKey: queryKeys.accounts.all });
      setLinkingSessionId(null);
      toast.success("Calendar event linked");
    } catch (error) {
      console.error("Failed to link calendar event:", error);
      toastError("Failed to link calendar event");
    }
  };

  const handleUnlinkCalendarEvent = async (
    sessionId: EntityId,
    e: React.MouseEvent
  ) => {
    e.stopPropagation();
    try {
      await invoke("unlink_session_from_calendar_event", { sessionId });
      await loadSessions();
      // Refetch accounts to update next meeting times
      queryClient.refetchQueries({ queryKey: queryKeys.accounts.all });
      setOpenMenuId(null);
      toast.success("Calendar event unlinked");
    } catch (error) {
      console.error("Failed to unlink calendar event:", error);
      toastError("Failed to unlink calendar event");
    }
  };

  const handleLinkToAccount = async (sessionId: EntityId, accountId: EntityId) => {
    try {
      await invoke("link_session_to_account", { sessionId, accountId });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.sessions(accountId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.detail(accountId),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
      ]);
      await loadSessions();
      setLinkingToAccountSessionId(null);
      setOpenMenuId(null);
      toast.success("Meeting linked to account");
    } catch (error) {
      console.error("Failed to link session to account:", error);
      toastError("Failed to link meeting to account");
    }
  };

  const handleUnlinkFromAccount = async (sessionId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await invoke("unlink_session_from_account", { sessionId });
      // Account ID isn't available here; invalidate broadly so account detail timelines refresh.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
      ]);
      await loadSessions();
      setOpenMenuId(null);
      toast.success("Meeting unlinked from account");
    } catch (error) {
      console.error("Failed to unlink session from account:", error);
      toastError("Failed to unlink meeting from account");
    }
  };

  const handleShareWithTeam = async (sessionId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await invoke("share_session_with_team", { sessionId });
      await loadSessions();
      setOpenMenuId(null);
      setShowSharedSessions(true);
      toast.success("Meeting shared with team");
    } catch (error) {
      console.error("Failed to share session:", error);
      toastError("Failed to share meeting");
    }
  };

  // Filter sessions by current account filter and search query
  const filteredSessions = useMemo(() => {
    let filtered = sessions;

    // Filter by account
    if (currentAccountId !== null) {
      filtered = filtered.filter((s) => s.account_id === currentAccountId);
    }

    // Filter by search query
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(
        (s) =>
          s.title?.toLowerCase().includes(query) ||
          s.calendar_event_summary?.toLowerCase().includes(query) ||
          s.account_name?.toLowerCase().includes(query)
      );
    }

    // Sort newest-first using calendar event start when linked.
    return [...filtered].sort(
      (a, b) => getSessionEffectiveDate(b) - getSessionEffectiveDate(a)
    );
  }, [sessions, currentAccountId, searchQuery]);

  // Group sessions by account
  const groupedSessions = useMemo(() => {
    const groups: {
      accountId: NullableEntityId;
      accountName: string;
      kind: "account" | "internal" | "unlinked";
      sessions: Session[];
    }[] = [];
    const accountMap = new Map<NullableEntityId, Session[]>();
    const internalSessions: Session[] = [];
    const unlinkedSessions: Session[] = [];

    filteredSessions.forEach((session) => {
      const key = session.account_id;
      // Treat undefined and null as unlinked
      if (key === null || key === undefined) {
        if (session.meeting_class === "internal") {
          internalSessions.push(session);
        } else {
          unlinkedSessions.push(session);
        }
      } else {
        if (!accountMap.has(key)) {
          accountMap.set(key, []);
        }
        accountMap.get(key)!.push(session);
      }
    });

    // Add account groups first (sorted by most recent session)
    accounts.forEach((account) => {
      const accountSessions = accountMap.get(account.id);
      if (accountSessions && accountSessions.length > 0) {
        groups.push({
          accountId: account.id,
          accountName: account.name,
          kind: "account",
          sessions: accountSessions,
        });
      }
    });

    if (internalSessions.length > 0) {
      groups.push({
        accountId: null,
        accountName: "Internal",
        kind: "internal",
        sessions: internalSessions,
      });
    }

    // Add unlinked sessions at the end
    if (unlinkedSessions.length > 0) {
      groups.push({
        accountId: null,
        accountName: "Unlinked Meetings",
        kind: "unlinked",
        sessions: unlinkedSessions,
      });
    }

    return groups;
  }, [filteredSessions, accounts]);

  const currentSession = sessions.find((s) => s.id === currentSessionId);
  const currentTitle =
    (currentSession ? resolveSessionTitle(currentSession) : null) ||
    (currentSessionId ? UNTITLED_SESSION_LABEL : "No Meeting");
  const menuSession = openMenuId ? sessions.find((s) => s.id === openMenuId) : null;

  return (
    <div className="session-dropdown" ref={dropdownRef}>
      <button
        className={`session-dropdown-trigger ${isOpen ? "active" : ""}`}
        onClick={() => setIsOpen(!isOpen)}
        title="Switch meetings"
      >
        <SessionIcon className="session-icon" width={14} height={14} />
        <span className="session-current-title">{currentTitle}</span>
        <svg
          className={`session-chevron ${isOpen ? "open" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          width="14"
          height="14"
        >
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {isOpen && (
        <div className="session-dropdown-menu">
          <div className="session-dropdown-header">
            <span className="session-dropdown-title">Meetings</span>
            <div className="session-dropdown-actions">
              <button
                className={`session-shared-toggle ${showSharedSessions ? "active" : ""}`}
                onClick={() => setShowSharedSessions((prev) => !prev)}
                title={showSharedSessions ? "Hide shared meetings" : "Show shared meetings"}
              >
                Shared
              </button>
              <button
                className="new-session-btn"
                onClick={handleNewSession}
                title="New Meeting"
              >
                +
              </button>
            </div>
          </div>

          {sessions.length >= 8 && (
            <div className="session-search-container">
              <SearchIcon width={14} height={14} className="session-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="session-search-input"
                placeholder="Search meetings..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onClick={(e) => e.stopPropagation()}
              />
            </div>
          )}

          <div className="session-dropdown-list">
            {filteredSessions.length === 0 ? (
              <div className="session-dropdown-empty">
                {searchQuery ? "No meetings match your search" : "No meetings yet"}
              </div>
            ) : (
              groupedSessions.map((group) => (
                <div
                  key={group.kind === "account" ? String(group.accountId) : group.kind}
                  className="session-group"
                >
                  <div className="session-group-header">
                    {group.kind === "internal" ? (
                      <SessionInternalBadge workspace={activeWorkspaceBadgeIdentity} />
                    ) : (
                      <>
                        <AccountIcon width={12} height={12} />
                        <span className="session-group-name">{group.accountName}</span>
                      </>
                    )}
                    <span className="session-group-count">{group.sessions.length}</span>
                  </div>
                  {group.sessions.map((session) => (
                    <div
                      key={session.id}
                      className={`session-item ${
                        currentSessionId === session.id ? "active" : ""
                      }`}
                      onClick={() => handleSessionClick(session.id)}
                    >
                      <div className="session-info">
                        {editingId === session.id ? (
                          <input
                            type="text"
                            className="session-title-edit"
                            value={editingText}
                            onChange={(e) => setEditingText(e.target.value)}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === "Enter") handleSaveRename(session.id);
                              if (e.key === "Escape") setEditingId(null);
                            }}
                            onBlur={() => handleSaveRename(session.id)}
                            onClick={(e) => e.stopPropagation()}
                            autoFocus
                          />
                        ) : (
                          <>
                            <div className="session-title">
                              {resolveSessionTitle(session)}
                            </div>
                            <div className="session-meta">
                              <span className="session-date">
                                {formatDate(getSessionEffectiveDate(session))}
                              </span>
                              {session.total_duration && (
                                <>
                                  <span className="session-separator">•</span>
                                  <span className="session-duration">
                                    {formatDuration(session.total_duration)}
                                  </span>
                                </>
                              )}
                              {!session.ended_at &&
                                currentSessionId === session.id && (
                                  <span className="session-badge">Active</span>
                                )}
                              {session.meeting_class !== "internal" &&
                                getSessionMeetingClassBadge(session.meeting_class) && (
                                <span
                                  className={`session-badge session-badge--${session.meeting_class}`}
                                >
                                  {getSessionMeetingClassBadge(session.meeting_class)}
                                </span>
                              )}
                            </div>
                            {session.calendar_event_summary && (
                              <div className="session-calendar-link">
                                <CalendarIcon width={12} height={12} />
                                {session.calendar_event_id ? (
                                  <button
                                    className="session-calendar-link__button"
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      const eventId = session.calendar_event_id;
                                      if (!eventId) return;
                                      try {
                                        const result = await refreshLinkedCalendarEvent(
                                          session.id,
                                          eventId,
                                        );
                                        if (result.status !== "linked") {
                                          await loadSessions();
                                          queryClient.refetchQueries({ queryKey: queryKeys.accounts.all });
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
                                    }}
                                  >
                                    {session.calendar_event_summary}
                                  </button>
                                ) : (
                                  <span>{session.calendar_event_summary}</span>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>

                      <div className="session-menu-container">
                        <button
                          className="session-menu-toggle"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (openMenuId === session.id) {
                              setOpenMenuId(null);
                              setMenuPosition(null);
                            } else {
                              const rect =
                                e.currentTarget.getBoundingClientRect();
                              setMenuPosition({
                                top: rect.bottom + 4,
                                left: rect.right - 160,
                              });
                              setOpenMenuId(session.id);
                            }
                          }}
                          title="Options"
                        >
                          ⋮
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {openMenuId !== null &&
        menuPosition &&
        createPortal(
          <div
            className="session-menu-popup-portal"
            style={{
              position: "fixed",
              top: menuPosition.top,
              left: menuPosition.left,
              zIndex: 99999,
            }}
          >
            <div className="session-menu-popup">
              <button
                className="menu-item"
                onClick={(e) => {
                  const session = sessions.find((s) => s.id === openMenuId);
                  if (session) handleRename(session, e);
                }}
              >
                Rename
              </button>
              <button
                className="menu-item"
                onClick={async (e) => {
                  e.stopPropagation();
                  try {
                    const link = await invoke<string>("get_session_share_link", {
                      sessionId: openMenuId,
                    });
                    try {
                      await writeClipboardText(link);
                    } catch (err) {
                      await navigator.clipboard.writeText(link);
                    }
                    toast.success("Meeting link copied");
                    setOpenMenuId(null);
                  } catch (error) {
                    console.error("Failed to copy session link:", error);
                    toastError("Failed to copy meeting link");
                  }
                }}
              >
                Copy Session Link
              </button>
              {/* Account linking */}
              {sessions.find((s) => s.id === openMenuId)?.account_id ? (
                <button
                  className="menu-item"
                  onClick={(e) => handleUnlinkFromAccount(openMenuId, e)}
                >
                  Unlink from Account
                </button>
              ) : (
                <button
                  className="menu-item"
                  onClick={(e) => {
                    e.stopPropagation();
                    setLinkingToAccountSessionId(openMenuId);
                    setOpenMenuId(null);
                  }}
                >
                  Link to Account
                </button>
              )}
              {isAuthenticated && (
                <>
                  {sessions.find((s) => s.id === openMenuId)
                    ?.calendar_event_id ? (
                    <button
                      className="menu-item"
                      onClick={(e) => handleUnlinkCalendarEvent(openMenuId, e)}
                    >
                      Unlink Calendar Event
                    </button>
                  ) : (
                    <button
                      className="menu-item"
                      onClick={(e) => {
                        const session = sessions.find(
                          (s) => s.id === openMenuId
                        );
                        if (session) handleLinkCalendarClick(session, e);
                      }}
                    >
                      Link Calendar Event
                    </button>
                  )}
                  {menuSession?.vault_id ? (
                    <button className="menu-item" disabled>
                      Shared with team
                    </button>
                  ) : (
                    <button
                      className="menu-item"
                      onClick={(e) => handleShareWithTeam(openMenuId, e)}
                    >
                      Share with team
                    </button>
                  )}
                </>
              )}
              <button
                className="menu-item menu-item-danger"
                onClick={(e) => handleDelete(openMenuId, e)}
              >
                Delete
              </button>
            </div>
          </div>,
          document.body
        )}

      {linkingSessionId !== null &&
        createPortal(
          <LinkCalendarEventModal
            isOpen={true}
            isLoading={loadingEvents}
            events={calendarEvents}
            onClose={() => setLinkingSessionId(null)}
            onSelectEvent={(event) => {
              void handleSelectCalendarEvent(linkingSessionId, event);
            }}
          />,
          document.body,
        )}

      {linkingToAccountSessionId !== null &&
        createPortal(
          <div
            className="calendar-modal-overlay"
            onClick={() => setLinkingToAccountSessionId(null)}
          >
            <div
              className="calendar-modal"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="calendar-modal-header">
                <h4>Link to Account</h4>
                <button
                  className="calendar-modal-close"
                  onClick={() => setLinkingToAccountSessionId(null)}
                >
                  <CloseIcon width={14} height={14} />
                </button>
              </div>
              <div className="calendar-modal-content">
                {accounts.length === 0 ? (
                  <div className="calendar-empty">
                    <p>No accounts yet</p>
                    <p className="calendar-empty-hint">Create an account using the Account selector in the bottom bar to organize your meetings.</p>
                  </div>
                ) : (
                  <div className="calendar-event-list">
                    {accounts.map((account) => (
                      <button
                        key={account.id}
                        className="calendar-event-item"
                        onClick={() =>
                          handleLinkToAccount(linkingToAccountSessionId, account.id)
                        }
                      >
                        <div className="calendar-event-summary">
                          {account.name}
                        </div>
                        {account.industry && (
                          <div className="calendar-event-time">
                            {account.industry}
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
