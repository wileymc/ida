import { describe, expect, it } from "bun:test";

const accountOverviewCss = await Bun.file(
  "src/components/AccountOverview.css",
).text();

function cssRule(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    accountOverviewCss.match(
      new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`),
    )?.[1] ?? ""
  );
}

describe("account pinned resource actions", () => {
  it("reserves stable button slots before revealing actions", () => {
    const actions = cssRule(".pinned-resource-item__actions");
    expect(actions).toContain("min-width: max-content");
    expect(actions).toContain("visibility: hidden");
    expect(actions).toContain("pointer-events: none");
  });

  it("reveals the stable action group for pointer and keyboard users", () => {
    expect(accountOverviewCss).toMatch(
      /\.pinned-resource-item:hover \.pinned-resource-item__actions,\s*\.pinned-resource-item:focus-within \.pinned-resource-item__actions\s*\{[^}]*opacity: 1;[^}]*visibility: visible;[^}]*pointer-events: auto;/s,
    );
  });
});
