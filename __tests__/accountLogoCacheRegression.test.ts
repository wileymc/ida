import { describe, expect, it } from "bun:test";

const logoCacheSrc = await Bun.file("src/utils/logoCache.ts").text();
const accountLogoHookSrc = await Bun.file(
  "src/hooks/useAccountLogoImage.ts",
).text();
const accountCardsSrc = await Bun.file(
  "src/components/accounts/AccountCardsLayouts.tsx",
).text();
const dropdownSrc = await Bun.file(
  "src/components/AccountDropdownPicker.tsx",
).text();
const overviewSrc = await Bun.file("src/components/AccountOverview.tsx").text();
const sessionsSrc = await Bun.file(
  "src/components/SessionAccountLogo.tsx",
).text();
const proxySrc = await Bun.file("server/src/proxy.rs").text();
const mediaProxySrc = await Bun.file("src/utils/mediaProxy.ts").text();
const tauriFaviconsSrc = await Bun.file(
  "src-tauri/src/account_favicons.rs",
).text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const sharedFaviconSrc = await Bun.file(
  "src/components/AccountFaviconImage.tsx",
).text();
const directFaviconConsumers = await Promise.all(
  [
    "src/components/layout/LeftNav.tsx",
    "src/components/AdminAnalyticsDashboard.tsx",
    "src/components/prospects/ProspectsView.tsx",
    "src/components/settings/SettingsView.tsx",
    "src/components/settings/sections/WorkspaceSection.tsx",
    "src/components/SessionInternalBadge.tsx",
  ].map((path) => Bun.file(path).text()),
);

describe("account logo caching", () => {
  it("persists loaded logo state across app restarts", () => {
    expect(logoCacheSrc).toContain("ida.accountLogoCache.v1");
    expect(logoCacheSrc).toContain("window.localStorage");
    expect(logoCacheSrc).toContain("LOADED_TTL_MS = 30 * 24 * 60 * 60 * 1000");
    expect(logoCacheSrc).toContain("dataUrl");
    expect(logoCacheSrc).toContain("fetchAndCacheLogoDataUrl");
  });

  it("does not downgrade cached logos to fallback on the first transient error", () => {
    expect(accountLogoHookSrc).toContain("LOGO_RETRY_DELAYS_MS");
    expect(accountLogoHookSrc).toContain('cachedStatus === "loaded"');
    expect(accountLogoHookSrc).toContain(
      "setState({ hasError: false, isLoading: true",
    );
    expect(accountLogoHookSrc).toContain(
      "markDomainFaviconMissing(primaryDomain)",
    );
  });

  it("keeps meeting badge fallbacks stable while logos load or retry", () => {
    expect(accountLogoHookSrc).toContain("scheduleSharedLogoRetry");
    expect(accountLogoHookSrc).toContain("pendingLogoRetryTimers");
    expect(accountLogoHookSrc).toContain("logoRetrySubscribers");
    expect(accountLogoHookSrc).not.toContain(
      'cachedStatus === "loaded" || failureCount',
    );
    expect(accountLogoHookSrc).toContain(
      "setState({ hasError: false, isLoading: true, logoUrl: null })",
    );
    expect(sessionsSrc).toContain("loadedLogoUrl === logoUrl");
    expect(sessionsSrc).toContain("setLoadedLogoUrl(null)");
    expect(sessionsSrc).toContain("<AccountIcon");
  });

  it("does not block account logo rendering on favicon pre-probes", () => {
    expect(accountLogoHookSrc).not.toContain("hasRealFavicon");
    expect(accountCardsSrc).not.toContain("hasRealFavicon");
    expect(dropdownSrc).not.toContain("hasRealFavicon");
    expect(overviewSrc).not.toContain("hasRealFavicon");
    expect(sessionsSrc).not.toContain("hasRealFavicon");
  });

  it("routes major account logo surfaces through the shared hook", () => {
    expect(accountCardsSrc).toContain("useAccountLogoImage(domain, 64)");
    expect(dropdownSrc).toContain("useAccountLogoImage(domain, 32)");
    expect(overviewSrc).toContain("useAccountLogoImage(domain, 128)");
    expect(sessionsSrc).toContain(
      "useAccountLogoImage(domain, SESSION_ACCOUNT_LOGO_SIZE)",
    );
    expect(sharedFaviconSrc).toContain("useAccountLogoImage(");
    for (const consumer of directFaviconConsumers) {
      expect(consumer).not.toContain("getFaviconUrl");
    }
  });

  it("serves proxied favicons with a long browser cache window", () => {
    expect(mediaProxySrc).toContain("isDesktopRuntime() && !needsProxy()");
    expect(mediaProxySrc).toContain("/api/proxy/favicon");
    expect(proxySrc).toContain("max-age=2592000");
    expect(proxySrc).toContain("stale-while-revalidate=604800");
    expect(proxySrc).toContain("FAVICON_CACHE_TTL");
    expect(proxySrc).toContain("FAVICON_ERROR_CACHE_TTL");
    expect(proxySrc).toContain("FAVICON_REQUEST_LOCKS");
  });

  it("caches desktop account favicons on disk and exposes them through the shared hook", () => {
    expect(accountLogoHookSrc).toContain("get_cached_account_favicon");
    expect(tauriFaviconsSrc).toContain("ACCOUNT_FAVICONS_DIR");
    expect(tauriFaviconsSrc).toContain("data:{};base64");
    expect(tauriLibSrc).toContain(
      "account_favicons::get_cached_account_favicon",
    );
  });

  it("hydrates account logos during idle time with bounded concurrency", () => {
    expect(accountLogoHookSrc).toContain("MAX_CONCURRENT_LOGO_HYDRATIONS = 4");
    expect(accountLogoHookSrc).toContain("requestIdleCallback");
    expect(accountLogoHookSrc).toContain("pendingLogoHydrations");
    expect(accountLogoHookSrc).toContain("enqueueLogoHydration(remoteLogoUrl");
    expect(accountCardsSrc).toContain('loading="lazy"');
    expect(dropdownSrc).toContain('loading="lazy"');
  });
});
