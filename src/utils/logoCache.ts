import { remoteFaviconsEnabled } from "../lib/faviconPreferences";
import { faviconCacheKey } from "./mediaProxy";

// Keep logo knowledge across component remounts and app restarts so account
// lists do not have to rediscover every favicon on each launch.

export type LogoStatus = "loaded" | "error" | "loading";
type DomainFaviconStatus = "has-icon" | "missing";

interface LogoCacheEntry {
  status: LogoStatus;
  updatedAt: number;
  dataUrl?: string;
}

interface DomainFaviconCacheEntry {
  status: DomainFaviconStatus;
  updatedAt: number;
}

interface PersistedLogoCache {
  version: 1;
  logos: [string, LogoCacheEntry][];
  domains: [string, DomainFaviconCacheEntry][];
}

const STORAGE_KEY = "ida.accountLogoCache.v1";
const LOADED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ERROR_TTL_MS = 15 * 60 * 1000;
const LOADING_TTL_MS = 30 * 1000;
const MAX_CACHE_ENTRIES = 500;
const DOMAIN_HAS_ICON_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DOMAIN_MISSING_TTL_MS = 30 * 60 * 1000;
const DOMAIN_CHECK_TIMEOUT_MS = 3000;
const PERSIST_DEBOUNCE_MS = 100;
const MAX_CACHED_DATA_URL_LENGTH = 64 * 1024;
const MAX_PERSISTED_DATA_URL_BYTES = 2 * 1024 * 1024;

const logoCache = new Map<string, LogoCacheEntry>();
const domainFaviconCache = new Map<string, DomainFaviconCacheEntry>();
const pendingDomainChecks = new Map<string, Promise<boolean>>();
const pendingLogoDataUrlFetches = new Map<string, Promise<string | null>>();
let hasHydratedPersistentCache = false;
let persistTimer: number | null = null;

function getLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isLogoStatus(value: unknown): value is LogoStatus {
  return value === "loaded" || value === "error" || value === "loading";
}

function isDomainFaviconStatus(value: unknown): value is DomainFaviconStatus {
  return value === "has-icon" || value === "missing";
}

function isExpired(entry: LogoCacheEntry): boolean {
  const age = Date.now() - entry.updatedAt;
  if (entry.status === 'loaded') return age > LOADED_TTL_MS;
  if (entry.status === 'error') return age > ERROR_TTL_MS;
  if (entry.status === 'loading') return age > LOADING_TTL_MS;
  return false;
}

function isValidDataUrl(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length <= MAX_CACHED_DATA_URL_LENGTH
    && /^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(value)
  );
}

function isDomainExpired(entry: DomainFaviconCacheEntry): boolean {
  const age = Date.now() - entry.updatedAt;
  const ttl = entry.status === "has-icon" ? DOMAIN_HAS_ICON_TTL_MS : DOMAIN_MISSING_TTL_MS;
  return age > ttl;
}

function hydratePersistentCache(): void {
  if (hasHydratedPersistentCache) return;
  hasHydratedPersistentCache = true;

  const storage = getLocalStorage();
  if (!storage) return;

  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return;

    const parsed = JSON.parse(raw) as Partial<PersistedLogoCache>;
    if (parsed.version !== 1) return;

    if (Array.isArray(parsed.logos)) {
      for (const [url, entry] of parsed.logos) {
        if (
          typeof url === "string" && url !== "data:,"
          && entry
          && isLogoStatus(entry.status)
          && typeof entry.updatedAt === "number"
        ) {
          logoCache.set(url, {
            status: entry.status,
            updatedAt: entry.updatedAt,
            dataUrl: isValidDataUrl(entry.dataUrl) ? entry.dataUrl : undefined,
          });
        }
      }
    }

    if (Array.isArray(parsed.domains)) {
      for (const [domain, entry] of parsed.domains) {
        if (
          typeof domain === "string"
          && entry
          && isDomainFaviconStatus(entry.status)
          && typeof entry.updatedAt === "number"
        ) {
          domainFaviconCache.set(domain, entry);
        }
      }
    }

    pruneCache();
  } catch {
    storage.removeItem(STORAGE_KEY);
  }
}

