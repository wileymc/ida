import { parseAdminAnalyticsStats } from "../utils/adminAnalyticsStats";
import { AdminTable } from "./AdminTable";
import { WebsiteTrafficPanel, type WebsiteAnalyticsReport } from "./WebsiteTrafficPanel";
import { askDialog, invoke, writeClipboardText } from "../lib/platform";
import { WorkspaceEmailFeatureToggle } from "./WorkspaceEmailFeatureToggle";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";
import { queryKeys } from "../lib/queryClient";
import { toastError } from "../utils/toastUtils";
import type { AccessRequestLead } from "../utils/accessRequests";
import { AccountFaviconImage } from "./AccountFaviconImage";
import { useWorkspaceLogoUrl } from "../hooks/useWorkspaceLogoUrl";
import {
  getAdminUserAccessLabel,
  getAdminUserStatusLabel,
  hasAdminAccessOverride,
  matchesAdminUserSearch,
  sortAdminUsers,
  type AdminUserSortDirection,
  type AdminUserSortKey,
  type AdminUserTableRow,
} from "../utils/adminUsersTable";
import {
  clearAdminWorkspaceAccessSession,
  writeAdminWorkspaceAccessSession,
  type AdminWorkspaceDescriptor,
} from "../lib/adminWorkspaceAccess";
import { ActionIconButton } from "./ActionIconButton";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { LuRefreshCw } from "react-icons/lu";
import {
  DEFAULT_WORKSPACE_NAVIGATION_CONFIG,
  cacheWorkspaceNavigationConfig,
  normalizeWorkspaceNavigationConfig,
  type WorkspaceNavigationConfig,
} from "../lib/workspaceNavigation";
import { WorkspaceNavigationEditor } from "./WorkspaceNavigationEditor";
import { AccountIcon, AddIcon, BugIcon, CheckIcon, CloseIcon, CopyIcon, ResetIcon, SendIcon } from "./icons";
import { LeadCapturePanel } from "./prospects/LeadCapturePanel";
import "./AdminAnalyticsDashboard.css";

type DailyStats = {
  date: string;
  event_count: number;
};

type AnalyticsEvent = {
  id: string;
  event_type: string;
  eventType?: string;
  type?: string;
  event_data?: JsonValue;
  eventData?: JsonValue;
  payload?: JsonValue;
  data?: JsonValue;
  timestamp: number;
  created_at?: number;
  createdAt?: number;
  version: string;
  user_email?: string | null;
  email?: string | null;
  userEmail?: string | null;
  created_by?: string | null;
};

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

type EventFilter = "all" | "onboarding" | "errors" | "performance";
type AlertFilter = "all" | "errors" | "warnings";

const ONBOARDING_EVENT_TYPES = new Set([
  "app_launch",
  "audio_capture_started",
  "doc_indexed",
  "session_created",
  "recommendation_generated",
  "chat_message",
]);

const isJsonObject = (value: JsonValue | undefined): value is { [key: string]: JsonValue } => {
  return !!value && typeof value === "object" && !Array.isArray(value);
};

const normalizeEventData = (value: unknown): JsonValue | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed) as JsonValue;
      } catch {
        return value;
      }
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value as JsonValue[];
  }
  if (typeof value === "object") {
    return value as { [key: string]: JsonValue };
  }
  return undefined;
};

const EVENT_BASE_KEYS = new Set([
  "id",
  "event_type",
  "eventType",
  "type",
  "event_data",
  "eventData",
  "payload",
  "data",
  "timestamp",
  "created_at",
  "createdAt",
  "version",
]);

const isEmptyJsonObject = (value: JsonValue | undefined): boolean => {
  return isJsonObject(value) && Object.keys(value).length === 0;
};

const getStringRecordValue = (
  record: Record<string, unknown>,
  keys: string[],
): string | null => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
};

const getEventTopLevelUserEmail = (record: Record<string, unknown>): string | null => {
  const candidate = getStringRecordValue(record, [
    "user_email",
    "email",
    "userEmail",
    "created_by",
  ]);
  return candidate && candidate.includes("@") ? candidate : null;
};

const getEventPayloadCandidate = (record: Record<string, unknown>): JsonValue | undefined => {
  const candidates = [
    record.event_data,
    record.eventData,
    record.payload,
    record.data,
  ];

  for (const candidate of candidates) {
    const normalized = normalizeEventData(candidate);
    if (normalized !== undefined && !isEmptyJsonObject(normalized)) {
      return normalized;
    }
  }

  for (const candidate of candidates) {
    const normalized = normalizeEventData(candidate);
    if (normalized !== undefined) {
      return normalized;
    }
  }

  const extraPayload: Record<string, JsonValue> = {};
  Object.entries(record).forEach(([key, value]) => {
    if (EVENT_BASE_KEYS.has(key) || value === undefined) return;
    const normalized = normalizeEventData(value);
    if (normalized !== undefined) {
      extraPayload[key] = normalized;
    }
  });

  return Object.keys(extraPayload).length > 0 ? extraPayload : undefined;
};

const normalizeAnalyticsEvent = (event: AnalyticsEvent, index: number): AnalyticsEvent => {
  const record = event as unknown as Record<string, unknown>;
  const eventType =
    getStringRecordValue(record, ["event_type", "eventType", "type"]) ?? "unknown";
  const timestampRaw = record.timestamp ?? record.created_at ?? record.createdAt;
  const timestamp =
    typeof timestampRaw === "number"
      ? timestampRaw
      : typeof timestampRaw === "string"
        ? Number(timestampRaw)
        : 0;
  const version = getStringRecordValue(record, ["version"]) ?? "";

  let eventData = getEventPayloadCandidate(record);
  const userEmail = getEventUserEmail(eventData) ?? getEventTopLevelUserEmail(record);

  if (userEmail && isJsonObject(eventData)) {
    eventData = {
      ...eventData,
      user_email: typeof eventData.user_email === "string" ? eventData.user_email : userEmail,
    };
  } else if (userEmail && eventData !== undefined) {
    eventData = {
      value: eventData,
      user_email: userEmail,
    };
  } else if (userEmail) {
    eventData = { user_email: userEmail };
  }

  return {
    ...event,
    id: String(record.id ?? `${eventType}-${timestamp || "no-time"}-${index}`),
    event_type: eventType,
    event_data: eventData,
    timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    version,
  };
};

const getEventSummary = (eventType: string, eventData: JsonValue | undefined): string => {
  if (!eventData) {
    return "No metadata";
  }
  if (!isJsonObject(eventData)) {
    return String(eventData);
  }

  if (eventType === "doc_indexed" && typeof eventData.count === "number") {
    return `Indexed ${eventData.count} doc${eventData.count === 1 ? "" : "s"}`;
  }
  if (eventType === "audio_transcribed" && typeof eventData.duration_secs === "number") {
    return `Transcribed ${eventData.duration_secs}s`;
  }
  if (eventType === "chat_message" && typeof eventData.source === "string") {
    return `Source: ${eventData.source}`;
  }
  if (eventType === "error") {
    const errorType = typeof eventData.error_type === "string" ? eventData.error_type : "unknown";
    const message = typeof eventData.message === "string" ? eventData.message : "No message";
    return `${errorType}: ${message}`;
  }
  if (eventType === "warning") {
    const warningType = typeof eventData.warning_type === "string" ? eventData.warning_type : "unknown";
    const message = typeof eventData.message === "string" ? eventData.message : "No message";
    return `${warningType}: ${message}`;
  }
  if (eventType === "performance") {
    const operation = typeof eventData.operation === "string" ? eventData.operation : "unknown_op";
    const duration = typeof eventData.duration_ms === "number" ? `${eventData.duration_ms}ms` : "unknown duration";
    return `${operation} (${duration})`;
  }

  if (typeof eventData.feature === "string") {
    return `Feature: ${eventData.feature}`;
  }
  if (typeof eventData.message === "string") {
    return eventData.message;
  }

  const keys = Object.keys(eventData).filter(k => !["user_email", "email", "userEmail", "created_by"].includes(k));
  if (keys.length > 0) {
    return `Fields: ${keys.join(", ")}`;
  }
  return getEventUserEmail(eventData) ? "User metadata only" : "No metadata";
};

const getEventUserEmail = (eventData: JsonValue | undefined): string | null => {
  if (!isJsonObject(eventData)) {
    return null;
  }

  const directCandidates = [
    eventData.user_email,
    eventData.email,
    eventData.userEmail,
    eventData.created_by,
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && candidate.includes("@")) {
      return candidate;
    }
  }

  if (isJsonObject(eventData.user)) {
    const userEmail = eventData.user.email;
    if (typeof userEmail === "string" && userEmail.includes("@")) {
      return userEmail;
    }
  }

  if (isJsonObject(eventData.context)) {
    const contextCandidates = [
      eventData.context.user_email,
      eventData.context.email,
      eventData.context.userEmail,
    ];
    for (const candidate of contextCandidates) {
      if (typeof candidate === "string" && candidate.includes("@")) {
        return candidate;
      }
    }
  }

  if (isJsonObject(eventData.metadata)) {
    const metadataCandidates = [
      eventData.metadata.user_email,
      eventData.metadata.email,
      eventData.metadata.userEmail,
    ];
    for (const candidate of metadataCandidates) {
      if (typeof candidate === "string" && candidate.includes("@")) {
        return candidate;
      }
    }
  }

  return null;
};

const getAnalyticsEventUserEmail = (event: AnalyticsEvent): string | null => {
  return (
    getEventUserEmail(event.event_data) ??
    getEventTopLevelUserEmail(event as unknown as Record<string, unknown>)
  );
};

const formatAlertForClipboard = (event: AnalyticsEvent): string => {
  const occurredAt = new Date(event.timestamp * 1000);

  return JSON.stringify(
    {
      id: event.id,
      event_type: event.event_type,
      timestamp: event.timestamp,
      occurred_at: Number.isNaN(occurredAt.getTime())
        ? null
        : occurredAt.toISOString(),
      version: event.version || null,
      user_email: getAnalyticsEventUserEmail(event),
      event_data: event.event_data ?? null,
    },
    null,
    2,
  );
};

type ParsedAlertMetadata = {
  topLevelMessage?: string;
  derivedStatus?: string;
  providerType?: string;
  providerCode?: string;
  providerMessage?: string;
  failedGeneration?: string;
  derivedToolName?: string;
  context?: JsonValue;
};

const parseEmbeddedJson = (value: string): JsonValue | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  try {
    return JSON.parse(trimmed) as JsonValue;
  } catch {
    const firstBrace = trimmed.indexOf("{");
    if (firstBrace < 0) {
      return undefined;
    }
    try {
      return JSON.parse(trimmed.slice(firstBrace)) as JsonValue;
    } catch {
      return undefined;
    }
  }
};

const extractAlertMetadata = (eventData: JsonValue | undefined): ParsedAlertMetadata => {
  if (!isJsonObject(eventData)) {
    return {};
  }

  const topLevelMessage =
    typeof eventData.message === "string" ? eventData.message : undefined;
  const derivedStatus =
    topLevelMessage?.match(/\bAPI error\s+(\d{3})\b/i)?.[1] ||
    topLevelMessage?.match(/\bstatus\s*[:=]\s*(\d{3})\b/i)?.[1];

  let providerType: string | undefined;
  let providerCode: string | undefined;
  let providerMessage: string | undefined;
  let failedGeneration: string | undefined;
  let derivedToolName: string | undefined;

  const embedded =
    typeof eventData.message === "string"
      ? parseEmbeddedJson(eventData.message)
      : undefined;

  if (isJsonObject(embedded) && isJsonObject(embedded.error)) {
    const providerError = embedded.error;

    if (typeof providerError.type === "string") {
      providerType = providerError.type;
    }
    if (typeof providerError.code === "string") {
      providerCode = providerError.code;
    }
    if (typeof providerError.message === "string") {
      providerMessage = providerError.message;
    }
    if (typeof providerError.failed_generation === "string") {
      failedGeneration = providerError.failed_generation;
      const toolMatch = failedGeneration.match(/function\s*[=/:.]\s*([A-Za-z0-9_.-]+)/i);
      if (toolMatch?.[1]) {
        derivedToolName = toolMatch[1];
      }
    }
  }

  return {
    topLevelMessage,
    derivedStatus,
    providerType,
    providerCode,
    providerMessage,
    failedGeneration,
    derivedToolName,
    context: eventData.context,
  };
};

