import { describe, expect, it } from "bun:test";

import { DEFAULT_STAGE_CONFIGS, normalizeStageConfigs } from "../src/utils/accountStages";

describe("account stage defaults", () => {
  it("includes Stalled with the neutral pause treatment", () => {
    expect(DEFAULT_STAGE_CONFIGS).toContainEqual({
      name: "Stalled",
      color: "gray",
      icon: "pause",
    });
  });

  it("applies the Stalled defaults to legacy string configs", () => {
    expect(normalizeStageConfigs(["Stalled"])).toEqual([
      { name: "Stalled", color: "gray", icon: "pause" },
    ]);
  });
});
