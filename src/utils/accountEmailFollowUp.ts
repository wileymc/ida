import type { AccountEmailPreview, AccountTask } from "../types";
import type { AccountEmailThreadPreview } from "./accountEmailThreads";
import {
  normalizeDomainForComparison,
  parseAccountDomains,
} from "./accountDomains";
import { parseTaskDueDate } from "./taskDueDate";

const SIGN_OFF =
  /^(?:thanks|thank you|many thanks|best|best regards|kind regards|regards|cheers|sincerely|all the best|warm regards)[,! .]*$/i;
const FOOTER =
  /^(?:unsubscribe\b|manage (?:your )?(?:email )?(?:preferences|subscriptions)\b|view (?:this email )?in (?:a |your )?browser\b|this (?:email|message)(?: and any attachments)? (?:is confidential|is intended (?:only |solely )?for (?:the (?:named|intended) recipient|the person)|may contain (?:confidential|privileged))|confidentiality notice|if you (?:are not the intended recipient|received this (?:email|message) in error)|you (?:are receiving|received) this email because|sent from my (?:iphone|ipad|android)|get outlook for)/i;
const REQUEST =
  /\b(?:(?:can|could|would|will) you|please (?:send|share|confirm|review|provide|check|complete|return|sign|schedule|let|use|update|include)|(?:we|i) (?:(?:still|also) )?(?:need|require) (?:your|the|a |an )|let me know (?:if|when|whether|what|how))\b/i;
const GREETING_QUESTION =
  /^(?:hi|hello|hey|how are you|how(?:'s| is) it going|hope you(?:'re| are) (?:well|doing well))[!?. ,]*$/i;
const URL = /https?:\/\/[^\s<>]+/gi;

/** Display cleanup only. The source message remains available in Gmail. */
export function cleanEmailText(
  text: string,
  senderName?: string | null,
): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let signature = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (
      /^(?:on .+ wrote:|-----original message-----|begin forwarded message:)/i.test(
        line,
      )
    )
      break;
    if (FOOTER.test(line)) break;
    if (line.startsWith(">") || /^\[image:.*\]$/i.test(line)) continue;
    if (/^--\s*$/.test(line) || (SIGN_OFF.test(line) && kept.some(Boolean))) {
      signature = true;
      continue;
    }
    // Don't lose substantive postscripts or a final request after a sign-off.
    if (
      signature &&
      (/^(?:p\.?s\.?\s|also[, :])/i.test(line) ||
        REQUEST.test(line) ||
        emailScanText(line).includes("?"))
    )
      signature = false;
    if (signature) continue;
    const names = senderName?.trim().toLowerCase().split(/\s+/) || [];
    if (
      names.length &&
      [names.join(" "), names[0]].includes(line.toLowerCase()) &&
      kept.some(Boolean)
    ) {
      signature = true;
      continue;
    }
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function emailMessageText(email: AccountEmailPreview): string {
  return cleanEmailText(email.body_text ?? email.body_preview, email.from_name);
}

