import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { LuMail } from "react-icons/lu";
import { invoke } from "../../lib/platform";
import { runChatStream } from "../../lib/chatStream";
import { queryKeys } from "../../lib/queryClient";
import {
  useAccountQuery,
  useCreateAccountTaskMutation,
} from "../../hooks/queries/useAccountsQuery";
import { useWorkspaceConfigQuery } from "../../hooks/queries/useVaultsQuery";
import { fetchWorkspaceUsers } from "../../utils/workspaceUsers";
import { toastError, getErrorMessage } from "../../utils/toastUtils";
import { ConversationMessage } from "../ConversationMessage";
import { SessionAccountLogo } from "../SessionAccountLogo";
import { SearchModal } from "../modals/SearchModal";
import { ArrowUpIcon, IdaFullIcon, CloseIcon, PlusIcon, TranscriptIcon, NotesIcon, TalkTracksIcon, PinIcon, SessionIcon, AccountIcon, CheckIcon } from "../icons";
import { TaskAssigneePicker } from "../tasks/TaskAssigneePicker";
import { TaskDatePicker } from "../tasks/TaskDatePicker";
import type { ConversationItem, NullableEntityId, OrgUser, PinnedResource, UserInfo } from "../../types";
import { UNTITLED_SESSION_LABEL } from "../../utils/sessionTitles";
import {
  buildAgentChatRequest,
  mergeToolTimeline,
  replaceViewContext,
  type AgentContextItem,
  type AgentToolTimelineEntry,
} from "../../utils/agentChatState";
import "./AgentChatPanel.css";
import { ACCOUNT_EMAIL_CONTEXT_EVENT } from "../../utils/accountEmailThreads";

const EMPTY_ORG_USERS: OrgUser[] = [];

export interface AgentTaskSuggestionRequest {
  requestKey: number;
  sessionId: NullableEntityId;
  sessionTitle?: string | null;
  accountId: NullableEntityId;
  accountName?: string | null;
  generatedNotes?: string;
}

interface SuggestedSessionTask {
  title: string;
  details?: string | null;
  due_date?: string | null;
  assignee_emails?: string[];
  evidence?: string | null;
  confidence?: number | null;
}

interface TaskDraft {
  localId: string;
  selected: boolean;
  title: string;
  details: string;
  dueDate: string;
  assignees: string[];
  evidence: string;
  confidence: number | null;
}

function resolveDisplayName(name: string | null | undefined, email: string): string {
  const trimmedName = name?.trim();
  if (trimmedName && !trimmedName.includes("@")) return trimmedName;
  const local = email.split("@")[0];
  return local
    ? local.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : email;
}

function normalizeAssignees(value: string[] | null | undefined): string[] {
  return Array.from(new Set((value ?? []).map((email) => email.trim()).filter(Boolean)));
}

function makeTaskDraft(
  task: SuggestedSessionTask,
  index: number,
  requestKey: number,
): TaskDraft | null {
  const title = (task.title ?? "").trim();
  if (!title) return null;
  return {
    localId: `${requestKey}-${index}-${title}`,
    selected: true,
    title,
    details: (task.details ?? task.evidence ?? "").trim(),
    dueDate: (task.due_date ?? "").trim(),
    assignees: normalizeAssignees(task.assignee_emails),
    evidence: (task.evidence ?? "").trim(),
    confidence:
      typeof task.confidence === "number"
        ? Math.max(0, Math.min(1, task.confidence))
        : null,
  };
}

function resizeTaskTitleTextarea(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}

function resizeTaskDetailsTextarea(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = "auto";
  const nextHeight = Math.min(element.scrollHeight, 72);
  element.style.height = `${nextHeight}px`;
  element.style.overflowY = element.scrollHeight > nextHeight ? "auto" : "hidden";
}

function TaskTitleTextarea({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    resizeTaskTitleTextarea(textareaRef.current);
  }, [value]);

  return (
    <textarea
      ref={textareaRef}
      className="agent-task-review__title"
      value={value}
      onChange={(event) => {
        onChange(event.target.value);
        resizeTaskTitleTextarea(event.currentTarget);
      }}
      rows={1}
      disabled={disabled}
      aria-label="Task title"
    />
  );
}

function TaskDetailsTextarea({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    resizeTaskDetailsTextarea(textareaRef.current);
  }, [value]);

  return (
    <textarea
      ref={textareaRef}
      className="agent-task-review__details"
      value={value}
      onChange={(event) => {
        onChange(event.target.value);
        resizeTaskDetailsTextarea(event.currentTarget);
      }}
      rows={1}
      placeholder="Add details..."
      disabled={disabled}
      aria-label="Task details"
    />
  );
}