type UserInfo = AdminUserTableRow;

type UsersResponse = {
  users: UserInfo[];
  total_count: number;
};

type WorkspaceMetric = {
  workspace_id: string;
  name: string;
  slug: string | null;
  logo_url: string | null;
  owner_email: string;
  org_id: string | null;
  org_name: string | null;
  domains: string[];
  member_count: number;
  account_count: number;
  session_count: number;
  sessions_last_30_days: number;
  pipeline_value: number;
  created_at: number;
  workspace_updated_at: number;
  last_activity_at: number;
  deleted_at: number | null;
};

type WorkspacesResponse = {
  workspaces: WorkspaceMetric[];
  total_count: number;
};

type WorkspaceLifecycleResponse = {
  success: boolean;
  message: string;
};

type WorkspaceUserMetric = {
  email: string;
  name: string | null;
  is_owner: boolean;
  can_read: boolean;
  can_write: boolean;
  can_admin: boolean;
  joined_at: number;
  last_login_at: number | null;
  access_status: string;
};

type WorkspaceUsersResponse = {
  users: WorkspaceUserMetric[];
  total_count: number;
};

type WorkspaceNavigationResponse = {
  workspace_id: string;
  config: WorkspaceNavigationConfig;
  updated_at: number | null;
};

function AdminWorkspaceLogo({
  name,
  domain,
  logoUrl,
  logoVersion,
}: {
  name: string;
  domain: string | null;
  logoUrl: string | null;
  logoVersion: string;
}) {
  const customLogoUrl = useWorkspaceLogoUrl(logoUrl, logoVersion);
  const [customLogoFailed, setCustomLogoFailed] = useState(false);

  useEffect(() => setCustomLogoFailed(false), [customLogoUrl]);

  const usingCustomLogo = Boolean(customLogoUrl && !customLogoFailed);

  return (
    <span className="workspace-monogram" aria-hidden="true">
      {usingCustomLogo ? (
        <img
          src={customLogoUrl!}
          alt=""
          className="workspace-monogram-image"
          onError={() => setCustomLogoFailed(true)}
        />
      ) : (
        <AccountFaviconImage
          domain={domain}
          requestSize={32}
          alt=""
          className="workspace-monogram-image domain"
          fallback={name.slice(0, 2).toUpperCase()}
        />
      )}
    </span>
  );
}

type ErrorStats = {
  errors_last_hour: number;
  errors_today: number;
  error_breakdown: Array<{ error_type: string; count: number }>;
  recent_errors: AnalyticsEvent[];
  warnings_last_hour: number;
  warnings_today: number;
  warning_breakdown: Array<{ warning_type: string; count: number }>;
  recent_warnings: AnalyticsEvent[];
};

type PerformanceStats = {
  operations: Array<{
    operation: string;
    avg_duration_ms: number;
    count: number;
  }>;
};

type HealthStatus = {
  status: string;
  version: string;
  timestamp: number;
  database: string;
  total_users: number;
  daily_active_users: number;
  errors_last_hour: number;
  events_today: number;
};

type ApiEnvironment = "prod" | "staging" | "dev" | "custom";

type BugReport = {
  id: number;
  title: string;
  description: string;
  severity: string;
  status: string;
  app_version?: string | null;
  context?: string | null;
  created_by: string;
  created_at: number;
};

const statusLabels: Record<string, string> = {
  open: "Open",
  in_progress: "In Progress",
  resolved: "Resolved",
};

type TabId =
  | "overview"
  | "traffic"
  | "workspaces"
  | "events"
  | "users"
  | "leads"
  | "bugs"
  | "monitoring";
type UserFilter = "all" | "beta" | "trial" | "paid" | "blocked";
type WorkspaceFilter = "all" | "active" | "dormant" | "archived";
type WorkspaceSort = "activity" | "sessions" | "accounts" | "members" | "pipeline" | "name";

const DEFAULT_USER_SORT_DIRECTIONS: Record<AdminUserSortKey, AdminUserSortDirection> = {
  email: "asc",
  access: "asc",
  status: "asc",
  expires: "desc",
  lastLogin: "desc",
  desktop: "desc",
};

const AUTO_REFRESH_INTERVAL = 30000; // 30 seconds
const PENDING_ACCESS_REQUEST_DISMISSALS_KEY =
  "ida.admin.pending-access-request-dismissals.v1";

