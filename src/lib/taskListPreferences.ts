import { DEFAULT_TASKS_SORT_OPTION } from "./taskQueryDefaults";

export const TASK_SORT_OPTIONS = [
  "custom",
  "due-asc",
  "due-desc",
  "updated-desc",
  "updated-asc",
  "title-asc",
  "title-desc",
] as const;

export type TaskSortOption = (typeof TASK_SORT_OPTIONS)[number];

export interface TaskListPreferences {
  sortOption: TaskSortOption;
  customOrder: string[];
}

export function readTaskListPreferences(
  storage: Pick<Storage, "getItem">,
  workspaceId: string,
): TaskListPreferences {
  try {
    const saved = JSON.parse(
      storage.getItem(taskListPreferencesKey(workspaceId)) ?? "null",
    );
    return {
      sortOption: TASK_SORT_OPTIONS.includes(saved?.sortOption)
        ? saved.sortOption
        : DEFAULT_TASKS_SORT_OPTION,
      customOrder: Array.isArray(saved?.customOrder)
        ? [...new Set<string>(saved.customOrder.filter(
            (id: unknown) => typeof id === "string" && id.length > 0,
          ))]
        : [],
    };
  } catch {
    return { sortOption: DEFAULT_TASKS_SORT_OPTION, customOrder: [] };
  }
}

export function taskListPreferencesKey(workspaceId: string): string {
  return `tasks-list-preferences:${workspaceId}`;
}

/** Move relative to a visible task without discarding filtered or unloaded IDs. */
export function moveTaskInCustomOrder(
  savedOrder: readonly string[],
  visibleIds: readonly string[],
  taskId: string,
  targetId: string,
  placement: "before" | "after",
): string[] {
  const order = [...new Set([...savedOrder, ...visibleIds])];
  if (
    taskId === targetId ||
    !visibleIds.includes(taskId) ||
    !visibleIds.includes(targetId)
  ) {
    return order;
  }
  const remaining = order.filter((id) => id !== taskId);
  const targetIndex = remaining.indexOf(targetId);
  remaining.splice(targetIndex + (placement === "after" ? 1 : 0), 0, taskId);
  return remaining;
}

/** Shared by the web query and optimistic rendering; new tasks follow saved tasks. */
export function compareTasksInCustomOrder<
  T extends { id: string | number; created_at?: number },
>(order: readonly string[]): (a: T, b: T) => number {
  const positions = new Map(order.map((id, index) => [id, index]));
  return (a, b) => {
    const rank =
      (positions.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) -
      (positions.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER);
    if (rank) return rank;
    const created = (b.created_at ?? 0) - (a.created_at ?? 0);
    if (created) return created;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  };
}
