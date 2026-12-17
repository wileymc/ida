import { describe, expect, it } from "bun:test";
import type { AccountEmailPreview } from "../src/types";
import {
  cleanEmailThreadSubject,
  groupAccountEmailsIntoThreads,
  emailSenderName,
  emailActivityLabel,
  emailBodyParagraphs,
  formatEmailThreadContext,
} from "../src/utils/accountEmailThreads";

function message(
  id: string,
  threadId: string,
  sentAt: number,
  direction: AccountEmailPreview["direction"],
  subject = "Re: Pricing follow-up",
): AccountEmailPreview {
  return {
    id,
    thread_id: threadId,
    direction,
    subject,
    from_name: direction === "incoming" ? "Alex Buyer" : "Alex",
    from_email:
      direction === "incoming" ? "alex@customer.test" : "alex@ida.test",
    to_emails:
      direction === "incoming" ? ["alex@ida.test"] : ["alex@customer.test"],
    sent_at: sentAt,
    body_preview: `Message ${id}`,
    gmail_url: `https://mail.google.com/mail/u/0/#all/${id}`,
  };
}

describe("account email thread grouping", () => {
  it("reflows mid-sentence client line wraps without altering source text", () => {
    const text =
      "Thanks for confirming the next steps. What budget should we include in the\nproposal before your team reviews it with finance?\n\nWe can keep the pilot running while your procurement team reviews the\nupdated terms and confirms the rollout schedule. Once those details are\nready, we can use our next check-in to agree on the owners and start\ndate for the first phase.";
    expect(emailBodyParagraphs(text)).toEqual([
      "Thanks for confirming the next steps. What budget should we include in the proposal before your team reviews it with finance?",
      "We can keep the pilot running while your procurement team reviews the updated terms and confirms the rollout schedule. Once those details are ready, we can use our next check-in to agree on the owners and start date for the first phase.",
    ]);
    expect(text).toContain("the\nproposal");
  });
  it("retains short lines, headings, list boundaries and useful standalone links", () => {
    const longLine =
      "Please review the proposal with the team before we move to the next stage";
    for (const next of [
      "1. Confirm the price.",
      "- Schedule the call.",
      "Next steps: Review the plan",
      "https://docs.test/proposal",
      "finance@customer.test",
      "| Owner | Status |",
      "Hi team,",
    ]) {
      expect(emailBodyParagraphs(longLine + "\n" + next)).toEqual([
        longLine + "\n" + next,
      ]);
    }
    expect(emailBodyParagraphs("Owner: Alex\nStatus: Waiting")).toEqual([
      "Owner: Alex\nStatus: Waiting",
    ]);
    expect(
      emailBodyParagraphs(longLine + "?\nCan you confirm the date?"),
    ).toEqual([longLine + "?\nCan you confirm the date?"]);
    expect(
      emailBodyParagraphs(
        "1. Please review the updated proposal with the finance team before\nour next call.\n2. Confirm the date.",
      ),
    ).toEqual([
      "1. Please review the updated proposal with the finance team before our next call.\n2. Confirm the date.",
    ]);
  });
  it("normalizes paragraph spacing without losing list lines or useful links", () => {
    const text =
      "Hi team,\r\n\r\n\r\nThe proposal is ready.\n \n1. Review the price.\n2. Confirm the start date.\n\n\nPlease use https://docs.test/proposal?version=2.\n\n";
    expect(emailBodyParagraphs(text)).toEqual([
      "Hi team,",
      "The proposal is ready.",
      "1. Review the price.\n2. Confirm the start date.",
      "Please use https://docs.test/proposal?version=2.",
    ]);
    expect(emailBodyParagraphs("\n \n\t\n")).toEqual([]);
    expect(emailBodyParagraphs("Line one\nLine two")).toEqual([
      "Line one\nLine two",
    ]);
    expect(text).toContain("\r\n\r\n\r\n");
  });
  it("makes the last-sent time explicit without implying a review timestamp", () => {
    const now = 1_800_000_000_000;
    const sent = message("sent", "thread", now / 1000 - 4 * 86400, "outgoing");
    const incoming = message(
      "reply",
      "thread",
      now / 1000 - 2 * 3600,
      "incoming",
    );
    expect(emailActivityLabel(sent, now)).toBe("Sent 4d ago");
    expect(emailActivityLabel(incoming, now)).toBe("2h ago");
    expect(emailActivityLabel({ ...sent, sent_at: now / 1000 - 60 }, now)).toBe(
      "Sent 1m ago",
    );
    expect(emailActivityLabel({ ...sent, sent_at: now / 1000 }, now)).toBe(
      "Sent just now",
    );
    expect(
      emailActivityLabel({ ...incoming, sent_at: now / 1000 + 5 }, now),
    ).toBe("Just now");
  });
  it("never labels a teammate as You and preserves all loaded threads", () => {
    const outgoing = message("sent", "one", 10, "outgoing");
    expect(emailSenderName(outgoing, "another@ida.test")).toBe("Alex");
    expect(emailSenderName(outgoing, " ALEX@IDA.TEST ")).toBe("You");
    expect(
      groupAccountEmailsIntoThreads(
        Array.from({ length: 8 }, (_, i) =>
          message(String(i), String(i), i, "incoming"),
        ),
      ),
    ).toHaveLength(8);
  });

  it("builds chronological, source-linked context with full text and explicit attachment limits", () => {
    const first = {
      ...message("first", "thread", 10, "outgoing"),
      body_text: "Full first message beyond the preview",
      cc_emails: ["partner@customer.test"],
    };
    const last = {
      ...message("last", "thread", 20, "incoming"),
      body_text: "Current text",
      original_text: "Current text plus forwarded requirements",
      attachments: ["Order.pdf"],
    };
    const context = formatEmailThreadContext("Acme", "Proposal", [last, first]);
    expect(context).toContain("Acme");
    expect(context).toContain("Cc: partner@customer.test");
    expect(context.indexOf("Full first message")).toBeLessThan(
      context.indexOf("Current text"),
    );
    expect(context).toContain(first.gmail_url);
    expect(context).toContain("Attachments (contents not included): Order.pdf");
    expect(context).not.toContain("Message first");
    expect(context).not.toContain("forwarded requirements");
  });
  it("groups messages chronologically and orders threads by latest activity", () => {
    const threads = groupAccountEmailsIntoThreads([
      message("newer", "thread-a", 30, "incoming"),
      message("oldest", "thread-a", 10, "outgoing"),
      message("middle", "thread-b", 20, "outgoing", "Proposal"),
    ]);

    expect(threads.map((thread) => thread.threadId)).toEqual([
      "thread-a",
      "thread-b",
    ]);
    expect(threads[0].messages.map((item) => item.id)).toEqual([
      "oldest",
      "newer",
    ]);
    expect(threads[0].latestMessage.direction).toBe("incoming");
  });

  it("cleans repeated reply prefixes for a scannable thread title", () => {
    expect(cleanEmailThreadSubject(" Re: FWD: RE: Security review ")).toBe(
      "Security review",
    );
    expect(cleanEmailThreadSubject("Re: ")).toBe("(No subject)");
  });
});
