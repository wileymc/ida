import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $createParagraphNode,
  $createTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_UP_COMMAND,
} from "lexical";
import { SharedLexicalMarkdownEditor } from "../notes/SharedLexicalMarkdownEditor";
import { TabIndentPlugin, ListExitPlugin } from "../NotesEditor";
import {
  convertFromMarkdown,
  convertToMarkdown,
  editorNodes,
  notesEditorTheme,
  onEditorError,
} from "../notes/lexicalConfig";
import { AccountDropdownPicker } from "../AccountDropdownPicker";
import { TaskDatePicker } from "./TaskDatePicker";
import { TaskAssigneePicker } from "./TaskAssigneePicker";
import { useAccountsListQuery } from "../../hooks/queries/useAccountsQuery";
import {
  type TaskStatus,
  normalizeTaskStatus,
  isClosedStatus,
  TaskStatusInlineDropdown,
} from "./taskStatus";
import {
  parseTaskDueDate,
  toLocalIsoDateFromUnixSeconds,
  toNextMeetingTaskDueDate,
} from "../../utils/taskDueDate";
import type {
  AccountTaskWithAccount,
  EntityId,
  NullableEntityId,
  OrgUser,
} from "../../types";
import "../NotesEditor.css";
import "./TaskDetailView.css";

interface AccountOption {
  id: EntityId;
  name: string;
  domain: string | null;
}

interface TaskDetailDraft {
  accountId: NullableEntityId;
  title: string;
  details: string;
  dueDate: string;
  status: TaskStatus;
  completed: boolean;
}

interface TaskDetailViewProps {
  task: AccountTaskWithAccount;
  draft: TaskDetailDraft | null;
  useDraftValues?: boolean;
  accounts: AccountOption[];
  orgUsers: OrgUser[];
  orgUsersByEmail: Map<string, OrgUser>;
  onDraftChange: (
    updater: (prev: TaskDetailDraft | null) => TaskDetailDraft | null,
  ) => void;
  onInteraction: () => void;
  onAssigneesChange: (assignees: string[]) => void;
  onRefetchOrgUsers: () => void;
  titleRef?: React.RefObject<HTMLInputElement>;
}

