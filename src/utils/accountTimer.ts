import type { Session } from "../types";

export interface AccountTimerState {
  version: 3;
  months: Record<string, { totals: Record<string, number>; manual: Record<string, number> }>;
  totals: Record<string, number>;
  running: Record<string, number>;
  manual: Record<string, number>;
  includeMeetings: Record<string, boolean>;
}

export const emptyAccountTimer = (): AccountTimerState => ({
  version: 3, months: {}, totals: {}, running: {}, manual: {}, includeMeetings: {},
});

// Keep the original key so existing totals and running intervals migrate in place.
export function accountTimerStorageKey(email: string, workspaceId: string): string {
  return `ida:account-timer:v1:${encodeURIComponent(email.trim().toLowerCase())}:${encodeURIComponent(workspaceId)}`;
}

function numberMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid saved timer");
  const result: Record<string, number> = Object.create(null);
  for (const [id, number] of Object.entries(value)) {
    if (typeof number !== "number" || !Number.isFinite(number) || number < 0) throw new Error("Invalid saved time");
    result[id] = number;
  }
  return result;
}

export function parseAccountTimer(raw: string | null): AccountTimerState {
  if (!raw) return emptyAccountTimer();
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new Error("Invalid saved timer");
  const totals = numberMap(value.totals);
  if (value.version === 2 || value.version === 3) {
    const running = numberMap(value.running);
    const manual = numberMap(value.manual);
    if (!value.includeMeetings || typeof value.includeMeetings !== "object" || Array.isArray(value.includeMeetings)) throw new Error("Invalid meeting preference");
    const includeMeetings: Record<string, boolean> = Object.create(null);
    for (const [id, enabled] of Object.entries(value.includeMeetings)) {
      if (typeof enabled !== "boolean") throw new Error("Invalid meeting preference");
      includeMeetings[id] = enabled;
    }
    const months: AccountTimerState["months"] = Object.create(null);
    if (value.version === 3) {
      if (!value.months || typeof value.months !== "object" || Array.isArray(value.months)) throw new Error("Invalid saved months");
      for (const [month, entry] of Object.entries(value.months)) {
        accountMonthBounds(month);
        if (!entry || typeof entry !== "object") throw new Error("Invalid saved month");
        const bucket = entry as { totals: unknown; manual: unknown };
        months[month] = { totals: numberMap(bucket.totals), manual: numberMap(bucket.manual) };
      }
    }
    return { version: 3, months, totals, running, manual, includeMeetings };
  }
  if (value.version !== undefined) throw new Error("Unsupported saved timer");
  const running: Record<string, number> = Object.create(null);
  const active = value.active;
  if (active !== null) {
    if (!active || typeof active.accountId !== "string" || typeof active.startedAt !== "number" || !Number.isFinite(active.startedAt) || active.startedAt < 0) throw new Error("Invalid active timer");
    running[active.accountId] = active.startedAt;
  }
  return { ...emptyAccountTimer(), totals, running };
}

/** Calendar months use the device's local timezone, including DST boundaries. */
export function accountMonthKey(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function accountMonthBounds(month: string): { start: number; end: number } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number(month.slice(0, 4)) < 100) throw new Error("Invalid month");
  const [year, index] = month.split("-").map(Number);
  return { start: new Date(year, index - 1, 1).getTime(), end: new Date(year, index, 1).getTime() };
}

function intervalInMonth(start: number, end: number, month?: string): number {
  if (!month) return Math.max(0, end - start);
  const bounds = accountMonthBounds(month);
  return Math.max(0, Math.min(end, bounds.end) - Math.max(start, bounds.start));
}

export function accountElapsedMs(state: AccountTimerState, accountId: string, now: number, month?: string): number {
  const totals = month ? state.months[month]?.totals : state.totals;
  const saved = totals && Object.hasOwn(totals, accountId) ? totals[accountId] : 0;
  return saved + (Object.hasOwn(state.running, accountId) ? intervalInMonth(state.running[accountId], now, month) : 0);
}

export function accountManualMs(state: AccountTimerState, accountId: string, month?: string): number {
  const manual = month ? state.months[month]?.manual : state.manual;
  return manual && Object.hasOwn(manual, accountId) ? manual[accountId] : 0;
}

export function toggleAccountTimer(state: AccountTimerState, accountId: string, now: number): AccountTimerState {
  const running = { ...state.running };
  const totals = { ...state.totals };
  const months = { ...state.months };
  if (Object.hasOwn(running, accountId)) {
    totals[accountId] = accountElapsedMs(state, accountId, now);
    let cursor = running[accountId];
    while (cursor < now) {
      const month = accountMonthKey(cursor);
      const end = Math.min(now, accountMonthBounds(month).end);
      const bucket = months[month] ?? { totals: {}, manual: {} };
      const saved = Object.hasOwn(bucket.totals, accountId) ? bucket.totals[accountId] : 0;
      months[month] = { ...bucket, totals: { ...bucket.totals, [accountId]: saved + end - cursor } };
      cursor = end;
    }
    delete running[accountId];
  } else running[accountId] = now;
  return { ...state, totals, running, months };
}

