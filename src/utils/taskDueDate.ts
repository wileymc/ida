const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const NEXT_MEETING_DUE_DATE_SUFFIX = "|next_meeting";

export interface ParsedTaskDueDate {
  isoDate: string | null;
  isNextMeeting: boolean;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00`);
  return !Number.isNaN(parsed.getTime());
}

function toLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function parseTaskDueDate(value: string | null | undefined): ParsedTaskDueDate {
  if (!value) {
    return { isoDate: null, isNextMeeting: false };
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return { isoDate: null, isNextMeeting: false };
  }

  const isNextMeeting = trimmed.endsWith(NEXT_MEETING_DUE_DATE_SUFFIX);
  const candidate = isNextMeeting
    ? trimmed.slice(0, -NEXT_MEETING_DUE_DATE_SUFFIX.length)
    : trimmed;

  if (!isValidIsoDate(candidate)) {
    return { isoDate: null, isNextMeeting: false };
  }

  return {
    isoDate: candidate,
    isNextMeeting,
  };
}

export function toNextMeetingTaskDueDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate;
  return `${isoDate}${NEXT_MEETING_DUE_DATE_SUFFIX}`;
}

export function hasTaskDueDate(value: string | null | undefined): boolean {
  return parseTaskDueDate(value).isoDate !== null;
}

export function formatTaskDueDate(value: string | null | undefined): string {
  if (!value) return "No due date";
  const parsed = parseTaskDueDate(value);
  if (!parsed.isoDate) return value;

  const date = new Date(`${parsed.isoDate}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;

  const formatted = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  return parsed.isNextMeeting ? `Next meeting: ${formatted}` : formatted;
}

/** Task-row date; next-meeting context is rendered as an icon in the row. */
export function formatTaskDueDateCompact(value: string | null | undefined): string {
  const parsed = parseTaskDueDate(value);
  if (!parsed.isoDate) return "No due date";

  return formatTaskDueDate(parsed.isoDate);
}

export function taskDueDateSortKey(value: string | null | undefined, fallback: string): string {
  const parsed = parseTaskDueDate(value);
  return parsed.isoDate ?? fallback;
}

export function getTodayIsoDateLocal(now: Date = new Date()): string {
  return toLocalIsoDate(now);
}

export function isTaskDueDateToday(
  value: string | null | undefined,
  todayIsoDate: string,
): boolean {
  const parsed = parseTaskDueDate(value);
  return parsed.isoDate === todayIsoDate;
}

export function isTaskDueDateBefore(
  value: string | null | undefined,
  isoDate: string,
): boolean {
  const parsed = parseTaskDueDate(value);
  return parsed.isoDate !== null && parsed.isoDate < isoDate;
}

export function toLocalIsoDateFromUnixSeconds(
  unixSeconds: number | null | undefined,
): string | null {
  if (unixSeconds == null) return null;
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return toLocalIsoDate(date);
}
