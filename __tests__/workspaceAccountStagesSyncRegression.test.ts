import { describe, expect, it } from "bun:test";

const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();

describe("workspace account stages cloud parity", () => {
  it("syncs account stage updates to cloud in web mode", () => {
    expect(browserPlatformSrc).toContain('case "set_workspace_account_stages":');
    expect(browserPlatformSrc).toContain('/api/sync/vault/${encodeURIComponent(activeVaultId)}/register');
    expect(browserPlatformSrc).toContain("account_stages: accountStages");
  });

  it("hydrates workspace config account stages from active cloud vault", () => {
    expect(browserPlatformSrc).toContain('case "get_workspace_config":');
    expect(browserPlatformSrc).toContain("const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig()");
    expect(browserPlatformSrc).toContain("const cloudVaults = await fetchBrowserCloudVaults()");
    expect(browserPlatformSrc).toContain("account_stages: cloudAccountStages");
  });
});
