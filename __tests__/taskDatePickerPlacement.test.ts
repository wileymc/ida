import { describe, expect, it } from "bun:test";
import { getTaskDatePickerPopoverPlacement } from "../src/components/tasks/taskDatePickerPlacement";

describe("task date picker popover placement", () => {
  it("anchors upward popovers to the trigger instead of the viewport top", () => {
    const placement = getTaskDatePickerPopoverPlacement(
      {
        top: 720,
        bottom: 748,
        left: 520,
      },
      {
        width: 1280,
        height: 800,
      },
    );

    expect(placement.openAbove).toBe(true);
    expect(placement.style.bottom).toBe(88);
    expect(placement.style.top).toBeUndefined();
    expect(placement.style.maxHeight).toBe(692);
  });

  it("keeps downward popovers anchored below the trigger", () => {
    const placement = getTaskDatePickerPopoverPlacement(
      {
        top: 120,
        bottom: 148,
        left: 520,
      },
      {
        width: 1280,
        height: 800,
      },
    );

    expect(placement.openAbove).toBe(false);
    expect(placement.style.top).toBe(156);
    expect(placement.style.bottom).toBeUndefined();
  });
});
