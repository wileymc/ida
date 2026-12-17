const UNIX_MILLISECONDS_THRESHOLD = 100_000_000_000;

/** Normalize legacy unix-millisecond values and current unix-second values. */
export function normalizeTimelineTimestampMs(timestamp: number | null | undefined): number {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return 0;
  return timestamp > UNIX_MILLISECONDS_THRESHOLD
    ? Math.floor(timestamp)
    : Math.floor(timestamp * 1000);
}

export function formatTimelineRelativeTime(timestampMs: number, nowMs: number): string {
  const diffMs = nowMs - timestampMs;
  const absMinutes = Math.floor(Math.abs(diffMs) / (1000 * 60));

  if (absMinutes < 1) return "just now";

  const isFuture = diffMs < 0;
  if (absMinutes < 60) return isFuture ? `in ${absMinutes}m` : `${absMinutes}m ago`;

  const hours = Math.floor(absMinutes / 60);
  if (hours < 24) return isFuture ? `in ${hours}h` : `${hours}h ago`;

  const days = Math.floor(hours / 24);
  const duration = days < 7 ? `${days}d`
    : days < 30 ? `${Math.floor(days / 7)}w`
    : days < 365 ? `${Math.floor(days / 30)}mo`
    : `${Math.floor(days / 365)}y`;
  return isFuture ? `in ${duration}` : `${duration} ago`;
}
