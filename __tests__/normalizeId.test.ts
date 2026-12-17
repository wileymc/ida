import { describe, expect, it } from "bun:test";
import { normalizeId } from "../src/lib/platform";

describe("normalizeId", () => {
  it("converts number to string", () => {
    expect(normalizeId(42)).toBe("42");
  });

  it("keeps string as string", () => {
    expect(normalizeId("42")).toBe("42");
  });

  it("returns empty string for null", () => {
    expect(normalizeId(null)).toBe("");
  });

  it("returns empty string for undefined", () => {
    expect(normalizeId(undefined)).toBe("");
  });

  it("handles UUID strings", () => {
    const uuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
    expect(normalizeId(uuid)).toBe(uuid);
  });

  it("handles zero", () => {
    expect(normalizeId(0)).toBe("0");
  });

  it("handles negative numbers", () => {
    expect(normalizeId(-1)).toBe("-1");
  });

  describe("mixed ID comparisons", () => {
    it("string '42' matches number 42", () => {
      expect(normalizeId("42")).toBe(normalizeId(42));
    });

    it("string '0' matches number 0", () => {
      expect(normalizeId("0")).toBe(normalizeId(0));
    });

    it("string '123456' matches number 123456", () => {
      expect(normalizeId("123456")).toBe(normalizeId(123456));
    });

    it("string UUID does not match number", () => {
      expect(normalizeId("abc-123")).not.toBe(normalizeId(123));
    });

    it("both null and undefined normalize to the same empty string", () => {
      expect(normalizeId(null)).toBe(normalizeId(undefined));
    });
  });

  describe("simulated task/talk_track ID lookups", () => {
    const items = [
      { id: 42, title: "Task A" },
      { id: "100", title: "Task B" },
      { id: "uuid-abc", title: "Task C" },
    ];

    it("finds item by number when stored as number", () => {
      const target = normalizeId(42);
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found?.title).toBe("Task A");
    });

    it("finds item by string when stored as number", () => {
      const target = normalizeId("42");
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found?.title).toBe("Task A");
    });

    it("finds item by number when stored as string", () => {
      const target = normalizeId(100);
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found?.title).toBe("Task B");
    });

    it("finds item by string when stored as string", () => {
      const target = normalizeId("100");
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found?.title).toBe("Task B");
    });

    it("finds UUID item by string", () => {
      const target = normalizeId("uuid-abc");
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found?.title).toBe("Task C");
    });

    it("does not find mismatched ID", () => {
      const target = normalizeId(999);
      const found = items.find((item) => normalizeId(item.id) === target);
      expect(found).toBeUndefined();
    });
  });

  describe("query key segment matching", () => {
    function queryKeyContainsSegment(queryKey: unknown, segment: string): boolean {
      if (Array.isArray(queryKey)) {
        return queryKey.some((value) => queryKeyContainsSegment(value, segment));
      }
      return String(queryKey) === segment;
    }

    it("matches string segment in query key", () => {
      expect(queryKeyContainsSegment(["accounts", "tasks", "42"], "tasks")).toBe(true);
    });

    it("matches number segment as string in query key", () => {
      expect(queryKeyContainsSegment(["accounts", "detail", 42], "42")).toBe(true);
    });

    it("matches string segment as string in query key", () => {
      expect(queryKeyContainsSegment(["accounts", "detail", "42"], "42")).toBe(true);
    });

    it("does not match unrelated segment", () => {
      expect(queryKeyContainsSegment(["accounts", "detail", 42], "notes")).toBe(false);
    });

    it("handles nested arrays", () => {
      expect(queryKeyContainsSegment([["accounts"], ["tasks", 42]], "42")).toBe(true);
    });
  });
});
