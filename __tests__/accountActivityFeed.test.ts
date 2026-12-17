import { describe, expect, it } from "bun:test";
import type { Account, AccountTask, PinnedResourceWithSession, Session } from "../src/types";
import { buildAccountActivityFeed } from "../src/utils/accountActivityFeed";
import {
  formatTimelineRelativeTime,
  normalizeTimelineTimestampMs,
} from "../src/utils/timelineTime";

const now = 1_786_120_000_000;
const nowSeconds = now / 1000;
const account = {
  id: "account-1",
  created_at: nowSeconds - 86_400,
  updated_at: nowSeconds - 60,
} as Account;
const sources = {
  account,
  getAssigneeName: (email: string) => email,
  sessions: [],
  tasks: [],
  comments: [],
  accountPins: [],
  sessionPins: [],
  notes: [],
  transitions: [],
};

describe("account activity timeline", () => {
  it("normalizes both unix seconds and legacy unix milliseconds", () => {
    expect(normalizeTimelineTimestampMs(nowSeconds)).toBe(now);
    expect(normalizeTimelineTimestampMs(1_775_198_188_109)).toBe(1_775_198_188_109);
  });

  it("formats short and long relative times", () => {
    expect(formatTimelineRelativeTime(now + 5 * 60_000, now)).toBe("in 5m");
    expect(formatTimelineRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatTimelineRelativeTime(now - 14 * 86_400_000, now)).toBe("2w ago");
    expect(formatTimelineRelativeTime(now - 60 * 86_400_000, now)).toBe("2mo ago");
  });

  it("keeps account creation and uses the matching stage event in place of a duplicate update", () => {
    const transition = { id: 1, account_id: account.id, from_stage: null, to_stage: "Active", transitioned_at: now - 60_000 };
    const activity = buildAccountActivityFeed({
      ...sources,
      transitions: [transition, { ...transition, id: 2, account_id: "another-account" }],
    }, now);

    expect(activity.map(({ id, happenedAt }) => [id, happenedAt])).toEqual([
      ["account-created", now - 86_400_000],
      ["stage-1", now - 60_000],
    ]);
    expect(activity[1].stages).toEqual({ from: "No stage", to: "Active" });
  });

  it("shows each recorded edit, including field changes saved alongside a stage change", () => {
    const activity = buildAccountActivityFeed({
      ...sources,
      getAssigneeName: () => "Lee Park",
      accountUpdates: [
        {
          id: "1",
          updated_at: nowSeconds - 100,
          changes: { domain: { before: "old.example", after: "new.example" } },
        },
        {
          id: "2",
          updated_at: account.updated_at,
          changes: {
            stage: { before: null, after: "Active" },
            assignees: { before: null, after: '["lee@example.test"]' },
            priority: { before: "Low", after: "High" },
            estimated_deal_size: { before: null, after: 50000 },
            custom_properties: {
              before: '[{"id":"territory","key":"Territory","value":"West"}]',
              after: '[{"id":"territory","key":"Territory","value":"East"}]',
            },
          },
        },
      ],
      transitions: [{
        id: 1, account_id: account.id, from_stage: null, to_stage: "Active",
        transitioned_at: account.updated_at * 1000,
      }],
    }, now);

    expect(activity.map(({ id }) => id)).toEqual(["account-created", "account-update-1", "account-update-2", "stage-1"]);
    expect(activity[1]).toMatchObject({ changes: [{ label: "Domain", before: "old.example", after: "new.example" }] });
    expect(activity[2]).toMatchObject({ label: "Added Lee Park", changes: [
      { label: "Estimated deal size", before: null, after: "$50,000" },
      { label: "Priority", before: "Low", after: "High" },
      { label: "Territory", before: "West", after: "East" },
    ] });
  });

  it.each([
    ['["existing@example.test"]', '["sam@example.test"," EXISTING@example.test ","SAM@example.test"]', "Added Sam Taylor"],
    ['["lee@example.test"]', null, "Removed Lee Park"],
    [null, '["sam@example.test","lee@example.test"]', "Added Sam Taylor and Lee Park"],
    ['["lee@example.test"]', '["sam@example.test"]', "Added Sam Taylor · Removed Lee Park"],
  ])("summarizes assignee edits by name (%s → %s)", (before, after, label) => {
    const members = new Map([["sam@example.test", "Sam Taylor"], ["lee@example.test", "Lee Park"]]);
    const activity = buildAccountActivityFeed({
      ...sources,
      getAssigneeName: (email) => members.get(email) ?? email,
      accountUpdates: [{
        id: "1", updated_at: account.updated_at,
        changes: { assignees: { before, after } },
      }],
    }, now);
    expect(activity.at(-1)).toMatchObject({ label, changes: [] });
  });

  it("skips assignee reordering and keeps legacy account updates without details", () => {
    const activity = buildAccountActivityFeed({
      ...sources,
      accountUpdates: [{
        id: "1",
        updated_at: account.updated_at,
        changes: { assignees: { before: '["b@example.com","a@example.com"]', after: '["a@example.com","b@example.com"]' } },
      }],
    }, now);
    expect(activity.map(({ id }) => id)).toEqual(["account-created"]);
    expect(buildAccountActivityFeed(sources, now).at(-1)).toEqual({
      id: "account-updated",
      kind: "account",
      label: "Account updated",
      happenedAt: now - 60_000,
    });
  });

  it("interleaves full root comments by creation time and leaves replies under their parent", () => {
    const comment = {
      id: "parent",
      account_id: account.id,
      parent_id: null,
      author_email: "teammate@example.com",
      content: "Full **comment**\n\nwith formatting",
      created_at: now - 20_000,
      updated_at: nowSeconds - 1,
    };
    const activity = buildAccountActivityFeed({
      ...sources,
      comments: [comment, { ...comment, id: "reply", parent_id: "parent", created_at: nowSeconds - 1 }],
      tasks: [{
        id: 42, title: "Follow up", status: "canceled", completed: true,
        created_at: nowSeconds - 300, updated_at: now - 2_000,
      } as AccountTask],
    }, now);

    expect(activity.map(({ id }) => id)).toEqual(["account-created", "account-updated", "comment-parent", "task-42"]);
    expect(activity.at(-2)).toEqual({
      id: "comment-parent", kind: "comment", happenedAt: now - 20_000, comment,
    });
    expect(activity.at(-1)).toMatchObject({ label: "Task canceled", taskId: 42 });
  });

  it("filters scheduled and invalid meeting rows and deduplicates session pins", () => {
    const session = { id: "past", title: null, calendar_event_summary: "Kickoff", created_at: nowSeconds - 3600 } as Session;
    const pin = { id: "pin", title: "Slides", session_id: session.id, timestamp: now - 1_000 } as PinnedResourceWithSession;
    const activity = buildAccountActivityFeed({
      ...sources,
      sessions: [
        session,
        { ...session, id: "placeholder", created_at: nowSeconds + 3600 },
        { ...session, id: "scheduled", calendar_event_start: new Date(now + 3600_000).toISOString() },
        { ...session, id: "canceled", calendar_event_status: "cancelled" },
        { ...session, id: "invalid", created_at: 0 },
      ],
      accountPins: [pin],
      sessionPins: [{ ...pin, title: "Duplicate" }],
      notes: [
        { id: "meeting-note", session_id: session.id, created_at: nowSeconds - 1_000, updated_at: nowSeconds - 200 },
        { id: "unrelated-note", session_id: "other-session", created_at: nowSeconds, updated_at: nowSeconds },
      ],
    }, now);

    expect(activity.map(({ id }) => id)).toEqual([
      "account-created", "meeting-past", "note-meeting-note", "account-updated", "pin-pin",
    ]);
    expect(activity[2]).toMatchObject({ label: "Updated notes in", subject: "Kickoff", session });
    expect(activity.at(-1)).toMatchObject({ subject: "Slides", session });
  });
});
