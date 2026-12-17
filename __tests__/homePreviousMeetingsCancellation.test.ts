import { describe, expect, it } from "bun:test";

const homePageSrc = await Bun.file("src/components/HomePage.tsx").text();

describe("home previous meetings cancellation filtering", () => {
  it("treats unavailable calendar sessions as non-previous without dropping owner-declined RSVPs", () => {
    const inactiveStart = homePageSrc.indexOf("function isSessionCancelled");
    const inactiveEnd = homePageSrc.indexOf("function isSessionHappeningNow", inactiveStart);
    const inactiveHelper = homePageSrc.slice(inactiveStart, inactiveEnd);
    const helperStart = homePageSrc.indexOf("function isSessionPrevious");
    const helperEnd = homePageSrc.indexOf("function getSessionEndMs", helperStart);
    const helper = homePageSrc.slice(helperStart, helperEnd);

    expect(inactiveHelper).toContain('status === "cancelled"');
    expect(inactiveHelper).toContain('status === "canceled"');
    expect(inactiveHelper).toContain('status === "deleted"');
    expect(inactiveHelper).not.toContain('status === "declined"');
    expect(helper).toContain("if (isSessionCancelled(session))");
    expect(helper).toContain("return false");
    expect(helper).toContain("getSessionDate(session) < nowSeconds");
  });

  it("uses the same non-cancelled previous-session predicate for pagination and buckets", () => {
    const queryStart = homePageSrc.indexOf(
      'queryKey: [\n      "home",\n      "sessions",',
    );
    const queryEnd = homePageSrc.indexOf("staleTime: 20 * 1000", queryStart);
    const sessionsQuery = homePageSrc.slice(queryStart, queryEnd);
    const bucketsStart = homePageSrc.indexOf("const previousSessions = useMemo");
    const bucketsEnd = homePageSrc.indexOf("const sessionBuckets = useMemo", bucketsStart);
    const previousBuckets = homePageSrc.slice(bucketsStart, bucketsEnd);

    expect(sessionsQuery).toContain("isSessionPrevious(session, nowSeconds)");
    expect(sessionsQuery).toContain("isSessionVisibleInComingUp(session, nowSeconds)");
    expect(previousBuckets).toContain("isSessionPrevious(session, nowSeconds)");
  });

  it("hides owner-declined sessions from Coming up without treating them as cancelled", () => {
    const cancelledStart = homePageSrc.indexOf("function isSessionCancelled");
    const cancelledEnd = homePageSrc.indexOf("function isSessionDeclined", cancelledStart);
    const cancelledHelper = homePageSrc.slice(cancelledStart, cancelledEnd);
    const declinedStart = homePageSrc.indexOf("function isSessionDeclined");
    const declinedEnd = homePageSrc.indexOf("function isSessionHappeningNow", declinedStart);
    const declinedHelper = homePageSrc.slice(declinedStart, declinedEnd);
    const visibleStart = homePageSrc.indexOf("function isSessionVisibleInComingUp");
    const visibleEnd = homePageSrc.indexOf("function isSessionPrevious", visibleStart);
    const visibleHelper = homePageSrc.slice(visibleStart, visibleEnd);
    const queryStart = homePageSrc.indexOf(
      'queryKey: [\n      "home",\n      "sessions",',
    );
    const queryEnd = homePageSrc.indexOf("staleTime: 20 * 1000", queryStart);
    const sessionsQuery = homePageSrc.slice(queryStart, queryEnd);
    const upcomingStart = homePageSrc.indexOf("const upcomingSessions = useMemo");
    const upcomingEnd = homePageSrc.indexOf("const comingUpGroups = useMemo", upcomingStart);
    const upcomingBucket = homePageSrc.slice(upcomingStart, upcomingEnd);

    expect(cancelledHelper).not.toContain('status === "declined"');
    expect(declinedHelper).toContain('=== "declined"');
    expect(visibleHelper).toContain("!isSessionDeclined(session)");
    expect(visibleHelper).toContain("isSessionUpcomingOrOngoing(session, nowSeconds)");
    expect(sessionsQuery).toContain("isSessionVisibleInComingUp(session, nowSeconds)");
    expect(upcomingBucket).toContain("isSessionVisibleInComingUp(session, nowSeconds)");
  });

  it("keeps home sessions owner-scoped so teammate calendar links stay out of Coming up", () => {
    const helperStart = homePageSrc.indexOf("function shouldIncludeHomeSession");
    const helperEnd = homePageSrc.indexOf("function getSessionMeetingClassBadge", helperStart);
    const helper = homePageSrc.slice(helperStart, helperEnd);
    const queryStart = homePageSrc.indexOf(
      'queryKey: [\n      "home",\n      "sessions",',
    );
    const queryEnd = homePageSrc.indexOf("staleTime: 20 * 1000", queryStart);
    const sessionsQuery = homePageSrc.slice(queryStart, queryEnd);

    expect(helper).toContain("ownerEmail === currentUserEmail");
    expect(helper).toContain("!session.calendar_event_id?.trim()");
    expect(sessionsQuery).toContain("currentUserEmail ?? \"anonymous\"");
    expect(sessionsQuery).toContain("includeShared: false");
    expect(sessionsQuery).toContain("shouldIncludeHomeSession(session, currentUserEmail)");
    expect(sessionsQuery).not.toContain("includeShared: true");
  });
});
