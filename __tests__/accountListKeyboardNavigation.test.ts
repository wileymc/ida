import { describe, expect, it } from "bun:test";

const accountListCss = await Bun.file("src/components/AccountCardsView.css").text();
const accountLayoutsSource = await Bun.file(
  "src/components/accounts/AccountCardsLayouts.tsx",
).text();

describe("account list keyboard navigation", () => {
  it("shows the selected-row outline for immediate keyboard navigation", () => {
    expect(accountListCss).toMatch(
      /\.account-list\[data-keyboard-navigation="true"\] \.account-row:focus,\s*\.account-row:focus-visible\s*\{[\s\S]*?background: var\(--hover-bg\);[\s\S]*?outline: 2px solid var\(--accent-color\);/,
    );
    expect(accountLayoutsSource).toContain('setAttribute("data-keyboard-navigation", "true")');
    expect(accountLayoutsSource).toContain('removeAttribute("data-keyboard-navigation")');
  });

  it("keeps arrow, home, and end navigation on the row elements", () => {
    expect(accountLayoutsSource).toContain('event.key === "ArrowDown"');
    expect(accountLayoutsSource).toContain('event.key === "ArrowUp"');
    expect(accountLayoutsSource).toContain('event.key === "Home"');
    expect(accountLayoutsSource).toContain('event.key === "End"');
    expect(accountLayoutsSource).toContain("focusAccountRowFromKeyboard(nextRow)");
    expect(accountLayoutsSource).toContain("focusAccountRowFromKeyboard(prevRow)");
    expect(accountLayoutsSource).toContain("focusAccountRowFromKeyboard(firstRow ?? null)");
  });

  it("does not rescan the full account list with relational selectors on hover", () => {
    expect(accountListCss).not.toContain(".account-list:has(");
    expect(accountListCss).toContain(
      '.account-list[data-has-open-row-control="true"]',
    );
    expect(accountLayoutsSource).toContain("data-has-open-row-control=");
    expect(accountLayoutsSource).toContain("account-row--control-open");
  });

  it("does not leave row actions visible after a pointer-opened inline edit", () => {
    expect(accountListCss).not.toMatch(
      /(?:^|\n)\.account-row:focus \.account-row__actions,/,
    );
    expect(accountListCss).not.toMatch(
      /(?:^|\n)\.account-row:focus-within \.account-row__actions,/,
    );
    expect(accountListCss).toContain(
      '.account-list[data-keyboard-navigation="true"]\n  .account-row:focus .account-row__actions',
    );
    expect(accountListCss).toContain(
      '.account-list[data-keyboard-navigation="true"]\n  .account-row:focus-within .account-row__actions',
    );
  });
});
