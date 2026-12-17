import { describe, expect, it } from "bun:test";

const accountCardsCss = await Bun.file(
  "src/components/AccountCardsView.css",
).text();
const accountLayoutsSource = await Bun.file(
  "src/components/accounts/AccountCardsLayouts.tsx",
).text();

describe("account row responsive layout", () => {
  it("gives the account-name track a stable minimum width", () => {
    expect(accountCardsCss).toContain(
      "grid-template-columns: minmax(120px, 2.6fr)",
    );
  });

  it("hides duration and expands the name track in compact account views", () => {
    expect(accountLayoutsSource).toContain(
      'className="account-row__stat account-row__duration"',
    );
    expect(accountCardsCss).toContain(
      "@container account-view (max-width: 1100px)",
    );
    expect(accountCardsCss).toMatch(
      /@container account-view \(max-width: 1100px\)[\s\S]*?grid-template-columns: minmax\(140px, 3fr\)[\s\S]*?\.account-row__duration \{\s*display: none;/,
    );
  });
});