function readPendingAccessRequestDismissals(): Set<string> {
  try {
    const stored = localStorage.getItem(PENDING_ACCESS_REQUEST_DISMISSALS_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writePendingAccessRequestDismissals(requestIds: Set<string>) {
  try {
    if (requestIds.size) {
      localStorage.setItem(
        PENDING_ACCESS_REQUEST_DISMISSALS_KEY,
        JSON.stringify([...requestIds]),
      );
    } else {
      localStorage.removeItem(PENDING_ACCESS_REQUEST_DISMISSALS_KEY);
    }
  } catch {
    // The in-memory query update still hides the dismissed lead for this session.
  }
}

function rememberPendingAccessRequestDismissal(requestId: string) {
  const pending = readPendingAccessRequestDismissals();
  pending.add(requestId);
  writePendingAccessRequestDismissals(pending);
}

function forgetPendingAccessRequestDismissal(requestId: string) {
  const pending = readPendingAccessRequestDismissals();
  pending.delete(requestId);
  writePendingAccessRequestDismissals(pending);
}

function isUnavailableDismissEndpoint(error: unknown): boolean {
  const message = String(error).toLowerCase();
  return (
    /\b40[45]\b/.test(message) ||
    message.includes("not found") ||
    message.includes("method not allowed")
  );
}

type InviteModalState = {
  isOpen: boolean;
  email: string;
  customMessage: string;
  customSubject: string;
  isSending: boolean;
};

const USER_SORT_COLUMNS = [
  ["email", "Email"],
  ["access", "Access"],
  ["status", "Status"],
  ["expires", "Expires"],
  ["lastLogin", "Last Login"],
  ["desktop", "Desktop"],
] as const;

function SortableUserHeader({
  label,
  sortKey,
  activeKey,
  direction,
  onSort,
}: {
  label: string;
  sortKey: AdminUserSortKey;
  activeKey: AdminUserSortKey;
  direction: AdminUserSortDirection;
  onSort: (key: AdminUserSortKey) => void;
}) {
  const isActive = sortKey === activeKey;
  const nextDirection = isActive ? (direction === "asc" ? "desc" : "asc") : DEFAULT_USER_SORT_DIRECTIONS[sortKey];
  return (
    <th
      scope="col"
      aria-sort={isActive ? (direction === "asc" ? "ascending" : "descending") : undefined}
    >
      <button
        type="button"
        className={`user-sort-header ${isActive ? "active" : ""}`}
        onClick={() => onSort(sortKey)}
        aria-label={`${label}: sort ${nextDirection === "asc" ? "ascending" : "descending"}`}
      >
        <span>{label}</span>
        <span className="user-sort-indicator" aria-hidden="true">
          {isActive ? (direction === "asc" ? "↑" : "↓") : "↕"}
        </span>
      </button>
    </th>
  );
}

export default function AdminAnalyticsDashboard() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<TabId>(() => new URLSearchParams(window.location.search).has("monitoring") ? "workspaces" : "overview");
  const [websiteDays, setWebsiteDays] = useState(28);
  const [showFilteredLeads, setShowFilteredLeads] = useState(false);
  const [pendingDismissedLeadIds, setPendingDismissedLeadIds] = useState<Set<string>>(
    () => readPendingAccessRequestDismissals(),
  );
  const [inviteModal, setInviteModal] = useState<InviteModalState>({
    isOpen: false,
    email: "",
    customMessage: "",
    customSubject: "",
    isSending: false,
  });

  // Bug reports state
  const [bugs, setBugs] = useState<BugReport[]>([]);
  const [bugsLoading, setBugsLoading] = useState(false);
  const [bugFilterStatus, setBugFilterStatus] = useState<"all" | keyof typeof statusLabels>("open");
  const [bugUpdatingId, setBugUpdatingId] = useState<number | null>(null);

  // Users tab state
  const [userFilter, setUserFilter] = useState<UserFilter>("all");
  const [userSearch, setUserSearch] = useState("");
  const [userSort, setUserSort] = useState<{
    key: AdminUserSortKey;
    direction: AdminUserSortDirection;
  }>({ key: "email", direction: "asc" });
  const [inviteEmail, setInviteEmail] = useState("");
  const [isAddingUserDirectly, setIsAddingUserDirectly] = useState(false);
  const [userActionInProgress, setUserActionInProgress] = useState<string | null>(null);
  const [eventFilter, setEventFilter] = useState<EventFilter>("onboarding");
  const [eventSearch, setEventSearch] = useState("");
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [alertFilter, setAlertFilter] = useState<AlertFilter>("all");
  const [alertSearch, setAlertSearch] = useState("");
  const [workspaceSearch, setWorkspaceSearch] = useState("");
  const [workspaceFilter, setWorkspaceFilter] = useState<WorkspaceFilter>("all");
  const [workspaceSort, setWorkspaceSort] = useState<WorkspaceSort>("activity");
  const [viewingWorkspaceUsersId, setViewingWorkspaceUsersId] = useState<string | null>(null);
  const [configuringWorkspaceId, setConfiguringWorkspaceId] = useState<string | null>(null);
  const [openingWorkspaceId, setOpeningWorkspaceId] = useState<string | null>(null);
  const [workspaceActionInProgress, setWorkspaceActionInProgress] = useState<string | null>(null);
  const [workspaceNavigationDraft, setWorkspaceNavigationDraft] =
    useState<WorkspaceNavigationConfig>(DEFAULT_WORKSPACE_NAVIGATION_CONFIG);
  const [isSavingWorkspaceNavigation, setIsSavingWorkspaceNavigation] =
    useState(false);
  const inviteInputRef = useRef<HTMLInputElement>(null);

  const handleOpenWorkspaceAsAdmin = useCallback(
    async (workspace: WorkspaceMetric) => {
      if (openingWorkspaceId) return;
      setOpeningWorkspaceId(workspace.workspace_id);
      let guardActivated = false;
      let previousVaultId: string | null = null;
      try {
        const [workspaceConfig, actor] = await Promise.all([
          invoke<{
            active_vaults?: Array<{ vault_id?: string | null }>;
          }>("get_workspace_config").catch(() => null),
          invoke<{ email: string } | null>("get_user_info"),
        ]);
        if (!actor?.email) throw new Error("Super admin identity is unavailable");
        previousVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
        const openedWorkspace = await invoke<AdminWorkspaceDescriptor>(
          "open_admin_workspace",
          {
            workspaceId: workspace.workspace_id,
            previousVaultId,
          },
        );
        guardActivated = true;

        writeAdminWorkspaceAccessSession({
          workspace: openedWorkspace,
          actor_email: actor.email.trim().toLowerCase(),
          previous_vault_id: previousVaultId,
          return_path: window.location.pathname,
          started_at: Date.now(),
        });

        await invoke("set_active_vaults", {
          activeVaults: [
            {
              vault_id: openedWorkspace.vault_id,
              enabled_for_chat: true,
              enabled_for_recommendations: true,
              priority: 1,
            },
          ],
        });

        await invoke("hydrate_admin_workspace", {
          workspaceId: openedWorkspace.vault_id,
          workspace: openedWorkspace,
        });

        queryClient.clear();
        const targetSlug =
          openedWorkspace.slug?.trim() ||
          workspace.slug?.trim() ||
          workspace.name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
        window.location.assign(
          `/${encodeURIComponent(targetSlug || workspace.workspace_id)}/home`,
        );
      } catch (error) {
        if (guardActivated) {
          await invoke("set_active_vaults", {
            activeVaults: previousVaultId
              ? [
                  {
                    vault_id: previousVaultId,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ]
              : [],
          }).catch(() => undefined);
          await invoke("close_admin_workspace").catch(() => undefined);
          clearAdminWorkspaceAccessSession();
        }
        toastError(`Couldn’t open workspace: ${String(error)}`);
        setOpeningWorkspaceId(null);
      }
    },
    [openingWorkspaceId, queryClient],
  );

  const handleWorkspaceArchiveState = useCallback(
    async (workspace: WorkspaceMetric, shouldArchive: boolean) => {
      if (workspaceActionInProgress || openingWorkspaceId) return;

      const confirmed = await askDialog(
        shouldArchive
          ? `Archive workspace "${workspace.name}"? It will immediately disappear for its users, remain recoverable for 60 days, and then be permanently deleted.`
          : `Restore workspace "${workspace.name}"? Its users will regain access immediately.`,
        {
          title: shouldArchive ? "Archive Workspace" : "Restore Workspace",
          kind: "warning",
          okLabel: shouldArchive ? "Archive" : "Restore",
          cancelLabel: "Cancel",
        },
      );
      if (!confirmed) return;

      setWorkspaceActionInProgress(workspace.workspace_id);
      try {
        const response = await invoke<WorkspaceLifecycleResponse>(
          shouldArchive ? "archive_admin_workspace" : "restore_admin_workspace",
          { workspaceId: workspace.workspace_id },
        );
        if (shouldArchive && viewingWorkspaceUsersId === workspace.workspace_id) {
          setViewingWorkspaceUsersId(null);
        }
        if (shouldArchive && configuringWorkspaceId === workspace.workspace_id) {
          setConfiguringWorkspaceId(null);
        }
        await queryClient.invalidateQueries({
          queryKey: queryKeys.adminAnalytics.workspaces(),
        });
        toast.success(
          response.message ||
            `Workspace ${shouldArchive ? "archived" : "restored"}`,
        );
      } catch (error) {
        toastError(
          `Couldn’t ${shouldArchive ? "archive" : "restore"} workspace: ${String(error)}`,
        );
      } finally {
        setWorkspaceActionInProgress(null);
      }
    },
    [
      viewingWorkspaceUsersId,
      configuringWorkspaceId,
      openingWorkspaceId,
      queryClient,
      workspaceActionInProgress,
    ],
  );

  const { data: stats, isLoading: statsLoading, error: statsError } = useQuery({
    queryKey: queryKeys.adminAnalytics.stats(),
    queryFn: () => invoke<unknown>("get_admin_analytics_stats"),
    select: parseAdminAnalyticsStats,
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: daily, isLoading: dailyLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.daily(30),
    queryFn: () => invoke<DailyStats[]>("get_admin_analytics_daily_stats", { days: 30 }),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: recent, isLoading: recentLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.recent(200),
    queryFn: () => invoke<AnalyticsEvent[]>("get_admin_analytics_recent_events", { limit: 200 }),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: users, isLoading: usersLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.users(),
    queryFn: () => invoke<UsersResponse>("get_admin_analytics_users"),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: workspaces, isLoading: workspacesLoading, error: workspacesError } = useQuery({
    queryKey: queryKeys.adminAnalytics.workspaces(),
    queryFn: () => invoke<WorkspacesResponse>("get_admin_workspace_metrics"),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const {
    data: workspaceUsers,
    isLoading: workspaceUsersLoading,
    error: workspaceUsersError,
    refetch: refetchWorkspaceUsers,
  } = useQuery({
    queryKey: queryKeys.adminAnalytics.workspaceUsers(viewingWorkspaceUsersId || ""),
    queryFn: () => invoke<WorkspaceUsersResponse>("get_admin_workspace_users", {
      workspaceId: viewingWorkspaceUsersId,
    }),
    enabled: !!viewingWorkspaceUsersId,
    staleTime: 30_000,
  });

  const {
    data: workspaceNavigation,
    isLoading: workspaceNavigationLoading,
    error: workspaceNavigationError,
    refetch: refetchWorkspaceNavigation,
  } = useQuery({
    queryKey: queryKeys.adminAnalytics.workspaceNavigation(
      configuringWorkspaceId || "",
    ),
    queryFn: () =>
      invoke<WorkspaceNavigationResponse>("get_admin_workspace_navigation", {
        workspaceId: configuringWorkspaceId,
      }),
    enabled: !!configuringWorkspaceId,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!configuringWorkspaceId) {
      setWorkspaceNavigationDraft(DEFAULT_WORKSPACE_NAVIGATION_CONFIG);
      return;
    }
    setWorkspaceNavigationDraft(
      normalizeWorkspaceNavigationConfig(workspaceNavigation?.config),
    );
  }, [configuringWorkspaceId, workspaceNavigation]);

  const saveWorkspaceNavigation = useCallback(async () => {
    if (!configuringWorkspaceId || isSavingWorkspaceNavigation) return;
    setIsSavingWorkspaceNavigation(true);
    try {
      const response = await invoke<WorkspaceNavigationResponse>(
        "update_admin_workspace_navigation",
        {
          workspaceId: configuringWorkspaceId,
          config: workspaceNavigationDraft,
        },
      );
      const normalized = normalizeWorkspaceNavigationConfig(response.config);
      setWorkspaceNavigationDraft(normalized);
      cacheWorkspaceNavigationConfig(configuringWorkspaceId, normalized);
      queryClient.setQueryData(
        queryKeys.adminAnalytics.workspaceNavigation(configuringWorkspaceId),
        { ...response, config: normalized },
      );
      queryClient.setQueryData(
        queryKeys.workspaceConfig.navigation(configuringWorkspaceId),
        normalized,
      );
      toast.success("Workspace navigation updated");
      setConfiguringWorkspaceId(null);
    } catch (error) {
      toastError(`Couldn’t update workspace navigation: ${String(error)}`);
    } finally {
      setIsSavingWorkspaceNavigation(false);
    }
  }, [
    configuringWorkspaceId,
    isSavingWorkspaceNavigation,
    queryClient,
    workspaceNavigationDraft,
  ]);

  const configuringWorkspace = useMemo(
    () =>
      workspaces?.workspaces.find(
        (workspace) => workspace.workspace_id === configuringWorkspaceId,
      ) ?? null,
    [configuringWorkspaceId, workspaces?.workspaces],
  );

  const usersWorkspace = useMemo(
    () =>
      workspaces?.workspaces.find(
        (workspace) => workspace.workspace_id === viewingWorkspaceUsersId,
      ) ?? null,
    [viewingWorkspaceUsersId, workspaces?.workspaces],
  );

  const workspaceNavigationHasChanges =
    JSON.stringify(workspaceNavigationDraft.enabled_tabs) !==
    JSON.stringify(
      normalizeWorkspaceNavigationConfig(workspaceNavigation?.config)
        .enabled_tabs,
    );

  useEffect(() => {
    if (!configuringWorkspaceId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSavingWorkspaceNavigation) {
        setConfiguringWorkspaceId(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [configuringWorkspaceId, isSavingWorkspaceNavigation]);

  useEffect(() => {
    if (!viewingWorkspaceUsersId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setViewingWorkspaceUsersId(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [viewingWorkspaceUsersId]);

  const {
    data: accessRequests,
    isLoading: accessRequestsLoading,
    error: accessRequestsError,
  } = useQuery({
    queryKey: queryKeys.adminAnalytics.accessRequests(),
    queryFn: async () => {
      const requests = await invoke<AccessRequestLead[]>(
        "get_admin_access_requests",
      );
      const pendingDismissals = readPendingAccessRequestDismissals();
      if (!pendingDismissals.size) return requests;

      const serverRequestIds = new Set(requests.map((request) => request.id));
      for (const requestId of pendingDismissals) {
        if (!serverRequestIds.has(requestId)) {
          forgetPendingAccessRequestDismissal(requestId);
          setPendingDismissedLeadIds((current) => {
            if (!current.has(requestId)) return current;
            const next = new Set(current);
            next.delete(requestId);
            return next;
          });
          continue;
        }

        void invoke("dismiss_admin_access_request", { requestId })
          .then(() => {
            forgetPendingAccessRequestDismissal(requestId);
            setPendingDismissedLeadIds((current) => {
              if (!current.has(requestId)) return current;
              const next = new Set(current);
              next.delete(requestId);
              return next;
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.adminAnalytics.accessRequests(),
            });
          })
          .catch(() => {
            // The authenticated delete endpoint may not be deployed yet.
            // Keep this ID marked as filtered and retry on the next lead refresh.
          });
      }

      return requests;
    },
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const {
    data: websiteAnalytics,
    isLoading: websiteAnalyticsLoading,
    isFetching: websiteAnalyticsFetching,
    error: websiteAnalyticsError,
  } = useQuery({
    queryKey: queryKeys.adminAnalytics.website(websiteDays),
    queryFn: () =>
      invoke<WebsiteAnalyticsReport>("get_admin_website_analytics", {
        days: websiteDays,
      }),
    enabled: activeTab === "traffic",
    placeholderData: keepPreviousData,
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: errorStats, isLoading: errorStatsLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.errors(),
    queryFn: () => invoke<ErrorStats>("get_admin_error_stats"),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: perfStats, isLoading: perfStatsLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.performance(),
    queryFn: () => invoke<PerformanceStats>("get_admin_performance_stats"),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: healthStatus, isLoading: healthStatusLoading } = useQuery({
    queryKey: queryKeys.adminAnalytics.health(),
    queryFn: () => invoke<HealthStatus>("get_admin_health_detailed"),
    refetchInterval: AUTO_REFRESH_INTERVAL,
  });

  const { data: syncServerUrl } = useQuery({
    queryKey: ["syncServerUrl"],
    queryFn: () => invoke<string>("get_sync_server_url"),
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const apiEnvironment = useMemo<ApiEnvironment>(() => {
    const url = (syncServerUrl || "").toLowerCase();
    if (!url) return "custom";
    if (url.includes("staging")) return "staging";
    if (url.includes("localhost") || url.includes("127.0.0.1")) return "dev";
    if (url.includes("production") || url.includes("prod")) return "prod";
    return "custom";
  }, [syncServerUrl]);

  // Bug reports computed values
  const filteredBugs = useMemo(() => {
    if (bugFilterStatus === "all") return bugs;
    return bugs.filter((bug) => bug.status === bugFilterStatus);
  }, [bugs, bugFilterStatus]);

  const bugCounts = useMemo(() => {
    return {
      all: bugs.length,
      open: bugs.filter((b) => b.status === "open").length,
      in_progress: bugs.filter((b) => b.status === "in_progress").length,
      resolved: bugs.filter((b) => b.status === "resolved").length,
    };
  }, [bugs]);

  // Bug reports functions
  const loadBugs = useCallback(async () => {
    try {
      setBugsLoading(true);
      const result = await invoke<BugReport[]>("list_bug_reports", { status: null });
      setBugs(result || []);
    } catch (error) {
      console.error("Failed to load bug reports", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      toastError(`Failed to load bug reports: ${errorMessage}`);
    } finally {
      setBugsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === "bugs") {
      void loadBugs();
    }
  }, [activeTab, loadBugs]);

  const handleBugStatusUpdate = async (bugId: number, status: string) => {
    try {
      setBugUpdatingId(bugId);
      const message = await invoke<string>("update_bug_status", { bugId, status });
      toast.success(message || "Status updated");
      await loadBugs();
    } catch (error) {
      console.error("Failed to update bug status", error);
      toastError("Failed to update bug status");
    } finally {
      setBugUpdatingId(null);
    }
  };

  const formatBugDate = (timestamp: number) => {
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  };

  // User management functions
  const refreshUsers = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.users() });
  }, [queryClient]);

  const filteredUsers = useMemo(() => {
    if (!users?.users) return [];
    let rows: UserInfo[];
    switch (userFilter) {
      case "beta": rows = users.users.filter((u) => u.access_source === "beta"); break;
      case "trial": rows = users.users.filter(
        (u) => u.access_source === "trial" ||
          (u.access_source === "paid" && u.access_status === "trialing"),
      ); break;
      case "paid": rows = users.users.filter(
        (u) => u.access_source === "paid" && u.access_status === "active",
      ); break;
      case "blocked": rows = users.users.filter((u) => u.blocked); break;
      default: rows = users.users;
    }

    const matchingRows = rows.filter((user) => matchesAdminUserSearch(user, userSearch));
    return sortAdminUsers(matchingRows, userSort.key, userSort.direction);
  }, [users, userFilter, userSearch, userSort]);

  const handleUserSort = useCallback((key: AdminUserSortKey) => {
    setUserSort((current) => ({
      key,
      direction:
        current.key === key
          ? current.direction === "asc" ? "desc" : "asc"
          : DEFAULT_USER_SORT_DIRECTIONS[key],
    }));
  }, []);

  const userCounts = useMemo(() => {
    if (!users?.users) return { all: 0, beta: 0, trial: 0, paid: 0, blocked: 0 };
    return {
      all: users.users.length,
      beta: users.users.filter((u) => u.access_source === "beta").length,
      trial: users.users.filter(
        (u) => u.access_source === "trial" ||
          (u.access_source === "paid" && u.access_status === "trialing"),
      ).length,
      paid: users.users.filter(
        (u) => u.access_source === "paid" && u.access_status === "active",
      ).length,
      blocked: users.users.filter((u) => u.blocked).length,
    };
  }, [users]);

  const workspaceSummary = useMemo(() => {
    const rows = workspaces?.workspaces || [];
    const now = Math.floor(Date.now() / 1000);
    const activeRows = rows.filter((workspace) => !workspace.deleted_at);
    return {
      total: activeRows.length,
      members: activeRows.reduce((sum, workspace) => sum + workspace.member_count, 0),
      accounts: activeRows.reduce((sum, workspace) => sum + workspace.account_count, 0),
      sessions: activeRows.reduce((sum, workspace) => sum + workspace.session_count, 0),
      sessions30d: activeRows.reduce((sum, workspace) => sum + workspace.sessions_last_30_days, 0),
      pipeline: activeRows.reduce((sum, workspace) => sum + workspace.pipeline_value, 0),
      active: activeRows.filter((workspace) => now - workspace.last_activity_at <= 30 * 24 * 60 * 60).length,
      dormant: activeRows.filter((workspace) => now - workspace.last_activity_at > 30 * 24 * 60 * 60).length,
      archived: rows.filter((workspace) => !!workspace.deleted_at).length,
    };
  }, [workspaces]);

  const filteredWorkspaces = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    const query = workspaceSearch.trim().toLowerCase();
    const rows = (workspaces?.workspaces || []).filter((workspace) => {
      const isArchived = !!workspace.deleted_at;
      const isActive = !isArchived && now - workspace.last_activity_at <= 30 * 24 * 60 * 60;

      if (workspaceFilter === "active" && !isActive) return false;
      if (workspaceFilter === "dormant" && (isArchived || isActive)) return false;
      if (workspaceFilter === "archived" && !isArchived) return false;
      if (!query) return true;

      return [
        workspace.name,
        workspace.slug,
        workspace.workspace_id,
        workspace.owner_email,
        workspace.org_name,
        workspace.org_id,
        ...workspace.domains,
      ].some((value) => value?.toLowerCase().includes(query));
    });

    return rows.sort((a, b) => {
      switch (workspaceSort) {
        case "sessions": return b.session_count - a.session_count;
        case "accounts": return b.account_count - a.account_count;
        case "members": return b.member_count - a.member_count;
        case "pipeline": return b.pipeline_value - a.pipeline_value;
        case "name": return a.name.localeCompare(b.name);
        default: return b.last_activity_at - a.last_activity_at;
      }
    });
  }, [workspaceFilter, workspaceSearch, workspaceSort, workspaces]);

  const normalizedRecentEvents = useMemo(() => {
    return (recent || []).map((ev, index) => normalizeAnalyticsEvent(ev, index));
  }, [recent]);

  const recentEventCounts = useMemo(() => {
    const counts: Record<EventFilter, number> = {
      all: normalizedRecentEvents.length,
      onboarding: 0,
      errors: 0,
      performance: 0,
    };

    for (const ev of normalizedRecentEvents) {
      if (ONBOARDING_EVENT_TYPES.has(ev.event_type)) {
        counts.onboarding += 1;
      }
      if (ev.event_type === "error" || ev.event_type === "panic") {
        counts.errors += 1;
      }
      if (ev.event_type === "warning") {
        counts.errors += 1;
      }
      if (ev.event_type === "performance") {
        counts.performance += 1;
      }
    }

    return counts;
  }, [normalizedRecentEvents]);

  const onboardingRiskCounts = useMemo(() => {
    const allUsers = users?.users || [];
    const now = Math.floor(Date.now() / 1000);
    const neverLoggedIn = allUsers.filter((u) => u.access_source === "beta" && !u.last_login_at).length;
    const inactiveSevenDays = allUsers.filter((u) => u.access_source === "beta" && !!u.last_login_at && now - u.last_login_at > 7 * 24 * 60 * 60).length;
    return { neverLoggedIn, inactiveSevenDays };
  }, [users]);

  const filteredRecentEvents = useMemo(() => {
    const query = eventSearch.trim().toLowerCase();

    return normalizedRecentEvents.filter((ev) => {
      if (eventFilter === "onboarding" && !ONBOARDING_EVENT_TYPES.has(ev.event_type)) {
        return false;
      }
      if (eventFilter === "errors" && ev.event_type !== "error" && ev.event_type !== "panic" && ev.event_type !== "warning") {
        return false;
      }
      if (eventFilter === "performance" && ev.event_type !== "performance") {
        return false;
      }

      if (!query) {
        return true;
      }

      const summary = getEventSummary(ev.event_type, ev.event_data).toLowerCase();
      const payload = ev.event_data ? JSON.stringify(ev.event_data).toLowerCase() : "";
      const userEmail = (getAnalyticsEventUserEmail(ev) || "").toLowerCase();
      return (
        ev.event_type.toLowerCase().includes(query) ||
        ev.version.toLowerCase().includes(query) ||
        summary.includes(query) ||
        userEmail.includes(query) ||
        payload.includes(query)
      );
    });
  }, [eventFilter, eventSearch, normalizedRecentEvents]);

  const recentAlerts = useMemo(() => {
    if (!errorStats) return [];
    return [...(errorStats.recent_errors || []), ...(errorStats.recent_warnings || [])]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 80);
  }, [errorStats]);

  const normalizedRecentAlerts = useMemo(() => {
    return recentAlerts.map((ev, index) => normalizeAnalyticsEvent(ev, index));
  }, [recentAlerts]);

  const recentAlertCounts = useMemo(() => {
    const counts: Record<AlertFilter, number> = {
      all: normalizedRecentAlerts.length,
      errors: 0,
      warnings: 0,
    };

    for (const ev of normalizedRecentAlerts) {
      if (ev.event_type === "error" || ev.event_type === "panic") {
        counts.errors += 1;
      }
      if (ev.event_type === "warning") {
        counts.warnings += 1;
      }
    }

    return counts;
  }, [normalizedRecentAlerts]);

  const filteredRecentAlerts = useMemo(() => {
    const query = alertSearch.trim().toLowerCase();

    return normalizedRecentAlerts.filter((ev) => {
      if (alertFilter === "errors" && ev.event_type !== "error" && ev.event_type !== "panic") {
        return false;
      }
      if (alertFilter === "warnings" && ev.event_type !== "warning") {
        return false;
      }

      if (!query) {
        return true;
      }

      const summary = getEventSummary(ev.event_type, ev.event_data).toLowerCase();
      const payload = ev.event_data ? JSON.stringify(ev.event_data).toLowerCase() : "";
      return (
        ev.event_type.toLowerCase().includes(query) ||
        ev.version.toLowerCase().includes(query) ||
        summary.includes(query) ||
        payload.includes(query)
      );
    });
  }, [alertFilter, alertSearch, normalizedRecentAlerts]);

  const handleInviteFromForm = () => {
    if (!inviteEmail.trim()) {
      toast.warning("Please enter an email address");
      return;
    }
    openInviteModal(inviteEmail.trim());
    setInviteEmail("");
  };

  const handleAddUserWithoutInvite = async (email: string, options?: { clearInput?: boolean }) => {
    const normalized = email.trim();
    if (!normalized) {
      toast.warning("Please enter an email address");
      return;
    }

    try {
      setIsAddingUserDirectly(true);
      const expiresAt = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60;
      await invoke("grant_beta_access", {
        email: normalized,
        expiresAt,
      });

      toast.success(`Added ${normalized} to the beta program`);
      if (options?.clearInput) {
        setInviteEmail("");
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.users() });
      queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.accessRequests() });
    } catch (error) {
      console.error("Failed to add user without invite:", error);
      toastError("Failed to add user to beta program");
    } finally {
      setIsAddingUserDirectly(false);
    }
  };

  const handleDismissAccessRequest = useCallback(
    async (requestId: string) => {
      try {
        await invoke("dismiss_admin_access_request", { requestId });
        forgetPendingAccessRequestDismissal(requestId);
        setPendingDismissedLeadIds((current) => {
          if (!current.has(requestId)) return current;
          const next = new Set(current);
          next.delete(requestId);
          return next;
        });
        queryClient.setQueryData<AccessRequestLead[]>(
          queryKeys.adminAnalytics.accessRequests(),
          (current) => current?.filter((request) => request.id !== requestId),
        );
      } catch (error) {
        if (!isUnavailableDismissEndpoint(error)) throw error;
        rememberPendingAccessRequestDismissal(requestId);
        setPendingDismissedLeadIds((current) => {
          if (current.has(requestId)) return current;
          const next = new Set(current);
          next.add(requestId);
          return next;
        });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.adminAnalytics.accessRequests(),
      });
    },
    [queryClient],
  );

  const handleRevokeAccess = async (email: string) => {
    try {
      setUserActionInProgress(email);
      await invoke("revoke_beta_access", { email });
      toast.success(`Revoked beta access from ${email}`);
      refreshUsers();
    } catch (error) {
      console.error("Failed to revoke beta access:", error);
      toastError("Failed to revoke beta access");
    } finally {
      setUserActionInProgress(null);
    }
  };

  const handleBlockUser = async (email: string) => {
    try {
      setUserActionInProgress(email);
      await invoke("block_user", { email });
      toast.success(`Blocked ${email}`);
      refreshUsers();
    } catch (error) {
      console.error("Failed to block user:", error);
      toastError("Failed to block user");
    } finally {
      setUserActionInProgress(null);
    }
  };

  const handleUnblockUser = async (email: string) => {
    try {
      setUserActionInProgress(email);
      await invoke("unblock_user", { email });
      toast.success(`Unblocked ${email}`);
      refreshUsers();
    } catch (error) {
      console.error("Failed to unblock user:", error);
      toastError("Failed to unblock user");
    } finally {
      setUserActionInProgress(null);
    }
  };

  const formatExpiration = (expiresAt: number | null) => {
    if (!expiresAt) return "Never";
    const now = Date.now() / 1000;
    if (expiresAt < now) return "Expired";
    const daysLeft = Math.ceil((expiresAt - now) / (24 * 60 * 60));
    return `${daysLeft}d`;
  };

  const isLoading = statsLoading || dailyLoading || recentLoading || usersLoading || workspacesLoading || accessRequestsLoading || healthStatusLoading || (activeTab === "traffic" && websiteAnalyticsLoading);
  const isFetching = queryClient.isFetching({ queryKey: queryKeys.adminAnalytics.all }) > 0;
  const lastUpdated = stats ? new Date() : null;

  const handleRefresh = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.all });
  };

  const handleCopyEmail = async (email: string) => {
    try {
      await navigator.clipboard.writeText(email);
      toast.success(`Copied ${email}`);
    } catch {
      toastError("Failed to copy email");
    }
  };

  const handleCopyAlert = async (alert: AnalyticsEvent) => {
    try {
      await writeClipboardText(formatAlertForClipboard(alert));
      toast.success("Alert JSON copied");
    } catch {
      toastError("Failed to copy alert");
    }
  };

  const openInviteModal = (email: string) => {
    setInviteModal({
      isOpen: true,
      email,
      customMessage: "",
      customSubject: "",
      isSending: false,
    });
  };

  const closeInviteModal = () => {
    setInviteModal(prev => ({ ...prev, isOpen: false }));
  };

  const handleSendBetaInvite = async () => {
    try {
      setInviteModal(prev => ({ ...prev, isSending: true }));
      const message = await invoke<string>("send_beta_invite", {
        email: inviteModal.email,
        expiresInDays: 90, // 90 days of beta access
        customMessage: inviteModal.customMessage || null,
        customSubject: inviteModal.customSubject || null,
      });

      toast.success(message);
      closeInviteModal();
      queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.users() });
      queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.accessRequests() });
    } catch (error) {
      console.error("Failed to send beta invite:", error);
      toastError(error instanceof Error ? error.message : "Failed to send beta invite");
      setInviteModal(prev => ({ ...prev, isSending: false }));
    }
  };

  if (activeTab !== "traffic" && isLoading && !stats) {
    return (
      <div className="analytics-loading-container">
        <div className="analytics-loader">
          <div className="loader-bar" />
          <div className="loader-bar" />
          <div className="loader-bar" />
          <div className="loader-bar" />
        </div>
        <div className="analytics-loading-content">
          <span className="analytics-loading-title">Analytics</span>
          <span className="analytics-loading-subtitle">Loading data...</span>
        </div>
      </div>
    );
  }

  if (statsError) {
    return (
      <div className="analytics-error-container">
        <div className="analytics-error-icon">!</div>
        <p className="analytics-error-text">Failed to load analytics</p>
        <button className="analytics-retry-button" onClick={handleRefresh}>
          Try again
        </button>
      </div>
    );
  }

  if (!stats) {
    return (
      <div className="analytics-empty-container">
        <p>No analytics data available</p>
      </div>
    );
  }

  return (
    <div className="analytics-dashboard">
      <div className="analytics-breadcrumb-bar">
        <div className="analytics-breadcrumb">
          <span className="analytics-breadcrumb__label">Admin</span>
          <span className="analytics-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          <div className="analytics-tabs">
            <button
              className={`analytics-tab ${activeTab === "overview" ? "active" : ""}`}
              onClick={() => setActiveTab("overview")}
            >
              Overview
            </button>
            <button
              className={`analytics-tab ${activeTab === "traffic" ? "active" : ""}`}
              onClick={() => setActiveTab("traffic")}
            >
              Traffic
            </button>
            <button
              className={`analytics-tab ${activeTab === "workspaces" ? "active" : ""}`}
              onClick={() => setActiveTab("workspaces")}
            >
              Workspaces
              {workspaces && <span className="tab-count">{workspaces.total_count}</span>}
            </button>
            <button
              className={`analytics-tab ${activeTab === "events" ? "active" : ""}`}
              onClick={() => setActiveTab("events")}
            >
              Events
              {recent && <span className="tab-count">{recent.length}</span>}
            </button>
            <button
              className={`analytics-tab ${activeTab === "users" ? "active" : ""}`}
              onClick={() => setActiveTab("users")}
            >
              Users
              {users && <span className="tab-count">{users.total_count}</span>}
            </button>
            <button
              className={`analytics-tab ${activeTab === "leads" ? "active" : ""}`}
              onClick={() => setActiveTab("leads")}
            >
              Leads
              {accessRequests && accessRequests.length > 0 && (
                <span className="tab-count highlight">{accessRequests.length}</span>
              )}
            </button>
            <button
              className={`analytics-tab ${activeTab === "bugs" ? "active" : ""}`}
              onClick={() => setActiveTab("bugs")}
            >
              Bugs
              {bugs.length > 0 && (
                <span className="tab-count">{bugCounts.open || bugs.length}</span>
              )}
            </button>
            <button
              className={`analytics-tab ${activeTab === "monitoring" ? "active" : ""}`}
              onClick={() => setActiveTab("monitoring")}
            >
              Monitoring
              {errorStats && (errorStats.errors_last_hour + errorStats.warnings_last_hour) > 0 && (
                <span className="tab-count highlight">{errorStats.errors_last_hour + errorStats.warnings_last_hour}</span>
              )}
            </button>
          </div>
        </div>
        <HeaderActionRow className="analytics-breadcrumb__actions">
          {lastUpdated && (
            <span className="last-updated">
              {lastUpdated.toLocaleTimeString()}
            </span>
          )}
          <HeaderActionButton
            label="Refresh data"
            icon={
              <LuRefreshCw
                className={`refresh-icon ${isFetching ? "spinning" : ""}`}
              />
            }
            onClick={handleRefresh}
            disabled={isFetching}
          />
        </HeaderActionRow>
      </div>

      <div className="analytics-content">
        {activeTab === "overview" && (
          <>
            {/* System Health Status */}
            {healthStatus && (
              <div className="system-health-banner">
                <div className="health-status-header">
                  <div className="health-title">
                    <span className={`health-indicator ${healthStatus.database === "connected" ? "healthy" : "warning"}`} />
                    <h3>System Status</h3>
                  </div>
                  <span className={`health-badge ${healthStatus.database === "connected" ? "healthy" : "warning"}`}>
                    {healthStatus.database === "connected" ? "Healthy" : "Degraded"}
                  </span>
                </div>
                <div className="health-details">
                  <div className="health-detail-item">
                    <span className="detail-label">Database</span>
                    <span className={`detail-value ${healthStatus.database === "connected" ? "connected" : ""}`}>
                      {healthStatus.database === "connected" ? "✓ Connected" : "⚠ " + healthStatus.database}
                    </span>
                  </div>
                  <div className="health-detail-item">
                    <span className="detail-label">Version</span>
                    <span className="detail-value detail-value--with-badge">
                      {healthStatus.version}
                      <span className={`server-env-badge server-env-badge--${apiEnvironment}`}>
                        {apiEnvironment}
                      </span>
                    </span>
                  </div>
                  <div className="health-detail-item">
                    <span className="detail-label">Total Users</span>
                    <span className="detail-value">{healthStatus.total_users}</span>
                  </div>
                  <div className="health-detail-item">
                    <span className="detail-label">Daily Active Users</span>
                    <span className="detail-value">{healthStatus.daily_active_users}</span>
                  </div>
                  <div className="health-detail-item">
                    <span className="detail-label">Errors (1h)</span>
                    <span className={`detail-value ${healthStatus.errors_last_hour > 0 ? "warning" : "healthy"}`}>
                      {healthStatus.errors_last_hour}
                    </span>
                  </div>
                </div>
              </div>
            )}

            <div className="overview-layout">
              <div className="overview-row overview-metrics-row">
                <div className="analytics-metrics">
                  <div className="metric-card">
                    <div className="metric-label">Total Events</div>
                    <div className="metric-value">{stats.total_events}</div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Events Today</div>
                    <div className="metric-value">{stats.events_today}</div>
                  </div>
                </div>
              </div>

              <div className="overview-row overview-panels-row">
                <div className="overview-panel">
                  <div className="overview-panel-header">
                    <h3>Event Breakdown</h3>
                  </div>
                  <AdminTable
                    label="Event Breakdown"
                    headings={["Event Type", "Count"]}
                    className="admin-report-table"
                    emptyState={stats.event_breakdown === null ? "Event breakdown unavailable" : undefined}
                  >
                    {stats.event_breakdown?.map((e) => (
                      <tr key={e.event_type}>
                        <td>{e.event_type}</td>
                        <td>{e.count}</td>
                      </tr>
                    ))}
                  </AdminTable>
                </div>

                <div className="overview-panel">
                  <div className="overview-panel-header">
                    <h3>Last 30 Days</h3>
                  </div>
                  <AdminTable label="Last 30 Days" headings={["Date", "Events"]} className="admin-report-table">
                    {(daily || []).map((d) => (
                      <tr key={d.date}>
                        <td>{d.date}</td>
                        <td>{d.event_count}</td>
                      </tr>
                    ))}
                  </AdminTable>
                </div>
              </div>

            </div>
          </>
        )}

        {activeTab === "traffic" && (
          <WebsiteTrafficPanel
            report={websiteAnalytics}
            loading={websiteAnalyticsLoading}
            updating={websiteAnalyticsFetching}
            error={websiteAnalyticsError}
            days={websiteDays}
            onDaysChange={setWebsiteDays}
          />
        )}

        {activeTab === "events" && (
          <div className="analytics-section analytics-section-full">
            <div className="section-header">
              <h3>Recent Events</h3>
              <span className="section-count">{filteredRecentEvents.length} shown</span>
            </div>

            <div className="analytics-metrics events-insights-row">
              <div className="metric-card metric-card-small">
                <div className="metric-label">Onboarding Events (Recent)</div>
                <div className="metric-value">{recentEventCounts.onboarding}</div>
              </div>
              <div className="metric-card metric-card-small">
                <div className="metric-label">Never Logged In (Beta)</div>
                <div className="metric-value">{onboardingRiskCounts.neverLoggedIn}</div>
              </div>
              <div className="metric-card metric-card-small">
                <div className="metric-label">Inactive 7d (Beta)</div>
                <div className="metric-value">{onboardingRiskCounts.inactiveSevenDays}</div>
              </div>
            </div>

            <div className="events-toolbar">
              <div className="events-filter-chips">
                {([
                  ["onboarding", "Onboarding"],
                  ["all", "All"],
                  ["errors", "Errors"],
                  ["performance", "Performance"],
                ] as Array<[EventFilter, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    className={`events-chip ${eventFilter === value ? "active" : ""}`}
                    onClick={() => setEventFilter(value)}
                  >
                    {label}
                    <span className="events-chip-count">{recentEventCounts[value]}</span>
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={eventSearch}
                onChange={(e) => setEventSearch(e.target.value)}
                placeholder="Filter by type, version, payload..."
                className="events-search-input"
              />
            </div>

            <AdminTable
              label="Recent Events"
              className="admin-table-fill admin-events"
              headings={["Time", "Type", "Email", "Version"]}
              emptyState={!filteredRecentEvents.length && "No events match this filter"}
            >
              {filteredRecentEvents.map((ev) => {
                const isExpanded = expandedEventId === ev.id;
                const toggleDetails = () => setExpandedEventId((current) => current === ev.id ? null : ev.id);
                const userEmail = getAnalyticsEventUserEmail(ev);
                return (
                  <Fragment key={ev.id}>
                    <tr className={`event-row ${isExpanded ? "expanded" : ""}`} onClick={toggleDetails}>
                      <td>
                        <button
                          type="button"
                          className="event-details-toggle"
                          aria-expanded={isExpanded}
                          aria-label={`${isExpanded ? "Collapse" : "Expand"} ${ev.event_type} details`}
                        >
                          <span aria-hidden="true">{isExpanded ? "▾" : "▸"}</span>
                          {new Date(ev.timestamp * 1000).toLocaleString()}
                        </button>
                      </td>
                      <td>{ev.event_type}</td>
                      <td>
                        {userEmail ? (
                          <button
                            type="button"
                            className="event-user-email-copyable"
                            aria-label={`Copy ${userEmail}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleCopyEmail(userEmail);
                            }}
                          >
                            {userEmail}
                          </button>
                        ) : <span className="event-user-email-muted">unknown user</span>}
                      </td>
                      <td>{ev.version || "-"}</td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={4} className="event-expanded-panel">
                          <div className="event-expanded-block">
                            <div className="event-expanded-title">Event Summary</div>
                            <div className="event-expanded-summary">{getEventSummary(ev.event_type, ev.event_data)}</div>
                          </div>
                          <div className="event-expanded-title">Event Payload</div>
                          <pre>{ev.event_data ? JSON.stringify(ev.event_data, null, 2) : "No payload"}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </AdminTable>
          </div>
        )}

        {activeTab === "workspaces" && (
          <div className="analytics-section analytics-section-full workspaces-panel">
            {workspacesError && (
              <div className="workspaces-error" role="alert">
                <div>
                  <strong>Workspace metrics couldn’t be loaded.</strong>
                  <span>Check the admin service connection and try again.</span>
                </div>
                <button onClick={() => queryClient.invalidateQueries({ queryKey: queryKeys.adminAnalytics.workspaces() })}>
                  Retry
                </button>
              </div>
            )}
            <div className="workspaces-hero">
              <div>
                <h2>Workspace intelligence</h2>
                <p>Track adoption, customer activity, and commercial coverage across every workspace.</p>
              </div>
              <div className="workspaces-health">
                <span className="workspaces-health-dot" />
                {workspaceSummary.active} active in the last 30 days
              </div>
            </div>

            <div className="workspace-metrics">
              <div className="workspace-metric-primary">
                <span>Active workspaces</span>
                <strong>{workspaceSummary.total}</strong>
                <small>{workspaceSummary.active} recently active</small>
              </div>
              <div className="workspace-metric">
                <span>Members</span>
                <strong>{workspaceSummary.members.toLocaleString()}</strong>
              </div>
              <div className="workspace-metric">
                <span>Accounts</span>
                <strong>{workspaceSummary.accounts.toLocaleString()}</strong>
              </div>
              <div className="workspace-metric">
                <span>Sessions · 30d</span>
                <strong>{workspaceSummary.sessions30d.toLocaleString()}</strong>
              </div>
              <div className="workspace-metric">
                <span>Tracked pipeline</span>
                <strong>{new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(workspaceSummary.pipeline)}</strong>
              </div>
            </div>

            <div className="workspaces-toolbar">
              <div className="workspace-search-wrap">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
                <input
                  type="search"
                  value={workspaceSearch}
                  onChange={(event) => setWorkspaceSearch(event.target.value)}
                  placeholder="Search workspace, domain, owner, or organization"
                  aria-label="Search workspaces"
                />
                {workspaceSearch && (
                  <button onClick={() => setWorkspaceSearch("")} aria-label="Clear workspace search">
                    <CloseIcon width={12} height={12} />
                  </button>
                )}
              </div>
              <div className="workspace-filter-group" aria-label="Filter workspaces">
                {(["all", "active", "dormant", "archived"] as const).map((filter) => (
                  <button
                    key={filter}
                    className={workspaceFilter === filter ? "active" : ""}
                    onClick={() => setWorkspaceFilter(filter)}
                  >
                    {filter.charAt(0).toUpperCase() + filter.slice(1)}
                    <span>
                      {filter === "all" ? (workspaces?.total_count ?? 0) : workspaceSummary[filter]}
                    </span>
                  </button>
                ))}
              </div>
              <label className="workspace-sort">
                <span>Sort</span>
                <select value={workspaceSort} onChange={(event) => setWorkspaceSort(event.target.value as WorkspaceSort)}>
                  <option value="activity">Recent activity</option>
                  <option value="sessions">Most sessions</option>
                  <option value="accounts">Most accounts</option>
                  <option value="members">Most members</option>
                  <option value="pipeline">Highest pipeline</option>
                  <option value="name">Workspace name</option>
                </select>
              </label>
            </div>

            <AdminTable
              label="Workspaces"
              className="admin-table-fill admin-workspaces"
              headings={<>
                <th scope="col">Workspace</th>
                <th scope="col">Domain / owner</th>
                <th scope="col" className="numeric">Members</th>
                <th scope="col" className="numeric">Accounts</th>
                <th scope="col" className="numeric">Sessions</th>
                <th scope="col" className="numeric">30d</th>
                <th scope="col" className="numeric">Pipeline</th>
                <th scope="col">Last activity</th>
                <th scope="col">Actions</th>
              </>}
              emptyState={!filteredWorkspaces.length && <>
                <strong>No workspaces found</strong>
                <span>Try a different domain, owner, or activity filter.</span>
              </>}
              footer={<>
                <span>{filteredWorkspaces.length} of {workspaces?.total_count ?? 0} workspaces</span>
                <span>{workspaceSummary.sessions.toLocaleString()} lifetime sessions · {workspaceSummary.dormant} dormant</span>
              </>}
            >
              {filteredWorkspaces.map((workspace) => {
                const fallbackDomain = workspace.owner_email.split("@")[1] || "—";
                const domain = workspace.domains[0] || fallbackDomain;
                const activityDate = new Date(workspace.last_activity_at * 1000);
                const daysSinceActivity = Math.max(0, Math.floor((Date.now() - activityDate.getTime()) / 86_400_000));
                const activityLabel = daysSinceActivity === 0 ? "Today" : daysSinceActivity === 1 ? "Yesterday" : daysSinceActivity < 30 ? `${daysSinceActivity}d ago` : activityDate.toLocaleDateString(undefined, { month: "short", day: "numeric", year: activityDate.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
                return (
                  <tr key={workspace.workspace_id} className={workspace.deleted_at ? "archived" : ""}>
                    <td>
                      <div className="workspace-identity">
                        <AdminWorkspaceLogo
                          name={workspace.name}
                          domain={domain === "—" ? null : domain}
                          logoUrl={workspace.logo_url}
                          logoVersion={`${workspace.workspace_updated_at}-${workspace.logo_url || ""}`}
                        />
                        <div>
                          <div className="workspace-name-row">
                            <strong>{workspace.name}</strong>
                            {workspace.deleted_at && <span className="workspace-status archived">Archived</span>}
                            {!workspace.deleted_at && daysSinceActivity <= 30 && <span className="workspace-status active">Active</span>}
                          </div>
                          <span>{workspace.org_name || workspace.slug || workspace.workspace_id}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="workspace-domain">{domain}</div>
                      <div className="workspace-owner">{workspace.owner_email}</div>
                    </td>
                    <td className="numeric">
                      <button
                        className="workspace-members-button"
                        onClick={() => setViewingWorkspaceUsersId(workspace.workspace_id)}
                        aria-haspopup="dialog"
                        aria-label={`View ${workspace.member_count} users in ${workspace.name}`}
                      >
                        <span>{workspace.member_count.toLocaleString()}</span>
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
                          <path d="m9 18 6-6-6-6" />
                        </svg>
                      </button>
                    </td>
                    <td className="numeric">{workspace.account_count.toLocaleString()}</td>
                    <td className="numeric">
                      <strong>{workspace.session_count.toLocaleString()}</strong>
                    </td>
                    <td className="numeric">
                      <span className={workspace.sessions_last_30_days > 0 ? "workspace-positive" : "workspace-muted"}>
                        {workspace.sessions_last_30_days.toLocaleString()}
                      </span>
                    </td>
                    <td className="numeric">
                      {workspace.pipeline_value > 0
                        ? new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(workspace.pipeline_value)
                        : <span className="workspace-muted">—</span>}
                    </td>
                    <td>
                      <div className="workspace-activity">{activityLabel}</div>
                      <div className="workspace-created">Created {new Date(workspace.created_at * 1000).toLocaleDateString(undefined, { month: "short", year: "numeric" })}</div>
                    </td>
                    <td>
                      <div className="admin-table-actions">
                        <ActionIconButton
                          label={`Configure ${workspace.name} tabs and features`}
                          tooltip="Configure workspace tabs and features"
                          onClick={() => setConfiguringWorkspaceId(workspace.workspace_id)}
                          disabled={Boolean(workspace.deleted_at) || Boolean(openingWorkspaceId) || Boolean(workspaceActionInProgress)}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                            <path d="M4 6h16" />
                            <path d="M4 12h16" />
                            <path d="M4 18h16" />
                            <circle cx="8" cy="6" r="2" fill="currentColor" />
                            <circle cx="16" cy="12" r="2" fill="currentColor" />
                            <circle cx="10" cy="18" r="2" fill="currentColor" />
                          </svg>
                        </ActionIconButton>
                        <ActionIconButton
                          label={workspace.deleted_at ? `${workspace.name} is archived and can’t be opened` : `Open ${workspace.name} read-only as super admin`}
                          tooltip={
                            workspace.deleted_at
                              ? "Archived workspaces can’t be opened"
                              : openingWorkspaceId === workspace.workspace_id
                                ? `Opening ${workspace.name}…`
                                : `Open ${workspace.name} read-only as super admin`
                          }
                          onClick={() => void handleOpenWorkspaceAsAdmin(workspace)}
                          disabled={Boolean(workspace.deleted_at) || Boolean(openingWorkspaceId) || Boolean(workspaceActionInProgress)}
                        >
                          {openingWorkspaceId === workspace.workspace_id ? (
                            <span className="workspace-action-spinner" aria-hidden="true" />
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                              <path d="M14 3h7v7" />
                              <path d="m10 14 11-11" />
                              <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
                            </svg>
                          )}
                        </ActionIconButton>
                        <ActionIconButton
                          label={workspace.deleted_at ? `Restore ${workspace.name}` : `Archive ${workspace.name}`}
                          tone={workspace.deleted_at ? "accent" : "danger"}
                          onClick={() => void handleWorkspaceArchiveState(workspace, !workspace.deleted_at)}
                          disabled={Boolean(openingWorkspaceId) || Boolean(workspaceActionInProgress)}
                        >
                          {workspaceActionInProgress === workspace.workspace_id ? (
                            <span className="workspace-action-spinner" aria-hidden="true" />
                          ) : workspace.deleted_at ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                              <path d="M3 3v5h5" />
                            </svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                              <path d="M4 7h16" />
                              <path d="M5 7l1 13h12l1-13" />
                              <path d="M9 11h6" />
                              <path d="M8 4h8l1 3H7l1-3Z" />
                            </svg>
                          )}
                        </ActionIconButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </AdminTable>
          </div>
        )}

        {activeTab === "leads" && (
          <div className="analytics-section analytics-section-full">
            <LeadCapturePanel
              leads={(accessRequests ?? []).map((request) => ({
                id: request.id,
                email: request.email,
                context: request.how_can_we_help?.trim() || "",
                source: "Website",
                capturedAt: request.created_at * 1000,
                isFiltered: pendingDismissedLeadIds.has(request.id),
              }))}
              filteredCount={(accessRequests ?? []).filter((request) =>
                pendingDismissedLeadIds.has(request.id),
              ).length}
              showFiltered={showFilteredLeads}
              onShowFilteredChange={setShowFilteredLeads}
              isLoading={accessRequestsLoading}
              error={accessRequestsError}
              onInvite={openInviteModal}
              onGrantAccess={(email) => void handleAddUserWithoutInvite(email)}
              onDismiss={handleDismissAccessRequest}
              grantInProgress={isAddingUserDirectly}
            />
          </div>
        )}

        {activeTab === "users" && (
          <div className="analytics-section analytics-section-full users-panel">
            {/* Invite form + filter bar */}
            <div className="users-toolbar">
              <div className="users-filters">
                {(["all", "beta", "trial", "paid", "blocked"] as const).map((f) => (
                  <button
                    key={f}
                    className={`user-filter-btn user-filter-${f} ${userFilter === f ? "active" : ""}`}
                    onClick={() => setUserFilter(f)}
                  >
                    {f === "all" ? "All" : f.charAt(0).toUpperCase() + f.slice(1)}
                    <span className="user-filter-count">{userCounts[f]}</span>
                  </button>
                ))}
              </div>
              <div className="users-invite-form">
                <input
                  ref={inviteInputRef}
                  type="email"
                  placeholder="Email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleInviteFromForm()}
                  className="users-invite-input"
                />
                <button
                  onClick={handleInviteFromForm}
                  disabled={!inviteEmail.trim()}
                  className="users-invite-btn"
                >
                  Invite
                </button>
                <button
                  onClick={() => handleAddUserWithoutInvite(inviteEmail, { clearInput: true })}
                  disabled={!inviteEmail.trim() || isAddingUserDirectly}
                  className="users-add-btn"
                >
                  {isAddingUserDirectly ? "Adding..." : "Add"}
                </button>
              </div>
            </div>

            <div className="users-table-controls">
              <label className="users-search">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  type="search"
                  value={userSearch}
                  onChange={(event) => setUserSearch(event.target.value)}
                  placeholder="Search users"
                  aria-label="Search users by any column"
                />
                {userSearch && (
                  <button
                    type="button"
                    onClick={() => setUserSearch("")}
                    aria-label="Clear user search"
                  >
                    <CloseIcon width={11} height={11} />
                  </button>
                )}
              </label>
              <span className="users-result-count" aria-live="polite">
                {filteredUsers.length} of {userCounts[userFilter]} shown
              </span>
            </div>

            {/* Users table */}
            {users ? (
              <AdminTable
                label="Users"
                className="admin-table-fill admin-users"
                headings={<>
                  {USER_SORT_COLUMNS.map(([sortKey, label]) => (
                    <SortableUserHeader
                      key={sortKey}
                      label={label}
                      sortKey={sortKey}
                      activeKey={userSort.key}
                      direction={userSort.direction}
                      onSort={handleUserSort}
                    />
                  ))}
                  <th scope="col">Actions</th>
                </>}
                emptyState={!filteredUsers.length && <>
                  <strong>No users found</strong>
                  <span>Try a different search or access filter.</span>
                </>}
              >
                {filteredUsers.map((user) => (
                  <tr key={user.id} className={user.blocked ? "row-blocked" : undefined}>
                    <td>
                      <div className="user-email">
                        <span title={user.email}>{user.email}</span>
                        {user.is_super_admin && <span className="badge super-admin">Admin</span>}
                      </div>
                    </td>
                    <td>
                      {hasAdminAccessOverride(user) ? (
                        <span className="user-entitlement-empty">—</span>
                      ) : (
                        <span className={`access-pill ${
                          user.access_source === "trial" ||
                          (user.access_source === "paid" && user.access_status === "trialing")
                            ? "trial"
                            : user.access_source
                        }`}>
                          {getAdminUserAccessLabel(user)}
                        </span>
                      )}
                    </td>
                    <td>
                      {hasAdminAccessOverride(user) ? (
                        <span className="user-entitlement-empty">—</span>
                      ) : (
                        <span className={`user-status ${user.blocked ? "blocked" : user.access_status}`}>
                          {getAdminUserStatusLabel(user)}
                        </span>
                      )}
                    </td>
                    <td className={`user-expiry ${
                      user.access_expires_at && user.access_expires_at < Date.now() / 1000
                        ? "expired"
                        : !user.access_expires_at ? "muted" : ""
                    }`}>
                      {hasAdminAccessOverride(user) ? "—" : formatExpiration(user.access_expires_at)}
                    </td>
                    <td>
                      {user.last_login_at
                        ? new Date(user.last_login_at * 1000).toLocaleDateString()
                        : "Never"}
                    </td>
                    <td>
                      {user.last_desktop_app_version ? (
                        <div
                          className="user-desktop-client"
                          title={user.last_desktop_seen_at
                            ? `Last seen ${new Date(user.last_desktop_seen_at * 1000).toLocaleString()}`
                            : undefined}
                        >
                          <span>v{user.last_desktop_app_version}</span>
                          {user.last_desktop_seen_at && (
                            <small>
                              {new Date(user.last_desktop_seen_at * 1000).toLocaleDateString()}
                            </small>
                          )}
                        </div>
                      ) : (
                        <span className="user-desktop-client-empty">Not seen</span>
                      )}
                    </td>
                    <td>
                      <div className="admin-table-actions">
                        {user.blocked ? (
                          <ActionIconButton
                            label="Unblock user"
                            onClick={() => handleUnblockUser(user.email)}
                            disabled={userActionInProgress === user.email}
                          >
                            <CheckIcon width={13} height={13} />
                          </ActionIconButton>
                        ) : (
                          <>
                            {user.access_source === "beta" && (
                              <ActionIconButton
                                label="Revoke beta access"
                                tone="danger"
                                onClick={() => handleRevokeAccess(user.email)}
                                disabled={userActionInProgress === user.email}
                              >
                                <ResetIcon width={13} height={13} />
                              </ActionIconButton>
                            )}
                            {user.access_source !== "beta" && (
                              <>
                                <ActionIconButton
                                  label="Send invite"
                                  onClick={() => openInviteModal(user.email)}
                                  disabled={userActionInProgress === user.email}
                                >
                                  <SendIcon width={13} height={13} />
                                </ActionIconButton>
                                <ActionIconButton
                                  label="Grant beta access"
                                  onClick={() => handleAddUserWithoutInvite(user.email)}
                                  disabled={isAddingUserDirectly}
                                >
                                  <AddIcon width={13} height={13} />
                                </ActionIconButton>
                              </>
                            )}
                            {!user.is_super_admin && (
                              <ActionIconButton
                                label="Block user"
                                tone="danger"
                                onClick={() => handleBlockUser(user.email)}
                                disabled={userActionInProgress === user.email}
                              >
                                <CloseIcon width={13} height={13} />
                              </ActionIconButton>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </AdminTable>
            ) : (
              <div className="empty-state">
                <p>Loading users...</p>
              </div>
            )}
          </div>
        )}

        {activeTab === "bugs" && (
          <div className="analytics-section analytics-section-full">
            <div className="bug-reports-panel">
              <div className="bug-reports-header">
                <div className="bug-reports-filters">
                  {(["all", "open", "in_progress", "resolved"] as const).map((status) => (
                    <button
                      key={status}
                      className={`bug-filter-btn ${bugFilterStatus === status ? "active" : ""}`}
                      onClick={() => setBugFilterStatus(status)}
                    >
                      {status === "all" ? "All" : status === "in_progress" ? "In Progress" : status.charAt(0).toUpperCase() + status.slice(1)}
                      <span className="bug-filter-count">{bugCounts[status]}</span>
                    </button>
                  ))}
                </div>
                <button className="bug-refresh-btn" onClick={loadBugs} disabled={bugsLoading}>
                  {bugsLoading ? "Loading..." : "Refresh"}
                </button>
              </div>

              {bugsLoading ? (
                <div className="bug-reports-loading">
                  <div className="bug-reports-spinner" />
                  <span>Loading bug reports...</span>
                </div>
              ) : filteredBugs.length === 0 ? (
                <div className="bug-reports-empty">
                  <div className="bug-reports-empty-icon">
                    <BugIcon width={20} height={20} />
                  </div>
                  <span className="bug-reports-empty-text">No bug reports found</span>
                  <span className="bug-reports-empty-hint">
                    {bugFilterStatus === "all" ? "No reports have been submitted yet" : `No ${bugFilterStatus.replace("_", " ")} reports`}
                  </span>
                </div>
              ) : (
                <div className="bug-reports-list">
                  {filteredBugs.map((bug) => (
                    <div key={bug.id} className="bug-report-card">
                      <div className="bug-report-card-header">
                        <div className="bug-report-badges">
                          <span className={`bug-severity-badge ${bug.severity}`}>
                            {bug.severity}
                          </span>
                          <span className={`bug-status-badge ${bug.status}`}>
                            {statusLabels[bug.status] || bug.status}
                          </span>
                        </div>
                        <span className="bug-report-id">#{bug.id}</span>
                      </div>

                      <div className="bug-report-card-body">
                        <div className="bug-report-title">{bug.title}</div>
                        <div className="bug-report-description">{bug.description}</div>
                        {bug.context && (
                          <pre className="bug-report-context">{bug.context}</pre>
                        )}
                        <div className="bug-report-meta">
                          <span className="bug-report-meta-item">
                            <AccountIcon width={12} height={12} />
                            {bug.created_by}
                          </span>
                          <span className="bug-report-meta-item">
                            {formatBugDate(bug.created_at)}
                          </span>
                          {bug.app_version && (
                            <span className="bug-report-meta-item">
                              v{bug.app_version}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="bug-report-card-footer">
                        {bug.status !== "resolved" && (
                          <button
                            className="bug-action-btn resolve"
                            onClick={() => handleBugStatusUpdate(bug.id, "resolved")}
                            disabled={bugUpdatingId === bug.id}
                          >
                            <CheckIcon width={12} height={12} /> Resolve
                          </button>
                        )}
                        {bug.status !== "in_progress" && (
                          <button
                            className="bug-action-btn progress"
                            onClick={() => handleBugStatusUpdate(bug.id, "in_progress")}
                            disabled={bugUpdatingId === bug.id}
                          >
                            In Progress
                          </button>
                        )}
                        {bug.status !== "open" && (
                          <button
                            className="bug-action-btn reopen"
                            onClick={() => handleBugStatusUpdate(bug.id, "open")}
                            disabled={bugUpdatingId === bug.id}
                          >
                            Reopen
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "monitoring" && (
          <div className="analytics-section analytics-section-full">
            <div className="overview-layout monitoring-layout">
              <div className="overview-panel">
                <div className="overview-panel-header">
                  <h3>Error Monitoring</h3>
                </div>
                {errorStats && (
                  <div className="analytics-metrics overview-error-metrics">
                    <div className={`metric-card metric-card-small ${errorStats.errors_last_hour > 0 ? "metric-error" : ""}`}>
                      <div className="metric-label">Errors (Last Hour)</div>
                      <div className="metric-value">{errorStats.errors_last_hour}</div>
                    </div>
                    <div className={`metric-card metric-card-small ${errorStats.warnings_last_hour > 0 ? "metric-warning" : ""}`}>
                      <div className="metric-label">Warnings (Last Hour)</div>
                      <div className="metric-value">{errorStats.warnings_last_hour}</div>
                    </div>
                    <div className="metric-card metric-card-small">
                      <div className="metric-label">Errors Today</div>
                      <div className="metric-value">{errorStats.errors_today}</div>
                    </div>
                    <div className="metric-card metric-card-small">
                      <div className="metric-label">Warnings Today</div>
                      <div className="metric-value">{errorStats.warnings_today}</div>
                    </div>
                    <div className="metric-card metric-card-small">
                      <div className="metric-label">Error Types (24h)</div>
                      <div className="metric-value">{errorStats.error_breakdown.length}</div>
                    </div>
                    <div className="metric-card metric-card-small">
                      <div className="metric-label">Warning Types (24h)</div>
                      <div className="metric-value">{errorStats.warning_breakdown.length}</div>
                    </div>
                  </div>
                )}
              </div>

              {errorStats && (errorStats.error_breakdown.length > 0 || errorStats.warning_breakdown.length > 0 || recentAlerts.length > 0) && (
                <div className="overview-row overview-panels-row">
                  {errorStats.error_breakdown.length > 0 && (
                    <div className="overview-panel">
                      <div className="overview-panel-header">
                        <h3>Error Breakdown (Last 24 Hours)</h3>
                      </div>
                      <AdminTable label="Error Breakdown" headings={["Error Type", "Count"]} className="admin-report-table">
                        {errorStats.error_breakdown.map((e) => (
                          <tr key={e.error_type}>
                            <td>{e.error_type}</td>
                            <td>{e.count}</td>
                          </tr>
                        ))}
                      </AdminTable>
                    </div>
                  )}

                  {errorStats.warning_breakdown.length > 0 && (
                    <div className="overview-panel">
                      <div className="overview-panel-header">
                        <h3>Warning Breakdown (Last 24 Hours)</h3>
                      </div>
                      <AdminTable label="Warning Breakdown" headings={["Warning Type", "Count"]} className="admin-report-table">
                        {errorStats.warning_breakdown.map((w) => (
                          <tr key={w.warning_type}>
                            <td>{w.warning_type}</td>
                            <td>{w.count}</td>
                          </tr>
                        ))}
                      </AdminTable>
                    </div>
                  )}

                  {recentAlerts.length > 0 && (
                    <div className="overview-panel">
                      <div className="overview-panel-header">
                        <h3>Recent Alerts</h3>
                        <span className="section-count">{filteredRecentAlerts.length} shown</span>
                      </div>
                      <div className="events-toolbar">
                        <div className="events-filter-chips">
                          {([
                            ["all", "All"],
                            ["errors", "Errors"],
                            ["warnings", "Warnings"],
                          ] as Array<[AlertFilter, string]>).map(([value, label]) => (
                            <button
                              key={value}
                              className={`events-chip ${alertFilter === value ? "active" : ""}`}
                              onClick={() => setAlertFilter(value)}
                            >
                              {label}
                              <span className="events-chip-count">{recentAlertCounts[value]}</span>
                            </button>
                          ))}
                        </div>
                        <input
                          type="text"
                          value={alertSearch}
                          onChange={(e) => setAlertSearch(e.target.value)}
                          placeholder="Search type, message, context..."
                          className="events-search-input"
                        />
                      </div>
                      <div className="error-events-list">
                        {filteredRecentAlerts.map((err) => {
                          const alertMeta = extractAlertMetadata(err.event_data);
                          const errorType =
                            isJsonObject(err.event_data) && typeof err.event_data.error_type === "string"
                              ? err.event_data.error_type
                              : undefined;
                          const warningType =
                            isJsonObject(err.event_data) && typeof err.event_data.warning_type === "string"
                              ? err.event_data.warning_type
                              : undefined;
                          return (
                            <div key={err.id} className="error-event-card">
                              <div className="error-event-header">
                                <span className={`error-type-badge ${err.event_type}`}>
                                  {err.event_type.toUpperCase()}
                                </span>
                                <div className="error-event-header-actions">
                                  <span className="error-event-time">
                                    {new Date(err.timestamp * 1000).toLocaleString()}
                                  </span>
                                  <button
                                    type="button"
                                    className="error-copy-button"
                                    onClick={() => void handleCopyAlert(err)}
                                    aria-label="Copy structured alert content"
                                    title="Copy structured alert content as JSON"
                                  >
                                    <CopyIcon width={13} height={13} />
                                    <span>Copy JSON</span>
                                  </button>
                                </div>
                              </div>
                              <div className="error-event-body">
                                {errorType ? (
                                  <div className="error-detail">
                                    <strong>Type:</strong> {errorType}
                                  </div>
                                ) : null}
                                {warningType ? (
                                  <div className="error-detail">
                                    <strong>Type:</strong> {warningType}
                                  </div>
                                ) : null}
                                {alertMeta.topLevelMessage ? (
                                  <div className="error-detail">
                                    <strong>Message:</strong> {alertMeta.topLevelMessage}
                                  </div>
                                ) : null}
                                {alertMeta.derivedStatus ? (
                                  <div className="error-detail">
                                    <strong>HTTP Status:</strong> {alertMeta.derivedStatus}
                                  </div>
                                ) : null}
                                {alertMeta.providerCode ? (
                                  <div className="error-detail">
                                    <strong>Provider Code:</strong> {alertMeta.providerCode}
                                  </div>
                                ) : null}
                                {alertMeta.providerType ? (
                                  <div className="error-detail">
                                    <strong>Provider Type:</strong> {alertMeta.providerType}
                                  </div>
                                ) : null}
                                {alertMeta.providerMessage ? (
                                  <div className="error-detail">
                                    <strong>Provider Message:</strong> {alertMeta.providerMessage}
                                  </div>
                                ) : null}
                                {alertMeta.derivedToolName ? (
                                  <div className="error-detail">
                                    <strong>Tool:</strong> {alertMeta.derivedToolName}
                                  </div>
                                ) : null}
                                {alertMeta.failedGeneration ? (
                                  <details className="error-context">
                                    <summary>Failed Generation</summary>
                                    <pre>{alertMeta.failedGeneration}</pre>
                                  </details>
                                ) : null}
                                {alertMeta.context ? (
                                  <details className="error-context">
                                    <summary>Context</summary>
                                    <pre>{JSON.stringify(alertMeta.context, null, 2)}</pre>
                                  </details>
                                ) : null}
                              </div>
                              <div className="error-event-footer">
                                <span className="error-version">v{err.version}</span>
                              </div>
                            </div>
                          );
                        })}
                        {!filteredRecentAlerts.length && (
                          <div className="empty-state compact-empty-state">
                            <p>No alerts match this filter</p>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!recentAlerts.length && errorStats && (
                <div className="overview-panel">
                  <div className="empty-state">
                    <p>✓ No alerts detected</p>
                    <p className="empty-state-hint">Everything is running smoothly</p>
                  </div>
                </div>
              )}

              <div className="overview-panel">
                <div className="overview-panel-header">
                  <h3>Performance Monitoring</h3>
                </div>
                {perfStats && perfStats.operations.length > 0 ? (
                  <>
                    <div className="overview-panel-subtitle">Operation Performance (Last 24 Hours)</div>
                    <AdminTable label="Operation Performance" headings={["Operation", "Avg Duration (ms)", "Count"]} className="admin-report-table">
                      {perfStats.operations.map((op) => (
                        <tr key={op.operation}>
                          <td>{op.operation}</td>
                          <td className={op.avg_duration_ms > 1000 ? "perf-slow" : ""}>
                            {op.avg_duration_ms.toFixed(0)}ms
                          </td>
                          <td>{op.count}</td>
                        </tr>
                      ))}
                    </AdminTable>
                  </>
                ) : (
                  <div className="empty-state">
                    <p>No performance data collected yet</p>
                    <p className="empty-state-hint">Performance metrics will appear here once tracked</p>
                  </div>
                )}
              </div>

              {(errorStatsLoading || perfStatsLoading) && (
                <div className="monitoring-loading">Loading monitoring data...</div>
              )}
            </div>
          </div>
        )}

      </div>

      {viewingWorkspaceUsersId && usersWorkspace && (
        <div
          className="workspace-navigation-modal-overlay"
          onClick={() => setViewingWorkspaceUsersId(null)}
        >
          <section
            className="workspace-navigation-modal workspace-users-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workspace-users-modal-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="workspace-navigation-modal-header">
              <div className="workspace-navigation-modal-identity">
                <AdminWorkspaceLogo
                  name={usersWorkspace.name}
                  domain={
                    usersWorkspace.domains[0] ||
                    usersWorkspace.owner_email.split("@")[1] ||
                    null
                  }
                  logoUrl={usersWorkspace.logo_url}
                  logoVersion={`${usersWorkspace.workspace_updated_at}-${usersWorkspace.logo_url || ""}`}
                />
                <div>
                  <span>Workspace access</span>
                  <h3 id="workspace-users-modal-title">
                    Users in {usersWorkspace.name}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                className="workspace-navigation-modal-close"
                aria-label="Close workspace users"
                onClick={() => setViewingWorkspaceUsersId(null)}
              >
                <CloseIcon width={14} height={14} />
              </button>
            </header>

            <div className="workspace-navigation-modal-body">
              {workspaceUsersLoading ? (
                <div className="workspace-navigation-modal-state">
                  <span className="workspace-action-spinner" aria-hidden="true" />
                  Loading workspace users…
                </div>
              ) : workspaceUsersError ? (
                <div className="workspace-navigation-modal-state error">
                  <span>Couldn’t load workspace users.</span>
                  <button type="button" onClick={() => void refetchWorkspaceUsers()}>
                    Retry
                  </button>
                </div>
              ) : (
                <>
                  <div className="workspace-navigation-modal-intro">
                    <div>
                      <strong>Workspace members</strong>
                      <span>People with access, their role, and current account status.</span>
                    </div>
                    <span className="workspace-navigation-count">
                      {workspaceUsers?.total_count ?? usersWorkspace.member_count} users
                    </span>
                  </div>

                  <AdminTable
                    label={`Users in ${usersWorkspace.name}`}
                    className="admin-members"
                    headings={["User", "Workspace role", "Account access", "Last login", "Joined"]}
                    emptyState={!workspaceUsers?.users.length && "No workspace users found."}
                  >
                    {(workspaceUsers?.users || []).map((member) => {
                      const role = member.is_owner
                        ? "Owner"
                        : member.can_admin
                          ? "Admin"
                          : member.can_write
                            ? "Editor"
                            : "Viewer";
                      return (
                        <tr key={member.email}>
                          <td>
                            <div className="workspace-user-identity">
                              <span>{(member.name || member.email).slice(0, 2).toUpperCase()}</span>
                              <div>
                                <strong>{member.name || member.email.split("@")[0]}</strong>
                                <small>{member.email}</small>
                              </div>
                            </div>
                          </td>
                          <td><span className={`workspace-user-role ${role.toLowerCase()}`}>{role}</span></td>
                          <td><span className={`workspace-user-access ${member.access_status}`}>{member.access_status.replace("_", " ")}</span></td>
                          <td>{member.last_login_at ? new Date(member.last_login_at * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : <span className="workspace-muted">Never</span>}</td>
                          <td>{new Date(member.joined_at * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</td>
                        </tr>
                      );
                    })}
                  </AdminTable>
                </>
              )}
            </div>

            <footer className="workspace-navigation-modal-footer">
              <span>Access details are read-only in the admin panel.</span>
              <div>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setViewingWorkspaceUsersId(null)}
                >
                  Close
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}

      {configuringWorkspaceId && configuringWorkspace && (
        <div
          className="workspace-navigation-modal-overlay"
          onClick={() => {
            if (!isSavingWorkspaceNavigation) setConfiguringWorkspaceId(null);
          }}
        >
          <section
            className="workspace-navigation-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workspace-navigation-modal-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="workspace-navigation-modal-header">
              <div className="workspace-navigation-modal-identity">
                <AdminWorkspaceLogo
                  name={configuringWorkspace.name}
                  domain={
                    configuringWorkspace.domains[0] ||
                    configuringWorkspace.owner_email.split("@")[1] ||
                    null
                  }
                  logoUrl={configuringWorkspace.logo_url}
                  logoVersion={`${configuringWorkspace.workspace_updated_at}-${configuringWorkspace.logo_url || ""}`}
                />
                <div>
                  <span>Workspace configuration</span>
                  <h3 id="workspace-navigation-modal-title">
                    Configure {configuringWorkspace.name}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                className="workspace-navigation-modal-close"
                aria-label="Close workspace configuration"
                onClick={() => setConfiguringWorkspaceId(null)}
                disabled={isSavingWorkspaceNavigation}
              >
                <CloseIcon width={14} height={14} />
              </button>
            </header>

            <div className="workspace-navigation-modal-body">
              {workspaceNavigationLoading ? (
                <div className="workspace-navigation-modal-state">
                  <span className="workspace-action-spinner" aria-hidden="true" />
                  Loading workspace tabs…
                </div>
              ) : workspaceNavigationError ? (
                <div className="workspace-navigation-modal-state error">
                  <span>Couldn’t load workspace navigation.</span>
                  <button type="button" onClick={() => void refetchWorkspaceNavigation()}>
                    Retry
                  </button>
                </div>
              ) : (
                <>
                  <WorkspaceNavigationEditor
                    config={workspaceNavigationDraft}
                    onChange={setWorkspaceNavigationDraft}
                    disabled={isSavingWorkspaceNavigation}
                  />
                </>
              )}
              <WorkspaceEmailFeatureToggle
                key={configuringWorkspace.workspace_id}
                workspaceId={configuringWorkspace.workspace_id}
              />
            </div>

            <footer className="workspace-navigation-modal-footer">
              <span>Changes take effect for workspace members after saving.</span>
              <div>
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    setWorkspaceNavigationDraft(
                      normalizeWorkspaceNavigationConfig(workspaceNavigation?.config),
                    )
                  }
                  disabled={!workspaceNavigationHasChanges || isSavingWorkspaceNavigation}
                >
                  Reset changes
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setConfiguringWorkspaceId(null)}
                  disabled={isSavingWorkspaceNavigation}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => void saveWorkspaceNavigation()}
                  disabled={
                    workspaceNavigationLoading ||
                    Boolean(workspaceNavigationError) ||
                    !workspaceNavigationHasChanges ||
                    isSavingWorkspaceNavigation
                  }
                >
                  {isSavingWorkspaceNavigation ? "Saving…" : "Save changes"}
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}

      {/* Beta Invite Modal */}
      {inviteModal.isOpen && (
        <div className="invite-modal-overlay" onClick={closeInviteModal}>
          <div className="invite-modal" onClick={(e) => e.stopPropagation()}>
            <div className="invite-modal-header">
              <h3>Send Beta Invite</h3>
              <button className="invite-modal-close" onClick={closeInviteModal}>×</button>
            </div>
            <div className="invite-modal-body">
              <div className="invite-modal-recipient">
                <span className="label">To:</span>
                <span className="email">{inviteModal.email}</span>
              </div>

              <div className="invite-modal-field">
                <label htmlFor="customSubject">Subject (optional)</label>
                <input
                  id="customSubject"
                  type="text"
                  placeholder="🎉 You're in! Download Ida Beta"
                  value={inviteModal.customSubject}
                  onChange={(e) => setInviteModal(prev => ({ ...prev, customSubject: e.target.value }))}
                />
              </div>

              <div className="invite-modal-field">
                <label htmlFor="customMessage">Personal message (optional)</label>
                <textarea
                  id="customMessage"
                  placeholder="Add a personal note to your invite..."
                  rows={4}
                  value={inviteModal.customMessage}
                  onChange={(e) => setInviteModal(prev => ({ ...prev, customMessage: e.target.value }))}
                />
                <p className="field-hint">This will appear as a highlighted note in the email</p>
              </div>
            </div>
            <div className="invite-modal-footer">
              <button className="invite-modal-cancel" onClick={closeInviteModal}>
                Cancel
              </button>
              <button
                className="invite-modal-send"
                onClick={handleSendBetaInvite}
                disabled={inviteModal.isSending}
              >
                {inviteModal.isSending ? "Sending..." : "Send Invite"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
