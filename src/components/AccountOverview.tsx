import { updateProspectTracking } from "../lib/prospectTracking";
import { AccountMetadataBar } from "./AccountMetadataBar";
import { LuEye } from "react-icons/lu";
import { ReadMoreButton } from "./ReadMoreButton";
import { AccountTimeTracker } from "./AccountTimeTracker";
import { PinnedResourceFileDropZone } from "./PinnedResourceFileDropZone";
import { PinnedResourcePreviewModal } from "./PinnedResourcePreviewModal";
import { canPreviewPinnedResource, type PinnedResourcePreviewItem } from "../utils/pinnedResourcePreview";
import { resolvePinnedFileUrl } from "../utils/pinnedFileUrl";
import { emailAttachmentMetadata, pinnedFileDescription } from "../utils/emailAttachmentResource";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
} from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  invoke,
  askDialog,
  saveDialog,
  openUrl,
  writeClipboardText,
  isDesktop,
  type GongAccountImportResult,
  type GongIntegrationStatus,
} from "../lib/platform";
import {
  getUpcomingCalendarEvents,
  refreshLinkedCalendarEvent,
} from "../lib/calendarSyncCoordinator";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspaceAccountEmailState } from "../lib/workspaceFeatures";
import {
  LuArrowLeft as ArrowLeftIcon,
  LuCalendarDays as CalendarIcon,
  LuCalendarPlus as CalendarPlusIcon,
  LuCheck as CheckIcon,
  LuChevronDown as ChevronDownIcon,
  LuCircle as StatusCircleIcon,
  LuCircleAlert as AlertCircleIcon,
  LuClipboard as ClipboardIcon,
  LuClock as ClockIcon,
  LuDownload as DownloadIcon,
  LuExternalLink as ExternalLinkIcon,
  LuFile as FileIcon,
  LuInbox as InboxIcon,
  LuLink2 as LinkIcon,
  LuMail as MailIcon,
  LuMaximize2 as MaximizeIcon,
  LuEllipsisVertical as MoreVerticalIcon,
  LuPencil as PencilIcon,
  LuPin as PinIcon,
  LuPlus as PlusIcon,
  LuSearch as SearchIcon,
  LuTableProperties,
  LuTrash2 as TrashIcon,
  LuUpload as UploadIcon,
  LuUsers as UsersIcon,
  LuVideo as VideoIcon,
  LuX as CloseIcon,
  LuChartBar as BarChartIcon,
  LuRadar,
} from "react-icons/lu";
import { toast } from "sonner";
import { getErrorMessage, toastError, toastSuccess } from "../utils/toastUtils";
import { queryKeys } from "../lib/queryClient";
import { fetchWorkspaceUsers } from "../utils/workspaceUsers";
import { normalizeStageConfigs, stageNames } from "../utils/accountStages";
import { isAccountCold } from "../utils/accountActivity";
import { StageIcon as SharedStageIcon, stageBadgeStyle } from "./StageIcon";
import {
  useAccountPinnedResourcesQuery,
  useAccountQuery,
  useAccountsListQuery,
  useVaultsListQuery,
  useAccountSessionsQuery,
  useUpdateAccountMutation,
  useUpdateAccountAssigneesMutation,
  useAccountParentQuery,
  useParentAccountMembersQuery,
} from "../hooks/queries";
import {
  useAccountPeopleQuery,
  useUpsertPersonMutation,
  useUpsertAccountPersonMutation,
  useDeleteAccountPersonMutation,
  resolveDisplayName as resolvePersonDisplayName,
} from "../hooks/queries/usePeopleQuery";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import {
  getPrimaryAccountDomain,
  normalizeDomainForComparison,
  parseAccountDomains,
} from "../utils/accountDomains";
import { resolveSessionTitle } from "../utils/sessionTitles";
import { AccountActivitySection } from "./AccountActivitySection";
import {
  AccountEmailLoadingSection,
  AccountEmailSection,
} from "./AccountEmailSection";
import { PersonAvatar } from "./PersonAvatar";
import { AccountPeopleGroupLogo } from "./accounts/AccountPeopleGroupLogo";
import { groupAccountPeople } from "../utils/accountPeopleGroups";
import { withCacheBust } from "../utils/imageUrl";
import { UploadTranscriptModal } from "./modals/UploadTranscriptModal";
import { PersonIdentityModal } from "./PersonIdentityModal";
import {
  hasPersonEmail,
  personAvatarSeed,
  personHasEmail,
} from "../utils/personIdentity";
import { EmailPersonNameSuggestion } from "./EmailPersonNameSuggestion";
import {
  emailPersonNameUpdate,
  type EmailPersonNameSuggestion as PersonNameSuggestion,
} from "../utils/emailPeople";
import { AccountIcon, GongIcon } from "./icons";
import { CopyButton } from "./CopyButton";
import { ActionIconButton } from "./ActionIconButton";
import { AccountSectionTrigger, useAccountSectionDisclosure } from "./AccountSectionDisclosure";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { PresenceAvatars } from "./PresenceAvatars";
import { ErrorStateAnimatedLogo } from "./ErrorStateAnimatedLogo";
import { FindPeopleModal } from "./FindPeopleModal";
import type {
  Account,
  Session,
  AccountStage,
  PinnedResourceWithSession,
  CalendarEvent,
  OrgUser,
  StageConfig,
  UserInfo,
  AccountPersonRecord,
  EntityId,
  AccountPriority,
} from "../types";
import { PRIORITY_CONFIG } from "../types";
import { PriorityIcon } from "./PriorityIcon";
import { InlinePriorityDropdown } from "./accounts/AccountInlineDropdowns";
import { ProspectStatusCell } from "./prospects/ProspectStatusCell";
import {
  AccountNoteEditor,
  exportAccountNoteAsMarkdown,
} from "./AccountNoteEditor";
import { AccountTasksSection } from "./tasks/AccountTasksSection";
import { TaskAssigneePicker } from "./tasks/TaskAssigneePicker";
import {
  buildAccountShareLink,
} from "../utils/shareLinks";
import {
  getAccountProperty,
  inferProspectAttributeDisplayType,
  parseProspectBoolean,
  PROSPECT_ATTRIBUTE_DISPLAY_TYPES,
  PROSPECT_ENRICHMENT_STATUSES,
  PROSPECT_PROPERTY_KEYS,
  isProspectAccount,
  PROSPECT_STATUSES,
  PROSPECT_SYSTEM_PROPERTY_KEYS,
  restoreBlankPersistedPropertyNames,
  type ProspectAttributeDisplayType,
  type ProspectStatus,
} from "../lib/prospects";

type SessionCalendarTimes = Record<
  string,
  Pick<CalendarEvent, "start" | "end">
>;

interface SessionPageResult {
  sessions: Session[];
  total_count: number;
  has_more: boolean;
}

// Helper to create safe filenames
const sanitizeFilename = (name: string, suffix: string = "notes") => {
  const sanitized = name
    .replace(/[^a-zA-Z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase()
    .substring(0, 50);
  return `${sanitized}-${suffix}.md`;
};

const getPinnedLinkFallbackTitle = (url: string) => {
  const trimmed = url.trim();
  try {
    return new URL(trimmed).hostname || trimmed;
  } catch {
    return trimmed || "Untitled";
  }
};

const MAX_PINNED_FILE_BYTES = 20 * 1024 * 1024;
const PINNED_RESOURCES_PAGE_SIZE = 3;

const formatPinnedFileSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const readFileAsBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(reader.error ?? new Error("Failed to read file"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const separatorIndex = result.indexOf(",");
      if (separatorIndex < 0) {
        reject(new Error("Failed to encode file"));
        return;
      }
      resolve(result.slice(separatorIndex + 1));
    };
    reader.readAsDataURL(file);
  });

const normalizePinnedLinkTitle = (
  title: string | null | undefined,
  fallback: string,
) => {
  const trimmed = (title ?? "").trim();
  return trimmed || fallback;
};
import { Tooltip } from "./Tooltip";
import "./AccountOverview.css";
import "./AccountCardsView.css"; // Shared breadcrumb styles
import "./NotesEditor.css";

const DISQUALIFIED_REASONS = [
  "No Fit",
  "No Budget",
  "No Authority",
  "No Need",
  "Timing",
  "Competition",
  "Non-responsive",
  "Other",
];

type AccountCustomProperty = {
  id: string;
  key: string;
  value: string;
  type?: ProspectAttributeDisplayType;
};

const createCustomPropertyId = (): string => {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `property-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
};

const normalizeCustomPropertyList = (
  properties: readonly AccountCustomProperty[],
): AccountCustomProperty[] =>
  properties
    .map((property) => ({
      id: property.id || createCustomPropertyId(),
      key: property.key.trim(),
      value: property.value.trim(),
      ...(property.type ? { type: property.type } : {}),
    }))
    .filter((property) => property.key.length > 0 || property.value.length > 0);

const parseAccountCustomProperties = (
  value: string | null | undefined,
): AccountCustomProperty[] => {
  if (!value?.trim()) return [];

  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return normalizeCustomPropertyList(
        parsed.map((entry, index) => {
          const record =
            entry && typeof entry === "object"
              ? (entry as Record<string, unknown>)
              : {};
          return {
            id:
              typeof record.id === "string" && record.id.trim()
                ? record.id.trim()
                : `property-${index}`,
            key: typeof record.key === "string" ? record.key : "",
            value: typeof record.value === "string" ? record.value : "",
            ...(typeof record.type === "string" &&
            PROSPECT_ATTRIBUTE_DISPLAY_TYPES.includes(
              record.type as ProspectAttributeDisplayType,
            )
              ? { type: record.type as ProspectAttributeDisplayType }
              : {}),
          };
        }),
      );
    }

    if (parsed && typeof parsed === "object") {
      return normalizeCustomPropertyList(
        Object.entries(parsed as Record<string, unknown>).map(
          ([key, rawValue], index) => ({
            id: `property-${index}`,
            key,
            value: rawValue == null ? "" : String(rawValue),
          }),
        ),
      );
    }
  } catch {
    return [];
  }

  return [];
};

const serializeAccountCustomProperties = (
  properties: readonly AccountCustomProperty[],
): string => {
  const normalized = normalizeCustomPropertyList(properties);
  return JSON.stringify(normalized);
};

const LONG_FORM_PROSPECT_ATTRIBUTE_PATTERN =
  /(?:description|evidence|notes?|summary|context|reason|research|signal|opportunit|persona|buyer|message|comment|detail|overview|pain|use case|next step)/i;

const prospectAttributeTypeLabel = (
  displayType: ProspectAttributeDisplayType,
): string =>
  displayType === "url"
    ? "URL"
    : displayType.charAt(0).toUpperCase() + displayType.slice(1);

const PROSPECT_DETAIL_ATTRIBUTE_ORDER = [
  PROSPECT_PROPERTY_KEYS.status,
  PROSPECT_PROPERTY_KEYS.score,
  PROSPECT_PROPERTY_KEYS.enrichment,
  PROSPECT_PROPERTY_KEYS.source,
  PROSPECT_PROPERTY_KEYS.lastResearched,
  PROSPECT_PROPERTY_KEYS.lifecycle,
] as const;

const isEmailLike = (value: string): boolean => value.includes("@");

const inferDisplayNameFromEmail = (email: string): string | null => {
  const trimmed = email.trim();
  if (!trimmed || !isEmailLike(trimmed)) return null;

  const localPart = trimmed.split("@")[0]?.trim() ?? "";
  if (!localPart) return null;

  const words = localPart
    .split(/[._-]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map(
      (part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`,
    );

  if (words.length === 0) return null;
  return words.join(" ");
};

const resolveDisplayName = (
  name: string | null | undefined,
  email: string,
): string => {
  const trimmedName = name?.trim();
  if (trimmedName && !isEmailLike(trimmedName)) return trimmedName;
  return inferDisplayNameFromEmail(email) || trimmedName || email;
};

// Account Logo component - fetches company favicon from Google with caching
function AccountLogo({
  name,
  domain,
}: {
  name: string;
  domain: string | null;
}) {
  const {
    logoUrl,
    hasError: logoError,
    isLoading,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, 128);

  // Generate initials from account name
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() || "")
    .join("");

  // Generate a consistent color based on the account name
  const hue =
    name.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
  const backgroundColor = `hsl(${hue}, 45%, 55%)`;

  if (!logoUrl || logoError) {
    return (
      <div
        className="account-logo account-logo--fallback"
        style={{ backgroundColor }}
      >
        <span className="account-logo__initials">{initials}</span>
      </div>
    );
  }

  return (
    <div className={`account-logo ${isLoading ? "account-logo--loading" : ""}`}>
      <img
        src={logoUrl}
        alt={`${name} logo`}
        className="account-logo__image"
        decoding="async"
        onError={handleError}
        onLoad={handleLoad}
      />
      {isLoading && (
        <div className="account-logo__placeholder" style={{ backgroundColor }}>
          <span className="account-logo__initials">{initials}</span>
        </div>
      )}
    </div>
  );
}

function AccountHeadingTitle({ children }: { children: ReactNode }) {
  const titleRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const title = titleRef.current;
    const header = title?.parentElement;
    if (!title || !header) return;

    let logoHeight = 0;
    let frame = 0;
    const sizeLogo = (height: number) => {
      logoHeight = height;
      header.style.setProperty("--account-heading-height", `${height}px`);
    };
    const initialHeight = title.getBoundingClientRect().height;
    if (initialHeight > 0) sizeLogo(initialHeight);

    const observer = new ResizeObserver(([entry]) => {
      const height = entry.contentRect.height;
      window.cancelAnimationFrame(frame);
      // Changing the logo width can rewrap the title during resize delivery.
      if (height > 0 && height !== logoHeight) {
        frame = window.requestAnimationFrame(() => sizeLogo(height));
      }
    });
    observer.observe(title);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, []);

  return <div className="account-panel__title" ref={titleRef}>{children}</div>;
}

// Format relative time (e.g., "3 days ago", "Today", "Yesterday")
function formatRelativeTime(timestamp: number | null): string | null {
  if (!timestamp) return null;

  const date = new Date(timestamp * 1000);
  const now = new Date();

  // Compare by calendar date, not raw time difference
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const meetingDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const diffDays = Math.round(
    (today.getTime() - meetingDate.getTime()) / (1000 * 60 * 60 * 24),
  );

  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays > 1 && diffDays < 7) return `${diffDays} days ago`;
  if (diffDays >= 7 && diffDays < 14) return "1 week ago";
  if (diffDays >= 14 && diffDays < 30)
    return `${Math.floor(diffDays / 7)} weeks ago`;
  if (diffDays >= 30 && diffDays < 60) return "1 month ago";
  if (diffDays >= 60) return `${Math.floor(diffDays / 30)} months ago`;

  // Handle future dates
  if (diffDays === -1) return "Tomorrow";
  if (diffDays < -1 && diffDays > -7) return `In ${Math.abs(diffDays)} days`;
  if (diffDays <= -7 && diffDays > -14) return "In 1 week";
  if (diffDays <= -14) return `In ${Math.floor(Math.abs(diffDays) / 7)} weeks`;

  return null;
}

function formatNextMeetingTime(timestamp: number | null): {
  primary: string;
  secondary: string;
  hasNextMeeting: boolean;
} {
  if (!timestamp)
    return {
      primary: "No upcoming meetings",
      secondary: "",
      hasNextMeeting: false,
    };

  const date = new Date(timestamp * 1000);
  const now = new Date();

  const hours = date.getHours();
  const minutes = date.getMinutes();
  const ampm = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 || 12;
  const timeStr =
    minutes === 0
      ? `${hour12}${ampm}`
      : `${hour12}:${minutes.toString().padStart(2, "0")}${ampm}`;

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const meetingDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const diffDays = Math.round(
    (meetingDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24),
  );

  let primary: string;
  if (diffDays === 0) {
    primary = "Today";
  } else if (diffDays === 1) {
    primary = "Tomorrow";
  } else if (diffDays > 1 && diffDays < 7) {
    primary = date.toLocaleDateString("en-US", { weekday: "long" });
  } else {
    primary = date.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  }

  return { primary, secondary: timeStr, hasNextMeeting: true };
}

// Get effective session time - prefer calendar event time over created_at
function getSessionTime(session: Session): number {
  if (session.calendar_event_start) {
    const eventTime = new Date(session.calendar_event_start).getTime();
    if (!isNaN(eventTime)) {
      return eventTime;
    }
  }
  return session.created_at * 1000; // created_at is in seconds
}

function getSessionCalendarTimes(
  session: Session,
  liveCalendarEventTimes?: SessionCalendarTimes,
): { start: string | null; end: string | null } {
  const liveTimes = session.calendar_event_id
    ? liveCalendarEventTimes?.[session.calendar_event_id]
    : undefined;

  return {
    start: liveTimes?.start ?? session.calendar_event_start,
    end: liveTimes?.end ?? session.calendar_event_end,
  };
}

function getSessionStartTime(
  session: Session,
  liveCalendarEventTimes?: SessionCalendarTimes,
): number {
  const { start } = getSessionCalendarTimes(session, liveCalendarEventTimes);
  if (start) {
    const eventStartMs = new Date(start).getTime();
    if (Number.isFinite(eventStartMs)) {
      return eventStartMs;
    }
  }
  return session.created_at * 1000;
}

function getSessionUpcomingCutoffTime(
  session: Session,
  liveCalendarEventTimes?: SessionCalendarTimes,
): number {
  const { end } = getSessionCalendarTimes(session, liveCalendarEventTimes);
  if (end) {
    const eventEndMs = new Date(end).getTime();
    if (Number.isFinite(eventEndMs)) {
      return eventEndMs;
    }
  }
  return getSessionStartTime(session, liveCalendarEventTimes);
}

function getInactiveCalendarStatusLabel(
  session: Session,
): "Cancelled" | "Declined" | "Deleted" | null {
  const status = session.calendar_event_status?.trim().toLowerCase();
  if (status === "declined") return "Declined";
  if (status === "deleted") return "Deleted";
  if (status === "cancelled" || status === "canceled") return "Cancelled";
  return null;
}

function isUnavailableCalendarSession(session: Session): boolean {
  const status = session.calendar_event_status?.trim().toLowerCase();
  return (
    status === "deleted" || status === "cancelled" || status === "canceled"
  );
}

function getUpcomingDateTimeOpacity(
  session: Session,
  liveCalendarEventTimes?: SessionCalendarTimes,
): number {
  const nowMs = Date.now();
  const startMs = getSessionStartTime(session, liveCalendarEventTimes);

  if (startMs <= nowMs) return 1;

  const msUntilStart = startMs - nowMs;
  const dayMs = 24 * 60 * 60 * 1000;

  if (msUntilStart <= dayMs) {
    const progress = msUntilStart / dayMs;
    return 1 - progress * 0.2; // 0.8 -> 1.0 within 24h
  }

  const weekMs = 7 * dayMs;
  if (msUntilStart <= weekMs) {
    const progress = (msUntilStart - dayMs) / (weekMs - dayMs);
    return 0.8 - progress * 0.25; // 0.55 -> 0.8 within 1-7d
  }

  return 0.5;
}

