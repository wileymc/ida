import { describe, expect, it } from "bun:test";

const accountQuerySrc = await Bun.file(
  "src/hooks/queries/useAccountsQuery.ts",
).text();
const accountOverviewSrc = await Bun.file(
  "src/components/AccountOverview.tsx",
).text();
const accountCardsSrc = await Bun.file(
  "src/components/AccountCardsView.tsx",
).text();

describe("account priority cache updates", () => {
  it("updates every cached identifier for workspace-scoped account details", () => {
    expect(accountQuerySrc).toContain(
      "getCachedAccountIdentifiers(queryClient, accountId)",
    );
    expect(accountQuerySrc).toContain("matchingDetailKeys");
    expect(accountQuerySrc).toContain("{ priority: updates.priority }");
    expect(accountQuerySrc).toContain("payload.clear_priority = true");
  });

  it("routes detail and list priority edits through the shared mutation", () => {
    expect(accountOverviewSrc).toContain(
      "await updateAccountMutation.mutateAsync({",
    );
    expect(accountOverviewSrc).toContain("updates: { priority: newPriority }");
    expect(accountCardsSrc).toContain(
      "const updateAccountMutation = useUpdateAccountMutation();",
    );
    expect(accountCardsSrc).toContain("updates: { priority: newPriority }");
  });
});
