import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke, isDesktop } from "../lib/platform";
import { remoteFaviconsEnabled, useRemoteFaviconsEnabled } from "../lib/faviconPreferences";
import { getPrimaryAccountDomain } from "../utils/accountDomains";
import {
  fetchAndCacheLogoDataUrl,
  getFaviconCacheKey,
  getLogoDataUrl,
  getLogoStatus,
  markDomainFaviconMissing,
  normalizeFaviconDomain,
  setLogoDataUrl,
  setLogoStatus,
} from "../utils/logoCache";

type LogoRenderState = {
  hasError: boolean;
  isLoading: boolean;
  logoUrl: string | null;
};

const LOGO_RETRY_DELAYS_MS = [400, 1200, 3000] as const;
const MAX_CONCURRENT_LOGO_HYDRATIONS = 4;
const MAX_LOGO_RETRY_KEYS = 500;
const pendingDesktopLogoLoads = new Map<string, Promise<string | null>>();
const logoRetryCounts = new Map<string, number>();
const pendingLogoRetryTimers = new Map<string, number>();
const logoRetrySubscribers = new Map<string, Set<() => void>>();

type LogoHydrationJob = () => Promise<void>;

const pendingLogoHydrationJobs: LogoHydrationJob[] = [];
const pendingLogoHydrations = new Map<string, Promise<string | null>>();
let activeLogoHydrations = 0;
let logoHydrationDrainScheduled = false;

function subscribeToLogoRetries(url: string, subscriber: () => void) {
  const subscribers = logoRetrySubscribers.get(url) ?? new Set<() => void>();
  subscribers.add(subscriber);
  logoRetrySubscribers.set(url, subscribers);
  return () => {
    subscribers.delete(subscriber);
    if (!subscribers.size) logoRetrySubscribers.delete(url);
  };
}

function scheduleSharedLogoRetry(url: string): boolean {
  // Every mounted image for the same URL can fail together. One timer owns the
  // retry and wakes all subscribers, so a list of repeated logos cannot create
  // a timer/request storm.
  if (pendingLogoRetryTimers.has(url)) return true;

  const failureCount = (logoRetryCounts.get(url) ?? 0) + 1;
  if (failureCount > LOGO_RETRY_DELAYS_MS.length) return false;
  logoRetryCounts.delete(url);
  logoRetryCounts.set(url, failureCount);
  while (logoRetryCounts.size > MAX_LOGO_RETRY_KEYS) {
    const oldestUrl = logoRetryCounts.keys().next().value;
    if (!oldestUrl) break;
    logoRetryCounts.delete(oldestUrl);
    const oldestTimer = pendingLogoRetryTimers.get(oldestUrl);
    if (oldestTimer !== undefined) window.clearTimeout(oldestTimer);
    pendingLogoRetryTimers.delete(oldestUrl);
  }

  const timer = window.setTimeout(
    () => {
      pendingLogoRetryTimers.delete(url);
      for (const subscriber of logoRetrySubscribers.get(url) ?? [])
        subscriber();
    },
    LOGO_RETRY_DELAYS_MS[failureCount - 1],
  );
  pendingLogoRetryTimers.set(url, timer);
  return true;
}

function clearSharedLogoRetry(url: string): void {
  logoRetryCounts.delete(url);
  const timer = pendingLogoRetryTimers.get(url);
  if (timer !== undefined) window.clearTimeout(timer);
  pendingLogoRetryTimers.delete(url);
}

function scheduleLogoHydrationDrain(): void {
  if (
    typeof window === "undefined" ||
    logoHydrationDrainScheduled ||
    activeLogoHydrations >= MAX_CONCURRENT_LOGO_HYDRATIONS ||
    pendingLogoHydrationJobs.length === 0
  ) {
    return;
  }

  logoHydrationDrainScheduled = true;
  const idleWindow = window as Window & {
    requestIdleCallback?: (
      callback: IdleRequestCallback,
      options?: IdleRequestOptions,
    ) => number;
  };

  const drain = () => {
    logoHydrationDrainScheduled = false;
    while (
      activeLogoHydrations < MAX_CONCURRENT_LOGO_HYDRATIONS &&
      pendingLogoHydrationJobs.length > 0
    ) {
      const job = pendingLogoHydrationJobs.shift();
      if (!job) break;
      activeLogoHydrations += 1;
      void job().finally(() => {
        activeLogoHydrations -= 1;
        scheduleLogoHydrationDrain();
      });
    }
  };

  if (idleWindow.requestIdleCallback) {
    idleWindow.requestIdleCallback(drain, { timeout: 750 });
  } else {
    window.setTimeout(drain, 32);
  }
}

function enqueueLogoHydration(
  key: string,
  load: () => Promise<string | null>,
): Promise<string | null> {
  const pending = pendingLogoHydrations.get(key);
  if (pending) return pending;

  const hydration = new Promise<string | null>((resolve, reject) => {
    pendingLogoHydrationJobs.push(async () => {
      try {
        resolve(await load());
      } catch (error) {
        reject(error);
      }
    });
    scheduleLogoHydrationDrain();
  }).finally(() => {
    pendingLogoHydrations.delete(key);
  });

  pendingLogoHydrations.set(key, hydration);
  return hydration;
}