// Generate meeting frequency data for sparkline (past 8 weeks)
function generateSparklineData(sessions: Session[]): number[] {
  const weeks = 8;
  const data: number[] = new Array(weeks).fill(0);
  const now = new Date();
  const nowMs = now.getTime();
  const msPerWeek = 7 * 24 * 60 * 60 * 1000;

  // Get start of current week (Sunday)
  const startOfWeek = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - now.getDay(),
  );
  const startOfWeekMs = startOfWeek.getTime();

  sessions.forEach((session) => {
    const sessionTime = getSessionTime(session);

    // Skip future sessions
    if (sessionTime > nowMs) return;

    // Calculate weeks ago based on calendar weeks
    const weeksAgo = Math.floor((startOfWeekMs - sessionTime) / msPerWeek);
    // Session is in current week if it's >= start of this week
    const isCurrentWeek = sessionTime >= startOfWeekMs;

    if (isCurrentWeek) {
      data[weeks - 1]++; // Current week is last index
    } else if (weeksAgo >= 0 && weeksAgo < weeks - 1) {
      data[weeks - 2 - weeksAgo]++; // Past weeks
    }
  });

  return data;
}

// Sparkline tooltip content component
function SparklineTooltipContent({ data }: { data: number[] }) {
  const totalMeetings = data.reduce((a, b) => a + b, 0);
  const weeksWithMeetings = data.filter((v) => v > 0).length;

  return (
    <div className="sparkline-tooltip">
      <div className="sparkline-tooltip__header">Meeting Activity</div>
      <div className="sparkline-tooltip__summary">
        {totalMeetings} meeting{totalMeetings !== 1 ? "s" : ""} across{" "}
        {weeksWithMeetings} week{weeksWithMeetings !== 1 ? "s" : ""}
      </div>
      <div className="sparkline-tooltip__weeks">
        {data
          .map((count, i) => {
            const weeksAgo = 7 - i;
            const label =
              weeksAgo === 0
                ? "This week"
                : weeksAgo === 1
                  ? "Last week"
                  : `${weeksAgo} weeks ago`;
            const isCurrent = weeksAgo === 0;
            return (
              <div
                key={i}
                className={`sparkline-tooltip__week ${isCurrent ? "sparkline-tooltip__week--current" : ""}`}
              >
                <span className="sparkline-tooltip__week-label">{label}</span>
                <span
                  className={`sparkline-tooltip__week-value ${count > 0 ? "sparkline-tooltip__week-value--active" : ""}`}
                >
                  {count}
                </span>
              </div>
            );
          })
          .reverse()}
      </div>
    </div>
  );
}

// Activity Sparkline component
function ActivitySparkline({ sessions }: { sessions: Session[] }) {
  const data = generateSparklineData(sessions);
  const maxValue = Math.max(...data, 1); // Avoid division by zero
  const width = 52;
  const height = 14;
  const barWidth = 4;
  const gap = 2.5;

  // Calculate color based on recent activity
  const recentActivity = data.slice(-2).reduce((a, b) => a + b, 0);
  const hasRecentActivity = recentActivity > 0;

  return (
    <Tooltip
      content={<SparklineTooltipContent data={data} />}
      position="bottom"
    >
      <div className="activity-sparkline">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
          {data.map((value, index) => {
            const barHeight = Math.max(
              (value / maxValue) * (height - 2),
              value > 0 ? 3 : 2,
            );
            const x = index * (barWidth + gap);
            const y = height - barHeight - 1;
            const isRecent = index >= data.length - 2;

            return (
              <rect
                key={index}
                x={x}
                y={y}
                width={barWidth}
                height={barHeight}
                rx={1}
                className={`activity-sparkline__bar ${
                  value === 0
                    ? "activity-sparkline__bar--empty"
                    : isRecent && hasRecentActivity
                      ? "activity-sparkline__bar--recent"
                      : "activity-sparkline__bar--active"
                }`}
              />
            );
          })}
        </svg>
      </div>
    </Tooltip>
  );
}

interface AccountOverviewProps {
  accountId: number | string;
  prospectsEnabled: boolean;
  collectionLabel?: "Accounts" | "Prospects";
  onClose: () => void;
  onSessionSelect: (
    sessionId: number | string,
    hint?: {
      title?: string | null;
      slug?: string | null;
      routeId?: string | null;
      accountId?: number | string | null;
      orderedSessionIds?: Array<number | string>;
    },
  ) => void;
  onEditAccount: (account: Account) => void;
  onNewSession: (accountId: number | string) => void;
  onOpenNotes: (accountId: number | string) => void;
  onNavigateToSessions: (accountId: number | string) => void;
  onOpenTaskDetail: (taskId: number, accountId: number | string) => void;
  onViewAllTasks?: (accountId: number | string) => void;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  onSelectAccount?: (accountId: number | string) => void;
}

