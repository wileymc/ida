import { describe, expect, it } from "bun:test";

const accountCardsSrc = await Bun.file(
  "src/components/AccountCardsView.tsx",
).text();
const accountCardsCss = await Bun.file(
  "packages/ui/src/CollectionControls.css",
).text();

const sortMenuSrc = await Bun.file("packages/ui/src/SortMenu.tsx").text();

describe("accounts sort menu viewport behavior", () => {
  it("keeps Order controls outside the scrolling sort-options region", () => {
    expect(accountCardsSrc).toContain("<SortMenuContent");
    const menu = sortMenuSrc;

    const optionsStart = menu.indexOf(
      '<div className="accounts-sort-menu__options">',
    );
    const optionsEnd = menu.indexOf(
      '<div className="accounts-sort-menu__footer">',
    );
    const footer = menu.slice(optionsEnd);

    expect(optionsStart).toBeGreaterThanOrEqual(0);
    expect(optionsEnd).toBeGreaterThan(optionsStart);
    expect(footer).toContain("Order");
    expect(footer).toContain("accounts-sort-order__button");
  });

  it("scrolls only options and includes chrome in the viewport max height", () => {
    expect(accountCardsCss).toContain(
      ".accounts-dropdown__menu--portal {",
    );
    expect(accountCardsCss).toContain("box-sizing: border-box");
    expect(accountCardsCss).toContain(
      ".accounts-sort-menu__options {\n  min-height: 0;\n  overflow-y: auto;",
    );
    expect(accountCardsCss).toContain(
      ".accounts-sort-menu__footer {\n  flex: 0 0 auto;",
    );
  });

  it("never forces the sort menu taller than the available viewport", () => {
    const positionStart = accountCardsSrc.indexOf(
      "const computeMenuPosition = useCallback(",
    );
    const positionEnd = accountCardsSrc.indexOf(
      "const updateAccountAssignees",
      positionStart,
    );
    const positionLogic = accountCardsSrc.slice(positionStart, positionEnd);

    expect(positionLogic).toContain(
      "const availableHeight = openAbove ? availableAbove : availableBelow;",
    );
    expect(positionLogic).toContain(
      "const maxHeight = Math.max(0, Math.min(360, availableHeight));",
    );
    expect(positionLogic).not.toContain("Math.max(140");
    expect(accountCardsSrc).toContain(
      'window.visualViewport?.addEventListener("resize", updateSortMenuPosition)',
    );
  });
});
