import { useEffect, useMemo, useState } from "react";
import { LuListTodo } from "react-icons/lu";
import { invoke, listen, askDialog } from "../../lib/platform";
import { useQuery } from "@tanstack/react-query";
import {
  useAccountTasksQuery,
  useAccountsListQuery,
  useCreateAccountTaskMutation,
  useDeleteAccountTaskMutation,
  useUpdateAccountTaskMutation,
  useUpdateTaskAssigneesMutation,
} from "../../hooks/queries/useAccountsQuery";
import { useWorkspaceConfigQuery } from "../../hooks/queries/useVaultsQuery";
import type { AccountTask, EntityId, OrgUser, UserInfo } from "../../types";
import { PlusIcon, PencilIcon, TrashIcon } from "../icons";
import { ActionIconButton } from "../ActionIconButton";
import { AccountSectionTrigger, useAccountSectionDisclosure } from "../AccountSectionDisclosure";
import { ShortcutChip } from "../ShortcutChip";
import { TaskAssigneePicker } from "./TaskAssigneePicker";
import { fetchWorkspaceUsers } from "../../utils/workspaceUsers";
import { queryKeys } from "../../lib/queryClient";
import { TaskModal, type TaskModalInitialValue } from "./TaskModal";
import { normalizeTaskStatus, isClosedStatus } from "./taskStatus";
import {
  formatTaskDueDate,
  toLocalIsoDateFromUnixSeconds,
} from "../../utils/taskDueDate";
import "./AccountTasksSection.css";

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

type ModalState =
  { mode: "create" } | { mode: "edit"; task: AccountTask } | null;

interface AccountTasksSectionProps {
  accountId: EntityId;
  accountName: string;
  onOpenTaskDetail?: (taskId: number, accountId: EntityId) => void;
  onViewAllTasks?: (accountId: EntityId) => void;
}

