import { memo, useEffect, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  LuActivity,
  LuArrowUp,
  LuCalendarDays,
  LuCircleCheck,
  LuCircleX,
  LuFileText,
  LuGitBranch,
  LuListTodo,
  LuPaperclip,
  LuPencil,
  LuPin,
  LuReply,
  LuTrash2,
  LuX,
} from "react-icons/lu";
import {
  useAccountCommentsQuery,
  useAccountTasksQuery,
  useAddAccountCommentMutation,
  useDeleteAccountCommentMutation,
  useUpdateAccountCommentMutation,
} from "../hooks/queries/useAccountsQuery";
import { useSubmittedCommentReveal } from "../hooks/useSubmittedCommentReveal";
import { readAdminWorkspaceAccessSession } from "../lib/adminWorkspaceAccess";
import { askDialog, invoke } from "../lib/platform";
import { queryKeys } from "../lib/queryClient";
import type {
  Account,
  AccountComment,
  AccountStageTransition,
  EntityId,
  OrgUser,
  PinnedResourceWithSession,
  Session,
  StageConfig,
} from "../types";
import {
  buildAccountActivityFeed,
  getCommentTimestampMs,
  type AccountActivityEvent,
  type ActivitySessionNote,
  type ActivitySessionPin,
} from "../utils/accountActivityFeed";
import type { AccountUpdateHistory } from "../utils/accountUpdateDetails";
import { formatTimelineRelativeTime, normalizeTimelineTimestampMs } from "../utils/timelineTime";
import { toastError } from "../utils/toastUtils";
import { ActionIconButton } from "./ActionIconButton";
import { AccountSectionTrigger, useAccountSectionDisclosure } from "./AccountSectionDisclosure";
import { AccountIcon } from "./icons";
import { MarkdownTextarea } from "./markdown/MarkdownTextarea";
import { markdownToHtml } from "./notes/lexicalConfig";
import { StageIcon, stageIconColorStyle } from "./StageIcon";
import { Tooltip } from "./Tooltip";
import { UserAvatar, type AvatarStyle } from "./UserAvatar";
import "./AccountActivitySection.css";

const SESSION_ACTIVITY_LIMIT = 100;
const NO_COMMENTS: AccountComment[] = [];

const activityIcons = {
  account: AccountIcon,
  stage: LuGitBranch,
  meeting: LuCalendarDays,
  note: LuFileText,
  pin: LuPin,
  task: LuListTodo,
  completed: LuCircleCheck,
  canceled: LuCircleX,
};

interface AccountActivitySectionProps {
  account: Account;
  accountId: EntityId;
  entityLabel: "account" | "prospect";
  sessions: Session[];
  pins: PinnedResourceWithSession[];
  isLoadingSources: boolean;
  hasSourceError: boolean;
  orgUsersByEmail: ReadonlyMap<string, OrgUser>;
  getAuthorLabel: (email: string | null) => string;
  currentUserEmail?: string | null;
  avatarStyle: AvatarStyle;
  stageConfigs: StageConfig[];
  onOpenSession: (session: Session) => void;
  onOpenTaskDetail: (taskId: number, accountId: EntityId) => void;
}

interface CommentComposerProps {
  text: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  pending: boolean;
  placeholder: string;
  submitLabel?: "Send" | "Save";
  allowAttachment?: boolean;
  rows: number;
}

function CommentComposer({
  text, onChange, onSubmit, onCancel, pending, placeholder,
  submitLabel = "Send", allowAttachment = false, rows,
}: CommentComposerProps) {
  const attachmentInputId = useId();
  const disabled = pending || !text.trim();

  return (
    <div className="account-comments__input">
      <MarkdownTextarea
        className="account-comments__textarea account-comments__textarea--with-actions"
        value={text}
        onChange={onChange}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.altKey || event.nativeEvent.isComposing) return;
          if (event.shiftKey && !event.metaKey && !event.ctrlKey) return;
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) onSubmit();
        }}
        placeholder={placeholder}
        rows={rows}
        autoFocus={Boolean(onCancel)}
        imageInputId={allowAttachment ? attachmentInputId : undefined}
      />
      <div className="account-comments__input-actions">
        {onCancel && (
          <Tooltip content="Cancel" position="top">
            <button type="button" className="account-comments__cancel-btn" aria-label="Cancel" onClick={onCancel}>
              <LuX size={14} />
            </button>
          </Tooltip>
        )}
        {allowAttachment && (
          <Tooltip content="Attach image" position="top">
            <button
              type="button"
              className="account-comments__attach-btn"
              aria-label="Attach image"
              onClick={() => document.getElementById(attachmentInputId)?.click()}
            >
              <LuPaperclip />
            </button>
          </Tooltip>
        )}
        <Tooltip content={submitLabel} position="top">
          <button
            type="button"
            className="account-comments__send-btn"
            aria-label={submitLabel}
            onClick={onSubmit}
            disabled={disabled}
          >
            <LuArrowUp />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

