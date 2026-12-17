import { useCallback, useMemo, useState } from "react";
import {
  readTaskListPreferences,
  taskListPreferencesKey,
  type TaskListPreferences,
} from "../lib/taskListPreferences";
import { toastError } from "../utils/toastUtils";

export function useTaskListPreferences(workspaceId: string | null) {
  const initial = useMemo(
    () => readTaskListPreferences(localStorage, workspaceId ?? "none"),
    [workspaceId],
  );
  const [saved, setSaved] = useState<{
    workspaceId: string;
    value: TaskListPreferences;
  } | null>(null);
  const preferences = saved?.workspaceId === workspaceId ? saved.value : initial;
  const savePreferences = useCallback(
    (value: TaskListPreferences) => {
      if (!workspaceId) return false;
      try {
        localStorage.setItem(
          taskListPreferencesKey(workspaceId),
          JSON.stringify(value),
        );
        setSaved({ workspaceId, value });
        return true;
      } catch {
        toastError("Could not save task ordering. Please try again.");
        return false;
      }
    },
    [workspaceId],
  );
  return [preferences, savePreferences] as const;
}
