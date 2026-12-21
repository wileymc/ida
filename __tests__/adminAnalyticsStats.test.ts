import { expect, it } from "bun:test";
import { invoke } from "../src/lib/platform";
import { parseAdminAnalyticsStats } from "../src/utils/adminAnalyticsStats";

const totals = { total_events: 12, events_today: 2 };

it("preserves valid breakdowns including an empty list", () => {
  for (const event_breakdown of [[], [{ event_type: "open", count: 12 }]]) {
    const stats = { ...totals, event_breakdown };
    expect(parseAdminAnalyticsStats(stats)).toEqual(stats);
  }
});

it("keeps totals available when the breakdown is missing or malformed", () => {
  for (const event_breakdown of [undefined, null, {}, [null]]) {
    expect(parseAdminAnalyticsStats({ ...totals, event_breakdown }))
      .toEqual({ ...totals, event_breakdown: null });
  }
});

it("rejects an error payload even with a successful HTTP status", () => {
  expect(() => parseAdminAnalyticsStats({ error: "unavailable" })).toThrow();
});

it("rejects JSON HTTP errors before they reach the analytics dashboard", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => Response.json({ error: "denied" }, { status: 403 })) as typeof fetch;
    await expect(invoke("get_admin_analytics_stats")).rejects.toThrow("HTTP 403");
  } finally {
    globalThis.fetch = original;
  }
});
