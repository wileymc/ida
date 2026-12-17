import { describe, expect, it } from "bun:test";

const queryClientSrc = await Bun.file("src/lib/queryClient.ts").text();
const dashboardSrc = await Bun.file("src/components/UserInsightsDashboard.tsx").text();

describe("analytics account stage freshness", () => {
  it("uses an analytics-specific accounts cache key", () => {
    expect(queryClientSrc).toContain('analyticsList: () => [...queryKeys.accounts.all, "analyticsList"] as const');
    expect(dashboardSrc).toContain("queryKeys.accounts.analyticsList()");
    expect(dashboardSrc).not.toContain("queryKey: queryKeys.accounts.list(),\n    queryFn: () => invoke<Account[]>(\"get_all_accounts\")");
  });

  it("waits for a fresh active-vault account read before rendering account stages", () => {
    expect(dashboardSrc).toContain("enabled: !isWorkspaceConfigPending && activeVaultIds.length > 0");
    expect(dashboardSrc).toContain("staleTime: 0");
    expect(dashboardSrc).toContain('refetchOnMount: "always"');
    expect(dashboardSrc).toContain("const accountsFresh =");
    expect(dashboardSrc).toContain("Loading account stages...");
  });
});
