import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();

describe("new task shortcut account prefill", () => {
  it("uses the account detail route as the global task modal's initial account", () => {
    const routeAccountStart = appSrc.indexOf(
      "const routeViewingAccountId =",
    );
    const initialValueStart = appSrc.indexOf(
      "const globalTaskModalInitialValue: TaskModalInitialValue = useMemo(",
    );
    const initialValueEnd = appSrc.indexOf(
      "const directProspectResourceParam =",
      initialValueStart,
    );
    const initialValueBlock = appSrc.slice(initialValueStart, initialValueEnd);

    expect(routeAccountStart).toBeGreaterThanOrEqual(0);
    expect(initialValueStart).toBeGreaterThan(routeAccountStart);
    const routeBlock = appSrc.slice(routeAccountStart, initialValueStart);
    expect(routeBlock).toContain("mergedRouteId");
    expect(routeBlock).toContain("resolveAccountIdentifierFromRouteParam(");
    expect(routeBlock).toContain("viewingAccountId = routeViewingAccountId");
    expect(initialValueBlock).toContain("accountId: viewingAccountId");
    expect(initialValueBlock).toContain("[viewingAccountId]");
  });

  it("passes the contextual initial value to the shortcut's global modal", () => {
    const shortcutStart = appSrc.indexOf('"new-task": () => {');
    const shortcutEnd = appSrc.indexOf('"toggle-logs-panel"', shortcutStart);
    const shortcutBlock = appSrc.slice(shortcutStart, shortcutEnd);
    const modalStart = appSrc.indexOf("{/* Global New Task Modal");
    const modalEnd = appSrc.indexOf("{showNewAccountModal", modalStart);
    const modalBlock = appSrc.slice(modalStart, modalEnd);

    expect(shortcutBlock).toContain("setShowNewTaskModal(true)");
    expect(modalBlock).toContain("initialValue={globalTaskModalInitialValue}");
  });
});
