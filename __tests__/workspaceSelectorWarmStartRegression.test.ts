import { describe, expect, it } from "bun:test";

const leftNavSrc = await Bun.file("src/components/layout/LeftNav.tsx").text();

describe("workspace selector warm-start loading behavior", () => {
  it("keeps workspace selector in loading mode during unauthenticated hydration", () => {
    const unauthStart = leftNavSrc.indexOf("if (!isAuthenticated) {");
    expect(unauthStart).toBeGreaterThanOrEqual(0);

    const unauthEnd = leftNavSrc.indexOf("return;", unauthStart);
    expect(unauthEnd).toBeGreaterThan(unauthStart);

    const unauthBlock = leftNavSrc.slice(unauthStart, unauthEnd);
    expect(unauthBlock).toContain("setHasLoadedWorkspaceState(false)");
    expect(unauthBlock).not.toContain("setHasLoadedWorkspaceState(true)");
  });

  it("resets loaded state before fetching authenticated workspace data", () => {
    const loadStateStart = leftNavSrc.indexOf("const loadWorkspaceState = useCallback(async () => {");
    expect(loadStateStart).toBeGreaterThanOrEqual(0);

    const preFetchRegion = leftNavSrc.slice(loadStateStart, leftNavSrc.indexOf("try {", loadStateStart));
    expect(preFetchRegion).toContain("setHasLoadedWorkspaceState(false)");
  });
});
