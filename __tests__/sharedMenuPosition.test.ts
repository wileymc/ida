import { describe, expect, it } from "bun:test";
import { getSubmenuPosition } from "../src/components/shared/menuPosition";

const viewport = {
  width: 260,
  preferredMaxHeight: 360,
  viewportWidth: 1200,
  viewportBottom: 800,
  viewportPadding: 8,
};

describe("shared submenu placement", () => {
  it("joins the submenu to the trigger when there is room on the right", () => {
    expect(
      getSubmenuPosition({ top: 100, left: 200, right: 420 }, viewport),
    ).toEqual({ top: 100, left: 419, maxHeight: 360, side: "right" });
  });

  it("flips left and stays joined when the right edge would overflow", () => {
    expect(
      getSubmenuPosition({ top: 100, left: 900, right: 1120 }, viewport),
    ).toEqual({ top: 100, left: 641, maxHeight: 360, side: "left" });
  });

  it("clamps tall submenus inside the safe viewport", () => {
    expect(
      getSubmenuPosition(
        { top: 720, left: 200, right: 420 },
        { ...viewport, viewportBottom: 760 },
      ),
    ).toEqual({ top: 392, left: 419, maxHeight: 360, side: "right" });
  });
});