function pruneCache(): void {
  for (const [url, entry] of logoCache) {
    if (isExpired(entry)) {
      logoCache.delete(url);
    }
  }

  while (logoCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = logoCache.keys().next().value;
    if (!oldestKey) break;
    logoCache.delete(oldestKey);
  }

  let dataUrlBytes = 0;
  for (const entry of logoCache.values()) {
    dataUrlBytes += entry.dataUrl?.length ?? 0;
  }

  if (dataUrlBytes > MAX_PERSISTED_DATA_URL_BYTES) {
    for (const [url, entry] of logoCache) {
      if (dataUrlBytes <= MAX_PERSISTED_DATA_URL_BYTES) break;
      if (!entry.dataUrl) continue;
      dataUrlBytes -= entry.dataUrl.length;
      logoCache.set(url, { ...entry, dataUrl: undefined });
    }
  }

  for (const [domain, entry] of domainFaviconCache) {
    if (isDomainExpired(entry)) {
      domainFaviconCache.delete(domain);
    }
  }

  while (domainFaviconCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = domainFaviconCache.keys().next().value;
    if (!oldestKey) break;
    domainFaviconCache.delete(oldestKey);
  }
}

function persistCache(): void {
  const storage = getLocalStorage();
  if (!storage) return;

  pruneCache();

  const payload: PersistedLogoCache = {
    version: 1,
    logos: Array.from(logoCache.entries()),
    domains: Array.from(domainFaviconCache.entries()),
  };

  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Local storage may be full or unavailable in private contexts. The
    // in-memory cache still keeps navigation within the current app session stable.
  }
}

function schedulePersist(): void {
  if (typeof window === "undefined") return;
  if (persistTimer !== null) return;

  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    persistCache();
  }, PERSIST_DEBOUNCE_MS);
}

function getFreshStatus(url: string | null): LogoStatus | null {
  hydratePersistentCache();
  if (!url) return null;
  const entry = logoCache.get(url);
  if (!entry) return null;

  if (isExpired(entry)) {
    logoCache.delete(url);
    schedulePersist();
    return null;
  }

  return entry.status;
}

export function getLogoStatus(url: string | null): LogoStatus | null {
  return getFreshStatus(url);
}

export function setLogoStatus(url: string, status: LogoStatus): void {
  hydratePersistentCache();
  const existing = logoCache.get(url);
  logoCache.delete(url);
  logoCache.set(url, {
    status,
    updatedAt: Date.now(),
    dataUrl: status === "error" ? undefined : existing?.dataUrl,
  });
  pruneCache();
  schedulePersist();
}

export function getLogoDataUrl(url: string | null): string | null {
  hydratePersistentCache();
  if (!url) return null;
  const entry = logoCache.get(url);
  if (!entry || isExpired(entry)) {
    if (entry) {
      logoCache.delete(url);
      schedulePersist();
    }
    return null;
  }
  return isValidDataUrl(entry.dataUrl) ? entry.dataUrl : null;
}

export function setLogoDataUrl(url: string, dataUrl: string): void {
  if (!isValidDataUrl(dataUrl)) return;
  hydratePersistentCache();
  logoCache.delete(url);
  logoCache.set(url, {
    status: "loaded",
    updatedAt: Date.now(),
    dataUrl,
  });
  pruneCache();
  schedulePersist();
}

export function isLogoLoaded(url: string | null): boolean {
  return getFreshStatus(url) === 'loaded';
}

export function isLogoError(url: string | null): boolean {
  return getFreshStatus(url) === 'error';
}

