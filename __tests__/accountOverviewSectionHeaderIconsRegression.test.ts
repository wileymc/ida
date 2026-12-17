import { describe, expect, it } from "bun:test";

const accountOverviewCss = await Bun.file(
  "src/components/AccountOverview.css",
).text();
const accountEmailSection = await Bun.file(
  "src/components/AccountEmailSection.tsx",
).text();

describe("account overview section header icons", () => {
  it("uses one shared 14px size for every section title icon", () => {
    expect(accountOverviewCss).toContain(
      "--account-overview-section-header-icon-size: 14px;",
    );
    expect(accountOverviewCss).toMatch(
      /\.account-panel__section-header svg \{[\s\S]*?width: var\(--account-overview-section-header-icon-size\);[\s\S]*?height: var\(--account-overview-section-header-icon-size\);/,
    );
    expect(accountEmailSection).toContain("<LuMail /> Email");
    expect(accountEmailSection).not.toContain("<LuMail size={16} /> Email");
  });
});
