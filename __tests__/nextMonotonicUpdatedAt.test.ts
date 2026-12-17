import { describe, expect, it } from "bun:test";
import { nextMonotonicUpdatedAt } from "../src/lib/platform";

describe("nextMonotonicUpdatedAt", () => {
  it("returns current unix seconds when no previous value is provided", () => {
    const before = Math.floor(Date.now() / 1000);
    const result = nextMonotonicUpdatedAt();
    const after = Math.floor(Date.now() / 1000);
    expect(result).toBeGreaterThanOrEqual(before);
    expect(result).toBeLessThanOrEqual(after);
  });

  it("returns current unix seconds when previous value is undefined", () => {
    const result = nextMonotonicUpdatedAt(undefined);
    expect(result).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) - 1);
  });

  it("returns at least previousUpdatedAt + 1 when previous is in the future or same second", () => {
    const futureTs = Math.floor(Date.now() / 1000) + 1000;
    const result = nextMonotonicUpdatedAt(futureTs);
    expect(result).toBe(futureTs + 1);
  });

  it("returns current time when previous is well in the past", () => {
    const oldTs = Math.floor(Date.now() / 1000) - 3600;
    const result = nextMonotonicUpdatedAt(oldTs);
    expect(result).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it("strictly increases across rapid sequential edits", () => {
    const results: number[] = [];
    let prev: number | undefined;
    for (let i = 0; i < 20; i++) {
      const next = nextMonotonicUpdatedAt(prev);
      results.push(next);
      prev = next;
    }
    for (let i = 1; i < results.length; i++) {
      expect(results[i]).toBeGreaterThan(results[i - 1]);
    }
  });

  it("produces timestamps in unix seconds, not milliseconds", () => {
    const result = nextMonotonicUpdatedAt();
    // Unix seconds are ~10 digits; milliseconds would be ~13 digits
    expect(result).toBeLessThan(10_000_000_000);
    expect(result).toBeGreaterThan(1_000_000_000);
  });

  it("handles same-second edits by incrementing", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = nextMonotonicUpdatedAt(now);
    expect(result).toBe(now + 1);
  });
});
