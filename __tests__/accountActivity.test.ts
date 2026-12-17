import { describe, expect, it } from "bun:test";
import { isAccountCold } from "../src/utils/accountActivity";

const meetingMs = Date.parse("2026-09-22T16:30:00Z");
const meetingAt = meetingMs / 1000;
const dayMs = 24 * 60 * 60 * 1000;

describe("account activity", () => {
  it("keeps a new account active as its first meeting starts and runs", () => {
    // The same cached summary is rendered before, at, and after the start.
    for (const elapsedMs of [-1, 0, 1, 30 * 60 * 1000, 2 * 60 * 60 * 1000]) {
      expect(isAccountCold(null, meetingAt, meetingMs + elapsedMs)).toBe(false);
    }
  });

  it("counts an ongoing meeting even when the previous meeting is old", () => {
    const oldMeetingAt = meetingAt - (30 * dayMs) / 1000;
    expect(isAccountCold(oldMeetingAt, meetingAt, meetingMs + 1)).toBe(false);
  });

  it("preserves activity when a meeting moves from next to last in refreshed data", () => {
    const nowMs = meetingMs + dayMs;
    expect(isAccountCold(null, meetingAt, nowMs)).toBe(false);
    expect(isAccountCold(meetingAt, null, nowMs)).toBe(false);
  });

  it("expires cached meeting activity at the seven-day threshold", () => {
    for (const [last, next] of [[null, meetingAt], [meetingAt, null]]) {
      expect(isAccountCold(last, next, meetingMs + 7 * dayMs - 1)).toBe(false);
      expect(isAccountCold(last, next, meetingMs + 7 * dayMs)).toBe(true);
    }
  });

  it("uses newer past activity when an older next-meeting value is cached", () => {
    const oldMeetingAt = meetingAt - (30 * dayMs) / 1000;
    expect(isAccountCold(meetingAt, oldMeetingAt, meetingMs + dayMs)).toBe(false);
  });

  it("keeps accounts with future meetings active and accounts without meetings cold", () => {
    expect(isAccountCold(null, meetingAt, meetingMs - 30 * dayMs)).toBe(false);
    expect(isAccountCold(null, null, meetingMs)).toBe(true);
  });
});
