import { useQuery, useMutation, useQueryClient, type QueryKey, type InfiniteData } from "@tanstack/react-query";
import { invoke } from "../../lib/platform";
import { queryKeys } from "../../lib/queryClient";
import { useEntitySubscription } from "../useEntitySubscription";
import { normalizeAccountRouteSlug } from "../../lib/accountRouting";
import type {
  Account,
  AccountPriority,
  AccountSummary,
  AccountComment,
  AccountTask,
  AccountTaskWithAccount,
  EntityId,
  NullableEntityId,
  Session,
  SessionNoteWithSession,
  PinnedResourceWithSession,
  TaskPageResult,
} from "../../types";

/**
 * Optimistically update all paged task caches by applying a mapper to each task.
 * Used by task mutations so changes appear instantly in the virtualized list.
 */
function optimisticUpdatePagedTasks(
  queryClient: ReturnType<typeof useQueryClient>,
  mapper: (task: AccountTaskWithAccount) => AccountTaskWithAccount | null,
) {
  queryClient.setQueriesData<InfiniteData<TaskPageResult>>(
    { queryKey: queryKeys.accounts.allTasksPaged() },
    (old) => {
      if (!old) return old;
      let removedCount = 0;
      const pages = old.pages.map((page) => {
        if (!page?.tasks) return page;
        const previousCount = page.tasks.length;
        const nextTasks = page.tasks
          .map(mapper)
          .filter((t): t is AccountTaskWithAccount => t !== null);
        removedCount += previousCount - nextTasks.length;
        return { ...page, tasks: nextTasks };
      });
      return {
        ...old,
        pages: pages.map((page) => {
          if (!page || removedCount === 0) return page;
          return {
            ...page,
            total_count: Math.max(0, page.total_count - removedCount),
          };
        }),
      };
    },
  );
}

type CreateTaskVariables = {
  accountId: NullableEntityId;
  title: string;
  details?: string | null;
  dueDate?: string | null;
  status?: "backlog" | "todo" | "in_progress" | "done" | "canceled";
  assignees?: string[];
};

interface OptimisticCreateTaskContext {
  tempId: number;
}

let optimisticTaskSequence = 0;

function nextOptimisticTaskId(): number {
  optimisticTaskSequence = (optimisticTaskSequence + 1) % 1000;
  return -(Date.now() * 1000 + optimisticTaskSequence);
}

function normalizeTaskAssignees(value: string[] | null | undefined): string[] {
  return Array.from(new Set((value ?? []).map((assignee) => assignee.trim()).filter(Boolean))).sort();
}

