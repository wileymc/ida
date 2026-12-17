import { describe, expect, it } from "bun:test";
import { hasGongDurationSource } from "../src/utils/sessionMetadata";

describe("session duration metadata", () => {
  it("identifies Gong as the duration source", () => {
    expect(hasGongDurationSource('{"durationSource":"gong"}')).toBe(true);
    expect(
      hasGongDurationSource(
        '{"autoCreated":true,"durationSource":"gong","startTime":"2026-07-25"}',
      ),
    ).toBe(true);
  });

  it("ignores other or malformed metadata", () => {
    expect(hasGongDurationSource('{"durationSource":"recording"}')).toBe(false);
    expect(hasGongDurationSource("{}")).toBe(false);
    expect(hasGongDurationSource("not-json")).toBe(false);
    expect(hasGongDurationSource(null)).toBe(false);
  });
});
