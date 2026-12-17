import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();
const layoutSrc = await Bun.file("src/components/layout/NewLayout.tsx").text();
const leftNavSrc = await Bun.file("src/components/layout/LeftNav.tsx").text();
const leftNavCss = await Bun.file("packages/ui/styles/LeftNav.css").text();

describe("left nav new entity menu", () => {
  it("offers meeting, account, and task creation", () => {
    expect(leftNavSrc).toContain("New Meeting");
    expect(leftNavSrc).toContain("New Account");
    expect(leftNavSrc).toContain("New Task");
    expect(leftNavSrc).toContain("onNewSession?.()");
    expect(leftNavSrc).toContain("onNewAccount?.()");
    expect(leftNavSrc).toContain("onNewTask?.()");
  });

  it("passes every creation action through the shared layout", () => {
    expect(layoutSrc).toContain("onNewAccount={onNewAccount}");
    expect(layoutSrc).toContain("onNewTask={onNewTask}");
    expect(appSrc).toContain("onNewAccount={() => setShowNewAccountModal(true)}");
    expect(appSrc).toContain("onNewTask={() => setShowNewTaskModal(true)}");
  });

  it("gives the plus trigger a distinct surface", () => {
    expect(leftNavCss).toContain(".nav-new-entity-btn.header-action-button");
    expect(leftNavCss).toContain("background: var(--surface-1)");
  });

  it("uses an opaque menu surface", () => {
    expect(leftNavCss).toContain(
      "background: var(--leftnav-menu-surface, var(--surface-2))",
    );
    expect(leftNavCss).toContain("--leftnav-menu-surface: var(--dropdown-menu-surface,");
    expect(leftNavCss).toContain(".left-nav-header {\n  position: relative;\n  z-index: 10");
  });
});