type CommentDraft = { id: EntityId; text: string };

const CommentContent = memo(function CommentContent({ content }: { content: string }) {
  return (
    <div className="account-comments__content">
      <div
        className="account-comments__markdown account-comments__markdown-html"
        dangerouslySetInnerHTML={{ __html: markdownToHtml(content) }}
      />
    </div>
  );
});

function ActivityStage({ stage, configs }: { stage: string; configs: StageConfig[] }) {
  return (
    <span className="account-activity__stage">
      <span aria-hidden="true" style={stageIconColorStyle(stage, configs)}>
        <StageIcon stage={stage} configs={configs} size={12} />
      </span>
      {stage}
    </span>
  );
}

export function AccountActivitySection({
  account,
  accountId,
  entityLabel,
  sessions,
  pins,
  isLoadingSources,
  hasSourceError,
  orgUsersByEmail,
  getAuthorLabel,
  currentUserEmail,
  avatarStyle,
  stageConfigs,
  onOpenSession,
  onOpenTaskDetail,
}: AccountActivitySectionProps) {
  const disclosure = useAccountSectionDisclosure("Activity");
  const [newComment, setNewComment] = useState("");
  const [editDraft, setEditDraft] = useState<CommentDraft | null>(null);
  const [replyDraft, setReplyDraft] = useState<CommentDraft | null>(null);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const update = () => setNowMs(Date.now());
    const intervalId = window.setInterval(update, 30_000);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", update);
    };
  }, []);

  const sessionIds = useMemo(
    () => Array.from(new Set(sessions.map((session) => String(session.id)))).sort(),
    [sessions],
  );
  const sessionActivityKey = [...queryKeys.accounts.sessionActivity(), account.id];
  const tasks = useAccountTasksQuery(accountId);
  const commentsQuery = useAccountCommentsQuery(accountId);
  const comments = commentsQuery.data ?? NO_COMMENTS;
  const reveal = useSubmittedCommentReveal(comments.length);
  const addComment = useAddAccountCommentMutation();
  const updateComment = useUpdateAccountCommentMutation();
  const deleteComment = useDeleteAccountCommentMutation();
  const transitions = useQuery({
    queryKey: queryKeys.accounts.stageTransitions(account.id),
    queryFn: () => invoke<AccountStageTransition[]>("get_account_stage_transitions", {
      accountId: String(account.id),
    }),
  });
  const accountUpdates = useQuery({
    queryKey: queryKeys.accounts.updateHistory(account.vault_id, account.id),
    queryFn: () => invoke<AccountUpdateHistory>("get_account_updates", {
      vaultId: account.vault_id,
      accountId: String(account.id),
    }),
    enabled: Boolean(account.vault_id) && !readAdminWorkspaceAccessSession(),
    refetchOnMount: "always",
    refetchInterval: ({ state }) => {
      if (!state.data || state.error) return false;
      // A local edit can render before its mutation reaches the server.
      const localUpdatedAt = normalizeTimelineTimestampMs(account.updated_at);
      const syncedUpdatedAt = normalizeTimelineTimestampMs(state.data.updated_at);
      return localUpdatedAt > syncedUpdatedAt && Date.now() - localUpdatedAt < 30_000 ? 2_000 : false;
    },
  });
  const notes = useQuery({
    queryKey: [...sessionActivityKey, "notes", sessionIds],
    queryFn: () => invoke<ActivitySessionNote[]>("get_session_notes_for_sessions", {
      sessionIds,
      limit: SESSION_ACTIVITY_LIMIT,
    }),
    enabled: sessionIds.length > 0,
  });
  const sessionPins = useQuery({
    queryKey: [...sessionActivityKey, "pins", sessionIds],
    queryFn: () => invoke<ActivitySessionPin[]>("get_session_pinned_resources_for_sessions", {
      sessionIds,
      limit: SESSION_ACTIVITY_LIMIT,
    }),
    enabled: sessionIds.length > 0,
  });

  const activity = useMemo(
    () => buildAccountActivityFeed({
      account,
      getAssigneeName: getAuthorLabel,
      entityLabel,
      sessions,
      comments,
      accountPins: pins,
      tasks: tasks.data ?? [],
      transitions: transitions.data ?? [],
      accountUpdates: accountUpdates.data?.updates,
      notes: notes.data ?? [],
      sessionPins: sessionPins.data ?? [],
    }, nowMs),
    [account, getAuthorLabel, entityLabel, sessions, comments, pins, tasks.data, transitions.data, accountUpdates.data, notes.data, sessionPins.data, nowMs],
  );
  const repliesByParentId = useMemo(() => {
    const byParent = new Map<string, AccountComment[]>();
    for (const comment of comments) {
      if (comment.parent_id == null) continue;
      const key = String(comment.parent_id);
      const replies = byParent.get(key) ?? [];
      replies.push(comment);
      byParent.set(key, replies);
    }
    for (const replies of byParent.values()) {
      replies.sort((a, b) => getCommentTimestampMs(a) - getCommentTimestampMs(b));
    }
    return byParent;
  }, [comments]);

  // Update history adds optional details to the activity feed.
  const activityQueries = [tasks, commentsQuery, transitions, notes, sessionPins];
  const loading = isLoadingSources || activityQueries.some((query) => query.isLoading);
  const error = hasSourceError || activityQueries.some((query) => query.isError);

  function getOpenActivity(item: AccountActivityEvent) {
    const { taskId, session } = item;
    if (taskId !== undefined && taskId > 0) return () => onOpenTaskDetail(taskId, accountId);
    if (session) return () => onOpenSession(session);
  }

  async function submitComment(text: string, reply?: CommentDraft) {
    // Inline data URLs indicate an image is still uploading.
    const content = text.replace(/!\[[^\]]*\]\(data:[^)]+\)\s*/g, "").trim();
    if (!content) return;
    if (!reply) reveal.prepare();
    try {
      await addComment.mutateAsync({ accountId, parentId: reply?.id ?? null, content });
      if (reply) {
        setReplyDraft((current) => current === reply ? null : current);
      } else {
        setNewComment((current) => current === text ? "" : current);
      }
    } catch (error) {
      if (!reply) reveal.reset();
      console.error("Failed to add comment:", error);
      toastError("Failed to add comment");
    }
  }

  async function saveEdit(edit: CommentDraft) {
    const content = edit.text.trim();
    if (!content) return;
    try {
      await updateComment.mutateAsync({ accountId, commentId: edit.id, content });
      setEditDraft((current) => current === edit ? null : current);
    } catch (error) {
      console.error("Failed to update comment:", error);
      toastError("Failed to update comment");
    }
  }

  async function removeComment(commentId: EntityId) {
    const confirmed = await askDialog("Delete this comment? Replies will also be deleted.", {
      title: "Delete Comment",
      kind: "warning",
    });
    if (!confirmed) return;
    try {
      await deleteComment.mutateAsync({ accountId, commentId });
      setEditDraft((current) => current?.id === commentId ? null : current);
      setReplyDraft((current) => current?.id === commentId ? null : current);
    } catch (error) {
      console.error("Failed to delete comment:", error);
      toastError("Failed to delete comment");
    }
  }

  function renderComment(comment: AccountComment) {
    const isReply = comment.parent_id != null;
    const editing = editDraft?.id === comment.id ? editDraft : null;
    const replying = replyDraft?.id === comment.id ? replyDraft : null;
    const authorEmail = comment.author_email?.trim().toLowerCase();
    const authorName = getAuthorLabel(comment.author_email);
    const canManage = Boolean(authorEmail && currentUserEmail?.trim().toLowerCase() === authorEmail);
    const replies = repliesByParentId.get(String(comment.id));
    const timestamp = getCommentTimestampMs(comment);
    const date = new Date(timestamp);
    const startReply = () => {
      setReplyDraft((current) => current?.id === comment.id ? current : { id: comment.id, text: "" });
    };
    const startEdit = () => {
      setEditDraft({ id: comment.id, text: comment.content });
      setReplyDraft(null);
    };
    return (
      <div
        key={comment.id}
        className={`account-comments__item account-comments__item--${isReply ? "reply" : "root"}`}
      >
        <div className="account-comments__item-header">
          <div className="account-comments__author">
            <UserAvatar
              style={avatarStyle}
              seed={comment.author_email || "unknown"}
              size={isReply ? 18 : 20}
              shape="circle"
              googlePhotoUrl={authorEmail ? orgUsersByEmail.get(authorEmail)?.picture ?? undefined : undefined}
              googlePhotoAlt={authorName}
              className="account-comments__avatar"
              googleClassName="account-comments__avatar-image avatar-image--google"
            />
            <div className="account-comments__author-meta">
              <span className="account-comments__author-name">{authorName}</span>
              {timestamp > 0 && Number.isFinite(date.getTime()) && (
                <time
                  className="account-comments__timestamp"
                  dateTime={date.toISOString()}
                  title={date.toLocaleString()}
                >
                  {formatTimelineRelativeTime(timestamp, nowMs)}
                </time>
              )}
            </div>
          </div>
          <div className="account-comments__item-actions">
            <ActionIconButton label="Reply" appearance="ghost" size="compact" onClick={startReply}>
              <LuReply size={12} />
            </ActionIconButton>
            {canManage && !editing && (
              <ActionIconButton
                label="Edit"
                appearance="ghost"
                size="compact"
                onClick={startEdit}
              >
                <LuPencil size={12} />
              </ActionIconButton>
            )}
            {canManage && (
              <ActionIconButton
                label="Delete"
                appearance="ghost"
                tone="danger"
                size="compact"
                onClick={() => void removeComment(comment.id)}
                disabled={deleteComment.isPending}
              >
                <LuTrash2 size={12} />
              </ActionIconButton>
            )}
          </div>
        </div>
        {editing ? (
          <div className="account-comments__edit">
            <CommentComposer
              text={editing.text}
              onChange={(text) => setEditDraft((current) => current?.id === comment.id ? { ...current, text } : current)}
              onSubmit={() => void saveEdit(editing)}
              onCancel={() => setEditDraft(null)}
              pending={updateComment.isPending}
              placeholder="Edit comment"
              submitLabel="Save"
              rows={isReply ? 2 : 3}
            />
          </div>
        ) : <CommentContent content={comment.content} />}
        {replying && (
          <div className="account-comments__reply-composer">
            <CommentComposer
              text={replying.text}
              onChange={(text) => setReplyDraft((current) => current?.id === comment.id ? { ...current, text } : current)}
              onSubmit={() => void submitComment(replying.text, replying)}
              onCancel={() => setReplyDraft(null)}
              pending={addComment.isPending}
              placeholder="Write a reply…"
              rows={2}
            />
          </div>
        )}
        {replies && <div className="account-comments__replies">{replies.map(renderComment)}</div>}
      </div>
    );
  }

  return (
    <section {...disclosure.sectionProps} className="account-panel__section account-activity" aria-label="Activity">
      <div className="account-panel__section-header">
        <h3 className="account-panel__section-title">
          <AccountSectionTrigger disclosure={disclosure}>
            <LuActivity /> Activity
          </AccountSectionTrigger>
        </h3>
      </div>
      <div {...disclosure.bodyProps}>
        <div className="account-section-content">
          {activity.length > 0 && (
            <ol
              ref={reveal.listRef}
              className="account-activity__list"
              aria-label="Account activity in chronological order"
              aria-busy={loading}
              role="list"
            >
              {activity.map((item) => {
                if (item.kind === "comment") {
                  return <li key={item.id} className="account-activity__comment">{renderComment(item.comment)}</li>;
                }
                const Icon = activityIcons[item.kind];
                const openActivity = getOpenActivity(item);
                const date = new Date(item.happenedAt);
                return (
                  <li key={item.id} className="account-activity__row">
                    <span className="account-activity__marker" data-kind={item.kind} aria-hidden="true">
                      <Icon />
                    </span>
                    <div className="account-activity__content">
                      <div className="account-activity__event">
                        {item.label}
                        {item.subject && (
                          <>{" "}{openActivity ? (
                            <button
                              className="account-activity__button account-activity__subject"
                              type="button"
                              onClick={openActivity}
                            >
                              {item.subject}
                            </button>
                          ) : <strong>{item.subject}</strong>}</>
                        )}
                        {item.stages && (
                          <>
                            {" "}<ActivityStage stage={item.stages.from} configs={stageConfigs} />
                            {" to "}<ActivityStage stage={item.stages.to} configs={stageConfigs} />
                          </>
                        )}
                        {item.changes?.map(({ label, before, after }, index) => (
                          <span key={`${label}-${index}`}>
                            {" · "}<strong>{label}</strong>{" "}{before ?? "None"}{" → "}{after ?? "None"}
                          </span>
                        ))}
                        {" "}<span className="account-activity__date">
                          <span aria-hidden="true">· </span>
                          <time dateTime={date.toISOString()} title={date.toLocaleString()}>
                            {formatTimelineRelativeTime(item.happenedAt, nowMs)}
                          </time>
                        </span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {loading && activity.length === 0 && <p className="account-activity__status" role="status">Loading activity…</p>}
          {!loading && error && (
            <p className="account-activity__status" role="status">
              {activity.length > 0 ? "Some activity could not be loaded." : "Could not load activity."}
            </p>
          )}
          {!loading && !error && activity.length === 0 && <p className="account-activity__status">No activity yet</p>}
          <div ref={reveal.composerRef} className="account-comments__composer">
            <CommentComposer
              text={newComment}
              onChange={setNewComment}
              onSubmit={() => void submitComment(newComment)}
              pending={addComment.isPending}
              placeholder="Leave a comment…"
              allowAttachment
              rows={3}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
