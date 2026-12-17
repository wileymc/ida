import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { invoke } from "../../lib/platform";
import { useQuery } from "@tanstack/react-query";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $createParagraphNode,
  $createTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_UP_COMMAND,
} from "lexical";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { AccountIcon, CloseIcon } from "../icons";
import {
  AccountDropdownPicker,
  AccountDropdownLogo,
} from "../AccountDropdownPicker";
import { SharedLexicalMarkdownEditor } from "../notes/SharedLexicalMarkdownEditor";
import { type TaskStatus, TaskStatusInlineDropdown } from "./taskStatus";
import {
  convertFromMarkdown,
  convertToMarkdown,
  editorNodes,
  notesEditorTheme,
  onEditorError,
} from "../notes/lexicalConfig";
import { TabIndentPlugin, ListExitPlugin } from "../NotesEditor";
import { TaskDatePicker } from "./TaskDatePicker";
import { ShortcutChip } from "../ShortcutChip";
import { useWorkspaceConfigQuery } from "../../hooks/queries/useVaultsQuery";
import { useAccountsListQuery } from "../../hooks/queries/useAccountsQuery";
import { useCloseAllModalsRequest } from "../../hooks/useCloseAllModalsRequest";
import { fetchWorkspaceUsers } from "../../utils/workspaceUsers";
import { queryKeys } from "../../lib/queryClient";
import {
  parseTaskDueDate,
  toLocalIsoDateFromUnixSeconds,
  toNextMeetingTaskDueDate,
} from "../../utils/taskDueDate";
import type {
  EntityId,
  NullableEntityId,
  OrgUser,
  UserInfo,
} from "../../types";
import { TaskAssigneePicker } from "./TaskAssigneePicker";
import "./TaskModal.css";

export interface TaskModalAccountOption {
  id: EntityId;
  name: string;
  domain?: string | null;
}

