import { describe, expect, it } from "bun:test";
import type { AccountEmailPreview, AccountTask } from "../src/types";
import { groupAccountEmailsIntoThreads } from "../src/utils/accountEmailThreads";
import {
  cleanEmailText,
  emailMessageText,
  emailScanText,
  extractEmailAsks,
  emailReviewStorageKey,
  emailSourceLine,
  summarizeEmailFollowUp,
  sortEmailFollowUps,
  emailFollowUpDraft,
} from "../src/utils/accountEmailFollowUp";

const message = (
  id: string,
  direction: "incoming" | "outgoing",
  body = "Can you confirm the price?",
  sentAt = 100,
): AccountEmailPreview => ({
  id,
  thread_id: "thread",
  subject: "Re: Proposal",
  direction,
  sent_at: sentAt,
  from_name: direction === "incoming" ? "Alex Rivera" : "Rep",
  from_email: direction === "incoming" ? "alex@customer.test" : "rep@ida.test",
  to_emails: [direction === "incoming" ? "rep@ida.test" : "alex@customer.test"],
  body_preview: body,
  body_text: body,
  gmail_url: `https://mail.google.com/mail/u/0/#all/${id}`,
});
const task = (
  source: AccountEmailPreview,
  dueDate: string | null,
  extra: Partial<AccountTask> = {},
): AccountTask => ({
  id: 1,
  account_id: "account",
  title: "Follow up",
  details: emailSourceLine(source),
  due_date: dueDate,
  status: "todo",
  completed: false,
  assignees: [],
  created_at: 1,
  updated_at: 1,
  ...extra,
});
const summarize = (
  messages: AccountEmailPreview[],
  reviews = {},
  tasks: AccountTask[] = [],
) =>
  summarizeEmailFollowUp(
    groupAccountEmailsIntoThreads(messages)[0],
    "customer.test",
    reviews,
    tasks,
    "2026-09-13",
  );

describe("message-only email text", () => {
  it("removes signatures, tracking URLs, image placeholders and quoted history", () => {
    const body =
      "Hi team,\n\nCan you confirm the price?\n\nThanks,\nAlex\nVP Sales\nhttps://tracking.test/?utm_campaign=promo\n[image: logo]\nUnsubscribe https://example.test/unsubscribe\nOn Monday Rep wrote:\n> Prior message";
    expect(cleanEmailText(body, "Alex Rivera")).toBe(
      "Hi team,\n\nCan you confirm the price?",
    );
    expect(extractEmailAsks(message("a", "incoming", body))).toEqual([
      { messageId: "a", text: "Can you confirm the price?", kind: "question" },
    ]);
  });
  it("keeps substantive postscripts and requests after the sign-off", () => {
    expect(
      cleanEmailText(
        "Ready to proceed.\nBest,\nAlex\nPS Please send the contract.\nCan you include the new pricing?",
        "Alex Rivera",
      ),
    ).toContain(
      "PS Please send the contract.\nCan you include the new pricing?",
    );
    expect(
      cleanEmailText(
        "Ready.\nAlex\nSales director\nhttps://company.test?track=1",
        "Alex Rivera",
      ),
    ).toBe("Ready.");
  });
  it("preserves useful links and real business statements, while keeping links out of scan rows", () => {
    const body =
      "This email is intended to confirm our pricing.\nPlease review the agreement (https://docs.test/contract?version=2).\nThis email and any attachments is intended solely for the named recipient.";
    expect(cleanEmailText(body)).toBe(
      "This email is intended to confirm our pricing.\nPlease review the agreement (https://docs.test/contract?version=2).",
    );
    expect(emailScanText(cleanEmailText(body))).not.toContain("https");
    expect(
      emailScanText("Hi team,\nThe agreement: https://docs.test/contract"),
    ).toBe("The agreement:");
  });
  it("finds numbered questions and explicit requests without counting URL parameters or pleasantries", () => {
    const asks = extractEmailAsks(
      message(
        "a",
        "incoming",
        "How are you?\n1. Please send the completed questionnaire by Thursday.\n2. Can we keep the annual price fixed?\nhttps://docs.test/file?version=1\nCan we keep the annual price fixed?",
      ),
    );
    expect(asks.map((ask) => ask.text)).toEqual([
      "Please send the completed questionnaire by Thursday.",
      "Can we keep the annual price fixed?",
    ]);
  });
  it("does not mutate source content or substitute a stale preview for an empty full body", () => {
    const email = message(
      "a",
      "incoming",
      "The actual message.\nThanks,\nAlex",
    );
    expect(emailMessageText(email)).toBe("The actual message.");
    expect(email.body_text).toContain("Thanks");
    expect(emailMessageText({ ...email, body_text: "" })).toBe("");
  });
});

