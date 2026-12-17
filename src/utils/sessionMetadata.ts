export function hasGongDurationSource(metadata: string | null): boolean {
  if (!metadata) return false;

  try {
    const parsed = JSON.parse(metadata) as Record<string, unknown>;
    return parsed.durationSource === "gong";
  } catch {
    return false;
  }
}