export function manualDurationMs(hours: string, minutes: string): number {
  if (![hours, minutes].every(value => value === "" || /^\d+$/.test(value))) throw new Error("Enter whole hours and minutes.");
  const h = Number(hours), m = Number(minutes);
  if (m > 59) throw new Error("Minutes must be between 0 and 59.");
  const duration = (h * 60 + m) * 60000;
  if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error("Enter a positive duration.");
  return duration;
}

export function timerDurationMs(hours: string, minutes: string, seconds: string): number {
  if (![hours, minutes, seconds].every(value => value === "" || /^\d+$/.test(value))) throw new Error("Enter whole hours, minutes and seconds.");
  if (Number(minutes) > 59 || Number(seconds) > 59) throw new Error("Minutes and seconds must be between 0 and 59.");
  const duration = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
  if (!Number.isSafeInteger(duration) || duration < 0) throw new Error("Enter a valid duration.");
  return duration;
}

/** Replace a paused month's timer value, preserving other months and time sources. */
export function setAccountTimerTime(state: AccountTimerState, accountId: string, duration: number, month: string): AccountTimerState {
  if (Object.hasOwn(state.running, accountId)) throw new Error("Pause the timer before editing its time.");
  accountMonthBounds(month);
  if (!Number.isSafeInteger(duration) || duration < 0) throw new Error("Enter a valid duration.");
  const bucket = state.months[month] ?? { totals: {}, manual: {} };
  const previous = accountElapsedMs(state, accountId, 0, month);
  const total = accountElapsedMs(state, accountId, 0) + duration - previous;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("Enter a valid duration.");
  return {
    ...state, totals: { ...state.totals, [accountId]: total },
    months: { ...state.months, [month]: { ...bucket, totals: { ...bucket.totals, [accountId]: duration } } },
  };
}

export function addManualAccountTime(state: AccountTimerState, accountId: string, duration: number, month = accountMonthKey(Date.now())): AccountTimerState {
  const total = (Object.hasOwn(state.manual, accountId) ? state.manual[accountId] : 0) + duration;
  if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isSafeInteger(total)) throw new Error("Enter a valid positive duration.");
  accountMonthBounds(month);
  const bucket = state.months[month] ?? { totals: {}, manual: {} };
  return {
    ...state, manual: { ...state.manual, [accountId]: total },
    months: { ...state.months, [month]: { ...bucket, manual: { ...bucket.manual, [accountId]: accountManualMs(state, accountId, month) + duration } } },
  };
}

/** Recorded seconds take precedence over completed calendar duration; never estimate missing time. */
export function accountMeetingTime(sessions: readonly Session[], now: number, month?: string): { milliseconds: number; count: number } {
  // Join aliases first: a local/cloud duplicate may have its calendar link on only one copy.
  const parents = new Map<string, string>();
  const root = (key: string): string => {
    const parent = parents.get(key);
    if (!parent || parent === key) return key;
    const resolved = root(parent);
    parents.set(key, resolved);
    return resolved;
  };
  const identities = (session: Session) => [
    `session:${session.id}`,
    ...(session.cloud_id ? [`session:${session.cloud_id}`] : []),
    ...(session.calendar_event_id?.trim() ? [`event:${session.calendar_event_id.trim()}`] : []),
  ];
  for (const session of sessions) {
    const ids = identities(session);
    for (const id of ids.slice(1)) parents.set(root(id), root(ids[0]));
  }
  const meetings = new Map<string, { recorded: number; scheduled: number; recordedStart: number; scheduledStart: number; excluded: boolean }>();
  for (const session of sessions) {
    const key = root(identities(session)[0]);
    const previous = meetings.get(key) ?? { recorded: 0, scheduled: 0, recordedStart: 0, scheduledStart: 0, excluded: false };
    const status = session.calendar_event_status?.trim().toLowerCase();
    previous.excluded ||= ["cancelled", "canceled", "deleted", "declined"].includes(status ?? "");
    const start = session.calendar_event_start ? Date.parse(session.calendar_event_start) : NaN;
    const end = session.calendar_event_end ? Date.parse(session.calendar_event_end) : NaN;
    const recorded = session.total_duration;
    const recordedInPast = Number.isFinite(session.created_at) && session.created_at * 1000 <= now && (!Number.isFinite(start) || start <= now);
    const calendarCompleted = Number.isFinite(start) && Number.isFinite(end) && end > start && end <= now;
    if (recordedInPast && typeof recorded === "number" && Number.isFinite(recorded) && recorded > 0) {
      if (recorded * 1000 > previous.recorded) {
        previous.recorded = recorded * 1000;
        previous.recordedStart = session.created_at * 1000;
      }
    }
    // Date-only calendar entries represent all-day events, not measured meeting time.
    if (calendarCompleted && session.calendar_event_start?.includes("T") && session.calendar_event_end?.includes("T")) {
      if (end - start > previous.scheduled) {
        previous.scheduled = end - start;
        previous.scheduledStart = start;
      }
    }
    meetings.set(key, previous);
  }
  let milliseconds = 0, count = 0;
  for (const meeting of meetings.values()) {
    const start = meeting.recorded ? meeting.recordedStart : meeting.scheduledStart;
    const fullDuration = meeting.recorded || meeting.scheduled;
    const duration = meeting.excluded ? 0 : intervalInMonth(start, start + fullDuration, month);
    if (duration > 0) { milliseconds += duration; count++; }
  }
  return { milliseconds, count };
}

export function formatAccountTime(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours > 0 ? `${hours}:` : ""}${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
