import { describe, expect, it } from "bun:test";
import {
  formatTaskDueDate,
  formatTaskDueDateCompact,
  hasTaskDueDate,
  isTaskDueDateBefore,
  isTaskDueDateToday,
  parseTaskDueDate,
  taskDueDateSortKey,
  toNextMeetingTaskDueDate,
} from "../src/utils/taskDueDate";

describe("taskDueDate", () => {
  it("parses plain ISO due dates", () => {
    expect(parseTaskDueDate("2026-04-10")).toEqual({
      isoDate: "2026-04-10",
      isNextMeeting: false,
    });
  });

  it("parses next-meeting encoded due dates", () => {
    expect(parseTaskDueDate("2026-04-10|next_meeting")).toEqual({
      isoDate: "2026-04-10",
      isNextMeeting: true,
    });
  });

  it("encodes next-meeting due dates", () => {
    expect(toNextMeetingTaskDueDate("2026-04-10")).toBe("2026-04-10|next_meeting");
  });

  it("formats next-meeting due dates with context", () => {
    expect(formatTaskDueDate("2026-04-10|next_meeting")).toContain("Next meeting:");
  });

  it("uses the same date label for meeting and plain due dates", () => {
    expect(formatTaskDueDateCompact("2026-04-10|next_meeting")).toBe(
      formatTaskDueDateCompact("2026-04-10"),
    );
    expect(formatTaskDueDateCompact("2026-04-10|next_meeting")).toContain("2026");
  });

  it("uses date portion for sorting", () => {
    expect(taskDueDateSortKey("2026-04-10|next_meeting", "9999-12-31")).toBe("2026-04-10");
  });

  it("reports due-date presence based on parseable values", () => {
    expect(hasTaskDueDate("2026-04-10|next_meeting")).toBe(true);
    expect(hasTaskDueDate(null)).toBe(false);
  });

  it("compares due dates against an ISO day", () => {
    expect(isTaskDueDateToday("2026-04-10|next_meeting", "2026-04-10")).toBe(true);
    expect(isTaskDueDateBefore("2026-04-09|next_meeting", "2026-04-10")).toBe(true);
  });
});
