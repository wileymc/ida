import { queryKeys } from "./queryClient";

export const DEFAULT_TASKS_PAGE_SIZE = 100;
export const DEFAULT_TASKS_FILTER_OPTION = "all";
export const DEFAULT_TASKS_SORT_OPTION = "due-asc";
export const DEFAULT_TASKS_SEARCH_QUERY = "";

export function buildAllTasksPagedQueryKey({
  activeVaultId,
  filterOption,
  sortOption,
  searchQuery,
  customOrder = [],
}: {
  activeVaultId: string;
  filterOption: string;
  sortOption: string;
  searchQuery: string;
  customOrder?: readonly string[];
}) {
  return [
    ...queryKeys.accounts.allTasksPaged(),
    activeVaultId,
    filterOption,
    sortOption,
    searchQuery.toLowerCase(),
    ...(sortOption === "custom" ? [customOrder] : []),
  ] as const;
}

export function buildDefaultAllTasksPagedQueryKey(activeVaultId: string) {
  return buildAllTasksPagedQueryKey({
    activeVaultId,
    filterOption: DEFAULT_TASKS_FILTER_OPTION,
    sortOption: DEFAULT_TASKS_SORT_OPTION,
    searchQuery: DEFAULT_TASKS_SEARCH_QUERY,
  });
}