function getRenderState(remoteLogoUrl: string | null): LogoRenderState {
  if (!remoteLogoUrl) {
    return { hasError: false, isLoading: false, logoUrl: null };
  }

  const cachedDataUrl = getLogoDataUrl(remoteLogoUrl);
  if (cachedDataUrl) {
    return { hasError: false, isLoading: false, logoUrl: cachedDataUrl };
  }

  const cachedStatus = getLogoStatus(remoteLogoUrl);
  if (cachedStatus === "loaded" && remoteFaviconsEnabled() && !isDesktop()) {
    return { hasError: false, isLoading: false, logoUrl: remoteLogoUrl };
  }
  if (cachedStatus === "error") {
    return { hasError: true, isLoading: false, logoUrl: null };
  }

  // Show the cheap initials fallback until idle-time cache hydration starts.
  // Rendering every remote URL immediately can trigger hundreds of concurrent
  // image requests/decodes and make pointer feedback feel stuck at startup.
  return { hasError: false, isLoading: true, logoUrl: null };
}

async function loadDurableLogoDataUrl(
  remoteLogoUrl: string,
  primaryDomain: string | null,
  size: number,
): Promise<string | null> {
  const cachedDataUrl = getLogoDataUrl(remoteLogoUrl);
  if (cachedDataUrl) return cachedDataUrl;

  if (isDesktop()) {
    if (!primaryDomain) return null;

    const pending = pendingDesktopLogoLoads.get(remoteLogoUrl);
    if (pending) return pending;

    const loadPromise = invoke<string | null>("get_cached_account_favicon", {
      domain: primaryDomain,
      size,
      allowRemote: remoteFaviconsEnabled(),
    })
      .then((dataUrl) => {
        if (dataUrl) {
          setLogoDataUrl(remoteLogoUrl, dataUrl);
        }
        return dataUrl;
      })
      .catch(() => null)
      .finally(() => {
        pendingDesktopLogoLoads.delete(remoteLogoUrl);
      });

    pendingDesktopLogoLoads.set(remoteLogoUrl, loadPromise);
    return loadPromise;
  }

  return fetchAndCacheLogoDataUrl(remoteLogoUrl);
}

export function useAccountLogoImage(
  domain: string | null | undefined,
  size: number,
) {
  const enabled = useRemoteFaviconsEnabled();
  const primaryDomain = useMemo(
    () => normalizeFaviconDomain(getPrimaryAccountDomain(domain) ?? "") || null,
    [domain],
  );
  const remoteLogoUrl = useMemo(
    () => getFaviconCacheKey(primaryDomain, size),
    [primaryDomain, size],
  );
  const [state, setState] = useState(() => getRenderState(remoteLogoUrl));
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!remoteLogoUrl) return;
    return subscribeToLogoRetries(remoteLogoUrl, () => {
      setRetryNonce((nonce) => nonce + 1);
    });
  }, [remoteLogoUrl]);

  useEffect(() => {
    const nextState = getRenderState(remoteLogoUrl);
    setState(nextState);

    if (!remoteLogoUrl) return;

    if (enabled && nextState.isLoading) {
      setLogoStatus(remoteLogoUrl, "loading");
    }

    let cancelled = false;
    void enqueueLogoHydration(remoteLogoUrl, () =>
      loadDurableLogoDataUrl(remoteLogoUrl, primaryDomain, size),
    ).then((dataUrl) => {
      if (cancelled) return;
      // Desktop downloads go through the native cache and its network policy.
      // Only the browser may fall back to its same-origin proxy.
      const fallback = enabled && !isDesktop() ? remoteLogoUrl : null;
      if (!dataUrl && enabled && isDesktop() && !scheduleSharedLogoRetry(remoteLogoUrl)) {
        setLogoStatus(remoteLogoUrl, "error");
      }
      setState({
        hasError: false,
        isLoading: !dataUrl && Boolean(fallback),
        logoUrl: dataUrl || fallback,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [remoteLogoUrl, primaryDomain, size, retryNonce, enabled]);

  const handleLoad = useCallback(() => {
    if (!remoteLogoUrl) return;
    clearSharedLogoRetry(remoteLogoUrl);
    setLogoStatus(remoteLogoUrl, "loaded");
    setState((prev) => ({
      hasError: false,
      isLoading: false,
      logoUrl: prev.logoUrl,
    }));
  }, [remoteLogoUrl]);

  const handleError = useCallback(() => {
    if (!remoteLogoUrl) return;
    if (!remoteFaviconsEnabled()) {
      setState({ hasError: true, isLoading: false, logoUrl: null });
      return;
    }

    const cachedDataUrl = getLogoDataUrl(remoteLogoUrl);
    if (cachedDataUrl) {
      clearSharedLogoRetry(remoteLogoUrl);
      setState({ hasError: false, isLoading: false, logoUrl: cachedDataUrl });
      return;
    }

    const cachedStatus = getLogoStatus(remoteLogoUrl);
    const shouldRetry = scheduleSharedLogoRetry(remoteLogoUrl);

    if (shouldRetry) {
      if (cachedStatus !== "loaded") {
        setLogoStatus(remoteLogoUrl, "loading");
      }
      // Unmount the failed image so the retry creates a fresh element. Keeping
      // the same broken src mounted can leave the browser stuck without firing
      // another load/error event.
      setState({ hasError: false, isLoading: true, logoUrl: null });
      return;
    }

    setLogoStatus(remoteLogoUrl, "error");
    markDomainFaviconMissing(primaryDomain);
    setState({ hasError: true, isLoading: false, logoUrl: null });
  }, [remoteLogoUrl, primaryDomain]);

  return {
    primaryDomain,
    logoUrl: state.logoUrl,
    hasError: state.hasError,
    isLoading: state.isLoading,
    handleLoad,
    handleError,
  };
}
