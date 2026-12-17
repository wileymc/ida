import { describe, expect, it } from "bun:test";
import {
  buildSessionsPagedQueryKey,
  canReuseSessionsPagedData,
  getSessionsPagedQueryVaultId,
} from "../src/lib/sessionQueryDefaults";

const preferences = {
  includeShared: false,
  accountId: null,
  filterOption: "all" as const,
  timeFilter: "all" as const,
  sortOption: "date-desc" as const,
  searchQuery: "",
};

describe("session workspace loading boundaries", () => {
  it("retains data for refinements within the same workspace", () => {
    const previousKey = buildSessionsPagedQueryKey({
      ...preferences,
      activeVaultId: "vault-a",
      searchQuery: "quarterly",
    });

    expect(getSessionsPagedQueryVaultId(previousKey)).toBe("vault-a");
    expect(canReuseSessionsPagedData(previousKey, "vault-a")).toBe(true);
  });

  it("never exposes rows from the previous workspace", () => {
    const previousKey = buildSessionsPagedQueryKey({
      ...preferences,
      activeVaultId: "vault-a",
    });

    expect(canReuseSessionsPagedData(previousKey, "vault-b")).toBe(false);
    expect(canReuseSessionsPagedData(["sessions", "detail", "1"], "vault-a")).toBe(false);
  });

  it("primes a bounded local page before committing the workspace switch", async () => {
    const leftNavSource = await Bun.file(
      "src/components/layout/LeftNav.tsx",
    ).text();
    const preloadStart = leftNavSource.indexOf(
      'const initialSessionsPage = await invoke<SessionPageResult>(\n          "get_sessions_page"',
    );
    const switchCommit = leftNavSource.indexOf(
      'await invoke("set_active_vaults"',
      preloadStart,
    );
    const routeReveal = leftNavSource.indexOf(
      "onWorkspaceSwitch?.({",
      switchCommit,
    );

    expect(preloadStart).toBeGreaterThanOrEqual(0);
    expect(switchCommit).toBeGreaterThan(preloadStart);
    expect(routeReveal).toBeGreaterThan(switchCommit);
    expect(leftNavSource).toContain(
      "const WORKSPACE_SWITCH_INITIAL_SESSION_COUNT = 40",
    );
  });

  it("does not reuse supporting account data across workspaces", async () => {
    const accountsQuerySource = await Bun.file(
      "src/hooks/queries/useAccountsQuery.ts",
    ).text();

    expect(accountsQuerySource).toContain(
      "return previousVaultId === activeVaultId ? previousData : undefined",
    );
  });
});
