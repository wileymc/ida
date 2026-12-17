import type { AccountEmailPreview } from "../types";

export const RECENT_EMAIL_MESSAGES = 4;
export const EMAIL_HISTORY_BATCH = 8;

/** A chronological reading window, never one accordion per message. */
export function emailReadingWindow(
  messages: AccountEmailPreview[],
  visibleCount = RECENT_EMAIL_MESSAGES,
  revealMessageId?: string | null,
) {
  const count = Number.isFinite(visibleCount)
    ? Math.max(RECENT_EMAIL_MESSAGES, Math.floor(visibleCount))
    : RECENT_EMAIL_MESSAGES;
  let start = Math.max(0, messages.length - count);
  const requested = revealMessageId
    ? messages.findIndex((message) => message.id === revealMessageId)
    : -1;
  if (requested >= 0) start = Math.min(start, requested);
  return { messages: messages.slice(start), hiddenBefore: start };
}