function getTodayIsoDateLocalForTasks(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getCachedAccountName(
  queryClient: ReturnType<typeof useQueryClient>,
  accountId: NullableEntityId,
): string {
  if (accountId === null || accountId === undefined) return "No account";
  const cachedLists = queryClient.getQueriesData<AccountSummary[]>({
    queryKey: queryKeys.accounts.list(),
  });
  const account = cachedLists
    .flatMap(([, list]) => list ?? [])
    .find((summary) => sameEntityId(summary.account.id, accountId))?.account;
  return account?.name ?? "Account";
}

function buildOptimisticTask(
  queryClient: ReturnType<typeof useQueryClient>,
  variables: CreateTaskVariables,
  tempId: number,
): AccountTaskWithAccount {
  const status = variables.status ?? "todo";
  const now = Math.floor(Date.now() / 1000);
  return {
    id: tempId,
    account_id: variables.accountId ?? null,
    account_name: getCachedAccountName(queryClient, variables.accountId),
    title: variables.title.trim(),
    details: variables.details?.trim() ? variables.details : null,
    due_date: variables.dueDate?.trim() ? variables.dueDate : null,
    status,
    completed: status === "done" || status === "canceled",
    assignees: normalizeTaskAssignees(variables.assignees),
    created_at: now,
    updated_at: now,
  };
}

function taskMatchesPagedQuery(task: AccountTaskWithAccount, queryKey: QueryKey): boolean {
  const filterOption = typeof queryKey[5] === "string" ? queryKey[5] : "all";
  const searchQuery = typeof queryKey[7] === "string" ? queryKey[7].trim().toLowerCase() : "";
  const isOpen = !task.completed && task.status !== "done" && task.status !== "canceled";
  const today = getTodayIsoDateLocalForTasks();

  if (filterOption === "open" && !isOpen) return false;
  if (filterOption === "completed" && !(task.completed || task.status === "done" || task.status === "canceled")) return false;
  if (filterOption === "due-today" && !(isOpen && task.due_date === today)) return false;
  if (filterOption === "overdue" && !(isOpen && task.due_date && task.due_date < today)) return false;
  if (filterOption === "has-due-date" && !task.due_date) return false;
  if (filterOption === "has-details" && !task.details?.trim()) return false;
  if (filterOption.startsWith("account-") && String(task.account_id ?? "") !== filterOption.slice("account-".length)) return false;

  if (!searchQuery) return true;
  const haystack = `${task.title} ${task.details ?? ""} ${task.account_name}`.toLowerCase();
  return searchQuery.split(/\s+/).every((term) => haystack.includes(term));
}

function compareTasksForSort(
  left: AccountTaskWithAccount,
  right: AccountTaskWithAccount,
  sortOption: string,
): number {
  const createdDesc = right.created_at - left.created_at;

  switch (sortOption) {
    case "updated-asc":
      return left.updated_at - right.updated_at;
    case "due-desc":
      return (right.due_date ?? "0000-00-00").localeCompare(left.due_date ?? "0000-00-00")
        || createdDesc;
    case "title-asc":
      return left.title.toLowerCase().localeCompare(right.title.toLowerCase())
        || createdDesc;
    case "title-desc":
      return right.title.toLowerCase().localeCompare(left.title.toLowerCase())
        || createdDesc;
    case "updated-desc":
      return right.updated_at - left.updated_at;
    case "due-asc":
    default:
      if (left.completed !== right.completed) return left.completed ? 1 : -1;
      return (left.due_date ?? "9999-12-31").localeCompare(right.due_date ?? "9999-12-31")
        || createdDesc;
  }
}

function isAccountTasksQueryKey(queryKey: QueryKey): boolean {
  return (
    Array.isArray(queryKey) &&
    queryKey.length === 3 &&
    queryKey[0] === "accounts" &&
    queryKey[1] === "tasks" &&
    queryKey[2] !== "all"
  );
}

function addOptimisticTaskToCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  task: AccountTaskWithAccount,
) {
  const pagedTaskQueries = queryClient.getQueriesData<InfiniteData<TaskPageResult>>({
    queryKey: queryKeys.accounts.allTasksPaged(),
  });

  for (const [queryKey, data] of pagedTaskQueries) {
    if (!data || !taskMatchesPagedQuery(task, queryKey)) continue;
    const sortOption = typeof queryKey[6] === "string" ? queryKey[6] : "due-asc";
    queryClient.setQueryData<InfiniteData<TaskPageResult>>(queryKey, (old) => {
      if (!old) return old;
      const pages = old.pages.length > 0 ? old.pages : [{ tasks: [], total_count: 0, has_more: false }];
      return {
        ...old,
        pages: pages.map((page, index) => {
          if (index !== 0) return page;
          const existingTasks = page?.tasks ?? [];
          if (existingTasks.some((existingTask) => String(existingTask.id) === String(task.id))) {
            return page;
          }
          const tasks = [task, ...existingTasks].sort((left, right) =>
            compareTasksForSort(left, right, sortOption)
          );
          return {
            ...page,
            tasks,
            total_count: (page?.total_count ?? existingTasks.length) + 1,
          };
        }),
      };
    });
  }

  queryClient.setQueryData<AccountTaskWithAccount[]>(
    queryKeys.accounts.allTasks(),
    (old = []) => [task, ...old.filter((existingTask) => String(existingTask.id) !== String(task.id))],
  );

  if (task.account_id !== null && task.account_id !== undefined) {
    queryClient.setQueryData<AccountTask[]>(
      queryKeys.accounts.tasks(task.account_id),
      (old = []) => [task, ...old.filter((existingTask) => String(existingTask.id) !== String(task.id))],
    );
  }
}

function updateOptimisticTaskInCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  tempId: number,
  updater: (task: AccountTaskWithAccount) => AccountTaskWithAccount | null,
) {
  optimisticUpdatePagedTasks(queryClient, (task) => {
    if (String(task.id) !== String(tempId)) return task;
    return updater(task);
  });

  queryClient.setQueryData<AccountTaskWithAccount[]>(
    queryKeys.accounts.allTasks(),
    (old) => {
      if (!old) return old;
      return old
        .map((task) => (String(task.id) === String(tempId) ? updater(task) : task))
        .filter((task): task is AccountTaskWithAccount => task !== null);
    },
  );

  const taskLists = queryClient.getQueriesData<AccountTask[]>({
    queryKey: [...queryKeys.accounts.all, "tasks"],
  });
  for (const [queryKey] of taskLists) {
    if (!isAccountTasksQueryKey(queryKey)) continue;
    queryClient.setQueryData<AccountTask[]>(queryKey, (old) => {
      if (!old) return old;
      return old
        .map((task) => (String(task.id) === String(tempId) ? updater(task as AccountTaskWithAccount) : task))
        .filter((task): task is AccountTask => task !== null);
    });
  }
}