/** Keep URLs out of scan rows; the expanded message retains working links. */
export function emailScanText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(URL, "")
    .replace(/\(\s*\)/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !/^(?:hi|hey|hello|dear)\b[^.!?]{0,45}[,!]?$/.test(line.toLowerCase()),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface EmailAsk {
  messageId: string;
  text: string;
  kind: "question" | "request";
}

export function extractEmailAsks(message: AccountEmailPreview): EmailAsk[] {
  const seen = new Set<string>();
  return emailMessageText(message)
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9“"])/)
    .map((line) =>
      emailScanText(line)
        .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
        .trim(),
    )
    .filter((line) => {
      if (
        line.length < 8 ||
        GREETING_QUESTION.test(line) ||
        (!line.includes("?") && !REQUEST.test(line)) ||
        seen.has(line)
      )
        return false;
      seen.add(line);
      return true;
    })
    .map((text) => ({
      messageId: message.id,
      text,
      kind: text.includes("?") ? "question" : "request",
    }));
}

export type EmailReviewState = Record<string, string>;
export type EmailQueueState =
  | "review"
  | "due"
  | "scheduled"
  | "waiting"
  | "reviewed";
export interface EmailFollowUp {
  thread: AccountEmailThreadPreview;
  latest: AccountEmailPreview;
  customerMessages: AccountEmailPreview[];
  asks: EmailAsk[];
  teamReplied: boolean;
  reviewToken: string;
  reviewed: boolean;
  task?: AccountTask;
  dueDate: string | null;
  state: EmailQueueState;
  priority: number;
}

export function localEmailDate(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function emailSourceLine(email: AccountEmailPreview): string {
  return `[Email source](${email.gmail_url})`;
}

function taskReferencesEmail(task: AccountTask, email: AccountEmailPreview): boolean {
  if (!task.details) return false;
  // Tasks saved before mailbox-scoped links used the message ID in slot zero.
  return task.details.includes(emailSourceLine(email)) ||
    task.details.includes(`[Email source](https://mail.google.com/mail/u/0/#all/${email.id})`);
}

export function summarizeEmailFollowUp(
  thread: AccountEmailThreadPreview,
  accountDomain: string | null | undefined,
  reviews: EmailReviewState,
  tasks: AccountTask[],
  today = localEmailDate(),
  contactEmails: readonly string[] = [],
): EmailFollowUp {
  const domains = parseAccountDomains(accountDomain).map(
    normalizeDomainForComparison,
  );
  const contacts = new Set(contactEmails.map((email) => email.trim().toLowerCase()));
  const accountAddress = (address: string) => {
    if (contacts.has(address.trim().toLowerCase())) return true;
    const domain = address.toLowerCase().split("@")[1] || "";
    return domains.some(
      (account) => domain === account || domain.endsWith("." + account),
    );
  };
  // Internal chatter is not a reply to the customer.
  const exchanges = thread.messages.filter(
    (message) =>
      message.direction === "incoming" ||
      [...message.to_emails, ...(message.cc_emails || [])].some(accountAddress),
  );
  const latest = exchanges.at(-1) || thread.latestMessage;
  let lastCustomerIndex = exchanges.length - 1;
  while (
    lastCustomerIndex >= 0 &&
    exchanges[lastCustomerIndex].direction !== "incoming"
  )
    lastCustomerIndex--;
  const customerMessages: AccountEmailPreview[] = [];
  for (
    let i = lastCustomerIndex;
    i >= 0 && exchanges[i].direction === "incoming";
    i--
  )
    customerMessages.unshift(exchanges[i]);
  const reviewToken = customerMessages.at(-1)?.id || latest.id;
  const reviewed = reviews[thread.threadId] === reviewToken;
  const asks = customerMessages.flatMap(extractEmailAsks);
  const task = tasks
    .filter(
      (task) =>
        !task.completed &&
        task.status !== "done" &&
        task.status !== "canceled" &&
        thread.messages.some((message) => taskReferencesEmail(task, message)),
    )
    .sort((a, b) =>
      (parseTaskDueDate(a.due_date).isoDate || "9999").localeCompare(
        parseTaskDueDate(b.due_date).isoDate || "9999",
      ),
    )[0];
  const dueDate = parseTaskDueDate(task?.due_date).isoDate;
  const teamReplied = latest.direction === "outgoing";
  const newReplySinceTask =
    task &&
    !taskReferencesEmail(task, customerMessages.at(-1) || latest) &&
    latest.direction === "incoming";
  let state: EmailQueueState;
  if (dueDate && dueDate <= today) state = "due";
  else if (
    !reviewed &&
    (reviews[thread.threadId] === `review:${reviewToken}` ||
      newReplySinceTask || (!task && (asks.length > 0 || !teamReplied)))
  )
    state = "review";
  else if (task) state = "scheduled";
  else if (teamReplied) state = "waiting";
  else state = "reviewed";
  const priority =
    state === "due"
      ? 0
      : state === "review"
        ? asks.length && !teamReplied
          ? 1
          : asks.length
            ? 2
            : 3
        : state === "scheduled"
          ? 4
          : state === "waiting"
            ? 5
            : 6;
  return {
    thread,
    latest,
    customerMessages,
    asks,
    teamReplied,
    reviewToken,
    reviewed,
    task,
    dueDate,
    state,
    priority,
  };
}

export function sortEmailFollowUps(items: EmailFollowUp[]): EmailFollowUp[] {
  return [...items].sort(
    (a, b) =>
      a.priority - b.priority ||
      (a.state === "due" || a.state === "scheduled"
        ? (a.dueDate || "9999").localeCompare(b.dueDate || "9999")
        : 0) ||
      (a.state === "review" || a.state === "waiting"
        ? a.latest.sent_at - b.latest.sent_at
        : b.latest.sent_at - a.latest.sent_at),
  );
}

export function emailFollowUpDraft(item: EmailFollowUp): {
  title: string;
  details: string;
} {
  const source = item.customerMessages.at(-1) || item.latest;
  return {
    title: `Follow up: ${item.thread.subject}`,
    details: [
      ...item.asks.map((ask) => `> ${ask.text}`),
      emailSourceLine(source),
    ].join("\n\n"),
  };
}

export function emailReviewStorageKey(
  vaultId: string,
  accountId: string,
  userEmail: string,
): string {
  return `ida:email-review:v1:${[vaultId, accountId, userEmail.trim().toLowerCase()].map(encodeURIComponent).join(":")}`;
}
