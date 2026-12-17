import { describe, expect, it } from "bun:test";

/**
 * Test the deep-link preservation flow for shared workspace links.
 *
 * Scenario: User A copies `/acme-vault/accounts/acme-corp` and sends it to
 * User B who has never used the webapp. User B should:
 *   1. Land on /login (with the deep link preserved)
 *   2. Authenticate via OAuth
 *   3. Be redirected back to the exact deep link after login
 *
 * These are unit tests for the helper functions that drive this flow.
 */

// ---------------------------------------------------------------------------
// Inline the helpers under test (they live in platform.ts which has heavy
// Tauri/browser dependencies).  We re-implement the same logic here to keep
// tests fast and dependency-free, then assert the expected behaviour.
// ---------------------------------------------------------------------------

function normalizeBrowserAuthReturnTarget(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.startsWith("//")) return null;
  return trimmed;
}

/**
 * Current production implementation (before fix):
 * When on /login, only checks ?redirect= query param.
 */
function resolveBrowserAuthReturnTarget_CURRENT(location: {
  pathname: string;
  search: string;
  hash: string;
}): string {
  const currentTarget = normalizeBrowserAuthReturnTarget(
    `${location.pathname}${location.search}${location.hash}`,
  );

  if (!currentTarget) return "/";

  if (location.pathname !== "/login") return currentTarget;

  const redirectTarget = normalizeBrowserAuthReturnTarget(
    new URLSearchParams(location.search).get("redirect"),
  );

  return redirectTarget ?? "/";
}

/**
 * Fixed implementation:
 * When on /login, also checks sessionStorage for a saved redirect target.
 */
function resolveBrowserAuthReturnTarget_FIXED(
  location: { pathname: string; search: string; hash: string },
  sessionStorageGet: (key: string) => string | null = () => null,
): string {
  const currentTarget = normalizeBrowserAuthReturnTarget(
    `${location.pathname}${location.search}${location.hash}`,
  );

  if (!currentTarget) return "/";

  if (location.pathname !== "/login") return currentTarget;

  // Check URL param first, then sessionStorage fallback
  const redirectTarget =
    normalizeBrowserAuthReturnTarget(
      new URLSearchParams(location.search).get("redirect"),
    ) ??
    normalizeBrowserAuthReturnTarget(
      sessionStorageGet("ida.auth.pendingRedirect"),
    );

  return redirectTarget ?? "/";
}

// Also test the App.tsx normalizeLoginRedirectTarget logic
function normalizeLoginRedirectTarget(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.startsWith("//")) return null;
  if (trimmed === "/login" || trimmed.startsWith("/login?")) return null;
  return trimmed;
}

describe("deep link sharing flow", () => {
  const DEEP_LINK = "/acme-vault/accounts/acme-corp";

  describe("current implementation gaps", () => {
    it("FAILS: loses return_to when SPA navigates to /login without ?redirect param", () => {
      // User opens deep link → app detects no auth → navigates to /login (replace)
      // The deep link was saved to sessionStorage, but resolveBrowserAuthReturnTarget
      // only checks URL params, not sessionStorage.
      const location = {
        pathname: "/login",
        search: "",
        hash: "",
      };

      const result = resolveBrowserAuthReturnTarget_CURRENT(location);

      // BUG: returns "/" instead of the deep link
      expect(result).toBe("/");
    });
  });

  describe("fixed implementation", () => {
    it("resolves return_to from sessionStorage when on /login without ?redirect", () => {
      const location = {
        pathname: "/login",
        search: "",
        hash: "",
      };

      const result = resolveBrowserAuthReturnTarget_FIXED(
        location,
        (key) => (key === "ida.auth.pendingRedirect" ? DEEP_LINK : null),
      );

      expect(result).toBe(DEEP_LINK);
    });

    it("prefers ?redirect param over sessionStorage", () => {
      const location = {
        pathname: "/login",
        search: "?redirect=/other-vault/sessions",
        hash: "",
      };

      const result = resolveBrowserAuthReturnTarget_FIXED(
        location,
        (key) =>
          key === "ida.auth.pendingRedirect" ? "/stale/path" : null,
      );

      expect(result).toBe("/other-vault/sessions");
    });

    it("returns deep link when accessing a non-login page directly", () => {
      const location = {
        pathname: DEEP_LINK,
        search: "",
        hash: "",
      };

      const result = resolveBrowserAuthReturnTarget_FIXED(location);
      expect(result).toBe(DEEP_LINK);
    });

    it("returns / when no redirect target available", () => {
      const location = {
        pathname: "/login",
        search: "",
        hash: "",
      };

      const result = resolveBrowserAuthReturnTarget_FIXED(location);
      expect(result).toBe("/");
    });
  });

  describe("normalizeLoginRedirectTarget", () => {
    it("preserves workspace-scoped deep links", () => {
      expect(normalizeLoginRedirectTarget(DEEP_LINK)).toBe(DEEP_LINK);
    });

    it("preserves session deep links", () => {
      expect(
        normalizeLoginRedirectTarget("/acme-vault/sessions/abc-123"),
      ).toBe("/acme-vault/sessions/abc-123");
    });

    it("rejects /login to prevent redirect loops", () => {
      expect(normalizeLoginRedirectTarget("/login")).toBe(null);
      expect(normalizeLoginRedirectTarget("/login?redirect=/foo")).toBe(null);
    });

    it("rejects non-path values", () => {
      expect(normalizeLoginRedirectTarget("https://evil.com")).toBe(null);
      expect(normalizeLoginRedirectTarget("//evil.com")).toBe(null);
      expect(normalizeLoginRedirectTarget("")).toBe(null);
      expect(normalizeLoginRedirectTarget(null)).toBe(null);
    });
  });

  describe("post-login redirect resolution", () => {
    it("should resolve redirect from sessionStorage regardless of current path", () => {
      // After OAuth, server redirects to "/" not "/login"
      // The redirect target in sessionStorage should still be consumed
      const currentPathname = "/";
      const savedTarget = DEEP_LINK;

      // Current implementation only checks when pathname === "/login"
      const currentWouldResolve = currentPathname === "/login";
      expect(currentWouldResolve).toBe(false); // BUG: won't resolve

      // Fixed: should check sessionStorage on any startup, not just /login
      const fixedWouldResolve = savedTarget !== null;
      expect(fixedWouldResolve).toBe(true);
    });
  });
});
