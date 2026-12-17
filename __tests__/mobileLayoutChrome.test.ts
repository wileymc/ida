import { describe, expect, it } from "bun:test";

const layoutSource = await Bun.file("src/components/layout/NewLayout.tsx").text();
const layoutStyles = await Bun.file("packages/ui/styles/NewLayout.css").text();

describe("mobile workspace chrome", () => {
  it("does not mount the desktop status bar in the mobile layout", () => {
    expect(layoutSource).toContain(
      "const hasBottomBar = Boolean(bottomBar) && !isMobileLayout;",
    );
  });

  it("does not reserve an empty bottom strip around mobile pages", () => {
    expect(layoutStyles).toMatch(
      /\.new-layout\.mobile-layout\s*\{[^}]*padding-bottom:\s*0;/,
    );
  });
});
