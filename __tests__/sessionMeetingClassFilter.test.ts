import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();
const sessionCardsViewSrc = await Bun.file("src/components/SessionCardsView.tsx").text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();

describe("session meeting class filters", () => {
  it("offers external, internal, and partner filters in the sessions menu", () => {
    expect(sessionCardsViewSrc).toContain(
      'type SessionMeetingClassFilterOption = "external" | "internal" | "partner"',
    );
    expect(sessionCardsViewSrc).toContain("SESSION_MEETING_CLASS_FILTER_OPTIONS.map");
    expect(sessionCardsViewSrc).toContain(
      "SESSION_MEETING_CLASS_FILTER_LABELS[option]",
    );
    expect(sessionCardsViewSrc).toContain(
      "isSessionMeetingClassFilterOption(filterOption)",
    );
  });

  it("applies saved meeting class filters before pagination and keyboard navigation", () => {
    expect(browserPlatformSrc).toContain(
      "isBrowserSessionMeetingClassFilterOption(filterOption)",
    );
    expect(browserPlatformSrc).toContain("session.meeting_class ?? \"\"");
    expect(tauriSessionsSrc).toContain(
      'matches!(filter, "internal" | "partner" | "external")',
    );
    expect(appSrc).toContain("isSessionMeetingClassFilterOption(filterOption)");
    expect(appSrc).toContain("session.meeting_class === filterOption");
  });
});
