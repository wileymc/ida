import { describe, expect, it } from "bun:test";
import {
  buildAccountShareLink,
  buildTaskShareLink,
  getCurrentVaultSlugFromPathname,
  getWorkspaceUrlPrefix,
} from "../src/utils/shareLinks";

describe("shareLinks", () => {
  it("builds account links on the configured webapp origin", () => {
    expect(
      buildAccountShareLink("contoso", "/example/accounts/contoso"),
    ).toBe("http://localhost:5173/example/accounts/contoso");
  });

  it("does not copy the current Tauri origin into account links", () => {
    expect(
      buildAccountShareLink("contoso", "/example/accounts/contoso"),
    ).not.toContain("tauri://localhost");
  });

  it("uses the public webapp host for workspace URL labels", () => {
    expect(getWorkspaceUrlPrefix()).toBe("localhost:5173/");
  });

  it("uses the vault from the current path and encodes route params", () => {
    expect(
      buildAccountShareLink("Acme & Co", "/Example Team/accounts/acme"),
    ).toBe("http://localhost:5173/example-team/accounts/Acme%20%26%20Co");
  });

  it("keeps task links on the webapp origin too", () => {
    expect(buildTaskShareLink(123, "/example/tasks/123")).toBe(
      "http://localhost:5173/example/tasks/123",
    );
  });

  it("falls back to workspace when no vault slug is present", () => {
    expect(getCurrentVaultSlugFromPathname("/")).toBe("workspace");
  });
});
