import type {
  Account,
  AccountComment,
  AccountStageTransition,
  AccountTask,
  EntityId,
  PinnedResourceWithSession,
  Session,
} from "../types";
import { formatAccountUpdateDetails, formatAssigneeChange, type AccountUpdate, type AccountUpdateDetail } from "./accountUpdateDetails";
import { resolveSessionTitle } from "./sessionTitles";
import { normalizeTimelineTimestampMs } from "./timelineTime";

export type ActivitySessionNote = {
  id: EntityId;
  session_id: EntityId | null;
  created_at: number;
  updated_at: number;
};

export type ActivitySessionPin = Pick<
  PinnedResourceWithSession,
  "id" | "title" | "resource_type" | "timestamp" | "session_id"
>;

export type AccountActivityEvent = {
  id: string;
  kind: "account" | "stage" | "meeting" | "note" | "pin" | "task" | "completed" | "canceled";
  label: string;
  happenedAt: number;
  subject?: string;
  session?: Session;
  taskId?: number;
  stages?: { from: string; to: string };
  changes?: AccountUpdateDetail[];
};

export type AccountActivityItem = AccountActivityEvent | {
  id: string;
  kind: "comment";
  happenedAt: number;
  comment: AccountComment;
};

type AccountActivitySources = {
  account: Account;
  getAssigneeName: (email: string) => string;
  entityLabel?: "account" | "prospect";
  sessions: readonly Session[];
  tasks: readonly AccountTask[];
  comments: readonly AccountComment[];
  accountPins: readonly PinnedResourceWithSession[];
  sessionPins: readonly ActivitySessionPin[];
  notes: readonly ActivitySessionNote[];
  transitions: readonly AccountStageTransition[];
  accountUpdates?: readonly AccountUpdate[];
};

const STAGE_UPDATE_DEDUPE_WINDOW_MS = 5 * 60_000;
const ACCOUNT_CREATE_GRACE_WINDOW_MS = 5_000;
const CLOCK_SKEW_ALLOWANCE_MS = 60_000;

function getChangeTime(record: { created_at: number; updated_at: number }) {
  const createdAt = normalizeTimelineTimestampMs(record.created_at);
  const updatedAt = normalizeTimelineTimestampMs(record.updated_at);
  return {
    createdAt,
    happenedAt: Math.max(createdAt, updatedAt),
    edited: createdAt > 0 && updatedAt > createdAt,
  };
}

export function getCommentTimestampMs(comment: AccountComment): number {
  return normalizeTimelineTimestampMs(comment.created_at)
    || normalizeTimelineTimestampMs(comment.updated_at);
}

