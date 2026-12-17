import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { invoke, listen, askDialog, normalizeId, writeClipboardText } from "../lib/platform";
import { ActionIconButton } from "./ActionIconButton";
import { useQuery } from "@tanstack/react-query";
import {
  useAccountsListQuery,
  useAllAccountTasksQuery,
  useCreateAccountTaskMutation,
  useDeleteAccountTaskMutation,
  useUpdateAccountTaskMutation,
  useUpdateTaskAssigneesMutation,
} from "../hooks/queries/useAccountsQuery";
import { useWorkspaceConfigQuery } from "../hooks/queries/useVaultsQuery";
import type { AccountTaskWithAccount, EntityId, NullableEntityId, OrgUser, UserInfo } from "../types";
import { toastError, toastSuccess } from "../utils/toastUtils";
import { fetchWorkspaceUsers } from "../utils/workspaceUsers";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import { queryKeys } from "../lib/queryClient";
import {
  PlusIcon,
  ArrowUpIcon,
  PencilIcon,
  TrashIcon,
  SearchIcon,
  FilterIcon,
  SortIcon,
  CheckIcon,
  CloseIcon,
  AccountIcon,
  ClipboardIcon,
  LinkIcon,
} from "./icons";
import { ShortcutChip } from "./ShortcutChip";
import { TaskModal, type TaskModalInitialValue } from "./tasks/TaskModal";
import { TaskDetailView } from "./tasks/TaskDetailView";
import { TaskAssigneePicker } from "./tasks/TaskAssigneePicker";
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
  taskDueDateSortKey,
} from "../utils/taskDueDate";
import { TaskDueDateLabel } from "./tasks/TaskDueDateLabel";
import { buildTaskShareLink } from "../utils/shareLinks";
import "./AllAccountsTodos.css";

type TaskSortOption =
  | "updated-desc"
  | "updated-asc"
  | "due-asc"
  | "due-desc"
  | "title-asc"
  | "title-desc";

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