interface ToolStatusEvent {
  type?: string;
  phase?: "start" | "done" | "error";
  tool_name?: string;
  tool_kind?: "internal" | "mcp";
  message?: string;
}

function normalizeToolStatusPayload(payload: unknown): ToolStatusEvent | null {
  if (!payload) return null;

  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload) as ToolStatusEvent;
      return parsed && parsed.type === "tool_status" ? parsed : null;
    } catch {
      return null;
    }
  }

  if (typeof payload === "object") {
    const candidate = payload as ToolStatusEvent;
    return candidate.type === "tool_status" ? candidate : null;
  }

  return null;
}

type ToolStatusTimelineItem = AgentToolTimelineEntry;

const INTERNAL_LOADING_LABEL = "Working through your request...";

const MAX_TOOL_TIMELINE_ITEMS = 10;

const TOOL_LABELS: Record<string, string> = {
  search_docs: "documentation search",
  read_account_records: "account records",
  search_account_emails: "account email",
  search_web: "web search",
  create_talk_track: "talk track draft",
  list_talk_tracks: "talk track list",
  get_talk_track: "talk track details",
  update_talk_track: "talk track update",
  get_session_data: "meeting context",
  get_session_note: "meeting notes",
  update_session_note: "save meeting notes",
  get_account_notes: "account notes",
  update_account_note: "save account notes",
  search_accounts: "account lookup",
  search_account_transcripts: "account meeting transcripts",
  get_account_details: "account details",
};

function titleCaseWords(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function humanToolLabel(rawToolName: string, toolKind: "internal" | "mcp"): string {
  if (toolKind === "mcp") {
    if (rawToolName.includes(" · ")) {
      const [, toolName] = rawToolName.split(" · ", 2);
      return titleCaseWords(toolName.replace(/[_-]+/g, " "));
    }
    return "External step";
  }

  if (TOOL_LABELS[rawToolName]) {
    return titleCaseWords(TOOL_LABELS[rawToolName]);
  }

  return titleCaseWords(rawToolName.replace(/[_-]+/g, " "));
}

function humanToolMessage(
  rawToolName: string,
  toolKind: "internal" | "mcp",
  phase: "start" | "done" | "error",
): string {
  const label = humanToolLabel(rawToolName, toolKind);
  if (phase === "start") return `Running ${label}`;
  if (phase === "done") return `Completed ${label}`;
  return `Could not complete ${label}`;
}

interface AgentChatPanelProps {
  onClose: () => void;
  isOpen?: boolean;
  viewContext?: string;
  viewAccountId?: NullableEntityId;
  onTalkTrackCreated?: () => void;
  onDataChanged?: () => void;
  defaultDocsOnly?: boolean;

  // Optional pinning support (used when AgentChat is opened from session/account views)
  pinnedResources?: PinnedResource[];
  isPinned?: (
    conversationId: number,
    type: "recommendation" | "source",
    sourceUrl?: string
  ) => boolean;
  pinResource?: (resource: Omit<PinnedResource, "id">) => void | Promise<void>;
  unpinResource?: (id: string) => void | Promise<void>;
  taskSuggestionRequest?: AgentTaskSuggestionRequest | null;
  onTaskSuggestionDismissed?: () => void;
}

/** Parse the viewContext string to extract a short label for the context chip suggestion */
function parseViewContextChip(viewContext?: string): { label: string; type: string } | null {
  if (!viewContext) return null;
  // Try to extract meaningful info from the context string
  // Session title may be quoted ("Title") or on a separate line (Session title: Title)
  const sessionMatch = viewContext.match(/viewing.*session\s+"([^"]+)"/i)
    || viewContext.match(/active session.*"([^"]+)"/i)
    || viewContext.match(/session.*"([^"]+)"/i)
    || viewContext.match(/Session title:\s*(.+)/i);
  if (sessionMatch) return { label: sessionMatch[1].trim().slice(0, 40), type: "session" };

  // If the session has no title, fall back to the session ID line
  const sessionIdMatch = viewContext.match(/viewing\s+a\s+session\s*\(ID:\s*([^)]+)\)/i)
    || viewContext.match(/session\s*\(ID:\s*([^)]+)\)/i);
  if (sessionIdMatch) return { label: UNTITLED_SESSION_LABEL, type: "session" };

  const accountMatch = viewContext.match(/viewing.*account\s+"([^"]+)"/i)
    || viewContext.match(/account\s+"([^"]+)"/i);
  if (accountMatch) return { label: accountMatch[1].slice(0, 40), type: "account" };

  if (/viewing account \(ID:/i.test(viewContext)) return { label: "Current account", type: "account" };

  const talkTrackMatch = viewContext.match(/talk track\s+"([^"]+)"/i)
    || viewContext.match(/editing.*"([^"]+)"/i);
  if (talkTrackMatch) return { label: talkTrackMatch[1].slice(0, 40), type: "talk_track" };

  const notesMatch = viewContext.match(/notes? for.*"([^"]+)"/i);
  if (notesMatch) return { label: notesMatch[1].slice(0, 40), type: "note" };

  return null;
}