export function normalizeFaviconDomain(domain: string): string {
  const trimmed = domain.trim();
  if (!trimmed) return "";

  const withoutProtocol = trimmed.replace(/^https?:\/\//i, "");
  // Never forward credentials, paths, query strings, IPs or local hostnames.
  const host = withoutProtocol.split(/[/?#]/, 1)[0].toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (host.length > 253 || !host.includes(".") || /\.(local|localhost|internal|lan|home|invalid|test|\d+)$/i.test(host)) return "";
  return host.split(".").every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? host : "";
}

function getFreshDomainStatus(normalizedDomain: string): DomainFaviconStatus | null {
  hydratePersistentCache();
  const entry = domainFaviconCache.get(normalizedDomain);
  if (!entry) return null;

  if (isDomainExpired(entry)) {
    domainFaviconCache.delete(normalizedDomain);
    schedulePersist();
    return null;
  }

  return entry.status;
}

function setDomainStatus(normalizedDomain: string, status: DomainFaviconStatus): void {
  hydratePersistentCache();
  domainFaviconCache.set(normalizedDomain, { status, updatedAt: Date.now() });
  pruneCache();
  schedulePersist();
}

function probeFaviconViaImage(normalizedDomain: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const image = new Image();

    const finalize = (hasIcon: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      image.onload = null;
      image.onerror = null;
      resolve(hasIcon);
    };

    const timeoutId = window.setTimeout(() => finalize(false), DOMAIN_CHECK_TIMEOUT_MS);

    image.onload = () => finalize(true);
    image.onerror = () => finalize(false);
    image.src = faviconCacheKey(normalizedDomain, 64);
  });
}

async function probeFaviconViaFetch(normalizedDomain: string): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), DOMAIN_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(faviconCacheKey(normalizedDomain, 64), {
      method: "GET",
      cache: "force-cache",
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const contentType = response.headers.get("content-type") ?? "";
    return contentType.toLowerCase().startsWith("image/");
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

async function probeDomainFavicon(normalizedDomain: string): Promise<boolean> {
  const shouldUseProxyFetch =
    typeof window !== "undefined" && Boolean(window.crossOriginIsolated);
  if (shouldUseProxyFetch) {
    return probeFaviconViaFetch(normalizedDomain);
  }
  return probeFaviconViaImage(normalizedDomain);
}

export async function hasRealFavicon(domain: string | null): Promise<boolean> {
  if (!domain) return false;
  const normalizedDomain = normalizeFaviconDomain(domain);
  if (!normalizedDomain) return false;

  const cachedStatus = getFreshDomainStatus(normalizedDomain);
  if (cachedStatus) {
    return cachedStatus === 'has-icon';
  }

  if (!remoteFaviconsEnabled()) return false;
  const pending = pendingDomainChecks.get(normalizedDomain);
  if (pending) return pending;

  const checkPromise = probeDomainFavicon(normalizedDomain)
    .then((hasIcon) => {
      setDomainStatus(normalizedDomain, hasIcon ? 'has-icon' : 'missing');
      pendingDomainChecks.delete(normalizedDomain);
      return hasIcon;
    })
    .catch(() => {
      setDomainStatus(normalizedDomain, 'missing');
      pendingDomainChecks.delete(normalizedDomain);
      return false;
    });

  pendingDomainChecks.set(normalizedDomain, checkPromise);
  return checkPromise;
}

export function getFaviconCacheKey(domain: string | null, size: number = 128): string | null {
  if (!domain) return null;
  const normalizedDomain = normalizeFaviconDomain(domain);
  if (!normalizedDomain) return null;

  return faviconCacheKey(normalizedDomain, size);
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : null;
      resolve(isValidDataUrl(result) ? result : null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

async function fetchLogoDataUrl(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "force-cache",
    });
    if (!response.ok) return null;

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("image/")) return null;

    const blob = await response.blob();
    if (blob.size <= 0 || blob.size > MAX_CACHED_DATA_URL_LENGTH) return null;

    return blobToDataUrl(blob);
  } catch {
    return null;
  }
}

export async function fetchAndCacheLogoDataUrl(url: string): Promise<string | null> {
  const cachedDataUrl = getLogoDataUrl(url);
  if (cachedDataUrl) return cachedDataUrl;

  if (!remoteFaviconsEnabled()) return null;
  const pending = pendingLogoDataUrlFetches.get(url);
  if (pending) return pending;

  const fetchPromise = fetchLogoDataUrl(url)
    .then((dataUrl) => {
      if (dataUrl) {
        setLogoDataUrl(url, dataUrl);
      }
      return dataUrl;
    })
    .finally(() => {
      pendingLogoDataUrlFetches.delete(url);
    });

  pendingLogoDataUrlFetches.set(url, fetchPromise);
  return fetchPromise;
}

export function markDomainFaviconMissing(domain: string | null): void {
  if (!domain) return;
  const normalizedDomain = normalizeFaviconDomain(domain);
  if (!normalizedDomain) return;
  setDomainStatus(normalizedDomain, "missing");
}

// Preload a logo into the cache
export function preloadLogo(url: string): Promise<void> {
  if (!remoteFaviconsEnabled()) return Promise.resolve();
  return new Promise((resolve) => {
    const cached = getFreshStatus(url);
    if (cached === 'loaded' || cached === 'error') {
      resolve();
      return;
    }

    setLogoStatus(url, 'loading');
    const img = new Image();
    img.onload = () => {
      setLogoStatus(url, 'loaded');
      resolve();
    };
    img.onerror = () => {
      setLogoStatus(url, 'error');
      resolve();
    };
    img.src = url;
  });
}

// Preload multiple logos
export function preloadLogos(urls: (string | null)[]): Promise<void[]> {
  const validUrls = urls.filter((url): url is string => url !== null);
  return Promise.all(validUrls.map(preloadLogo));
}
