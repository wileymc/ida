const SPLASH_ELEMENT_ID = "splash";
const SPLASH_MESSAGE_ELEMENT_ID = "splash-message";

// When set, `main.tsx` will not auto-hide the splash. App code must call `hideSplashScreen()`.
const SPLASH_MANUAL_MODE_KEY = "ida:splash:manual";
const WARM_START_HEARTBEAT_KEY = "ida:warm-start:heartbeat";
const WARM_START_HEARTBEAT_SESSION_KEY = "ida:warm-start:heartbeat:session";
const DEFAULT_WARM_START_MAX_AGE_MS = 120_000;
const WARM_START_HEARTBEAT_INTERVAL_MS = 5_000;

type WarmStartHeartbeat = {
  ts: number;
  pathname: string;
};

function getSplashElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.getElementById(SPLASH_ELEMENT_ID);
}

function getSplashMessageElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.getElementById(SPLASH_MESSAGE_ELEMENT_ID);
}

function normalizePathname(pathname: string): string {
  const normalized = String(pathname || "/").trim().replace(/\/+$/, "");
  return normalized || "/";
}

export function enableManualSplashMode(): void {
  try {
    sessionStorage.setItem(SPLASH_MANUAL_MODE_KEY, "1");
  } catch {
    // ignore
  }
}

export function clearManualSplashMode(): void {
  try {
    sessionStorage.removeItem(SPLASH_MANUAL_MODE_KEY);
  } catch {
    // ignore
  }
}

export function isManualSplashModeEnabled(): boolean {
  try {
    return sessionStorage.getItem(SPLASH_MANUAL_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setSplashScreenMessage(
  message: string | null | undefined,
  announceOnly = false,
): void {
  const splash = getSplashElement();
  const messageElement = getSplashMessageElement();
  if (!messageElement) return;

  const normalizedMessage = message?.trim() ?? "";
  messageElement.toggleAttribute("data-announce-only", announceOnly);
  messageElement.textContent = normalizedMessage;
  messageElement.hidden = normalizedMessage.length === 0;

  if (splash) {
    splash.setAttribute("aria-hidden", normalizedMessage ? "false" : "true");
  }
}

export function clearSplashScreenMessage(): void {
  setSplashScreenMessage(null);
}

export function showSplashScreen(options?: {
  message?: string | null;
  announceOnly?: boolean;
}): void {
  const splash = getSplashElement();
  if (!splash) return;

  setSplashScreenMessage(options?.message, options?.announceOnly);
  document.getElementById("root")?.setAttribute("inert", "");

  splash.style.display = "flex";
  splash.style.opacity = "";
  splash.classList.remove("fade-out");

  // Force style flush so the element becomes visible immediately.
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  splash.offsetHeight;
}

export function hideSplashScreen(): void {
  const splash = getSplashElement();
  if (!splash) return;

  document.getElementById("root")?.removeAttribute("inert");
  splash.classList.add("fade-out");

  // After the CSS transition finishes, keep it in the DOM but remove from layout.
  window.setTimeout(() => {
    const el = getSplashElement();
    if (!el) return;
    if (!el.classList.contains("fade-out")) return;
    el.style.display = "none";
  }, 700);
}

export function hideSplashScreenImmediately(): void {
  const splash = getSplashElement();
  if (!splash) return;

  document.getElementById("root")?.removeAttribute("inert");
  splash.classList.remove("fade-out");
  splash.style.opacity = "0";
  splash.style.display = "none";
}

export function recordWarmStartupHeartbeat(pathname?: string): void {
  if (typeof window === "undefined") return;

  const safePathname =
    typeof pathname === "string" && pathname.trim()
      ? pathname.trim()
      : window.location.pathname;

  const payload: WarmStartHeartbeat = {
    ts: Date.now(),
    pathname: normalizePathname(safePathname),
  };

  // Prefer tab-scoped storage so other tabs/routes cannot clobber the warm
  // heartbeat and cause intermittent splash behavior on frequent refreshes.
  try {
    sessionStorage.setItem(
      WARM_START_HEARTBEAT_SESSION_KEY,
      JSON.stringify(payload),
    );
  } catch {
    // ignore
  }

  // Legacy compatibility: keep writing the old key as a best-effort fallback
  // for environments where sessionStorage may be unavailable.
  try {
    localStorage.setItem(WARM_START_HEARTBEAT_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

export function hasRecentWarmStartupHeartbeat(options?: {
  pathname?: string;
  maxAgeMs?: number;
}): boolean {
  if (typeof window === "undefined") return false;

  const expectedPathname =
    typeof options?.pathname === "string" && options.pathname.trim()
      ? options.pathname.trim()
      : window.location.pathname;
  const maxAgeMs =
    typeof options?.maxAgeMs === "number" && options.maxAgeMs > 0
      ? options.maxAgeMs
      : DEFAULT_WARM_START_MAX_AGE_MS;

  try {
    const raw =
      sessionStorage.getItem(WARM_START_HEARTBEAT_SESSION_KEY) ??
      localStorage.getItem(WARM_START_HEARTBEAT_KEY);
    if (!raw) return false;

    const parsed = JSON.parse(raw) as Partial<WarmStartHeartbeat>;
    if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) return false;
    if (typeof parsed.pathname !== "string" || !parsed.pathname.trim()) return false;
    if (normalizePathname(parsed.pathname) !== normalizePathname(expectedPathname)) {
      return false;
    }

    return Date.now() - parsed.ts <= maxAgeMs;
  } catch {
    return false;
  }
}

export function startWarmStartupHeartbeat(pathname?: string): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  recordWarmStartupHeartbeat(pathname);

  const intervalId = window.setInterval(() => {
    recordWarmStartupHeartbeat(pathname);
  }, WARM_START_HEARTBEAT_INTERVAL_MS);

  const onVisibilityChange = () => {
    if (!document.hidden) {
      recordWarmStartupHeartbeat(pathname);
    }
  };

  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    window.clearInterval(intervalId);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