function TaskDetailEditorPlugin({
  initialMarkdown,
  taskId,
  syncFromTask,
  onChange,
  onArrowUpFromStart,
}: {
  initialMarkdown: string;
  taskId: number;
  syncFromTask: boolean;
  onChange: (markdown: string) => void;
  onArrowUpFromStart?: () => void;
}) {
  const [editor] = useLexicalComposerContext();
  const loadedTaskIdRef = useRef<number | null>(null);
  const lastLoadedSignatureRef = useRef<string | null>(null);
  const isHydratingRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onArrowUpFromStartRef = useRef(onArrowUpFromStart);
  onArrowUpFromStartRef.current = onArrowUpFromStart;

  const hydrateEditor = useCallback(
    (nextTaskId: number, nextSignature: string, markdown: string) => {
      loadedTaskIdRef.current = nextTaskId;
      lastLoadedSignatureRef.current = nextSignature;
      isHydratingRef.current = true;
      editor.update(() => {
        const root = $getRoot();
        root.clear();
        if (!markdown) return;
        try {
          convertFromMarkdown(markdown);
        } catch {
          const paragraph = $createParagraphNode();
          paragraph.append($createTextNode(markdown));
          root.append(paragraph);
        }
      });
    },
    [editor],
  );

  // Load markdown when switching tasks; also allow same-task hydration from
  // query data when not actively editing draft values.
  useEffect(() => {
    const nextSignature = `${taskId}:${initialMarkdown}`;

    if (!syncFromTask && loadedTaskIdRef.current === taskId) return;
    if (lastLoadedSignatureRef.current === nextSignature) return;

    const rootEl = editor.getRootElement();
    const isFocused = !!rootEl && rootEl.contains(document.activeElement);

    if (loadedTaskIdRef.current === taskId && isFocused) {
      // Avoid resetting selection for no-op echoes (same markdown content).
      let currentMarkdown = "";
      editor.getEditorState().read(() => {
        currentMarkdown = convertToMarkdown();
      });

      if (currentMarkdown === initialMarkdown) {
        loadedTaskIdRef.current = taskId;
        lastLoadedSignatureRef.current = nextSignature;
        return;
      }
    }

    hydrateEditor(taskId, nextSignature, initialMarkdown);
  }, [editor, hydrateEditor, initialMarkdown, syncFromTask, taskId]);

  const handleChange = useCallback(() => {
    if (isHydratingRef.current) {
      isHydratingRef.current = false;
      return;
    }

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

export function TaskDetailView({
  task,
  draft,
  useDraftValues = true,
  accounts,
  orgUsers,
  orgUsersByEmail,
  onDraftChange,
  onInteraction,
  onAssigneesChange,
  onRefetchOrgUsers,
  titleRef,
}: TaskDetailViewProps) {
  const initialMarkdown = task.details ?? "";
  const activeDraft = useDraftValues ? draft : null;
  // Autosave echoes a trimmed title. Keep the exact input text while editing
  // so a pause between words cannot remove the space before the next word.
  const [focusedTitle, setFocusedTitle] = useState<{
    taskId: EntityId;
    value: string;
  } | null>(null);
  useEffect(() => {
    setFocusedTitle(null);
  }, [task.id]);
  const { data: accountSummaries = [] } = useAccountsListQuery();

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

  const activeAccountId = activeDraft?.accountId ?? task.account_id;
  const activeAccountNextMeetingDate =
    activeAccountId == null
      ? null
      : (nextMeetingByAccountId.get(String(activeAccountId)) ?? null);

  const handleDetailsChange = useCallback(
    (markdown: string) => {
      onInteraction();
      onDraftChange((prev) => (prev ? { ...prev, details: markdown } : prev));
    },
    [onDraftChange, onInteraction],
  );

  return (
    <section className="todo-task-detail" aria-label="Task details">
      <div className="todo-task-detail__meta">
        <div
          className="todo-task-detail__meta-item task-modal__chip task-modal__chip--select"
          aria-label="Task account"
        >
          <div className="task-modal__account-picker-wrap">
            <AccountDropdownPicker
              options={accounts}
              value={activeDraft?.accountId ?? task.account_id}
              onChange={(nextValue) => {
                onInteraction();
                onDraftChange((prev) => {
                  if (!prev) return prev;

                  const parsedDueDate = parseTaskDueDate(prev.dueDate);
                  if (!parsedDueDate.isNextMeeting) {
                    return { ...prev, accountId: nextValue };
                  }

                  const nextMeetingDate =
                    nextValue == null
                      ? null
                      : (nextMeetingByAccountId.get(String(nextValue)) ?? null);
                  const nextDueDate = nextMeetingDate
                    ? toNextMeetingTaskDueDate(nextMeetingDate)
                    : (parsedDueDate.isoDate ?? "");

                  return {
                    ...prev,
                    accountId: nextValue,
                    dueDate: nextDueDate,
                  };
                });
              }}
              includeNoneOption
              placeholder="No account"
              noneLabel="No account"
              disabled={accounts.length === 0}
            />
          </div>
        </div>

        <span className="todo-task-detail__meta-separator" aria-hidden="true">
          •
        </span>

        <div
          className="todo-task-detail__meta-item task-modal__chip"
          aria-label="Task due date"
        >
          <TaskDatePicker
            value={activeDraft?.dueDate ?? task.due_date ?? ""}
            nextMeetingDate={activeAccountNextMeetingDate}
            onChange={(nextValue) => {
              onInteraction();
              onDraftChange((prev) =>
                prev ? { ...prev, dueDate: nextValue } : prev,
              );
            }}
          />
        </div>

        <span className="todo-task-detail__meta-separator" aria-hidden="true">
          •
        </span>

        <div
          className="todo-task-detail__meta-item todo-task-detail__meta-item--status task-modal__chip task-modal__chip--select"
          aria-label="Task status"
        >
          <TaskStatusInlineDropdown
            value={
              activeDraft?.status ??
              normalizeTaskStatus(task.status, task.completed)
            }
            ariaLabel="Change task status"
            triggerClassName="task-modal__status-trigger"
            onChange={(nextStatus) => {
              onInteraction();
              onDraftChange((prev) =>
                prev
                  ? {
                      ...prev,
                      status: nextStatus,
                      completed: isClosedStatus(nextStatus),
                    }
                  : prev,
              );
            }}
          />
        </div>

        <span className="todo-task-detail__meta-separator" aria-hidden="true">
          •
        </span>

        <div className="todo-task-detail__meta-item todo-task-detail__meta-item--assignees">
          <TaskAssigneePicker
            assignees={task.assignees ?? []}
            orgUsers={orgUsers}
            orgUsersByEmail={orgUsersByEmail}
            onChange={onAssigneesChange}
            buttonClassName="task-modal__chip task-modal__assignees-chip"
            showLabel
            showChevron={false}
            onBeforeOpen={onRefetchOrgUsers}
          />
        </div>
      </div>

      <div className="todo-task-detail__header">
        <input
          key={task.id}
          ref={titleRef}
          type="text"
          className="todo-task-detail__title-input"
          value={
            focusedTitle?.taskId === task.id
              ? focusedTitle.value
              : (activeDraft?.title ?? task.title)
          }
          onFocus={(event) => {
            setFocusedTitle({ taskId: task.id, value: event.currentTarget.value });
          }}
          onBlur={() => setFocusedTitle(null)}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setFocusedTitle({ taskId: task.id, value });
            onInteraction();
            onDraftChange((prev) =>
              prev ? { ...prev, title: value } : prev,
            );
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              // Focus the editor
              const editorEl = (event.currentTarget as HTMLElement)
                .closest(".todo-task-detail")
                ?.querySelector<HTMLElement>('[contenteditable="true"]');
              editorEl?.focus();
            }
          }}
          placeholder="Task title"
          aria-label="Task title"
        />
      </div>

      <div className="todo-task-detail__section">
        <SharedLexicalMarkdownEditor
          initialConfig={{
            namespace: "TaskDetailEditor",
            theme: notesEditorTheme,
            onError: onEditorError,
            nodes: editorNodes,
          }}
          editorKey={task.id}
          collaborationDocumentId={`task-detail:${String(task.id)}`}
          placeholder={
            <div className="notes-placeholder">Write task details...</div>
          }
          wrapperClassName="todo-task-detail__editor-wrapper"
          innerClassName="todo-task-detail__editor-inner"
          beforeSharedPlugins={
            <>
              <TabIndentPlugin />
              <ListExitPlugin />
            </>
          }
          afterSharedPlugins={
            <TaskDetailEditorPlugin
              initialMarkdown={initialMarkdown}
              taskId={task.id}
              syncFromTask={!useDraftValues}
              onChange={handleDetailsChange}
              onArrowUpFromStart={() => titleRef?.current?.focus()}
            />
          }
        />
      </div>
    </section>
  );
}