describe("email follow-up triage", () => {
  it("recognizes replies to linked contacts outside the account domain", () => {
    const messages = [
      { ...message("a", "incoming"), from_email: "advisor@consultancy.test" },
      { ...message("b", "outgoing", "Sent the details.", 200), to_emails: ["advisor@consultancy.test"] },
      { ...message("c", "outgoing", "Internal discussion", 300), to_emails: ["other@consultancy.test"] },
    ];
    const item = summarizeEmailFollowUp(
      groupAccountEmailsIntoThreads(messages)[0],
      null, {}, [], "2026-09-13", ["Advisor@Consultancy.test"],
    );
    expect(item.latest.id).toBe("b");
    expect(item.teamReplied).toBe(true);
  });
  it("surfaces a second explicit request without a question mark", () => {
    expect(
      extractEmailAsks(
        message(
          "a",
          "incoming",
          "Please use this reference.\nWe also need your company’s billing contact.",
        ),
      ),
    ).toHaveLength(2);
  });
  it("keeps questions in review after a team reply instead of assuming they were answered", () => {
    const item = summarize([
      message("a", "incoming"),
      message("b", "outgoing", "Checking internally.", 200),
    ]);
    expect(item.state).toBe("review");
    expect(item.teamReplied).toBe(true);
    expect(item.asks).toHaveLength(1);
    expect(summarize(item.thread.messages, { thread: "a" }).state).toBe(
      "waiting",
    );
  });
  it("does not count an internal-only message as a customer reply", () => {
    const item = summarize([
      message("a", "incoming"),
      {
        ...message("b", "outgoing", "Internal discussion", 200),
        to_emails: ["coworker@ida.test"],
      },
    ]);
    expect(item.latest.id).toBe("a");
    expect(item.teamReplied).toBe(false);
  });
  it("resurfaces a newly received reply but not another outgoing message", () => {
    expect(
      summarize(
        [message("a", "incoming"), message("b", "outgoing", "Sent.", 200)],
        { thread: "a" },
      ).state,
    ).toBe("waiting");
    expect(
      summarize(
        [
          message("a", "incoming"),
          message("c", "incoming", "Can you send the revised order?", 300),
        ],
        { thread: "a" },
      ).state,
    ).toBe("review");
  });
  it("includes consecutive customer asks, including before the newest message", () => {
    const item = summarize([
      message("old", "incoming", "Old question?", 10),
      message("sent", "outgoing", "Answered.", 20),
      message("a", "incoming", "Can you send the contract?", 100),
      message("b", "incoming", "Please include the DPA.", 200),
    ]);
    expect(item.asks.map((ask) => ask.messageId)).toEqual(["a", "b"]);
  });
  it("uses explicit task dates, never infers a deadline from a question", () => {
    const email = message("a", "incoming", "Can you send pricing by Thursday?");
    expect(summarize([email]).dueDate).toBeNull();
    expect(summarize([email], {}, [task(email, "2026-09-12")]).state).toBe(
      "due",
    );
    expect(
      summarize([email], { thread: "a" }, [task(email, "2026-09-13")]).state,
    ).toBe("due");
    expect(summarize([email], {}, [task(email, "2026-09-20")]).state).toBe(
      "scheduled",
    );
  });
  it("new customer replies resurface even when a future task already exists", () => {
    const email = message("a", "incoming");
    expect(
      summarize(
        [email, message("b", "incoming", "One more question?", 200)],
        {},
        [task(email, "2026-09-20")],
      ).state,
    ).toBe("review");
  });
  it("recognizes saved follow-ups after upgrading Gmail links and distinguishes newer replies and other mailboxes", () => {
    const legacy = message("a", "incoming");
    const linked = { ...legacy, gmail_url: "https://mail.google.com/mail/?authuser=rep%40ida.test#all/a" };
    const savedTask = task(legacy, "2026-09-20");
    const currentTask = task(linked, "2026-09-20");
    for (const existing of [savedTask, currentTask]) {
      expect(summarize([linked], {}, [existing]).state).toBe("scheduled");
      expect(summarize([linked, message("b", "incoming", "One more question?", 200)], {}, [existing]).state).toBe("review");
    }
    const otherMailbox = { ...linked, gmail_url: linked.gmail_url.replace("rep%40", "other%40") };
    expect(summarize([otherMailbox], {}, [currentTask]).task).toBeUndefined();
  });
  it("honors an explicit review on a waiting or scheduled thread and still prioritizes due tasks", () => {
    const sent = message("b", "outgoing", "Talk soon.");
    const review = { thread: "review:b" };
    expect(summarize([sent]).state).toBe("waiting");
    expect(summarize([sent], review).state).toBe("review");
    expect(summarize([sent], review, [task(sent, "2026-09-20")]).state).toBe("review");
    expect(summarize([sent], review, [task(sent, "2026-09-12")]).state).toBe("due");
  });
  it("ignores completed tasks and prioritizes the earliest active linked task", () => {
    const email = message("a", "incoming");
    expect(
      summarize([email], {}, [task(email, "2026-09-12", { completed: true })])
        .state,
    ).toBe("review");
    const item = summarize([email], {}, [
      task(email, null),
      task(email, "2026-09-12", { id: 2 }),
    ]);
    expect(item.task?.id).toBe(2);
    expect(item.state).toBe("due");
  });
  it("sorts due follow-ups first, then asks, then quiet conversations", () => {
    const ask = summarize([message("a", "incoming")]);
    const sent = summarize([message("b", "outgoing", "Following up.")]);
    const email = message("c", "outgoing");
    const due = summarize([email], {}, [task(email, "2026-09-12")]);
    expect(
      sortEmailFollowUps([sent, ask, due]).map((item) => item.state),
    ).toEqual(["due", "review", "waiting"]);
  });
  it("prepares source-linked task details and scopes review IDs to account, vault and user", () => {
    const email = message("a", "incoming");
    expect(emailFollowUpDraft(summarize([email]))).toEqual({
      title: "Follow up: Proposal",
      details: `> Can you confirm the price?\n\n${emailSourceLine(email)}`,
    });
    expect(emailReviewStorageKey("v", "a", "USER@test")).toBe(
      emailReviewStorageKey("v", "a", "user@test"),
    );
    expect(emailReviewStorageKey("v", "a", "user@test")).not.toBe(
      emailReviewStorageKey("v2", "a", "user@test"),
    );
  });
});
