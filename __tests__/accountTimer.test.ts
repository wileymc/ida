import { describe, expect, it } from "bun:test";
import {
  accountElapsedMs, accountManualMs, accountMeetingTime, accountMonthKey, accountMonthBounds, accountTimerStorageKey, addManualAccountTime, emptyAccountTimer, manualDurationMs,
  formatAccountTime, parseAccountTimer, setAccountTimerTime, timerDurationMs, toggleAccountTimer,
} from "../src/utils/accountTimer";

describe("account time tracking", () => {
  it("aggregates repeated sessions without counting paused time", () => {
    let state = toggleAccountTimer(emptyAccountTimer(), "a", 1000);
    expect(accountElapsedMs(state, "a", 6500)).toBe(5500);
    state = toggleAccountTimer(state, "a", 6500);
    expect(accountElapsedMs(state, "a", 20000)).toBe(5500);
    state = toggleAccountTimer(state, "a", 20000);
    state = toggleAccountTimer(state, "a", 25000);
    expect(state.running).toEqual({});
    expect(accountElapsedMs(state, "a", 90000)).toBe(10500);
  });

  it("keeps accounts running independently after reopening and pausing another", () => {
    const started = toggleAccountTimer(emptyAccountTimer(), "a", 1000);
    const restored = parseAccountTimer(JSON.stringify(started));
    const switched = toggleAccountTimer(restored, "b", 11000);
    expect(accountElapsedMs(switched, "a", 31000)).toBe(30000);
    expect(accountElapsedMs(switched, "b", 31000)).toBe(20000);
    const paused = toggleAccountTimer(switched, "a", 31000);
    expect(accountElapsedMs(paused, "b", 40000)).toBe(29000);
    expect(accountElapsedMs(paused, "a", 40000)).toBe(30000);
  });

  it("migrates legacy totals and the running interval without losing time", () => {
    const migrated = parseAccountTimer(JSON.stringify({ totals: { a: 1234 }, active: { accountId: "a", startedAt: 1000 } }));
    expect(accountElapsedMs(migrated, "a", 6000)).toBe(6234);
    expect(migrated.manual).toEqual({});
    expect(migrated.includeMeetings).toEqual({});
    expect(parseAccountTimer(JSON.stringify(migrated))).toEqual(migrated);
  });

  it("adds validated manual time without changing the running interval", () => {
    const state = toggleAccountTimer(emptyAccountTimer(), "a", 1000);
    const added = addManualAccountTime(state, "a", manualDurationMs("1", "30"));
    expect(added.manual.a).toBe(5400000);
    expect(added.running).toEqual(state.running);
    expect(addManualAccountTime(added, "a", 60000).manual.a).toBe(5460000);
    for (const [h, m] of [["", ""], ["-1", "0"], ["1.5", "0"], ["0", "60"], ["NaN", "1"], ["1e2", "0"], ["999999999999999", "0"]]) {
      expect(() => manualDurationMs(h, m)).toThrow();
    }
    expect(manualDurationMs("", "15")).toBe(900000);
    expect(() => addManualAccountTime(state, "a", -100)).toThrow();
    expect(parseAccountTimer(JSON.stringify({ ...added, includeMeetings: { a: true } })).includeMeetings.a).toBe(true);
  });

  it("isolates profiles and workspaces and normalizes email", () => {
    const key = accountTimerStorageKey(" ME@example.com ", "workspace/a");
    expect(key).toBe(accountTimerStorageKey("me@example.com", "workspace/a"));
    expect(key).not.toBe(accountTimerStorageKey("other@example.com", "workspace/a"));
    expect(key).not.toBe(accountTimerStorageKey("me@example.com", "workspace/b"));
  });

  it("rejects corrupted storage instead of silently overwriting totals", () => {
    expect(parseAccountTimer(null)).toEqual(emptyAccountTimer());
    for (const raw of ["{", "null", '{"totals":[]}',
      '{"totals":{"a":-1},"active":null}',
      '{"totals":{},"active":{"accountId":"a","startedAt":"bad"}}']) {
      expect(() => parseAccountTimer(raw)).toThrow();
    }
  });

  it("handles clock rollback and displays cumulative hours without wrapping", () => {
    const started = toggleAccountTimer(emptyAccountTimer(), "a", 5000);
    expect(accountElapsedMs(started, "a", 1000)).toBe(0);
    expect(formatAccountTime(0)).toBe("00:00");
    expect(formatAccountTime(59999)).toBe("00:59");
    expect(formatAccountTime(3661000)).toBe("1:01:01");
    expect(formatAccountTime(90061000)).toBe("25:01:01");
  });
});

