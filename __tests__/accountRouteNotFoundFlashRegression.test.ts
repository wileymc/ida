import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();
const accountOverviewSrc = await Bun.file("src/components/AccountOverview.tsx").text();
const allAccountsTasksSrc = await Bun.file("src/components/AllAccountsTasks.tsx").text();
const accountsQuerySrc = await Bun.file("src/hooks/queries/useAccountsQuery.ts").text();
const peopleQuerySrc = await Bun.file("src/hooks/queries/usePeopleQuery.ts").text();
const platformSrc = await Bun.file("src/lib/platform.ts").text();
const serverSyncSrc = await Bun.file("server/src/sync.rs").text();
const serverDbSrc = await Bun.file("server/src/db.rs").text();

describe("account route hard-refresh not-found flash regression", () => {
  it("defers account route existence verification until account bootstrap is ready", () => {
    const effectStart = appSrc.indexOf("if (routeNavSection === \"accounts\") {");
    expect(effectStart).toBeGreaterThanOrEqual(0);

    const accountsBranch = appSrc.slice(effectStart, appSrc.indexOf("if (routeNavSection === \"tasks\"", effectStart));
    expect(accountsBranch).toContain("if (!hasBootstrappedAccountsCache)");
    expect(accountsBranch).toContain("setIsResolvingRouteEntity(false)");
  });

  it("shows account not-found only after account/workspace queries are ready", () => {
    expect(accountOverviewSrc).toContain("isFetched: hasFetchedAccount");
    expect(accountOverviewSrc).toContain("isPending: isWorkspaceConfigPending");
    expect(accountOverviewSrc).toContain("if (!account && (!hasFetchedAccount || isWorkspaceConfigPending))");
  });

  it("preloads route account overview data before startup render", () => {
    const helperStart = appSrc.indexOf("const bootstrapRouteAccountPageCache = async");
    const helperEnd = appSrc.indexOf("const bootstrapAccountsCache = async", helperStart);
    const helper = appSrc.slice(helperStart, helperEnd);
    const accountsBootstrapStart = appSrc.indexOf("const bootstrapAccountsCache = async");
    const accountsBootstrapEnd = appSrc.indexOf("const bootstrapSessionsCache = async", accountsBootstrapStart);
    const accountsBootstrap = appSrc.slice(accountsBootstrapStart, accountsBootstrapEnd);

    expect(accountsBootstrap).toContain("await bootstrapRouteAccountPageCache");
    expect(helper).toContain("const accountDetailIdentifiers =");
    expect(helper).toContain('"get_account_sessions"');
    expect(helper).toContain('"get_account_notes"');
    expect(helper).toContain('"get_account_tasks"');
    expect(helper).toContain('"get_account_pinned_resources"');
    expect(helper).toContain('"get_account_comments"');
    expect(helper).toContain('"get_account_parent"');
    expect(helper).toContain('"get_parent_account_members"');
    expect(helper).toContain('"get_account_people"');
    expect(helper).toContain("bootstrapCurrentUserWorkspaceCache(");
    expect(helper).toContain("currentUserPromise");
    expect(appSrc).toContain("const cacheWorkspaceUsersForUser = async");
    expect(appSrc).toContain("queryKeys.user.info()");
    expect(appSrc).toContain("queryKeys.workspaceUsers.byVault");
    expect(helper).toContain("queryKeys.people.byAccount");
    expect(helper).toContain("seedAccountDetailQueryData({");
    expect(helper).toContain("seedAccountIdentifierQueryData(");
    expect(helper).toContain("queryKeys.accounts.sessions");
    expect(helper).toContain("queryKeys.accounts.notes");
    expect(helper).toContain("queryKeys.accounts.tasks");
    expect(helper).toContain("queryKeys.accounts.pinnedResources");
    expect(helper).toContain("queryKeys.accounts.comments");
    expect(helper).toContain("queryKeys.accounts.parentAccount");
    expect(helper).toContain("queryKeys.accounts.parentAccountMembers");
    expect(appSrc).toContain("function buildAccountDetailIdentifiers");
    expect(appSrc).toContain("normalizeAccountRouteSlug(matchedAccount.name)");
    expect(appSrc).toContain("function accountMatchesRouteIdentifier");
    expect(appSrc).toContain("normalizeAccountRouteSlug(account.name) === normalizedRouteSlug");
    expect(appSrc).toContain("function seedAccountDetailQueryData");
    expect(appSrc).toContain("function seedAccountIdentifierQueryData");
    expect(appSrc).toContain("deepLinkAccountParam");
    expect(appSrc).toContain("buildAccountDetailIdentifiers(\n                deepLinkAccountParam");
    expect(appSrc).toContain("routeViewingAccountParam !== null\n          ? routeViewingAccountParam");
    expect(accountOverviewSrc).toContain("const routeAccountIdentifier = String(accountId)");
    expect(accountOverviewSrc).toContain("const accountPeopleId = !isDesktop()");
    expect(accountOverviewSrc).toContain("? routeAccountIdentifier");
    expect(accountsQuerySrc).toContain("export function getCachedAccountIdentifiers");
    expect(accountsQuerySrc).toContain("normalizeAccountRouteSlug(account.name)");
    expect(accountsQuerySrc).toContain("queryKeys.accounts.pinnedResources(identifier)");
    expect(peopleQuerySrc).toContain("getCachedAccountIdentifiers");
    expect(peopleQuerySrc).toContain("queryKeys.people.byAccount(vaultId, identifier)");
  });

  it("preloads route task page data before startup render", () => {
    const helperStart = appSrc.indexOf("const bootstrapRouteTasksPageCache = async");
    const helperEnd = appSrc.indexOf("const bootstrapAccountsCache = async", helperStart);
    const helper = appSrc.slice(helperStart, helperEnd);
    const accountsBootstrapStart = appSrc.indexOf("const bootstrapAccountsCache = async");
    const accountsBootstrapEnd = appSrc.indexOf("const bootstrapSessionsCache = async", accountsBootstrapStart);
    const accountsBootstrap = appSrc.slice(accountsBootstrapStart, accountsBootstrapEnd);

    expect(accountsBootstrap).toContain("await bootstrapRouteTasksPageCache");
    expect(accountsBootstrap).toContain('if (isDesktop() || routeNavSection === "tasks")');
    expect(helper).toContain('"get_tasks_page"');
    expect(helper).toContain("limit: DEFAULT_TASKS_PAGE_SIZE");
    expect(helper).toContain("filterOption: null");
    expect(helper).toContain("sortOption: DEFAULT_TASKS_SORT_OPTION");
    expect(helper).toContain("buildDefaultAllTasksPagedQueryKey(activeVaultId)");
    expect(helper).toContain("pages: [tasksPage]");
    expect(helper).toContain("pageParams: [0]");
    expect(helper).toContain("bootstrapCurrentUserWorkspaceCache(activeVaultId)");
    expect(allAccountsTasksSrc).toContain("buildAllTasksPagedQueryKey({");
    expect(allAccountsTasksSrc).toContain("DEFAULT_TASKS_PAGE_SIZE");
    expect(allAccountsTasksSrc).toContain("useTaskListPreferences(activeWorkspaceVaultId)");
  });

  it("warms tasks and paged meetings from local storage", () => {
    expect(appSrc).toContain('"get_all_account_tasks"');
    expect(appSrc).toContain('"get_sessions_page"');
    expect(appSrc).toContain("buildDefaultAllTasksPagedQueryKey(activeVaultId)");
    expect(appSrc).toContain("buildSessionsPagedQueryKey({");
    expect(appSrc).toContain("await preloadBrowserRoute()");
    expect(appSrc).toContain('routeNavSection === "sessions"');
    expect(appSrc).toContain("desktopLocalPreloadPromise");
  });

  it("resolves deep-linked task detail from the warmed all-tasks cache", () => {
    const selectedTaskStart = allAccountsTasksSrc.indexOf(
      "const selectedTask = useMemo(() => {",
    );
    const selectedTaskEnd = allAccountsTasksSrc.indexOf(
      "const isInDetailMode",
      selectedTaskStart,
    );
    const selectedTaskBlock = allAccountsTasksSrc.slice(
      selectedTaskStart,
      selectedTaskEnd,
    );

    expect(selectedTaskBlock).toContain("taskQueryClient.getQueryData<AccountTaskWithAccount[]>");
    expect(selectedTaskBlock).toContain("queryKeys.accounts.allTasks()");
    expect(selectedTaskBlock).toContain("lastSelectedTaskRef.current = cachedTask");
  });

  it("replaces account detail URLs when the canonical account slug changes", () => {
    const effectStart = appSrc.indexOf("accountRouteParamNeedsCanonicalReplace(");
    expect(effectStart).toBeGreaterThanOrEqual(0);

    const effectBlock = appSrc.slice(effectStart, appSrc.indexOf("const handleTaskRouteChange", effectStart));
    expect(effectBlock).toContain('to: "/$vaultSlug/accounts/$accountSlug/notes"');
    expect(effectBlock).toContain('to: "/$vaultSlug/accounts/$accountSlug"');
    expect(effectBlock).toContain("replace: true");
  });

  it("falls back to cloud account route resolution before declaring an account missing", () => {
    expect(platformSrc).toContain("fetchBrowserRouteAccountFromCloud");
    expect(platformSrc).toContain("accounts/resolve-by-route?identifier=");
    expect(platformSrc).toContain("localdb.put(localdb.STORE_ACCOUNTS, localAccount)");
    expect(platformSrc).toContain("const cloudAccount = await fetchBrowserRouteAccountFromCloud");
    expect(serverSyncSrc).toContain("resolve_vault_account_by_route");
    expect(serverSyncSrc).toContain('"/vault/{vault_id}/accounts/resolve-by-route"');
    expect(serverDbSrc).toContain("get_vault_account_by_route_identifier");
    expect(serverDbSrc).toContain("normalize_route_slug");
  });
});
