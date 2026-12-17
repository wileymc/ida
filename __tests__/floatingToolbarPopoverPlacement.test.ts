import { describe, expect, it } from "bun:test";
import { getLinkPopoverPlacement } from "../src/components/notes/FloatingToolbarPlugin";

describe("floating toolbar link popover placement", () => {
  it("opens above the toolbar when the selection is near the viewport bottom", () => {
    expect(getLinkPopoverPlacement(710, 750, 142, 800)).toBe("above");
  });

  it("opens below the toolbar when there is enough room", () => {
    expect(getLinkPopoverPlacement(80, 120, 142, 800)).toBe("below");
  });

  it("uses the side with more room when neither side fits", () => {
    expect(getLinkPopoverPlacement(190, 230, 300, 400)).toBe("above");
  });
});