function isSessionDbNotReadyError(error: unknown): boolean {
  const message = String(error ?? "");
  return message.includes("Session DB not initialized");
}

function sameEntityId(
  left: number | string | null | undefined,
  right: number | string | null | undefined,
): boolean {
  if (left == null || right == null) return false;
  return String(left) === String(right);
}

export function getCachedAccountIdentifiers(
  queryClient: ReturnType<typeof useQueryClient>,
  accountId: number | string | null,
): string[] {
  if (accountId === null) return [];

  const identifiers = new Set<string>([String(accountId)]);
  const routeSlug = normalizeAccountRouteSlug(String(accountId));

  for (const [, summaries] of queryClient.getQueriesData<AccountSummary[]>({
    queryKey: queryKeys.accounts.list(),
  })) {
    for (const summary of summaries ?? []) {
      const account = summary?.account;
      if (!account) continue;

      const matches =
        sameEntityId(account.id, accountId) ||
        sameEntityId(account.slug ?? null, accountId) ||
        (routeSlug.length > 0 &&
          (normalizeAccountRouteSlug(account.slug) === routeSlug ||
            normalizeAccountRouteSlug(account.name) === routeSlug));

      if (!matches) continue;
      identifiers.add(String(account.id));
      if (account.slug) identifiers.add(String(account.slug));
      const nameSlug = normalizeAccountRouteSlug(account.name);
      if (nameSlug) identifiers.add(nameSlug);
    }
  }

  return Array.from(identifiers);
}

// ============================================================================
// Queries
// ============================================================================

/**
 * Fetch all accounts with stats
 * First syncs calendar event times to ensure meeting times are up-to-date
 */
export function useAccountsListQuery() {
  const queryClient = useQueryClient();
  const {
    data: workspaceConfig,
    isPending: isWorkspaceConfigPending,
  } = useQuery<{
    active_vaults: Array<{ vault_id: string }>;
  }>({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

  // Refetch when sync bootstrap writes accounts into local SQLite.
  useEntitySubscription(
    ["accounts", "full-sync"],
    [...queryKeys.accounts.list(), activeVaultId ?? "none"],
  );

  return useQuery({
    queryKey: [...queryKeys.accounts.list(), activeVaultId ?? "none"],
    queryFn: async () => {
      if (!activeVaultId) {
        return [] as AccountSummary[];
      }
      return invoke<AccountSummary[]>("get_all_accounts_with_stats");
    },
    // Avoid fetching against a placeholder vault while workspace config is
    // still loading. This prevents false empty-state flashes on refresh.
    enabled: !isWorkspaceConfigPending && Boolean(activeVaultId),
    initialData: () => {
      const cachedLists = queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      });
      const matchingCachedList = cachedLists.find(([key, list]) => {
        if (!Array.isArray(key) || !Array.isArray(list)) return false;
        const keyVaultId = key[key.length - 1];
        return keyVaultId === (activeVaultId ?? "none");
      });
      return matchingCachedList?.[1] ?? undefined;
    },
    // Preserve same-workspace data during a refresh, but never paint account
    // identities from the workspace we just left.
    placeholderData: (previousData, previousQuery) => {
      const previousKey = previousQuery?.queryKey;
      const previousVaultId = Array.isArray(previousKey)
        ? previousKey[queryKeys.accounts.list().length]
        : null;
      return previousVaultId === activeVaultId ? previousData : undefined;
    },
    // Account list fetch can fail transiently while background operations are
    // updating local state; use a few retries before surfacing failure.
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(500 * 2 ** attemptIndex, 3000),
  });
}

/**
 * Fetch a specific account by ID
 */
export function useAccountQuery(accountId: NullableEntityId) {
  const queryClient = useQueryClient();
  const {
    data: workspaceConfig,
    isPending: isWorkspaceConfigPending,
  } = useQuery<{
    active_vaults: Array<{ vault_id: string }>;
  }>({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? "none";

  return useQuery({
    queryKey: [...queryKeys.accounts.detail(accountId ?? ""), activeVaultId],
    queryFn: async () => {
      if (accountId === null) return null;

      const cachedLists = queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      });
      const cachedAccount = cachedLists
        .flatMap(([, list]) => list ?? [])
        .find(
          (summary) =>
            sameEntityId(summary.account.id, accountId) ||
            sameEntityId(summary.account.slug ?? null, accountId),
        )?.account;

      const account = await invoke<Account | null>("get_account", { accountId });
      return account ?? cachedAccount ?? null;
    },
    enabled:
      accountId !== null &&
      !isWorkspaceConfigPending &&
      Boolean(activeVaultId && activeVaultId !== "none"),
    initialData: () => {
      if (accountId === null) return undefined;
      const cachedLists = queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      });
      return (
        cachedLists
          .flatMap(([, list]) => list ?? [])
          .find(
            (summary) =>
              sameEntityId(summary.account.id, accountId) ||
              sameEntityId(summary.account.slug ?? null, accountId),
          )?.account ?? undefined
      );
    },
    retry: (failureCount, error) =>
      isSessionDbNotReadyError(error) ? failureCount < 5 : failureCount < 2,
    retryDelay: (attemptIndex) => Math.min(4000, 300 * 2 ** attemptIndex),
  });
}

