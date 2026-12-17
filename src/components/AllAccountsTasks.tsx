import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import {
  invoke,
  listen,
  askDialog,
  normalizeId,
  isDesktop,
  writeClipboardText,
} from "../lib/platform";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useAccountsListQuery,
  useCreateAccountTaskMutation,
  useDeleteAccountTaskMutation,
  useUpdateAccountTaskMutation,
  useUpdateTaskAssigneesMutation,
} from "../hooks/queries/useAccountsQuery";
import { useWorkspaceConfigQuery } from "../hooks/queries/useVaultsQuery";
import type {
  AccountTaskWithAccount,
  EntityId,
  NullableEntityId,
  OrgUser,
  TaskPageResult,
  UserInfo,
} from "../types";
import { toastError } from "../utils/toastUtils";
import { fetchWorkspaceUsers } from "../utils/workspaceUsers";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import { queryKeys } from "../lib/queryClient";
import {
  buildAllTasksPagedQueryKey,
  DEFAULT_TASKS_FILTER_OPTION,
  DEFAULT_TASKS_PAGE_SIZE,
} from "../lib/taskQueryDefaults";
import {
  PlusIcon,
  ArrowUpIcon,
  PencilIcon,
  TrashIcon,
  SearchIcon,
  CheckIcon,
  CloseIcon,
  AccountIcon,
  ClipboardIcon,
  LinkIcon,
} from "./icons";
import { ShortcutChip } from "./ShortcutChip";
import { ActionIconButton } from "./ActionIconButton";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { HeaderSearch } from "./HeaderSearch";
import { useResponsiveHeaderActionLabels } from "./shared/useResponsiveHeaderActionLabels";
import {
  LuArrowUpDown,
  LuListFilter,
  LuPlus,
} from "react-icons/lu";
import { TaskModal, type TaskModalInitialValue } from "./tasks/TaskModal";
import { TaskDetailView } from "./tasks/TaskDetailView";
import { TaskAssigneePicker } from "./tasks/TaskAssigneePicker";
import { TaskDatePicker } from "./tasks/TaskDatePicker";
import {
  type TaskStatus,
  normalizeTaskStatus,
  isClosedStatus,
  TaskStatusInlineDropdown,
} from "./tasks/taskStatus";
import { useLocalSaveTracker } from "../hooks/useLocalSaveTracker";
import { useDebouncedSaveQueue } from "../hooks/useDebouncedSaveQueue";
import {
  getTodayIsoDateLocal,
  hasTaskDueDate,
  isTaskDueDateBefore,
  isTaskDueDateToday,
} from "../utils/taskDueDate";
import { TaskDueDateLabel } from "./tasks/TaskDueDateLabel";
import { buildTaskShareLink } from "../utils/shareLinks";
import { useTaskListPreferences } from "../hooks/useTaskListPreferences";
import {
  TASK_SORT_OPTIONS,
  compareTasksInCustomOrder,
  moveTaskInCustomOrder,
  type TaskSortOption,
} from "../lib/taskListPreferences";
import { SortableTaskList, SortableTaskRow } from "./tasks/SortableTaskList";
import "./shared/navigable-row.css";
import "./AllAccountsTasks.css";

type TaskFilterOption =
  | "all"
  | "open"
  | "completed"
  | "due-today"
  | "overdue"
  | "has-due-date"
  | "has-details"
  | `account-${string}`;

type ModalState =
  | { mode: "create" }
  | { mode: "edit"; task: AccountTaskWithAccount }
  | null;

interface TaskDetailDraft {
  accountId: NullableEntityId;
  title: string;
  details: string;
  dueDate: string;
  status: TaskStatus;
  completed: boolean;
}

interface TaskUpdatePayload {
  taskId: number | string;
  accountId: NullableEntityId;
  previousAccountId?: NullableEntityId;
  title: string;
  details?: string | null;
  dueDate?: string | null;
  status: TaskStatus;
  completed: boolean;
}

interface TaskCanonicalSnapshot {
  accountId: NullableEntityId;
  title: string;
  details: string;
  dueDate: string;
  status: TaskStatus;
  completed: boolean;
}

function resolveDisplayName(
  name: string | null | undefined,
  email: string,
): string {
  const trimmedName = name?.trim();
  if (trimmedName && !trimmedName.includes("@")) return trimmedName;
  const local = email.split("@")[0];
  return local
    ? local.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : email;
}

function taskPayloadKey(payload: TaskUpdatePayload): string {
  return [
    payload.taskId,
    payload.accountId,
    payload.previousAccountId ?? "",
    payload.title,
    payload.details ?? "",
    payload.dueDate ?? "",
    payload.status,
    payload.completed ? "1" : "0",
  ].join("|");
}

function canonicalizeDraft(draft: TaskDetailDraft): TaskCanonicalSnapshot {
  return {
    accountId: draft.accountId,
    title: draft.title.trim(),
    details: draft.details.trim() ? draft.details : "",
    dueDate: draft.dueDate || "",
    status: draft.status,
    completed: isClosedStatus(draft.status),
  };
}

function canonicalizeTask(task: AccountTaskWithAccount): TaskCanonicalSnapshot {
  const normalizedStatus = normalizeTaskStatus(task.status, task.completed);
  return {
    accountId: task.account_id,
    title: task.title.trim(),
    details: (task.details ?? "").trim() ? (task.details ?? "") : "",
    dueDate: task.due_date ?? "",
    status: normalizedStatus,
    completed: isClosedStatus(normalizedStatus),
  };
}

function toTimestampMs(value: number): number {
  return value > 1_000_000_000_000 ? value : value * 1000;
}