// Account sessions can contain both local/cloud copies or multiple links to one event.
import type { Session } from "../src/types";
const now = Date.parse("2026-11-02T18:00:00Z");
const meeting = (overrides: Partial<Session> = {}): Session => ({
  id: "s1", created_at: now / 1000 - 86400, ended_at: null, total_duration: null,
  calendar_event_id: "e1", calendar_event_start: "2026-11-01T10:00:00Z", calendar_event_end: "2026-11-01T11:00:00Z",
  ...overrides,
} as Session);

describe("meeting time", () => {
  it("prefers recorded duration and deduplicates events regardless of input order", () => {
    const entries = [meeting(), meeting({ id: "s2", total_duration: 1800 }), meeting({ id: "s3", total_duration: 900 })];
    expect(accountMeetingTime(entries, now)).toEqual({ milliseconds: 1800000, count: 1 });
    expect(accountMeetingTime(entries.reverse(), now)).toEqual({ milliseconds: 1800000, count: 1 });
  });
  it("adds distinct recorded sessions and completed calendar durations, deduplicating cloud copies", () => {
    expect(accountMeetingTime([
      meeting(),
      meeting({ id: "s2", cloud_id: "cloud", calendar_event_id: null, calendar_event_start: null, calendar_event_end: null, total_duration: 600 }),
      meeting({ id: "s3", cloud_id: "cloud", calendar_event_id: null, calendar_event_start: null, calendar_event_end: null, total_duration: 600 }),
    ], now)).toEqual({ milliseconds: 4200000, count: 2 });
  });
  it("skips future, cancelled, declined, deleted, all-day and invalid/missing durations", () => {
    const invalid = [
      { calendar_event_start: "2026-11-03T10:00:00Z", calendar_event_end: "2026-11-03T11:00:00Z", total_duration: 3600 },
      { calendar_event_status: "cancelled" }, { calendar_event_status: "declined" }, { calendar_event_status: "deleted" },
      { calendar_event_start: "2026-11-01", calendar_event_end: "2026-11-02" },
      { calendar_event_end: "2026-11-01T09:00:00Z" },
      { calendar_event_end: null, total_duration: -1 },
      { calendar_event_start: "invalid", calendar_event_end: "invalid", total_duration: NaN },
    ].map((entry, i) => meeting({ ...entry, calendar_event_id: `e${i}` }));
    expect(accountMeetingTime(invalid, now)).toEqual({ milliseconds: 0, count: 0 });
  });
  it("joins local/cloud aliases even when only one copy has a calendar link", () => {
    expect(accountMeetingTime([
      meeting({ id: "local", cloud_id: "remote", total_duration: 1200 }),
      meeting({ id: "remote", calendar_event_id: null, calendar_event_start: null, calendar_event_end: null, total_duration: 1200 }),
    ], now)).toEqual({ milliseconds: 1200000, count: 1 });
  });
  it("counts an event once and excludes it if a duplicate marks it cancelled", () => {
    expect(accountMeetingTime([meeting(), meeting({ calendar_event_status: "canceled" })], now)).toEqual({ milliseconds: 0, count: 0 });
  });
});


