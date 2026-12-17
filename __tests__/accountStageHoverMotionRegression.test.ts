import { describe, expect, it } from "bun:test";

const accountCardsCss = await Bun.file(
  "src/components/AccountCardsView.css",
).text();

describe("account row stage hover motion", () => {
  it("keeps row stage controls and dropdown icons motionless on hover", () => {
    expect(accountCardsCss).toContain(".account-row .stage-clickable,");
    expect(accountCardsCss).toContain(".account-row .stage-clickable *,");
    expect(accountCardsCss).toContain(".inline-stage-dropdown__option,");
    expect(accountCardsCss).toContain(".inline-stage-dropdown__option * {");
    expect(accountCardsCss).toContain("transform: none;\n  transition: none;");
  });
});