export function AccountOverview({
  accountId,
  prospectsEnabled,
  collectionLabel = "Accounts",
  onClose,
  onSessionSelect,
  onEditAccount,
  onNewSession,
  onOpenNotes,
  onNavigateToSessions,
  onOpenTaskDetail,
  onViewAllTasks,
  assigneeAvatarStyle,
  onSelectAccount,
}: AccountOverviewProps) {
  const queryClient = useQueryClient();
  // React Query hooks for account data
  const {
    data: account,
    isLoading: isLoadingAccount,
    isFetched: hasFetchedAccount,
    error: accountError,
  } = useAccountQuery(accountId);
  const isTrackedProspect = prospectsEnabled && Boolean(account && isProspectAccount(account));
  const [changingTracking, setChangingTracking] = useState(false);
  const toggleTracking = async () => {
    if (!prospectsEnabled || !account || changingTracking) return;
    setChangingTracking(true);
    try {
      await updateProspectTracking(account.id, isTrackedProspect ? "stop" : "track");
      await queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
      toastSuccess(isTrackedProspect ? "Stopped tracking in Prospects" : "Tracking in Prospects");
    } catch {
      toastError("Could not update prospect tracking");
    } finally {
      setChangingTracking(false);
    }
  };
  const { data: organizationAccounts } = useAccountsListQuery();
  const { data: organizationWorkspaces } = useVaultsListQuery();
  const { data: rawSessions = [], isPending: areSessionsPending, isError: hasSessionsError } =
    useAccountSessionsQuery(accountId);
  const { data: pinnedResources = [], isPending: isLoadingPinnedResources, isError: hasPinnedResourcesError } =
    useAccountPinnedResourcesQuery(accountId);
  const { data: parentAccount } = useAccountParentQuery(accountId);
  const { data: parentAccountMembers = [] } =
    useParentAccountMembersQuery(accountId);
  const updateAccountMutation = useUpdateAccountMutation();
  const updateAccountAssigneesMutation = useUpdateAccountAssigneesMutation();
  const [isEditingAccountName, setIsEditingAccountName] = useState(false);
  const [accountNameDraft, setAccountNameDraft] = useState("");
  const isEditingAccountNameRef = useRef(false);

  useEffect(() => {
    isEditingAccountNameRef.current = false;
    setIsEditingAccountName(false);
  }, [accountId]);

  const handleSaveAccountName = async () => {
    if (!account || !isEditingAccountNameRef.current) return;
    isEditingAccountNameRef.current = false;
    setIsEditingAccountName(false);
    const name = accountNameDraft.trim();
    if (!name || name === account.name) return;

    try {
      await updateAccountMutation.mutateAsync({
        accountId: account.id,
        updates: { name },
      });
      window.dispatchEvent(
        new CustomEvent("account-updated", {
          detail: { accountId: account.id, source: "account-overview" },
        }),
      );
    } catch (error) {
      console.error("Failed to update account name:", error);
      toastError("Failed to update account name");
    }
  };

  const accountCustomProperties = useMemo(
    () => parseAccountCustomProperties(account?.custom_properties),
    [account?.custom_properties],
  );

  const notesDisclosure = useAccountSectionDisclosure("Notes");
  const childAccountsDisclosure = useAccountSectionDisclosure("Child Accounts");
  const pinnedDisclosure = useAccountSectionDisclosure("Pinned Resources");
  const [visiblePinnedResourceCount, setVisiblePinnedResourceCount] = useState(
    PINNED_RESOURCES_PAGE_SIZE,
  );
  useEffect(() => {
    setVisiblePinnedResourceCount(PINNED_RESOURCES_PAGE_SIZE);
  }, [accountId]);
  const peopleDisclosure = useAccountSectionDisclosure("People");
  const timelineDisclosure = useAccountSectionDisclosure("Meeting Timeline");

  const [accountNotesPagerHost, setAccountNotesPagerHost] =
    useState<HTMLDivElement | null>(null);
  const [propertyDrafts, setPropertyDrafts] = useState<AccountCustomProperty[]>(
    [],
  );
  const propertyDraftsRef = useRef<AccountCustomProperty[]>([]);
  const [isSavingProperties, setIsSavingProperties] = useState(false);
  const [isImportingGongMeetings, setIsImportingGongMeetings] = useState(false);
  interface WorkspaceConfig {
    active_vaults: Array<{ vault_id: string }>;
    account_stages?: StageConfig[] | string[];
    calendar_domain_rules?: { internal_domains?: string[] };
  }
  const { data: workspaceConfig, isPending: isWorkspaceConfigPending } =
    useQuery({
      queryKey: queryKeys.workspaceConfig.all,
      queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
      staleTime: 30 * 1000,
      gcTime: 5 * 60 * 1000,
    });
  const { data: currentUserInfo, isPending: isCurrentUserInfoPending } =
    useQuery({
      queryKey: queryKeys.user.info(),
      queryFn: () => invoke<UserInfo | null>("get_user_info"),
      staleTime: 5 * 60 * 1000,
      gcTime: 30 * 60 * 1000,
    });

  // Derive loading and error states
  const isLoading = isLoadingAccount;
  const loadError = accountError
    ? String(accountError).includes("no rows") ||
      String(accountError).includes("not found")
      ? "Account not found. It may have been deleted."
      : "Failed to load account"
    : null;

  const assignees = account?.assignees ?? [];
  const activeWorkspaceVaultId =
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const { data: gongIntegration, isFetching: isFetchingGongIntegration } =
    useQuery({
      queryKey: queryKeys.integrations.gong(activeWorkspaceVaultId || "none"),
      queryFn: () =>
        invoke<GongIntegrationStatus>("get_gong_integration", {
          vaultId: activeWorkspaceVaultId,
        }),
      enabled: Boolean(activeWorkspaceVaultId),
      staleTime: 0,
    });
  const canImportGongMeetings = Boolean(
    !isFetchingGongIntegration &&
    gongIntegration?.configured &&
    gongIntegration.enabled,
  );
  const configuredStageConfigs = useMemo<StageConfig[]>(
    () => normalizeStageConfigs(workspaceConfig?.account_stages ?? null),
    [workspaceConfig?.account_stages],
  );
  const configuredStages = useMemo<AccountStage[]>(
    () => stageNames(configuredStageConfigs),
    [configuredStageConfigs],
  );
  const workspaceUsersProfileKey =
    currentUserInfo?.email?.toLowerCase() || "unknown";
  const accountEmailVaultId = account?.vault_id || activeWorkspaceVaultId || "";
  const {
    enabled: workspaceAccountEmailEnabled,
    isPending: isWorkspaceAccountEmailPending,
  } = useWorkspaceAccountEmailState(
    accountEmailVaultId,
    currentUserInfo?.email?.toLowerCase() || "",
  );
  const accountEmailIdentifier = account
    ? String(account.slug || account.id)
    : String(accountId);
  const accountEmailLoadScope = `${accountEmailVaultId}:${accountEmailIdentifier}:${workspaceUsersProfileKey}`;
  const isAccountEmailFeaturePending =
    isCurrentUserInfoPending || isWorkspaceAccountEmailPending;
  const hasAccountEmailDomain = Boolean(
    account?.domain &&
    parseAccountDomains(account.domain).some((domain) =>
      normalizeDomainForComparison(domain).includes("."),
    ),
  );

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
  const combinedOrgUsers = useMemo(() => {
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
      (user) => user.email.toLowerCase() === normalizedEmail,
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

  useEffect(() => {
    propertyDraftsRef.current = accountCustomProperties;
    setPropertyDrafts(accountCustomProperties);
  }, [accountCustomProperties]);

  const assigneeNameOverrides = useMemo<Record<string, string>>(() => ({}), []);

  const [stageDropdownOpen, setStageDropdownOpen] = useState(false);
  const stageDropdownRef = useRef<HTMLDivElement>(null);
  const stageMenuPortalRef = useRef<HTMLDivElement>(null);
  const [priorityDropdownAccountId, setPriorityDropdownAccountId] = useState<
    number | string | null
  >(null);
  const [priorityDropdownPos, setPriorityDropdownPos] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const priorityDropdownRef = useRef<HTMLDivElement>(null);
  const priorityTriggerRef = useRef<HTMLSpanElement>(null);
  const [stageMenuPosition, setStageMenuPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [propertiesDropdownOpen, setPropertiesDropdownOpen] = useState(false);
  const [propertiesDropdownPosition, setPropertiesDropdownPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
    width: number;
  } | null>(null);
  const propertiesDropdownRef = useRef<HTMLDivElement>(null);
  const propertiesTriggerRef = useRef<HTMLButtonElement>(null);
  const [showStageDisqualifiedSubmenu, setShowStageDisqualifiedSubmenu] =
    useState(false);
  const [stageDisqualifiedSubmenuPos, setStageDisqualifiedSubmenuPos] =
    useState<{ top: number; left: number; maxHeight: number | null } | null>(
      null,
    );
  const [stageDisqualifiedSubmenuSide, setStageDisqualifiedSubmenuSide] =
    useState<"left" | "right">("right");
  const stageDisqualifiedAnchorRef = useRef<HTMLButtonElement>(null);
  const stageDisqualifiedSubmenuPortalRef = useRef<HTMLDivElement>(null);
  const [stageDisqualifiedAnchorRect, setStageDisqualifiedAnchorRect] =
    useState<{ top: number; bottom: number } | null>(null);
  const stageDisqualifiedSubmenuTimeoutRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);

  const getSafeViewportBottom = useCallback((): number => {
    const padding = 8;
    const bottomBar = document.querySelector(
      ".bottom-bar",
    ) as HTMLElement | null;
    const bottomBarTop = bottomBar
      ? bottomBar.getBoundingClientRect().top
      : window.innerHeight;
    const safeBottom = bottomBarTop > 0 ? bottomBarTop : window.innerHeight;
    return Math.max(padding, safeBottom - padding);
  }, []);
  const [upcomingMeetings, setUpcomingMeetings] = useState<CalendarEvent[]>([]);
  const [isLoadingUpcoming, setIsLoadingUpcoming] = useState(false);
  const [upcomingError, setUpcomingError] = useState<string | null>(null);
  const [linkingEventId, setLinkingEventId] = useState<string | null>(null);
  const [linkingSessionId, setLinkingSessionId] = useState<EntityId | null>(
    null,
  );
  const [transcriptImportSession, setTranscriptImportSession] = useState<Session | null>(null);
  const [showUpcomingModal, setShowUpcomingModal] = useState(false);
  const [upcomingSearch, setUpcomingSearch] = useState("");
  const upcomingCacheRef = useRef<CalendarEvent[] | null>(null);

  const linkMeetingSearch = upcomingSearch.trim();
  const {
    data: existingMeetingsPage,
    isLoading: isLoadingExistingMeetings,
    isError: existingMeetingsError,
  } = useQuery({
    queryKey: [
      ...queryKeys.sessions.list(),
      "account-link-candidates",
      String(accountId),
      linkMeetingSearch.toLowerCase(),
    ],
    queryFn: () =>
      invoke<SessionPageResult>("get_sessions_page", {
        includeShared: true,
        limit: 100,
        offset: 0,
        searchQuery: linkMeetingSearch || null,
        sortOption: "date-desc",
      }),
    enabled: showUpcomingModal,
    staleTime: 10 * 1000,
  });

  // Add Person Modal state
  const [showAddPersonModal, setShowAddPersonModal] = useState(false);
  const [showFindPeopleModal, setShowFindPeopleModal] = useState(false);
  const [newPersonEmail, setNewPersonEmail] = useState("");
  const [newPersonName, setNewPersonName] = useState("");
  const [newPersonRole, setNewPersonRole] = useState("");
  const [isSavingPerson, setIsSavingPerson] = useState(false);

  // Add Pin Modal state
  const [showAddPinModal, setShowAddPinModal] = useState(false);
  const [addPinMode, setAddPinMode] = useState<"link" | "file">("link");
  const [newPinUrl, setNewPinUrl] = useState("");
  const [previewResource, setPreviewResource] = useState<PinnedResourcePreviewItem | null>(null);
  const [newPinFile, setNewPinFile] = useState<File | null>(null);
  const [isSavingPin, setIsSavingPin] = useState(false);
  const pinFileInputRef = useRef<HTMLInputElement | null>(null);
  const [isExportingPins, setIsExportingPins] = useState(false);
  const [isExportingHandoff, setIsExportingHandoff] = useState(false);

  // Edit Pin state
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [editingPinTitle, setEditingPinTitle] = useState("");

  // Per-field inline edit: which person + which field is active
  const [editingField, setEditingField] = useState<{
    personId: string;
    field: "name" | "title";
    value: string;
  } | null>(null);

  const calendarEventTimes = useMemo<SessionCalendarTimes>(() => {
    const eventTimes: SessionCalendarTimes = {};
    for (const session of rawSessions) {
      if (
        session.calendar_event_id &&
        session.calendar_event_start &&
        session.calendar_event_end
      ) {
        eventTimes[session.calendar_event_id] = {
          start: session.calendar_event_start,
          end: session.calendar_event_end,
        };
      }
    }
    return eventTimes;
  }, [rawSessions]);

  // Sort sessions: upcoming first (soonest first), then past (most recent first)
  const sessions = useMemo(() => {
    const nowMs = Date.now();
    const upcomingSessions = rawSessions
      .filter(
        (s) =>
          !isUnavailableCalendarSession(s) &&
          getSessionUpcomingCutoffTime(s, calendarEventTimes) > nowMs,
      )
      .sort(
        (a, b) =>
          getSessionStartTime(a, calendarEventTimes) -
          getSessionStartTime(b, calendarEventTimes),
      );
    const pastSessions = rawSessions
      .filter(
        (s) =>
          isUnavailableCalendarSession(s) ||
          getSessionUpcomingCutoffTime(s, calendarEventTimes) <= nowMs,
      )
      .sort(
        (a, b) =>
          getSessionStartTime(b, calendarEventTimes) -
          getSessionStartTime(a, calendarEventTimes),
      );
    return [...upcomingSessions, ...pastSessions];
  }, [calendarEventTimes, rawSessions]);
  const orderedSessionIds = useMemo(
    () => sessions.map((session) => session.id),
    [sessions],
  );
  const openAccountSession = useCallback(
    (session: Session) => onSessionSelect(session.id, {
      title: session.title,
      slug: session.slug ?? null,
      routeId: String(session.id).trim() || null,
      accountId: session.account_id ?? account?.id ?? accountId,
      orderedSessionIds,
    }),
    [onSessionSelect, account?.id, accountId, orderedSessionIds],
  );
  const handleImportAccountGongMeetings = useCallback(async () => {
    if (!account) {
      toastError("Account details are still loading");
      return;
    }
    const vaultId = account?.vault_id ?? activeWorkspaceVaultId;
    if (!vaultId) {
      toastError("No active workspace is available for this account");
      return;
    }
    setIsImportingGongMeetings(true);
    const progressToastId = toast.loading("Checking Gong for meetings…");
    try {
      const result = await invoke<GongAccountImportResult>(
        "import_gong_account_context",
        {
          accountId: account.id,
          vaultId,
          lookbackDays: 90,
        },
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.sessions(accountId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.people.all,
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.sessions.list(),
        }),
      ]);

      const availableTranscripts =
        result.importedTranscripts + result.cachedTranscripts;
      if (result.matchedCalls === 0) {
        toast.message(
          `No Gong calls matched this account's domain in the last ${result.lookbackDays} days`,
        );
      } else {
        toastSuccess(
          `${result.createdSessions} meeting${result.createdSessions === 1 ? "" : "s"} added and ${availableTranscripts} transcript${availableTranscripts === 1 ? "" : "s"} available${result.missingTranscripts > 0 ? `; ${result.missingTranscripts} still processing in Gong` : ""}`,
        );
      }
    } catch (error) {
      const message = getErrorMessage(error);
      toastError(message || "Failed to import account context from Gong");
    } finally {
      toast.dismiss(progressToastId);
      setIsImportingGongMeetings(false);
    }
  }, [
    account?.id,
    account?.vault_id,
    accountId,
    activeWorkspaceVaultId,
    queryClient,
  ]);

  // Calculate last session timestamp from past sessions
  const lastSessionAt = useMemo(() => {
    const nowMs = Date.now();
    const pastSessions = rawSessions.filter(
      (s) =>
        !isUnavailableCalendarSession(s) &&
        getSessionUpcomingCutoffTime(s, calendarEventTimes) <= nowMs,
    );
    if (pastSessions.length > 0) {
      const mostRecent = Math.max(
        ...pastSessions.map((s) => getSessionStartTime(s, calendarEventTimes)),
      );
      return Math.floor(mostRecent / 1000);
    }
    return null;
  }, [calendarEventTimes, rawSessions]);

  const nextSessionAt = useMemo(() => {
    const nowMs = Date.now();
    const upcomingSessions = rawSessions.filter(
      (s) =>
        !isUnavailableCalendarSession(s) &&
        getSessionUpcomingCutoffTime(s, calendarEventTimes) > nowMs,
    );
    if (upcomingSessions.length > 0) {
      const soonest = Math.min(
        ...upcomingSessions.map((s) =>
          getSessionStartTime(s, calendarEventTimes),
        ),
      );
      return Math.floor(soonest / 1000);
    }
    return null;
  }, [calendarEventTimes, rawSessions]);

  const nextMeeting = useMemo(
    () => formatNextMeetingTime(nextSessionAt),
    [nextSessionAt],
  );

  const headerMeetingLabel = nextSessionAt ? "Next Meeting:" : "Last Meeting:";
  const headerMeetingValue = nextSessionAt
    ? nextMeeting.hasNextMeeting
      ? `${nextMeeting.primary}, ${nextMeeting.secondary}`
      : "Soon"
    : lastSessionAt
      ? formatRelativeTime(lastSessionAt)
      : "Never";

  // ── First-class people model ──────────────────────────────────────────────
  // People now come from the persisted DB (ingested during calendar sync),
  // rather than being re-fetched live from Google Calendar on every render.
  const vaultId = account?.vault_id ?? activeWorkspaceVaultId ?? null;
  const routeAccountIdentifier = String(accountId);
  const accountPeopleId = !isDesktop()
    ? routeAccountIdentifier
    : account?.id != null
      ? String(account.id)
      : routeAccountIdentifier;
  const { data: fetchedAccountPeople, isFetched: hasFetchedPeople } =
    useAccountPeopleQuery(vaultId, accountPeopleId);
  const accountPeopleData = useMemo(
    () => fetchedAccountPeople || [],
    [fetchedAccountPeople],
  );
  const upsertPersonMutation = useUpsertPersonMutation();
  const upsertAccountPersonMutation = useUpsertAccountPersonMutation();
  const deleteAccountPersonMutation = useDeleteAccountPersonMutation();
  const peopleScope = `${vaultId}:${accountPeopleId}:${workspaceUsersProfileKey}`;
  const [identityModal, setIdentityModal] = useState<{
    scope: string;
    personId?: string;
    senderEmail?: string;
  } | null>(null);
  const [emailNames, setEmailNames] = useState<{
    scope: string;
    items: PersonNameSuggestion[];
  }>({ scope: "", items: [] });
  const [updatingEmailName, setUpdatingEmailName] = useState<string | null>(
    null,
  );
  const handleEmailNameSuggestions = useCallback(
    (items: PersonNameSuggestion[]) => {
      setEmailNames({ scope: peopleScope, items });
    },
    [peopleScope],
  );
  const suggestedPeopleNames = useMemo(
    () =>
      new Map(
        (emailNames.scope === peopleScope ? emailNames.items : []).map(
          (suggestion) => [suggestion.personId, suggestion],
        ),
      ),
    [emailNames, peopleScope],
  );

  const applyEmailName = async (suggestion: PersonNameSuggestion) => {
    if (!vaultId || updatingEmailName) return;
    setUpdatingEmailName(suggestion.personId);
    try {
      // Recheck People so a suggestion does not replace a name edited since the email loaded.
      const freshPeople = await invoke<AccountPersonRecord[]>(
        "get_account_people",
        { vaultId, accountId: accountPeopleId },
      );
      queryClient.setQueryData(
        queryKeys.people.byAccount(vaultId, accountPeopleId),
        freshPeople,
      );
      const person = freshPeople.find(
        (record) => record.person_id === suggestion.personId,
      );
      const update =
        person && emailPersonNameUpdate(suggestion, person, vaultId);
      if (!person || !update) {
        toast.info("This person has changed. Their current name was kept.");
        return;
      }
      const personId = await upsertPersonMutation.mutateAsync(update);
      if (personId !== person.person_id) {
        await upsertAccountPersonMutation.mutateAsync({
          id: person.id,
          vaultId,
          accountId: person.account_id,
          personId,
          overrideRole: person.override_role ?? null,
        });
      }
      toastSuccess("Name updated in People");
    } catch (error) {
      toastError(
        getErrorMessage(error) || "Couldn’t update this person’s name",
      );
    } finally {
      setUpdatingEmailName(null);
    }
  };

  const displayPeople = useMemo<AccountPersonRecord[]>(() => {
    return [...accountPeopleData].sort((a, b) => {
      const aName = resolvePersonDisplayName(a).toLowerCase();
      const bName = resolvePersonDisplayName(b).toLowerCase();
      return aName.localeCompare(bName);
    });
  }, [accountPeopleData]);
  const peopleWorkspace = useMemo(() => {
    const workspaceId = account?.vault_id || activeWorkspaceVaultId;
    const workspace = organizationWorkspaces?.find((item) => item.id === workspaceId);
    if (!workspace) return null;
    return {
      id: workspace.id,
      name: workspace.name,
      domain: workspace.creator_domain,
      logoUrl: withCacheBust(workspace.logo_url, workspace.updated_at),
      internalDomains: workspace.id === activeWorkspaceVaultId
        ? workspaceConfig?.calendar_domain_rules?.internal_domains ?? []
        : [],
    };
  }, [account?.vault_id, activeWorkspaceVaultId, organizationWorkspaces, workspaceConfig]);
  const peopleGroups = useMemo(
    () => groupAccountPeople(
      displayPeople,
      organizationAccounts?.map(({ account }) => account) ?? [],
      account,
      peopleWorkspace,
    ),
    [displayPeople, organizationAccounts, account, peopleWorkspace],
  );

  const commitFieldEdit = useCallback(
    (record: AccountPersonRecord) => {
      if (!vaultId || !editingField) return;
      const { field, value } = editingField;
      const trimmed = value.trim();
      void (async () => {
        if (field === "name" || field === "title") {
          const personId = await upsertPersonMutation.mutateAsync({
            id: record.person_id,
            vaultId,
            canonicalEmail: record.canonical_email,
            name:
              field === "name" ? trimmed || null : (record.person_name ?? null),
            title:
              field === "title"
                ? trimmed || null
                : (record.person_title ?? null),
            isInternal: record.is_internal,
            internalUserEmail: record.internal_user_email ?? null,
          });
          if (personId !== record.person_id) {
            await upsertAccountPersonMutation.mutateAsync({
              id: record.id,
              vaultId,
              accountId: record.account_id,
              personId,
              overrideRole: record.override_role ?? null,
            });
          }
        }
      })().catch((err) => console.debug("Failed to persist field edit:", err));
      setEditingField(null);
    },
    [editingField, upsertAccountPersonMutation, upsertPersonMutation, vaultId],
  );

  const handleSaveNewPerson = useCallback(async () => {
    const email = newPersonEmail.trim().toLowerCase();
    if (!email || !email.includes("@")) {
      toastError("Please enter a valid email address");
      return;
    }
    if (!vaultId) {
      toastError("No active workspace");
      return;
    }
    setIsSavingPerson(true);
    try {
      // Create or update the canonical Person record
      const personId = await upsertPersonMutation.mutateAsync({
        vaultId,
        canonicalEmail: email,
        name: newPersonName.trim() || null,
        title: newPersonRole.trim() || null,
      });
      // Link the person to this account
      await upsertAccountPersonMutation.mutateAsync({
        vaultId,
        accountId: accountPeopleId,
        personId,
      });
      setNewPersonEmail("");
      setNewPersonName("");
      setNewPersonRole("");
      setShowAddPersonModal(false);
      toastSuccess("Person added");
    } catch (err) {
      console.error("Failed to save person:", err);
      toastError("Failed to add person");
    } finally {
      setIsSavingPerson(false);
    }
  }, [
    accountPeopleId,
    newPersonEmail,
    newPersonName,
    newPersonRole,
    upsertAccountPersonMutation,
    upsertPersonMutation,
    vaultId,
  ]);

  const handleDeleteAccountPerson = useCallback(
    async (id: string) => {
      if (!vaultId) return;
      const ok = await askDialog("Remove this person from the account?", {
        title: "Remove Person",
        kind: "warning",
      });
      if (!ok) return;
      try {
        await deleteAccountPersonMutation.mutateAsync({
          id,
          vaultId,
          accountId: accountPeopleId,
        });
        toastSuccess("Person removed");
      } catch (err) {
        console.error("Failed to remove person:", err);
        toastError("Failed to remove person");
      }
    },
    [accountPeopleId, deleteAccountPersonMutation, vaultId],
  );

  const handleEmailPeople = useCallback(() => {
    const recipients = Array.from(
      new Set(
        displayPeople
          .map((record) => record.canonical_email.trim().toLowerCase())
          .filter((email) => email.includes("@")),
      ),
    );

    if (recipients.length === 0) {
      toastError("No people to email");
      return;
    }

    const composeUrl = new URL("https://mail.google.com/mail/");
    composeUrl.searchParams.set("view", "cm");
    composeUrl.searchParams.set("fs", "1");
    composeUrl.searchParams.set("tf", "1");
    composeUrl.searchParams.set("to", recipients.join(","));

    const accountName = account?.name?.trim();
    if (accountName) {
      composeUrl.searchParams.set("su", accountName);
    }

    void openUrl(composeUrl.toString()).catch((error) => {
      console.error("Failed to open Gmail compose:", error);
      toastError("Failed to open Gmail compose");
    });
  }, [account?.name, displayPeople]);

  // Close stage dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isInsideStageTrigger =
        !!stageDropdownRef.current && stageDropdownRef.current.contains(target);
      const isInsideStageMenu =
        !!stageMenuPortalRef.current &&
        stageMenuPortalRef.current.contains(target);
      const stageSubmenuEl = document.querySelector(
        ".account-panel__stage-submenu--portal",
      );
      const isInsideStageSubmenu =
        !!stageSubmenuEl && stageSubmenuEl.contains(target);
      if (
        !isInsideStageTrigger &&
        !isInsideStageMenu &&
        !isInsideStageSubmenu
      ) {
        setStageDropdownOpen(false);
        setStageMenuPosition(null);
        setShowStageDisqualifiedSubmenu(false);
        setStageDisqualifiedSubmenuPos(null);
        setStageDisqualifiedAnchorRect(null);
      }
    };
    if (stageDropdownOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [stageDropdownOpen]);

  const openPriorityDropdown = useCallback(
    (e: React.MouseEvent) => {
      if (!account) return;
      e.stopPropagation();
      if (priorityDropdownAccountId === account.id) {
        setPriorityDropdownAccountId(null);
        setPriorityDropdownPos(null);
        return;
      }
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setPriorityDropdownPos({ top: rect.bottom + 4, left: rect.left });
      setPriorityDropdownAccountId(account.id);
    },
    [account, priorityDropdownAccountId],
  );

  const closePriorityDropdown = useCallback(() => {
    setPriorityDropdownAccountId(null);
    setPriorityDropdownPos(null);
  }, []);

  // Close priority dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isInsideMenu =
        !!priorityDropdownRef.current &&
        priorityDropdownRef.current.contains(target);
      const isInsideTrigger =
        !!priorityTriggerRef.current &&
        priorityTriggerRef.current.contains(target);
      if (!isInsideMenu && !isInsideTrigger) {
        closePriorityDropdown();
      }
    };
    if (priorityDropdownAccountId !== null) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [priorityDropdownAccountId, closePriorityDropdown]);

  const computeAnchoredMenuPosition = useCallback(
    (anchorRect: DOMRect, menuWidth: number) => {
      const viewportWidth = window.innerWidth;
      const viewportPadding = 8;
      const gap = 6;
      const safeBottom = getSafeViewportBottom();

      const availableBelow = safeBottom - (anchorRect.bottom + gap);
      const availableAbove = anchorRect.top - gap - viewportPadding;
      const openAbove = availableBelow < 160 && availableAbove > availableBelow;

      const maxHeight = openAbove
        ? Math.max(140, Math.min(360, availableAbove))
        : Math.max(140, Math.min(360, availableBelow));

      const top = openAbove
        ? Math.max(viewportPadding, anchorRect.top - gap - maxHeight)
        : Math.min(
            Math.max(viewportPadding, anchorRect.bottom + gap),
            safeBottom - maxHeight,
          );

      const desiredLeft = anchorRect.left;
      const left = Math.min(
        Math.max(viewportPadding, desiredLeft),
        viewportWidth - menuWidth - viewportPadding,
      );

      return { top, left, maxHeight };
    },
    [getSafeViewportBottom],
  );

  const showStageDisqualifiedSubmenuNow = useCallback(() => {
    if (stageDisqualifiedSubmenuTimeoutRef.current) {
      clearTimeout(stageDisqualifiedSubmenuTimeoutRef.current);
    }
    const anchorEl = stageDisqualifiedAnchorRef.current;
    if (!anchorEl) return;

    const rect = anchorEl.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const safeBottom = getSafeViewportBottom();
    const viewportPadding = 8;
    const horizontalGap = 6;
    const submenuWidth = 200;

    const fitsRight =
      rect.right + horizontalGap + submenuWidth <=
      viewportWidth - viewportPadding;
    const left = fitsRight
      ? rect.right + horizontalGap
      : Math.max(viewportPadding, rect.left - submenuWidth - horizontalGap);

    const top = Math.min(Math.max(viewportPadding, rect.top), safeBottom - 140);
    setStageDisqualifiedAnchorRect({ top: rect.top, bottom: rect.bottom });
    setStageDisqualifiedSubmenuPos({ top, left, maxHeight: null });
    setStageDisqualifiedSubmenuSide(fitsRight ? "right" : "left");
    setShowStageDisqualifiedSubmenu(true);
  }, [getSafeViewportBottom]);

  useEffect(() => {
    if (!showStageDisqualifiedSubmenu || !stageDisqualifiedSubmenuPos) return;
    if (
      !stageDisqualifiedSubmenuPortalRef.current ||
      !stageDisqualifiedAnchorRect
    )
      return;

    const padding = 8;
    const safeBottom = getSafeViewportBottom();
    const submenuRect =
      stageDisqualifiedSubmenuPortalRef.current.getBoundingClientRect();
    const naturalHeight = submenuRect.height;
    const availableHeight = Math.max(80, safeBottom - padding * 2);

    let nextMaxHeight: number | null = null;
    let nextTop: number;

    if (naturalHeight <= availableHeight) {
      nextTop = Math.min(
        Math.max(padding, stageDisqualifiedAnchorRect.top),
        safeBottom - naturalHeight - padding,
      );
    } else {
      nextMaxHeight = availableHeight;
      nextTop = padding;
    }

    if (
      Math.abs(nextTop - stageDisqualifiedSubmenuPos.top) > 0.5 ||
      nextMaxHeight !== stageDisqualifiedSubmenuPos.maxHeight
    ) {
      setStageDisqualifiedSubmenuPos({
        ...stageDisqualifiedSubmenuPos,
        top: nextTop,
        maxHeight: nextMaxHeight,
      });
    }
  }, [
    showStageDisqualifiedSubmenu,
    stageDisqualifiedSubmenuPos,
    stageDisqualifiedAnchorRect,
    getSafeViewportBottom,
  ]);

  const hideStageDisqualifiedSubmenu = useCallback(() => {
    if (stageDisqualifiedSubmenuTimeoutRef.current) {
      clearTimeout(stageDisqualifiedSubmenuTimeoutRef.current);
    }
    stageDisqualifiedSubmenuTimeoutRef.current = setTimeout(() => {
      setShowStageDisqualifiedSubmenu(false);
      setStageDisqualifiedSubmenuPos(null);
    }, 450);
  }, []);

  const cancelHideStageDisqualifiedSubmenu = useCallback(() => {
    if (stageDisqualifiedSubmenuTimeoutRef.current) {
      clearTimeout(stageDisqualifiedSubmenuTimeoutRef.current);
    }
  }, []);

  // Handle stage change
  const handleStageChange = async (newStage: AccountStage, reason?: string) => {
    if (!account) return;
    const nextDisqualifiedReason =
      newStage === "Disqualified"
        ? (reason ?? account.disqualified_reason)
        : null;
    setStageDropdownOpen(false);
    setShowStageDisqualifiedSubmenu(false);
    setStageDisqualifiedSubmenuPos(null);
    setStageDisqualifiedAnchorRect(null);
    try {
      await updateAccountMutation.mutateAsync({
        accountId: account.id,
        updates: {
          name: account.name,
          domain: account.domain || null,
          industry: account.industry || null,
          stage: newStage,
          disqualifiedReason: nextDisqualifiedReason,
        },
      });
      // Dispatch event to notify other components
      window.dispatchEvent(
        new CustomEvent("account-updated", {
          detail: { accountId: account.id, source: "account-overview" },
        }),
      );
    } catch (error) {
      console.error("Failed to update stage:", error);
      toastError("Failed to update stage");
    }
  };

  const handleDisqualifiedReasonSelect = async (reason: string) => {
    await handleStageChange("Disqualified", reason || undefined);
  };

  const handleInlinePriorityChange = useCallback(
    async (
      _accountId: number | string,
      newPriority: AccountPriority | null,
    ) => {
      if (!account) return;
      closePriorityDropdown();

      try {
        await updateAccountMutation.mutateAsync({
          accountId: account.id,
          updates: { priority: newPriority },
        });
        window.dispatchEvent(
          new CustomEvent("account-updated", {
            detail: { accountId: account.id, source: "account-overview" },
          }),
        );
      } catch (error) {
        console.error("Failed to update priority:", error);
        toastError("Failed to update priority");
      }
    },
    [account, closePriorityDropdown, updateAccountMutation],
  );

  const persistCustomProperties = useCallback(
    async (nextProperties: readonly AccountCustomProperty[]) => {
      if (!account) return;

      const propertiesWithValidNames = restoreBlankPersistedPropertyNames(
        nextProperties,
        accountCustomProperties,
      );
      const normalized = normalizeCustomPropertyList(propertiesWithValidNames);
      const nextSerialized = serializeAccountCustomProperties(normalized);
      const currentSerialized = serializeAccountCustomProperties(
        accountCustomProperties,
      );
      propertyDraftsRef.current = normalized;
      setPropertyDrafts(normalized);

      if (nextSerialized === currentSerialized) return;

      setIsSavingProperties(true);
      try {
        await updateAccountMutation.mutateAsync({
          accountId: account.id,
          updates: {
            customProperties: nextSerialized,
          },
        });
        window.dispatchEvent(
          new CustomEvent("account-updated", {
            detail: { accountId: account.id, source: "account-properties" },
          }),
        );
      } catch (error) {
        console.error("Failed to update account properties:", error);
        toastError("Failed to update properties");
        propertyDraftsRef.current = accountCustomProperties;
        setPropertyDrafts(accountCustomProperties);
      } finally {
        setIsSavingProperties(false);
      }
    },
    [account, accountCustomProperties, updateAccountMutation],
  );

  const handleProspectStatusChange = useCallback(
    async (nextStatus: ProspectStatus) => {
      const currentProperties = propertyDraftsRef.current;
      let foundStatus = false;
      const nextProperties = currentProperties.map((property) => {
        if (property.key !== PROSPECT_PROPERTY_KEYS.status) return property;
        foundStatus = true;
        return { ...property, value: nextStatus };
      });

      if (!foundStatus) {
        nextProperties.push({
          id: createCustomPropertyId(),
          key: PROSPECT_PROPERTY_KEYS.status,
          value: nextStatus,
        });
      }

      await persistCustomProperties(nextProperties);
    },
    [persistCustomProperties],
  );

  const handleAddCustomProperty = useCallback(() => {
    setPropertyDrafts((prev) => {
      const next = [
        ...prev,
        { id: createCustomPropertyId(), key: "", value: "" },
      ];
      propertyDraftsRef.current = next;
      return next;
    });
  }, []);

  const handleCustomPropertyChange = useCallback(
    (propertyId: string, field: "key" | "value", value: string) => {
      setPropertyDrafts((prev) => {
        const next = prev.map((property) =>
          property.id === propertyId
            ? { ...property, [field]: value }
            : property,
        );
        propertyDraftsRef.current = next;
        return next;
      });
    },
    [],
  );

  const handleCustomPropertyKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void persistCustomProperties(propertyDraftsRef.current);
        event.currentTarget.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        propertyDraftsRef.current = accountCustomProperties;
        setPropertyDrafts(accountCustomProperties);
        setPropertiesDropdownOpen(false);
        setPropertiesDropdownPosition(null);
        event.currentTarget.blur();
      }
    },
    [accountCustomProperties, persistCustomProperties],
  );

  const handleCustomPropertyMultilineKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      propertyDraftsRef.current = accountCustomProperties;
      setPropertyDrafts(accountCustomProperties);
      setPropertiesDropdownOpen(false);
      setPropertiesDropdownPosition(null);
      event.currentTarget.blur();
    },
    [accountCustomProperties],
  );

  const handleCustomPropertyBlur = useCallback(() => {
    window.setTimeout(() => {
      const activeElement = document.activeElement;
      if (
        activeElement &&
        propertiesDropdownRef.current?.contains(activeElement)
      ) {
        return;
      }

      void persistCustomProperties(propertyDraftsRef.current);
    }, 0);
  }, [persistCustomProperties]);

  const handleDeleteCustomProperty = useCallback(
    (propertyId: string) => {
      const next = propertyDraftsRef.current.filter(
        (property) => property.id !== propertyId,
      );
      void persistCustomProperties(next);
    },
    [persistCustomProperties],
  );

  const handleCopyCustomProperty = useCallback(
    async (property: AccountCustomProperty) => {
      const value = property.value.trim();
      if (!value) return;

      try {
        await writeClipboardText(value);
        toastSuccess("Property copied");
      } catch (error) {
        console.error("Failed to copy property:", error);
        toastError("Failed to copy property");
      }
    },
    [],
  );

  const closePropertiesEditor = useCallback(() => {
    void persistCustomProperties(propertyDraftsRef.current);
    setPropertiesDropdownOpen(false);
    setPropertiesDropdownPosition(null);
  }, [persistCustomProperties]);

  const openPropertiesDropdown = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();

      if (propertiesDropdownOpen) {
        closePropertiesEditor();
        return;
      }

      if (
        !isTrackedProspect &&
        accountCustomProperties.length === 0 &&
        propertyDrafts.length === 0
      ) {
        const next = [{ id: createCustomPropertyId(), key: "", value: "" }];
        propertyDraftsRef.current = next;
        setPropertyDrafts(next);
      }

      if (isTrackedProspect) {
        setPropertiesDropdownPosition(null);
      } else {
        const rect = event.currentTarget.getBoundingClientRect();
        const menuWidth = Math.min(420, window.innerWidth - 16);
        setPropertiesDropdownPosition({
          ...computeAnchoredMenuPosition(rect, menuWidth),
          width: menuWidth,
        });
      }
      setPropertiesDropdownOpen(true);
    },
    [
      accountCustomProperties.length,
      closePropertiesEditor,
      computeAnchoredMenuPosition,
      isTrackedProspect,
      propertiesDropdownOpen,
      propertyDrafts,
    ],
  );

  useEffect(() => {
    if (!propertiesDropdownOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isInsideTrigger =
        !!propertiesTriggerRef.current &&
        propertiesTriggerRef.current.contains(target);
      const isInsideMenu =
        !!propertiesDropdownRef.current &&
        propertiesDropdownRef.current.contains(target);

      if (!isInsideTrigger && !isInsideMenu) {
        void persistCustomProperties(propertyDraftsRef.current);
        setPropertiesDropdownOpen(false);
        setPropertiesDropdownPosition(null);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        closePropertiesEditor();
      }
    };
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [closePropertiesEditor, persistCustomProperties, propertiesDropdownOpen]);

  const updateAssignees = useCallback(
    async (nextAssignees: string[]) => {
      if (!account) return;
      const dedupedAssignees = Array.from(
        new Set(
          nextAssignees.map((assignee) => assignee.trim()).filter(Boolean),
        ),
      );

      try {
        await updateAccountAssigneesMutation.mutateAsync({
          accountId: account.id,
          assignees: dedupedAssignees,
        });
      } catch (error) {
        console.error("Failed to update assignees:", error);
        toastError("Failed to update assignees");
      }
    },
    [account, updateAccountAssigneesMutation],
  );

  const orgUsersByEmail = useMemo(() => {
    const map = new Map<string, OrgUser>();
    combinedOrgUsers.forEach((user) => map.set(user.email.toLowerCase(), user));
    return map;
  }, [combinedOrgUsers]);

  const getCommentAuthorLabel = useCallback(
    (email: string | null): string => {
      const trimmed = email?.trim() ?? "";
      if (!trimmed) return "Unknown";
      const normalized = trimmed.toLowerCase();
      if (
        currentUserInfo &&
        normalized === currentUserInfo.email.toLowerCase()
      ) {
        return resolveDisplayName(currentUserInfo.name, currentUserInfo.email);
      }
      const orgUser = orgUsersByEmail.get(normalized);
      return resolveDisplayName(orgUser?.name, trimmed);
    },
    [currentUserInfo, orgUsersByEmail],
  );

  const getAssigneeDisplayName = useCallback(
    (email: string) => {
      const normalized = email.toLowerCase();
      const override = assigneeNameOverrides[normalized];
      if (override) return override;
      if (
        currentUserInfo &&
        normalized === currentUserInfo.email.toLowerCase()
      ) {
        return resolveDisplayName(currentUserInfo.name, currentUserInfo.email);
      }
      const match = orgUsersByEmail.get(normalized);
      return resolveDisplayName(match?.name, email);
    },
    [assigneeNameOverrides, currentUserInfo, orgUsersByEmail],
  );

  // Handle adding a new pinned resource
  const handleSavePin = async () => {
    if (isSavingPin) return;
    if (!newPinUrl.trim()) {
      toastError("Please enter a URL");
      return;
    }

    let url = newPinUrl.trim();
    // Add https:// if no protocol
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      url = "https://" + url;
    }

    setIsSavingPin(true);
    const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const fallbackTitle = getPinnedLinkFallbackTitle(url);
    const now = Math.floor(Date.now() / 1000);
    const pinQueryKey = queryKeys.accounts.pinnedResources(accountId);
    const previousPins =
      queryClient.getQueryData<PinnedResourceWithSession[]>(pinQueryKey);
    const optimisticPin: PinnedResourceWithSession = {
      id,
      resource_type: "source",
      title: fallbackTitle,
      content: "",
      url,
      timestamp: now,
      session_id: null,
      session_title: null,
      calendar_event_summary: null,
      session_created_at: now,
    };

    void queryClient.cancelQueries({ queryKey: pinQueryKey });
    queryClient.setQueryData<PinnedResourceWithSession[]>(
      pinQueryKey,
      (old = []) => [optimisticPin, ...old.filter((pin) => pin.id !== id)],
    );
    setNewPinUrl("");
    setShowAddPinModal(false);

    try {
      await invoke("save_account_pinned_resource", {
        id,
        accountId,
        resourceType: "source",
        title: fallbackTitle,
        content: "",
        url,
      });

      void queryClient.invalidateQueries({ queryKey: pinQueryKey });
      void (async () => {
        try {
          const fetchedTitle = await invoke<string>("fetch_page_title", {
            url,
          });
          const title = normalizePinnedLinkTitle(fetchedTitle, fallbackTitle);
          if (title === fallbackTitle) return;

          const currentPins =
            queryClient.getQueryData<PinnedResourceWithSession[]>(pinQueryKey);
          const currentPin = currentPins?.find((pin) => pin.id === id);
          if (!currentPin || currentPin.title !== fallbackTitle) return;

          queryClient.setQueryData<PinnedResourceWithSession[]>(
            pinQueryKey,
            (old = []) =>
              old.map((pin) => (pin.id === id ? { ...pin, title } : pin)),
          );
          window.dispatchEvent(
            new CustomEvent("pin-renamed", {
              detail: { id, title },
            }),
          );

          try {
            await invoke("update_pinned_resource_title", { id, title });
            void queryClient.invalidateQueries({ queryKey: pinQueryKey });
          } catch (error) {
            console.error(
              "Failed to update fetched pinned resource title:",
              error,
            );
            queryClient.setQueryData<PinnedResourceWithSession[]>(
              pinQueryKey,
              (old = []) =>
                old.map((pin) =>
                  pin.id === id && pin.title === title
                    ? { ...pin, title: fallbackTitle }
                    : pin,
                ),
            );
          }
        } catch {
          // Keep the locally saved hostname/title fallback.
        }
      })();

      toastSuccess("Link pinned");
    } catch (error) {
      console.error("Failed to save pinned resource:", error);
      queryClient.setQueryData<PinnedResourceWithSession[]>(
        pinQueryKey,
        previousPins ?? [],
      );
      setNewPinUrl(url);
      setShowAddPinModal(true);
      toastError("Failed to save pinned resource");
    } finally {
      setIsSavingPin(false);
    }
  };

  const handleSaveFilePin = async () => {
    if (isSavingPin) return;
    if (!newPinFile) {
      toastError("Please choose a file");
      return;
    }
    if (!vaultId) {
      toastError("Select a workspace before uploading a file");
      return;
    }
    if (newPinFile.size === 0) {
      toastError("The selected file is empty");
      return;
    }
    if (newPinFile.size > MAX_PINNED_FILE_BYTES) {
      toastError("Files must be 20 MB or smaller");
      return;
    }

    setIsSavingPin(true);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    const now = Math.floor(Date.now() / 1000);
    const pinQueryKey = queryKeys.accounts.pinnedResources(accountId);
    const previousPins =
      queryClient.getQueryData<PinnedResourceWithSession[]>(pinQueryKey);
    let uploadedUrl: string | null = null;

    try {
      const dataBase64 = await readFileAsBase64(newPinFile);
      const contentType = newPinFile.type || "application/octet-stream";
      uploadedUrl = await invoke<string>("upload_pinned_resource_file", {
        vaultId,
        fileName: newPinFile.name,
        contentType,
        dataBase64,
      });

      const content = `${contentType} · ${formatPinnedFileSize(newPinFile.size)}`;
      const optimisticPin: PinnedResourceWithSession = {
        id,
        resource_type: "file",
        title: newPinFile.name,
        content,
        url: uploadedUrl,
        timestamp: now,
        session_id: null,
        session_title: null,
        calendar_event_summary: null,
        session_created_at: now,
      };

      void queryClient.cancelQueries({ queryKey: pinQueryKey });
      queryClient.setQueryData<PinnedResourceWithSession[]>(
        pinQueryKey,
        (old = []) => [optimisticPin, ...old.filter((pin) => pin.id !== id)],
      );

      await invoke("save_account_pinned_resource", {
        id,
        accountId,
        resourceType: "file",
        title: newPinFile.name,
        content,
        url: uploadedUrl,
      });

      setNewPinFile(null);
      if (pinFileInputRef.current) pinFileInputRef.current.value = "";
      setShowAddPinModal(false);
      void queryClient.invalidateQueries({ queryKey: pinQueryKey });
      toastSuccess("File pinned");
    } catch (error) {
      console.error("Failed to upload pinned resource file:", error);
      queryClient.setQueryData<PinnedResourceWithSession[]>(
        pinQueryKey,
        previousPins ?? [],
      );
      if (uploadedUrl) {
        void invoke("delete_pinned_resource_files", {
          vaultId,
          urls: [uploadedUrl],
        }).catch((cleanupError) =>
          console.warn(
            "Failed to clean up uploaded pinned file:",
            cleanupError,
          ),
        );
      }
      toastError("Failed to upload file");
    } finally {
      setIsSavingPin(false);
    }
  };

  const resolvePinnedResourceUrl = async (resource: PinnedResourceWithSession) => {
    if (resource.resource_type === "file" && resource.url) {
      return resolvePinnedFileUrl(resource.url);
    }
    return resource.url!;
  };

  const openPinnedResource = async (resource: PinnedResourceWithSession) => {
    try {
      await openUrl(await resolvePinnedResourceUrl(resource));
    } catch {
      toastError("Failed to open pinned file. Please retry.");
    }
  };

  // Handle deleting a pinned resource
  const handleDeletePin = async (pin: PinnedResourceWithSession) => {
    const isFile = pin.resource_type === "file";
    const ok = await askDialog(
      `Delete this pinned ${isFile ? "file" : "link"}?`,
      {
        title: isFile ? "Delete File" : "Delete Link",
        kind: "warning",
      },
    );
    if (!ok) return;

    try {
      await invoke("delete_pinned_resource", { id: pin.id });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.pinnedResources(accountId),
      });
      if (isFile && pin.url) {
        void invoke("delete_pinned_resource_files", {
          vaultId,
          urls: [pin.url],
        }).catch((error) =>
          console.warn("Failed to delete pinned file from storage:", error),
        );
      }
      toastSuccess("Pin removed");
    } catch (error) {
      console.error("Failed to delete pin:", error);
      toastError("Failed to remove pin");
    }
  };

  const handleExportPinnedResources = useCallback(async () => {
    if (!pinnedResources.length) {
      toastError("No pinned resources to export");
      return;
    }

    setIsExportingPins(true);
    const loadingToastId = toast.loading("Generating pinned notes markdown...");
    try {
      const markdown = await invoke<string>(
        "generate_account_pinned_notes_markdown",
        {
          accountId,
          accountName: account?.name || "Account",
        },
      );

      try {
        await writeClipboardText(markdown);
      } catch {
        await navigator.clipboard.writeText(markdown);
      }

      toast.dismiss(loadingToastId);
      toastSuccess("Pinned resources copied as markdown");
    } catch (error) {
      console.error("Failed to export pinned resources:", error);
      toast.dismiss(loadingToastId);
      toastError("Failed to export pinned resources");
    } finally {
      setIsExportingPins(false);
    }
  }, [account?.name, accountId, pinnedResources.length]);

  const handleExportAccountHandoff = useCallback(async () => {
    if (!accountId) {
      return;
    }

    setIsExportingHandoff(true);
    const loadingToastId = toast.loading(
      "Generating full account handoff markdown...",
    );
    try {
      const markdown = await invoke<string>(
        "generate_account_handoff_markdown",
        {
          accountId,
        },
      );

      const filePath = await saveDialog({
        defaultPath: sanitizeFilename(account?.name || "account", "handoff"),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });

      if (!filePath) {
        toast.dismiss(loadingToastId);
        return;
      }

      await invoke("export_markdown_to_file", {
        path: filePath,
        content: markdown,
      });

      toast.dismiss(loadingToastId);
      toastSuccess("Account handoff exported");
    } catch (error) {
      console.error("Failed to export account handoff:", error);
      toast.dismiss(loadingToastId);
      toastError("Failed to export account handoff");
    } finally {
      setIsExportingHandoff(false);
    }
  }, [account?.name, accountId]);

  // Handle editing a pinned resource title
  const handleStartEditPin = (pin: PinnedResourceWithSession) => {
    setEditingPinId(pin.id);
    setEditingPinTitle(pin.title);
  };

  const handleSaveEditPin = async () => {
    if (!editingPinId || !editingPinTitle.trim()) {
      setEditingPinId(null);
      return;
    }

    try {
      await invoke("update_pinned_resource_title", {
        id: editingPinId,
        title: editingPinTitle.trim(),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.pinnedResources(accountId),
      });
      // Notify other components that a pin was renamed
      window.dispatchEvent(
        new CustomEvent("pin-renamed", {
          detail: { id: editingPinId, title: editingPinTitle.trim() },
        }),
      );
      setEditingPinId(null);
      toastSuccess("Pin renamed");
    } catch (error) {
      console.error("Failed to update pin:", error);
      toastError("Failed to rename pin");
    }
  };

  const handleCancelEditPin = () => {
    setEditingPinId(null);
    setEditingPinTitle("");
  };

  const loadUpcomingMeetings = useCallback(
    async (options: { forceRefresh?: boolean } = {}) => {
      setIsLoadingUpcoming(true);
      if (!upcomingCacheRef.current) {
        setUpcomingError(null);
      }
      try {
        const events = await getUpcomingCalendarEvents({
          maxResults: 50,
          forceRefresh: options.forceRefresh,
        });
        setUpcomingMeetings(events);
        upcomingCacheRef.current = events;
        setUpcomingError(null);
      } catch (error) {
        console.error("Failed to load upcoming meetings:", error);
        if (upcomingCacheRef.current) {
          setUpcomingMeetings(upcomingCacheRef.current);
        } else {
          setUpcomingError("Calendar unavailable");
        }
      } finally {
        setIsLoadingUpcoming(false);
      }
    },
    [],
  );

  // Listen for account updates to refresh data
  useEffect(() => {
    const handleAccountUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<{
        accountId: number | string;
        source?: string;
      }>;
      if (customEvent.detail?.accountId !== accountId) return;
      if (customEvent.detail?.source === "account-overview") return;
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.detail(accountId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.sessions(accountId),
      });
    };

    window.addEventListener("account-updated", handleAccountUpdated);
    return () =>
      window.removeEventListener("account-updated", handleAccountUpdated);
  }, [accountId, queryClient]);

  const formatSessionDateTime = (
    session: Session,
  ): { date: string; time: string } => {
    const dateObj = new Date(getSessionStartTime(session, calendarEventTimes));

    const result = {
      date: dateObj.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      }),
      time: dateObj.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }),
    };

    return result;
  };

  const formatDuration = (seconds: number | null) => {
    if (!seconds) return "";
    const mins = Math.floor(seconds / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remainingMins = mins % 60;
    return `${hours}h ${remainingMins}m`;
  };

  const handleJoinVideoMeeting = async (session: Session) => {
    const eventId = session.calendar_event_id?.trim();
    if (!eventId) return;

    try {
      const result = await refreshLinkedCalendarEvent(session.id, eventId);
      if (result.status !== "linked") {
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.detail(accountId),
        });
        queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.sessions(accountId),
        });
      }

      if (result.status === "unlinked") {
        toastError("Calendar event was removed.");
        return;
      }
      if (result.status === "cancelled") {
        toastError("This meeting was cancelled.");
        return;
      }
      if (result.status === "declined") {
        toastError("This meeting was declined.");
        return;
      }
      if (result.status === "deleted") {
        toastError("This calendar event was deleted.");
        return;
      }

      const joinUrl = result.event?.hangout_link?.trim();
      if (!joinUrl) {
        toastError("No video meeting link is available for this event.");
        return;
      }

      await openUrl(joinUrl);
    } catch (error) {
      console.error("Failed to open video meeting:", error);
      toastError("Failed to open video meeting.");
    }
  };

  const formatDealValue = (value: number | null): string | null => {
    if (value === null || value === undefined) return null;
    if (value >= 1000000) {
      return `$${(value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1)}M`;
    }
    if (value >= 1000) {
      return `$${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}K`;
    }
    return `$${value.toLocaleString()}`;
  };

  const formatUpcomingTime = (isoTime: string) => {
    const date = new Date(isoTime);
    return date.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  };

  const linkedEventIds = new Set(
    sessions
      .map((session) => session.calendar_event_id)
      .filter((id): id is string => Boolean(id)),
  );

  const upcomingUnlinkedMeetings = upcomingMeetings.filter(
    (event) => !linkedEventIds.has(event.id),
  );
  const hasUpcomingCache = upcomingMeetings.length > 0;

  const linkableExistingMeetings = useMemo(() => {
    const currentAccountId = String(account?.id ?? accountId);
    return (existingMeetingsPage?.sessions ?? []).filter(
      (session) => String(session.account_id ?? "") !== currentAccountId,
    );
  }, [account?.id, accountId, existingMeetingsPage?.sessions]);

  // Check if an event likely belongs to this account based on attendee domains or title
  const eventMatchesAccount = useCallback(
    (event: CalendarEvent): boolean => {
      if (!account) return false;

      const accountDomains = parseAccountDomains(account.domain)
        .map(normalizeDomainForComparison)
        .filter(Boolean);
      if (accountDomains.length > 0) {
        for (const attendee of event.attendees) {
          const emailDomainRaw = attendee.email.split("@")[1];
          if (!emailDomainRaw) continue;
          const emailDomain = normalizeDomainForComparison(emailDomainRaw);
          if (accountDomains.includes(emailDomain)) {
            return true;
          }
        }
      }

      // Check if account name appears in event summary
      const summaryLower = (event.summary || "").toLowerCase();
      const accountNameLower = account.name.toLowerCase();
      if (summaryLower.includes(accountNameLower)) {
        return true;
      }

      return false;
    },
    [account],
  );

  // Filter by search and sort suggested matches to top
  const filteredUpcomingMeetings = useMemo(() => {
    const existingCalendarEventIds = new Set(
      linkableExistingMeetings
        .map((session) => session.calendar_event_id)
        .filter((id): id is string => Boolean(id)),
    );
    let filtered = upcomingUnlinkedMeetings.filter(
      (event) => !existingCalendarEventIds.has(event.id),
    );
    if (upcomingSearch.trim()) {
      const query = upcomingSearch.toLowerCase();
      filtered = filtered.filter((event) =>
        (event.summary || "").toLowerCase().includes(query),
      );
    }
    // Sort: suggested matches first
    return [...filtered].sort((a, b) => {
      const aMatches = eventMatchesAccount(a);
      const bMatches = eventMatchesAccount(b);
      if (aMatches && !bMatches) return -1;
      if (!aMatches && bMatches) return 1;
      return 0;
    });
  }, [
    upcomingUnlinkedMeetings,
    upcomingSearch,
    eventMatchesAccount,
    linkableExistingMeetings,
  ]);

  const [linkCopied, setLinkCopied] = useState(false);
  const linkCopiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const handleCopyAccountLink = useCallback(async () => {
    try {
      const accountRouteParam = account?.slug || accountId;
      const link = buildAccountShareLink(accountRouteParam);
      try {
        await writeClipboardText(link);
      } catch (err) {
        await navigator.clipboard.writeText(link);
      }
      setLinkCopied(true);
      toastSuccess("Account link copied");
      if (linkCopiedTimeoutRef.current) {
        clearTimeout(linkCopiedTimeoutRef.current);
      }
      linkCopiedTimeoutRef.current = setTimeout(() => {
        setLinkCopied(false);
        linkCopiedTimeoutRef.current = null;
      }, 2000);
    } catch (error) {
      console.error("Failed to copy account link:", error);
      toastError("Failed to copy account link");
    }
  }, [account?.slug, accountId]);

  useEffect(() => {
    return () => {
      if (linkCopiedTimeoutRef.current) {
        clearTimeout(linkCopiedTimeoutRef.current);
      }
    };
  }, []);

  const handleLinkUpcomingMeeting = async (event: CalendarEvent) => {
    setLinkingEventId(event.id);
    try {
      // Check if this calendar event is already linked to a session on this account.
      const existingOnAccount = sessions.find(
        (s) => s.calendar_event_id === event.id,
      );
      if (existingOnAccount) {
        toastSuccess("Meeting already linked");
        setShowUpcomingModal(false);
        setLinkingEventId(null);
        return;
      }

      // Check if a session already exists for this calendar event (e.g. linked
      // from another device or auto-linked to a different/no account). If so,
      // just re-link it to this account instead of creating a duplicate.
      const existingSession = await invoke<{ id: string | number } | null>(
        "find_session_by_calendar_event",
        { eventId: event.id },
      ).catch(() => null);

      if (existingSession) {
        await invoke("link_session_to_account", {
          sessionId: existingSession.id,
          accountId,
        });
      } else {
        // Atomic create: session + account link + calendar link in one mutation.
        await invoke<string>("create_session", {
          title: event.summary || null,
          accountId,
          calendarEventId: event.id,
          calendarEventSummary: event.summary,
          calendarEventStart: event.start,
          calendarEventEnd: event.end,
          metadata: JSON.stringify({
            startTime: event.start,
            endTime: event.end,
            calendarEventId: event.id,
            calendarEventSummary: event.summary,
            source: "calendar",
          }),
        });
      }

      // Close modal immediately — refreshes happen in the background.
      setShowUpcomingModal(false);
      setLinkingEventId(null);
      toastSuccess("Meeting linked to account");

      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.sessions(accountId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.detail(accountId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
      void queryClient.invalidateQueries({ queryKey: ["home"] });
      void queryClient.refetchQueries({ queryKey: ["home"], type: "active" });
      window.dispatchEvent(new CustomEvent("session-updated"));
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
    } catch (error) {
      console.error("Failed to link upcoming meeting:", error);
      toastError("Failed to link meeting");
      setLinkingEventId(null);
    }
  };

  const handleLinkExistingMeeting = async (session: Session) => {
    setLinkingSessionId(session.id);
    try {
      await invoke("link_session_to_account", {
        sessionId: session.id,
        accountId,
      });

      setShowUpcomingModal(false);
      setUpcomingSearch("");
      toastSuccess("Meeting linked to account");

      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.sessions(accountId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.detail(accountId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
      void queryClient.invalidateQueries({ queryKey: ["home"] });
      void queryClient.refetchQueries({ queryKey: ["home"], type: "active" });
      window.dispatchEvent(new CustomEvent("session-updated"));
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
    } catch (error) {
      console.error("Failed to link existing meeting:", error);
      toastError("Failed to link meeting");
    } finally {
      setLinkingSessionId(null);
    }
  };

  if (isLoading) {
    return (
      <div className="account-panel">
        <div className="account-panel__empty-state">
          <button
            className="account-panel__back"
            onClick={onClose}
            aria-label={`Back to ${collectionLabel.toLowerCase()}`}
          >
            <ArrowLeftIcon width={16} height={16} />
            <span>Back to {collectionLabel}</span>
          </button>
        </div>
      </div>
    );
  }

  if (!account && (!hasFetchedAccount || isWorkspaceConfigPending)) {
    return (
      <div className="account-panel">
        <div className="account-panel__empty-state">
          <button
            className="account-panel__back"
            onClick={onClose}
            aria-label={`Back to ${collectionLabel.toLowerCase()}`}
          >
            <ArrowLeftIcon width={16} height={16} />
            <span>Back to {collectionLabel}</span>
          </button>
        </div>
      </div>
    );
  }

  if (!account) {
    return (
      <div className="account-panel">
        <div className="account-panel__empty-state">
          <button
            className="account-panel__back"
            onClick={onClose}
            aria-label={`Back to ${collectionLabel.toLowerCase()}`}
          >
            <ArrowLeftIcon width={16} height={16} />
            <span>Back to {collectionLabel}</span>
          </button>
          <div className="error-state-card">
            <ErrorStateAnimatedLogo />
            <h2 className="error-state-title">
              Account not found
            </h2>
            <p className="error-state-message">
              {loadError || "We couldn't find what you're looking for"}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const totalDuration = sessions.reduce(
    (sum, s) => sum + (s.total_duration || 0),
    0,
  );
  const primaryDomain = getPrimaryAccountDomain(account.domain);
  const visiblePropertyCount = accountCustomProperties.filter(
    (property) => property.key !== PROSPECT_PROPERTY_KEYS.tracking,
  ).length;
  const propertiesButton = (
    <div className="account-panel__meta-item account-panel__meta-item--no-separator account-panel__properties-dropdown">
      <button
        ref={propertiesTriggerRef}
        type="button"
        className={`account-panel__properties-trigger ${propertiesDropdownOpen ? "is-open" : ""}`}
        onClick={openPropertiesDropdown}
        aria-expanded={propertiesDropdownOpen}
        aria-haspopup="dialog"
        aria-controls={isTrackedProspect ? "prospect-detail-attributes-drawer" : undefined}
      >
        <LuTableProperties width={13} height={13} />
        {visiblePropertyCount > 0 ? (
          <>
            <span className="account-panel__properties-trigger-label">
              {isTrackedProspect ? "Research & attributes" : "Properties"}
            </span>
            <span className="account-panel__properties-count-chip">
              {visiblePropertyCount}
            </span>
          </>
        ) : (
          <span className="account-panel__properties-trigger-label">
            Add {isTrackedProspect ? "attribute" : "property"}
          </span>
        )}
      </button>
    </div>
  );
  const rawProspectStatus = isTrackedProspect
    ? getAccountProperty(account, PROSPECT_PROPERTY_KEYS.status) || "New"
    : "";
  const prospectStatus: ProspectStatus = PROSPECT_STATUSES.includes(
    rawProspectStatus as ProspectStatus,
  )
    ? (rawProspectStatus as ProspectStatus)
    : "New";
  const prospectScore = isTrackedProspect
    ? getAccountProperty(account, PROSPECT_PROPERTY_KEYS.score)
    : "";
  const prospectSource = isTrackedProspect
    ? getAccountProperty(account, PROSPECT_PROPERTY_KEYS.source)
    : "";
  const prospectEnrichment = isTrackedProspect
    ? getAccountProperty(account, PROSPECT_PROPERTY_KEYS.enrichment)
    : "";

  const renderPropertyRows = () =>
    propertyDrafts.map((property, index) => property.key === PROSPECT_PROPERTY_KEYS.tracking ? null : (
      <div className="account-property-row" key={property.id}>
        <input
          className="account-property-row__input account-property-row__input--key"
          value={property.key}
          onChange={(event) =>
            handleCustomPropertyChange(property.id, "key", event.target.value)
          }
          onBlur={handleCustomPropertyBlur}
          onKeyDown={handleCustomPropertyKeyDown}
          placeholder={isTrackedProspect ? "Attribute" : "Key"}
          aria-label={isTrackedProspect ? "Attribute name" : "Property key"}
          autoFocus={
            property.key.length === 0 &&
            property.value.length === 0 &&
            index === propertyDrafts.length - 1
          }
        />
        <input
          className="account-property-row__input account-property-row__input--value"
          value={property.value}
          onChange={(event) =>
            handleCustomPropertyChange(property.id, "value", event.target.value)
          }
          onBlur={handleCustomPropertyBlur}
          onKeyDown={handleCustomPropertyKeyDown}
          placeholder="Value"
          aria-label={isTrackedProspect ? "Attribute value" : "Property value"}
        />
        <div className="account-property-row__actions">
          {property.value.trim() && (
            <ActionIconButton
              label="Copy property value"
              tooltip="Copy value"
              appearance="surface-outline"
              onClick={() => void handleCopyCustomProperty(property)}
            >
              <ClipboardIcon width={12} height={12} />
            </ActionIconButton>
          )}
          <ActionIconButton
            label={`Delete ${isTrackedProspect ? "attribute" : "property"}`}
            tooltip="Delete"
            appearance="surface-outline"
            tone="danger"
            onClick={() => handleDeleteCustomProperty(property.id)}
          >
            <TrashIcon width={12} height={12} />
          </ActionIconButton>
        </div>
      </div>
    ));

  const persistedPropertyKeyById = new Map(
    accountCustomProperties.map((property) => [property.id, property.key]),
  );
  const persistedProspectSystemAttributeIds = new Set(
    accountCustomProperties
      .filter((property) => PROSPECT_SYSTEM_PROPERTY_KEYS.has(property.key))
      .map((property) => property.id),
  );
  const isProspectSystemAttributeDraft = (property: AccountCustomProperty) =>
    PROSPECT_SYSTEM_PROPERTY_KEYS.has(property.key) ||
    persistedProspectSystemAttributeIds.has(property.id);
  const prospectSystemAttributes = propertyDrafts
    .filter((property) => isProspectSystemAttributeDraft(property) && property.key !== PROSPECT_PROPERTY_KEYS.tracking)
    .sort((left, right) => {
      const leftKey = persistedPropertyKeyById.get(left.id) ?? left.key;
      const rightKey = persistedPropertyKeyById.get(right.id) ?? right.key;
      const leftIndex = PROSPECT_DETAIL_ATTRIBUTE_ORDER.indexOf(
        leftKey as (typeof PROSPECT_DETAIL_ATTRIBUTE_ORDER)[number],
      );
      const rightIndex = PROSPECT_DETAIL_ATTRIBUTE_ORDER.indexOf(
        rightKey as (typeof PROSPECT_DETAIL_ATTRIBUTE_ORDER)[number],
      );
      return (
        (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex) -
        (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex)
      );
    });
  const prospectCustomAttributes = propertyDrafts.filter(
    (property) => !isProspectSystemAttributeDraft(property),
  );

  const renderProspectAttributeRows = (
    properties: readonly AccountCustomProperty[],
  ) =>
    properties.map((property, index) => {
      const displayType =
        property.type ??
        inferProspectAttributeDisplayType(property.key, [property.value]);
      const isLongForm =
        displayType === "list" ||
        (displayType === "text" &&
          (property.value.length > 72 ||
            LONG_FORM_PROSPECT_ATTRIBUTE_PATTERN.test(property.key)));
      const hasWideName = property.key.length > 22;
      const textareaRows = Math.min(
        8,
        Math.max(
          3,
          property.value.split(/\r?\n/).length,
          Math.ceil(property.value.length / 52),
        ),
      );
      const booleanValue =
        displayType === "boolean" ? parseProspectBoolean(property.value) : null;
      const selectOptions =
        property.key === PROSPECT_PROPERTY_KEYS.status
          ? PROSPECT_STATUSES
          : property.key === PROSPECT_PROPERTY_KEYS.enrichment
            ? PROSPECT_ENRICHMENT_STATUSES
            : null;

      return (
        <div
          className={`account-prospect-attribute ${isLongForm ? "account-prospect-attribute--expanded" : ""} ${hasWideName ? "account-prospect-attribute--wide-name" : ""}`}
          data-display-type={displayType}
          key={property.id}
        >
          <input
            className="account-prospect-attribute__name"
            value={property.key}
            onChange={(event) =>
              handleCustomPropertyChange(property.id, "key", event.target.value)
            }
            onBlur={handleCustomPropertyBlur}
            onKeyDown={handleCustomPropertyKeyDown}
            placeholder="Attribute name"
            aria-label="Attribute name"
            title={`${prospectAttributeTypeLabel(displayType)} attribute`}
            spellCheck={false}
            autoFocus={
              property.key.length === 0 &&
              property.value.length === 0 &&
              index === properties.length - 1
            }
          />

          {selectOptions ? (
            <select
              className="account-prospect-attribute__control"
              value={property.value}
              onChange={(event) =>
                handleCustomPropertyChange(
                  property.id,
                  "value",
                  event.target.value,
                )
              }
              onBlur={handleCustomPropertyBlur}
              aria-label={`${property.key} value`}
            >
              {selectOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          ) : displayType === "boolean" ? (
            <select
              className="account-prospect-attribute__control"
              value={
                booleanValue === null ? "" : booleanValue ? "true" : "false"
              }
              onChange={(event) =>
                handleCustomPropertyChange(
                  property.id,
                  "value",
                  event.target.value === ""
                    ? ""
                    : event.target.value === "true"
                      ? "Yes"
                      : "No",
                )
              }
              onBlur={handleCustomPropertyBlur}
              aria-label={`${property.key || "Attribute"} value`}
            >
              <option value="">Not set</option>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </select>
          ) : isLongForm ? (
            <textarea
              className="account-prospect-attribute__control account-prospect-attribute__control--textarea"
              value={property.value}
              onChange={(event) =>
                handleCustomPropertyChange(
                  property.id,
                  "value",
                  event.target.value,
                )
              }
              onBlur={handleCustomPropertyBlur}
              onKeyDown={handleCustomPropertyMultilineKeyDown}
              placeholder={
                displayType === "list"
                  ? "Add values separated by commas or new lines"
                  : "Add a detailed value…"
              }
              aria-label={`${property.key || "Attribute"} value`}
              rows={textareaRows}
            />
          ) : (
            <input
              className="account-prospect-attribute__control"
              type={displayType === "url" ? "url" : "text"}
              inputMode={
                displayType === "number" ||
                displayType === "currency" ||
                displayType === "percentage"
                  ? "decimal"
                  : undefined
              }
              value={property.value}
              onChange={(event) =>
                handleCustomPropertyChange(
                  property.id,
                  "value",
                  event.target.value,
                )
              }
              onBlur={handleCustomPropertyBlur}
              onKeyDown={handleCustomPropertyKeyDown}
              placeholder="Not set"
              aria-label={`${property.key || "Attribute"} value`}
              spellCheck={displayType === "text"}
            />
          )}

          <div className="account-prospect-attribute__actions">
            {property.value.trim() && (
              <ActionIconButton
                label="Copy attribute value"
                tooltip="Copy value"
                appearance="surface-outline"
                onClick={() => void handleCopyCustomProperty(property)}
              >
                <ClipboardIcon width={12} height={12} />
              </ActionIconButton>
            )}
            <ActionIconButton
              label="Delete attribute"
              appearance="surface-outline"
              tone="danger"
              onClick={() => handleDeleteCustomProperty(property.id)}
            >
              <TrashIcon width={12} height={12} />
            </ActionIconButton>
          </div>
        </div>
      );
    });

  return (
    <div className="account-panel">
      {/* Breadcrumb Header */}
      <div className="accounts-breadcrumb-bar">
        <div className="accounts-breadcrumb">
          <button className="accounts-breadcrumb__label" onClick={onClose}>
            {collectionLabel}
          </button>
          <span className="accounts-breadcrumb__sep">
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
          <span
            className="breadcrumb-pill accounts-breadcrumb__pill"
            title={account.name}
          >
            <AccountIcon width={12} height={12} />
            <span className="accounts-breadcrumb__pill-text">
              {account.name}
            </span>
          </span>
        </div>
        <HeaderActionRow className="accounts-breadcrumb__actions">
          <PresenceAvatars />
          <HeaderActionButton
            label="Copy account link"
            tooltip={linkCopied ? "Link copied" : "Copy account link"}
            appearance="ghost"
            size="compact"
            tone={linkCopied ? "success" : "default"}
            className="account-overview__copy-link-action"
            onClick={handleCopyAccountLink}
            icon={linkCopied ? <CheckIcon /> : <LinkIcon />}
          />
          {prospectsEnabled && (
            <HeaderActionButton
              label={isTrackedProspect ? "Stop tracking" : "Track in Prospects"}
              icon={<LuRadar />}
              iconOnly={false}
              appearance="ghost"
              size="compact"
              disabled={changingTracking || isSavingProperties || propertiesDropdownOpen}
              onClick={() => void toggleTracking()}
            />
          )}
          <HeaderActionButton
            label="Edit account"
            icon={<PencilIcon />}
            appearance="ghost"
            size="compact"
            onClick={() => onEditAccount(account)}
          />
          <HeaderActionButton
            label="New meeting"
            icon={<PlusIcon />}
            iconOnly={false}
            tone="primary"
            className="account-overview__new-meeting-action"
            onClick={() => onNewSession(accountId)}
          />
        </HeaderActionRow>
      </div>

      {/* Account Info Header */}
      <div className="account-panel__header">
        <AccountLogo name={account.name} domain={account.domain} />
        <AccountHeadingTitle>
          <h1 className="account-panel__name">
            {isEditingAccountName ? (
              <span className="account-panel__name-editor">
                <span
                  className="ui-inline-edit-field account-panel__name-field account-panel__name-sizer"
                  aria-hidden="true"
                >
                  {accountNameDraft || " "}
                </span>
                <input
                  type="text"
                  className="ui-inline-edit-field account-panel__name-field"
                  aria-label="Account name"
                  value={accountNameDraft}
                  onChange={(event) => setAccountNameDraft(event.target.value)}
                  onBlur={handleSaveAccountName}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSaveAccountName();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      isEditingAccountNameRef.current = false;
                      setIsEditingAccountName(false);
                    }
                  }}
                  onFocus={(event) => event.target.select()}
                  autoFocus
                />
              </span>
            ) : (
              <button
                type="button"
                className="ui-inline-edit-field account-panel__name-field"
                aria-label="Edit account name"
                title={account.name}
                disabled={updateAccountMutation.isPending}
                onClick={() => {
                  setAccountNameDraft(account.name);
                  isEditingAccountNameRef.current = true;
                  setIsEditingAccountName(true);
                }}
              >
                {account.name}
              </button>
            )}
          </h1>
          <AccountMetadataBar>
            {primaryDomain && (
              <a
                className="account-panel__meta-item account-panel__domain-link"
                href={
                  /^https?:\/\//i.test(primaryDomain)
                    ? primaryDomain
                    : `https://${primaryDomain.replace(/^\/\//, "")}`
                }
                target="_blank"
                rel="noopener noreferrer"
              >
                {primaryDomain}
              </a>
            )}
            {parentAccount && (
              <button
                className="account-panel__meta-item account-panel__meta-item--parent-account"
                onClick={() => onSelectAccount?.(parentAccount.id)}
                title={`Part of ${parentAccount.name}`}
              >
                <span className="account-panel__parent-badge">
                  <AccountIcon
                    width={11}
                    height={11}
                    className="account-panel__parent-badge-icon"
                  />
                  <span className="account-panel__parent-badge-label">
                    Parent
                  </span>
                  <span className="account-panel__parent-badge-name">
                    {parentAccount.name}
                  </span>
                  <ExternalLinkIcon
                    width={10}
                    height={10}
                    className="account-panel__parent-badge-arrow"
                  />
                </span>
              </button>
            )}
            {account.industry && (
              <span className="account-panel__meta-item account-panel__meta-item--industry">
                {account.industry}
              </span>
            )}
            {account.estimated_deal_size !== null &&
              account.estimated_deal_size !== undefined && (
                <span className="account-panel__meta-item account-panel__meta-item--deal-value">
                  {formatDealValue(account.estimated_deal_size)}
                </span>
              )}
            <div
              className="account-panel__meta-item account-panel__stage-dropdown"
              ref={stageDropdownRef}
            >
              <button
                className={`account-panel__stage-trigger ${account.stage ? `account-panel__stage--${account.stage.toLowerCase().replace(" ", "-")}` : "account-panel__stage--empty"}`}
                style={
                  account.stage
                    ? stageBadgeStyle(account.stage, configuredStageConfigs)
                    : undefined
                }
                onClick={() => {
                  const next = !stageDropdownOpen;
                  setStageDropdownOpen(next);
                  if (next) {
                    const rect = (
                      stageDropdownRef.current?.querySelector(
                        ".account-panel__stage-trigger",
                      ) as HTMLElement | null
                    )?.getBoundingClientRect();
                    if (rect)
                      setStageMenuPosition(
                        computeAnchoredMenuPosition(rect, 220),
                      );
                  } else {
                    setStageMenuPosition(null);
                    setShowStageDisqualifiedSubmenu(false);
                    setStageDisqualifiedSubmenuPos(null);
                    setStageDisqualifiedAnchorRect(null);
                  }
                }}
              >
                {account.stage && (
                  <SharedStageIcon
                    stage={account.stage as AccountStage}
                    configs={configuredStageConfigs}
                    size={11}
                  />
                )}
                {account.stage || "Set Stage"}
                <ChevronDownIcon width={10} height={10} />
              </button>
            </div>

            {stageDropdownOpen &&
              stageMenuPosition &&
              createPortal(
                <div
                  ref={stageMenuPortalRef}
                  className="account-panel__stage-menu account-panel__stage-menu--portal"
                  style={{
                    top: stageMenuPosition.top,
                    left: stageMenuPosition.left,
                    maxHeight: stageMenuPosition.maxHeight,
                  }}
                >
                  {configuredStages.map((stage) => {
                    const isSelected = account.stage === stage;
                    if (stage === "Disqualified") {
                      return (
                        <div
                          key={stage}
                          className="account-panel__stage-option-group"
                          onMouseEnter={showStageDisqualifiedSubmenuNow}
                          onMouseLeave={hideStageDisqualifiedSubmenu}
                          onFocusCapture={showStageDisqualifiedSubmenuNow}
                          onBlurCapture={hideStageDisqualifiedSubmenu}
                        >
                          <button
                            ref={stageDisqualifiedAnchorRef}
                            className={`account-panel__stage-option ${isSelected ? "account-panel__stage-option--selected" : ""}`}
                            onClick={() => handleStageChange(stage)}
                          >
                            <span
                              className="inline-stage-dropdown__icon"
                              style={stageBadgeStyle(
                                stage,
                                configuredStageConfigs,
                              )}
                            >
                              <SharedStageIcon
                                stage={stage}
                                configs={configuredStageConfigs}
                                size={14}
                              />
                            </span>
                            {stage}
                            <span className="account-panel__stage-submenu-caret">
                              ›
                            </span>
                          </button>
                        </div>
                      );
                    }

                    return (
                      <button
                        key={stage}
                        className={`account-panel__stage-option ${isSelected ? "account-panel__stage-option--selected" : ""}`}
                        onClick={() => handleStageChange(stage)}
                      >
                        <span
                          className="inline-stage-dropdown__icon"
                          style={stageBadgeStyle(stage, configuredStageConfigs)}
                        >
                          <SharedStageIcon
                            stage={stage}
                            configs={configuredStageConfigs}
                            size={14}
                          />
                        </span>
                        {stage}
                      </button>
                    );
                  })}
                </div>,
                document.body,
              )}

            {stageDropdownOpen &&
              showStageDisqualifiedSubmenu &&
              stageDisqualifiedSubmenuPos &&
              createPortal(
                <div
                  ref={stageDisqualifiedSubmenuPortalRef}
                  className={`account-panel__stage-submenu--portal account-panel__stage-submenu--portal--${stageDisqualifiedSubmenuSide}`}
                  style={{
                    top: stageDisqualifiedSubmenuPos.top,
                    left: stageDisqualifiedSubmenuPos.left,
                    ...(stageDisqualifiedSubmenuPos.maxHeight
                      ? { maxHeight: stageDisqualifiedSubmenuPos.maxHeight }
                      : {}),
                  }}
                  onMouseEnter={cancelHideStageDisqualifiedSubmenu}
                  onMouseLeave={hideStageDisqualifiedSubmenu}
                >
                  {DISQUALIFIED_REASONS.map((reason) => (
                    <button
                      key={reason}
                      className={`account-panel__stage-submenu-option ${account.disqualified_reason === reason ? "account-panel__stage-submenu-option--selected" : ""}`}
                      onClick={() => handleDisqualifiedReasonSelect(reason)}
                    >
                      {reason}
                    </button>
                  ))}
                </div>,
                document.body,
              )}
            <button
              className="account-panel__meta-item account-panel__meta-item--sessions account-panel__sessions-link"
              onClick={() => onNavigateToSessions(accountId)}
              title="View all meetings for this account"
            >
              <span className="account-panel__sessions-link-label">
                {sessions.length}{" "}
                {sessions.length === 1 ? "session" : "sessions"}
              </span>
            </button>
            {totalDuration > 0 && (
              <span className="account-panel__meta-item">
                {formatDuration(totalDuration)}
              </span>
            )}
            <div className="account-panel__meta-item account-panel__assignees-dropdown">
              <TaskAssigneePicker
                assignees={assignees}
                orgUsers={combinedOrgUsers}
                orgUsersByEmail={orgUsersByEmail}
                onChange={(next) => void updateAssignees(next)}
                buttonClassName="account-panel__assignees-button"
                showLabel
                triggerAvatarSize={16}
                triggerLabel="Assign account"
                tooltipContent={null}
                tooltipPosition="bottom"
                avatarStyle={assigneeAvatarStyle}
                onBeforeOpen={() => void refetchOrgUsers()}
              />
            </div>
            <span
              className={`account-panel__last-meeting-inline ${isAccountCold(lastSessionAt, nextSessionAt) ? "account-panel__last-meeting-inline--cold" : ""}`}
            >
              <CalendarIcon width={11} height={11} />
              <span className="account-panel__last-meeting-label">
                {headerMeetingLabel}
              </span>
              <span className="account-panel__last-meeting-value">
                {headerMeetingValue}
              </span>
              {isAccountCold(lastSessionAt, nextSessionAt) && (
                <span className="account-panel__cold-badge">Cold</span>
              )}
            </span>
            <Tooltip
              content={
                account?.priority
                  ? `Priority: ${account.priority}`
                  : "Set priority"
              }
              position="top"
              disabled={priorityDropdownAccountId !== null}
            >
              <span
                ref={priorityTriggerRef}
                className={`account-panel__meta-item priority-clickable ${!account?.priority ? "account-panel__priority--none" : ""}`}
                style={{
                  cursor: "pointer",
                  ...(account?.priority
                    ? {
                        color:
                          PRIORITY_CONFIG[
                            account.priority as AccountPriority
                          ]?.color,
                      }
                    : undefined),
                }}
                onClick={openPriorityDropdown}
              >
                <PriorityIcon
                  priority={account?.priority ?? null}
                  size={18}
                />
              </span>
            </Tooltip>
            <InlinePriorityDropdown
              priorityDropdownAccountId={priorityDropdownAccountId}
              priorityDropdownPos={priorityDropdownPos}
              priorityDropdownAccount={account ?? null}
              priorityDropdownRef={priorityDropdownRef}
              handleInlinePriorityChange={handleInlinePriorityChange}
              onClose={closePriorityDropdown}
            />
            {currentUserInfo?.email && (account.vault_id || activeWorkspaceVaultId) && (
              <>
                <AccountTimeTracker
                  accountId={account.id}
                  email={currentUserInfo.email}
                  workspaceId={(account.vault_id || activeWorkspaceVaultId)!}
                  sessions={rawSessions}
                />
              </>
            )}
            {sessions.length > 0 && (
              <>
                <div className="account-panel__meta-item account-panel__meta-item--no-separator account-panel__sparkline-wrapper">
                  <ActivitySparkline sessions={sessions} />
                </div>
              </>
            )}
            {!isTrackedProspect && propertiesButton}
            {propertiesDropdownOpen &&
              !isTrackedProspect &&
              propertiesDropdownPosition &&
              createPortal(
                <div
                  ref={propertiesDropdownRef}
                  className="account-properties-menu account-properties-menu--portal"
                  style={{
                    top: propertiesDropdownPosition.top,
                    left: propertiesDropdownPosition.left,
                    width: propertiesDropdownPosition.width,
                    maxHeight: propertiesDropdownPosition.maxHeight,
                  }}
                >
                  <div className="account-properties-menu__header">
                    <div className="account-properties-menu__title">
                      <LuTableProperties width={14} height={14} />
                      <span>Properties</span>
                    </div>
                    <ActionIconButton
                      label="Add property"
                      appearance="surface-outline"
                      onClick={handleAddCustomProperty}
                    >
                      <PlusIcon width={14} height={14} />
                    </ActionIconButton>
                  </div>

                  {propertyDrafts.length > 0 && (
                    <div
                      className={`account-properties-list account-properties-list--menu ${isSavingProperties ? "account-properties-list--saving" : ""}`}
                    >
                      {renderPropertyRows()}
                    </div>
                  )}
                </div>,
                document.body,
              )}
          </AccountMetadataBar>
        </AccountHeadingTitle>
      </div>

      {isTrackedProspect && (
        <section className="account-panel__prospecting" aria-label="Prospecting">
          <strong>Prospecting</strong>
          <span className="account-panel__meta-item account-panel__prospect-status">
            <ProspectStatusCell
              status={prospectStatus}
              variant="detail"
              disabled={isSavingProperties}
              onChange={handleProspectStatusChange}
            />
          </span>
          {(prospectScore || prospectSource || prospectEnrichment) && (
            <span className="account-panel__meta-item account-panel__prospect-meta-wrap">
              <span
                className="account-panel__prospect-meta"
                aria-label="Prospect details"
              >
                {prospectScore && (
                  <span
                    className="account-panel__prospect-meta-field account-panel__prospect-meta-field--score"
                    title="ICP score"
                  >
                    <BarChartIcon />
                    <strong>{prospectScore}</strong>
                    <small>ICP</small>
                  </span>
                )}
                {prospectSource && (
                  <span
                    className="account-panel__prospect-meta-field account-panel__prospect-meta-field--source"
                    title="Lead source"
                  >
                    <InboxIcon />
                    <span>{prospectSource}</span>
                  </span>
                )}
                {prospectEnrichment && (
                  <span
                    className={`account-panel__prospect-meta-field account-panel__prospect-meta-field--enrichment account-panel__prospect-meta-field--${prospectEnrichment.toLowerCase().replace(/\s+/g, "-")}`}
                    title="Enrichment status"
                  >
                    {prospectEnrichment === "Complete" ? (
                      <CheckIcon />
                    ) : prospectEnrichment === "In progress" ? (
                      <ClockIcon />
                    ) : prospectEnrichment === "Needs review" ? (
                      <AlertCircleIcon />
                    ) : (
                      <StatusCircleIcon />
                    )}
                    <span>{prospectEnrichment}</span>
                  </span>
                )}
              </span>
            </span>
          )}
          {propertiesButton}
        </section>
      )}

      {/* Content - Full height two column layout */}
      <div className="account-panel__content">
        <div className="account-panel__main-layout">
          {/* Notes Column */}
          <div className="account-panel__notes-column">
            <div className="account-panel__notes-column-inner">
              <div
                {...notesDisclosure.sectionProps}
                className="account-panel__section account-panel__section--account-notes"
              >
                <div className="account-panel__section-header">
                  <h3 className="account-panel__section-title account-panel__section-title--notes">
                    <AccountSectionTrigger disclosure={notesDisclosure}>
                      <ClipboardIcon />
                      Notes
                    </AccountSectionTrigger>
                  </h3>
                  <div className="account-panel__section-header-actions">
                    <div
                      ref={setAccountNotesPagerHost}
                      className="account-panel__notes-pager-host"
                    />
                    <ActionIconButton
                      label="Export as markdown"
                      appearance="surface-outline"
                      onClick={() =>
                        exportAccountNoteAsMarkdown(
                          sanitizeFilename(account?.name || "account", "notes"),
                          `account-overview:${String(accountId)}`,
                        )
                      }
                    >
                      <DownloadIcon width={14} height={14} />
                    </ActionIconButton>
                    <ActionIconButton
                      label="Export full account handoff"
                      appearance="surface-outline"
                      onClick={() => void handleExportAccountHandoff()}
                      disabled={isExportingHandoff}
                    >
                      <UsersIcon width={14} height={14} />
                    </ActionIconButton>
                    <ActionIconButton
                      label="Open notes"
                      appearance="surface-outline"
                      onClick={() => onOpenNotes(accountId)}
                    >
                      <MaximizeIcon size={14} />
                    </ActionIconButton>
                  </div>
                </div>
                <div {...notesDisclosure.bodyProps}>
                  <AccountNoteEditor
                    accountId={accountId}
                    includeSessionNotes
                    exportTargetId={`account-overview:${String(accountId)}`}
                    navigationHosts={{
                      pager: accountNotesPagerHost,
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Info Column */}
          <div className="account-panel__right-column">
            <div className="account-panel__right-column-inner">
              <AccountTasksSection
                accountId={accountId}
                accountName={account?.name ?? "Account"}
                onOpenTaskDetail={onOpenTaskDetail}
                onViewAllTasks={onViewAllTasks}
              />

              <div className="account-panel__email-slot">
                {isAccountEmailFeaturePending && <AccountEmailLoadingSection />}
                {!isAccountEmailFeaturePending && (
                  <>
                    {workspaceAccountEmailEnabled && (
                      <AccountEmailSection
                        key={accountEmailLoadScope}
                        vaultId={accountEmailVaultId}
                        accountIdentifier={accountEmailIdentifier}
                        accountId={accountId}
                        accountDomain={account?.domain}
                        onOpenTaskDetail={onOpenTaskDetail}
                        accountName={account?.name || "Account"}
                        onEditAccount={() => onEditAccount(account)}
                        currentUserEmail={currentUserInfo?.email || ""}
                        hasDomain={hasAccountEmailDomain}
                        people={accountPeopleData}
                        orgUsers={combinedOrgUsers}
                        avatarStyle={assigneeAvatarStyle}
                        onNameSuggestions={handleEmailNameSuggestions}
                        onLinkPerson={(senderEmail) =>
                          setIdentityModal({ scope: peopleScope, senderEmail })
                        }
                      />
                    )}
                  </>
                )}
              </div>

              {/* Child Accounts Section - shown when this account has child accounts */}
              {parentAccountMembers.length > 0 && (
                <div
                  {...childAccountsDisclosure.sectionProps}
                  className="account-panel__section account-panel__section--child-accounts"
                >
                  <div className="account-panel__section-header">
                    <h3 className="account-panel__section-title">
                      <AccountSectionTrigger disclosure={childAccountsDisclosure}>
                        Child Accounts
                      </AccountSectionTrigger>
                    </h3>
                    <span className="account-panel__section-count">
                      {parentAccountMembers.length}
                    </span>
                  </div>
                  <div {...childAccountsDisclosure.bodyProps}>
                    <div className="account-section-content">
                      <div className="account-panel__child-accounts-list">
                        {parentAccountMembers.map((member) => (
                          <button
                            key={member.id}
                            className="account-overview-item account-panel__child-account-card"
                            onClick={() => onSelectAccount?.(member.id)}
                          >
                            <div className="account-panel__child-account-card-header">
                              <AccountLogo
                                name={member.name}
                                domain={member.domain}
                              />
                              <div className="account-panel__child-account-card-identity">
                                <span className="account-panel__child-account-name">
                                  {member.name}
                                </span>
                                {member.domain && (
                                  <span className="account-panel__child-account-domain">
                                    {getPrimaryAccountDomain(member.domain) ??
                                      member.domain}
                                  </span>
                                )}
                              </div>
                              {member.stage && (
                                <span
                                  className="account-panel__child-account-stage"
                                  style={stageBadgeStyle(
                                    member.stage,
                                    configuredStageConfigs,
                                  )}
                                >
                                  <SharedStageIcon
                                    stage={member.stage as AccountStage}
                                    configs={configuredStageConfigs}
                                    size={11}
                                  />
                                  <span className="account-panel__child-account-stage-label">
                                    {member.stage}
                                  </span>
                                </span>
                              )}
                            </div>

                            <div className="account-panel__child-account-meta">
                              <span className="account-panel__child-account-chip">
                                <UsersIcon width={12} height={12} />
                                {member.assignees.length > 0
                                  ? `${getAssigneeDisplayName(member.assignees[0])}${member.assignees.length > 1 ? ` +${member.assignees.length - 1}` : ""}`
                                  : "Unassigned"}
                              </span>
                              <span className="account-panel__child-account-chip">
                                <CalendarIcon width={12} height={12} />
                                Updated{" "}
                                {formatRelativeTime(member.updated_at) ??
                                  "recently"}
                              </span>
                              {member.estimated_deal_size &&
                                member.estimated_deal_size > 0 && (
                                  <span className="account-panel__child-account-chip account-panel__child-account-chip--activity">
                                    ${member.estimated_deal_size.toLocaleString()}{" "}
                                    potential
                                  </span>
                                )}
                              {!member.estimated_deal_size && (
                                <span className="account-panel__child-account-chip account-panel__child-account-chip--activity">
                                  Created{" "}
                                  {formatRelativeTime(member.created_at) ??
                                    "recently"}
                                </span>
                              )}
                              {isAccountCold(member.updated_at, null) && (
                                <span className="account-panel__child-account-chip account-panel__child-account-chip--cold">
                                  Cold
                                </span>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Pinned Resources Section */}
              <div
                {...pinnedDisclosure.sectionProps}
                className="account-panel__section account-panel__section--pinned"
              >
                <div className="account-panel__section-header">
                  <h3 className="account-panel__section-title">
                    <AccountSectionTrigger disclosure={pinnedDisclosure}>
                      <PinIcon /> Pinned Resources
                    </AccountSectionTrigger>
                  </h3>
                  <div className="account-panel__section-header-actions">
                    {pinnedResources.length > 0 && (
                      <span className="account-panel__section-count">
                        {pinnedResources.length}
                      </span>
                    )}
                    {pinnedResources.length > 0 && (
                      <ActionIconButton
                        label="Copy pinned resources markdown"
                        appearance="surface-outline"
                        onClick={handleExportPinnedResources}
                        disabled={isExportingPins}
                      >
                        <ClipboardIcon width={14} height={14} />
                      </ActionIconButton>
                    )}
                    <ActionIconButton
                      label="Add pinned resource"
                      appearance="surface-outline"
                      onClick={() => setShowAddPinModal(true)}
                    >
                      <PlusIcon width={14} height={14} />
                    </ActionIconButton>
                  </div>
                </div>
                <div {...pinnedDisclosure.bodyProps}>
                  <div
                    className="account-section-content"
                    aria-busy={isLoadingPinnedResources}
                    role="region"
                    aria-label="Pinned resources"
                  >
                    {isLoadingPinnedResources ? (
                      <div className="pinned-resources-loading" role="status">
                        Loading pinned resources…
                      </div>
                    ) : pinnedResources.length > 0 ? (
                      <>
                        <div className="pinned-resources-list">
                          {pinnedResources.slice(0, visiblePinnedResourceCount).map((resource) => (
                            <div
                              key={resource.id}
                              className={`account-overview-item pinned-resource-item ${resource.url ? "pinned-resource-item--with-url-actions" : ""}`}
                            >
                              <div className="pinned-resource-item__content">
                                <div className="pinned-resource-item__row">
                                  {editingPinId === resource.id ? (
                                    <input
                                      type="text"
                                      className="ui-inline-edit-field pinned-resource-item__title"
                                      aria-label="Pinned resource title"
                                      value={editingPinTitle}
                                      onChange={(e) =>
                                        setEditingPinTitle(e.target.value)
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          handleSaveEditPin();
                                        } else if (e.key === "Escape") {
                                          handleCancelEditPin();
                                        }
                                      }}
                                      onBlur={handleSaveEditPin}
                                      autoFocus
                                    />
                                  ) : (
                                    <button
                                      type="button"
                                      className="ui-inline-edit-field pinned-resource-item__title"
                                      onClick={() => handleStartEditPin(resource)}
                                    >
                                      {resource.title}
                                    </button>
                                  )}
                                  {resource.session_id ? (
                                    <button
                                      className="pinned-resource-item__source pinned-resource-item__source--session pinned-resource-item__source--clickable"
                                      onClick={() =>
                                        onSessionSelect(resource.session_id!, {
                                          accountId: account?.id ?? accountId,
                                          orderedSessionIds,
                                        })
                                      }
                                      title="Go to meeting"
                                    >
                                      {resource.calendar_event_summary ||
                                        resource.session_title ||
                                        "Meeting"}
                                    </button>
                                  ) : (
                                    <span className="pinned-resource-item__source pinned-resource-item__source--account">
                                      {emailAttachmentMetadata(resource.content)
                                        ? "Email"
                                        : resource.resource_type === "file"
                                        ? "File"
                                        : "Account"}
                                    </span>
                                  )}
                                </div>
                                {resource.resource_type === "file" &&
                                resource.content ? (
                                  <div className="pinned-resource-item__url">
                                    {pinnedFileDescription(resource.content)}
                                  </div>
                                ) : resource.url ? (
                                  <div className="pinned-resource-item__url">
                                    {resource.url}
                                  </div>
                                ) : null}
                              </div>
                              <div className="pinned-resource-item__actions">
                                {canPreviewPinnedResource(resource.resource_type, resource.url) && (
                                  <ActionIconButton
                                    label="Preview resource" size="compact" tooltipPosition="bottom"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setPreviewResource({ ...resource, resourceType: resource.resource_type });
                                    }}
                                  ><LuEye /></ActionIconButton>
                                )}
                                {resource.url && (
                                  <>
                                    <Tooltip
                                      content={
                                        resource.resource_type === "file"
                                          ? "Copy file URL"
                                          : "Copy URL"
                                      }
                                      position="bottom"
                                    >
                                      <CopyButton
                                        text={resource.resource_type === "file" ? () => resolvePinnedResourceUrl(resource) : resource.url}
                                        className="action-icon-button action-icon-button--ghost action-icon-button--compact"
                                        title=""
                                        ariaLabel="Copy URL"
                                        successMessage="URL copied!"
                                      />
                                    </Tooltip>
                                    <Tooltip
                                      content={
                                        resource.resource_type === "file"
                                          ? "Download file"
                                          : "Open in browser"
                                      }
                                      position="bottom"
                                    >
                                      <button
                                        className="action-icon-button action-icon-button--ghost action-icon-button--compact"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void openPinnedResource(resource);
                                        }}
                                        aria-label={
                                          resource.resource_type === "file"
                                            ? "Download file"
                                            : "Open in browser"
                                        }
                                      >
                                        {resource.resource_type === "file" ? (
                                          <DownloadIcon width={12} height={12} />
                                        ) : (
                                          <ExternalLinkIcon width={12} height={12} />
                                        )}
                                      </button>
                                    </Tooltip>
                                  </>
                                )}
                                <Tooltip content="Delete" position="bottom">
                                  <button
                                    className="action-icon-button action-icon-button--ghost action-icon-button--compact action-icon-button--danger"
                                    onClick={() => handleDeletePin(resource)}
                                    aria-label="Delete"
                                  >
                                    <TrashIcon width={12} height={12} />
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="account-panel__empty-inline account-panel__empty-inline--compact account-panel__empty-inline--short">
                        <p>No pinned resources yet</p>
                      </div>
                    )}
                    <ReadMoreButton
                      visible={!isLoadingPinnedResources && visiblePinnedResourceCount < pinnedResources.length}
                      onClick={() =>
                        setVisiblePinnedResourceCount((count) => count + PINNED_RESOURCES_PAGE_SIZE)
                      }
                    />
                  </div>
                </div>
              </div>

              {/* People Section - Meeting Attendees */}
              <div
                {...peopleDisclosure.sectionProps}
                className="account-panel__section account-panel__section--people"
              >
                <div className="account-panel__section-header">
                  <h3 className="account-panel__section-title">
                    <AccountSectionTrigger disclosure={peopleDisclosure}>
                      <UsersIcon /> People
                    </AccountSectionTrigger>
                  </h3>
                  <div className="account-panel__section-header-actions">
                    {displayPeople.length > 0 && (
                      <span className="account-panel__section-count">
                        {displayPeople.length}
                      </span>
                    )}
                    {displayPeople.length > 0 && (
                      <ActionIconButton
                        label="Email all people"
                        tooltip="Email all people in Gmail"
                        appearance="surface-outline"
                        onClick={handleEmailPeople}
                      >
                        <MailIcon width={14} height={14} />
                      </ActionIconButton>
                    )}
                    {isTrackedProspect && (
                      <ActionIconButton
                        label="Find people"
                        tooltip={
                          primaryDomain
                            ? "Find people at this company"
                            : "Add a company domain before finding people"
                        }
                        appearance="surface-outline"
                        onClick={() => setShowFindPeopleModal(true)}
                        disabled={!primaryDomain}
                      >
                        <SearchIcon width={14} height={14} />
                      </ActionIconButton>
                    )}
                    <ActionIconButton
                      label="Add person"
                      appearance="surface-outline"
                      onClick={() => setShowAddPersonModal(true)}
                    >
                      <PlusIcon width={14} height={14} />
                    </ActionIconButton>
                  </div>
                </div>
                <div {...peopleDisclosure.bodyProps}>
                  <div className="account-section-content">
                    {displayPeople.length > 0 ? (
                      <div className="people-grid">
                        {peopleGroups.map((group) => (
                            <details
                              key={`${peopleScope}:${group.key}`}
                              className="people-org"
                              open
                            >
                              <summary className="people-org__label">
                                <AccountPeopleGroupLogo group={group} />
                                <span className="people-org__domain" title={group.name}>{group.name}</span>
                                <span className="people-org__count">
                                  {group.people.length}
                                </span>
                                <ChevronDownIcon className="people-org__chevron" aria-hidden="true" />
                              </summary>
                              <div className="people-org__list">
                                {group.people.map((record) => {
                                  const displayName =
                                    resolvePersonDisplayName(record);
                                  const normalizedEmail = record.canonical_email
                                    .trim()
                                    .toLowerCase();
                                  const orgUser =
                                    orgUsersByEmail.get(
                                      record.internal_user_email
                                        ?.trim()
                                        .toLowerCase() || normalizedEmail,
                                    ) ||
                                    combinedOrgUsers.find((user) =>
                                      personHasEmail(record, user.email),
                                    );
                                  const nameSuggestion = suggestedPeopleNames.get(
                                    record.person_id,
                                  );
                                  const isFieldEditing = (f: "name" | "title") =>
                                    editingField?.personId === record.id &&
                                    editingField.field === f;

                                  const fieldKeyHandler = (
                                    e: React.KeyboardEvent,
                                    rec: AccountPersonRecord,
                                  ) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      commitFieldEdit(rec);
                                    }
                                    if (e.key === "Escape") {
                                      e.preventDefault();
                                      setEditingField(null);
                                    }
                                  };

                                  return (
                                    <div
                                      key={record.id}
                                      className="account-overview-item people-chip"
                                    >
                                      {/* Avatar */}
                                      <PersonAvatar
                                        email={personAvatarSeed(record)}
                                        size={28}
                                        name={orgUser?.name || displayName}
                                        isInternal={Boolean(
                                          orgUser || record.is_internal,
                                        )}
                                        photo={orgUser?.picture}
                                        avatarStyle={assigneeAvatarStyle}
                                      />

                                      {/* Body — each field independently editable */}
                                      <div className="people-chip__body">
                                        <div className="people-chip__topline">
                                          {/* Name */}
                                          {isFieldEditing("name") ? (
                                            <input
                                              className="ui-inline-edit-field people-chip__field people-chip__field--name"
                                              value={editingField!.value}
                                              placeholder="Name"
                                              autoCapitalize="off"
                                              autoCorrect="off"
                                              spellCheck={false}
                                              onChange={(e) =>
                                                setEditingField({
                                                  ...editingField!,
                                                  value: e.target.value,
                                                })
                                              }
                                              onKeyDown={(e) =>
                                                fieldKeyHandler(e, record)
                                              }
                                              onBlur={() => commitFieldEdit(record)}
                                              autoFocus
                                            />
                                          ) : (
                                            <button
                                              type="button"
                                              className="ui-inline-edit-field people-chip__field people-chip__field--name"
                                              title={displayName}
                                              onClick={() =>
                                                setEditingField({
                                                  personId: record.id,
                                                  field: "name",
                                                  value:
                                                    record.person_name ??
                                                    displayName,
                                                })
                                              }
                                            >
                                              {displayName}
                                            </button>
                                          )}
                                          <div className="people-chip__actions">
                                            <ActionIconButton
                                              label={`Manage ${displayName}`}
                                              tooltip="Manage emails and merge people"
                                              appearance="ghost"
                                              size="compact"
                                              onClick={() =>
                                                setIdentityModal({
                                                  scope: peopleScope,
                                                  personId: record.person_id,
                                                })
                                              }
                                            >
                                              <MoreVerticalIcon aria-hidden="true" />
                                            </ActionIconButton>
                                            {hasPersonEmail(record) && <CopyButton
                                              text={record.canonical_email}
                                              title="Copy email"
                                              ariaLabel="Copy email"
                                              successMessage="Email copied!"
                                              appearance="ghost"
                                              size="compact"
                                            />}
                                            <ActionIconButton
                                              label={`Remove ${displayName}`}
                                              tooltip="Remove person"
                                              appearance="ghost"
                                              size="compact"
                                              tone="danger"
                                              onClick={() =>
                                                handleDeleteAccountPerson(record.id)
                                              }
                                            >
                                              <TrashIcon width={13} height={13} />
                                            </ActionIconButton>
                                          </div>
                                        </div>

                                        {/* Title (job title — on the person) */}
                                        {isFieldEditing("title") ? (
                                          <input
                                            className="ui-inline-edit-field people-chip__field people-chip__field--secondary"
                                            value={editingField!.value}
                                            placeholder="Title"
                                            autoCapitalize="off"
                                            autoCorrect="off"
                                            spellCheck={false}
                                            onChange={(e) =>
                                              setEditingField({
                                                ...editingField!,
                                                value: e.target.value,
                                              })
                                            }
                                            onKeyDown={(e) =>
                                              fieldKeyHandler(e, record)
                                            }
                                            onBlur={() => commitFieldEdit(record)}
                                            autoFocus
                                          />
                                        ) : (
                                          <button
                                            type="button"
                                            className="ui-inline-edit-field people-chip__field people-chip__field--secondary"
                                            title={record.person_title || "Edit title"}
                                            onClick={() =>
                                              setEditingField({
                                                personId: record.id,
                                                field: "title",
                                                value: record.person_title ?? "",
                                              })
                                            }
                                          >
                                            {record.person_title || (
                                              <span className="people-chip__placeholder">
                                                Title
                                              </span>
                                            )}
                                          </button>
                                        )}
                                        {nameSuggestion && (
                                          <EmailPersonNameSuggestion
                                            suggestion={nameSuggestion}
                                            pending={
                                              updatingEmailName === record.person_id
                                            }
                                            disabled={Boolean(
                                              updatingEmailName ||
                                              editingField ||
                                              upsertPersonMutation.isPending,
                                            )}
                                            onApply={() =>
                                              void applyEmailName(nameSuggestion)
                                            }
                                          />
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </details>
                        ))}
                      </div>
                    ) : hasFetchedPeople ? (
                      <div className="account-panel__empty-inline account-panel__empty-inline--compact">
                        <p>No people yet</p>
                      </div>
                    ) : (
                      <div
                        className="account-panel__empty-inline account-panel__empty-inline--compact"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Sessions Timeline */}
              <div
                {...timelineDisclosure.sectionProps}
                className="account-panel__section account-panel__section--timeline"
              >
                <div className="account-panel__section-header">
                  <h3 className="account-panel__section-title">
                    <AccountSectionTrigger disclosure={timelineDisclosure}>
                      <CalendarIcon /> Meeting Timeline
                    </AccountSectionTrigger>
                  </h3>
                  <div className="account-panel__section-header-actions">
                    {canImportGongMeetings && (
                      <ActionIconButton
                        label={
                          isImportingGongMeetings
                            ? "Checking Gong for meetings"
                            : "Pull meetings from Gong"
                        }
                        tooltip={
                          isImportingGongMeetings
                            ? "Checking Gong for meetings…"
                            : "Pull Gong meetings"
                        }
                        appearance="surface-outline"
                        onClick={() => void handleImportAccountGongMeetings()}
                        disabled={isImportingGongMeetings}
                      >
                        <GongIcon width={14} height={14} />
                      </ActionIconButton>
                    )}
                    <ActionIconButton
                      label="Link meeting"
                      tooltip="Link an upcoming meeting"
                      appearance="surface-outline"
                      tone="accent"
                      onClick={() => {
                        setShowUpcomingModal(true);
                        void loadUpcomingMeetings();
                      }}
                    >
                      <CalendarPlusIcon width={14} height={14} />
                    </ActionIconButton>
                  </div>
                </div>
                <div {...timelineDisclosure.bodyProps}>
                  <div className="account-section-content">
                    {sessions.length === 0 ? (
                      <div className="account-panel__empty-inline account-panel__empty-inline--compact">
                        <p>No meetings linked yet</p>
                      </div>
                    ) : (
                      <div className="account-sessions-list">
                        {sessions.map((session) => {
                          const inactiveCalendarLabel =
                            getInactiveCalendarStatusLabel(session);
                          const isCalendarUnavailable =
                            isUnavailableCalendarSession(session);
                          const isUpcoming =
                            !isCalendarUnavailable &&
                            getSessionUpcomingCutoffTime(
                              session,
                              calendarEventTimes,
                            ) > Date.now();
                          const sessionDateTime = formatSessionDateTime(session);
                          const upcomingTimeOpacity = getUpcomingDateTimeOpacity(
                            session,
                            calendarEventTimes,
                          );
                          const upcomingTimeStyle: CSSProperties | undefined =
                            isUpcoming
                              ? ({
                                  "--account-session-upcoming-time-opacity":
                                    upcomingTimeOpacity.toFixed(2),
                                } as CSSProperties)
                              : undefined;

                          return (
                            <div
                              key={session.id}
                              className={`account-overview-item account-session ${isUpcoming ? "account-session--upcoming" : "account-session--past"}${isCalendarUnavailable ? " account-session--cancelled" : ""}`}
                              onClick={() => openAccountSession(session)}
                            >
                              <div className="account-session__date">
                                <span className="account-session__date-day">
                                  {sessionDateTime.date}
                                </span>
                                <span
                                  className="account-session__date-time"
                                  style={upcomingTimeStyle}
                                >
                                  {sessionDateTime.time}
                                </span>
                              </div>
                              <div className="account-session__content">
                                <div className="account-session__title">
                                  {resolveSessionTitle(session)}
                                  {inactiveCalendarLabel && (
                                    <span className="account-session__cancelled-badge">
                                      {inactiveCalendarLabel}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="account-session__duration">
                                {formatDuration(session.total_duration)}
                              </div>
                              <div className="account-session__actions">
                                {session.calendar_event_id && (
                                  <ActionIconButton
                                    label="Open calendar event"
                                    tooltip={
                                      session.calendar_event_summary
                                        ? `Open calendar event: ${session.calendar_event_summary}`
                                        : "Open calendar event"
                                    }
                                    tooltipPosition="bottom"
                                    appearance="ghost"
                                    size="compact"
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      const eventId = session.calendar_event_id;
                                      if (!eventId) return;
                                      try {
                                        const result =
                                          await refreshLinkedCalendarEvent(
                                            session.id,
                                            eventId,
                                          );
                                        if (result.status !== "linked") {
                                          queryClient.invalidateQueries({
                                            queryKey:
                                              queryKeys.accounts.detail(
                                                accountId,
                                              ),
                                          });
                                          queryClient.invalidateQueries({
                                            queryKey:
                                              queryKeys.accounts.sessions(
                                                accountId,
                                              ),
                                          });
                                        }
                                        if (result.status === "unlinked") {
                                          toastError(
                                            "Calendar event was removed.",
                                          );
                                          return;
                                        }
                                        if (result.status === "cancelled") {
                                          toastError(
                                            "This meeting was cancelled.",
                                          );
                                          return;
                                        }
                                        if (result.status === "deleted") {
                                          toastError(
                                            "This calendar event was deleted.",
                                          );
                                          return;
                                        }
                                        if (result.event?.html_link) {
                                          openUrl(result.event.html_link);
                                        }
                                      } catch (err) {
                                        console.error(
                                          "Failed to open calendar event:",
                                          err,
                                        );
                                      }
                                    }}
                                  >
                                    <CalendarIcon width={14} height={14} />
                                  </ActionIconButton>
                                )}
                                <ActionIconButton
                                  label="Upload transcript"
                                  tooltip="Upload or paste transcript"
                                  tooltipPosition="bottom"
                                  appearance="ghost"
                                  size="compact"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setTranscriptImportSession(session);
                                  }}
                                >
                                  <UploadIcon width={14} height={14} />
                                </ActionIconButton>
                                {session.calendar_event_id &&
                                  isUpcoming && (
                                    <ActionIconButton
                                      label="Join video meeting"
                                      tooltip="Join video meeting"
                                      tooltipPosition="bottom"
                                      appearance="ghost"
                                      size="compact"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        void handleJoinVideoMeeting(session);
                                      }}
                                    >
                                      <VideoIcon />
                                    </ActionIconButton>
                                  )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <AccountActivitySection
                key={account.id}
                account={account}
                accountId={accountId}
                entityLabel="account"
                sessions={rawSessions}
                pins={pinnedResources}
                isLoadingSources={areSessionsPending || isLoadingPinnedResources}
                hasSourceError={hasSessionsError || hasPinnedResourcesError}
                orgUsersByEmail={orgUsersByEmail}
                getAuthorLabel={getCommentAuthorLabel}
                currentUserEmail={currentUserInfo?.email}
                avatarStyle={assigneeAvatarStyle}
                stageConfigs={configuredStageConfigs}
                onOpenSession={openAccountSession}
                onOpenTaskDetail={onOpenTaskDetail}
              />
            </div>
          </div>
        </div>
      </div>

      {identityModal?.scope === peopleScope && vaultId && (
        <PersonIdentityModal
          vaultId={vaultId}
          people={accountPeopleData}
          initialPersonId={identityModal.personId}
          senderEmail={identityModal.senderEmail}
          onClose={() => setIdentityModal(null)}
        />
      )}
      {isTrackedProspect && showFindPeopleModal && (
        <FindPeopleModal
          accountId={accountPeopleId}
          accountName={account.name}
          domain={primaryDomain}
          vaultId={vaultId}
          onClose={() => setShowFindPeopleModal(false)}
        />
      )}

      {/* Add Person Modal */}
      {showAddPersonModal && (
        <div
          className="add-pin-modal-overlay"
          onClick={() => {
            if (!isSavingPerson) {
              setShowAddPersonModal(false);
              setNewPersonEmail("");
              setNewPersonName("");
              setNewPersonRole("");
            }
          }}
        >
          <div
            className="add-pin-modal add-person-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="add-pin-modal__header">
              <h3>
                <UsersIcon width={18} height={18} />
                Add Person
              </h3>
              <Tooltip content="Close" position="top">
                <button
                  className="add-pin-modal__close"
                  onClick={() => {
                    setShowAddPersonModal(false);
                    setNewPersonEmail("");
                    setNewPersonName("");
                    setNewPersonRole("");
                  }}
                  aria-label="Close"
                  disabled={isSavingPerson}
                >
                  <CloseIcon width={18} height={18} />
                </button>
              </Tooltip>
            </div>

            <div className="add-pin-modal__content">
              <div className="add-pin-modal__field">
                <label htmlFor="new-person-email">
                  Email <span className="add-person-modal__required">*</span>
                </label>
                <input
                  id="new-person-email"
                  type="email"
                  placeholder="name@company.com"
                  value={newPersonEmail}
                  onChange={(e) => setNewPersonEmail(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSaveNewPerson();
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setShowAddPersonModal(false);
                    }
                  }}
                  autoFocus
                  disabled={isSavingPerson}
                />
              </div>
              <div className="add-pin-modal__field">
                <label htmlFor="new-person-name">Name</label>
                <input
                  id="new-person-name"
                  type="text"
                  placeholder="Alex Johnson"
                  value={newPersonName}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setNewPersonName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSaveNewPerson();
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setShowAddPersonModal(false);
                    }
                  }}
                  disabled={isSavingPerson}
                />
              </div>
              <div className="add-pin-modal__field">
                <label htmlFor="new-person-role">Title / Role</label>
                <input
                  id="new-person-role"
                  type="text"
                  placeholder="e.g. VP Engineering, Data Architect"
                  value={newPersonRole}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setNewPersonRole(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSaveNewPerson();
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setShowAddPersonModal(false);
                    }
                  }}
                  disabled={isSavingPerson}
                />
              </div>
            </div>

            <div className="add-pin-modal__footer">
              <button
                className="add-pin-modal__cancel"
                onClick={() => {
                  setShowAddPersonModal(false);
                  setNewPersonEmail("");
                  setNewPersonName("");
                  setNewPersonRole("");
                }}
                disabled={isSavingPerson}
              >
                Cancel
              </button>
              <button
                className="add-pin-modal__save"
                onClick={handleSaveNewPerson}
                disabled={
                  isSavingPerson || !newPersonEmail.trim().includes("@")
                }
              >
                {isSavingPerson ? "Adding…" : "Add Person"}
              </button>
            </div>
          </div>
        </div>
      )}

      {previewResource && (
        <PinnedResourcePreviewModal key={previewResource.id} resource={previewResource}
          onClose={() => setPreviewResource(null)} />
      )}
      {/* Add Pin Modal */}
      {showAddPinModal && (
        <div
          className="add-pin-modal-overlay"
          onClick={() => !isSavingPin && setShowAddPinModal(false)}
        >
          <div className="add-pin-modal" onClick={(e) => e.stopPropagation()}>
            <div className="add-pin-modal__header">
              <h3>
                <PinIcon width={18} height={18} />
                Add Pinned Resource
              </h3>
              <Tooltip content="Close" position="top">
                <button
                  className="add-pin-modal__close"
                  onClick={() => setShowAddPinModal(false)}
                  aria-label="Close"
                  disabled={isSavingPin}
                >
                  <CloseIcon width={18} height={18} />
                </button>
              </Tooltip>
            </div>

            <div className="add-pin-modal__content">
              <div
                className="add-pin-modal__type-buttons"
                role="tablist"
                aria-label="Pinned resource type"
              >
                <button
                  type="button"
                  className={`add-pin-modal__type-btn ${addPinMode === "link" ? "active" : ""}`}
                  onClick={() => setAddPinMode("link")}
                  role="tab"
                  aria-selected={addPinMode === "link"}
                  disabled={isSavingPin}
                >
                  <LinkIcon width={14} height={14} /> Link
                </button>
                <button
                  type="button"
                  className={`add-pin-modal__type-btn ${addPinMode === "file" ? "active" : ""}`}
                  onClick={() => setAddPinMode("file")}
                  role="tab"
                  aria-selected={addPinMode === "file"}
                  disabled={isSavingPin}
                >
                  <FileIcon width={14} height={14} /> File
                </button>
              </div>

              {addPinMode === "link" ? (
                <div className="add-pin-modal__field">
                  <label htmlFor="pin-url">Paste a link</label>
                  <input
                    id="pin-url"
                    type="url"
                    placeholder="https://..."
                    value={newPinUrl}
                    onChange={(e) => setNewPinUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSavePin();
                      }
                    }}
                    autoFocus
                  />
                </div>
              ) : (
                <div className="add-pin-modal__field">
                  <label htmlFor="pin-file">Choose a file</label>
                  <input
                    ref={pinFileInputRef}
                    id="pin-file"
                    className="add-pin-modal__file-input"
                    type="file"
                    onChange={(event) =>
                      setNewPinFile(event.target.files?.[0] ?? null)
                    }
                    disabled={isSavingPin}
                  />
                  <PinnedResourceFileDropZone
                    disabled={isSavingPin}
                    onFile={setNewPinFile}
                  >
                    <UploadIcon width={22} height={22} />
                    {newPinFile ? (
                      <span className="add-pin-modal__file-selection">
                        <strong>{newPinFile.name}</strong>
                        <span>{formatPinnedFileSize(newPinFile.size)}</span>
                      </span>
                    ) : (
                      <span>
                        Select or drop a file
                        <small>Maximum size: 20 MB</small>
                      </span>
                    )}
                  </PinnedResourceFileDropZone>
                </div>
              )}
            </div>

            <div className="add-pin-modal__footer">
              <button
                className="add-pin-modal__cancel"
                onClick={() => setShowAddPinModal(false)}
                disabled={isSavingPin}
              >
                Cancel
              </button>
              <button
                className="add-pin-modal__save"
                onClick={
                  addPinMode === "file" ? handleSaveFilePin : handleSavePin
                }
                disabled={
                  isSavingPin ||
                  (addPinMode === "file" ? !newPinFile : !newPinUrl.trim())
                }
              >
                {isSavingPin
                  ? addPinMode === "file"
                    ? "Uploading..."
                    : "Saving..."
                  : addPinMode === "file"
                    ? "Upload File"
                    : "Add Link"}
              </button>
            </div>
          </div>
        </div>
      )}

      {isTrackedProspect && propertiesDropdownOpen && (
        <aside
          ref={propertiesDropdownRef}
          id="prospect-detail-attributes-drawer"
          className="account-properties-drawer"
          role="dialog"
          aria-label="Prospect attributes"
          aria-modal="false"
        >
          <header className="account-properties-drawer__header">
            <div className="account-properties-drawer__heading">
              <LuTableProperties width={14} height={14} />
              <strong>Attributes</strong>
            </div>
            <div className="account-properties-drawer__header-actions">
              <ActionIconButton
                label="Add attribute"
                tooltipPosition="bottom"
                appearance="surface-outline"
                onClick={handleAddCustomProperty}
              >
                <PlusIcon width={14} height={14} />
              </ActionIconButton>
              <ActionIconButton
                label="Close attributes"
                tooltip="Close"
                tooltipPosition="bottom"
                appearance="surface-outline"
                onClick={closePropertiesEditor}
              >
                <CloseIcon width={14} height={14} />
              </ActionIconButton>
            </div>
          </header>
          <div
            className="account-properties-drawer__body"
            aria-busy={isSavingProperties}
          >
            {propertyDrafts.length > 0 ? (
              <div
                className={
                  isSavingProperties ? "account-properties-list--saving" : ""
                }
              >
                {prospectSystemAttributes.length > 0 ? (
                  <section
                    className="account-prospect-attributes-section"
                    aria-label="Prospect attributes"
                  >
                    <div className="account-prospect-attributes">
                      {renderProspectAttributeRows(prospectSystemAttributes)}
                    </div>
                  </section>
                ) : null}
                {prospectCustomAttributes.length > 0 ? (
                  <section
                    className="account-prospect-attributes-section"
                    aria-label="Custom attributes"
                  >
                    <div className="account-prospect-attributes">
                      {renderProspectAttributeRows(prospectCustomAttributes)}
                    </div>
                  </section>
                ) : null}
              </div>
            ) : (
              <div className="account-properties-drawer__empty">
                No attributes yet. Add one to start capturing prospect data.
              </div>
            )}
          </div>
        </aside>
      )}

      {transcriptImportSession && (
        <UploadTranscriptModal
          key={transcriptImportSession.id}
          session={transcriptImportSession}
          onClose={() => setTranscriptImportSession(null)}
        />
      )}
      {showUpcomingModal && (
        <div
          className="account-calendar-modal-overlay"
          onClick={() => {
            setShowUpcomingModal(false);
            setUpcomingSearch("");
          }}
        >
          <div
            className="account-calendar-modal account-calendar-modal--wide"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="account-calendar-modal__header">
              <h4>Link Meeting</h4>
              <Tooltip content="Close" position="top">
                <button
                  className="account-calendar-modal__close"
                  onClick={() => {
                    setShowUpcomingModal(false);
                    setUpcomingSearch("");
                  }}
                  aria-label="Close"
                >
                  <CloseIcon width={14} height={14} />
                </button>
              </Tooltip>
            </div>
            <div className="account-calendar-modal__search">
              <SearchIcon width={14} height={14} />
              <input
                type="text"
                placeholder="Search meetings..."
                value={upcomingSearch}
                onChange={(e) => setUpcomingSearch(e.target.value)}
                autoFocus
              />
            </div>
            <div className="account-calendar-modal__content">
              {linkableExistingMeetings.length === 0 &&
              filteredUpcomingMeetings.length === 0 &&
              (isLoadingExistingMeetings ||
                (isLoadingUpcoming && !hasUpcomingCache)) ? (
                <div className="account-calendar-event-list account-calendar-event-list--loading">
                  {Array.from({ length: 5 }).map((_, index) => (
                    <div
                      key={`placeholder-${index}`}
                      className="account-calendar-event-item account-calendar-event-item--placeholder"
                    >
                      <div className="account-calendar-event-summary" />
                      <div className="account-calendar-event-time" />
                    </div>
                  ))}
                </div>
              ) : upcomingError &&
                !hasUpcomingCache &&
                existingMeetingsError ? (
                <div className="account-calendar-modal__empty">
                  Meetings unavailable
                </div>
              ) : linkableExistingMeetings.length === 0 &&
                filteredUpcomingMeetings.length === 0 ? (
                <div className="account-calendar-modal__empty">
                  {upcomingSearch
                    ? "No matching meetings"
                    : "No meetings available to link"}
                </div>
              ) : (
                <>
                  {linkableExistingMeetings.length > 0 && (
                    <div className="account-calendar-event-list">
                      <div className="account-calendar-event-list__label">
                        Existing meetings
                      </div>
                      {linkableExistingMeetings.map((session) => {
                        const sessionDateTime = formatSessionDateTime(session);
                        return (
                          <button
                            key={`session-${session.id}`}
                            className="account-calendar-event-item"
                            onClick={() => handleLinkExistingMeeting(session)}
                            disabled={linkingSessionId === session.id}
                          >
                            <div className="account-calendar-event-summary">
                              {resolveSessionTitle(session)}
                            </div>
                            <div className="account-calendar-event-time">
                              {sessionDateTime.date} at {sessionDateTime.time}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {filteredUpcomingMeetings.length > 0 && (
                    <div className="account-calendar-event-list">
                      <div className="account-calendar-event-list__label">
                        Upcoming calendar events
                      </div>
                      {filteredUpcomingMeetings.map((event) => {
                        const isSuggested = eventMatchesAccount(event);
                        return (
                          <button
                            key={`event-${event.id}`}
                            className={`account-calendar-event-item ${isSuggested ? "account-calendar-event-item--suggested" : ""}`}
                            onClick={() => handleLinkUpcomingMeeting(event)}
                            disabled={linkingEventId === event.id}
                          >
                            <div className="account-calendar-event-summary">
                              {event.summary || "Untitled meeting"}
                              {isSuggested && (
                                <span className="account-calendar-event-badge">
                                  Suggested
                                </span>
                              )}
                            </div>
                            <div className="account-calendar-event-time">
                              {formatUpcomingTime(event.start)}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