export function AccountTasksSection({
  accountId,
  accountName,
  onOpenTaskDetail,
  onViewAllTasks,
}: AccountTasksSectionProps) {
  const disclosure = useAccountSectionDisclosure("Tasks");
  const {
    data: tasks = [],
    isLoading,
    refetch: refetchTasks,
  } = useAccountTasksQuery(accountId);
  const createTaskMutation = useCreateAccountTaskMutation();
  const updateTaskMutation = useUpdateAccountTaskMutation();
  const deleteTaskMutation = useDeleteAccountTaskMutation();
  const updateTaskAssigneesMutation = useUpdateTaskAssigneesMutation();
  const { data: accountSummaries = [] } = useAccountsListQuery();
  const [modalState, setModalState] = useState<ModalState>(null);
  const COLLAPSED_LIMIT = 10;

  // Org users for assignee picker
  const { data: workspaceConfig } = useWorkspaceConfigQuery();
  const activeWorkspaceVaultId =
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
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

  const openTaskCount = useMemo(
    () => tasks.filter((task) => !task.completed).length,
    [tasks],
  );

  const visibleTasks = useMemo(() => {
    return tasks.slice(0, COLLAPSED_LIMIT);
  }, [tasks, COLLAPSED_LIMIT]);

  const hasMoreTasks = tasks.length > COLLAPSED_LIMIT;

  const accountNextMeetingDate = useMemo(() => {
    const match = accountSummaries.find(
      (summary) => String(summary.account.id) === String(accountId),
    );
    return toLocalIsoDateFromUnixSeconds(match?.next_session_at ?? null);
  }, [accountId, accountSummaries]);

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
  }, [refetchTasks]);

  const initialValue: TaskModalInitialValue =
    modalState?.mode === "edit"
      ? {
          accountId,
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
          accountId,
          title: "",
          details: "",
          dueDate: "",
          status: "todo",
          assignees: [],
        };

  return (
    <div
      {...disclosure.sectionProps}
      className="account-panel__section account-panel__section--tasks account-tasks-section"
    >
      <div className="account-panel__section-header account-tasks__heading">
        <h3 className="account-panel__section-title">
          <AccountSectionTrigger disclosure={disclosure}>
            <LuListTodo /> Tasks
          </AccountSectionTrigger>
        </h3>
        <div className="account-tasks__actions">
          <span
            className="account-panel__section-count"
            aria-label={`${openTaskCount} open ${openTaskCount === 1 ? "task" : "tasks"}`}
            title={`${openTaskCount} open ${openTaskCount === 1 ? "task" : "tasks"}`}
          >
            {openTaskCount}
          </span>
          <ShortcutChip
            label="New task"
            shortcut="⌘⇧N"
            position="bottom"
            delay={250}
          >
            <ActionIconButton
              label="New task"
              tooltip={null}
              appearance="surface-outline"
              tone="accent"
              onClick={() => setModalState({ mode: "create" })}
            >
              <PlusIcon width={14} height={14} />
            </ActionIconButton>
          </ShortcutChip>
        </div>
      </div>
      <div {...disclosure.bodyProps}>
        <div className="account-section-content">
          <div className="account-tasks">
            {isLoading ? null : tasks.length === 0 ? (
              <div className="account-panel__empty-inline account-panel__empty-inline--compact account-panel__empty-inline--short">
                <p>No tasks for this account yet.</p>
              </div>
            ) : (
              <ul className="account-tasks__list">
                {visibleTasks.map((task) => {
                  const taskAssignees = task.assignees ?? [];

                  return (
                    <li
                      key={task.id}
                      className={`account-overview-item${task.completed ? " is-completed" : ""}`}
                    >
                      <div
                        className="account-tasks__item-card"
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (onOpenTaskDetail) {
                            onOpenTaskDetail(task.id, accountId);
                            return;
                          }
                          setModalState({ mode: "edit", task });
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            if (onOpenTaskDetail) {
                              onOpenTaskDetail(task.id, accountId);
                              return;
                            }
                            setModalState({ mode: "edit", task });
                          }
                        }}
                      >
                        <div className="account-tasks__left">
                          <input
                            type="checkbox"
                            checked={task.completed}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => {
                              updateTaskMutation.mutate({
                                taskId: task.id,
                                accountId,
                                title: task.title,
                                details: task.details,
                                dueDate: task.due_date,
                                completed: event.target.checked,
                              });
                            }}
                          />
                          <span>
                            <strong>{task.title}</strong>
                            <small className="account-tasks__due-text">
                              {formatTaskDueDate(task.due_date)}
                            </small>
                          </span>
                        </div>
                        <div className="account-tasks__meta">
                          <TaskAssigneePicker
                            assignees={taskAssignees}
                            orgUsers={combinedOrgUsers}
                            orgUsersByEmail={orgUsersByEmail}
                            onChange={(next) =>
                              updateTaskAssigneesMutation.mutate({
                                taskId: task.id,
                                accountId,
                                assignees: next,
                              })
                            }
                            buttonClassName="account-tasks__assignees-button task-assignee-picker__trigger--no-border"
                            triggerAvatarSize={18}
                            showChevron={false}
                            tooltipPosition="bottom"
                            onBeforeOpen={() => void refetchOrgUsers()}
                            stopPropagationOnClick
                          />
                        </div>
                      </div>
                      <div className="account-tasks__row-actions">
                        <ActionIconButton
                          label="Edit task"
                          tooltipPosition="bottom"
                          appearance="ghost"
                          size="compact"
                          onClick={() => setModalState({ mode: "edit", task })}
                        >
                          <PencilIcon width={12} height={12} />
                        </ActionIconButton>
                        <ActionIconButton
                          label="Delete task"
                          tooltipPosition="bottom"
                          appearance="ghost"
                          size="compact"
                          tone="danger"
                          onClick={async () => {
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
                              accountId,
                            });
                          }}
                        >
                          <TrashIcon width={12} height={12} />
                        </ActionIconButton>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}{" "}
            {hasMoreTasks && (
              <button
                type="button"
                className="account-tasks__show-all"
                onClick={() => onViewAllTasks?.(accountId)}
              >
                View all {tasks.length} tasks →
              </button>
            )}{" "}
          </div>

          <TaskModal
            open={modalState !== null}
            title={modalState?.mode === "edit" ? "Edit task" : "Create task"}
            confirmLabel={modalState?.mode === "edit" ? "Save task" : "Create task"}
            accounts={[
              {
                id: accountId,
                name: accountName,
                domain: accountSummaries.find((s) => s.account.id === accountId)
                  ?.account.domain,
              },
            ]}
            initialValue={initialValue}
            allowAccountSelection={false}
            nextMeetingDate={accountNextMeetingDate}
            saveOnCloseIfDirty={modalState?.mode === "edit"}
            onCancel={() => setModalState(null)}
            onConfirm={async (value) => {
              if (modalState?.mode === "edit") {
                const nextAssignees = normalizedAssignees(value.assignees ?? []);

                await updateTaskMutation.mutateAsync({
                  taskId: modalState.task.id,
                  accountId,
                  title: value.title,
                  details: value.details || null,
                  dueDate: value.dueDate || null,
                  status: value.status,
                  completed: isClosedStatus(value.status),
                });

                if (!sameAssignees(modalState.task.assignees, nextAssignees)) {
                  await updateTaskAssigneesMutation.mutateAsync({
                    taskId: modalState.task.id,
                    accountId,
                    assignees: nextAssignees,
                  });
                }
              } else {
                createTaskMutation.mutate({
                  accountId,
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
      </div>
    </div>
  );
}
