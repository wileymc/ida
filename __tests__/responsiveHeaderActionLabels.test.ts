import { describe, expect, it } from "bun:test";
import { shouldShowHeaderActionLabels } from "../src/components/shared/useResponsiveHeaderActionLabels";

describe("responsive header action labels", () => {
  it("keeps actions compact at and below a page's breakpoint", () => {
    expect(shouldShowHeaderActionLabels(640, 960)).toBe(false);
    expect(shouldShowHeaderActionLabels(960, 960)).toBe(false);
  });

  it("shows text labels above a page's breakpoint", () => {
    expect(shouldShowHeaderActionLabels(961, 960)).toBe(true);
    expect(shouldShowHeaderActionLabels(951, 950)).toBe(true);
    expect(shouldShowHeaderActionLabels(981, 980)).toBe(true);
  });
});