describe("monthly account time", () => {
  const start = new Date(2026, 9, 31, 23, 30).getTime();
  const end = new Date(2026, 10, 1, 0, 30).getTime();
  it("corrects paused timer time without changing other months, accounts or time sources", () => {
    let state = toggleAccountTimer(toggleAccountTimer(emptyAccountTimer(), "a", start), "a", end);
    state = addManualAccountTime(state, "a", 60000, "2026-11");
    state = { ...state, includeMeetings: { a: true }, running: { b: end } };
    const corrected = setAccountTimerTime(state, "a", timerDurationMs("0", "5", "15"), "2026-11");
    expect(accountElapsedMs(corrected, "a", end, "2026-11")).toBe(315000);
    expect(accountElapsedMs(corrected, "a", end, "2026-10")).toBe(1800000);
    expect(accountElapsedMs(corrected, "a", end)).toBe(2115000);
    expect(corrected.manual).toEqual(state.manual);
    expect(corrected.includeMeetings).toEqual(state.includeMeetings);
    expect(corrected.running).toEqual(state.running);
    expect(state.months["2026-11"].totals.a).toBe(1800000);
    const cleared = setAccountTimerTime(corrected, "a", 0, "2026-11");
    expect(accountElapsedMs(cleared, "a", end)).toBe(1800000);
    expect(parseAccountTimer(JSON.stringify(cleared))).toEqual(cleared);
    expect(setAccountTimerTime(cleared, "a", 3600000, "2026-11").totals.a).toBe(5400000);
    expect(() => setAccountTimerTime(state, "b", 0, "2026-11")).toThrow("Pause");
    for (const duration of [-1, NaN, Infinity, 0.5]) expect(() => setAccountTimerTime(state, "a", duration, "2026-11")).toThrow();
    for (const values of [["-1", "0", "0"], ["0", "60", "0"], ["0", "0", "60"], ["1.5", "0", "0"]]) {
      expect(() => timerDurationMs(values[0], values[1], values[2])).toThrow();
    }
    expect(timerDurationMs("", "", "")).toBe(0);
  });
  it("splits a running interval across months before and after pause and reload", () => {
    let state = toggleAccountTimer(emptyAccountTimer(), "a", start);
    expect(accountElapsedMs(state, "a", end, "2026-10")).toBe(1800000);
    expect(accountElapsedMs(state, "a", end, "2026-11")).toBe(1800000);
    expect(accountElapsedMs(state, "a", end, "2026-12")).toBe(0);
    state = parseAccountTimer(JSON.stringify(toggleAccountTimer(state, "a", end)));
    expect(accountElapsedMs(state, "a", end, "2026-10")).toBe(1800000);
    expect(accountElapsedMs(state, "a", end, "2026-11")).toBe(1800000);
    expect(accountElapsedMs(state, "a", end)).toBe(3600000);
  });
  it("allocates long intervals using local calendar boundaries including DST", () => {
    const first = new Date(2026, 9, 15).getTime(), last = new Date(2026, 11, 15).getTime();
    const state = toggleAccountTimer(toggleAccountTimer(emptyAccountTimer(), "a", first), "a", last);
    const november = accountMonthBounds("2026-11");
    expect(accountElapsedMs(state, "a", last, "2026-11")).toBe(november.end - november.start);
    expect(Object.values(state.months).reduce((sum, bucket) => sum + bucket.totals.a, 0)).toBe(last - first);
    expect(accountMonthKey(new Date(2026, 0, 1).getTime())).toBe("2026-01");
  });
  it("preserves undated v2 totals without assigning them to an arbitrary month", () => {
    const state = parseAccountTimer(JSON.stringify({ version: 2, totals: { a: 60000 }, running: {}, manual: { a: 120000 }, includeMeetings: { a: true } }));
    expect(accountElapsedMs(state, "a", end)).toBe(60000);
    expect(accountElapsedMs(state, "a", end, "2026-11")).toBe(0);
    expect(accountManualMs(state, "a")).toBe(120000);
    expect(accountManualMs(state, "a", "2026-11")).toBe(0);
    expect(state.includeMeetings.a).toBe(true);
    expect(parseAccountTimer(JSON.stringify(state))).toEqual(state);
  });
  it("assigns manual time to the selected month while retaining lifetime totals", () => {
    let state = addManualAccountTime(emptyAccountTimer(), "a", 3600000, "2026-10");
    state = addManualAccountTime(state, "a", 1800000, "2026-11");
    expect(accountManualMs(state, "a", "2026-10")).toBe(3600000);
    expect(accountManualMs(state, "a", "2026-11")).toBe(1800000);
    expect(accountManualMs(state, "a")).toBe(5400000);
    expect(() => addManualAccountTime(state, "a", 60000, "2026-13")).toThrow();
    expect(() => parseAccountTimer(JSON.stringify({ ...state, months: { bad: { totals: {}, manual: {} } } }))).toThrow();
  });
  it("splits deduplicated recorded and calendar meeting durations at month boundaries", () => {
    const recorded = meeting({ created_at: start / 1000, total_duration: 3600, calendar_event_start: new Date(start).toISOString(), calendar_event_end: new Date(end).toISOString() });
    for (const entry of [recorded, { ...recorded, total_duration: null }]) {
      for (const month of ["2026-10", "2026-11"]) {
        expect(accountMeetingTime([entry, { ...entry, id: "duplicate" }], end + 3600000, month)).toEqual({ milliseconds: 1800000, count: 1 });
      }
      expect(accountMeetingTime([entry], end + 3600000, "2026-12")).toEqual({ milliseconds: 0, count: 0 });
    }
  });
});