/**
 * Fetch sessions for an account
 */
export function useAccountSessionsQuery(accountId: number | string | null) {
  return useQuery({
    queryKey: queryKeys.accounts.sessions(accountId ?? ""),
    queryFn: () => invoke<Session[]>("get_account_sessions", { accountId }),
    enabled: accountId !== null,
  });
}

/**
 * Fetch notes for an account
 */
export function useAccountNotesQuery(accountId: number | string | null) {
  return useQuery({
    queryKey: queryKeys.accounts.notes(accountId ?? ""),
    queryFn: () =>
      invoke<{ id: string; content: string; title?: string | null }[]>("get_account_notes", {
        accountId,
      }),
    enabled: accountId !== null,
  });
}

/**
 * Fetch first-class tasks for one account.
 */
export function useAccountTasksQuery(accountId: number | string | null) {
  const queryClient = useQueryClient();

  return useQuery({
    queryKey: queryKeys.accounts.tasks(accountId ?? ""),
    queryFn: () => invoke<AccountTask[]>("get_account_tasks", { accountId }),
    enabled: accountId !== null,
    // Seed account task panels from the preloaded all-tasks cache when
    // available. This prevents transient empty-state flashes during startup.
    initialData: () => {
      if (accountId === null) return undefined;
      const allTasks = queryClient.getQueryData<AccountTaskWithAccount[]>(
        queryKeys.accounts.allTasks()
      );
      if (!allTasks) return undefined;
      return allTasks.filter((task) => sameEntityId(task.account_id, accountId));
    },
    // Desktop can race local DB initialization during startup.
    retry: (failureCount, error) =>
      isSessionDbNotReadyError(error) ? failureCount < 5 : failureCount < 1,
    retryDelay: (attemptIndex) => Math.min(4000, 300 * 2 ** attemptIndex),
  });
}

/**
 * Fetch all tasks across accounts for global tasks panel.
 */
export function useAllAccountTasksQuery() {
  return useQuery({
    queryKey: queryKeys.accounts.allTasks(),
    queryFn: () => invoke<AccountTaskWithAccount[]>("get_all_account_tasks"),
    // Desktop can race local DB initialization during startup.
    retry: (failureCount, error) =>
      isSessionDbNotReadyError(error) ? failureCount < 5 : failureCount < 1,
    retryDelay: (attemptIndex) => Math.min(4000, 300 * 2 ** attemptIndex),
  });
}

/**
 * Fetch session notes for an account
 */
export function useAccountSessionNotesQuery(accountId: number | string | null) {
  return useQuery({
    queryKey: [...queryKeys.accounts.notes(accountId ?? ""), "session"] as const,
    queryFn: () =>
      invoke<SessionNoteWithSession[]>("get_account_session_notes", {
        accountId,
      }),
    enabled: accountId !== null,
  });
}

/**
 * Fetch pinned resources for an account
 */
export function useAccountPinnedResourcesQuery(accountId: number | string | null) {
  const queryClient = useQueryClient();

  return useQuery({
    queryKey: queryKeys.accounts.pinnedResources(accountId ?? ""),
    queryFn: () =>
      invoke<PinnedResourceWithSession[]>("get_account_pinned_resources", {
        accountId,
      }),
    enabled: accountId !== null,
    initialData: () => {
      let firstCached: PinnedResourceWithSession[] | undefined;
      for (const identifier of getCachedAccountIdentifiers(
        queryClient,
        accountId,
      )) {
        const cached = queryClient.getQueryData<PinnedResourceWithSession[]>(
          queryKeys.accounts.pinnedResources(identifier),
        );
        if (!cached) continue;
        if (cached.length > 0) return cached;
        firstCached = firstCached ?? cached;
      }
      return firstCached;
    },
  });
}

/**
 * Fetch comments for an account (threaded via parent_id)
 */
export function useAccountCommentsQuery(accountId: number | string | null) {
  return useQuery({
    queryKey: queryKeys.accounts.comments(accountId ?? ""),
    queryFn: () => invoke<AccountComment[]>("get_account_comments", { accountId }),
    enabled: accountId !== null,
  });
}

// ============================================================================
// Mutations
// ============================================================================

/**
 * Create a new account
 */
