import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORKSPACE_NAV_TAB_IDS,
  WORKSPACE_NAV_TAB_IDS,
  normalizeWorkspaceNavigationConfig,
} from "../src/lib/workspaceNavigation";

describe("workspace navigation configuration", () => {
  test("keeps configurable modules out of the default workspace tabs", () => {
    expect(normalizeWorkspaceNavigationConfig(null).enabled_tabs).toEqual(
      DEFAULT_WORKSPACE_NAV_TAB_IDS,
    );
    expect(DEFAULT_WORKSPACE_NAV_TAB_IDS).not.toContain("placeholder");
    expect(DEFAULT_WORKSPACE_NAV_TAB_IDS).not.toContain("prospects");
    expect(WORKSPACE_NAV_TAB_IDS).toContain("prospects");
  });

  test("preserves configured order and removes unknown or duplicate tabs", () => {
    expect(
      normalizeWorkspaceNavigationConfig({
        schema_version: 1,
        enabled_tabs: [
          "accounts",
          "placeholder",
          "accounts",
          "unknown",
          "home",
        ],
      }).enabled_tabs,
    ).toEqual(["accounts", "placeholder", "home"]);
  });

  test("fails safe to the complete default when a stored list is empty", () => {
    expect(
      normalizeWorkspaceNavigationConfig({ enabled_tabs: [] }).enabled_tabs,
    ).toEqual(DEFAULT_WORKSPACE_NAV_TAB_IDS);
  });
});
