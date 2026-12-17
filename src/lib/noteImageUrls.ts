export function getPrivateNoteImageWorkspaceId(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    return null;
  }

  try {
    const segments = new URL(trimmed).pathname.split("/").filter(Boolean);
    const workspaceIndex = segments.indexOf("workspace");
    if (
      workspaceIndex < 0 ||
      segments[workspaceIndex + 2] !== "images" ||
      !segments[workspaceIndex + 1]
    ) {
      return null;
    }
    return decodeURIComponent(segments[workspaceIndex + 1]);
  } catch {
    return null;
  }
}

interface ResolvedPrivateNoteImage {
  url: string;
  expiresAt: number;
}

const PRIVATE_NOTE_IMAGE_FALLBACK_TTL_MS = 5 * 60 * 1000;
const PRIVATE_NOTE_IMAGE_EXPIRY_BUFFER_MS = 30 * 1000;
const PRIVATE_NOTE_IMAGE_CACHE_LIMIT = 256;
const resolvedPrivateNoteImages = new Map<string, ResolvedPrivateNoteImage>();
const privateNoteImageResolves = new Map<string, Promise<string>>();

function parseAwsDate(value: string): number | null {
  const match = value.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
  );
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const timestamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return Number.isFinite(timestamp) ? timestamp : null;
}

function resolvedImageExpiry(url: string, now: number): number {
  try {
    const parsed = new URL(url);
    const signedAt = parseAwsDate(parsed.searchParams.get("X-Amz-Date") ?? "");
    const lifetimeSeconds = Number(
      parsed.searchParams.get("X-Amz-Expires") ?? "",
    );
    if (
      signedAt !== null &&
      Number.isFinite(lifetimeSeconds) &&
      lifetimeSeconds > 0
    ) {
      return signedAt + lifetimeSeconds * 1000 - PRIVATE_NOTE_IMAGE_EXPIRY_BUFFER_MS;
    }

    const expiresSeconds = Number(parsed.searchParams.get("Expires") ?? "");
    if (Number.isFinite(expiresSeconds) && expiresSeconds > 0) {
      return expiresSeconds * 1000 - PRIVATE_NOTE_IMAGE_EXPIRY_BUFFER_MS;
    }
  } catch {
    // Use a short cache window for non-standard signed URLs.
  }
  return now + PRIVATE_NOTE_IMAGE_FALLBACK_TTL_MS;
}

export function getCachedPrivateNoteImageUrl(source: string): string | null {
  const cached = resolvedPrivateNoteImages.get(source);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    resolvedPrivateNoteImages.delete(source);
    return null;
  }

  // Refresh insertion order so the bounded map behaves like a small LRU cache.
  resolvedPrivateNoteImages.delete(source);
  resolvedPrivateNoteImages.set(source, cached);
  return cached.url;
}

export function resolveCachedPrivateNoteImageUrl(
  source: string,
  resolve: () => Promise<string>,
  forceRefresh = false,
): Promise<string> {
  if (forceRefresh) {
    resolvedPrivateNoteImages.delete(source);
  } else {
    const cached = getCachedPrivateNoteImageUrl(source);
    if (cached) return Promise.resolve(cached);
  }

  const activeResolve = privateNoteImageResolves.get(source);
  if (activeResolve) return activeResolve;

  const pending = resolve()
    .then((url) => {
      if (!url) return url;
      if (
        !resolvedPrivateNoteImages.has(source) &&
        resolvedPrivateNoteImages.size >= PRIVATE_NOTE_IMAGE_CACHE_LIMIT
      ) {
        const oldest = resolvedPrivateNoteImages.keys().next().value;
        if (oldest) resolvedPrivateNoteImages.delete(oldest);
      }
      const now = Date.now();
      resolvedPrivateNoteImages.set(source, {
        url,
        expiresAt: resolvedImageExpiry(url, now),
      });
      return url;
    })
    .finally(() => {
      privateNoteImageResolves.delete(source);
    });

  privateNoteImageResolves.set(source, pending);
  return pending;
}
