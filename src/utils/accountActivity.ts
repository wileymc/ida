const COLD_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export function isAccountCold(
  lastSessionAt: number | null,
  nextSessionAt: number | null,
  nowMs = Date.now(),
): boolean {
  // Upcoming summaries include ongoing meetings and may remain cached after
  // the start time. That meeting still counts as recent account activity.
  const latestMeetingAt = Math.max(lastSessionAt ?? 0, nextSessionAt ?? 0);
  if (!latestMeetingAt) return true;
  return nowMs - latestMeetingAt * 1000 >= COLD_THRESHOLD_MS;
}
