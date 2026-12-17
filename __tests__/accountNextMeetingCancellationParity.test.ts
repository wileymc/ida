import { describe, expect, it } from "bun:test";
import { compareAccountsByNextMeeting } from "../src/utils/accountSort";

const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const accountCardsViewSrc = await Bun.file("src/components/AccountCardsView.tsx").text();
const sessionCardsViewSrc = await Bun.file("src/components/SessionCardsView.tsx").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();
const serverOAuthSrc = await Bun.file("server/src/oauth.rs").text();

describe("account next meeting cancellation parity", () => {
  it("excludes unavailable calendar events without treating owner-declined RSVPs as canceled", () => {
    const helperStart = browserPlatformSrc.indexOf(
      "const isCancelledCalendarStatus =",
    );
    const helperEnd = browserPlatformSrc.indexOf(
      "let lastSessionAt",
      helperStart,
    );
    const helper = browserPlatformSrc.slice(helperStart, helperEnd);

    expect(helper).toContain('normalized === "cancelled"');
    expect(helper).toContain('normalized === "canceled"');
    expect(helper).toContain('normalized === "deleted"');
    expect(helper).not.toContain('normalized === "declined"');

    expect(tauriSessionsSrc).toContain("NOT IN ('cancelled', 'canceled', 'deleted')");
    expect(tauriSessionsSrc).not.toContain(
      "NOT IN ('cancelled', 'canceled', 'declined', 'deleted')",
    );
  });

  it("treats next meetings as active only when the meeting has not ended", () => {
    expect(browserPlatformSrc).toContain("const nextWindowEndSeconds =");
    expect(browserPlatformSrc).toContain("calendarEndSeconds ?? calendarStartSeconds + 3600");
    expect(browserPlatformSrc).toContain("if (nextWindowEndSeconds <= nowSeconds)");

    expect(tauriSessionsSrc).toContain("COALESCE(");
    expect(tauriSessionsSrc).toContain("CAST(strftime('%s', s.calendar_event_start) AS INTEGER) + 3600");
    expect(tauriSessionsSrc).toContain(") > CAST(strftime('%s', 'now') AS INTEGER)");
  });

  it("includes hidden invitations during server sync so declined RSVPs can update sessions", () => {
    const syncFetchStart = serverOAuthSrc.indexOf("async fn fetch_calendar_events(");
    const syncFetchEnd = serverOAuthSrc.indexOf("async fn fetch_calendar_event(", syncFetchStart);
    const syncFetch = serverOAuthSrc.slice(syncFetchStart, syncFetchEnd);

    expect(syncFetch).toContain('.append_pair("showHiddenInvitations", "true")');
  });

  it("keeps declined RSVP status available while sorting account rows by the displayed meeting date", () => {
    expect(browserPlatformSrc).toContain("next_session_status: nextSessionStatus");
    expect(tauriSessionsSrc).toContain("next_session_status");
    expect(tauriSessionsSrc).toContain("= 'declined' THEN 1 ELSE 0 END");

    expect(accountCardsViewSrc).toContain("compareAccountsByNextMeeting(a, b, sortDirection)");
    expect(sessionCardsViewSrc).toContain("function isSessionDeclined");
    expect(sessionCardsViewSrc).toContain('label: "Declined"');
  });

  it("orders dated accounts before empty dates even when the middle meeting is declined", () => {
    const accounts = [
      { account: { name: "Later" }, next_session_at: 300, next_session_status: null },
      { account: { name: "No meeting" }, next_session_at: null, next_session_status: null },
      { account: { name: "Declined" }, next_session_at: 200, next_session_status: "declined" },
      { account: { name: "Sooner" }, next_session_at: 100, next_session_status: null },
    ];

    expect([...accounts].sort((a, b) => compareAccountsByNextMeeting(a, b, "asc"))
      .map((summary) => summary.account.name)).toEqual([
      "Sooner", "Declined", "Later", "No meeting",
    ]);
    expect([...accounts].sort((a, b) => compareAccountsByNextMeeting(a, b, "desc"))
      .map((summary) => summary.account.name)).toEqual([
      "Later", "Declined", "Sooner", "No meeting",
    ]);
  });
});