export function useCreateAccountMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (account: {
      name: string;
      domain?: string | null;
      industry?: string | null;
      stage?: string | null;
    }) => invoke<number | string>("create_account", account),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    },
  });
}

/**
 * Update an account
 */
export function useUpdateAccountMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      accountId,
      updates,
    }: {
      accountId: EntityId;
      updates: {
        name?: string;
        domain?: string | null;
        industry?: string | null;
        stage?: string | null;
        disqualifiedReason?: string | null;
        priority?: AccountPriority | null;
        customProperties?: string | null;
      };
    }) => {
      const payload: Record<string, unknown> = { accountId };
      if (updates.name !== undefined) payload.name = updates.name;
      if (updates.domain !== undefined) payload.domain = updates.domain;
      if (updates.industry !== undefined) payload.industry = updates.industry;
      if (updates.stage !== undefined) payload.stage = updates.stage;
      if (updates.disqualifiedReason !== undefined) {
        payload.disqualifiedReason = updates.disqualifiedReason;
      }
      if (updates.priority !== undefined) {
        if (updates.priority === null) {
          payload.clear_priority = true;
        } else {
          payload.priority = updates.priority;
        }
      }
      if (updates.customProperties !== undefined) {
        payload.customProperties = updates.customProperties;
      }
      return invoke("update_account", payload);
    },
    onMutate: async ({ accountId, updates }) => {
      const detailKeys = getCachedAccountIdentifiers(queryClient, accountId)
        .flatMap((identifier) =>
          queryClient
            .getQueriesData<Account | null>({
              queryKey: queryKeys.accounts.detail(identifier),
            })
            .map(([key]) => key),
        );
      const detailKeyByHash = new Map<string, QueryKey>();
      for (const key of detailKeys) {
        detailKeyByHash.set(JSON.stringify(key), key);
      }
      detailKeyByHash.set(
        JSON.stringify(queryKeys.accounts.detail(accountId)),
        queryKeys.accounts.detail(accountId),
      );
      const matchingDetailKeys = Array.from(detailKeyByHash.values());

      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.accounts.list() }),
        ...matchingDetailKeys.map((key) =>
          queryClient.cancelQueries({ queryKey: key }),
        ),
      ]);

      const previousLists = queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      });
      const previousDetails = matchingDetailKeys.map((key) =>
        [key, queryClient.getQueryData<Account | null>(key)] as const,
      );

      const applyAccountUpdates = (account: Account): Account => ({
        ...account,
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.domain !== undefined ? { domain: updates.domain } : {}),
        ...(updates.industry !== undefined ? { industry: updates.industry } : {}),
        ...(updates.stage !== undefined ? { stage: updates.stage } : {}),
        ...(updates.disqualifiedReason !== undefined
          ? { disqualified_reason: updates.disqualifiedReason }
          : {}),
        ...(updates.priority !== undefined
          ? { priority: updates.priority }
          : {}),
        ...(updates.customProperties !== undefined
          ? { custom_properties: updates.customProperties }
          : {}),
      });

      queryClient.setQueriesData(
        { queryKey: queryKeys.accounts.list() },
        (prev: AccountSummary[] | undefined) => {
          if (!prev) return prev;
          return prev.map((summary) => {
            if (!summary?.account) return summary;
            return sameEntityId(summary.account.id, accountId)
              ? { ...summary, account: applyAccountUpdates(summary.account) }
              : summary;
          });
        }
      );

      for (const key of matchingDetailKeys) {
        queryClient.setQueryData(key, (prev: Account | null | undefined) => {
          if (!prev) return prev;
          return applyAccountUpdates(prev);
        });
      }

      return { previousLists, previousDetails, matchingDetailKeys };
    },
    onError: (_error, _vars, context) => {
      if (!context) return;
      for (const [key, data] of context.previousLists) {
        queryClient.setQueryData(key, data);
      }
      for (const [key, data] of context.previousDetails) {
        queryClient.setQueryData(key, data);
      }
    },
    onSuccess: (_, _variables, context) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      });
      for (const key of context?.matchingDetailKeys ?? []) {
        queryClient.invalidateQueries({ queryKey: key, refetchType: "active" });
      }
    },
  });
}

/**
 * Update account assignees.
 */
export function useUpdateAccountAssigneesMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      accountId: EntityId;
      assignees: string[];
    }) => {
      const normalizedAssignees = Array.from(
        new Set(variables.assignees.map((assignee) => assignee.trim()).filter(Boolean))
      );

      return invoke("update_account_assignees", {
        accountId: variables.accountId,
        assignees: normalizedAssignees,
      });
    },
    onMutate: async ({ accountId, assignees }) => {
      const normalizedAssignees = Array.from(
        new Set(assignees.map((assignee) => assignee.trim()).filter(Boolean))
      );
      const matchingIdentifiers = new Set<string>([String(accountId)]);
      for (const [, summaries] of queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      })) {
        for (const summary of summaries ?? []) {
          if (!summary?.account || !sameEntityId(summary.account.id, accountId)) {
            continue;
          }
          matchingIdentifiers.add(String(summary.account.id));
          if (summary.account.slug) {
            matchingIdentifiers.add(String(summary.account.slug));
          }
        }
      }

      const detailEntries = Array.from(matchingIdentifiers).flatMap((identifier) =>
        queryClient.getQueriesData<Account | null>({
          queryKey: queryKeys.accounts.detail(identifier),
        })
      );
      const fallbackDetailKeys: QueryKey[] = [
        queryKeys.accounts.detail(accountId),
        queryKeys.accounts.detail(String(accountId)),
      ];
      const detailKeyByHash = new Map<string, QueryKey>();
      for (const [key] of detailEntries) {
        detailKeyByHash.set(JSON.stringify(key), key);
      }
      for (const key of fallbackDetailKeys) {
        detailKeyByHash.set(JSON.stringify(key), key);
      }
      const detailKeys = Array.from(detailKeyByHash.values());

      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.accounts.list() }),
        ...detailKeys.map((key) => queryClient.cancelQueries({ queryKey: key })),
      ]);

      const previousLists = queryClient.getQueriesData<AccountSummary[]>({
        queryKey: queryKeys.accounts.list(),
      });
      const previousDetails = detailKeys.map((key) => {
        const cachedDetail = queryClient.getQueryData<Account | null>(key);
        return [key, cachedDetail] as const;
      });

      queryClient.setQueriesData(
        { queryKey: queryKeys.accounts.list() },
        (prev: AccountSummary[] | undefined) => {
          if (!prev) return prev;
          return prev.map((summary) => {
            if (!summary?.account) return summary;
            return sameEntityId(summary.account.id, accountId)
              ? {
                  ...summary,
                  account: {
                    ...summary.account,
                    assignees: normalizedAssignees,
                  },
                }
              : summary;
          });
        }
      );

      for (const key of detailKeys) {
        queryClient.setQueryData(key, (prev: Account | null | undefined) => {
          if (!prev) return prev;
          return {
            ...prev,
            assignees: normalizedAssignees,
          };
        });
      }

      return { accountId, detailKeys, previousLists, previousDetails };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;

      for (const [key, data] of context.previousLists) {
        queryClient.setQueryData(key, data);
      }
      for (const [key, data] of context.previousDetails) {
        queryClient.setQueryData(key, data);
      }
    },
    onSuccess: (_, variables, context) => {
      const detailKeys = context?.detailKeys ?? [
        queryKeys.accounts.detail(variables.accountId),
        queryKeys.accounts.detail(String(variables.accountId)),
      ];

      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "inactive",
      });
      for (const key of detailKeys) {
        queryClient.invalidateQueries({
          queryKey: key,
          refetchType: "inactive",
        });
      }
    },
  });
}

/**
 * Delete an account
 */
export function useDeleteAccountMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (accountId: EntityId) => invoke("delete_account", { accountId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
    },
  });
}

/**
 * Save account note
 */
export function useSaveAccountNoteMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      accountId,
      content,
      noteId,
    }: {
      accountId: EntityId;
      content: string;
      noteId?: string | null;
    }) =>
      invoke<string>("save_account_note", {
        accountId,
        content,
        title: queryClient.getQueryData<{ id: string; title?: string | null }[]>(
          queryKeys.accounts.notes(accountId),
        )?.find((note) => note.id === noteId)?.title ?? null,
        noteId: noteId ?? null,
      }),
    onSuccess: (savedNoteId, { accountId, content }) => {
      queryClient.setQueryData(
        queryKeys.accounts.notes(accountId),
        (previous: { id: string; content: string; title?: string | null }[] | undefined) => {
          const existing = previous?.find((note) => note.id === savedNoteId);
          const remaining = (previous ?? []).filter((note) => note.id !== savedNoteId);
          return [{ ...existing, id: savedNoteId, content }, ...remaining];
        },
      );
    },
  });
}

/**
 * Create account task.
 */
export function useCreateAccountTaskMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: CreateTaskVariables) =>
      invoke<number>("create_account_task", {
        accountId: variables.accountId,
        title: variables.title,
        details: variables.details ?? null,
        dueDate: variables.dueDate ?? null,
        status: variables.status,
        assignees: variables.assignees ?? [],
      }),
    onMutate: (variables): OptimisticCreateTaskContext => {
      const tempId = nextOptimisticTaskId();
      addOptimisticTaskToCaches(queryClient, buildOptimisticTask(queryClient, variables, tempId));
      return { tempId };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      updateOptimisticTaskInCaches(queryClient, context.tempId, () => null);
    },
    onSuccess: (createdTaskId, variables, context) => {
      if (context && createdTaskId !== context.tempId) {
        updateOptimisticTaskInCaches(queryClient, context.tempId, (task) => ({
          ...task,
          id: createdTaskId,
        }));
      }
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.tasks(variables.accountId ?? ""),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.allTasks(),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    },
  });
}