function formatUpdatedAt(value: number): string {
  const date = new Date(toTimestampMs(value));
  if (Number.isNaN(date.getTime())) return "Unknown";

  const now = Date.now();
  const diffMs = now - date.getTime();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diffMs < hour) {
    const mins = Math.max(1, Math.floor(diffMs / minute));
    return `${mins}m ago`;
  }
  if (diffMs < day) {
    const hours = Math.floor(diffMs / hour);
    return `${hours}h ago`;
  }
  if (diffMs < 7 * day) {
    const days = Math.floor(diffMs / day);
    return `${days}d ago`;
  }

  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatUpdatedAtTooltip(value: number): string {
  const date = new Date(toTimestampMs(value));
  if (Number.isNaN(date.getTime())) return "Updated time unknown";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function dueClass(value: string | null): string {
  if (!hasTaskDueDate(value)) return "todo-due--none";
  const today = getTodayIsoDateLocal();
  if (isTaskDueDateBefore(value, today)) return "todo-due--overdue";
  if (isTaskDueDateToday(value, today)) return "todo-due--today";
  return "todo-due--upcoming";
}

interface AllAccountsTasksProps {
  onOpenAccount: (accountId: EntityId) => void;
  selectedTaskId?: number | string | null;
  onSelectedTaskIdChange?: (taskId: number | string | null) => void;
  emptyStateReady?: boolean;
  initialFilterOption?: string | null;
}

function normalizedAssignees(value: string[] | null | undefined): string[] {
  return Array.from(
    new Set((value ?? []).map((assignee) => assignee.trim()).filter(Boolean)),
  ).sort();
}

function sameAssignees(
  a: string[] | null | undefined,
  b: string[] | null | undefined,
): boolean {
  const left = normalizedAssignees(a);
  const right = normalizedAssignees(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function TaskRowAccountLogo({
  name: _name,
  domain,
}: {
  name: string;
  domain: string | null;
}) {
  const {
    logoUrl,
    hasError: logoFailed,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, 32);

  if (!logoUrl || logoFailed) {
    return (
      <span className="todo-account-pill__logo" aria-hidden="true">
        <AccountIcon width={11} height={11} />
      </span>
    );
  }

  return (
    <span className="todo-account-pill__logo" aria-hidden="true">
      <img
        src={logoUrl}
        alt=""
        className="todo-account-pill__logo-image"
        decoding="async"
        loading="lazy"
        onLoad={handleLoad}
        onError={handleError}
      />
    </span>
  );
}

export function AllAccountsTasks({
  onOpenAccount,
  selectedTaskId = null,
  onSelectedTaskIdChange,
  emptyStateReady = true,
  initialFilterOption,
}: AllAccountsTasksProps) {
  const taskQueryClient = useQueryClient();
  const [searchText, setSearchText] = useState("");
  const [filterOption, setFilterOption] = useState<TaskFilterOption>(
    (initialFilterOption as TaskFilterOption) ?? DEFAULT_TASKS_FILTER_OPTION,
  );
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const [showSortDropdown, setShowSortDropdown] = useState(false);
  const [markdownCopied, setMarkdownCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [accountFilterQuery, setAccountFilterQuery] = useState("");
  const [highlightedTaskId, setHighlightedTaskId] = useState<
    number | string | null
  >(null);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<EntityId>>(
    () => new Set(),
  );
  const [isBulkMutating, setIsBulkMutating] = useState(false);
  const [bulkAssignees, setBulkAssignees] = useState<string[]>([]);
  const [bulkDueDateValue, setBulkDueDateValue] = useState("");
  const [bulkStatusValue, setBulkStatusValue] = useState<TaskStatus>("todo");
  const [detailDraft, setDetailDraft] = useState<TaskDetailDraft | null>(null);
  const [modalState, setModalState] = useState<ModalState>(null);
  const {
    headerRef: tasksHeaderRef,
    showTextLabels: showTaskHeaderActionLabels,
  } = useResponsiveHeaderActionLabels<HTMLElement>(980);
  const selectionAnchorTaskIdRef = useRef<NullableEntityId>(null);
  const hydratedDraftTaskIdRef = useRef<string | null>(null);
  const skipNextDebouncedAutosaveRef = useRef(false);
  const localSaveTracker = useLocalSaveTracker(2000, "task-detail-save");
  const lastInteractionAtRef = useRef(Date.now());
  const selectedTaskRef = useRef<AccountTaskWithAccount | null>(null);
  const detailDraftRef = useRef<TaskDetailDraft | null>(null);
  const detailDraftEditedByUserRef = useRef(false);
  const isDetailDirtyRef = useRef(false);
  const detailTitleRef = useRef<HTMLInputElement>(null);
  const taskListContainerRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const copyMarkdownResetTimerRef = useRef<number | null>(null);
  const copyLinkResetTimerRef = useRef<number | null>(null);

  // Sync filter when initialFilterOption prop changes (e.g. "View all tasks" from account page)
  const appliedInitialFilterRef = useRef(initialFilterOption ?? null);
  useEffect(() => {
    if (
      initialFilterOption &&
      initialFilterOption !== appliedInitialFilterRef.current
    ) {
      appliedInitialFilterRef.current = initialFilterOption;
      setFilterOption(initialFilterOption as TaskFilterOption);
    }
  }, [initialFilterOption]);

  // Debounce search text for server queries
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const trimmed = searchText.trim();
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(timer);
  }, [searchText]);

  // Org users for assignee picker (need workspaceConfig early)
  const { data: workspaceConfig, isPending: isWorkspaceConfigPending } =
    useWorkspaceConfigQuery();
  const activeWorkspaceVaultId =
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const [taskListPreferences, saveTaskListPreferences] =
    useTaskListPreferences(activeWorkspaceVaultId);
  const { sortOption, customOrder } = taskListPreferences;
  const tasksQueryKey = buildAllTasksPagedQueryKey({
    activeVaultId: activeWorkspaceVaultId ?? "none",
    filterOption,
    sortOption,
    searchQuery: debouncedSearch,
    customOrder,
  });
  const {
    data: tasksPageData,
    isLoading,
    isFetched: tasksQueryHasFetched,
    isError: tasksQueryIsError,
    isFetchingNextPage,
    isPlaceholderData,
    fetchNextPage,
    hasNextPage,
    error,
    refetch: refetchTasks,
  } = useInfiniteQuery({
    queryKey: tasksQueryKey,
    queryFn: async ({ pageParam }) => {
      if (!activeWorkspaceVaultId) {
        return { tasks: [], total_count: 0, has_more: false } as TaskPageResult;
      }
      return invoke<TaskPageResult>("get_tasks_page", {
        limit: DEFAULT_TASKS_PAGE_SIZE,
        offset: pageParam,
        searchQuery: debouncedSearch || null,
        filterOption: filterOption === "all" ? null : filterOption,
        sortOption,
        customOrder: sortOption === "custom" ? customOrder : undefined,
      });
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      if (!lastPage?.has_more) return undefined;
      const loadedCount = pages.reduce(
        (sum, p) => sum + (p?.tasks?.length ?? 0),
        0,
      );
      return loadedCount;
    },
    enabled: !isWorkspaceConfigPending && Boolean(activeWorkspaceVaultId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[queryKeys.accounts.allTasksPaged().length] ===
      activeWorkspaceVaultId
        ? previousData
        : undefined,
    retry: (failureCount, error) =>
      String(error ?? "").includes("Session DB not initialized")
        ? failureCount < 5
        : failureCount < 1,
    retryDelay: (attemptIndex) => Math.min(4000, 300 * 2 ** attemptIndex),
  });

  const tasks = useMemo(
    () => tasksPageData?.pages.flatMap((page) => page?.tasks ?? []) ?? [],
    [tasksPageData],
  );
  const totalCount = tasksPageData?.pages[0]?.total_count ?? 0;

  const showLoading =
    isWorkspaceConfigPending ||
    !activeWorkspaceVaultId ||
    (!emptyStateReady && tasks.length === 0) ||
    !tasksQueryHasFetched ||
    (tasksQueryIsError && tasks.length === 0) ||
    isLoading;
  const isResolvingInitialTasks = showLoading;
  const { data: accountSummaries = [] } = useAccountsListQuery();
  const createTaskMutation = useCreateAccountTaskMutation();
  const updateTaskMutation = useUpdateAccountTaskMutation();
  const deleteTaskMutation = useDeleteAccountTaskMutation();
  const updateTaskAssigneesMutation = useUpdateTaskAssigneesMutation();

  // Org users for assignee picker
  const { data: currentUserInfo } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });
  const workspaceUsersProfileKey =
    currentUserInfo?.email?.toLowerCase() || "unknown";
  const { data: orgUsers = [], refetch: refetchOrgUsers } = useQuery({
    queryKey: queryKeys.workspaceUsers.byVault(
      activeWorkspaceVaultId || "none",
      workspaceUsersProfileKey,
    ),
    queryFn: () => fetchWorkspaceUsers(activeWorkspaceVaultId || ""),
    enabled: Boolean(activeWorkspaceVaultId),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    refetchOnMount: true,
  });
  const combinedOrgUsers = useMemo<OrgUser[]>(() => {
    if (!currentUserInfo) return orgUsers;
    const normalizedEmail = currentUserInfo.email.toLowerCase();
    const merged = orgUsers.map((user) => {
      if (user.email.toLowerCase() !== normalizedEmail) return user;
      return {
        ...user,
        name: resolveDisplayName(
          currentUserInfo.name || user.name,
          currentUserInfo.email,
        ),
        picture: currentUserInfo.picture || user.picture || null,
      };
    });
    const exists = merged.some(
      (u) => u.email.toLowerCase() === normalizedEmail,
    );
    if (exists) return merged;
    return [
      {
        email: currentUserInfo.email,
        name: resolveDisplayName(currentUserInfo.name, currentUserInfo.email),
        picture: currentUserInfo.picture || null,
        can_read: true,
        can_write: true,
        can_admin: true,
      },
      ...merged,
    ];
  }, [currentUserInfo, orgUsers]);

  const orgUsersByEmail = useMemo(() => {
    const map = new Map<string, OrgUser>();
    combinedOrgUsers.forEach((u) => map.set(u.email.toLowerCase(), u));
    return map;
  }, [combinedOrgUsers]);

  const accounts = useMemo(
    () =>
      accountSummaries
        .map((summary) => ({
          id: summary.account.id,
          name: summary.account.name,
          domain: summary.account.domain,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [accountSummaries],
  );

  const initialValue: TaskModalInitialValue =
    modalState?.mode === "edit"
      ? {
          accountId: modalState.task.account_id,
          title: modalState.task.title,
          details: modalState.task.details ?? "",
          dueDate: modalState.task.due_date ?? "",
          status: normalizeTaskStatus(
            modalState.task.status,
            modalState.task.completed,
          ),
          assignees: modalState.task.assignees ?? [],
        }
      : {
          accountId: null,
          title: "",
          details: "",
          dueDate: "",
          status: "todo",
          assignees: [],
        };

  const dropdownAccountId = useMemo<number | null>(() => {
    if (!filterOption.startsWith("account-")) return null;
    const parsed = Number.parseInt(filterOption.replace("account-", ""), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }, [filterOption]);

  const dropdownAccount = useMemo(() => {
    if (dropdownAccountId === null) return null;
    return accounts.find((a) => a.id === dropdownAccountId) ?? null;
  }, [accounts, dropdownAccountId]);

  const dropdownAccountName = dropdownAccount?.name ?? null;

  const filteredAccounts = useMemo(() => {
    const q = accountFilterQuery.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter((a) => a.name.toLowerCase().includes(q));
  }, [accounts, accountFilterQuery]);

  const accountsById = useMemo(
    () => new Map(accounts.map((account) => [account.id, account])),
    [accounts],
  );

  const getSortLabel = (option: TaskSortOption): string => {
    switch (option) {
      case "custom":
        return "Custom";
      case "updated-desc":
        return "Recently Updated";
      case "updated-asc":
        return "Least Recently Updated";
      case "due-asc":
        return "Due Date";
      case "due-desc":
        return "Due Date (Latest)";
      case "title-asc":
        return "Title (A-Z)";
      case "title-desc":
        return "Title (Z-A)";
      default:
        return "Due Date";
    }
  };

  const getFilterLabel = (option: TaskFilterOption): string => {
    if (option === "all") return "All";
    if (option === "open") return "Open";
    if (option === "completed") return "Closed";
    if (option === "due-today") return "Due Today";
    if (option === "overdue") return "Overdue";
    if (option === "has-due-date") return "Has Due Date";
    if (option === "has-details") return "Has Description";
    if (option.startsWith("account-")) return dropdownAccountName ?? "Account";
    return "Filter";
  };

  // Also reorder placeholder pages immediately while the persisted query refreshes.
  const visibleTasks = useMemo(
    () =>
      sortOption === "custom"
        ? [...tasks].sort(compareTasksInCustomOrder(customOrder))
        : tasks,
    [tasks, sortOption, customOrder],
  );
  const canReorderTasks =
    sortOption === "custom" && !isPlaceholderData && !isBulkMutating;
  const reorderTask = (
    taskId: string,
    targetId: string,
    placement: "before" | "after",
  ) => {
    if (!canReorderTasks || taskId === targetId || !tasksPageData) return;
    const nextOrder = moveTaskInCustomOrder(
      customOrder,
      visibleTasks.map((task) => String(task.id)),
      taskId,
      targetId,
      placement,
    );
    if (!saveTaskListPreferences({ sortOption: "custom", customOrder: nextOrder })) {
      return;
    }
    // Seed every loaded page under the new key so moving a task on a later page
    // preserves the scroll position while React Query refreshes those pages.
    const reordered = [...tasks].sort(compareTasksInCustomOrder(nextOrder));
    let offset = 0;
    taskQueryClient.setQueryData(buildAllTasksPagedQueryKey({
      activeVaultId: activeWorkspaceVaultId ?? "none",
      filterOption,
      sortOption: "custom",
      searchQuery: debouncedSearch,
      customOrder: nextOrder,
    }), {
      ...tasksPageData,
      pages: tasksPageData.pages.map((page) => {
        const pageTasks = reordered.slice(offset, offset + page.tasks.length);
        offset += page.tasks.length;
        return { ...page, tasks: pageTasks };
      }),
    });
    const moved = tasks.find((task) => String(task.id) === taskId);
    const position = reordered.findIndex((task) => String(task.id) === taskId) + 1;
    setReorderAnnouncement(`Moved ${moved?.title ?? "task"} to position ${position}.`);
  };

  const hasActiveFilters = filterOption !== "all";
  const canClearFilters = filterOption !== "all";
  // Resolve the selected task from the tasks array. If the task temporarily
  // disappears during a query refetch (e.g. sort changed its page position),
  // hold on to the last known version so the detail view doesn't blank out.
  const lastSelectedTaskRef = useRef<AccountTaskWithAccount | null>(null);
  const selectedTask = useMemo(() => {
    const targetId = normalizeId(selectedTaskId);
    if (!targetId) {
      lastSelectedTaskRef.current = null;
      return null;
    }
    const found =
      tasks.find((task) => normalizeId(task.id) === targetId) ?? null;
    if (found) {
      lastSelectedTaskRef.current = found;
      return found;
    }

    const cachedAllTasks =
      taskQueryClient.getQueryData<AccountTaskWithAccount[]>(
        queryKeys.accounts.allTasks(),
      ) ?? [];
    const cachedTask =
      cachedAllTasks.find((task) => normalizeId(task.id) === targetId) ?? null;
    if (cachedTask) {
      lastSelectedTaskRef.current = cachedTask;
      return cachedTask;
    }

    // Task not in current pages — use stale cache if the ID still matches
    if (
      lastSelectedTaskRef.current &&
      normalizeId(lastSelectedTaskRef.current.id) === targetId
    ) {
      return lastSelectedTaskRef.current;
    }
    return null;
  }, [selectedTaskId, taskQueryClient, tasks]);

  const isInDetailMode = selectedTaskId !== null;

  const selectedVisibleTaskIndex = useMemo(() => {
    const targetId = normalizeId(selectedTaskId);
    if (!targetId) return -1;
    return visibleTasks.findIndex((task) => normalizeId(task.id) === targetId);
  }, [selectedTaskId, visibleTasks]);

  const canSelectPreviousTask = selectedVisibleTaskIndex > 0;
  const canSelectNextTask =
    selectedVisibleTaskIndex >= 0 &&
    selectedVisibleTaskIndex < visibleTasks.length - 1;

  const selectedCount = selectedTaskIds.size;
  const visibleTaskIds = useMemo(
    () => visibleTasks.map((task) => task.id),
    [visibleTasks],
  );
  const selectedTasks = useMemo(
    () => visibleTasks.filter((task) => selectedTaskIds.has(task.id)),
    [selectedTaskIds, visibleTasks],
  );
  const areAllVisibleSelected =
    visibleTasks.length > 0 &&
    visibleTasks.every((task) => selectedTaskIds.has(task.id));
  const hasSomeVisibleSelected =
    !areAllVisibleSelected &&
    visibleTasks.some((task) => selectedTaskIds.has(task.id));

  const clearSelection = useCallback(() => {
    selectionAnchorTaskIdRef.current = null;
    setSelectedTaskIds(new Set());
  }, []);

  const finishBulkSelection = useCallback(
    (successCount: number, failedTaskIds: EntityId[]) => {
      if (failedTaskIds.length > 0) {
        selectionAnchorTaskIdRef.current = null;
        setSelectedTaskIds(new Set(failedTaskIds));
        return;
      }

      if (successCount > 0) {
        clearSelection();
      }
    },
    [clearSelection],
  );

  const setTaskSelected = useCallback((taskId: EntityId, selected: boolean) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }, []);

  const setManySelected = useCallback(
    (taskIds: EntityId[], selected: boolean) => {
      if (taskIds.length === 0) return;
      setSelectedTaskIds((prev) => {
        const next = new Set(prev);
        for (const id of taskIds) {
          if (selected) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    },
    [],
  );

  const handleTaskSelectionChange = useCallback(
    (taskId: EntityId, event: ChangeEvent<HTMLInputElement>) => {
      const checked = event.target.checked;
      const nativeEvent = event.nativeEvent as MouseEvent;
      const isShiftClick = Boolean(nativeEvent?.shiftKey);
      const anchorTaskId = selectionAnchorTaskIdRef.current;

      if (isShiftClick && anchorTaskId !== null) {
        const anchorIndex = visibleTasks.findIndex(
          (task) => task.id === anchorTaskId,
        );
        const currentIndex = visibleTasks.findIndex(
          (task) => task.id === taskId,
        );
        if (anchorIndex >= 0 && currentIndex >= 0) {
          const [start, end] =
            anchorIndex <= currentIndex
              ? [anchorIndex, currentIndex]
              : [currentIndex, anchorIndex];
          const ids = visibleTasks.slice(start, end + 1).map((task) => task.id);
          setManySelected(ids, checked);
          return;
        }
      }

      selectionAnchorTaskIdRef.current = taskId;
      setTaskSelected(taskId, checked);
    },
    [setManySelected, setTaskSelected, visibleTasks],
  );

  const applyBulkAssignees = useCallback(
    async (nextAssignees: string[]) => {
      if (selectedTasks.length === 0) return;
      setBulkAssignees(nextAssignees);
      setIsBulkMutating(true);
      let successCount = 0;
      let failedCount = 0;
      const failedTaskIds: EntityId[] = [];

      try {
        for (const task of selectedTasks) {
          try {
            await updateTaskAssigneesMutation.mutateAsync({
              taskId: task.id,
              accountId: task.account_id,
              assignees: nextAssignees,
            });
            successCount += 1;
          } catch (error) {
            failedCount += 1;
            failedTaskIds.push(task.id);
            console.error("Failed to update task assignees:", task.id, error);
          }
        }

        if (successCount > 0 && failedCount > 0) {
          toastError(
            `Updated ${successCount} task${successCount === 1 ? "" : "s"}. Failed to update ${failedCount}.`,
          );
        } else if (successCount === 0) {
          toastError("Failed to update assignees");
        }

        finishBulkSelection(successCount, failedTaskIds);
      } finally {
        setIsBulkMutating(false);
      }
    },
    [finishBulkSelection, selectedTasks, updateTaskAssigneesMutation],
  );

  const applyBulkDueDate = useCallback(
    async (nextDueDate: string) => {
      if (selectedTasks.length === 0) return;
      setBulkDueDateValue(nextDueDate);
      setIsBulkMutating(true);
      let successCount = 0;
      let failedCount = 0;
      const failedTaskIds: EntityId[] = [];

      try {
        for (const task of selectedTasks) {
          try {
            const taskStatus = normalizeTaskStatus(task.status, task.completed);
            await updateTaskMutation.mutateAsync({
              taskId: task.id,
              accountId: task.account_id,
              title: task.title,
              details: task.details,
              dueDate: nextDueDate || null,
              status: taskStatus,
              completed: isClosedStatus(taskStatus),
            });
            successCount += 1;
          } catch (error) {
            failedCount += 1;
            failedTaskIds.push(task.id);
            console.error("Failed to update task due date:", task.id, error);
          }
        }

        if (successCount > 0 && failedCount > 0) {
          toastError(
            `Updated ${successCount} task${successCount === 1 ? "" : "s"}. Failed to update ${failedCount}.`,
          );
        } else if (successCount === 0) {
          toastError("Failed to update due date");
        }

        finishBulkSelection(successCount, failedTaskIds);
      } finally {
        setIsBulkMutating(false);
      }
    },
    [finishBulkSelection, selectedTasks, updateTaskMutation],
  );

  const applyBulkStatus = useCallback(
    async (nextStatus: TaskStatus) => {
      if (selectedTasks.length === 0) return;
      setBulkStatusValue(nextStatus);
      setIsBulkMutating(true);
      let successCount = 0;
      let failedCount = 0;
      const failedTaskIds: EntityId[] = [];

      try {
        for (const task of selectedTasks) {
          try {
            await updateTaskMutation.mutateAsync({
              taskId: task.id,
              accountId: task.account_id,
              title: task.title,
              details: task.details,
              dueDate: task.due_date,
              status: nextStatus,
              completed: isClosedStatus(nextStatus),
            });
            successCount += 1;
          } catch (error) {
            failedCount += 1;
            failedTaskIds.push(task.id);
            console.error("Failed to update task status:", task.id, error);
          }
        }

        if (successCount > 0 && failedCount > 0) {
          toastError(
            `Updated ${successCount} task${successCount === 1 ? "" : "s"}. Failed to update ${failedCount}.`,
          );
        } else if (successCount === 0) {
          toastError("Failed to update status");
        }

        finishBulkSelection(successCount, failedTaskIds);
      } finally {
        setIsBulkMutating(false);
      }
    },
    [finishBulkSelection, selectedTasks, updateTaskMutation],
  );

  const handleBulkDelete = useCallback(async () => {
    if (selectedTasks.length === 0) return;

    const confirmed = await askDialog(
      `Delete ${selectedTasks.length} selected task${selectedTasks.length === 1 ? "" : "s"}?`,
      {
        title: "Delete Tasks",
        kind: "warning",
      },
    );
    if (!confirmed) return;

    setIsBulkMutating(true);
    let successCount = 0;
    let failedCount = 0;
    const failedTaskIds: EntityId[] = [];

    try {
      for (const task of selectedTasks) {
        try {
          await deleteTaskMutation.mutateAsync({
            taskId: task.id,
            accountId: task.account_id,
          });
          successCount += 1;
        } catch (error) {
          failedCount += 1;
          failedTaskIds.push(task.id);
          console.error("Failed to delete task:", task.id, error);
        }
      }

      if (successCount > 0 && failedCount > 0) {
        toastError(
          `Deleted ${successCount} task${successCount === 1 ? "" : "s"}. Failed to delete ${failedCount}.`,
        );
      } else if (successCount === 0) {
        toastError("Failed to delete selected tasks");
      }

      finishBulkSelection(successCount, failedTaskIds);
    } finally {
      setIsBulkMutating(false);
    }
  }, [deleteTaskMutation, finishBulkSelection, selectedTasks]);

  const isDetailDirty = useMemo(() => {
    if (!selectedTask || !detailDraft) return false;
    const draftCanonical = canonicalizeDraft(detailDraft);
    const taskCanonical = canonicalizeTask(selectedTask);
    return (
      draftCanonical.accountId !== taskCanonical.accountId ||
      draftCanonical.title !== taskCanonical.title ||
      draftCanonical.details !== taskCanonical.details ||
      draftCanonical.dueDate !== taskCanonical.dueDate ||
      draftCanonical.status !== taskCanonical.status ||
      draftCanonical.completed !== taskCanonical.completed
    );
  }, [selectedTask, detailDraft]);

  useEffect(() => {
    selectedTaskRef.current = selectedTask;
  }, [selectedTask]);

  useEffect(() => {
    detailDraftRef.current = detailDraft;
  }, [detailDraft]);

  useEffect(() => {
    isDetailDirtyRef.current = isDetailDirty;
  }, [isDetailDirty]);

  useEffect(() => {
    if (!isDetailDirty && detailDraftEditedByUserRef.current) {
      detailDraftEditedByUserRef.current = false;
    }
  }, [isDetailDirty]);

  const buildTaskUpdatePayload = useCallback(
    (
      task: AccountTaskWithAccount | null,
      draft: TaskDetailDraft | null,
      dirty: boolean,
    ): TaskUpdatePayload | null => {
      if (!task || !draft || !dirty) return null;
      const canonicalDraft = canonicalizeDraft(draft);
      const nextTitle = canonicalDraft.title || task.title.trim();

      return {
        taskId: task.id,
        accountId: canonicalDraft.accountId,
        previousAccountId:
          canonicalDraft.accountId !== task.account_id
            ? task.account_id
            : undefined,
        title: nextTitle,
        details: canonicalDraft.details || null,
        dueDate: canonicalDraft.dueDate || null,
        status: canonicalDraft.status,
        completed: canonicalDraft.completed,
      };
    },
    [],
  );

  const runTaskAutosave = useCallback(
    async (payload: TaskUpdatePayload): Promise<void> => {
      await localSaveTracker.runTrackedSave(async () => {
        await updateTaskMutation.mutateAsync(payload);
      });
    },
    [localSaveTracker, updateTaskMutation.mutateAsync],
  );

  const taskAutosaveQueue = useDebouncedSaveQueue<TaskUpdatePayload>({
    debounceMs: 900,
    save: runTaskAutosave,
    getPayloadKey: taskPayloadKey,
    loggerScope: "task-detail-autosave-queue",
  });

  const flushLatestTaskAutosave = useCallback(() => {
    const selectedTask = selectedTaskRef.current;
    if (!selectedTask) return;
    if (hydratedDraftTaskIdRef.current !== normalizeId(selectedTask.id)) return;

    const payload = buildTaskUpdatePayload(
      selectedTask,
      detailDraftRef.current,
      isDetailDirtyRef.current,
    );
    if (!payload) return;
    void taskAutosaveQueue.flushLatest(payload);
  }, [buildTaskUpdatePayload, taskAutosaveQueue]);

  const applyTaskDraftUpdate = useCallback(
    (updater: (prev: TaskDetailDraft | null) => TaskDetailDraft | null) => {
      lastInteractionAtRef.current = Date.now();

      const previousDraft = detailDraftRef.current;
      const nextDraft = updater(previousDraft);

      detailDraftEditedByUserRef.current = true;
      setDetailDraft(nextDraft);

      const selectedTask = selectedTaskRef.current;
      if (!selectedTask || !previousDraft || !nextDraft) {
        return;
      }

      const nonTextChanged =
        previousDraft.accountId !== nextDraft.accountId ||
        previousDraft.dueDate !== nextDraft.dueDate ||
        previousDraft.status !== nextDraft.status ||
        previousDraft.completed !== nextDraft.completed;

      if (!nonTextChanged) {
        return;
      }

      const immediatePayload = buildTaskUpdatePayload(
        selectedTask,
        nextDraft,
        true,
      );
      if (!immediatePayload) {
        return;
      }

      // Non-text fields should sync immediately. Prevent the matching
      // debounced schedule for this same draft update.
      skipNextDebouncedAutosaveRef.current = true;
      void taskAutosaveQueue.flushLatest(immediatePayload);
    },
    [buildTaskUpdatePayload, taskAutosaveQueue],
  );

  const selectTaskWithPendingSave = useCallback(
    (nextTaskId: number | string | null) => {
      const currentTaskId = selectedTaskRef.current?.id ?? null;
      if (nextTaskId === null && currentTaskId !== null) {
        setHighlightedTaskId(null);
      }
      if (currentTaskId !== nextTaskId) {
        if (nextTaskId !== null && currentTaskId === null) {
          savedScrollTopRef.current =
            taskListContainerRef.current?.scrollTop ?? 0;
        }
        flushLatestTaskAutosave();
        hydratedDraftTaskIdRef.current = null;
        detailDraftEditedByUserRef.current = false;
        setDetailDraft(null);
      }
      onSelectedTaskIdChange?.(nextTaskId);
    },
    [flushLatestTaskAutosave, onSelectedTaskIdChange],
  );

  const navigateDetailTaskByOffset = useCallback(
    (offset: -1 | 1) => {
      if (selectedTaskId === null) {
        return;
      }

      const currentId = normalizeId(selectedTaskId);
      const currentIndex = visibleTasks.findIndex(
        (task) => normalizeId(task.id) === currentId,
      );
      if (currentIndex < 0) {
        return;
      }

      const nextIndex = currentIndex + offset;
      if (nextIndex < 0 || nextIndex >= visibleTasks.length) {
        return;
      }

      selectTaskWithPendingSave(visibleTasks[nextIndex].id);
    },
    [selectedTaskId, selectTaskWithPendingSave, visibleTasks],
  );

  const clearAllFilters = () => {
    setFilterOption("all");
  };

  useEffect(() => {
    if (error) {
      if (String(error).includes("Session DB not initialized")) {
        return;
      }
      if (tasks.length === 0) {
        toastError("Failed to load account tasks");
      }
    }
  }, [error, tasks.length]);

  useEffect(() => {
    if (selectedTaskId === null) {
      hydratedDraftTaskIdRef.current = null;
      // The outgoing task's draft can still be queued behind a save.
      taskAutosaveQueue.reset({ clearLastKey: true, preservePending: true });
      detailDraftEditedByUserRef.current = false;
      setDetailDraft(null);
      return;
    }

    if (!selectedTask) {
      return;
    }

    const nextDraft: TaskDetailDraft = {
      accountId: selectedTask.account_id,
      title: selectedTask.title,
      details: selectedTask.details ?? "",
      dueDate: selectedTask.due_date ?? "",
      status: normalizeTaskStatus(selectedTask.status, selectedTask.completed),
      completed: selectedTask.completed,
    };

    if (hydratedDraftTaskIdRef.current === normalizeId(selectedTask.id)) {
      const currentDraft = detailDraftRef.current;
      // Preserve dirty draft only when it originated from user edits.
      if (
        !currentDraft ||
        (isDetailDirtyRef.current && detailDraftEditedByUserRef.current)
      ) {
        return;
      }

      const currentCanonical = canonicalizeDraft(currentDraft);
      const selectedCanonical = canonicalizeTask(selectedTask);
      const isAlreadySynced =
        currentCanonical.accountId === selectedCanonical.accountId &&
        currentCanonical.title === selectedCanonical.title &&
        currentCanonical.details === selectedCanonical.details &&
        currentCanonical.dueDate === selectedCanonical.dueDate &&
        currentCanonical.status === selectedCanonical.status &&
        currentCanonical.completed === selectedCanonical.completed;

      if (!isAlreadySynced) {
        detailDraftEditedByUserRef.current = false;
        setDetailDraft(nextDraft);
      }
      return;
    }

    hydratedDraftTaskIdRef.current = normalizeId(selectedTask.id);
    detailDraftEditedByUserRef.current = false;
    setDetailDraft(nextDraft);
  }, [selectedTaskId, selectedTask]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | null = null;

    const registerListener = async () => {
      const unlisten = await listen<{ reason?: string; domains?: string[] }>(
        "sync-data-changed",
        (event) => {
          const payloadDomains = event.payload?.domains ?? [];
          if (
            payloadDomains.length > 0 &&
            !payloadDomains.includes("account_tasks")
          ) {
            return;
          }

          const shouldIgnore =
            localSaveTracker.isLikelyLocalEcho() &&
            selectedTaskId !== null &&
            detailDraftEditedByUserRef.current &&
            isDetailDirtyRef.current;
          if (shouldIgnore) {
            return;
          }

          void refetchTasks();
        },
      );

      if (disposed) {
        unlisten();
        return;
      }

      cleanup = unlisten;
    };

    void registerListener();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [localSaveTracker, refetchTasks, selectedTaskId]);

  useEffect(() => {
    if (!selectedTask || !detailDraft) {
      return;
    }

    if (skipNextDebouncedAutosaveRef.current) {
      skipNextDebouncedAutosaveRef.current = false;
      return;
    }

    // During task switching there is a transient render where selectedTask points
    // to the new task while detailDraft still belongs to the previous task.
    // Skip autosave until the draft is hydrated for the selected task.
    if (hydratedDraftTaskIdRef.current !== normalizeId(selectedTask.id)) {
      return;
    }

    if (!detailDraftEditedByUserRef.current) {
      return;
    }

    const payload = buildTaskUpdatePayload(
      selectedTask,
      detailDraft,
      isDetailDirty,
    );
    if (!payload) return;

    taskAutosaveQueue.schedule(payload);
  }, [
    buildTaskUpdatePayload,
    detailDraft,
    isDetailDirty,
    selectedTask,
    taskAutosaveQueue,
  ]);

  useEffect(() => {
    return () => {
      flushLatestTaskAutosave();
    };
  }, [flushLatestTaskAutosave, selectedTaskId]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest(".tasks-dropdown")) return;
      setShowFilterDropdown(false);
      setShowSortDropdown(false);
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setShowFilterDropdown(false);
      setShowSortDropdown(false);
    };

    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleEscape);
    };
  }, []);

  useEffect(() => {
    if (!showFilterDropdown) {
      setAccountFilterQuery("");
    }
  }, [showFilterDropdown]);

  useEffect(() => {
    if (selectedTaskId !== null) return;
    if (highlightedTaskId === null) return;

    const isVisible = visibleTasks.some(
      (task) => task.id === highlightedTaskId,
    );
    if (!isVisible) {
      setHighlightedTaskId(null);
    }
  }, [highlightedTaskId, selectedTaskId, visibleTasks]);

  // Keep selection scoped to currently visible tasks after filters/search/sort.
  useEffect(() => {
    const visibleIds = new Set<EntityId>(visibleTaskIds);

    if (
      selectionAnchorTaskIdRef.current !== null &&
      !visibleIds.has(selectionAnchorTaskIdRef.current)
    ) {
      selectionAnchorTaskIdRef.current = null;
    }

    setSelectedTaskIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<EntityId>();
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleTaskIds]);

  useEffect(() => {
    if (!selectedTaskId) return;
    clearSelection();
  }, [clearSelection, selectedTaskId]);

  useEffect(() => {
    if (selectedTaskId === null) {
      return;
    }

    const handleDetailNavigationShortcuts = (event: KeyboardEvent) => {
      // In detail view, use Option+Shift+ArrowUp/ArrowDown to move
      // through the previously filtered task list without affecting caret movement.
      if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) {
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        navigateDetailTaskByOffset(-1);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        navigateDetailTaskByOffset(1);
      }
    };

    window.addEventListener("keydown", handleDetailNavigationShortcuts, true);
    return () => {
      window.removeEventListener(
        "keydown",
        handleDetailNavigationShortcuts,
        true,
      );
    };
  }, [navigateDetailTaskByOffset, selectedTaskId]);

  useEffect(() => {
    if (selectedTaskId !== null) return;

    const isTextEntryTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tagName = target.tagName.toLowerCase();
      if (tagName === "input" || tagName === "textarea" || tagName === "select")
        return true;
      if (target.isContentEditable) return true;
      return !!target.closest(
        "input, textarea, select, [contenteditable='true']",
      );
    };

    const handleListNavigation = (event: KeyboardEvent) => {
      if (
        !["ArrowDown", "ArrowUp", "Home", "End", "Escape"].includes(event.key)
      ) {
        return;
      }

      if (
        event.defaultPrevented ||
        event.altKey ||
        isTextEntryTarget(event.target) ||
        (event.target instanceof HTMLElement &&
          event.target.closest('.todo-task-row[aria-pressed="true"]'))
      ) {
        return;
      }

      const container = taskListContainerRef.current;
      if (!container) return;

      const rows = Array.from(
        container.querySelectorAll<HTMLElement>(".todo-task-row"),
      );
      if (rows.length === 0) return;

      if (event.key === "Escape") {
        event.preventDefault();
        setHighlightedTaskId(null);
        const activeElement = document.activeElement;
        if (
          activeElement instanceof HTMLElement &&
          activeElement.closest(".todo-task-row")
        ) {
          activeElement.blur();
        }
        return;
      }

      const focusAndSelectIndex = (index: number) => {
        if (index < 0 || index >= rows.length) return;
        rows[index]?.focus();
        const task = visibleTasks[index];
        if (task) {
          setHighlightedTaskId(task.id);
        }
      };

      const activeElement = document.activeElement;
      const activeIndex = rows.findIndex((row) => row === activeElement);

      if (event.key === "Home") {
        event.preventDefault();
        focusAndSelectIndex(0);
        return;
      }

      if (event.key === "End") {
        event.preventDefault();
        focusAndSelectIndex(rows.length - 1);
        return;
      }

      if (event.key === "ArrowDown") {
        if (activeIndex === rows.length - 1) {
          setHighlightedTaskId(null);
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          return;
        }

        event.preventDefault();
        const nextIndex = activeIndex < 0 ? 0 : activeIndex + 1;
        focusAndSelectIndex(nextIndex);
        return;
      }

      if (event.key === "ArrowUp") {
        if (activeIndex === 0) {
          setHighlightedTaskId(null);
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          return;
        }

        event.preventDefault();
        const prevIndex = activeIndex < 0 ? rows.length - 1 : activeIndex - 1;
        focusAndSelectIndex(prevIndex);
      }
    };

    window.addEventListener("keydown", handleListNavigation, true);
    return () => {
      window.removeEventListener("keydown", handleListNavigation, true);
    };
  }, [selectedTaskId, visibleTasks]);

  useEffect(() => {
    return () => {
      if (copyMarkdownResetTimerRef.current !== null) {
        window.clearTimeout(copyMarkdownResetTimerRef.current);
      }
      if (copyLinkResetTimerRef.current !== null) {
        window.clearTimeout(copyLinkResetTimerRef.current);
      }
    };
  }, []);

  const handleCopyTaskMarkdown = useCallback(async () => {
    if (!selectedTask) return;

    const draft = detailDraft;
    const title =
      (draft?.title ?? selectedTask.title).trim() || "Untitled Task";
    const status = (
      draft?.status ??
      normalizeTaskStatus(selectedTask.status, selectedTask.completed)
    )
      .replace(/_/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
    const dueDate = draft?.dueDate ?? selectedTask.due_date ?? "";
    const accountId = draft?.accountId ?? selectedTask.account_id;
    const accountName =
      accountId == null
        ? null
        : (accountsById.get(accountId)?.name ??
          selectedTask.account_name ??
          null);
    const assignees = selectedTask.assignees ?? [];
    const details = (draft?.details ?? selectedTask.details ?? "").trim();

    const quoteYaml = (value: string) =>
      `"${value.replace(/\\/g, "\\\\").replace(/\"/g, '\\\"').replace(/\n/g, "\\n")}"`;

    const taskLink = buildTaskShareLink(selectedTask.id);
    const frontmatter = [
      "---",
      `title: ${quoteYaml(title)}`,
      `task_id: ${quoteYaml(String(selectedTask.id))}`,
      `status: ${quoteYaml(status)}`,
      `company: ${accountName ? quoteYaml(accountName) : "null"}`,
      `due_date: ${dueDate ? quoteYaml(dueDate) : "null"}`,
      `link: ${quoteYaml(taskLink)}`,
      assignees.length > 0
        ? `assignees:\n${assignees.map((assignee) => `  - ${quoteYaml(assignee)}`).join("\n")}`
        : "assignees: []",
      "---",
    ].join("\n");

    const body = details || `# ${title}`;
    const markdown = `${frontmatter}\n\n${body}`;

    try {
      try {
        await writeClipboardText(markdown);
      } catch {
        await navigator.clipboard.writeText(markdown);
      }

      setMarkdownCopied(true);
      if (copyMarkdownResetTimerRef.current !== null) {
        window.clearTimeout(copyMarkdownResetTimerRef.current);
      }
      copyMarkdownResetTimerRef.current = window.setTimeout(() => {
        setMarkdownCopied(false);
        copyMarkdownResetTimerRef.current = null;
      }, 2000);
    } catch (error) {
      console.error("Failed to copy task markdown:", error);
      toastError("Failed to copy task markdown");
    }
  }, [accountsById, detailDraft, selectedTask]);

  const handleCopyTaskLink = useCallback(async () => {
    if (!selectedTask) return;

    try {
      const link = buildTaskShareLink(selectedTask.id);
      try {
        await writeClipboardText(link);
      } catch {
        await navigator.clipboard.writeText(link);
      }

      setLinkCopied(true);
      if (copyLinkResetTimerRef.current !== null) {
        window.clearTimeout(copyLinkResetTimerRef.current);
      }
      copyLinkResetTimerRef.current = window.setTimeout(() => {
        setLinkCopied(false);
        copyLinkResetTimerRef.current = null;
      }, 2000);
    } catch (error) {
      console.error("Failed to copy task link:", error);
      toastError("Failed to copy task link");
    }
  }, [selectedTask]);

  useEffect(() => {
    if (selectedTaskId === null) return;

    const handleDetailCopyShortcuts = (event: KeyboardEvent) => {
      const hasPrimaryModifier = event.metaKey || event.ctrlKey;
      if (!hasPrimaryModifier || !event.shiftKey || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === "m") {
        event.preventDefault();
        void handleCopyTaskMarkdown();
      } else if (key === "c") {
        event.preventDefault();
        void handleCopyTaskLink();
      }
    };

    window.addEventListener("keydown", handleDetailCopyShortcuts, true);
    return () => {
      window.removeEventListener("keydown", handleDetailCopyShortcuts, true);
    };
  }, [handleCopyTaskLink, handleCopyTaskMarkdown, selectedTaskId]);

  // ── Restore scroll position when returning from detail view ──
  const prevSelectedTaskRef = useRef<typeof selectedTask>(null);
  useEffect(() => {
    const wasInDetail = prevSelectedTaskRef.current !== null;
    const nowInList = selectedTask === null;
    prevSelectedTaskRef.current = selectedTask;
    if (wasInDetail && nowInList && savedScrollTopRef.current > 0) {
      requestAnimationFrame(() => {
        taskListContainerRef.current?.scrollTo(0, savedScrollTopRef.current);
      });
    }
  }, [selectedTask]);

  // ── Virtualized list ──
  const TASK_ROW_HEIGHT = 37;
  const MOBILE_TASK_ROW_HEIGHT = 76;
  const [isMobileTaskRows, setIsMobileTaskRows] = useState(() => {
    if (typeof window === "undefined") return false;
    return !isDesktop() && window.innerWidth <= 640;
  });

  useEffect(() => {
    if (typeof window === "undefined" || isDesktop()) {
      setIsMobileTaskRows(false);
      return;
    }

    const updateIsMobileTaskRows = () => {
      setIsMobileTaskRows(window.innerWidth <= 640);
    };

    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateIsMobileTaskRows();
      });
    };

    updateIsMobileTaskRows();
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      window.removeEventListener("resize", onResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  const getTaskRowEstimate = useCallback(
    () => (isMobileTaskRows ? MOBILE_TASK_ROW_HEIGHT : TASK_ROW_HEIGHT),
    [isMobileTaskRows],
  );
  const taskVirtualizer = useVirtualizer({
    count: visibleTasks.length + (hasNextPage ? 1 : 0), // +1 for sentinel/loading row
    getScrollElement: () => taskListContainerRef.current,
    getItemKey: (index) => visibleTasks[index]?.id ?? "load-more-sentinel",
    estimateSize: getTaskRowEstimate,
    measureElement: isMobileTaskRows
      ? (element) => element.getBoundingClientRect().height
      : undefined,
    overscan: 20,
  });

  useEffect(() => {
    taskVirtualizer.measure();
  }, [isMobileTaskRows, taskVirtualizer]);

  // Trigger infinite-scroll fetch when virtualizer renders near the end
  useEffect(() => {
    const lastItem = taskVirtualizer.getVirtualItems().at(-1);
    if (!lastItem) return;
    if (
      lastItem.index >= visibleTasks.length - 1 &&
      hasNextPage &&
      !isFetchingNextPage
    ) {
      void fetchNextPage();
    }
  }, [
    taskVirtualizer.getVirtualItems(),
    visibleTasks.length,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  ]);

  const renderTaskRowContent = (task: AccountTaskWithAccount) => {
    const taskStatus = normalizeTaskStatus(task.status, task.completed);
    const taskAccountId = task.account_id;
    const taskAccount = task.account_id == null ? undefined : accountsById.get(task.account_id);
    const isBulkSelected = selectedTaskIds.has(task.id);
    return <>
      <div className="todo-row__title-cell">
        <input
          type="checkbox"
          className="todo-row__select"
          checked={isBulkSelected}
          disabled={isBulkMutating}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) =>
            handleTaskSelectionChange(task.id, event)
          }
          aria-label={`Select task ${task.title}`}
        />
        <div className="todo-row__title-wrap">
          <span className="todo-row__title">{task.title}</span>
        </div>
      </div>
      <div className="todo-row__meta-line">
        <div className="todo-row__account">
          {taskAccountId == null ? (
            <span className="todo-account-pill" title="No account">
              <TaskRowAccountLogo
                name={task.account_name}
                domain={taskAccount?.domain ?? null}
              />
              <span className="todo-account-pill__label">
                {task.account_name}
              </span>
            </span>
          ) : (
            <button
              type="button"
              className="todo-account-pill"
              onClick={(event) => {
                event.stopPropagation();
                onOpenAccount(taskAccountId);
              }}
              title={`Open ${task.account_name}`}
            >
              <TaskRowAccountLogo
                name={task.account_name}
                domain={taskAccount?.domain ?? null}
              />
              <span className="todo-account-pill__label">
                {task.account_name}
              </span>
            </button>
          )}
        </div>
        <div className="todo-row__status">
          <TaskStatusInlineDropdown
            value={taskStatus}
            ariaLabel={`Change status for ${task.title}`}
            triggerClassName={`todo-status-pill todo-status-pill--${taskStatus.replace("_", "-")}`}
            onChange={(nextStatus) => {
              updateTaskMutation.mutate({
                taskId: task.id,
                accountId: task.account_id,
                title: task.title,
                details: task.details,
                dueDate: task.due_date,
                status: nextStatus,
                completed: isClosedStatus(nextStatus),
              });
            }}
          />
        </div>
        <div className="todo-row__assignees">
          <TaskAssigneePicker
            assignees={task.assignees ?? []}
            orgUsers={combinedOrgUsers}
            orgUsersByEmail={orgUsersByEmail}
            onChange={(next) =>
              updateTaskAssigneesMutation.mutate({
                taskId: task.id,
                accountId: task.account_id,
                assignees: next,
              })
            }
            buttonClassName="todo-row__assignees-button task-assignee-picker__row-button"
            triggerAvatarSize={18}
            showChevron={false}
            onBeforeOpen={() => void refetchOrgUsers()}
            stopPropagationOnClick
          />
        </div>
        <div className="todo-row__due">
          <TaskDueDateLabel
            value={task.due_date}
            className={`todo-due ${dueClass(task.due_date)}`}
          />
        </div>
        <div
          className="todo-row__updated"
          title={formatUpdatedAtTooltip(task.updated_at)}
        >
          {formatUpdatedAt(task.updated_at)}
        </div>
      </div>
      <div className="todo-row__end">
        <div className="todo-row__actions">
          <ActionIconButton
            label="Edit task"
            size="compact"
            onClick={(event) => {
              event.stopPropagation();
              setModalState({ mode: "edit", task });
            }}
          >
            <PencilIcon width={12} height={12} />
          </ActionIconButton>
          <ActionIconButton
            label="Delete task"
            size="compact"
            tone="danger"
            onClick={async (event) => {
              event.stopPropagation();
              const ok = await askDialog(
                `Delete task \"${task.title}\"?`,
                {
                  title: "Delete Task",
                  kind: "warning",
                },
              );
              if (!ok) return;

              deleteTaskMutation.mutate({
                taskId: task.id,
                accountId: task.account_id,
              });
            }}
          >
            <TrashIcon width={12} height={12} />
          </ActionIconButton>
        </div>
      </div>
    </>;
  };

  return (
    <div className="all-account-todos ui-fill-col">
      <span className="todo-reorder-announcement" role="status" aria-live="polite">
        {reorderAnnouncement}
      </span>
      <header className="all-account-todos__breadcrumb-bar" ref={tasksHeaderRef}>
        <div className="all-account-todos__breadcrumb">
          {isInDetailMode ? (
            <button
              type="button"
              className="all-account-todos__breadcrumb-link"
              onClick={() => selectTaskWithPendingSave(null)}
            >
              Tasks
            </button>
          ) : (
            <>
              <span className="all-account-todos__breadcrumb-label">Tasks</span>
              <span className="breadcrumb-pill all-account-todos__breadcrumb-pill">
                <span className="all-account-todos__breadcrumb-count">
                  {totalCount}
                </span>
                <span className="all-account-todos__breadcrumb-count-label">
                  {totalCount === 1 ? "Task" : "Tasks"}
                </span>
              </span>
            </>
          )}
          {selectedTask ? (
            <>
              <span
                className="all-account-todos__breadcrumb-separator"
                aria-hidden="true"
              >
                <svg
                  width={12}
                  height={12}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </span>
              <span className="breadcrumb-pill all-account-todos__breadcrumb-pill">
                {detailDraft?.title || selectedTask.title}
              </span>
            </>
          ) : null}
        </div>
        <HeaderActionRow className="all-account-todos__breadcrumb-actions">
          {isInDetailMode ? (
            <>
              <ShortcutChip
                label="Copy task as markdown"
                shortcut="⌘⇧M"
                position="bottom"
                delay={250}
              >
                <HeaderActionButton
                  label="Copy task as markdown"
                  appearance="ghost"
                  size="compact"
                  tooltip={null}
                  tone={markdownCopied ? "success" : "default"}
                  onClick={() => {
                    void handleCopyTaskMarkdown();
                  }}
                  icon={markdownCopied ? <CheckIcon /> : <ClipboardIcon />}
                />
              </ShortcutChip>
              <ShortcutChip
                label="Copy task link"
                shortcut="⌘⇧C"
                position="bottom"
                delay={250}
              >
                <HeaderActionButton
                  label="Copy task link"
                  appearance="ghost"
                  size="compact"
                  tooltip={null}
                  tone={linkCopied ? "success" : "default"}
                  onClick={() => {
                    void handleCopyTaskLink();
                  }}
                  icon={linkCopied ? <CheckIcon /> : <LinkIcon />}
                />
              </ShortcutChip>
              <div
                className="all-account-todos__breadcrumb-nav"
                role="group"
                aria-label="Task navigation"
              >
                <ShortcutChip
                  label="Previous task"
                  shortcut="⌥⇧↑"
                  position="bottom"
                  delay={250}
                >
                  <HeaderActionButton
                    label="Previous task"
                    appearance="ghost"
                    size="compact"
                    tooltip={null}
                    onClick={() => navigateDetailTaskByOffset(-1)}
                    disabled={!canSelectPreviousTask}
                    icon={<ArrowUpIcon />}
                  />
                </ShortcutChip>
                <ShortcutChip
                  label="Next task"
                  shortcut="⌥⇧↓"
                  position="bottom"
                  delay={250}
                >
                  <HeaderActionButton
                    label="Next task"
                    appearance="ghost"
                    size="compact"
                    tooltip={null}
                    onClick={() => navigateDetailTaskByOffset(1)}
                    disabled={!canSelectNextTask}
                    icon={
                      <ArrowUpIcon className="all-account-todos__breadcrumb-nav-icon--down" />
                    }
                  />
                </ShortcutChip>
              </div>
            </>
          ) : (
            <>
              <HeaderActionRow className="all-account-todos__controls all-account-todos__controls--inline">
                {visibleTasks.length > 0 ? (
                  <label className="all-account-todos__select-all">
                    <input
                      type="checkbox"
                      checked={areAllVisibleSelected}
                      disabled={isBulkMutating || visibleTasks.length === 0}
                      ref={(el) => {
                        if (!el) return;
                        el.indeterminate = hasSomeVisibleSelected;
                      }}
                      onChange={(event) => {
                        setManySelected(visibleTaskIds, event.target.checked);
                      }}
                    />
                    <span>Select all</span>
                  </label>
                ) : null}
                <HeaderSearch
                  value={searchText}
                  onValueChange={setSearchText}
                  label="Search tasks"
                />

                <div className="tasks-dropdown">
                  <HeaderActionButton
                    label="Filter"
                    tooltip={`Filter tasks: ${getFilterLabel(filterOption)}`}
                    icon={<LuListFilter />}
                    iconOnly={!showTaskHeaderActionLabels}
                    selected={filterOption !== "all" || showFilterDropdown}
                    aria-label="Filter tasks"
                    onClick={() => {
                      setShowFilterDropdown((prev) => !prev);
                      setShowSortDropdown(false);
                    }}
                  />

                  {showFilterDropdown ? (
                    <div className="tasks-dropdown__menu">
                      {(
                        [
                          ["all", "All Tasks"],
                          ["open", "Open"],
                          ["completed", "Closed"],
                          ["due-today", "Due Today"],
                          ["overdue", "Overdue"],
                          ["has-due-date", "Has Due Date"],
                          ["has-details", "Has Description"],
                        ] as Array<[TaskFilterOption, string]>
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          className={`tasks-dropdown__item ${filterOption === value ? "tasks-dropdown__item--active" : ""}`}
                          onClick={() => {
                            setFilterOption(value);
                            setShowFilterDropdown(false);
                          }}
                        >
                          {filterOption === value ? (
                            <CheckIcon width={12} height={12} />
                          ) : null}
                          <span>{label}</span>
                        </button>
                      ))}

                      <div className="tasks-dropdown__divider" />
                      <div className="tasks-dropdown__search">
                        <SearchIcon width={12} height={12} />
                        <input
                          type="text"
                          placeholder="Search accounts..."
                          value={accountFilterQuery}
                          onChange={(event) =>
                            setAccountFilterQuery(event.target.value)
                          }
                        />
                      </div>
                      <div className="tasks-dropdown__list">
                        {filteredAccounts.map((account) => {
                          const value =
                            `account-${account.id}` as TaskFilterOption;
                          return (
                            <button
                              key={account.id}
                              type="button"
                              className={`tasks-dropdown__item ${filterOption === value ? "tasks-dropdown__item--active" : ""}`}
                              onClick={() => {
                                setFilterOption(value);
                                setShowFilterDropdown(false);
                              }}
                            >
                              {filterOption === value ? (
                                <CheckIcon width={12} height={12} />
                              ) : null}
                              <span>{account.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="tasks-dropdown">
                  <HeaderActionButton
                    label="Sort"
                    tooltip={`Sort tasks: ${getSortLabel(sortOption)}`}
                    icon={<LuArrowUpDown />}
                    iconOnly={!showTaskHeaderActionLabels}
                    selected={showSortDropdown}
                    aria-label="Sort tasks"
                    onClick={() => {
                      setShowSortDropdown((prev) => !prev);
                      setShowFilterDropdown(false);
                    }}
                  />

                  {showSortDropdown ? (
                    <div className="tasks-dropdown__menu">
                      {TASK_SORT_OPTIONS.map((option) => (
                        <button
                          key={option}
                          type="button"
                          className={`tasks-dropdown__item ${sortOption === option ? "tasks-dropdown__item--active" : ""}`}
                          onClick={() => {
                            saveTaskListPreferences({
                              ...taskListPreferences,
                              sortOption: option,
                            });
                            setShowSortDropdown(false);
                          }}
                        >
                          {sortOption === option ? (
                            <CheckIcon width={12} height={12} />
                          ) : null}
                          <span>{getSortLabel(option)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </HeaderActionRow>

              <ShortcutChip
                label="New task"
                shortcut="⌘⇧N"
                position="bottom"
                delay={250}
              >
                <HeaderActionButton
                  label="New task"
                  icon={<LuPlus />}
                  iconOnly={false}
                  tone="primary"
                  aria-label="Create new task"
                  onClick={() => setModalState({ mode: "create" })}
                />
              </ShortcutChip>
            </>
          )}
        </HeaderActionRow>
      </header>

      {!isInDetailMode && hasActiveFilters && (
        <div
          className="tasks-filter-bar"
          role="group"
          aria-label="Active task filters"
        >
          {filterOption === "open" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Status</span>
              <span className="tasks-filter-pill__value">Open</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear open filter"
                title="Clear open filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "completed" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Status</span>
              <span className="tasks-filter-pill__value">Closed</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear completed filter"
                title="Clear completed filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "due-today" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Due</span>
              <span className="tasks-filter-pill__value">Today</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear due today filter"
                title="Clear due today filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "overdue" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Due</span>
              <span className="tasks-filter-pill__value">Overdue</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear overdue filter"
                title="Clear overdue filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "has-due-date" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Due Date</span>
              <span className="tasks-filter-pill__value">Set</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear due date filter"
                title="Clear due date filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {filterOption === "has-details" && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Description</span>
              <span className="tasks-filter-pill__value">Present</span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear description filter"
                title="Clear description filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {dropdownAccountId !== null && (
            <div className="tasks-filter-pill">
              <span className="tasks-filter-pill__category">Account</span>
              <span className="tasks-filter-pill__value tasks-filter-pill__value--account">
                <TaskRowAccountLogo
                  name={dropdownAccountName ?? "Account"}
                  domain={dropdownAccount?.domain ?? null}
                />
                {dropdownAccountName ?? "Account"}
              </span>
              <button
                className="tasks-filter-pill__close"
                onClick={() => setFilterOption("all")}
                aria-label="Clear account filter"
                title="Clear account filter"
              >
                <CloseIcon width={10} height={10} />
              </button>
            </div>
          )}

          {canClearFilters && (
            <button
              className="tasks-filter-bar__clear"
              onClick={clearAllFilters}
              title="Clear all filters"
            >
              Clear all
            </button>
          )}
        </div>
      )}

      <div
        ref={taskListContainerRef}
        className={`all-account-todos__list ${!isInDetailMode && visibleTasks.length === 0 ? "all-account-todos__list--empty" : ""}`}
      >
        {selectedTask ? (
          <TaskDetailView
            task={selectedTask}
            draft={detailDraft}
            useDraftValues={detailDraftEditedByUserRef.current && isDetailDirty}
            accounts={accounts}
            orgUsers={combinedOrgUsers}
            orgUsersByEmail={orgUsersByEmail}
            onDraftChange={applyTaskDraftUpdate}
            onInteraction={() => {
              lastInteractionAtRef.current = Date.now();
            }}
            onAssigneesChange={(next) =>
              updateTaskAssigneesMutation.mutate({
                taskId: selectedTask.id,
                accountId: selectedTask.account_id,
                assignees: next,
              })
            }
            onRefetchOrgUsers={() => void refetchOrgUsers()}
            titleRef={detailTitleRef}
          />
        ) : isResolvingInitialTasks ? null : visibleTasks.length === 0 ? (
          <div
            className="all-account-todos__empty-state"
            role="status"
            aria-live="polite"
          >
            <div className="all-account-todos__empty-art" aria-hidden="true">
              <svg
                viewBox="20 0 220 170"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                <defs>
                  <linearGradient
                    id="cardGrad"
                    x1="110"
                    y1="30"
                    x2="110"
                    y2="120"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop offset="0" stopColor="var(--surface-1)" />
                    <stop offset="1" stopColor="var(--surface-2)" />
                  </linearGradient>
                  <linearGradient
                    id="accentGrad"
                    x1="110"
                    y1="20"
                    x2="110"
                    y2="130"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop
                      offset="0"
                      stopColor="var(--accent-color)"
                      stopOpacity="0.15"
                    />
                    <stop
                      offset="1"
                      stopColor="var(--accent-color)"
                      stopOpacity="0.02"
                    />
                  </linearGradient>
                </defs>

                {/* Floor Shadow */}
                <ellipse
                  cx="128"
                  cy="136"
                  rx="72"
                  ry="8"
                  fill="color-mix(in srgb, var(--accent-color) 10%, transparent)"
                />

                {/* Background card (tilted right) */}
                <rect
                  x="95"
                  y="32"
                  width="76"
                  height="96"
                  rx="12"
                  transform="rotate(6 133 80)"
                  fill="url(#accentGrad)"
                  stroke="color-mix(in srgb, var(--accent-color) 20%, transparent)"
                  strokeWidth="1.5"
                />

                {/* Foreground card */}
                <rect
                  x="85"
                  y="24"
                  width="86"
                  height="104"
                  rx="12"
                  fill="url(#cardGrad)"
                  stroke="color-mix(in srgb, var(--border-1) 80%, transparent)"
                  strokeWidth="1.5"
                />

                {/* Checklist header line */}
                <rect
                  x="105"
                  y="40"
                  width="30"
                  height="6"
                  rx="3"
                  fill="var(--text-tertiary)"
                  opacity="0.4"
                />

                {/* Item 1 (Checked) */}
                <circle
                  cx="105"
                  cy="62"
                  r="8"
                  fill="color-mix(in srgb, var(--accent-color) 20%, transparent)"
                  stroke="var(--accent-color)"
                  strokeWidth="1.5"
                />
                <path
                  d="M102.5 62L104.5 64L108 59.5"
                  stroke="var(--accent-color)"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <rect
                  x="120"
                  y="59"
                  width="36"
                  height="6"
                  rx="3"
                  fill="var(--text-tertiary)"
                  opacity="0.3"
                />

                {/* Item 2 (Unchecked) */}
                <circle
                  cx="105"
                  cy="82"
                  r="8"
                  stroke="color-mix(in srgb, var(--border-1) 80%, transparent)"
                  strokeWidth="1.5"
                />
                <rect
                  x="120"
                  y="79"
                  width="28"
                  height="6"
                  rx="3"
                  fill="var(--text-tertiary)"
                  opacity="0.15"
                />

                {/* Item 3 (Unchecked) */}
                <circle
                  cx="105"
                  cy="102"
                  r="8"
                  stroke="color-mix(in srgb, var(--border-1) 80%, transparent)"
                  strokeWidth="1.5"
                />
                <rect
                  x="120"
                  y="99"
                  width="20"
                  height="6"
                  rx="3"
                  fill="var(--text-tertiary)"
                  opacity="0.15"
                />
              </svg>
            </div>
            <h3>No tasks found</h3>
            <p>
              Nothing matches this view yet. Start with one focused next step.
            </p>
            <button
              type="button"
              className="all-account-todos__empty-cta"
              onClick={() => setModalState({ mode: "create" })}
            >
              <PlusIcon width={12} height={12} />
              Create Task
            </button>
          </div>
        ) : (
          <SortableTaskList
            key={`${activeWorkspaceVaultId}:${sortOption}:${filterOption}:${debouncedSearch}:${canReorderTasks}`}
            items={visibleTasks.map((task) => String(task.id))}
            enabled={canReorderTasks}
            onReorder={reorderTask}
            renderOverlay={(id) => {
              const task = visibleTasks.find((task) => String(task.id) === id);
              return task ? renderTaskRowContent(task) : null;
            }}
          >
            <div
              className="todo-task-list todo-task-list--virtual"
              style={{
                height: `${taskVirtualizer.getTotalSize()}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {taskVirtualizer.getVirtualItems().map((virtualRow) => {
                // Sentinel / loading row at the end
                if (virtualRow.index >= visibleTasks.length) {
                  return (
                    <div
                      key="load-more-sentinel"
                      ref={loadMoreSentinelRef}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: `${virtualRow.size}px`,
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      {isFetchingNextPage && (
                        <div className="all-account-todos__loading-more">
                          Loading more tasks…
                        </div>
                      )}
                    </div>
                  );
                }

                const task = visibleTasks[virtualRow.index];
                if (!task) return null;
                const taskStatus = normalizeTaskStatus(
                  task.status,
                  task.completed,
                );
                const isBulkSelected = selectedTaskIds.has(task.id);
                return (
                  <SortableTaskRow
                    key={task.id}
                    id={String(task.id)}
                    enabled={canReorderTasks}
                    start={virtualRow.start}
                    size={virtualRow.size}
                    index={virtualRow.index}
                    measureElement={isMobileTaskRows ? taskVirtualizer.measureElement : undefined}
                    className={`todo-task-row navigable-row ${isClosedStatus(taskStatus) ? "is-completed" : ""} ${isBulkSelected ? "is-bulk-selected" : ""} ${selectedTaskId === task.id || (selectedTaskId === null && highlightedTaskId === task.id) ? "is-selected" : ""}`}
                    title={task.title}
                    onOpen={() => selectTaskWithPendingSave(task.id)}
                    onMove={(direction) => {
                      const nextIndex = virtualRow.index + direction;
                      const target = visibleTasks[nextIndex];
                      if (!target) return;
                      reorderTask(String(task.id), String(target.id), direction < 0 ? "before" : "after");
                      taskVirtualizer.scrollToIndex(nextIndex, { align: "auto" });
                    }}
                  >
                    {renderTaskRowContent(task)}
                  </SortableTaskRow>
                );
              })}
            </div>
          </SortableTaskList>
        )}
      </div>

      {!isInDetailMode && selectedCount > 0 ? (
        <div
          className="tasks-floating-toolbar"
          role="group"
          aria-label="Bulk task actions"
        >
          <span className="tasks-floating-toolbar__count">
            {selectedCount} selected
          </span>
          <TaskAssigneePicker
            assignees={bulkAssignees}
            orgUsers={combinedOrgUsers}
            orgUsersByEmail={orgUsersByEmail}
            onChange={(next) => {
              void applyBulkAssignees(next);
            }}
            buttonClassName="tasks-floating-toolbar__chip tasks-floating-toolbar__chip--assignees"
            showLabel
            showChevron
            triggerAvatarSize={16}
            triggerLabel="Assign selected tasks"
            tooltipContent="Assign selected tasks"
            tooltipPosition="top"
            onBeforeOpen={() => void refetchOrgUsers()}
          />
          <div className="tasks-floating-toolbar__chip tasks-floating-toolbar__chip--due">
            <TaskDatePicker
              value={bulkDueDateValue}
              onChange={(nextValue) => {
                void applyBulkDueDate(nextValue);
              }}
            />
          </div>
          <TaskStatusInlineDropdown
            value={bulkStatusValue}
            onChange={(nextStatus) => {
              void applyBulkStatus(nextStatus);
            }}
            triggerClassName="tasks-floating-toolbar__status-trigger"
            ariaLabel="Set status for selected tasks"
          />
          <button
            type="button"
            className="btn-action tasks-floating-toolbar__delete"
            onClick={() => {
              void handleBulkDelete();
            }}
            disabled={isBulkMutating}
            title="Delete selected tasks"
          >
            <TrashIcon width={12} height={12} />
            Delete
          </button>
          <button
            type="button"
            className="btn-action"
            onClick={clearSelection}
            disabled={isBulkMutating}
            title="Clear selection"
          >
            Clear
          </button>
        </div>
      ) : null}

      <TaskModal
        open={modalState !== null}
        title={modalState?.mode === "edit" ? "Edit task" : "Create task"}
        confirmLabel={modalState?.mode === "edit" ? "Save task" : "Create task"}
        accounts={accounts}
        initialValue={initialValue}
        saveOnCloseIfDirty={modalState?.mode === "edit"}
        onCancel={() => setModalState(null)}
        onConfirm={async (value) => {
          if (modalState?.mode === "edit") {
            const nextAssignees = normalizedAssignees(value.assignees ?? []);

            await updateTaskMutation.mutateAsync({
              taskId: modalState.task.id,
              accountId: value.accountId,
              previousAccountId: modalState.task.account_id,
              title: value.title,
              details: value.details || null,
              dueDate: value.dueDate || null,
              status: value.status,
              completed: isClosedStatus(value.status),
            });

            if (!sameAssignees(modalState.task.assignees, nextAssignees)) {
              await updateTaskAssigneesMutation.mutateAsync({
                taskId: modalState.task.id,
                accountId: value.accountId,
                assignees: nextAssignees,
              });
            }
          } else {
            createTaskMutation.mutate({
              accountId: value.accountId,
              title: value.title,
              details: value.details || null,
              dueDate: value.dueDate || null,
              status: value.status,
              assignees: value.assignees ?? [],
            });
          }
          setModalState(null);
        }}
      />
    </div>
  );
}
