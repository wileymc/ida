export type NextMeetingTimeDisplay = {
  primary: string;
  secondary: string;
  hasNextMeeting: boolean;
};

export function formatNextMeetingTime(
  timestamp: number | null,
): NextMeetingTimeDisplay {
  if (!timestamp) {
    return { primary: "No upcoming meetings", secondary: "", hasNextMeeting: false };
  }

  const date = new Date(timestamp * 1000);
  const now = new Date();

  const hours = date.getHours();
  const minutes = date.getMinutes();
  const ampm = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 || 12;
  const timeStr =
    minutes === 0
      ? `${hour12}${ampm}`
      : `${hour12}:${minutes.toString().padStart(2, "0")}${ampm}`;

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const meetingDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round(
    (meetingDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24),
  );

  let primary: string;
  if (diffDays === 0) {
    primary = "Today";
  } else if (diffDays === 1) {
    primary = "Tomorrow";
  } else if (diffDays > 1 && diffDays < 7) {
    primary = date.toLocaleDateString("en-US", { weekday: "long" });
  } else {
    primary = date.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  }

  return { primary, secondary: timeStr, hasNextMeeting: true };
}

export function formatCalendarSlot(start?: string | null, end?: string | null): string | null {
  if (!start) return null;
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return null;
  const from = formatNextMeetingTime(startMs / 1000);
  const label = `${from.primary}, ${from.secondary}`;
  const endMs = end ? Date.parse(end) : NaN;
  if (!Number.isFinite(endMs) || endMs <= startMs) return label;
  const to = formatNextMeetingTime(endMs / 1000);
  const sameDay = new Date(startMs).toDateString() === new Date(endMs).toDateString();
  return sameDay ? `${label}–${to.secondary}` : `${label} – ${to.primary}, ${to.secondary}`;
}
