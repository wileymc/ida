import { describe, expect, it } from "bun:test";

const sessionCardsViewSrc = await Bun.file(
  "src/components/SessionCardsView.tsx",
).text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();

describe("meetings list count pill", () => {
  it("shows the filtered count relative to the full meeting scope", () => {
    expect(sessionCardsViewSrc).toContain(
      "`${totalSessionCount} of ${unfilteredSessionCount} meetings`",
    );
    expect(sessionCardsViewSrc).toContain("{meetingCountLabel}");
    expect(sessionCardsViewSrc).not.toContain(': "All"}\n          </span>');
  });

  it("shows the number of meetings rendered in the active calendar range", () => {
    expect(sessionCardsViewSrc).toContain("const calendarVisibleMeetingCount = useMemo");
    expect(sessionCardsViewSrc).toContain('calendarViewMode === "month"');
    expect(sessionCardsViewSrc).toContain('? visibleCalendarDays');
    expect(sessionCardsViewSrc).toContain('? visibleCalendarWeekDays');
    expect(sessionCardsViewSrc).toContain('viewMode === "calendar"');
    expect(sessionCardsViewSrc).toContain(
      '`${calendarVisibleMeetingCount} ${calendarVisibleMeetingCount === 1 ? "meeting" : "meetings"}`',
    );
  });

  it("returns unfiltered and time-filtered totals from both runtimes", () => {
    expect(browserPlatformSrc).toContain("unfiltered_count: unfilteredCount");
    expect(browserPlatformSrc).toContain('timeFilter === "upcoming"');
    expect(tauriSessionsSrc).toContain("pub unfiltered_count: i64");
    expect(tauriSessionsSrc).toContain('matches!(filter, "upcoming" | "past")');
  });
});
