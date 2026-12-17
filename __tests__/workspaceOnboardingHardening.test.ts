import { describe, expect, it } from "bun:test";

/**
 * Regression tests for hardened workspace onboarding contracts.
 *
 * These tests intentionally assert source-level behavior in App.tsx because
 * the onboarding flow is implemented in a large effect/callback chain.
 */

describe("workspace onboarding hardening", () => {
  it("supports dev-only force flags for repeatable onboarding tests", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("ida.dev.forceWorkspaceOnboarding");
    expect(source).toContain("ida.dev.forceWorkspaceOnboarding.once");
    expect(source).toContain("setShowCreateWorkspaceSplash(true)");
  });

  it("keeps an already-active workspace even when org workspaces exist", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("const hasOrgVaults = resolvedCloudVaults.some");
    expect(source).not.toContain("if (hasOrgVaults && !desiredActiveIsOrg)");
    expect(source).toContain("allowedCloudVaultIds.has(desiredActiveVaultId)");
    expect(source).toContain("setHasJoinedWorkspaceVault(true)");
  });

  it("still requires explicit onboarding when org workspaces exist and no active selection is set", async () => {
    const source = await Bun.file("src/App.tsx").text();

    const orgGateIndex = source.indexOf("if (hasOrgVaults) {");
    const personalFallbackIndex = source.indexOf("const preferredPersonal =");

    expect(orgGateIndex).toBeGreaterThan(-1);
    expect(personalFallbackIndex).toBeGreaterThan(-1);
    expect(orgGateIndex).toBeLessThan(personalFallbackIndex);
    expect(source).toContain("Force explicit join/create choice during onboarding");
  });

  it("auto-joins URL-targeted workspaces by importing and activating the routed vault", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("if (targetVaultSlug)");
    expect(source).toContain("if (vault.vault_id === targetVaultSlug) return true");
    expect(source).toContain("import_cloud_vault");
    expect(source).toContain("setShowCreateWorkspaceSplash(false)");
  });

  it("keeps a route-matched local workspace active when cloud vault registration lags", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("Cloud registration can lag immediately after workspace creation.");
    expect(source).toContain("const matchedLocalVault = localVaults.find");
    expect(source).toContain("const localSlug = normalizeVaultSlug(vault.slug);");
    expect(source).toContain("const localNameSlug = normalizeVaultSlug(vault.name);");
    expect(source).toContain("vault_id: matchedLocalVault.id");
  });

  it("falls back to local vaults when cloud vault listing is unavailable", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("if (cloudVaults === null)");
    expect(source).toContain("desiredActiveLocal ?? localVaults[0] ?? null;");
    expect(source).toContain("setHasJoinedWorkspaceVault(true)");
    expect(source).toContain("setShowCreateWorkspaceSplash(false)");
  });

  it("falls back to get_vault metadata when list APIs lag", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain('await invoke<{');
    expect(source).toContain('>("get_vault", { vaultId: desiredActiveVaultId })');
    expect(source).toContain("const desiredSlug = normalizeVaultSlug(desiredVault?.slug);");
  });

  it("accepts a just-created workspace slug before calling resolve_cloud_vault_by_slug", async () => {
    const source = await Bun.file("src/App.tsx").text();

    const localMatchIndex = source.indexOf("const localMatchedVault = localVaults.find");
    const resolveIndex = source.indexOf("const resolution = await invoke<WorkspaceSlugResolution>");

    expect(localMatchIndex).toBeGreaterThan(-1);
    expect(resolveIndex).toBeGreaterThan(-1);
    expect(localMatchIndex).toBeLessThan(resolveIndex);
    expect(source).toContain("localMatchedVault.id === desiredActiveVaultId");
  });

  it("keeps URL-mismatch users in explicit onboarding instead of silent fallback", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("URL specified a workspace, but it was not found in this user's cloud vaults");
    expect(source).toContain("resolve_cloud_vault_by_slug");
    expect(source).toContain("setWorkspaceAccessError({");
    expect(source).toContain("workspace-access-denied");
    expect(source).toContain("workspace-not-found");
    expect(source).toContain("setShowCreateWorkspaceSplash(false)");
  });

  it("renders an authentication error page with distinct account and access messages", async () => {
    const source = await Bun.file("src/App.tsx").text();

    expect(source).toContain("shouldShowWorkspaceUnauthorizedPage");
    expect(source).toContain("Authentication error");
    expect(source).toContain("This account does not exist.");
    expect(source).toContain("This workspace does not exist.");
    expect(source).toContain("You don't have access to this workspace.");
  });

  it("conditionally routes through profile onboarding when required", async () => {
    const appSource = await Bun.file("src/App.tsx").text();
    const splashSource = await Bun.file("src/components/CreateWorkspaceSplash.tsx").text();

    expect(appSource).toContain("showProfileOnboardingSplash");
    expect(appSource).toContain("workspace?.source === \"created\"");
    expect(appSource).toContain("isUserProfileOnboardingRequired(userInfo)");
    expect(appSource).toContain("if (workspace?.vaultSlug) {");
    expect(appSource).toContain("pendingWorkspaceSlugAfterProfileRef.current = workspace.vaultSlug;");
    expect(appSource).toContain("pendingWorkspaceVaultIdAfterProfileRef.current =");
    expect(appSource).toContain("workspace.vaultId ?? null;");
    expect(appSource).toContain('void navigate({ to: "/setup/profile", replace: true });');
    expect(appSource).toContain("navigateToVaultAfterSetup(workspace.vaultSlug, workspace.vaultId);");
    expect(appSource).toContain("const pendingWorkspaceSlug = pendingWorkspaceSlugAfterProfileRef.current;");
    expect(appSource).toContain("const pendingWorkspaceVaultId =");
    expect(appSource).toContain("pendingWorkspaceVaultIdAfterProfileRef.current;");
    expect(appSource).toContain("pendingWorkspaceVaultIdAfterProfileRef.current = null;");
    expect(appSource).toContain("pendingWorkspaceVaultId ?? undefined");
    expect(appSource).toContain("const handleProfileOnboardingComplete = useCallback(async () => {");
    expect(appSource).toContain("isSetupOnboardingActive");
    expect(splashSource).not.toContain("forceProfileOnboarding");
  });

  it("prefers the local workspace slug over a cloud lookup fallback after create", async () => {
    const splashSource = await Bun.file("src/components/CreateWorkspaceSplash.tsx").text();

    expect(splashSource).toContain("localWorkspaceSlug?: string | null");
    expect(splashSource).toContain("const normalizedLocalSlug = normalizeWorkspaceRouteSlug(localWorkspaceSlug);");
    expect(splashSource).toContain("if (normalizedLocalSlug) {");
    expect(splashSource).toContain("return normalizedLocalSlug;");
    expect(splashSource).toContain("showWorkspaceUrlField ? requestedWorkspaceSlug : null");
    expect(splashSource).toContain("deriveWorkspaceSlug(createdVault.name)");
    expect(splashSource).toContain("joinedCloudVault?.slug");
    expect(splashSource).toContain("createdVault.slug");
    expect(splashSource).toContain("source: \"created\"");
    expect(splashSource).toContain("source: \"joined\"");
    expect(splashSource).toContain("queryClient.setQueryData<WorkspaceConfig>(queryKeys.workspaceConfig.all");
    expect(splashSource).toContain("await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });");
  });

  it("covers existing-workspace joins with the global splash message", async () => {
    const indexSource = await Bun.file("index.html").text();
    const splashUtilSource = await Bun.file("src/utils/splashScreen.ts").text();
    const workspaceSplashSource = await Bun.file("src/components/CreateWorkspaceSplash.tsx").text();

    expect(indexSource).toContain('id="splash-message"');
    expect(splashUtilSource).toContain("SPLASH_MESSAGE_ELEMENT_ID");
    expect(splashUtilSource).toContain("setSplashScreenMessage");
    expect(splashUtilSource).toContain("splash.style.opacity = \"\";");
    expect(workspaceSplashSource).toContain("showSplashScreen({ message: \"Setting up your workspace\" });");
    expect(workspaceSplashSource).toContain("clearSplashScreenMessage();");
  });

  it("runs calendar bootstrap during profile onboarding and waits behind splash on continue", async () => {
    const appSource = await Bun.file("src/App.tsx").text();
    const splashSource = await Bun.file("src/components/CreateWorkspaceSplash.tsx").text();

    expect(appSource).toContain("pendingWorkspaceBootstrapPromiseRef");
    expect(appSource).toContain('workspace.source === "created"');
    expect(appSource).toContain("isDesktop()");
    expect(appSource).toContain("workspace.vaultId");
    expect(appSource).toContain("const calendarSyncCompleted = await runWithTimeout(");
    expect(appSource).toContain('"sync_calendar_event_times"');
    expect(appSource).toContain("const autoLinkCompleted = await runWithTimeout(");
    expect(appSource).toContain('"auto_link_calendar_events"');
    expect(appSource).toContain("const autoLinkRetryCompleted = await runWithTimeout(");
    expect(appSource).toContain("const pendingBootstrap = pendingWorkspaceBootstrapPromiseRef.current;");
    expect(appSource).toContain("enableManualSplashMode();");
    expect(appSource).toContain("showSplashScreen();");
    expect(appSource).toContain("await pendingBootstrap;");
    expect(appSource).toContain("clearManualSplashMode();");
    expect(appSource).toContain("hideSplashScreen();");

    expect(splashSource).toContain("void invoke(\"trigger_sync\")");
    expect(splashSource).not.toContain("runCalendarBootstrapForNewVault");
  });

  it("reserves the setup slug across onboarding and settings validators", async () => {
    const splashSource = await Bun.file("src/components/CreateWorkspaceSplash.tsx").text();
    const settingsSource = await Bun.file("src/components/settings/SettingsView.tsx").text();

    expect(splashSource).toContain('const RESERVED_WORKSPACE_SLUGS = new Set(["setup"])');
    expect(splashSource).toContain('return "That URL is reserved"');
    expect(settingsSource).toContain('const RESERVED_WORKSPACE_SLUGS = new Set(["setup"])');
    expect(settingsSource).toContain('return "That URL is reserved"');
  });
});