export function buildAccountActivityFeed({
  account,
  getAssigneeName,
  entityLabel = "account",
  sessions,
  tasks,
  comments,
  accountPins,
  sessionPins,
  notes,
  transitions,
  accountUpdates = [],
}: AccountActivitySources, nowMs: number): AccountActivityItem[] {
  const sessionsById = new Map(sessions.map((session) => [String(session.id), session]));
  const stageItems: AccountActivityEvent[] = transitions
    .filter((transition) => String(transition.account_id) === String(account.id))
    .map((transition) => ({
      id: `stage-${transition.id}`,
      kind: "stage",
      label: "Stage changed from",
      stages: {
        from: transition.from_stage?.trim() || "No stage",
        to: transition.to_stage?.trim() || "No stage",
      },
      happenedAt: normalizeTimelineTimestampMs(transition.transitioned_at),
    }));

  const entityName = entityLabel === "prospect" ? "Prospect" : "Account";
  const { createdAt, happenedAt } = getChangeTime(account);
  const accountItems: AccountActivityEvent[] = [
    { id: "account-created", kind: "account", label: `${entityName} created`, happenedAt: createdAt },
  ];
  for (const update of accountUpdates) {
    const happenedAt = normalizeTimelineTimestampMs(update.updated_at);
    const stage = update.changes.stage;
    const hasStageEvent = Boolean(stage && stageItems.some((event) =>
      event.happenedAt === happenedAt
      && event.stages?.from === (String(stage.before ?? "").trim() || "No stage")
      && event.stages?.to === (String(stage.after ?? "").trim() || "No stage"),
    ));
    const changes = formatAccountUpdateDetails(update.changes, hasStageEvent);
    const assigneeLabel = update.changes.assignees && formatAssigneeChange(update.changes.assignees, getAssigneeName);
    if (assigneeLabel || changes.length > 0) {
      accountItems.push({
        id: `account-update-${update.id}`,
        kind: "account",
        label: assigneeLabel || `${entityName} updated`,
        happenedAt,
        changes,
      });
    }
  }

  const hasNearbyStageChange = stageItems.some((item) =>
    item.happenedAt > 0 && Math.abs(happenedAt - item.happenedAt) <= STAGE_UPDATE_DEDUPE_WINDOW_MS,
  );
  if (accountUpdates.length === 0 && happenedAt - createdAt > ACCOUNT_CREATE_GRACE_WINDOW_MS && !hasNearbyStageChange) {
    accountItems.push({
      id: "account-updated",
      kind: "account",
      label: `${entityName} updated`,
      happenedAt,
    });
  }

  const meetingItems: AccountActivityEvent[] = sessions
    .filter((session) => {
      const status = session.calendar_event_status?.trim().toLowerCase() ?? "";
      const scheduledStart = Date.parse(session.calendar_event_start ?? "");
      return !(scheduledStart > nowMs) && !["canceled", "cancelled", "declined", "deleted"].includes(status);
    })
    .map((session) => ({
      id: `meeting-${session.id}`,
      kind: "meeting",
      label: "Meeting created",
      subject: resolveSessionTitle(session),
      session,
      happenedAt: normalizeTimelineTimestampMs(session.created_at),
    }));

  const taskItems = tasks.map<AccountActivityEvent>((task) => {
    const { happenedAt, edited } = getChangeTime(task);
    const canceled = task.status === "canceled";
    const completed = task.completed || task.status === "done";
    return {
      id: `task-${task.id}`,
      kind: canceled ? "canceled" : completed ? "completed" : "task",
      label: canceled ? "Task canceled" : completed ? "Task completed" : edited ? "Task updated" : "Task created",
      subject: task.title?.trim() || "Untitled task",
      taskId: task.id,
      happenedAt,
    };
  });

  // Place the whole conversation at the root comment's original position.
  const commentItems = comments
    .filter((comment) => comment.parent_id == null)
    .map<AccountActivityItem>((comment) => ({
      id: `comment-${comment.id}`,
      kind: "comment",
      comment,
      happenedAt: getCommentTimestampMs(comment),
    }));

  // Session-linked pins may be returned by both sources. Prefer the account record.
  const pinsById = new Map([...sessionPins, ...accountPins].map((pin) => [String(pin.id), pin]));
  const pinItems = Array.from(pinsById, ([id, pin]): AccountActivityEvent => ({
    id: `pin-${id}`,
    kind: "pin",
    label: "Pinned",
    subject: pin.title?.trim() || pin.resource_type || "resource",
    session: sessionsById.get(String(pin.session_id)),
    happenedAt: normalizeTimelineTimestampMs(pin.timestamp),
  }));

  const noteItems = notes.flatMap<AccountActivityEvent>((note) => {
    const session = sessionsById.get(String(note.session_id));
    if (!session) return [];
    const { happenedAt, edited } = getChangeTime(note);
    return [{
      id: `note-${note.id}`,
      kind: "note",
      label: edited ? "Updated notes in" : "Added notes to",
      subject: resolveSessionTitle(session),
      session,
      happenedAt,
    }];
  });

  return [...accountItems, ...stageItems, ...meetingItems, ...taskItems, ...pinItems, ...noteItems, ...commentItems]
    .filter((item) => item.kind === "comment"
      || (item.happenedAt > 0 && item.happenedAt <= nowMs + CLOCK_SKEW_ALLOWANCE_MS))
    .sort((a, b) => a.happenedAt - b.happenedAt);
}