function AgentTaskSuggestionReview({
  request,
  onDismiss,
  onNotNow,
}: {
  request: AgentTaskSuggestionRequest;
  onDismiss?: () => void;
  onNotNow?: () => void;
}) {
  const createTaskMutation = useCreateAccountTaskMutation();
  const { data: suggestedTaskAccount } = useAccountQuery(request.accountId);
  const [status, setStatus] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [drafts, setDrafts] = useState<TaskDraft[]>([]);
  const [removingDraftIds, setRemovingDraftIds] = useState<Set<string>>(() => new Set());
  const [errorMessage, setErrorMessage] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const removalTimersRef = useRef<Map<string, number>>(new Map());

  const { data: workspaceConfig } = useWorkspaceConfigQuery();
  const activeWorkspaceVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const { data: currentUserInfo, isLoading: isLoadingCurrentUser } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });
  const workspaceUsersProfileKey = currentUserInfo?.email?.toLowerCase() || "unknown";
  const {
    data: rawOrgUsers,
    isLoading: isLoadingOrgUsers,
    refetch: refetchOrgUsers,
  } = useQuery({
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
  const orgUsers = rawOrgUsers ?? EMPTY_ORG_USERS;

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
    combinedOrgUsers.forEach((user) => map.set(user.email.toLowerCase(), user));
    return map;
  }, [combinedOrgUsers]);

  const selectedCount = drafts.filter((draft) => draft.selected && draft.title.trim()).length;

  const generateSuggestions = useCallback(async () => {
    removalTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    removalTimersRef.current.clear();
    setRemovingDraftIds(new Set());

    if (!request.sessionId) {
      setStatus("empty");
      setDrafts([]);
      return;
    }

    setStatus("loading");
    setErrorMessage("");

    try {
      const suggestions = await invoke<SuggestedSessionTask[]>("suggest_session_tasks", {
        sessionId: request.sessionId,
        currentNotes: request.generatedNotes ?? "",
        accountName: request.accountName ?? null,
        orgUsers: combinedOrgUsers.map((user) => ({
          email: user.email,
          name: user.name ?? null,
        })),
        currentUserEmail: currentUserInfo?.email ?? null,
      });
      const nextDrafts = suggestions
        .map((task, index) => makeTaskDraft(task, index, request.requestKey))
        .filter((draft): draft is TaskDraft => draft !== null);
      setDrafts(nextDrafts);
      setStatus(nextDrafts.length > 0 ? "ready" : "empty");
    } catch (error) {
      console.error("Failed to suggest session tasks:", error);
      setDrafts([]);
      setStatus("error");
      setErrorMessage(getErrorMessage(error));
    }
  }, [
    combinedOrgUsers,
    currentUserInfo?.email,
    request.accountName,
    request.generatedNotes,
    request.requestKey,
    request.sessionId,
  ]);

  useEffect(() => {
    if (isLoadingCurrentUser || isLoadingOrgUsers) {
      setStatus("loading");
      return;
    }
    void generateSuggestions();
  }, [
    generateSuggestions,
    isLoadingCurrentUser,
    isLoadingOrgUsers,
    request.requestKey,
  ]);

  const updateDraft = useCallback((localId: string, patch: Partial<TaskDraft>) => {
    setDrafts((current) =>
      current.map((draft) =>
        draft.localId === localId ? { ...draft, ...patch } : draft,
      ),
    );
  }, []);

  const removeDraft = useCallback((localId: string) => {
    if (removalTimersRef.current.has(localId)) return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setDrafts((current) => current.filter((draft) => draft.localId !== localId));
      return;
    }

    setRemovingDraftIds((current) => {
      const next = new Set(current);
      next.add(localId);
      return next;
    });

    const timerId = window.setTimeout(() => {
      removalTimersRef.current.delete(localId);
      setDrafts((current) => current.filter((draft) => draft.localId !== localId));
      setRemovingDraftIds((current) => {
        const next = new Set(current);
        next.delete(localId);
        return next;
      });
    }, 220);
    removalTimersRef.current.set(localId, timerId);
  }, []);

  useEffect(() => {
    const removalTimers = removalTimersRef.current;
    return () => {
      removalTimers.forEach((timerId) => window.clearTimeout(timerId));
      removalTimers.clear();
    };
  }, []);

  const handleCreateSelected = useCallback(async () => {
    const selectedDrafts = drafts.filter((draft) => draft.selected && draft.title.trim());
    if (selectedDrafts.length === 0 || isCreating) return;

    setIsCreating(true);
    try {
      for (const draft of selectedDrafts) {
        await createTaskMutation.mutateAsync({
          accountId: request.accountId,
          title: draft.title.trim(),
          details: draft.details.trim() || null,
          dueDate: draft.dueDate.trim() || null,
          status: "todo",
          assignees: normalizeAssignees(draft.assignees),
        });
      }
      toast.success(
        selectedDrafts.length === 1
          ? "Task created"
          : `${selectedDrafts.length} tasks created`,
      );
      onDismiss?.();
    } catch (error) {
      console.error("Failed to create suggested tasks:", error);
      toastError(`Failed to create tasks: ${getErrorMessage(error)}`);
    } finally {
      setIsCreating(false);
    }
  }, [createTaskMutation, drafts, isCreating, onDismiss, request.accountId]);

  return (
    <section className="agent-task-review" aria-label="Suggested tasks from notes">
      <div className="agent-task-review__header">
        <div>
          <h3>Suggested tasks</h3>
          <p className="agent-task-review__destination">
            {request.accountName ? (
              <>
                <span>Create under</span>
                <span
                  className="agent-task-review__account-badge"
                  title={request.accountName}
                >
                  <SessionAccountLogo
                    name={request.accountName}
                    domain={suggestedTaskAccount?.domain ?? null}
                  />
                  <span className="agent-task-review__account-badge-label">
                    {request.accountName}
                  </span>
                </span>
              </>
            ) : (
              "Create in task inbox"
            )}
          </p>
        </div>
        <button
          type="button"
          className="agent-task-review__dismiss"
          onClick={onDismiss}
          aria-label="Dismiss suggested tasks"
          disabled={isCreating}
        >
          <CloseIcon width={13} height={13} />
        </button>
      </div>

      <div className="agent-task-review__context">
        <span>{request.sessionTitle || "Current session"}</span>
        <button
          type="button"
          onClick={() => {
            void refetchOrgUsers();
            void generateSuggestions();
          }}
          disabled={status === "loading" || isCreating}
        >
          Regenerate
        </button>
      </div>

      {status === "loading" && (
        <div className="agent-task-review__state" aria-live="polite">
          <div className="agent-task-review__skeleton agent-task-review__skeleton--short" />
          <div className="agent-task-review__skeleton" />
          <div className="agent-task-review__skeleton agent-task-review__skeleton--mid" />
        </div>
      )}

      {status === "error" && (
        <div className="agent-task-review__state">
          <strong>Could not suggest tasks</strong>
          <span>{errorMessage || "Try regenerating after notes finish saving."}</span>
        </div>
      )}

      {status === "empty" && (
        <div className="agent-task-review__state">
          <strong>No clear tasks found</strong>
          <span>The conversation did not include concrete follow-ups with enough context.</span>
        </div>
      )}

      {status === "ready" && (
        <div className="agent-task-review__list">
          {drafts.map((draft) => (
            <div
              key={draft.localId}
              className={`agent-task-review__card-slot ${removingDraftIds.has(draft.localId) ? "is-removing" : ""}`}
            >
              <div className="agent-task-review__card-clip">
                <article
                  className={`agent-task-review__card ${draft.selected ? "is-selected" : ""}`}
                >
                  <div className="agent-task-review__card-top">
                    <label className="agent-task-review__select">
                      <input
                        type="checkbox"
                        checked={draft.selected}
                        onChange={(event) =>
                          updateDraft(draft.localId, { selected: event.target.checked })
                        }
                        disabled={isCreating}
                        aria-label={`Select ${draft.title}`}
                      />
                    </label>
                    <div className="agent-task-review__card-content">
                      <TaskTitleTextarea
                        value={draft.title}
                        disabled={isCreating}
                        onChange={(title) => updateDraft(draft.localId, { title })}
                      />

                      <TaskDetailsTextarea
                        value={draft.details}
                        onChange={(details) =>
                          updateDraft(draft.localId, { details })
                        }
                        disabled={isCreating}
                      />

                      <div className="agent-task-review__meta">
                        <TaskDatePicker
                          value={draft.dueDate}
                          onChange={(dueDate) => updateDraft(draft.localId, { dueDate })}
                        />
                        <TaskAssigneePicker
                          assignees={draft.assignees}
                          orgUsers={combinedOrgUsers}
                          orgUsersByEmail={orgUsersByEmail}
                          onChange={(assignees) => updateDraft(draft.localId, { assignees })}
                          buttonClassName="agent-task-review__assignees"
                          showLabel
                          showChevron={false}
                          tooltipPosition="bottom"
                          onBeforeOpen={() => void refetchOrgUsers()}
                        />
                      </div>

                      {draft.evidence && (
                        <p
                          className="agent-task-review__source"
                          title={
                            draft.confidence === null
                              ? draft.evidence
                              : `${draft.evidence} (${Math.round(draft.confidence * 100)}% confidence)`
                          }
                        >
                          <span>From notes</span>
                          {draft.evidence}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      className="agent-task-review__remove"
                      onClick={() => removeDraft(draft.localId)}
                      aria-label="Remove suggested task"
                      disabled={isCreating || removingDraftIds.has(draft.localId)}
                    >
                      <CloseIcon width={12} height={12} />
                    </button>
                  </div>
                </article>
              </div>
            </div>
          ))}
        </div>
      )}

      <footer className="agent-task-review__footer">
        <button
          type="button"
          className="agent-task-review__secondary"
          onClick={onNotNow ?? onDismiss}
          disabled={isCreating}
        >
          Not now
        </button>
        <button
          type="button"
          className="agent-task-review__primary"
          onClick={() => void handleCreateSelected()}
          disabled={selectedCount === 0 || isCreating || status !== "ready"}
        >
          <PlusIcon width={13} height={13} />
          {isCreating
            ? "Creating..."
            : selectedCount === 1
              ? "Create task"
              : `Create ${selectedCount} tasks`}
        </button>
      </footer>
    </section>
  );
}

export function AgentChatPanel({
  onClose,
  isOpen = false,
  viewContext,
  viewAccountId,
  onTalkTrackCreated,
  onDataChanged,
  defaultDocsOnly = false,
  pinnedResources,
  isPinned,
  pinResource,
  unpinResource,
  taskSuggestionRequest,
  onTaskSuggestionDismissed,
}: AgentChatPanelProps) {
  const [conversation, setConversation] = useState<ConversationItem[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [activeToolStatus, setActiveToolStatus] = useState<ToolStatusTimelineItem | null>(null);
  const [toolTimelineByMessageId, setToolTimelineByMessageId] = useState<Record<number, ToolStatusTimelineItem[]>>({});
  const [currentAssistantMessageId, setCurrentAssistantMessageId] = useState<number | null>(null);
  const [docsOnly, setDocsOnly] = useState(defaultDocsOnly);
  const [contexts, setContexts] = useState<AgentContextItem[]>([]);
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const referencesByReply = useRef(new Map<number, string[]>());
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const isUserScrollingRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const addEmailContext = (event: Event) => {
      const context = (event as CustomEvent<AgentContextItem>).detail;
      if (!context?.text || context.origin !== "email") return;
      setContexts((previous) => [...previous.filter((item) => item.origin !== "email"), context]);
      setDocsOnly(false);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, addEmailContext);
    return () => window.removeEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, addEmailContext);
  }, []);

  // Sync docs-only mode when the default changes (e.g. navigating to/from sessions view)
  useEffect(() => {
    setDocsOnly(defaultDocsOnly);
  }, [defaultDocsOnly]);

  // Parse the view context into a suggestion chip
  const viewContextChip = useMemo(() => parseViewContextChip(viewContext), [viewContext]);

  const addViewContextToList = useCallback((prev: AgentContextItem[]) => {
    if (!viewContext || !viewContextChip) {
      return replaceViewContext(prev, null);
    }
    return replaceViewContext(prev, {
      text: viewContext,
      source: viewContextChip.label,
      type: viewContextChip.type,
      accountId: viewAccountId == null ? undefined : String(viewAccountId),
    });
  }, [viewContext, viewContextChip, viewAccountId]);

  // Each time the panel is opened, default to Agent mode and include current page context.
  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    if (justOpened) {
      setDocsOnly(false);
      setContexts((prev) => addViewContextToList(prev));
    } else if (isOpen && wasOpenRef.current) {
      // Keep the automatic context aligned when navigation changes while the
      // panel remains open. Manually selected contexts are preserved.
      setContexts((prev) => addViewContextToList(prev));
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, addViewContextToList]);

  // Auto-focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const focusInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, []);

  const handleSetDocsOnly = useCallback((nextDocsOnly: boolean) => {
    setDocsOnly(nextDocsOnly);
    focusInput();
  }, [focusInput]);

  const handleClearContext = (index: number) => {
    setContexts(prev => prev.filter((_, i) => i !== index));
  };

  const handleAddViewContext = () => {
    setContexts((prev) => addViewContextToList(prev));
  };

  // Scroll to bottom when new messages arrive
  useEffect(() => {
    if (!isUserScrollingRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: "instant" });
    }
  }, [conversation]);

  // Handle scroll to detect user scrolling
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    let scrollTimeout: ReturnType<typeof setTimeout>;
    let lastScrollTop = 0;

    const handleScroll = () => {
      const scrollTop = element.scrollTop;
      const scrollHeight = element.scrollHeight;
      const clientHeight = element.clientHeight;

      const isAtBottom = scrollHeight - scrollTop - clientHeight < 50;
      const scrollingUp = scrollTop < lastScrollTop - 5;

      lastScrollTop = scrollTop;

      if (scrollingUp && !isAtBottom) {
        isUserScrollingRef.current = true;
      } else if (isAtBottom) {
        isUserScrollingRef.current = false;
      }

      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(() => {
        if (isAtBottom) {
          isUserScrollingRef.current = false;
        }
      }, 150);
    };

    element.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", handleScroll);
      clearTimeout(scrollTimeout);
    };
  }, []);

  // Auto-resize textarea
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    const textarea = e.target;
    textarea.style.height = "auto";
    textarea.style.height = Math.min(textarea.scrollHeight, 150) + "px";
  }, []);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || isLoading) return;

    isUserScrollingRef.current = false;
    setIsLoading(true);
    setActiveToolStatus(null);

    const sentContexts = [...contexts];
    const request = buildAgentChatRequest(input, sentContexts, docsOnly);

    // Display message — show context indicator like research chat
    const displayMessage = sentContexts.length > 0
      ? `[CONTEXT:${request.contextLength}]${input.trim()}`
      : input.trim();

    const userMessage: ConversationItem = {
      type: "user",
      id: Date.now(),
      content: displayMessage,
      timestamp: new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    setConversation((prev) => [...prev, userMessage]);
    setInput("");

    // Reset textarea height
    if (inputRef.current) {
      inputRef.current.style.height = "auto";
    }

    // Prepare conversation history
    const chatHistory = conversation
      .filter((item) => item.type === "user" || item.type === "assistant")
      .map((item) => ({
        role: item.type === "user" ? "user" : "assistant",
        content: item.content + (item.type === "assistant" && !docsOnly && referencesByReply.current.has(item.id)
          ? "\nPreviously retrieved record IDs (reopen for details):\n" + referencesByReply.current.get(item.id)!.join("\n")
          : ""),
      }));

    // Create placeholder for streaming response
    const assistantMessageId = Date.now() + 1;
    const assistantMessage: ConversationItem = {
      type: "assistant",
      id: assistantMessageId,
      content: "",
      timestamp: new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    setConversation((prev) => [...prev, assistantMessage]);
    setCurrentAssistantMessageId(assistantMessageId);
    let talkTrackChanged = false;
    let dataChanged = false;
    const updateAssistantMessage = (content: string) => {
      setConversation((prev) =>
        prev.map((item) =>
          item.id === assistantMessageId ? { ...item, content } : item,
        ),
      );
    };

    const handleToolStatus = (payload: unknown) => {
      if (payload && typeof payload === "object" && "type" in payload && payload.type === "research_references") {
        if ("references" in payload && Array.isArray(payload.references)) {
          const incoming = payload.references.map((ref) => JSON.stringify(ref));
          const previous = referencesByReply.current.get(assistantMessageId) ?? [];
          referencesByReply.current.set(assistantMessageId, [...new Set([...previous, ...incoming])].slice(-16));
        }
        return;
      }
      const parsed = normalizeToolStatusPayload(payload);

      const normalized: ToolStatusTimelineItem = parsed
        ? {
            id: Date.now() + Math.floor(Math.random() * 1000),
            phase: parsed.phase || "start",
            rawToolName: parsed.tool_name || "tool",
            toolName: humanToolLabel(parsed.tool_name || "tool", parsed.tool_kind || "internal"),
            toolKind: parsed.tool_kind || "internal",
            message: humanToolMessage(
              parsed.tool_name || "tool",
              parsed.tool_kind || "internal",
              parsed.phase || "start",
            ),
          }
        : {
            id: Date.now() + Math.floor(Math.random() * 1000),
            phase: "start",
            rawToolName: "tool",
            toolName: "tool",
            toolKind: "internal",
          message: humanToolMessage("tool", "internal", "start"),
          };

      const isInternal = normalized.toolKind === "internal";

      if (normalized.phase === "start") {
        setActiveToolStatus(
          isInternal
            ? { ...normalized, message: ["read_account_records", "search_account_emails", "search_web"].includes(normalized.rawToolName) ? normalized.message : INTERNAL_LOADING_LABEL }
            : normalized
        );
      } else if (normalized.phase === "done" || normalized.phase === "error") {
        setActiveToolStatus((prev) => {
          if (!prev) return null;
          if (prev.rawToolName !== normalized.rawToolName) return prev;
          return null;
        });
      }

      setToolTimelineByMessageId((prev) => ({
        ...prev,
        [assistantMessageId]: mergeToolTimeline(
          prev[assistantMessageId] ?? [],
          normalized,
          MAX_TOOL_TIMELINE_ITEMS,
        ),
      }));

      // Detect talk track creation or update
      if (normalized.message.startsWith("Creating talk track") || normalized.message.startsWith("Updating talk track")) {
        talkTrackChanged = true;
      }
      // Detect note changes (session notes, account notes)
      if (normalized.message.startsWith("Updating session note") || normalized.message.startsWith("Updating account note")) {
        dataChanged = true;
      }
    };

    try {
      await runChatStream(
        docsOnly ? "doc_chat" : "agent_chat",
        { message: request.message, history: chatHistory, viewContext: request.viewContext, accountId: request.accountId },
        (content) => {
          setActiveToolStatus(null);
          updateAssistantMessage(content);
        },
        docsOnly ? undefined : handleToolStatus,
      );
    } catch (error) {
      console.error("Failed to send chat message:", error);
      updateAssistantMessage(`Sorry, I encountered an error: ${error}`);
      return;
    } finally {
      setIsLoading(false);
      setActiveToolStatus(null);
      setCurrentAssistantMessageId(null);
    }

    if (talkTrackChanged) onTalkTrackCreated?.();
    if (dataChanged) onDataChanged?.();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendMessage(e);
    }
  };

  const handleClearConversation = () => {
    referencesByReply.current.clear();
    setConversation([]);
    setToolTimelineByMessageId({});
    setActiveToolStatus(null);
    setCurrentAssistantMessageId(null);
    setInput("");
    inputRef.current?.focus();
  };

  const canPinInThisContext =
    viewContextChip?.type === "session" || viewContextChip?.type === "account";

  const pinActionsEnabled =
    canPinInThisContext &&
    !!(isPinned && pinnedResources && pinResource && unpinResource);

  return (
    <div className="agent-chat-panel">
      {/* Header */}
      <div className="agent-chat-panel__header">
        <div className="agent-chat-panel__header-left">
          <span className="agent-chat-panel__title">Agent</span>
        </div>
        <div className="agent-chat-panel__header-actions">
          {conversation.length > 0 && (
            <button
              className="agent-chat-panel__clear-btn"
              onClick={handleClearConversation}
              title="Clear conversation"
            >
              New Chat
            </button>
          )}
          <button
            className="agent-chat-panel__close-btn"
            onClick={onClose}
            title="Close chat panel"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div className="agent-chat-panel__messages" ref={containerRef}>
        {taskSuggestionRequest || conversation.length > 0 ? (
          <div className="agent-chat-panel__messages-inner">
            {taskSuggestionRequest && (
              <AgentTaskSuggestionReview
                request={taskSuggestionRequest}
                onDismiss={onTaskSuggestionDismissed}
                onNotNow={() => {
                  onTaskSuggestionDismissed?.();
                  onClose();
                }}
              />
            )}
            {conversation.map((item) => (
              <ConversationMessage
                key={item.id}
                item={item}
                toolTimeline={item.type === "assistant" ? toolTimelineByMessageId[item.id] : undefined}
                loadingLabel={
                  item.id === currentAssistantMessageId && activeToolStatus?.toolKind === "internal"
                    ? activeToolStatus.message
                    : undefined
                }
                loadingKind={
                  item.id === currentAssistantMessageId && activeToolStatus?.toolKind === "internal"
                    ? activeToolStatus.toolKind
                    : undefined
                }
                isStreaming={item.id === currentAssistantMessageId}
                isPinned={isPinned}
                pinnedResources={pinnedResources}
                pinResource={pinResource}
                unpinResource={unpinResource}
                showPinButton={pinActionsEnabled}
              />
            ))}

            <div ref={messagesEndRef} />
          </div>
        ) : (
          <div className="agent-chat-panel__empty">
            <IdaFullIcon width={36} height={36} />
            <h3>How can I help?</h3>
            <p>Ask about your accounts, search email and meeting notes, or research a company on the web.</p>
          </div>
        )}
      </div>

      {/* Input */}
      <div className="agent-chat-panel__input-area">
        <form className="agent-chat-panel__form" onSubmit={handleSendMessage}>
          <div className="agent-chat-panel__input-wrapper">
            <div className="agent-chat-panel__input-top-row">
              <div className="agent-chat-panel__mode-toggle">
                <button
                  type="button"
                  className={`agent-chat-panel__mode-btn ${!docsOnly ? "agent-chat-panel__mode-btn--active" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => handleSetDocsOnly(false)}
                >
                  Agent
                </button>
                <button
                  type="button"
                  className={`agent-chat-panel__mode-btn ${docsOnly ? "agent-chat-panel__mode-btn--active" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => handleSetDocsOnly(true)}
                >
                  Docs only
                </button>
              </div>
              <button
                type="button"
                className="agent-chat-panel__add-context-btn"
                onClick={() => setIsSearchModalOpen(true)}
              >
                <PlusIcon width={10} height={10} />
              </button>
              {contexts.map((ctx, index) => (
                <div key={index} className="agent-chat-panel__context-chip">
                  <span className="agent-chat-panel__context-chip-icon">
                    {ctx.type === "transcript" && <TranscriptIcon width={10} height={10} />}
                    {(ctx.type === "note" || ctx.type === "account_note") && <NotesIcon width={10} height={10} />}
                    {ctx.type === "talk_track" && <TalkTracksIcon width={10} height={10} />}
                    {ctx.type === "pinned_resource" && <PinIcon width={10} height={10} />}
                    {ctx.type === "task" && <CheckIcon width={10} height={10} />}
                    {ctx.type === "session" && <SessionIcon width={10} height={10} />}
                    {ctx.type === "account" && <AccountIcon width={10} height={10} />}
                    {ctx.type === "email" && <LuMail size={10} />}
                    {!ctx.type && <NotesIcon width={10} height={10} />}
                  </span>
                  <span className="agent-chat-panel__context-chip-text">
                    {ctx.source.slice(0, 30)}{ctx.source.length > 30 ? '...' : ''}
                  </span>
                  <button
                    type="button"
                    className="agent-chat-panel__context-chip-remove"
                    onClick={() => handleClearContext(index)}
                  >
                    ×
                  </button>
                </div>
              ))}
              {/* View-context suggestion chip — VS Code style */}
              {viewContextChip && !contexts.some(c => c.source === (viewContextChip.label || "page") && c.type === viewContextChip.type) && (
                <button
                  type="button"
                  className="agent-chat-panel__context-suggestion"
                  onClick={handleAddViewContext}
                  title="Add current page as context"
                >
                  <span className="agent-chat-panel__context-chip-icon">
                    {viewContextChip.type === "session" && <SessionIcon width={10} height={10} />}
                    {viewContextChip.type === "account" && <AccountIcon width={10} height={10} />}
                    {viewContextChip.type === "talk_track" && <TalkTracksIcon width={10} height={10} />}
                    {viewContextChip.type === "note" && <NotesIcon width={10} height={10} />}
                  </span>
                  {viewContextChip.label}
                </button>
              )}
            </div>
            <div className="agent-chat-panel__input-row">
              <textarea
                ref={inputRef}
                value={input}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                placeholder={docsOnly ? "Search documentation..." : contexts.some((context) => context.accountId) ? "Ask about this account, its emails, or the web..." : "Ask Ida anything..."}
                rows={1}
                disabled={isLoading}
                className="agent-chat-panel__textarea"
              />
              <button
                type="submit"
                disabled={!input.trim() || isLoading}
                className="agent-chat-panel__send-btn"
              >
                <ArrowUpIcon />
              </button>
            </div>
          </div>
        </form>
      </div>

      {/* Search Modal for context selection */}
      <SearchModal
        isOpen={isSearchModalOpen}
        onClose={() => setIsSearchModalOpen(false)}
        onSelectSession={() => {}}
        onSelectAccount={() => {}}
        onSelectContext={(newContext) => {
          setContexts(prev => [
            ...prev,
            { ...newContext, origin: "search" },
          ]);
          setIsSearchModalOpen(false);
          inputRef.current?.focus();
        }}
      />
    </div>
  );
}