function resolveDisplayName(name: string | null | undefined, email: string): string {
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

interface AllAccountsTodosProps {
  onOpenAccount: (accountId: EntityId) => void;
  initialSelectedTaskId?: number | null;
  onInitialTaskSelectionApplied?: () => void;
}

function TaskRowAccountLogo({ name: _name, domain }: { name: string; domain: string | null }) {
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

export function AllAccountsTodos({
  onOpenAccount,
  initialSelectedTaskId = null,
  onInitialTaskSelectionApplied,
}: AllAccountsTodosProps) {
  const [searchText, setSearchText] = useState("");
  const [sortOption, setSortOption] = useState<TaskSortOption>("due-asc");
  const [filterOption, setFilterOption] = useState<TaskFilterOption>("open");
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const [showSortDropdown, setShowSortDropdown] = useState(false);
  const [markdownCopied, setMarkdownCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [accountFilterQuery, setAccountFilterQuery] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<number | null>(null);
  const [detailDraft, setDetailDraft] = useState<TaskDetailDraft | null>(null);
  const [modalState, setModalState] = useState<ModalState>(null);
  const hydratedDraftTaskIdRef = useRef<number | null>(null);
  const localSaveTracker = useLocalSaveTracker(2000, "task-detail-save");
  const lastInteractionAtRef = useRef(Date.now());
  const selectedTaskRef = useRef<AccountTaskWithAccount | null>(null);
  const detailDraftRef = useRef<TaskDetailDraft | null>(null);
  const detailDraftEditedByUserRef = useRef(false);
  const isDetailDirtyRef = useRef(false);
  const lastAppliedInitialTaskIdRef = useRef<number | null>(null);
  const detailTitleRef = useRef<HTMLInputElement>(null);
  const taskListContainerRef = useRef<HTMLDivElement>(null);
  const copyMarkdownResetTimerRef = useRef<number | null>(null);
  const copyLinkResetTimerRef = useRef<number | null>(null);
  const { data: tasks = [], error, refetch: refetchTasks } = useAllAccountTasksQuery();
  const { data: accountSummaries = [] } = useAccountsListQuery();
  const createTaskMutation = useCreateAccountTaskMutation();
  const updateTaskMutation = useUpdateAccountTaskMutation();
  const deleteTaskMutation = useDeleteAccountTaskMutation();
  const updateTaskAssigneesMutation = useUpdateTaskAssigneesMutation();

  // Org users for assignee picker
  const { data: workspaceConfig } = useWorkspaceConfigQuery();
  const activeWorkspaceVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const { data: currentUserInfo } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });
  const workspaceUsersProfileKey = currentUserInfo?.email?.toLowerCase() || "unknown";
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
        name: resolveDisplayName(currentUserInfo.name || user.name, currentUserInfo.email),
        picture: currentUserInfo.picture || user.picture || null,
      };
    });
    const exists = merged.some((u) => u.email.toLowerCase() === normalizedEmail);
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
          status: normalizeTaskStatus(modalState.task.status, modalState.task.completed),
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

  const deferredSearchText = useDeferredValue(searchText);
  const { visibleTasks, totalCount } = useMemo(() => {
    const normalizedSearch = deferredSearchText.trim().toLowerCase();
    const today = getTodayIsoDateLocal();

    let filtered = tasks.filter((task) => {
      const taskStatus = normalizeTaskStatus(task.status, task.completed);
      switch (filterOption) {
        case "open":
          return !isClosedStatus(taskStatus);
        case "completed":
          return isClosedStatus(taskStatus);
        case "due-today":
          return !isClosedStatus(taskStatus) && isTaskDueDateToday(task.due_date, today);
        case "overdue":
          return !isClosedStatus(taskStatus) && isTaskDueDateBefore(task.due_date, today);
        case "has-due-date":
          return hasTaskDueDate(task.due_date);
        case "has-details":
          return (task.details ?? "").trim().length > 0;
        default:
          if (filterOption.startsWith("account-")) {
            const id = Number.parseInt(filterOption.replace("account-", ""), 10);
            return task.account_id === id;
          }
          return true;
      }
    });

    if (normalizedSearch) {
      filtered = filtered.filter((task) => {
        return (
          task.title.toLowerCase().includes(normalizedSearch) ||
          (task.details || "").toLowerCase().includes(normalizedSearch) ||
          task.account_name.toLowerCase().includes(normalizedSearch)
        );
      });
    }

    const sorted = [...filtered].sort((a, b) => {
      const createdDesc = b.created_at - a.created_at;

      switch (sortOption) {
        case "updated-desc":
          return b.updated_at - a.updated_at;
        case "updated-asc":
          return a.updated_at - b.updated_at;
        case "due-asc": {
          const aDue = taskDueDateSortKey(a.due_date, "9999-12-31");
          const bDue = taskDueDateSortKey(b.due_date, "9999-12-31");
          if (aDue !== bDue) return aDue.localeCompare(bDue);
          return createdDesc;
        }
        case "due-desc": {
          const aDue = taskDueDateSortKey(a.due_date, "0000-00-00");
          const bDue = taskDueDateSortKey(b.due_date, "0000-00-00");
          if (aDue !== bDue) return bDue.localeCompare(aDue);
          return createdDesc;
        }
        case "title-asc":
          return a.title.localeCompare(b.title) || createdDesc;
        case "title-desc":
          return b.title.localeCompare(a.title) || createdDesc;
        default:
          return 0;
      }
    });

    const openStatusTasks = tasks.filter((task) => !isClosedStatus(normalizeTaskStatus(task.status, task.completed)));
    const overdueTasks = openStatusTasks.filter((task) => isTaskDueDateBefore(task.due_date, today));
    const dueTodayTasks = openStatusTasks.filter((task) => isTaskDueDateToday(task.due_date, today));

    return {
      visibleTasks: sorted,
      totalCount: tasks.length,
      openCount: openStatusTasks.length,
      overdueCount: overdueTasks.length,
      todayCount: dueTodayTasks.length,
    };
  }, [deferredSearchText, sortOption, filterOption, tasks, dropdownAccountName]);

  const hasActiveFilters = filterOption !== "all";
  const canClearFilters = filterOption !== "all";
  const selectedTask = useMemo(
    () => (selectedTaskId === null ? null : tasks.find((task) => normalizeId(task.id) === normalizeId(selectedTaskId)) ?? null),
    [selectedTaskId, tasks],
  );

  const selectedVisibleTaskIndex = useMemo(() => {
    if (selectedTaskId === null) return -1;
    return visibleTasks.findIndex((task) => normalizeId(task.id) === normalizeId(selectedTaskId));
  }, [selectedTaskId, visibleTasks]);

  const canSelectPreviousTask = selectedVisibleTaskIndex > 0;
  const canSelectNextTask =
    selectedVisibleTaskIndex >= 0 && selectedVisibleTaskIndex < visibleTasks.length - 1;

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
        previousAccountId: canonicalDraft.accountId !== task.account_id ? task.account_id : undefined,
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
    if (hydratedDraftTaskIdRef.current !== selectedTask.id) return;

    const payload = buildTaskUpdatePayload(
      selectedTask,
      detailDraftRef.current,
      isDetailDirtyRef.current,
    );
    if (!payload) return;
    void taskAutosaveQueue.flushLatest(payload);
  }, [buildTaskUpdatePayload, taskAutosaveQueue]);

  const selectTaskWithPendingSave = useCallback(
    (nextTaskId: number | null) => {
      const currentTaskId = selectedTaskRef.current?.id ?? null;
      if (currentTaskId !== nextTaskId) {
        flushLatestTaskAutosave();
        // Clear current draft before switching selection so old draft state
        // can never be associated with the next task during transition renders.
        hydratedDraftTaskIdRef.current = null;
        detailDraftEditedByUserRef.current = false;
        setDetailDraft(null);
      }
      setSelectedTaskId(nextTaskId);
    },
    [flushLatestTaskAutosave],
  );

  const navigateDetailTaskByOffset = useCallback(
    (offset: -1 | 1) => {
      if (selectedTaskId === null) {
        return;
      }

      const currentIndex = visibleTasks.findIndex((task) => normalizeId(task.id) === normalizeId(selectedTaskId));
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
    if (selectedTaskId !== null && !selectedTask) {
      setSelectedTaskId(null);
    }
  }, [selectedTaskId, selectedTask]);

  useEffect(() => {
    if (initialSelectedTaskId === null) {
      return;
    }

    if (lastAppliedInitialTaskIdRef.current === initialSelectedTaskId) {
      return;
    }

    lastAppliedInitialTaskIdRef.current = initialSelectedTaskId;
    selectTaskWithPendingSave(initialSelectedTaskId);
    onInitialTaskSelectionApplied?.();
  }, [initialSelectedTaskId, onInitialTaskSelectionApplied, selectTaskWithPendingSave]);

  useEffect(() => {
    if (selectedTaskId === null) {
      hydratedDraftTaskIdRef.current = null;
      taskAutosaveQueue.reset({ clearLastKey: true });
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

    if (hydratedDraftTaskIdRef.current === selectedTask.id) {
      const currentDraft = detailDraftRef.current;
      // Preserve dirty draft only when it originated from user edits.
      if (!currentDraft || (isDetailDirtyRef.current && detailDraftEditedByUserRef.current)) {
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

    hydratedDraftTaskIdRef.current = selectedTask.id;
    detailDraftEditedByUserRef.current = false;
    setDetailDraft(nextDraft);
  }, [selectedTaskId, selectedTask]);

  useEffect(() => {
    if (selectedTaskId === null) {
      return;
    }

    let disposed = false;
    let cleanup: (() => void) | null = null;

    const registerListener = async () => {
      const unlisten = await listen<{ reason?: string; domains?: string[] }>(
        "sync-data-changed",
        (event) => {
          const payloadDomains = event.payload?.domains ?? [];
          if (payloadDomains.length > 0 && !payloadDomains.includes("account_tasks")) {
            return;
          }

          const shouldIgnore =
            localSaveTracker.isLikelyLocalEcho() &&
            detailDraftEditedByUserRef.current;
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

    // During task switching there is a transient render where selectedTask points
    // to the new task while detailDraft still belongs to the previous task.
    // Skip autosave until the draft is hydrated for the selected task.
    if (hydratedDraftTaskIdRef.current !== selectedTask.id) {
      return;
    }

    if (!detailDraftEditedByUserRef.current) {
      return;
    }

    const payload = buildTaskUpdatePayload(selectedTask, detailDraft, isDetailDirty);
    if (!payload) return;

    taskAutosaveQueue.schedule(payload);
  }, [buildTaskUpdatePayload, detailDraft, isDetailDirty, selectedTask, taskAutosaveQueue]);

  useEffect(() => {
    return () => {
      flushLatestTaskAutosave();
    };
  }, [flushLatestTaskAutosave]);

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
      window.removeEventListener("keydown", handleDetailNavigationShortcuts, true);
    };
  }, [navigateDetailTaskByOffset, selectedTaskId]);

  useEffect(() => {
    if (selectedTaskId !== null) return;

    const isTextEntryTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tagName = target.tagName.toLowerCase();
      if (tagName === "input" || tagName === "textarea" || tagName === "select") return true;
      if (target.isContentEditable) return true;
      return !!target.closest("input, textarea, select, [contenteditable='true']");
    };

    const handleListNavigation = (event: KeyboardEvent) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        return;
      }

      if (isTextEntryTarget(event.target)) {
        return;
      }

      const container = taskListContainerRef.current;
      if (!container) return;

      const rows = Array.from(
        container.querySelectorAll<HTMLElement>(".todo-task-row"),
      );
      if (rows.length === 0) return;

      const focusAndSelectIndex = (index: number) => {
        if (index < 0 || index >= rows.length) return;
        rows[index]?.focus();
        const task = visibleTasks[index];
        if (task) {
          selectTaskWithPendingSave(task.id);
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
        event.preventDefault();
        const nextIndex = activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + 1);
        focusAndSelectIndex(nextIndex);
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        const prevIndex = activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - 1);
        focusAndSelectIndex(prevIndex);
      }
    };

    window.addEventListener("keydown", handleListNavigation, true);
    return () => {
      window.removeEventListener("keydown", handleListNavigation, true);
    };
  }, [selectedTaskId, selectTaskWithPendingSave, visibleTasks]);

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
    const title = (draft?.title ?? selectedTask.title).trim() || "Untitled Task";
    const status = (draft?.status ?? normalizeTaskStatus(selectedTask.status, selectedTask.completed))
      .replace(/_/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
    const dueDate = draft?.dueDate ?? (selectedTask.due_date ?? "");
    const accountId = draft?.accountId ?? selectedTask.account_id;
    const accountName =
      accountId == null
        ? null
        : accountsById.get(accountId)?.name ?? selectedTask.account_name ?? null;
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
      toastSuccess("Task markdown copied");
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
      toastSuccess("Task link copied");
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

  return (
    <div className="all-account-todos ui-fill-col">
      <header className="all-account-todos__breadcrumb-bar">
        <div className="all-account-todos__breadcrumb">
          {selectedTask ? (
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
                <span className="all-account-todos__breadcrumb-count">{totalCount}</span>
                <span className="all-account-todos__breadcrumb-count-label">
                  {totalCount === 1 ? "Task" : "Tasks"}
                </span>
              </span>
            </>
          )}
          {selectedTask ? (
            <>
              <span className="all-account-todos__breadcrumb-separator" aria-hidden="true">
                <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </span>
              <span className="breadcrumb-pill all-account-todos__breadcrumb-pill">{detailDraft?.title || selectedTask.title}</span>
            </>
          ) : null}
        </div>
        <div className="all-account-todos__breadcrumb-actions">
          {selectedTask ? (
            <>
              <ShortcutChip label="Copy task as markdown" shortcut="⌘⇧M" position="bottom" delay={250}>
                <button
                  type="button"
                  className={`btn-action btn-action--icon all-account-todos__breadcrumb-copy-markdown${markdownCopied ? " btn-action--copied" : ""}`}
                  onClick={() => {
                    void handleCopyTaskMarkdown();
                  }}
                  title="Copy task as markdown"
                  aria-label="Copy task as markdown"
                >
                  <span className="btn-action__icon-swap" aria-hidden="true">
                    <ClipboardIcon width={14} height={14} className={`btn-action__icon ${markdownCopied ? "btn-action__icon--out" : "btn-action__icon--in"}`} />
                    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" className={`btn-action__icon ${markdownCopied ? "btn-action__icon--in" : "btn-action__icon--out"}`}><polyline points="20 6 9 17 4 12" /></svg>
                  </span>
                </button>
              </ShortcutChip>
              <ShortcutChip label="Copy task link" shortcut="⌘⇧C" position="bottom" delay={250}>
                <button
                  type="button"
                  className={`btn-action btn-action--icon all-account-todos__breadcrumb-copy-link${linkCopied ? " btn-action--copied" : ""}`}
                  onClick={() => {
                    void handleCopyTaskLink();
                  }}
                  title="Copy task link"
                  aria-label="Copy task link"
                >
                  <span className="btn-action__icon-swap" aria-hidden="true">
                    <LinkIcon width={14} height={14} className={`btn-action__icon ${linkCopied ? "btn-action__icon--out" : "btn-action__icon--in"}`} />
                    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" className={`btn-action__icon ${linkCopied ? "btn-action__icon--in" : "btn-action__icon--out"}`}><polyline points="20 6 9 17 4 12" /></svg>
                  </span>
                </button>
              </ShortcutChip>
              <div className="all-account-todos__breadcrumb-nav" role="group" aria-label="Task navigation">
                <ShortcutChip label="Previous task" shortcut="⌥⇧↑" position="bottom" delay={250}>
                  <button
                    type="button"
                    className="all-account-todos__breadcrumb-nav-btn all-account-todos__breadcrumb-nav-btn--prev"
                    onClick={() => navigateDetailTaskByOffset(-1)}
                    disabled={!canSelectPreviousTask}
                    aria-label="Previous task"
                  >
                    <ArrowUpIcon width={16} height={16} className="all-account-todos__breadcrumb-nav-icon" />
                  </button>
                </ShortcutChip>
                <ShortcutChip label="Next task" shortcut="⌥⇧↓" position="bottom" delay={250}>
                  <button
                    type="button"
                    className="all-account-todos__breadcrumb-nav-btn all-account-todos__breadcrumb-nav-btn--next"
                    onClick={() => navigateDetailTaskByOffset(1)}
                    disabled={!canSelectNextTask}
                    aria-label="Next task"
                  >
                    <ArrowUpIcon width={16} height={16} className="all-account-todos__breadcrumb-nav-icon all-account-todos__breadcrumb-nav-icon--down" />
                  </button>
                </ShortcutChip>
              </div>
            </>
          ) : (
            <>
              <div className="all-account-todos__controls all-account-todos__controls--inline">
                <label className="all-account-todos__search">
                  <SearchIcon width={14} height={14} />
                  <input
                    type="text"
                    value={searchText}
                    onChange={(event) => setSearchText(event.target.value)}
                    placeholder="Search"
                    aria-label="Search tasks"
                  />
                </label>

                <div className="tasks-dropdown">
                  <button
                    type="button"
                    className={`tasks-dropdown__trigger ${filterOption !== "all" ? "tasks-dropdown__trigger--active" : ""}`}
                    aria-label="Filter tasks"
                    title="Filter tasks"
                    onClick={() => {
                      setShowFilterDropdown((prev) => !prev);
                      setShowSortDropdown(false);
                    }}
                  >
                    <FilterIcon width={14} height={14} />
                    <span>{getFilterLabel(filterOption)}</span>
                  </button>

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
                          {filterOption === value ? <CheckIcon width={12} height={12} /> : null}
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
                          onChange={(event) => setAccountFilterQuery(event.target.value)}
                        />
                      </div>
                      <div className="tasks-dropdown__list">
                        {filteredAccounts.map((account) => {
                          const value = `account-${account.id}` as TaskFilterOption;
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
                              {filterOption === value ? <CheckIcon width={12} height={12} /> : null}
                              <span>{account.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="tasks-dropdown">
                  <button
                    type="button"
                    className="tasks-dropdown__trigger"
                    aria-label="Sort tasks"
                    title="Sort tasks"
                    onClick={() => {
                      setShowSortDropdown((prev) => !prev);
                      setShowFilterDropdown(false);
                    }}
                  >
                    <SortIcon width={14} height={14} />
                    <span>{getSortLabel(sortOption)}</span>
                  </button>

                  {showSortDropdown ? (
                    <div className="tasks-dropdown__menu">
                      {(
                        [
                          "due-asc",
                          "due-desc",
                          "updated-desc",
                          "updated-asc",
                          "title-asc",
                          "title-desc",
                        ] as TaskSortOption[]
                      ).map((option) => (
                        <button
                          key={option}
                          type="button"
                          className={`tasks-dropdown__item ${sortOption === option ? "tasks-dropdown__item--active" : ""}`}
                          onClick={() => {
                            setSortOption(option);
                            setShowSortDropdown(false);
                          }}
                        >
                          {sortOption === option ? <CheckIcon width={12} height={12} /> : null}
                          <span>{getSortLabel(option)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>


              </div>

              <button
                type="button"
                className="btn-action"
                aria-label="Create new task"
                title="Create new task"
                onClick={() => setModalState({ mode: "create" })}
              >
                <PlusIcon width={12} height={12} />
                <span className="all-account-todos__new-task-label">New Task</span>
              </button>
            </>
          )}
        </div>
      </header>

      {!selectedTask && hasActiveFilters && (
        <div className="tasks-filter-bar" role="group" aria-label="Active task filters">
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
                <TaskRowAccountLogo name={dropdownAccountName ?? "Account"} domain={dropdownAccount?.domain ?? null} />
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
            <button className="tasks-filter-bar__clear" onClick={clearAllFilters} title="Clear all filters">
              Clear all
            </button>
          )}
        </div>
      )}

      <div
        ref={taskListContainerRef}
        className={`all-account-todos__list ${!selectedTask && visibleTasks.length === 0 ? "all-account-todos__list--empty" : ""}`}
      >
        {selectedTask ? (
          <TaskDetailView
            task={selectedTask}
            draft={detailDraft}
            useDraftValues={detailDraftEditedByUserRef.current && isDetailDirty}
            accounts={accounts}
            orgUsers={combinedOrgUsers}
            orgUsersByEmail={orgUsersByEmail}
            onDraftChange={(updater) => {
              lastInteractionAtRef.current = Date.now();
              detailDraftEditedByUserRef.current = true;
              setDetailDraft(updater);
            }}
            onInteraction={() => { lastInteractionAtRef.current = Date.now(); }}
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
        ) : visibleTasks.length === 0 ? (
          <div className="all-account-todos__empty-state" role="status" aria-live="polite">
            <div className="all-account-todos__empty-art" aria-hidden="true">
              <svg viewBox="0 0 220 170" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <linearGradient id="cardGrad" x1="110" y1="30" x2="110" y2="120" gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor="var(--surface-1)" />
                    <stop offset="1" stopColor="var(--surface-2)" />
                  </linearGradient>
                  <linearGradient id="accentGrad" x1="110" y1="20" x2="110" y2="130" gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor="var(--accent-color)" stopOpacity="0.15" />
                    <stop offset="1" stopColor="var(--accent-color)" stopOpacity="0.02" />
                  </linearGradient>
                  <linearGradient id="archGrad" x1="110" y1="20" x2="110" y2="140" gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor="color-mix(in srgb, var(--border-1) 60%, transparent)" />
                    <stop offset="1" stopColor="color-mix(in srgb, var(--surface-2) 0%, transparent)" />
                  </linearGradient>
                </defs>

                {/* Architectural Backdrop: Plinth, Arches, and Grid */}
                <path d="M 45 140 V 85 A 65 65 0 0 1 175 85 V 140" fill="url(#archGrad)" stroke="color-mix(in srgb, var(--border-1) 60%, transparent)" strokeWidth="1.5" />
                <path d="M 57 140 V 85 A 53 53 0 0 1 163 85 V 140" fill="none" stroke="var(--border-1)" strokeWidth="0.5" strokeDasharray="4 4" opacity="0.6" />
                <path d="M 110 20 V 50 M 60 40 L 75 60 M 160 40 L 145 60" stroke="color-mix(in srgb, var(--border-1) 50%, transparent)" strokeWidth="1" />

                {/* Plinth */}
                <path d="M 15 140 H 205 V 146 H 15 Z" fill="var(--surface-2)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1" />
                <path d="M 25 146 H 195 V 151 H 25 Z" fill="color-mix(in srgb, var(--text-tertiary) 5%, transparent)" stroke="color-mix(in srgb, var(--border-1) 50%, transparent)" strokeWidth="1" />
                <path d="M 35 151 H 185 V 154 H 35 Z" fill="color-mix(in srgb, var(--text-tertiary) 10%, transparent)" />

                {/* Ground shadow */}
                <ellipse cx="110" cy="133" rx="45" ry="6" fill="color-mix(in srgb, var(--accent-color) 18%, transparent)" />
                <ellipse cx="110" cy="133" rx="25" ry="3" fill="color-mix(in srgb, var(--accent-color) 30%, transparent)" />

                {/* Background card (tilted) */}
                <rect x="75" y="32" width="76" height="96" rx="12" transform="rotate(8 113 80)" fill="url(#accentGrad)" stroke="color-mix(in srgb, var(--accent-color) 25%, transparent)" strokeWidth="1.5" />

                {/* Foreground card */}
                <rect x="65" y="28" width="86" height="104" rx="12" fill="url(#cardGrad)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />

                {/* Checklist header line */}
                <rect x="85" y="44" width="30" height="6" rx="3" fill="var(--text-tertiary)" opacity="0.4" />

                {/* Item 1 (Checked) */}
                <circle cx="85" cy="66" r="8" fill="color-mix(in srgb, var(--accent-color) 20%, transparent)" stroke="var(--accent-color)" strokeWidth="1.5" />
                <path d="M82.5 66L84.5 68L88 63.5" stroke="var(--accent-color)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                <rect x="100" y="63" width="36" height="6" rx="3" fill="var(--text-tertiary)" opacity="0.3" />

                {/* Item 2 (Unchecked) */}
                <circle cx="85" cy="86" r="8" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />
                <rect x="100" y="83" width="28" height="6" rx="3" fill="var(--text-tertiary)" opacity="0.15" />

                {/* Item 3 (Unchecked) */}
                <circle cx="85" cy="106" r="8" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />
                <rect x="100" y="103" width="20" height="6" rx="3" fill="var(--text-tertiary)" opacity="0.15" />

                {/* Foreground Architectural Details: Stairs & Pedestals */}
                <path d="M 148 140 V 126 H 164 V 112 H 180 V 140 Z" fill="color-mix(in srgb, var(--accent-color) 8%, transparent)" stroke="var(--accent-color)" strokeWidth="1.5" strokeLinejoin="round" />
                <path d="M 164 140 V 126 H 180" fill="none" stroke="var(--accent-color)" strokeWidth="1" opacity="0.3" />

                <rect x="34" y="90" width="10" height="50" fill="color-mix(in srgb, var(--surface-1) 80%, transparent)" stroke="color-mix(in srgb, var(--text-tertiary) 40%, transparent)" strokeWidth="1.5" />
                <path d="M 30 86 H 48 V 90 H 30 Z M 30 136 H 48 V 140 H 30 Z" fill="var(--surface-2)" stroke="color-mix(in srgb, var(--text-tertiary) 40%, transparent)" strokeWidth="1.5" strokeLinejoin="round" />
                <path d="M 38 90 V 136" stroke="color-mix(in srgb, var(--text-tertiary) 20%, transparent)" strokeWidth="1" />
              </svg>
            </div>
            <h3>No tasks found</h3>
            <p>Nothing matches this view yet. Start with one focused next step.</p>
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
          <ul className="todo-task-list">
            {visibleTasks.map((task) => {
              const taskStatus = normalizeTaskStatus(task.status, task.completed);
              const taskAccountId = task.account_id;
              const taskAccount = task.account_id == null ? undefined : accountsById.get(task.account_id);
              return (
                <li
                  key={task.id}
                  className={`todo-task-row ${taskStatus === "done" ? "is-completed" : ""} ${selectedTaskId === task.id ? "is-selected" : ""}`}
                  onClick={() => selectTaskWithPendingSave(task.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      selectTaskWithPendingSave(task.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={`Open task ${task.title}`}
                >
                  <div className="todo-row__title-cell">
                    <input
                      type="checkbox"
                      className="todo-row__check"
                      checked={taskStatus === "done"}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => {
                        const nextStatus: TaskStatus = event.target.checked ? "done" : "todo";
                        updateTaskMutation.mutate({
                          taskId: task.id,
                          accountId: task.account_id,
                          title: task.title,
                          details: task.details,
                          dueDate: task.due_date,
                          status: nextStatus,
                          completed: event.target.checked,
                        });
                      }}
                    />
                    <div className="todo-row__title-wrap">
                      <span className="todo-row__title">{task.title}</span>
                    </div>
                  </div>
                  <div className="todo-row__account">
                    {taskAccountId == null ? (
                      <span className="todo-account-pill" title="No account">
                        <TaskRowAccountLogo
                          name={task.account_name}
                          domain={taskAccount?.domain ?? null}
                        />
                        {task.account_name}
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
                        {task.account_name}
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
                  <div className="todo-row__updated" title={formatUpdatedAtTooltip(task.updated_at)}>
                    {formatUpdatedAt(task.updated_at)}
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
                          const ok = await askDialog(`Delete task \"${task.title}\"?`, {
                            title: "Delete Task",
                            kind: "warning",
                          });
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
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <TaskModal
        open={modalState !== null}
        title={modalState?.mode === "edit" ? "Edit task" : "Create task"}
        confirmLabel={modalState?.mode === "edit" ? "Save task" : "Create task"}
        accounts={accounts}
        initialValue={initialValue}
        saveOnCloseIfDirty={modalState?.mode === "edit"}
        onCancel={() => setModalState(null)}
        onConfirm={(value) => {
          if (modalState?.mode === "edit") {
            updateTaskMutation.mutate({
              taskId: modalState.task.id,
              accountId: value.accountId,
              previousAccountId: modalState.task.account_id,
              title: value.title,
              details: value.details || null,
              dueDate: value.dueDate || null,
              status: value.status,
              completed: isClosedStatus(value.status),
            });
            updateTaskAssigneesMutation.mutate({
              taskId: modalState.task.id,
              accountId: value.accountId,
              assignees: value.assignees ?? [],
            });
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
