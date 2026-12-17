import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  isAccountEmailEnabled,
  workspaceFeaturesKey,
} from "../src/lib/workspaceFeatures";

describe("workspace account email rollout", () => {
  it("requires an explicit boolean true; missing and malformed settings stay off", () => {
    for (const config of [
      undefined,
      null,
      {},
      false,
      { account_email_enabled: false },
      { account_email_enabled: "true" },
      { account_email_enabled: 1 },
    ]) {
      expect(isAccountEmailEnabled(config)).toBe(false);
    }
    expect(isAccountEmailEnabled({ account_email_enabled: true })).toBe(true);
    expect(workspaceFeaturesKey("one")).not.toEqual(
      workspaceFeaturesKey("two"),
    );
  });

  it("gates the production mount, fails closed, and removes disabled workspace email caches", () => {
    const read = (path: string) => readFileSync(path, "utf8");
    const app = read("src/App.tsx");
    const overview = read("src/components/AccountOverview.tsx");
    const overviewCss = read("src/components/AccountOverview.css");
    const hook = read("src/lib/workspaceFeatures.ts");
    expect(overview).toContain("workspaceAccountEmailEnabled &&");
    expect(hook).toContain(
      "!query.isError && isAccountEmailEnabled(query.data)",
    );
    expect(hook).toContain("client.cancelQueries");
    expect(hook).toContain("client.removeQueries");
    expect(hook).toContain("refetchInterval: 30_000");
    expect(app).toContain('"get_workspace_features"');
    expect(app).toContain("...workspaceFeaturesKey(activeVaultId)");
    expect(app).toContain("workspaceFeatureQueryKey");
    expect(overviewCss).toContain("scrollbar-gutter: stable");
    const server = read("server/src/oauth.rs");
    expect(server).toContain("account_email_enabled(vault_id)");
    expect(read("crates/auth/src/lib.rs")).toContain(
      '"feature_disabled" => StatusCode::FORBIDDEN',
    );
    for (const cmd of [
      "get_workspace_features",
      "get_admin_workspace_features",
      "update_admin_workspace_features",
    ]) {
      expect(read("src/lib/platform.ts")).toContain(`case "${cmd}"`);
      expect(read("src-tauri/src/lib.rs")).toContain(`async fn ${cmd}`);
    }
  });
});
