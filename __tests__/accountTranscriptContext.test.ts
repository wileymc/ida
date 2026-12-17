import { describe, expect, it } from "bun:test";
import { buildAccountTranscriptContext, extractAccountIdFromViewContext } from "../src/utils/accountTranscriptContext";

const meeting = (id: string, account_id = "acme") => ({
  id, account_id, title: `Call ${id}`, calendar_event_summary: null, created_at: 1_700_000_000,
});

describe("account transcript context", () => {
  it("recognizes account overview, notes, and legacy numeric IDs without confusing session IDs", () => {
    expect(extractAccountIdFromViewContext('Viewing account "Acme" (Account ID: acme).')).toBe("acme");
    expect(extractAccountIdFromViewContext('Viewing notes for account "Acme" (Account ID: acme).')).toBe("acme");
    expect(extractAccountIdFromViewContext("Viewing account (ID: 123)." )).toBe("123");
    expect(extractAccountIdFromViewContext("Viewing a session (ID: 123)." )).toBeNull();
  });

  it("reads more than the five recent meetings while excluding other accounts", async () => {
    const reads: string[] = [];
    const context = await buildAccountTranscriptContext("acme", [
      ...Array.from({ length: 8 }, (_, i) => meeting(String(i))),
      meeting("private", "other"),
    ], async (id) => {
      reads.push(id);
      return [{ speaker: "Customer", content: `Budget decision from ${id}`, timestamp: 1 }];
    }, "What budget decisions came up across all calls?");
    expect(reads).toHaveLength(8);
    expect(reads).not.toContain("private");
    expect(context).toContain("Linked meetings: 8");
    expect(context).toContain("Call 7 (Session ID: 7, Date: 2023-11-14)");
    expect(context).toContain("[Customer]: Budget decision from 7");
  });

  it("reports missing and failed transcripts while retaining successful meetings", async () => {
    const context = await buildAccountTranscriptContext("acme", [meeting("ok"), meeting("empty"), meeting("failed")], async (id) => {
      if (id === "failed") throw new Error("unavailable");
      if (id === "empty") return [];
      return [{ speaker: "Alex", content: "I will send the proposal.", timestamp: 1 }];
    }, "Summarize the calls");
    expect(context).toContain("No stored transcript: 1");
    expect(context).toContain("Transcript reads failed: 1");
    expect(context).toContain("[Alex]: I will send the proposal.");
  });

  it("finds relevant content in the middle of a long transcript and keeps older meetings", async () => {
    const context = await buildAccountTranscriptContext("acme", [meeting("recent"), { ...meeting("older"), created_at: 1 }], async (id) => [{
      speaker: "Customer", timestamp: 1,
      content: id === "recent" ? `${"opening ".repeat(3_000)}\nThe budget is approved.\n${"ending ".repeat(3_000)}` : "Security review is pending.",
    }], "What is the budget?");
    expect(context).toContain("The budget is approved.");
    expect(context).toContain("Call older");
    expect(context).toContain("Security review is pending.");
    expect(context.length).toBeLessThan(15_000);
  });
});
