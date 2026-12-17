export function withCacheBust(
  url: string | null | undefined,
  cacheKey: string | number | null | undefined,
): string | null {
  if (!url) return null;

  const trimmed = url.trim();
  if (!trimmed) return null;
  // Query parameters are part of a signed URL's signature; data/blob URLs are
  // already unique identities and cannot take a cache-busting query string.
  if (/^(data|blob):/i.test(trimmed) || /[?&](X-Amz-Signature|Signature)=/i.test(trimmed)) {
    return trimmed;
  }
  if (cacheKey === null || cacheKey === undefined || cacheKey === "") {
    return trimmed;
  }

  const hashIndex = trimmed.indexOf("#");
  const base = hashIndex < 0 ? trimmed : trimmed.slice(0, hashIndex);
  const hash = hashIndex < 0 ? "" : trimmed.slice(hashIndex);
  const queryIndex = base.indexOf("?");
  const path = queryIndex < 0 ? base : base.slice(0, queryIndex);
  const params = new URLSearchParams(queryIndex < 0 ? "" : base.slice(queryIndex + 1));
  params.set("v", String(cacheKey));
  return `${path}?${params}${hash}`;
}