/**
 * Update account task.
 */
export function useUpdateAccountTaskMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      taskId: number | string;
      accountId: NullableEntityId;
      title: string;
      details?: string | null;
      dueDate?: string | null;
      completed: boolean;
      status?: "backlog" | "todo" | "in_progress" | "done" | "canceled";
      previousAccountId?: NullableEntityId;
    }) =>
      invoke("update_account_task", {
        taskId: variables.taskId,
        accountId: variables.accountId,
        title: variables.title,
        details: variables.details ?? null,
        dueDate: variables.dueDate ?? null,
        completed: variables.completed,
        status: variables.status,
      }),
    onMutate: (variables) => {
      optimisticUpdatePagedTasks(queryClient, (task) => {
        if (String(task.id) !== String(variables.taskId)) return task;
        return {
          ...task,
          title: variables.title,
          details: variables.details ?? task.details,
          due_date: variables.dueDate ?? task.due_date,
          status: variables.status ?? task.status,
          completed: variables.completed,
          account_id: variables.accountId ?? task.account_id,
        };
      });
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.tasks(variables.accountId ?? ""),
      });
      if (
        variables.previousAccountId !== undefined &&
        variables.previousAccountId !== variables.accountId
      ) {
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.tasks(variables.previousAccountId ?? ""),
        });
      }
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.allTasks(),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    },
  });
}

/**
 * Update task assignees.
 */
export function useUpdateTaskAssigneesMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: {
      taskId: number | string;
      accountId: NullableEntityId;
      assignees: string[];
    }) =>
      invoke("update_task_assignees", {
        taskId: variables.taskId,
        assignees: variables.assignees,
      }),
    onMutate: (variables) => {
      optimisticUpdatePagedTasks(queryClient, (task) => {
        if (String(task.id) !== String(variables.taskId)) return task;
        return { ...task, assignees: variables.assignees };
      });
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.tasks(variables.accountId ?? ""),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.allTasks(),
      });
    },
  });
}

/**
 * Delete account task.
 */
export function useDeleteAccountTaskMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: { taskId: number | string; accountId: NullableEntityId }) =>
      invoke("delete_account_task", { taskId: variables.taskId }),
    onMutate: (variables) => {
      optimisticUpdatePagedTasks(queryClient, (task) => {
        if (String(task.id) !== String(variables.taskId)) return task;
        return null; // remove from cache
      });
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.tasks(variables.accountId ?? ""),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.allTasks(),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    },
  });
}

/**
 * Link session to account
 */
export function useLinkSessionToAccountMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      sessionId,
      accountId,
    }: {
      sessionId: number;
      accountId: EntityId;
    }) => invoke("link_session_to_account", { sessionId, accountId }),
    onSuccess: (_, { accountId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.sessions(accountId),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
    },
  });
}

/**
 * Add a comment to an account. Use parentId to create a reply.
 */
export function useAddAccountCommentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      accountId,
      parentId,
      content,
    }: {
      accountId: EntityId;
      parentId?: EntityId | null;
      content: string;
    }) =>
      {
        const trimmedContent = content.trim();
        if (!trimmedContent) {
          throw new Error("Comment cannot be empty");
        }
        return invoke<EntityId>("add_account_comment", {
          accountId,
          parentId: parentId ?? null,
          content: trimmedContent,
        });
      },
    onMutate: async ({ accountId, parentId, content }) => {
      const trimmedContent = content.trim();
      if (!trimmedContent) return { previousComments: undefined, tempId: null, accountId };

      await queryClient.cancelQueries({
        queryKey: queryKeys.accounts.comments(accountId),
      });

      const previousComments = queryClient.getQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId)
      );

      const now = Math.floor(Date.now() / 1000);
      const tempId: EntityId = `temp-comment-${Date.now()}`;
      const cachedUserInfo = queryClient.getQueryData<{ email?: string | null }>(
        queryKeys.user.info()
      );

      const optimisticComment: AccountComment = {
        id: tempId,
        account_id: accountId,
        parent_id: parentId ?? null,
        author_email: cachedUserInfo?.email ?? null,
        content: trimmedContent,
        created_at: now,
        updated_at: now,
      };

      queryClient.setQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId),
        (prev = []) => [...prev, optimisticComment]
      );

      return { previousComments, tempId, accountId };
    },
    onError: (_error, { accountId }, context) => {
      if (!context) return;
      queryClient.setQueryData(
        queryKeys.accounts.comments(accountId),
        context.previousComments
      );
    },
    onSuccess: (createdCommentId, { accountId }, context) => {
      if (!context || !context.tempId) return;
      queryClient.setQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId),
        (prev = []) =>
          prev.map((comment) =>
            comment.id === context.tempId
              ? { ...comment, id: createdCommentId }
              : comment
          )
      );
    },
    onSettled: (_data, _error, { accountId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
      });
      queryClient.refetchQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
        type: "active",
      });
    },
  });
}