export interface TaskModalInitialValue {
  accountId: NullableEntityId;
  title: string;
  details: string;
  dueDate: string;
  status: TaskStatus;
  assignees?: string[];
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

interface TaskModalProps {
  open: boolean;
  title: string;
  confirmLabel: string;
  accounts: TaskModalAccountOption[];
  initialValue: TaskModalInitialValue;
  allowAccountSelection?: boolean;
  nextMeetingDate?: string | null;
  saveOnCloseIfDirty?: boolean;
  onCancel: () => void;
  onConfirm: (value: TaskModalInitialValue) => void | Promise<void>;
}

function TaskDetailsPlugin({
  initialMarkdown,
  onChange,
  onArrowUpFromStart,
}: {
  initialMarkdown: string;
  onChange: (markdown: string) => void;
  onArrowUpFromStart?: () => void;
}) {
  const [editor] = useLexicalComposerContext();
  const hasLoadedRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onArrowUpFromStartRef = useRef(onArrowUpFromStart);
  onArrowUpFromStartRef.current = onArrowUpFromStart;

  // Load initial markdown into editor
  useEffect(() => {
    if (hasLoadedRef.current) return;
    hasLoadedRef.current = true;
    if (!initialMarkdown) return;
    editor.update(() => {
      const root = $getRoot();
      root.clear();
      try {
        convertFromMarkdown(initialMarkdown);
      } catch {
        const paragraph = $createParagraphNode();
        paragraph.append($createTextNode(initialMarkdown));
        root.append(paragraph);
      }
    });
  }, [editor, initialMarkdown]);

  const handleChange = useCallback(() => {
    editor.getEditorState().read(() => {
      const markdown = convertToMarkdown();
      onChangeRef.current(markdown);
    });
  }, [editor]);

  useEffect(() => {
    return editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      () => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed())
          return false;
        const anchor = selection.anchor;
        const anchorNode = anchor.getNode();
        const root = $getRoot();
        const firstChild = root.getFirstChild();
        if (
          anchorNode === firstChild ||
          anchorNode.getParent() === firstChild
        ) {
          if (anchor.offset === 0) {
            onArrowUpFromStartRef.current?.();
            return true;
          }
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return <OnChangePlugin onChange={handleChange} ignoreSelectionChange />;
}

export function TaskModal({ open, ...rest }: TaskModalProps) {
  if (!open) return null;
  return <TaskModalInner {...rest} />;
}

function TaskModalInner({
  title,
  confirmLabel,
  accounts,
  initialValue,
  allowAccountSelection = true,
  nextMeetingDate,
  saveOnCloseIfDirty = false,
  onCancel,
  onConfirm,
}: Omit<TaskModalProps, "open">) {
  const [accountId, setAccountId] = useState<NullableEntityId>(
    initialValue.accountId,
  );
  const [taskTitle, setTaskTitle] = useState(initialValue.title);
  const [details, setDetails] = useState(initialValue.details);
  const [dueDate, setDueDate] = useState(initialValue.dueDate);
  const [status, setStatus] = useState<TaskStatus>(initialValue.status);
  const [assignees, setAssignees] = useState<string[]>(
    initialValue.assignees ?? [],
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const detailsEditorRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<string>(details);
  const { data: accountSummaries = [] } = useAccountsListQuery();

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

  const updateDetails = useCallback((value: string) => {
    setDetails(value);
    detailsRef.current = value;
  }, []);

  const handleSubmit = useCallback(async () => {
    if (isSubmitting) return;
    const trimmedTitle = taskTitle.trim();
    if (trimmedTitle.length === 0) return;
    setIsSubmitting(true);
    try {
      await onConfirm({
        accountId,
        title: trimmedTitle,
        details: detailsRef.current.trim(),
        dueDate,
        status,
        assignees,
      });
    } finally {
      setIsSubmitting(false);
    }
  }, [
    accountId,
    taskTitle,
    dueDate,
    status,
    assignees,
    isSubmitting,
    onConfirm,
  ]);

  const handleDismiss = useCallback(() => {
    if (isSubmitting) return;
    if (!saveOnCloseIfDirty) {
      onCancel();
      return;
    }

    const trimmedTitle = taskTitle.trim();
    const currentValue: TaskModalInitialValue = {
      accountId,
      title: trimmedTitle,
      details: detailsRef.current.trim(),
      dueDate,
      status,
      assignees,
    };

    const initialNormalized: TaskModalInitialValue = {
      accountId: initialValue.accountId,
      title: initialValue.title.trim(),
      details: initialValue.details.trim(),
      dueDate: initialValue.dueDate,
      status: initialValue.status,
      assignees: initialValue.assignees ?? [],
    };

    const isDirty =
      currentValue.accountId !== initialNormalized.accountId ||
      currentValue.title !== initialNormalized.title ||
      currentValue.details !== initialNormalized.details ||
      currentValue.dueDate !== initialNormalized.dueDate ||
      currentValue.status !== initialNormalized.status ||
      JSON.stringify(currentValue.assignees) !==
        JSON.stringify(initialNormalized.assignees);

    if (isDirty && currentValue.title.length > 0) {
      void handleSubmit();
      return;
    }

    onCancel();
  }, [
    saveOnCloseIfDirty,
    taskTitle,
    accountId,
    dueDate,
    status,
    assignees,
    initialValue.accountId,
    initialValue.title,
    initialValue.details,
    initialValue.dueDate,
    initialValue.status,
    initialValue.assignees,
    isSubmitting,
    handleSubmit,
    onConfirm,
    onCancel,
  ]);

  useCloseAllModalsRequest(handleDismiss);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        handleDismiss();
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key === "Enter" &&
        !event.altKey
      ) {
        event.preventDefault();
        void handleSubmit();
      }
    };
    // Capture phase ensures the shortcut works even if inner editors stop bubbling.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleDismiss, handleSubmit]);

  useEffect(() => {
    const textarea = titleRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [taskTitle]);

  const selectedAccount = useMemo(
    () => accounts.find((account) => account.id === accountId),
    [accountId, accounts],
  );

  const nextMeetingByAccountId = useMemo(() => {
    const map = new Map<string, string>();
    for (const summary of accountSummaries) {
      const nextMeetingIso = toLocalIsoDateFromUnixSeconds(
        summary.next_session_at,
      );
      if (nextMeetingIso) {
        map.set(String(summary.account.id), nextMeetingIso);
      }
    }
    return map;
  }, [accountSummaries]);

  const selectedAccountNextMeetingDate = useMemo(() => {
    if (nextMeetingDate) return nextMeetingDate;
    if (accountId == null) return null;
    return nextMeetingByAccountId.get(String(accountId)) ?? null;
  }, [accountId, nextMeetingByAccountId, nextMeetingDate]);

  useEffect(() => {
    const parsedDueDate = parseTaskDueDate(dueDate);
    if (!parsedDueDate.isNextMeeting) {
      return;
    }

    if (!selectedAccountNextMeetingDate) {
      setDueDate(parsedDueDate.isoDate ?? "");
      return;
    }

    const nextValue = toNextMeetingTaskDueDate(selectedAccountNextMeetingDate);
    if (nextValue !== dueDate) {
      setDueDate(nextValue);
    }
  }, [dueDate, selectedAccountNextMeetingDate]);

  const canSubmit = taskTitle.trim().length > 0 && !isSubmitting;
  const confirmButtonLabel = isSubmitting
    ? confirmLabel.toLowerCase().includes("create")
      ? "Creating..."
      : "Saving..."
    : confirmLabel;

  return createPortal(
    <div
      className="task-modal-overlay"
      role="presentation"
      onClick={handleDismiss}
    >
      <div
        className="task-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="task-modal__chrome">
          <div className="task-modal__meta-row task-modal__meta-row--chrome">
            {allowAccountSelection ? (
              <div
                className="task-modal__chip task-modal__chip--select"
                aria-label="Task account"
              >
                <div className="task-modal__account-picker-wrap">
                  <AccountDropdownPicker
                    options={accounts}
                    value={accountId}
                    onChange={(nextValue) => {
                      setAccountId(nextValue);
                    }}
                    includeNoneOption
                    placeholder="No account"
                    noneLabel="No account"
                    disabled={isSubmitting}
                  />
                </div>
              </div>
            ) : (
              <div
                className="task-modal__chip task-modal__chip--readonly"
                aria-label="Task account"
              >
                {selectedAccount ? (
                  <AccountDropdownLogo
                    name={selectedAccount.name}
                    domain={selectedAccount.domain}
                    size={14}
                  />
                ) : (
                  <AccountIcon width={14} height={14} />
                )}
                <span>{selectedAccount?.name ?? "No account"}</span>
              </div>
            )}

            <div className="task-modal__chip" aria-label="Task due date">
              <TaskDatePicker
                value={dueDate}
                onChange={setDueDate}
                nextMeetingDate={selectedAccountNextMeetingDate}
              />
            </div>

            <div
              className="task-modal__chip task-modal__chip--select task-status-dropdown"
              aria-label="Task status"
            >
              <TaskStatusInlineDropdown
                value={status}
                onChange={setStatus}
                triggerClassName="task-modal__status-trigger"
                ariaLabel="Task status"
              />
            </div>

            <TaskAssigneePicker
              assignees={assignees}
              orgUsers={combinedOrgUsers}
              orgUsersByEmail={orgUsersByEmail}
              onChange={setAssignees}
              buttonClassName="task-modal__chip task-modal__assignees-chip"
              showLabel
              showChevron={false}
              onBeforeOpen={() => void refetchOrgUsers()}
            />
          </div>
          <button
            type="button"
            className="task-modal__close"
            onClick={handleDismiss}
            aria-label="Close task modal"
            disabled={isSubmitting}
          >
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        <div className="task-modal__body">
          <textarea
            ref={titleRef}
            className="task-modal__title-input"
            placeholder="Task title"
            value={taskTitle}
            onChange={(event) => setTaskTitle(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                event.preventDefault();
                return;
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                detailsEditorRef.current
                  ?.querySelector<HTMLElement>('[contenteditable="true"]')
                  ?.focus();
              }
            }}
            rows={1}
            autoFocus
          />

          <div ref={detailsEditorRef} className="task-modal__details-editor">
            <SharedLexicalMarkdownEditor
              initialConfig={{
                namespace: "TaskDetailsEditor",
                theme: notesEditorTheme,
                onError: onEditorError,
                nodes: editorNodes,
              }}
              editorKey="open"
              collaborationDocumentId={`task-modal:${String(initialValue.accountId)}:${confirmLabel.toLowerCase()}`}
              placeholder={
                <div className="notes-placeholder">Add description...</div>
              }
              wrapperClassName="task-modal__editor-wrapper"
              innerClassName="task-modal__editor-inner"
              beforeSharedPlugins={
                <>
                  <TabIndentPlugin />
                  <ListExitPlugin />
                </>
              }
              afterSharedPlugins={
                <TaskDetailsPlugin
                  initialMarkdown={details}
                  onChange={updateDetails}
                  onArrowUpFromStart={() => titleRef.current?.focus()}
                />
              }
            />
          </div>
        </div>

        <div className="task-modal__footer">
          <button
            type="button"
            className="task-modal__btn task-modal__btn--ghost"
            onClick={handleDismiss}
            disabled={isSubmitting}
          >
            Cancel
          </button>
          <ShortcutChip
            label={confirmLabel}
            shortcut="⌘↵"
            position="top"
            delay={400}
          >
            <button
              type="button"
              className="task-modal__btn task-modal__btn--primary"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit}
            >
              {confirmButtonLabel}
            </button>
          </ShortcutChip>
        </div>
      </div>
    </div>,
    document.body,
  );
}
