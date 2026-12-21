/**
 * When Cross-Origin-Embedder-Policy (COEP) is active the browser blocks
 * cross-origin sub-resources that lack a `Cross-Origin-Resource-Policy`
 * header. In that case we route images through our same-origin proxy.
 *
 * Production Tauri builds serve from the filesystem (no COEP), so they can
 * load external images directly.
 */
function needsProxy(): boolean {
  return typeof window !== "undefined" && !!window.crossOriginIsolated;
}

function isDesktopRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isLikelyRelativeUrl(url: string): boolean {
  return url.startsWith("/") || url.startsWith("./") || url.startsWith("../");
}

export function getProxyImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;

  const trimmed = url.trim();
  if (!trimmed) return null;

  // Keep local/data/blob URLs untouched.
  if (
    trimmed.startsWith("data:")
    || trimmed.startsWith("blob:")
    || isLikelyRelativeUrl(trimmed)
  ) {
    return trimmed;
  }

  // Only proxy absolute http(s) URLs.
  if (!/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // No COEP — load directly (e.g. production Tauri).
  if (!needsProxy()) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (typeof window !== "undefined" && parsed.origin === window.location.origin) {
      return trimmed;
    }
    // Retire responses cached under the old hour-long public cache policy.
    return `/api/proxy/image?v=2&url=${encodeURIComponent(parsed.toString())}`;
  } catch {
    return trimmed;
  }
}

// Keep the original per-domain, per-size cache keys even in cache-only builds.
// Only use these URLs for network requests when remote lookups are enabled.
export function faviconCacheKey(domain: string, size = 128): string {
  // Production Tauri can load the public favicon URL directly and the shared
  // logo hook hydrates from the native disk cache. Browser builds use the
  // same-origin proxy so byte caching does not depend on third-party CORS.
  if (isDesktopRuntime() && !needsProxy()) {
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`;
  }
  return `/api/proxy/favicon?domain=${encodeURIComponent(domain)}&sz=${size}`;
}
