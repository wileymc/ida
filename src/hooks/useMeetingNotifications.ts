import { useEffect, useRef, useCallback } from "react";
import { invoke, listen, emit, createWebviewWindow, getMonitorInfo, isDesktop } from "../lib/platform";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryClient";
import {
  getUpcomingCalendarEvents,
  registerCalendarWatch,
} from "../lib/calendarSyncCoordinator";
import { DEFAULT_THEME } from "./useTheme";

type MeetingPlatform = "meet" | "zoom" | "teams" | "other";

function detectMeetingPlatform(event: CalendarEvent): MeetingPlatform {
  if (event.hangout_link) return "meet";

  const allText = `${event.html_link || ""} ${event.summary || ""} ${(event as any).description || ""} ${(event as any).location || ""}`;
  if (/meet\.google\.com/i.test(allText)) return "meet";
  if (/zoom\.us\/(j|my)\//i.test(allText)) return "zoom";
  if (/teams\.(microsoft|live)\.com/i.test(allText)) return "teams";

  return "other";
}

function getMeetingLink(event: CalendarEvent): string | undefined {
  if (event.hangout_link) return event.hangout_link;

  const allText = `${event.html_link || ""} ${(event as any).description || ""} ${(event as any).location || ""}`;
  const zoomMatch = allText.match(/https?:\/\/[\w.-]*zoom\.us\/[^\s"<>)]+/i);
  if (zoomMatch) return zoomMatch[0];
  const teamsMatch = allText.match(/https?:\/\/teams\.(microsoft|live)\.com\/[^\s"<>)]+/i);
  if (teamsMatch) return teamsMatch[0];
  const meetMatch = allText.match(/https?:\/\/meet\.google\.com\/[^\s"<>)]+/i);
  if (meetMatch) return meetMatch[0];

  return undefined;
}

interface CalendarEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  html_link: string;
  hangout_link?: string;
  attendees: Array<{
    email?: string;
    response_status?: string;
    is_self?: boolean;
  }>;
}

interface FrontmostWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MeetingIndicatorMonitorUpdate {
  action: "show" | "close";
  event_id?: string | null;
  summary?: string | null;
  start?: string | null;
  end?: string | null;
  platform?: MeetingPlatform | null;
  bounds?: FrontmostWindowBounds | null;
}

type CalendarUpdatedPayload = {
  source?: string;
};

// Fallback polling for upcoming meetings. Keep this infrequent to avoid
// excessive Calendar API traffic; realtime webhook updates handle freshness.
const UPCOMING_MEETINGS_POLL_INTERVAL = 60 * 1000;
// Calendar watch refresh loop cadence.
// We run this frequently because registration can be skipped during startup if
// calendar sync state is still initializing; calendarSyncCoordinator has its own cooldown.
const WATCH_REFRESH_INTERVAL = 60 * 1000;
// Temporary kill-switch for debugging performance regressions caused by
// frontmost-window polling and floating meeting indicator window creation.
const ENABLE_MEETING_INDICATOR_MONITORING = false;

export function useMeetingNotifications(isCapturing?: boolean) {
  const queryClient = useQueryClient();
  const notifiedMeetings = useRef(new Set<string>());
  const lastUpcomingEventsFingerprintRef = useRef<string | null>(null);
  const intervalRef = useRef<number | null>(null);
  const activeIndicatorEventId = useRef<string | null>(null);
  const indicatorWindowLabel = useRef<string | null>(null);

  const showNotificationWindow = useCallback(async (
    title: string,
    time: string,
    meetLink?: string,
    minutesUntil?: number
  ) => {
    try {
      const notificationWidth = 300;
      const notificationHeight = 120;
      const margin = 16;

      // Get position on the current monitor (where main window is)
      let x = window.screen.width - notificationWidth - margin;
      let y = margin;

      try {
        const monitor = await getMonitorInfo();
        if (monitor) {
          const scaleFactor = monitor.scaleFactor || 1;
          // Convert physical to logical coordinates
          const monitorX = monitor.position.x / scaleFactor;
          const monitorY = monitor.position.y / scaleFactor;
          const monitorWidth = monitor.size.width / scaleFactor;

          x = monitorX + monitorWidth - notificationWidth - margin;
          y = monitorY + margin;
        }
      } catch (e) {
        console.warn("[MeetingNotification] Could not get monitor info:", e);
      }

      const windowLabel = `notification-${Date.now()}`;
      const theme = localStorage.getItem("ida-theme") || DEFAULT_THEME;
      const params = new URLSearchParams({
        title,
        time,
        label: windowLabel,
        theme,
        ...(meetLink && { meetLink }),
        ...(typeof minutesUntil === "number" && Number.isFinite(minutesUntil)
          ? { minutesUntil: String(Math.max(1, Math.round(minutesUntil))) }
          : {}),
      });

      const baseUrl = window.location.origin;
      const url = new URL(`notification.html?${params.toString()}`, baseUrl).toString();

      const notificationWindow = await createWebviewWindow(windowLabel, {
        url,
        title: "Meeting Notification",
        width: notificationWidth,
        height: notificationHeight,
        decorations: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        transparent: true,
        focus: false,
        focusable: false,
        // Keep the regular window hidden until Rust converts it to a
        // non-activating NSPanel on macOS (or shows it directly elsewhere).
        visible: false,
        shadow: false,
        visibleOnAllWorkspaces: true,
        acceptFirstMouse: true,
        x,
        y,
      });

      if (notificationWindow) {
        notificationWindow.once("tauri://created", () => {
          invoke("show_notification_window", { label: windowLabel }).catch((error) => {
            console.error("[MeetingNotification] Failed to show window:", error);
          });
        });

        notificationWindow.once("tauri://error", (e) => {
          console.error("[MeetingNotification] Window error:", e);
        });
      }
    } catch (error) {
      console.error("Failed to create notification window:", error);
    }
  }, []);

  const checkUpcomingMeetings = useCallback(async () => {
    try {
      const events = await getUpcomingCalendarEvents({ maxResults: 5 });

        const fingerprint = events
          .map((event) => `${event.id}|${event.start}|${event.end}`)
          .join(";");
        const previousFingerprint = lastUpcomingEventsFingerprintRef.current;
        if (previousFingerprint !== null && previousFingerprint !== fingerprint) {
          queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
          queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
        }
        lastUpcomingEventsFingerprintRef.current = fingerprint;

      const now = Date.now();
      const oneMinuteFromNow = now + 60 * 1000; // 1 minute in milliseconds
      const threeMinutesFromNow = now + 3 * 60 * 1000; // wider window for lower poll frequency

      for (const event of events) {
        // Skip if we've already notified about this meeting
        if (notifiedMeetings.current.has(event.id)) {
          continue;
        }

        const eventTime = new Date(event.start).getTime();

        // If meeting starts within 1-3 minutes, show notification.
        // Wider range keeps notifications reliable with 60s polling cadence.
        if (eventTime >= oneMinuteFromNow && eventTime <= threeMinutesFromNow) {
          const timeStr = new Date(event.start).toLocaleTimeString("en-US", {
            hour: "numeric",
            minute: "2-digit",
            hour12: true,
          });

          const minutesUntil = Math.max(1, Math.round((eventTime - now) / (60 * 1000)));

          // Show custom notification window
          await showNotificationWindow(
            event.summary,
            timeStr,
            getMeetingLink(event),
            minutesUntil
          );

          // Mark as notified
          notifiedMeetings.current.add(event.id);
        }
      }

      // Clean up old notified meetings (older than 1 hour)
      const oneHourAgo = now - 60 * 60 * 1000;
      for (const event of events) {
        const eventTime = new Date(event.start).getTime();
        if (eventTime < oneHourAgo) {
          notifiedMeetings.current.delete(event.id);
        }
      }
    } catch (err) {
      // Silently fail if not authenticated or calendar unavailable
      console.debug("Failed to check calendar events:", err);
    }
  }, [queryClient, showNotificationWindow]);

  // --- Floating meeting indicator ---

  const showMeetingIndicator = useCallback(async (
    event: CalendarEvent,
    anchorBounds?: FrontmostWindowBounds | null,
    platformOverride?: MeetingPlatform
  ) => {
    if (!ENABLE_MEETING_INDICATOR_MONITORING) return;

    // Already showing for this event
    if (activeIndicatorEventId.current === event.id) return;

    // Close any existing indicator
    if (indicatorWindowLabel.current) {
      try {
        await invoke("close_notification_window", { label: indicatorWindowLabel.current });
      } catch { /* ignore */ }
    }

    const platform = platformOverride ?? detectMeetingPlatform(event);
    const label = `notification-indicator-${Date.now()}`;
    indicatorWindowLabel.current = label;
    activeIndicatorEventId.current = event.id;

    try {
      const indicatorWidth = 220;
      const indicatorHeight = 56;
      const margin = 16;

      let x = Math.round(window.screen.width / 2 - indicatorWidth / 2);
      let y = margin;

      if (anchorBounds) {
        x = Math.round(anchorBounds.x + anchorBounds.width - indicatorWidth - margin);
        y = Math.round(anchorBounds.y + margin);
      }

      try {
        const monitor = await getMonitorInfo();
        if (monitor) {
          const sf = monitor.scaleFactor || 1;
          const mx = monitor.position.x / sf;
          const my = monitor.position.y / sf;
          const mw = monitor.size.width / sf;
          const mh = monitor.size.height / sf;

          if (!anchorBounds) {
            x = Math.round(mx + mw / 2 - indicatorWidth / 2);
            y = my + margin;
          }

          const minX = mx + 8;
          const maxX = mx + mw - indicatorWidth - 8;
          const minY = my + 8;
          const maxY = my + mh - indicatorHeight - 8;
          x = Math.max(minX, Math.min(x, maxX));
          y = Math.max(minY, Math.min(y, maxY));
        }
      } catch { /* use fallback position */ }

      const theme = localStorage.getItem("ida-theme") || DEFAULT_THEME;
      const params = new URLSearchParams({
        title: event.summary,
        platform,
        start: event.start,
        end: event.end,
        label,
        theme,
        eventId: event.id,
      });

      const baseUrl = window.location.origin;
      const url = new URL(`meeting-indicator.html?${params.toString()}`, baseUrl).toString();

      const indicatorWindow = await createWebviewWindow(label, {
        url,
        title: "Meeting Indicator",
        width: indicatorWidth,
        height: indicatorHeight,
        decorations: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        transparent: true,
        focus: false,
        focusable: false,
        visible: false,
        shadow: false,
        visibleOnAllWorkspaces: true,
        acceptFirstMouse: true,
        x,
        y,
      });

      if (indicatorWindow) {
        indicatorWindow.once("tauri://created", () => {
          invoke("show_notification_window", { label }).catch((error) => {
            console.error("[MeetingIndicator] Failed to show window:", error);
          });
          emit("meeting-indicator-state", { is_recording: !!isCapturing }).catch(() => {});
        });

        indicatorWindow.once("tauri://error", (e) => {
          console.error("[MeetingIndicator] Window error:", e);
          activeIndicatorEventId.current = null;
          indicatorWindowLabel.current = null;
        });
      }
    } catch (error) {
      console.error("[MeetingIndicator] Failed to create window:", error);
      activeIndicatorEventId.current = null;
      indicatorWindowLabel.current = null;
    }
  }, [isCapturing]);

  const closeMeetingIndicator = useCallback(async () => {
    if (indicatorWindowLabel.current) {
      try {
        await invoke("close_notification_window", { label: indicatorWindowLabel.current });
      } catch { /* ignore */ }
      indicatorWindowLabel.current = null;
      activeIndicatorEventId.current = null;
    }
  }, []);

  // Sync recording state to indicator window
  useEffect(() => {
    if (indicatorWindowLabel.current) {
      emit("meeting-indicator-state", { is_recording: !!isCapturing }).catch(() => {});
    }
  }, [isCapturing]);

  useEffect(() => {
    const unlisten = listen<MeetingIndicatorMonitorUpdate>("meeting-indicator-monitor-update", async (event) => {
      if (!ENABLE_MEETING_INDICATOR_MONITORING) {
        return;
      }

      const payload = event.payload;
      if (!payload || payload.action === "close") {
        await closeMeetingIndicator();
        return;
      }

      if (!payload.event_id || !payload.summary || !payload.start || !payload.end) {
        return;
      }

      const syntheticEvent: CalendarEvent = {
        id: payload.event_id,
        summary: payload.summary,
        start: payload.start,
        end: payload.end,
        html_link: "",
        hangout_link: payload.platform === "meet" ? "https://meet.google.com" : undefined,
        attendees: [],
      };

      await showMeetingIndicator(
        syntheticEvent,
        payload.bounds ?? null,
        payload.platform ?? undefined,
      );
    });

    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [showMeetingIndicator, closeMeetingIndicator]);

  useEffect(() => {
    // Check immediately on mount for notifications only.
    checkUpcomingMeetings();

    // Realtime webhook events drive freshness; this poll is fallback only.
    intervalRef.current = window.setInterval(() => {
      checkUpcomingMeetings();
    }, UPCOMING_MEETINGS_POLL_INTERVAL);

    return () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
      }
    };
  }, [checkUpcomingMeetings]);

  const registerWatch = useCallback(
    async (reason: string, force = false) => {
      try {
        const expiration = await registerCalendarWatch({ force });
        console.log("[CalendarWatch] Registered", { reason, expiration_ms: expiration ?? "skipped (non-HTTPS)" });
      } catch (err) {
        console.warn("[CalendarWatch] Failed to register watch", { reason, error: err });
      }
    },
    [],
  );

  useEffect(() => {
    void registerWatch("startup");
    const refreshId = window.setInterval(() => {
      void registerWatch("periodic-refresh");
    }, WATCH_REFRESH_INTERVAL);

    const unlistenSyncDataChanged = listen<{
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
      const reason = String(event.payload?.reason ?? "").toLowerCase();

      if (!domains.includes("calendar")) {
        return;
      }

      if (
        reason === "calendar-sync-enabled" ||
        reason === "calendar-sync-toggle-enable"
      ) {
        void registerWatch(`sync-data-changed:${reason}`, true);
      }
    });

    const unlistenAuthChanged = listen("auth-changed", () => {
      void registerWatch("auth-changed", true);
    });

    return () => {
      clearInterval(refreshId);
      unlistenSyncDataChanged.then((fn) => fn()).catch(() => {});
      unlistenAuthChanged.then((fn) => fn()).catch(() => {});
    };
  }, [registerWatch]);

  useEffect(() => {
    if (isDesktop()) {
      return;
    }

    const unlisten = listen<CalendarUpdatedPayload>("calendar-updated", async (event) => {
      const source = String(event.payload?.source ?? "");
      if (
        source === "websocket-calendar-reconciled" ||
        source === "websocket-calendar-reconcile-failed"
      ) {
        return;
      }
      await checkUpcomingMeetings();
    });

    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [checkUpcomingMeetings]);

  // Clean up indicator on unmount
  useEffect(() => {
    return () => {
      if (indicatorWindowLabel.current) {
        invoke("close_notification_window", { label: indicatorWindowLabel.current }).catch(() => {});
      }
    };
  }, []);

  const triggerTestNotification = async () => {
    const now = new Date();
    const oneMinuteLater = new Date(now.getTime() + 60 * 1000);
    const timeStr = oneMinuteLater.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });

    await showNotificationWindow(
      "Test Meeting - Calendar Notification Demo",
      timeStr,
      "https://meet.google.com/test-meeting",
      1
    );
  };

  const triggerTestIndicator = async () => {
    const now = new Date();
    const thirtyMinLater = new Date(now.getTime() + 30 * 60 * 1000);
    const fakeEvent: CalendarEvent = {
      id: `test-indicator-${Date.now()}`,
      summary: "Test Meeting — Indicator Demo",
      start: now.toISOString(),
      end: thirtyMinLater.toISOString(),
      html_link: "",
      hangout_link: "https://meet.google.com/test",
      attendees: [],
    };
    await showMeetingIndicator(fakeEvent);
  };

  return {
    triggerTestNotification,
    triggerTestIndicator,
    closeMeetingIndicator,
  };
}
