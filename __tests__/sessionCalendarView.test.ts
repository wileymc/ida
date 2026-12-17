import { describe, expect, it } from "bun:test";

describe("meetings calendar view", () => {
  it("keeps the account-style primary toggle scoped to list and calendar", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();

    expect(source).toContain('const SESSIONS_VIEW_MODE_STORAGE_KEY = "sessions-view-mode"');
    expect(source).toContain('className="accounts-view-toggle sessions-view-toggle"');
    expect(source).toContain('onClick={() => setViewMode("list")}');
    expect(source).toContain('onClick={() => setViewMode("calendar")}');
  });

  it("uses a separate persisted control for month, week, and day ranges", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();

    expect(source).toContain('const SESSIONS_CALENDAR_MODE_STORAGE_KEY = "sessions-calendar-mode"');
    expect(source).toContain('aria-label="Calendar range"');
    expect(source).toContain('["month", "week", "day"] as CalendarViewMode[]');
    expect(source).toContain("setCalendarViewMode(mode)");
  });

  it("defaults today's timeline to now while restoring browsed ranges", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();

    expect(source).toContain(
      'const SESSIONS_CALENDAR_DATE_STORAGE_KEY = "sessions-calendar-date"',
    );
    expect(source).toContain(
      'const SESSIONS_CALENDAR_SCROLL_STORAGE_KEY = "sessions-calendar-scroll"',
    );
    expect(source).toContain("useState(readPersistedCalendarDate)");
    expect(source).toContain("getLocalDateKey(calendarDate)");
    expect(source).toContain("calendarTimelineScrollPositionsRef.current[mode]");
    expect(source).toContain("persistedPosition && !selectedRangeIncludesToday");
    expect(source).toContain("timeline.scrollTop = persistedPosition.top");
    expect(source).toContain("timeline.scrollLeft = persistedPosition.left");
    expect(source).toContain("today.getHours() * 60 + today.getMinutes()");
    expect(source).toContain("timeline.scrollTop = Math.max(0, focusMinute - 90)");
  });

  it("formats week ranges clearly across months and years", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();

    expect(source).toContain(
      "`${firstMonthDay} – ${last.getDate()}, ${last.getFullYear()}`",
    );
    expect(source).toContain(
      "`${firstMonthDay} – ${lastMonthDay}, ${last.getFullYear()}`",
    );
    expect(source).toContain(
      "`${firstMonthDay}, ${first.getFullYear()} – ${lastMonthDay}, ${last.getFullYear()}`",
    );
    expect(source).not.toContain('month: sameMonth ? undefined : "short"');
  });

  it("supports Google Calendar-style keyboard shortcuts", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const shortcutModal = await Bun.file(
      "src/components/KeyboardShortcutsModal.tsx",
    ).text();

    expect(source).toContain("const CALENDAR_SHORTCUT_REFERENCE");
    expect(source).toContain('case "j":');
    expect(source).toContain('case "k":');
    expect(source).toContain('case "t":');
    expect(source).toContain('selectCalendarView("day")');
    expect(source).toContain('selectCalendarView("week")');
    expect(source).toContain('selectCalendarView("month")');
    expect(source).toContain("searchInputRef.current.focus()");
    expect(source).toContain("setShowCalendarShortcuts(true)");
    expect(source).toContain("<KeyboardShortcutsModal");
    expect(shortcutModal).toContain('"Calendar"');
  });

  it("keeps manual sorting exclusive to list view", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const styles = await Bun.file("src/components/SessionCardsView.css").text();

    expect(source).toContain('{viewMode === "list" && (');
    expect(source).toContain('viewMode === "calendar" ? "sessions-breadcrumb__actions--calendar"');
    expect(source).toContain('if (viewMode === "calendar") {');
    expect(styles).toContain(".sessions-breadcrumb__actions--calendar");
  });

  it("renders month, week, and day calendar layouts", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const styles = await Bun.file("src/components/SessionCardsView.css").text();

    expect(source).toContain("Array.from({ length: 42 }");
    expect(source).toContain('["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]');
    expect(source).toContain("calendarSessionsByDate.get(dateKey)");
    expect(source).toContain("session-calendar__week-timeline");
    expect(source).toContain('className="session-calendar__day-view"');
    expect(styles).toContain("grid-template-columns: repeat(7, minmax(96px, 1fr));");
    expect(styles).toContain("grid-template-columns: repeat(7, minmax(100px, 1fr));");
  });

  it("positions week and day meetings by start time and duration", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const styles = await Bun.file("src/components/SessionCardsView.css").text();

    expect(source).toContain("top: event.startMinute");
    expect(source).toContain("height: Math.max(18, event.endMinute - event.startMinute)");
    expect(source).toContain('renderTimelineEvent(item, "week")');
    expect(source).toContain('renderTimelineEvent(item, "day")');
    expect(styles).toContain("height: 1440px;");
    expect(styles).toContain("--session-calendar-range-header-height: 34px;");
    expect(styles).toContain("height: var(--session-calendar-range-header-height);");
  });

  it("color codes internal and external meetings in every calendar range", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const styles = await Bun.file("src/components/SessionCardsView.css").text();

    expect(source).toContain("getCalendarMeetingScope(session.meeting_class)");
    expect(source).toContain('className="session-calendar__legend-trigger"');
    expect(source).toContain('aria-label="Meeting color key"');
    expect(source).toContain('className="session-calendar__legend-tooltip"');
    expect(source).toContain("meetingScope === \"internal\" ? \"Internal\" : \"External\"");
    expect(styles).toContain("--session-calendar-external:");
    expect(styles).toContain("--session-calendar-internal:");
    expect(styles).toContain(".session-calendar__timeline-event.session-calendar__event--internal");
  });

  it("links to calendar settings and applies the weekend preference", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();
    const app = await Bun.file("src/App.tsx").text();
    const settings = await Bun.file(
      "src/components/settings/sections/CalendarSection.tsx",
    ).text();
    const preferences = await Bun.file(
      "src/utils/calendarViewPreferences.ts",
    ).text();

    expect(source).toContain('aria-label="Calendar settings"');
    expect(app).toContain('openSettingsWithAuth("calendar"');
    expect(settings).toContain("Show weekends");
    expect(settings).toContain("writeShowCalendarWeekends(nextValue)");
    expect(source).toContain("visibleCalendarDays.map");
    expect(source).toContain("visibleCalendarWeekDays.map");
    expect(preferences).toContain('"sessions-calendar-show-weekends"');
  });
});
