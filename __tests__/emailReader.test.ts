import { describe, expect, it } from "bun:test";
import {
  emailReadingWindow,
  EMAIL_HISTORY_BATCH,
  RECENT_EMAIL_MESSAGES,
} from "../src/utils/emailReader";
import type { AccountEmailPreview } from "../src/types";

const messages = Array.from(
  { length: 25 },
  (_, index) => ({ id: String(index), sent_at: index }) as AccountEmailPreview,
);
describe("continuous email reading window", () => {
  it("opens the recent exchange in chronological order, without changing the source", () => {
    const view = emailReadingWindow(messages);
    expect(view.hiddenBefore).toBe(21);
    expect(view.messages.map((message) => message.id)).toEqual([
      "21",
      "22",
      "23",
      "24",
    ]);
    expect(messages).toHaveLength(25);
    expect(emailReadingWindow(messages.slice(0, 3)).messages).toHaveLength(3);
  });
  it("reveals older messages in batches while retaining every later message", () => {
    const view = emailReadingWindow(
      messages,
      RECENT_EMAIL_MESSAGES + EMAIL_HISTORY_BATCH,
    );
    expect(view.hiddenBefore).toBe(13);
    expect(view.messages).toHaveLength(12);
    expect(emailReadingWindow(messages, 100).messages).toEqual(messages);
  });
  it("can reveal the source of an older customer ask without hiding recent replies", () => {
    const view = emailReadingWindow(messages, RECENT_EMAIL_MESSAGES, "5");
    expect(view.messages[0].id).toBe("5");
    expect(view.messages.at(-1)?.id).toBe("24");
    expect(view.hiddenBefore).toBe(5);
    expect(emailReadingWindow(messages, 4, "missing").hiddenBefore).toBe(21);
  });
  it("handles empty and invalid window sizes safely", () => {
    expect(emailReadingWindow([])).toEqual({ messages: [], hiddenBefore: 0 });
    expect(emailReadingWindow(messages, NaN).messages).toHaveLength(4);
    expect(emailReadingWindow(messages, -1).messages).toHaveLength(4);
  });
});
