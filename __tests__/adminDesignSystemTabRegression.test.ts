import { describe, expect, it } from "bun:test";

const dashboard = await Bun.file(
  "src/components/AdminAnalyticsDashboard.tsx",
).text();
const appEntry = await Bun.file("src/main.tsx").text();

describe("admin design system isolation", () => {
  it("does not expose or embed the design system in admin", () => {
    expect(dashboard).not.toContain('"design-system"');
    expect(dashboard).not.toContain("PanelHeaderButtonsCatalog");
    expect(dashboard).not.toContain("Design system");
  });

  it("keeps the standalone design system catalog", () => {
    expect(appEntry).toContain('startsWith("/design-system")');
    expect(appEntry).toContain("<PanelHeaderButtonsCatalog />");
  });
});
