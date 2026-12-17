import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
  compareTasksInCustomOrder,
  moveTaskInCustomOrder,
  readTaskListPreferences,
  taskListPreferencesKey,
} from "../src/lib/taskListPreferences";

describe("custom task ordering", () => {
  it("moves before and after targets without losing hidden or unloaded tasks", () => {
    const saved = ["a", "hidden", "b", "c", "unloaded"];
    expect(moveTaskInCustomOrder(saved, ["a", "b", "c"], "c", "a", "before"))
      .toEqual(["c", "a", "hidden", "b", "unloaded"]);
    expect(moveTaskInCustomOrder(saved, ["a", "b", "c"], "a", "c", "after"))
      .toEqual(["hidden", "b", "c", "a", "unloaded"]);
    expect(saved).toEqual(["a", "hidden", "b", "c", "unloaded"]);
  });

  it("includes new tasks and tolerates deleted task IDs", () => {
    const order = moveTaskInCustomOrder(["deleted", "a"], ["a", "b", "c"], "c", "a", "before");
    expect(order).toEqual(["deleted", "c", "a", "b"]);
    const tasks = [{ id: "a" }, { id: "new" }, { id: "b" }, { id: "c" }];
    expect(tasks.sort(compareTasksInCustomOrder(order)).map((task) => task.id))
      .toEqual(["c", "a", "b", "new"]);
  });

  it("ignores self-drops and unknown drag sources", () => {
    expect(moveTaskInCustomOrder(["a", "b"], ["a", "b"], "a", "a", "after"))
      .toEqual(["a", "b"]);
    expect(moveTaskInCustomOrder(["a", "b"], ["a", "b"], "external", "a", "before"))
      .toEqual(["a", "b"]);
  });

  it("restores the sort and order independently for each workspace", () => {
    const data = new Map([
      [taskListPreferencesKey("one"), JSON.stringify({ sortOption: "custom", customOrder: ["b", "a"] })],
      [taskListPreferencesKey("two"), JSON.stringify({ sortOption: "title-asc", customOrder: ["c"] })],
    ]);
    const storage = { getItem: (key: string) => data.get(key) ?? null };
    expect(readTaskListPreferences(storage, "one")).toEqual({ sortOption: "custom", customOrder: ["b", "a"] });
    expect(readTaskListPreferences(storage, "two")).toEqual({ sortOption: "title-asc", customOrder: ["c"] });
    expect(readTaskListPreferences(storage, "new")).toEqual({ sortOption: "due-asc", customOrder: [] });
  });

  it("recovers from invalid or inaccessible storage", () => {
    expect(readTaskListPreferences({ getItem: () => "{" }, "one"))
      .toEqual({ sortOption: "due-asc", customOrder: [] });
    expect(readTaskListPreferences({ getItem: () => { throw new Error("blocked"); } }, "one"))
      .toEqual({ sortOption: "due-asc", customOrder: [] });
    expect(readTaskListPreferences({ getItem: () => JSON.stringify({ sortOption: "invalid", customOrder: ["a", 1, "", "a", "b"] }) }, "one"))
      .toEqual({ sortOption: "due-asc", customOrder: ["a", "b"] });
  });

  it("keeps web and desktop order consistent before filtering and pagination", async () => {
    // Execute the actual desktop ORDER BY expression against SQLite, including
    // a task moved across a 100-row page boundary and IDs requiring SQL escaping.
    const source = await Bun.file("src-tauri/src/sessions.rs").text();
    const expression = source.match(/"(ORDER BY COALESCE\(\(SELECT CAST\(key AS INTEGER\).*?)"\.to_string/)!;
    expect(expression).not.toBeNull();
    const db = new Database(":memory:");
    try {
      db.run("CREATE TABLE account_tasks (id TEXT PRIMARY KEY, created_at INTEGER, completed INTEGER)");
      const tasks = Array.from({ length: 205 }, (_, index) => ({
        id: index === 150 ? "task-'quoted" : `task-${index}`,
        created_at: index % 13,
        completed: index % 2,
      }));
      const insert = db.prepare("INSERT INTO account_tasks VALUES (?, ?, ?)");
      tasks.forEach((task) => insert.run(task.id, task.created_at, task.completed));
      const order = [tasks[150].id, tasks[204].id, tasks[0].id, "deleted"];
      for (const completed of [0, 1]) {
        const web = tasks.filter((task) => task.completed === completed).sort(compareTasksInCustomOrder(order));
        for (const offset of [0, 100]) {
          const desktop = db.query(`SELECT t.id FROM account_tasks t WHERE completed = ? ${expression[1]} LIMIT ? OFFSET ?`)
            .all(completed, JSON.stringify(order), 100, offset) as { id: string }[];
          expect(desktop.map((task) => task.id)).toEqual(web.slice(offset, offset + 100).map((task) => task.id));
        }
      }
    } finally {
      db.close();
    }
  });
});
