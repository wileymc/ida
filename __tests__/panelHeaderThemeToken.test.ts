import { describe, expect, it } from "bun:test";

const appStyles = await Bun.file("src/App.css").text();
const primitiveStyles = await Bun.file("src/styles/primitives.css").text();

describe("panel header theme token", () => {
  it("derives one opaque configurable header surface from theme tokens", () => {
    expect(appStyles).toContain("--panel-header-tint: color-mix(");
    expect(appStyles).toContain("--panel-header-bg:");
    expect(appStyles).toContain("rgb(from var(--surface-2) r g b / 1)");
    expect(appStyles).toContain("background: var(--panel-header-bg);");
  });

  it("applies the token to every top-level panel header family", () => {
    for (const className of [
      ".accounts-breadcrumb-bar",
      ".sessions-breadcrumb-bar",
      ".all-account-todos__breadcrumb-bar",
      ".sources-breadcrumb-bar",
      ".talk-tracks-breadcrumb-bar",
      ".talk-tracks-header-bar",
      ".analytics-breadcrumb-bar",
      ".user-analytics-breadcrumb-bar",
    ]) {
      expect(primitiveStyles).toContain(className);
    }

    expect(primitiveStyles).toContain("position: relative;");
    expect(primitiveStyles).toContain("z-index: 10;");
    expect(primitiveStyles).toContain("isolation: isolate;");
    expect(primitiveStyles).toContain("background: var(--surface-2);");
  });
});