export function useUpdateAccountCommentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: { accountId: EntityId; commentId: EntityId; content: string }) =>
      invoke("update_account_comment", { commentId: variables.commentId, content: variables.content }),
    onMutate: async ({ accountId, commentId, content }) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.accounts.comments(accountId),
      });

      const previousComments = queryClient.getQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId)
      );
      const now = Math.floor(Date.now() / 1000);

      queryClient.setQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId),
        (prev = []) =>
          prev.map((comment) =>
            comment.id === commentId
              ? { ...comment, content, updated_at: now }
              : comment
          )
      );

      return { previousComments, accountId };
    },
    onError: (_error, { accountId }, context) => {
      if (!context) return;
      queryClient.setQueryData(
        queryKeys.accounts.comments(accountId),
        context.previousComments
      );
    },
    onSettled: (_data, _error, { accountId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
      });
      queryClient.refetchQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
        type: "active",
      });
    },
  });
}

export function useDeleteAccountCommentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variables: { accountId: EntityId; commentId: EntityId }) =>
      invoke("delete_account_comment", { commentId: variables.commentId }),
    onMutate: async ({ accountId, commentId }) => {
      await queryClient.cancelQueries({
        queryKey: queryKeys.accounts.comments(accountId),
      });

      const previousComments = queryClient.getQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId)
      );

      queryClient.setQueryData<AccountComment[]>(
        queryKeys.accounts.comments(accountId),
        (prev = []) => {
          const toDelete = new Set<EntityId>([commentId]);

          let changed = true;
          while (changed) {
            changed = false;
            for (const comment of prev) {
              if (
                comment.parent_id !== null &&
                toDelete.has(comment.parent_id) &&
                !toDelete.has(comment.id)
              ) {
                toDelete.add(comment.id);
                changed = true;
              }
            }
          }

          return prev.filter((comment) => !toDelete.has(comment.id));
        }
      );

      return { previousComments, accountId };
    },
    onError: (_error, { accountId }, context) => {
      if (!context) return;
      queryClient.setQueryData(
        queryKeys.accounts.comments(accountId),
        context.previousComments
      );
    },
    onSettled: (_data, _error, { accountId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
      });
      queryClient.refetchQueries({
        queryKey: queryKeys.accounts.comments(accountId),
        exact: true,
        type: "active",
      });
    },
  });
}
// ============================================================================
// Parent account queries & mutations
// ============================================================================

/**
 * Fetch the parent account for a given member account, if any.
 */
export function useAccountParentQuery(accountId: NullableEntityId) {
  return useQuery({
    queryKey: queryKeys.accounts.parentAccount(accountId || 0),
    queryFn: () => invoke<Account | null>("get_account_parent", { memberAccountId: accountId }),
    enabled: accountId !== null,
  });
}

/**
 * Fetch all member accounts for a given parent account.
 */
export function useParentAccountMembersQuery(parentAccountId: NullableEntityId) {
  return useQuery({
    queryKey: queryKeys.accounts.parentAccountMembers(parentAccountId || 0),
    queryFn: () => invoke<Account[]>("get_parent_account_members", { parentAccountId }),
    enabled: parentAccountId !== null,
  });
}

/**
 * Set the parent account for a member account.
 */
export function useSetAccountParentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      memberAccountId,
      parentAccountId,
    }: {
      memberAccountId: EntityId;
      parentAccountId: EntityId;
    }) => invoke("set_account_parent", { memberAccountId, parentAccountId }),
    onSuccess: (_data, { memberAccountId, parentAccountId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.parentAccount(memberAccountId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.parentAccountMembers(parentAccountId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.detail(memberAccountId) });
    },
  });
}

/**
 * Remove the parent account assignment from a member account.
 */
export function useRemoveAccountParentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      memberAccountId,
    }: {
      memberAccountId: number;
      parentAccountId: number;
    }) => invoke("remove_account_parent", { memberAccountId }),
    onSuccess: (_data, { memberAccountId, parentAccountId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.parentAccount(memberAccountId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.parentAccountMembers(parentAccountId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts.detail(memberAccountId) });
    },
  });
}
