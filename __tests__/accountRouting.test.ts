import { describe, expect, it } from "bun:test";
import {
  accountRouteParamNeedsCanonicalReplace,
  buildAccountRouteParam,
  buildCanonicalAccountRouteLookup,
  mergeAccountRouteLookup,
  reconcileLegacyAccountSlugAliases,
  resolveAccountIdentifierFromRouteParam,
} from "../src/lib/accountRouting";
import type { AccountSummary } from "../src/types";

function makeSummary(id: number, name: string, slug?: string | null): AccountSummary {
  return {
    account: {
      id,
      slug: slug ?? null,
      name,
      domain: null,
      industry: null,
      stage: null,
      stage_entered_at: null,
      disqualified_reason: null,
      estimated_deal_size: null,
      people_overrides: null,
      custom_properties: null,
      vault_id: "vault-1",
      assignees: [],
      created_at: 0,
      updated_at: 0,
    },
    activeTasksCount: 0,
    tasksCount: 0,
    totalSessionCount: 0,
    recentSessionCount: 0,
    lastActivityAt: null,
    nextCalendarEventAt: null,
  };
}

describe("accountRouting", () => {
  it("uses canonical account slugs as route params", () => {
    const lookup = buildCanonicalAccountRouteLookup([
      makeSummary(42, "Acme Co", "acme-co"),
    ]);

    expect(buildAccountRouteParam(42, lookup)).toBe("acme-co");
    expect(buildAccountRouteParam("42", lookup)).toBe("acme-co");
    expect(buildAccountRouteParam("  ", lookup)).toBe(null);
  });

  it("resolves canonical slugs and supports legacy ID route params", () => {
    const lookup = buildCanonicalAccountRouteLookup([
      makeSummary(42, "Acme Co", "acme-co"),
      makeSummary(7, "123", "123"),
    ]);

    expect(resolveAccountIdentifierFromRouteParam("acme-co", lookup)).toBe(42);
    expect(resolveAccountIdentifierFromRouteParam("42", lookup)).toBe(42);
    expect(resolveAccountIdentifierFromRouteParam("7", lookup)).toBe(7);
  });

  it("keeps the previous slug resolving after an account rename", () => {
    const beforeRename = [makeSummary(42, "Acme Co", "acme-co")];
    const beforeLookup = buildCanonicalAccountRouteLookup(beforeRename);

    const afterRename = [makeSummary(42, "Acme Inc", "acme-inc")];
    const afterLookup = buildCanonicalAccountRouteLookup(afterRename);

    const aliases = reconcileLegacyAccountSlugAliases({
      previousIdToSlug: beforeLookup.idToSlug,
      nextLookup: afterLookup,
    });
    const mergedLookup = mergeAccountRouteLookup(afterLookup, aliases);

    expect(mergedLookup.slugToId.get("acme-co")).toBe(42);
    expect(mergedLookup.slugToId.get("acme-inc")).toBe(42);
    expect(mergedLookup.idToSlug.get("42")).toBe("acme-inc");
  });

  it("does not let a legacy alias override another account's current slug", () => {
    const beforeRename = [
      makeSummary(1, "Northwind", "northwind"),
      makeSummary(2, "Southwind", "southwind"),
    ];
    const beforeLookup = buildCanonicalAccountRouteLookup(beforeRename);

    const afterRename = [
      makeSummary(1, "Southwind Enterprise", "southwind-enterprise"),
      makeSummary(2, "Southwind", "northwind"),
    ];
    const afterLookup = buildCanonicalAccountRouteLookup(afterRename);

    const aliases = reconcileLegacyAccountSlugAliases({
      previousIdToSlug: beforeLookup.idToSlug,
      nextLookup: afterLookup,
    });
    const mergedLookup = mergeAccountRouteLookup(afterLookup, aliases);

    expect(mergedLookup.slugToId.get("northwind")).toBe(2);
    expect(mergedLookup.slugToId.get("southwind")).toBe(2);
  });

  it("resolves legacy slug aliases after rename", () => {
    const beforeRename = [makeSummary(42, "Acme Co", "acme-co")];
    const beforeLookup = buildCanonicalAccountRouteLookup(beforeRename);

    const afterRename = [makeSummary(42, "Acme Inc", "acme-inc")];
    const afterLookup = buildCanonicalAccountRouteLookup(afterRename);

    const aliases = reconcileLegacyAccountSlugAliases({
      previousIdToSlug: beforeLookup.idToSlug,
      nextLookup: afterLookup,
    });

    expect(resolveAccountIdentifierFromRouteParam("acme-co", afterLookup, aliases)).toBe(42);
    expect(resolveAccountIdentifierFromRouteParam("acme-inc", afterLookup, aliases)).toBe(42);
  });

  it("detects when an account URL should be replaced with the canonical slug", () => {
    expect(accountRouteParamNeedsCanonicalReplace("acme-co", "acme-inc")).toBe(true);
    expect(accountRouteParamNeedsCanonicalReplace("42", "acme-inc")).toBe(true);
    expect(accountRouteParamNeedsCanonicalReplace("Acme Inc", "acme-inc")).toBe(false);
    expect(accountRouteParamNeedsCanonicalReplace(null, "acme-inc")).toBe(false);
  });
});
