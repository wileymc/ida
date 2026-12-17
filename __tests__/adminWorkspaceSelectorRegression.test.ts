import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();
const layoutSrc = await Bun.file("src/components/layout/NewLayout.tsx").text();
const leftNavSrc = await Bun.file("src/components/layout/LeftNav.tsx").text();

describe("super-admin workspace selector", () => {
  it("passes the active admin access state through the layout", () => {
    expect(appSrc).toContain(
      "isAdminWorkspaceAccess={Boolean(\n                  adminWorkspaceAccess && isSuperAdmin",
    );
    expect(layoutSrc).toContain(
      "isAdminWorkspaceAccess={isAdminWorkspaceAccess}",
    );
    expect(layoutSrc).toContain(
      "onAdminWorkspaceSwitch={onAdminWorkspaceSwitch}",
    );
  });

  it("routes selector changes through the guarded admin exit flow", () => {
    expect(leftNavSrc).toContain(
      "if (isAdminWorkspaceAccess && onAdminWorkspaceSwitch)",
    );
    expect(leftNavSrc).toContain(
      "await onAdminWorkspaceSwitch({",
    );
    expect(appSrc).toContain("await exitAdminWorkspaceAccess({");
    expect(appSrc).toContain("vaultId: payload.vaultId");
  });
});
