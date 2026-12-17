import { normalizeId } from "./platform";
import type { AccountSummary, EntityId } from "../types";

export interface AccountRouteLookup {
  idToSlug: Map<string, string>;
  slugToId: Map<string, EntityId>;
}

export interface CanonicalAccountRouteLookup extends AccountRouteLookup {
  normalizedIdToId: Map<string, EntityId>;
}

export function normalizeAccountRouteSlug(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Build the canonical account route parameter (slug-first).
 */
export function buildAccountRouteParam(
  accountIdentifier: number | string | null,
  lookup: AccountRouteLookup,
): string | null {
  if (accountIdentifier === null || accountIdentifier === undefined) return null;

  const normalizedId = normalizeId(accountIdentifier).trim();
  if (!normalizedId) return null;

  return lookup.idToSlug.get(normalizedId) ?? normalizedId;
}

export function accountRouteParamNeedsCanonicalReplace(
  currentRouteParam: string | null | undefined,
  canonicalRouteParam: string | null | undefined,
): boolean {
  const currentSlug = normalizeAccountRouteSlug(currentRouteParam);
  const canonicalSlug = normalizeAccountRouteSlug(canonicalRouteParam);

  return Boolean(currentSlug && canonicalSlug && currentSlug !== canonicalSlug);
}

/** Parse a route segment as an entity ID (numeric when possible). */
function parseAccountIdSegment(value: string): number | string {
  if (/^-?\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  return value;
}

/**
 * Resolve an account route segment to an identifier.
 *
 * Resolution order:
 * 1) Known slug/alias match (canonical links)
 * 2) Exact ID match from current account set (legacy ID links)
 * 3) Fallback parse as raw ID segment
 */
export function resolveAccountIdentifierFromRouteParam(
  routeParam: string | null,
  lookup: CanonicalAccountRouteLookup,
  aliases?: ReadonlyMap<string, EntityId>,
): number | string | null {
  if (!routeParam) return null;

  const normalizedParam = normalizeId(routeParam).trim();
  if (!normalizedParam) return null;

  const slug = normalizeAccountRouteSlug(normalizedParam);
  if (slug) {
    const slugMatch = lookup.slugToId.get(slug) ?? aliases?.get(slug);
    if (slugMatch !== undefined) {
      return slugMatch;
    }
  }

  const exactId = lookup.normalizedIdToId.get(normalizedParam);
  if (exactId !== undefined) {
    return exactId;
  }

  return parseAccountIdSegment(normalizedParam);
}

export function buildCanonicalAccountRouteLookup(
  summaries: readonly AccountSummary[],
): CanonicalAccountRouteLookup {
  const idToSlug = new Map<string, string>();
  const slugToId = new Map<string, EntityId>();
  const normalizedIdToId = new Map<string, EntityId>();

  for (const summary of summaries) {
    const account = summary?.account;
    if (!account) continue;

    const normalizedId = normalizeId(account.id);
    if (!normalizedId) continue;

    const explicitSlug =
      typeof account.slug === "string"
        ? normalizeAccountRouteSlug(account.slug)
        : "";
    const fallbackNameSlug = normalizeAccountRouteSlug(account.name);
    const routeSlug = explicitSlug || fallbackNameSlug;
    if (!routeSlug) continue;

    idToSlug.set(normalizedId, routeSlug);
    normalizedIdToId.set(normalizedId, account.id);

    if (!slugToId.has(routeSlug)) {
      slugToId.set(routeSlug, account.id);
    }
  }

  return { idToSlug, slugToId, normalizedIdToId };
}

export function reconcileLegacyAccountSlugAliases({
  previousIdToSlug,
  nextLookup,
  previousAliases,
}: {
  previousIdToSlug: ReadonlyMap<string, string>;
  nextLookup: CanonicalAccountRouteLookup;
  previousAliases?: ReadonlyMap<string, EntityId>;
}): Map<string, EntityId> {
  const nextAliases = new Map(previousAliases ?? []);
  const currentSlugs = new Set(nextLookup.idToSlug.values());

  for (const [slug, accountId] of nextAliases) {
    if (
      currentSlugs.has(slug) ||
      !nextLookup.normalizedIdToId.has(normalizeId(accountId))
    ) {
      nextAliases.delete(slug);
    }
  }

  for (const [normalizedId, previousSlug] of previousIdToSlug) {
    const currentSlug = nextLookup.idToSlug.get(normalizedId);
    const currentAccountId = nextLookup.normalizedIdToId.get(normalizedId);

    if (!currentSlug || !currentAccountId || !previousSlug) continue;
    if (previousSlug === currentSlug) continue;
    if (currentSlugs.has(previousSlug)) continue;

    nextAliases.set(previousSlug, currentAccountId);
  }

  return nextAliases;
}

export function mergeAccountRouteLookup(
  nextLookup: CanonicalAccountRouteLookup,
  legacyAliases?: ReadonlyMap<string, EntityId>,
): AccountRouteLookup {
  const slugToId = new Map(nextLookup.slugToId);

  for (const [legacySlug, accountId] of legacyAliases ?? []) {
    if (!slugToId.has(legacySlug)) {
      slugToId.set(legacySlug, accountId);
    }
  }

  return {
    idToSlug: new Map(nextLookup.idToSlug),
    slugToId,
  };
}
