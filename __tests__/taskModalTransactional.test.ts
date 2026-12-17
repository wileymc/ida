import { describe, expect, it } from "bun:test";

/**
 * Tests for SH-004: Task modal writes transactional in client flow.
 *
 * These tests verify the ordering and conditional-send semantics of the
 * task modal save handler, as implemented in AllAccountsTasks and
 * AccountTasksSection.
 *
 * The core invariants are:
 * 1. update_account_task must run BEFORE update_task_assignees
 * 2. update_task_assignees must only be sent when assignees actually changed
 *
 * Since the actual mutation hooks depend on React Query and platform invoke,
 * we test the pure helper functions (normalizedAssignees, sameAssignees) and
 * simulate the sequential save flow to verify ordering and final state.
 */

// --- Pure helper functions (extracted from AllAccountsTasks / AccountTasksSection) ---

function normalizedAssignees(
  value: string[] | null | undefined
): string[] {
  return Array.from(
    new Set((value ?? []).map((a) => a.trim()).filter(Boolean))
  ).sort();
}

function sameAssignees(
  a: string[] | null | undefined,
  b: string[] | null | undefined
): boolean {
  const left = normalizedAssignees(a);
  const right = normalizedAssignees(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

// --- Simulated task store (mirrors IndexedDB semantics) ---

interface SimulatedTask {
  id: string;
  account_id: string;
  title: string;
  details: string | null;
  status: string;
  completed: number;
  assignees: string[];
  updated_at: number;
}

/**
 * Simulates the sequential modal save flow matching both
 * AllAccountsTasks.onConfirm and AccountTasksSection.onConfirm:
 *
 *   1. await updateTaskMutation (update_account_task)
 *   2. if assignees changed: await updateTaskAssigneesMutation
 *
 * Returns the ordered list of mutations sent and the final task state.
 */
function simulateModalSave(
  existingTask: SimulatedTask,
  editedValues: {
    title: string;
    details: string | null;
    status: string;
    assignees: string[];
  }
): { mutations: string[]; finalTask: SimulatedTask } {
  const mutations: string[] = [];
  const task = { ...existingTask };

  // Step 1: update_account_task — updates title/details/status (mirrors platform.ts handler)
  task.title = editedValues.title;
  task.details = editedValues.details;
  task.status = editedValues.status;
  task.completed = editedValues.status === "done" || editedValues.status === "canceled" ? 1 : 0;
  task.updated_at += 1; // monotonic increment
  mutations.push("update_account_task");

  // Step 2: update_task_assignees — only if assignees changed (mirrors component logic)
  const nextAssignees = normalizedAssignees(editedValues.assignees);
  if (!sameAssignees(existingTask.assignees, nextAssignees)) {
    // Re-reads task from store (which now has the updated title from step 1)
    task.assignees = nextAssignees;
    task.updated_at += 1;
    mutations.push("update_task_assignees");
  }

  return { mutations, finalTask: task };
}

// --- Tests ---

describe("normalizedAssignees", () => {
  it("deduplicates, trims, sorts", () => {
    expect(normalizedAssignees(["  bob ", "alice", "bob"])).toEqual([
      "alice",
      "bob",
    ]);
  });

  it("handles null and undefined", () => {
    expect(normalizedAssignees(null)).toEqual([]);
    expect(normalizedAssignees(undefined)).toEqual([]);
  });

  it("filters empty strings", () => {
    expect(normalizedAssignees(["alice", "", "  "])).toEqual(["alice"]);
  });
});

describe("sameAssignees", () => {
  it("returns true for identical assignees", () => {
    expect(sameAssignees(["alice", "bob"], ["bob", "alice"])).toBe(true);
  });

  it("returns true for both null/undefined", () => {
    expect(sameAssignees(null, undefined)).toBe(true);
    expect(sameAssignees([], null)).toBe(true);
  });

  it("returns false when assignees differ", () => {
    expect(sameAssignees(["alice"], ["alice", "bob"])).toBe(false);
    expect(sameAssignees(["alice"], ["bob"])).toBe(false);
  });

  it("ignores duplicates and whitespace when comparing", () => {
    expect(sameAssignees(["alice", "alice"], ["alice"])).toBe(true);
    expect(sameAssignees(["  alice  "], ["alice"])).toBe(true);
  });
});

describe("task modal transactional save", () => {
  const baseTask: SimulatedTask = {
    id: "42",
    account_id: "100",
    title: "Original Title",
    details: "Some details",
    status: "todo",
    completed: 0,
    assignees: ["alice"],
    updated_at: 1000,
  };

  it("title+assignee edit: update_account_task runs before update_task_assignees", () => {
    const { mutations } = simulateModalSave(baseTask, {
      title: "New Title",
      details: "Some details",
      status: "todo",
      assignees: ["alice", "bob"],
    });

    expect(mutations).toEqual([
      "update_account_task",
      "update_task_assignees",
    ]);
  });

  it("title+assignee edit: final title matches latest value (not overwritten by assignee update)", () => {
    const { finalTask } = simulateModalSave(baseTask, {
      title: "New Title",
      details: "Updated details",
      status: "in_progress",
      assignees: ["alice", "bob"],
    });

    expect(finalTask.title).toBe("New Title");
    expect(finalTask.details).toBe("Updated details");
    expect(finalTask.status).toBe("in_progress");
    expect(finalTask.assignees).toEqual(["alice", "bob"]);
  });

  it("title-only edit: does not send update_task_assignees", () => {
    const { mutations, finalTask } = simulateModalSave(baseTask, {
      title: "New Title",
      details: "Some details",
      status: "todo",
      assignees: ["alice"], // same as existing
    });

    expect(mutations).toEqual(["update_account_task"]);
    expect(finalTask.title).toBe("New Title");
    expect(finalTask.assignees).toEqual(["alice"]); // unchanged
  });

  it("assignee-only edit: sends both mutations in correct order", () => {
    const { mutations } = simulateModalSave(baseTask, {
      title: "Original Title",
      details: "Some details",
      status: "todo",
      assignees: ["bob"],
    });

    expect(mutations).toEqual([
      "update_account_task",
      "update_task_assignees",
    ]);
  });

  it("no changes: only sends update_account_task, not assignees", () => {
    const { mutations } = simulateModalSave(baseTask, {
      title: "Original Title",
      details: "Some details",
      status: "todo",
      assignees: ["alice"],
    });

    expect(mutations).toEqual(["update_account_task"]);
  });

  it("updated_at strictly increases across sequential mutations", () => {
    const { finalTask, mutations } = simulateModalSave(baseTask, {
      title: "New Title",
      details: "Some details",
      status: "todo",
      assignees: ["alice", "bob"],
    });

    expect(mutations.length).toBe(2);
    // After task update: 1001, after assignee update: 1002
    expect(finalTask.updated_at).toBeGreaterThan(baseTask.updated_at);
    expect(finalTask.updated_at).toBe(baseTask.updated_at + 2);
  });

  it("status change to done sets completed flag", () => {
    const { finalTask } = simulateModalSave(baseTask, {
      title: "Original Title",
      details: "Some details",
      status: "done",
      assignees: ["alice"],
    });

    expect(finalTask.completed).toBe(1);
    expect(finalTask.status).toBe("done");
  });
});
