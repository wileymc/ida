import { SettingsNavigation } from "../../../packages/ui/src/SettingsNavigation";
import {
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke, listen, emit, askDialog, isDesktop } from "../../lib/platform";
import {
  autoLinkCalendarEventsDetailed,
  syncCalendarEventTimes,
} from "../../lib/calendarSyncCoordinator";
import {
  LuBell,
  LuBookOpen,
  LuBuilding2,
  LuCalendarDays,
  LuCircleUserRound,
  LuDatabase,
  LuHardDrive,
  LuKeyboard,
  LuLayers3,
  LuLetterText,
  LuMic,
  LuPackage,
  LuPalette,
  LuPlug,
  LuSparkles,
  LuTerminal,
  LuUsers,
} from "react-icons/lu";
import { toast } from "sonner";
import { useVaults } from "../../hooks/useVaults";
import { resolveWorkspaceLogoUrl } from "../../hooks/useWorkspaceLogoUrl";
import type { Theme } from "../../hooks/useTheme";
import { AccountLogoSetting } from "./AccountLogoSetting";
import { AppearanceSection } from "../../../packages/ui/src/AppearanceSection";
import { VocabularySettings } from "../VocabularySettings";
import { AcronymSettings } from "../AcronymSettings";
import type { CopyButtonRef } from "../CopyButton";
import type {
  Vault,
  VaultUpdate,
  KeywordTrigger,
  TriggerSuggestion,
} from "../../types";
import {
  ShortcutDefinition,
  ShortcutBinding,
} from "../../hooks/useCustomShortcuts";
import { toastError } from "../../utils/toastUtils";
import { getProxyImageUrl } from "../../utils/mediaProxy";
import { getWorkspaceUrlPrefix } from "../../utils/shareLinks";
import { queryKeys } from "../../lib/queryClient";
import { fetchWorkspaceUsers } from "../../utils/workspaceUsers";
import {
  upsertMcpServer,
  type McpServerConfig,
} from "../../utils/mcpServers";
import {
  DEFAULT_STAGE_CONFIGS,
  normalizeStageConfigs,
} from "../../utils/accountStages";
import type { StageConfig } from "../../types";
import { useGenerateAvatar } from "../GenerativeAvatar";
import { AvatarChoices } from "../../../packages/ui/src/AvatarChoices";
import { PlaceholderAvatar } from "../PlaceholderAvatar";
import type { SubscriptionStatus } from "../SubscriptionModal";
import { ProfileSection } from "./sections/ProfileSection";
import { ApplicationSection } from "./sections/ApplicationSection";
import { StorageSection } from "./sections/StorageSection";
import { WorkspaceSection } from "./sections/WorkspaceSection";
import { MembersSection } from "./sections/MembersSection";
import { WorkflowSection } from "./sections/WorkflowSection";
import { CalendarSection } from "./sections/CalendarSection";
import { DocumentationSection } from "./sections/DocumentationSection";
import { IntegrationsSection } from "./sections/IntegrationsSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import {
  CheckIcon,
  CloseIcon,
} from "../icons";

interface OrganizationInfo {
  id: string;
  name: string;
  permission: string;
}

interface OrgUser {
  email: string;
  name: string;
  picture: string | null;
  can_read: boolean;
  can_write: boolean;
  can_admin: boolean;
}

interface OrgUserNameMutationStatus {
  email: string;
  desired_name: string;
  status: "pending" | "failed";
  retry_count: number;
  last_error: string | null;
  updated_at: number;
}

interface LocalFirstMutationResponse {
  status: "sent" | "queued";
  message: string;
}

interface ActiveVault {
  vault_id: string;
}

type WorkspaceSwitchTransitionDetail = {
  phase: "start" | "end";
  vaultId: string;
  vaultName?: string | null;
  previousVaultId?: string | null;
};

const WORKSPACE_PROFILE_AUTOSAVE_DEBOUNCE_MS = 700;
const WORKSPACE_SLUG_LOOKUP_DEBOUNCE_MS = 700;
const WORKSPACE_SLUG_MIN_LENGTH = 3;
const WORKSPACE_SLUG_MAX_LENGTH = 48;
const RESERVED_WORKSPACE_SLUGS = new Set(["setup"]);

type WorkspaceSlugCheckStatus =
  | "idle"
  | "checking"
  | "available"
  | "current"
  | "collision"
  | "error";

interface ResolveCloudVaultBySlugResponse {
  status: "accessible" | "not_found" | "forbidden" | "error";
  vault?: {
    vault_id?: string | null;
    name?: string | null;
  } | null;
}

interface WorkspaceVaultChangedEventPayload {
  active_vault_id?: string | null;
  active_vault_slug?: string | null;
}

function isValidWorkspaceSlug(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

function getWorkspaceSlugValidationError(
  normalizedSlug: string,
  currentSlug: string,
): string | null {
  if (!currentSlug && !normalizedSlug) {
    return null;
  }

  if (!normalizedSlug) {
    return "Slug is required";
  }

  if (normalizedSlug.length < WORKSPACE_SLUG_MIN_LENGTH) {
    return `Slug must be at least ${WORKSPACE_SLUG_MIN_LENGTH} characters`;
  }

  if (normalizedSlug.length > WORKSPACE_SLUG_MAX_LENGTH) {
    return `Slug must be ${WORKSPACE_SLUG_MAX_LENGTH} characters or fewer`;
  }

  if (!isValidWorkspaceSlug(normalizedSlug)) {
    return "Use lowercase letters, numbers, and single hyphens only";
  }

  if (RESERVED_WORKSPACE_SLUGS.has(normalizedSlug)) {
    return "That URL is reserved";
  }

  return null;
}

function emitWorkspaceSwitchTransition(
  detail: WorkspaceSwitchTransitionDetail,
) {
  window.dispatchEvent(
    new CustomEvent<WorkspaceSwitchTransitionDetail>(
      "workspace-switch-transition",
      { detail },
    ),
  );
}

interface PersistedFiscalYearConfig {
  enabled: boolean;
  start_month: number;
  start_day: number;
}

interface PersistedAccountHandoffConfig {
  include_ai_summary: boolean;
  max_recent_sessions: number;
  max_session_notes: number;
  max_pinned_resources: number;
  max_comments: number;
  summary_prompt_addendum: string;
  markdown_template: string;
}

interface PersistedCalendarMetricsConfig {
  include_internal_meetings: boolean;
  include_partner_meetings?: boolean;
  include_external_meetings: boolean;
  include_unaccepted_internal_meetings: boolean;
  include_unaccepted_partner_meetings?: boolean;
  include_unaccepted_external_meetings: boolean;
}

interface PersistedCalendarLookaheadConfig {
  include_internal_meetings: boolean;
  include_partner_meetings?: boolean;
  include_external_meetings: boolean;
  include_unaccepted_internal_meetings: boolean;
  include_unaccepted_partner_meetings?: boolean;
  include_unaccepted_external_meetings: boolean;
}

interface PersistedCalendarDomainRules {
  internal_domains?: string[];
  partner_domains: string[];
  ignored_domains?: string[];
}

type CalendarLookaheadRunConfig = PersistedCalendarLookaheadConfig &
  PersistedCalendarDomainRules;

interface WorkspaceConfig {
  active_vaults: ActiveVault[];
  fiscal_year_config?: PersistedFiscalYearConfig;
  home_coming_up_limit?: number;
  mcp_servers?: Record<string, McpServerConfig>;
  account_stages?: StageConfig[] | string[];
  account_handoff_config?: PersistedAccountHandoffConfig;
  calendar_metrics_config?: PersistedCalendarMetricsConfig;
  calendar_lookahead_config?: PersistedCalendarLookaheadConfig;
  calendar_domain_rules?: PersistedCalendarDomainRules | null;
}

interface McpServerTestResult {
  server_name: string;
  url: string;
  ok: boolean;
  tool_count: number;
  error: string | null;
}

interface McpDiscoveredTool {
  name: string;
  description: string | null;
  input_schema: unknown;
}

interface McpServerToolsResult {
  server_name: string;
  url: string;
  ok: boolean;
  tools: McpDiscoveredTool[];
  error: string | null;
}

interface CloudVaultInfo {
  vault_id: string;
  name?: string;
  org_id?: string | null;
  permission: string;
}

interface DeletedVaultInfo {
  vault_id: string;
  name: string;
  org_id?: string | null;
  permission: string;
  deleted_at: number;
  purge_after: number;
  deleted_by?: string | null;
}

import { ShortcutEditor } from "./ShortcutEditor";
import "../KeyboardShortcutsModal.css";
import "./SettingsView.css";

export type SettingsSection =
  | "profile"
  | "application"
  | "storage"
  | "workspace"
  | "members"
  | "workflow"
  | "calendar"
  | "documentation"
  | "integrations"
  | "notifications"
  | "system-prompt"
  | "vocabulary"
  | "acronyms"
  | "shortcuts"
  | "permissions"
  | "appearance"
  | "developer";

interface UserInfo {
  name: string;
  email: string;
  username?: string | null;
  role?: string | null;
  picture: string;
}

interface DbStats {
  is_indexed: boolean;
  total_chunks: number;
}

interface AppBuildInfo {
  version: string;
  commit: string;
  build_date: string;
}

const inferDisplayNameFromEmail = (email: string): string | null => {
  const localPart = email.trim().split("@")[0]?.trim();
  if (!localPart) return null;

  const tokens = localPart
    .split(/[._-]+/)
    .map((token) => token.replace(/[^a-zA-Z0-9]/g, ""))
    .filter(Boolean)
    .map(
      (token) => token.charAt(0).toUpperCase() + token.slice(1).toLowerCase(),
    );

  if (tokens.length === 0) return null;
  return tokens.join(" ");
};

const resolveMemberDisplayName = (
  name: string | null | undefined,
  email: string,
): string => {
  const trimmedName = name?.trim();
  if (trimmedName && trimmedName.toLowerCase() !== email.trim().toLowerCase()) {
    return trimmedName;
  }
  return inferDisplayNameFromEmail(email) || trimmedName || email;
};

const MAX_WORKSPACE_LOGO_BYTES = 8 * 1024 * 1024;
const ALLOWED_WORKSPACE_LOGO_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const ALLOWED_WORKSPACE_LOGO_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
]);

function isAllowedWorkspaceLogoFile(file: File): boolean {
  const normalizedType = file.type.trim().toLowerCase();
  if (normalizedType && ALLOWED_WORKSPACE_LOGO_MIME_TYPES.has(normalizedType)) {
    return true;
  }

  // Drag-and-drop can yield empty MIME types in some environments.
  const extension = file.name.split(".").pop()?.trim().toLowerCase();
  return Boolean(extension && ALLOWED_WORKSPACE_LOGO_EXTENSIONS.has(extension));
}

type FiscalYearConfig = {
  enabled: boolean;
  startMonth: number;
  startDay: number;
};

const DEFAULT_HOME_COMING_UP_LIMIT = 5;
const MIN_HOME_COMING_UP_LIMIT = 1;
const MAX_HOME_COMING_UP_LIMIT = 20;

type CalendarMetricsConfig = {
  includeInternalMeetings: boolean;
  includePartnerMeetings: boolean;
  includeExternalMeetings: boolean;
  includeUnacceptedInternalMeetings: boolean;
  includeUnacceptedPartnerMeetings: boolean;
  includeUnacceptedExternalMeetings: boolean;
};

type CalendarLookaheadConfig = {
  includeInternalMeetings: boolean;
  includePartnerMeetings: boolean;
  includeExternalMeetings: boolean;
  includeUnacceptedInternalMeetings: boolean;
  includeUnacceptedPartnerMeetings: boolean;
  includeUnacceptedExternalMeetings: boolean;
};

type CalendarDomainRulesConfig = {
  internalDomains: string[];
  partnerDomains: string[];
  ignoredDomains: string[];
};

const DEFAULT_CALENDAR_IGNORED_DOMAINS = ["resource.calendar.google.com"];

type AccountHandoffConfig = {
  includeAiSummary: boolean;
  maxRecentSessions: number;
  maxSessionNotes: number;
  maxPinnedResources: number;
  maxComments: number;
  summaryPromptAddendum: string;
  markdownTemplate: string;
};

const DEFAULT_ACCOUNT_HANDOFF_TEMPLATE = `# Account Handoff: {{account_name}}

Generated: {{generated_at}}

## Account Snapshot
{{account_snapshot}}

## AI Executive Summary
{{ai_summary}}

## Suggested Next Steps
{{suggested_next_steps}}

## Recent Meetings
{{recent_sessions}}

## Account Notes
{{account_notes}}

## Meeting Note Highlights
{{session_note_highlights}}

## Pinned Resources
{{pinned_resources}}

## Team Comments
{{team_comments}}
`;

const normalizeFiscalYearConfig = (input: unknown): FiscalYearConfig => {
  if (!input || typeof input !== "object") {
    return { enabled: false, startMonth: 2, startDay: 1 };
  }

  const obj = input as Partial<FiscalYearConfig> &
    Partial<PersistedFiscalYearConfig>;
  const enabled = Boolean(obj.enabled);
  const rawStartMonth = obj.startMonth ?? obj.start_month;
  const rawStartDay = obj.startDay ?? obj.start_day;
  const startMonth = Number.isFinite(rawStartMonth)
    ? Math.min(12, Math.max(1, Math.trunc(rawStartMonth as number)))
    : 2;
  const startDay = Number.isFinite(rawStartDay)
    ? Math.min(28, Math.max(1, Math.trunc(rawStartDay as number)))
    : 1;
  return { enabled, startMonth, startDay };
};

const toPersistedFiscalYearConfig = (
  config: FiscalYearConfig,
): PersistedFiscalYearConfig => ({
  enabled: config.enabled,
  start_month: config.startMonth,
  start_day: config.startDay,
});

const normalizeHomeComingUpLimit = (input: unknown): number => {
  if (!Number.isFinite(input)) {
    return DEFAULT_HOME_COMING_UP_LIMIT;
  }

  return Math.min(
    MAX_HOME_COMING_UP_LIMIT,
    Math.max(MIN_HOME_COMING_UP_LIMIT, Math.trunc(Number(input))),
  );
};

const normalizeAccountHandoffConfig = (
  input: unknown,
): AccountHandoffConfig => {
  if (!input || typeof input !== "object") {
    return {
      includeAiSummary: true,
      maxRecentSessions: 12,
      maxSessionNotes: 10,
      maxPinnedResources: 25,
      maxComments: 25,
      summaryPromptAddendum: "",
      markdownTemplate: DEFAULT_ACCOUNT_HANDOFF_TEMPLATE,
    };
  }

  const obj = input as Partial<AccountHandoffConfig> &
    Partial<PersistedAccountHandoffConfig>;

  const normalizeCount = (value: unknown, fallback: number): number => {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(100, Math.max(1, Math.trunc(Number(value))));
  };

  return {
    includeAiSummary: Boolean(
      obj.includeAiSummary ?? obj.include_ai_summary ?? true,
    ),
    maxRecentSessions: normalizeCount(
      obj.maxRecentSessions ?? obj.max_recent_sessions,
      12,
    ),
    maxSessionNotes: normalizeCount(
      obj.maxSessionNotes ?? obj.max_session_notes,
      10,
    ),
    maxPinnedResources: normalizeCount(
      obj.maxPinnedResources ?? obj.max_pinned_resources,
      25,
    ),
    maxComments: normalizeCount(obj.maxComments ?? obj.max_comments, 25),
    summaryPromptAddendum: String(
      obj.summaryPromptAddendum ?? obj.summary_prompt_addendum ?? "",
    ),
    markdownTemplate: String(
      obj.markdownTemplate ??
        obj.markdown_template ??
        DEFAULT_ACCOUNT_HANDOFF_TEMPLATE,
    ),
  };
};

const toPersistedAccountHandoffConfig = (
  config: AccountHandoffConfig,
): PersistedAccountHandoffConfig => ({
  include_ai_summary: config.includeAiSummary,
  max_recent_sessions: config.maxRecentSessions,
  max_session_notes: config.maxSessionNotes,
  max_pinned_resources: config.maxPinnedResources,
  max_comments: config.maxComments,
  summary_prompt_addendum: config.summaryPromptAddendum,
  markdown_template: config.markdownTemplate,
});

const normalizePartnerDomain = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
  return normalized.length > 0 && normalized.includes(".") ? normalized : null;
};

const normalizePartnerDomains = (input: unknown): string[] => {
  const values = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[,\n;]/)
      : [];
  const domains: string[] = [];
  for (const value of values) {
    const domain = normalizePartnerDomain(value);
    if (domain && !domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
};

const normalizeIgnoredDomains = (input: unknown): string[] => {
  const domains = [...DEFAULT_CALENDAR_IGNORED_DOMAINS];
  for (const domain of normalizePartnerDomains(input)) {
    if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
};

const normalizeCalendarMetricsConfig = (
  input: unknown,
): CalendarMetricsConfig => {
  if (!input || typeof input !== "object") {
    return {
      includeInternalMeetings: true,
      includePartnerMeetings: true,
      includeExternalMeetings: true,
      includeUnacceptedInternalMeetings: false,
      includeUnacceptedPartnerMeetings: false,
      includeUnacceptedExternalMeetings: false,
    };
  }

  const obj = input as Partial<CalendarMetricsConfig> &
    Partial<PersistedCalendarMetricsConfig>;
  return {
    includeInternalMeetings: Boolean(
      obj.includeInternalMeetings ?? obj.include_internal_meetings ?? true,
    ),
    includePartnerMeetings: Boolean(
      obj.includePartnerMeetings ?? obj.include_partner_meetings ?? true,
    ),
    includeExternalMeetings: Boolean(
      obj.includeExternalMeetings ?? obj.include_external_meetings ?? true,
    ),
    includeUnacceptedInternalMeetings: Boolean(
      obj.includeUnacceptedInternalMeetings ??
      obj.include_unaccepted_internal_meetings ??
      false,
    ),
    includeUnacceptedPartnerMeetings: Boolean(
      obj.includeUnacceptedPartnerMeetings ??
      obj.include_unaccepted_partner_meetings ??
      false,
    ),
    includeUnacceptedExternalMeetings: Boolean(
      obj.includeUnacceptedExternalMeetings ??
      obj.include_unaccepted_external_meetings ??
      false,
    ),
  };
};

const normalizeCalendarLookaheadConfig = (
  input: unknown,
): CalendarLookaheadConfig => {
  if (!input || typeof input !== "object") {
    return {
      includeInternalMeetings: false,
      includePartnerMeetings: true,
      includeExternalMeetings: true,
      includeUnacceptedInternalMeetings: false,
      includeUnacceptedPartnerMeetings: true,
      includeUnacceptedExternalMeetings: true,
    };
  }

  const obj = input as Partial<CalendarLookaheadConfig> &
    Partial<PersistedCalendarLookaheadConfig>;
  return {
    includeInternalMeetings: Boolean(
      obj.includeInternalMeetings ?? obj.include_internal_meetings ?? false,
    ),
    includePartnerMeetings: Boolean(
      obj.includePartnerMeetings ?? obj.include_partner_meetings ?? true,
    ),
    includeExternalMeetings: Boolean(
      obj.includeExternalMeetings ?? obj.include_external_meetings ?? true,
    ),
    includeUnacceptedInternalMeetings: Boolean(
      obj.includeUnacceptedInternalMeetings ??
      obj.include_unaccepted_internal_meetings ??
      false,
    ),
    includeUnacceptedPartnerMeetings: Boolean(
      obj.includeUnacceptedPartnerMeetings ??
      obj.include_unaccepted_partner_meetings ??
      true,
    ),
    includeUnacceptedExternalMeetings: Boolean(
      obj.includeUnacceptedExternalMeetings ??
      obj.include_unaccepted_external_meetings ??
      true,
    ),
  };
};

const normalizeCalendarDomainRules = (
  input: unknown,
): CalendarDomainRulesConfig => {
  if (!input || typeof input !== "object") {
    return {
      internalDomains: [],
      partnerDomains: [],
      ignoredDomains: [...DEFAULT_CALENDAR_IGNORED_DOMAINS],
    };
  }

  const obj = input as Partial<CalendarDomainRulesConfig> &
    Partial<PersistedCalendarDomainRules>;
  return {
    internalDomains: normalizePartnerDomains(
      obj.internalDomains ?? obj.internal_domains ?? [],
    ),
    partnerDomains: normalizePartnerDomains(
      obj.partnerDomains ?? obj.partner_domains ?? [],
    ),
    ignoredDomains: normalizeIgnoredDomains(
      obj.ignoredDomains ?? obj.ignored_domains ?? [],
    ),
  };
};

const toPersistedCalendarMetricsConfig = (
  config: CalendarMetricsConfig,
): PersistedCalendarMetricsConfig => ({
  include_internal_meetings: config.includeInternalMeetings,
  include_partner_meetings: config.includePartnerMeetings,
  include_external_meetings: config.includeExternalMeetings,
  include_unaccepted_internal_meetings:
    config.includeUnacceptedInternalMeetings,
  include_unaccepted_partner_meetings: config.includeUnacceptedPartnerMeetings,
  include_unaccepted_external_meetings:
    config.includeUnacceptedExternalMeetings,
});

const toPersistedCalendarLookaheadConfig = (
  config: CalendarLookaheadConfig,
): PersistedCalendarLookaheadConfig => ({
  include_internal_meetings: config.includeInternalMeetings,
  include_partner_meetings: config.includePartnerMeetings,
  include_external_meetings: config.includeExternalMeetings,
  include_unaccepted_internal_meetings:
    config.includeUnacceptedInternalMeetings,
  include_unaccepted_partner_meetings: config.includeUnacceptedPartnerMeetings,
  include_unaccepted_external_meetings:
    config.includeUnacceptedExternalMeetings,
});

const toPersistedCalendarDomainRules = (
  config: CalendarDomainRulesConfig,
): PersistedCalendarDomainRules => ({
  internal_domains: normalizePartnerDomains(config.internalDomains),
  partner_domains: normalizePartnerDomains(config.partnerDomains),
  ignored_domains: normalizeIgnoredDomains(config.ignoredDomains),
});

const toCalendarLookaheadRunConfig = (
  lookaheadConfig: CalendarLookaheadConfig,
  domainRulesConfig: CalendarDomainRulesConfig,
): CalendarLookaheadRunConfig => ({
  ...toPersistedCalendarLookaheadConfig(lookaheadConfig),
  ...toPersistedCalendarDomainRules(domainRulesConfig),
});

const stableSerializeAccountStages = (configs: StageConfig[]): string =>
  JSON.stringify(normalizeStageConfigs(configs));

const MCP_NO_AUTH_EXAMPLE_NAME = "Context7Docs";
const MCP_NO_AUTH_EXAMPLE_URL = "https://mcp.context7.com/mcp";

const deriveMcpServerName = (url: string): string => {
  const fallback = "McpServer";
  const trimmed = url.trim();
  if (!trimmed) {
    return fallback;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname
      .split(".")
      .filter(Boolean)
      .slice(0, 2)
      .join("_");
    const path =
      parsed.pathname.split("/").filter(Boolean).slice(-1)[0] ?? "mcp";
    const base = `${host || "server"}_${path}`;
    const alphanumeric = base.replace(/[^a-zA-Z0-9_]/g, "_");
    return alphanumeric || fallback;
  } catch {
    return fallback;
  }
};

const normalizeMcpServers = (
  input: unknown,
): Record<string, McpServerConfig> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const result: Record<string, McpServerConfig> = {};
  for (const [name, rawConfig] of Object.entries(
    input as Record<string, unknown>,
  )) {
    if (!name.trim()) continue;
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig))
      continue;
    const url = (rawConfig as { url?: unknown }).url;
    if (typeof url !== "string") continue;
    const trimmedUrl = url.trim();
    if (!trimmedUrl) continue;
    const rawHeaders = (rawConfig as { headers?: unknown }).headers;
    const headerAuthorization =
      rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
        ? ((rawHeaders as { Authorization?: unknown; authorization?: unknown })
            .Authorization ??
          (rawHeaders as { Authorization?: unknown; authorization?: unknown })
            .authorization)
        : undefined;

    const rawToken =
      (rawConfig as { bearerToken?: unknown; bearer_token?: unknown })
        .bearerToken ??
      (rawConfig as { bearerToken?: unknown; bearer_token?: unknown })
        .bearer_token ??
      headerAuthorization;
    const trimmedToken = typeof rawToken === "string" ? rawToken.trim() : "";
    const rawTokenServerUrl =
      (rawConfig as { tokenServerUrl?: unknown; token_server_url?: unknown })
        .tokenServerUrl ??
      (rawConfig as { tokenServerUrl?: unknown; token_server_url?: unknown })
        .token_server_url;
    const trimmedTokenServerUrl =
      typeof rawTokenServerUrl === "string" ? rawTokenServerUrl.trim() : "";

    const rawApiToken =
      (rawConfig as { apiToken?: unknown; api_token?: unknown }).apiToken ??
      (rawConfig as { apiToken?: unknown; api_token?: unknown }).api_token;
    const trimmedApiToken =
      typeof rawApiToken === "string" ? rawApiToken.trim() : "";

    const normalized: McpServerConfig = { url: trimmedUrl };
    if (trimmedToken) {
      normalized.bearer_token = trimmedToken;
    }
    if (trimmedTokenServerUrl) {
      normalized.token_server_url = trimmedTokenServerUrl;
    }
    if (trimmedApiToken) {
      normalized.api_token = trimmedApiToken;
    }

    result[name.trim()] = normalized;
  }

  return result;
};

const stableSerializeMcpServers = (
  servers: Record<string, McpServerConfig>,
): string => {
  const sortedEntries = Object.entries(servers)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, config]) => {
      const normalized: {
        url: string;
        bearer_token?: string;
        token_server_url?: string;
        api_token?: string;
      } = { url: config.url };
      if (config.bearer_token) {
        normalized.bearer_token = config.bearer_token;
      }
      if (config.token_server_url) {
        normalized.token_server_url = config.token_server_url;
      }
      if (config.api_token) {
        normalized.api_token = config.api_token;
      }
      return [name, normalized];
    });
  return JSON.stringify(Object.fromEntries(sortedEntries));
};

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Failed to read image"));
    };
    reader.onerror = () => reject(new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}

function parseDataUrl(
  dataUrl: string,
): { contentType: string; dataBase64: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return null;
  }
  return {
    contentType: match[1],
    dataBase64: match[2],
  };
}

function canLoadImageUrl(url: string, timeoutMs = 12000): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };

    const timer = window.setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = `${url}${url.includes("?") ? "&" : "?"}cb=${Date.now()}`;
  });
}

interface SettingsViewProps {
  subscriptionStatus: SubscriptionStatus | null;
  billingWorkspaceId: string | null;
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onBack: () => void;
  activeWorkspaceSlug?: string | null;
  userInfo?: UserInfo | null;
  dbStats?: DbStats;
  docsBaseUrl: string;
  editedPrompt: string;
  savedPrompt: string;
  defaultPrompt: string;
  onEditedPromptChange: (value: string) => void;
  onSavePrompt: () => Promise<void>;
  onResetPrompt: () => Promise<void>;
  onSaveDocsBaseUrl: (value: string) => Promise<void>;
  keyboardShortcuts: ShortcutDefinition[];
  onUpdateShortcut: (id: string, binding: ShortcutBinding) => void;
  onResetShortcut: (id: string) => void;
  onResetAllShortcuts: () => void;
  isShortcutCustomized: (id: string) => boolean;
  findShortcutConflict: (
    id: string,
    binding: ShortcutBinding,
  ) => ShortcutDefinition | null;
  devMode: boolean;
  onToggleDevMode: () => void;
  syncDiagnosticsEnabled: boolean;
  onToggleSyncDiagnostics: () => void;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  bottomBarVisible: boolean;
  onToggleBottomBar: () => void;
  useDefaultCursor: boolean;
  onToggleDefaultCursor: () => void;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  onAssigneeAvatarStyleChange: (
    style: "google" | "pixel" | "sumi-e" | "radial-mandala",
  ) => void;
  updateStatus?:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "installed"
    | "error";
  updateInfo?: {
    version: string;
    notes: string;
    date: string | null;
  } | null;
  currentVersion?: string;
  onCheckForUpdates?: () => Promise<void>;
  updateProgress?: { downloaded: number; total: number | null } | null;
  onInstallUpdate?: () => void;
  isSuperAdmin?: boolean;
  onResearchChatDeleted?: (threadId: number) => void;
}

const defaultSections: Array<{
  id: SettingsSection;
  label: string;
  description: string;
  icon: JSX.Element;
}> = [
  {
    id: "profile",
    label: "Account",
    description: "Profile, sign-in, and identity",
    icon: <LuCircleUserRound size={16} />,
  },
  {
    id: "application",
    label: "Application",
    description: "Updates and build metadata",
    icon: <LuPackage size={16} />,
  },
  {
    id: "storage",
    label: "Storage",
    description: "Local data and cache usage",
    icon: <LuHardDrive size={16} />,
  },
  {
    id: "workspace",
    label: "Workspace",
    description: "Workspace profile and metadata",
    icon: <LuBuilding2 size={16} />,
  },
  {
    id: "members",
    label: "Members",
    description: "Invite and manage workspace access",
    icon: <LuUsers size={16} />,
  },
  {
    id: "workflow",
    label: "Workflow",
    description: "Stages and planning cycle",
    icon: <LuLayers3 size={16} />,
  },
  {
    id: "calendar",
    label: "Calendar",
    description: "Calendar view, syncing, and meeting rules",
    icon: <LuCalendarDays size={16} />,
  },
  {
    id: "documentation",
    label: "Documentation",
    description: "Indexing status and stats",
    icon: <LuDatabase size={16} />,
  },
  {
    id: "integrations",
    label: "Integrations",
    description: "Connect external tools",
    icon: <LuPlug size={16} />,
  },
  {
    id: "notifications",
    label: "Notifications",
    description: "Email alerts and collaboration updates",
    icon: <LuBell size={16} />,
  },
  {
    id: "system-prompt",
    label: "Custom Instructions",
    description: "Customize Ida's behavior",
    icon: <LuSparkles size={16} />,
  },
  {
    id: "vocabulary",
    label: "Custom Vocabulary",
    description: "Transcription terms (syncs to team)",
    icon: <LuBookOpen size={16} />,
  },
  {
    id: "acronyms",
    label: "Company Acronyms",
    description: "Expand acronyms (syncs to team)",
    icon: <LuLetterText size={16} />,
  },
  {
    id: "shortcuts",
    label: "Keyboard Shortcuts",
    description: "Power user commands",
    icon: <LuKeyboard size={16} />,
  },
  {
    id: "permissions",
    label: "Permissions",
    description: "Microphone & system access",
    icon: <LuMic size={16} />,
  },
  {
    id: "appearance",
    label: "Appearance",
    description: "Themes and visuals",
    icon: <LuPalette size={16} />,
  },
  {
    id: "developer",
    label: "Developer",
    description: "Diagnostics and tools",
    icon: <LuTerminal size={16} />,
  },
];

/** Sub-component: avatar style picker with Sumi-e generation support */
function AvatarStylePicker({
  assigneeAvatarStyle,
  onAssigneeAvatarStyleChange,
  userInfo,
}: {
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  onAssigneeAvatarStyleChange: (
    style: "google" | "pixel" | "sumi-e" | "radial-mandala",
  ) => void;
  userInfo?: { email: string; name?: string; picture?: string } | null;
}) {
  const { generate, isGenerating, error } = useGenerateAvatar();
  const [sumiePreview, setSumiePreview] = useState<string | null>(null);

  // Load cached preview on mount
  useEffect(() => {
    const seed = userInfo?.email || "sumi-e-avatar";
    invoke<string | null>("get_avatar", { seed })
      .then((cached) => {
        if (cached) setSumiePreview(cached);
      })
      .catch(() => {});
  }, [userInfo?.email]);

  const handleGenerate = async (force = false) => {
    const seed = userInfo?.email || "sumi-e-avatar";
    // Optimistically select sumi-e immediately so the UI feels responsive
    onAssigneeAvatarStyleChange("sumi-e");
    const result = await generate(seed, { force });
    if (result) {
      setSumiePreview(result);
    }
  };

  return <AvatarChoices assigneeAvatarStyle={assigneeAvatarStyle} onAssigneeAvatarStyleChange={onAssigneeAvatarStyleChange} userInfo={userInfo ? {...userInfo,picture:getProxyImageUrl(userInfo.picture) ?? userInfo.picture}:userInfo} description="Choose between Google photos, generative pixel art, deterministic radial mandalas, or AI-generated Sumi-e ink wash paintings.">
        <button
          type="button"
          className={`settings-avatar-option ${assigneeAvatarStyle === "sumi-e" ? "is-selected" : ""}`}
          onClick={() => {
            if (sumiePreview) {
              onAssigneeAvatarStyleChange("sumi-e");
            } else {
              handleGenerate();
            }
          }}
        >
          <span className="settings-avatar-preview">
            {sumiePreview ? (
              <img
                src={sumiePreview}
                alt="Sumi-e avatar"
                width={28}
                height={28}
                className="settings-avatar-preview-image"
              />
            ) : (
              <PlaceholderAvatar
                size={28}
                className={`settings-avatar-preview-svg${isGenerating ? " is-generating" : ""}`}
              />
            )}
            {isGenerating && !sumiePreview && (
              <span className="settings-avatar-generating-indicator" />
            )}
          </span>
          <span className="settings-avatar-meta">
            <span className="settings-avatar-title settings-avatar-title-row">
              Sumi-e
              {assigneeAvatarStyle === "sumi-e" && (
                <span
                  className={`settings-avatar-regenerate-pill ${isGenerating ? "is-disabled" : ""}`.trim()}
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!isGenerating) handleGenerate(!!sumiePreview);
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && !isGenerating) {
                      e.stopPropagation();
                      handleGenerate(!!sumiePreview);
                    }
                  }}
                >
                  {isGenerating ? "Generating…" : "Regenerate"}
                </span>
              )}
              {error && assigneeAvatarStyle === "sumi-e" && (
                <span className="settings-avatar-error">failed</span>
              )}
            </span>
            <span className="settings-avatar-description">
              Ink wash painting avatar unique to you
            </span>
          </span>
        </button>
  </AvatarChoices>;
}

export function SettingsView({
  subscriptionStatus,
  billingWorkspaceId,
  activeSection,
  onSectionChange,
  onBack,
  activeWorkspaceSlug,
  userInfo,
  docsBaseUrl,
  editedPrompt,
  savedPrompt,
  defaultPrompt,
  onEditedPromptChange,
  onSavePrompt,
  onResetPrompt,
  onSaveDocsBaseUrl,
  keyboardShortcuts,
  onUpdateShortcut,
  onResetShortcut,
  onResetAllShortcuts,
  isShortcutCustomized,
  findShortcutConflict,
  devMode,
  onToggleDevMode,
  syncDiagnosticsEnabled,
  onToggleSyncDiagnostics,
  theme,
  onThemeChange,
  bottomBarVisible,
  onToggleBottomBar,
  useDefaultCursor,
  onToggleDefaultCursor,
  assigneeAvatarStyle,
  onAssigneeAvatarStyleChange,
  updateStatus = "idle",
  updateInfo = null,
  currentVersion = "",
  onCheckForUpdates,
  updateProgress = null,
  onInstallUpdate,
  isSuperAdmin = false,
  onResearchChatDeleted,
}: SettingsViewProps) {
  // Compute whether prompt can be reset (different from default) and saved (different from saved)
  const canResetPrompt = editedPrompt !== defaultPrompt;
  const canSavePrompt = editedPrompt !== savedPrompt;

  // Permission state
  const [permissions, setPermissions] = useState<{
    microphone: boolean;
    screen_recording: boolean;
  }>({
    microphone: false,
    screen_recording: false,
  });
  const [permissionsLoaded, setPermissionsLoaded] = useState(false);
  // Cloud Sync state
  interface SyncStatus {
    is_syncing: boolean;
    last_synced_at: number;
    last_error: string | null;
    calendar_sync_enabled: boolean;
  }
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteCanWrite, setInviteCanWrite] = useState(true);
  const [inviteCanAdmin, setInviteCanAdmin] = useState(false);
  const [sendWorkspaceInviteEmail, setSendWorkspaceInviteEmail] =
    useState(true);
  const [isSendingInvite, setIsSendingInvite] = useState(false);
  const [removingMemberEmail, setRemovingMemberEmail] = useState<string | null>(
    null,
  );
  const [editingMemberEmail, setEditingMemberEmail] = useState<string | null>(
    null,
  );
  const [editingMemberName, setEditingMemberName] = useState("");
  const [updatingMemberNameEmail, setUpdatingMemberNameEmail] = useState<
    string | null
  >(null);
  const [isUpdatingCalendarSync, setIsUpdatingCalendarSync] = useState(false);
  const [activeWorkspaceVaultId, setActiveWorkspaceVaultId] = useState<
    string | null
  >(null);
  const [restoringWorkspaceId, setRestoringWorkspaceId] = useState<
    string | null
  >(null);
  const [appBuildInfo, setAppBuildInfo] = useState<AppBuildInfo | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    invoke<AppBuildInfo>("get_app_build_info")
      .then((info) => setAppBuildInfo(info))
      .catch((error) => {
        console.debug("Failed to load app build info:", error);
      });
  }, []);

  const fetchSyncStatus = useCallback(
    () => invoke<SyncStatus>("get_sync_manager_status"),
    [],
  );
  const fetchOrganizations = useCallback(
    () => invoke<OrganizationInfo[]>("get_sync_organizations"),
    [],
  );
  const fetchWorkspaceConfig = useCallback(
    () => invoke<WorkspaceConfig>("get_workspace_config"),
    [],
  );
  const fetchCloudVaults = useCallback(
    () => invoke<CloudVaultInfo[]>("list_cloud_vaults"),
    [],
  );
  const fetchDeletedCloudVaults = useCallback(
    () => invoke<DeletedVaultInfo[]>("list_deleted_cloud_vaults"),
    [],
  );

  const { data: syncStatus = null, isLoading: isSyncStatusLoading } = useQuery({
    queryKey: queryKeys.organizations.syncStatus(),
    queryFn: fetchSyncStatus,
    enabled: Boolean(userInfo),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  useQuery({
    queryKey: queryKeys.organizations.list(),
    queryFn: fetchOrganizations,
    enabled: Boolean(userInfo),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });

  const { data: workspaceConfigData = null } = useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: fetchWorkspaceConfig,
    enabled: true,
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const { data: cloudVaults = [] } = useQuery({
    queryKey: ["cloud-vaults", "settings"],
    queryFn: fetchCloudVaults,
    enabled: Boolean(userInfo),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
    refetchInterval: userInfo ? 15 * 1000 : false,
  });

  const {
    data: deletedCloudVaults = [],
    isLoading: isDeletedCloudVaultsLoading,
  } = useQuery({
    queryKey: ["deleted-cloud-vaults", "settings"],
    queryFn: fetchDeletedCloudVaults,
    enabled: Boolean(userInfo && activeSection === "workspace"),
    staleTime: 15 * 1000,
    gcTime: 5 * 60 * 1000,
    refetchInterval:
      userInfo && activeSection === "workspace" ? 30 * 1000 : false,
  });

  const { data: workspaceVaultsForAccess = [] } = useQuery({
    queryKey: queryKeys.vaults.list(),
    queryFn: () => invoke<Vault[]>("list_vaults"),
    enabled: Boolean(userInfo),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const hasWorkspaceSettingsPermission = useCallback(
    (permission?: string | null) => {
      if (!permission) return false;
      const normalizedPermission = permission.trim().toLowerCase();
      return (
        normalizedPermission === "owner" ||
        normalizedPermission === "admin" ||
        normalizedPermission === "write"
      );
    },
    [],
  );

  const hasWorkspaceAdminPermission = useCallback(
    (permission?: string | null) => {
      if (!permission) return false;
      const normalizedPermission = permission.trim().toLowerCase();
      return (
        normalizedPermission === "owner" || normalizedPermission === "admin"
      );
    },
    [],
  );

  const currentWorkspaceVaultId =
    activeWorkspaceVaultId ??
    workspaceConfigData?.active_vaults[0]?.vault_id ??
    "";
  const currentWorkspaceVaultName = useMemo(
    () =>
      workspaceVaultsForAccess.find(
        (vault) => vault.id === currentWorkspaceVaultId,
      )?.name ?? "",
    [currentWorkspaceVaultId, workspaceVaultsForAccess],
  );
  const currentWorkspaceCloudVault = useMemo(() => {
    const direct = cloudVaults.find(
      (vault) => vault.vault_id === currentWorkspaceVaultId,
    );
    if (direct) return direct;
    if (!currentWorkspaceVaultName) return null;
    const normalizedName = currentWorkspaceVaultName.trim().toLowerCase();
    return (
      cloudVaults.find(
        (vault) => (vault.name ?? "").trim().toLowerCase() === normalizedName,
      ) ?? null
    );
  }, [cloudVaults, currentWorkspaceVaultId, currentWorkspaceVaultName]);
  const currentWorkspaceVaultPermission =
    currentWorkspaceCloudVault?.permission ?? "";

  const membersVaultId = currentWorkspaceVaultId;
  const workspaceUsersProfileKey = userInfo?.email?.toLowerCase() || "unknown";

  const currentWorkspaceDisplayName =
    currentWorkspaceCloudVault?.name ??
    currentWorkspaceVaultName ??
    "Workspace";

  const canManageCurrentWorkspaceMembers = useMemo(
    () =>
      Boolean(
        isSuperAdmin ||
        hasWorkspaceSettingsPermission(currentWorkspaceVaultPermission),
      ),
    [
      currentWorkspaceVaultPermission,
      hasWorkspaceSettingsPermission,
      isSuperAdmin,
    ],
  );

  const canViewWorkspaceMemberSections = useMemo(
    () =>
      Boolean(
        isSuperAdmin ||
        hasWorkspaceAdminPermission(currentWorkspaceVaultPermission),
      ),
    [
      currentWorkspaceVaultPermission,
      hasWorkspaceAdminPermission,
      isSuperAdmin,
    ],
  );

  const canAccessWorkspaceSection = useMemo(() => {
    if (isSuperAdmin) return true;

    if (currentWorkspaceVaultPermission) {
      return hasWorkspaceSettingsPermission(currentWorkspaceVaultPermission);
    }

    return false;
  }, [
    currentWorkspaceVaultPermission,
    hasWorkspaceSettingsPermission,
    isSuperAdmin,
  ]);

  const canEditAccountStages = useMemo(
    () => Boolean(canAccessWorkspaceSection && currentWorkspaceVaultId),
    [canAccessWorkspaceSection, currentWorkspaceVaultId],
  );

  const sections = isDesktop()
    ? defaultSections
    : defaultSections.filter((s) => s.id !== "permissions" && s.id !== "storage");

  const { data: workspaceMembers = [], isLoading: isWorkspaceMembersLoading } =
    useQuery({
      queryKey: queryKeys.workspaceUsers.byVault(
        membersVaultId || "none",
        workspaceUsersProfileKey,
      ),
      queryFn: async () => {
        const users = await fetchWorkspaceUsers(membersVaultId || "");
        return users.map((user) => ({
          ...user,
          name: user.name || user.email,
          picture: user.picture ?? null,
        }));
      },
      enabled: Boolean(
        userInfo &&
        membersVaultId &&
        activeSection === "members" &&
        canViewWorkspaceMemberSections,
      ),
      staleTime: 5 * 60 * 1000,
      gcTime: 10 * 60 * 1000,
      refetchOnMount: true,
    });

  const { data: memberNameMutationStatuses = [] } = useQuery({
    queryKey: ["vault-users", membersVaultId || "none", "name-mutations"],
    queryFn: async () => {
      if (!membersVaultId) return [] as OrgUserNameMutationStatus[];
      const statuses = await invoke<OrgUserNameMutationStatus[] | undefined>(
        "get_vault_user_name_mutation_statuses",
        {
          vaultId: membersVaultId,
        },
      );
      return Array.isArray(statuses) ? statuses : [];
    },
    enabled: Boolean(
      userInfo &&
      membersVaultId &&
      activeSection === "members" &&
      canViewWorkspaceMemberSections,
    ),
    staleTime: 5 * 1000,
    gcTime: 10 * 60 * 1000,
    refetchInterval:
      activeSection === "members" && canViewWorkspaceMemberSections
        ? 10 * 1000
        : false,
  });

  const memberNameMutationByEmail = useMemo(() => {
    const byEmail = new Map<string, OrgUserNameMutationStatus>();
    for (const item of memberNameMutationStatuses) {
      byEmail.set(item.email.toLowerCase(), item);
    }
    return byEmail;
  }, [memberNameMutationStatuses]);

  const displayedWorkspaceMembers = useMemo(() => {
    const merged = workspaceMembers.map((member) => {
      const mutation = memberNameMutationByEmail.get(
        member.email.toLowerCase(),
      );
      if (!mutation) return member;
      return {
        ...member,
        name: mutation.desired_name,
      };
    });

    return merged.sort((a, b) => {
      const aName = resolveMemberDisplayName(a.name, a.email).toLowerCase();
      const bName = resolveMemberDisplayName(b.name, b.email).toLowerCase();
      return aName.localeCompare(bName);
    });
  }, [memberNameMutationByEmail, workspaceMembers]);

  // Load sync status
  const loadSyncData = useCallback(async () => {
    try {
      await queryClient.fetchQuery({
        queryKey: queryKeys.organizations.syncStatus(),
        queryFn: fetchSyncStatus,
        staleTime: 0,
      });
    } catch (error) {
      console.error("Failed to load sync data:", error);
    }
  }, [fetchSyncStatus, queryClient]);

  useEffect(() => {
    if (
      activeSection !== "profile" &&
      activeSection !== "workspace" &&
      activeSection !== "members"
    ) {
      return;
    }

    void loadSyncData();

    // Listen for sync completion to update status
    const unlistenSyncCompleted = listen("sync-completed", () => {
      void loadSyncData();
    });
    const unlistenWorkspaceChanged = listen(
      "workspace-vault-changed",
      async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceUsers.all,
          }),
        ]);
        void loadSyncData();
      },
    );
    const unlistenVaultUsersUpdated = listen(
      "vault-users-updated",
      async () => {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceUsers.byVault(
              membersVaultId || "none",
              workspaceUsersProfileKey,
            ),
          }),
          queryClient.invalidateQueries({
            queryKey: [
              "vault-users",
              membersVaultId || "none",
              "name-mutations",
            ],
          }),
        ]);
      },
    );
    const unlistenVaultUserNameMutationsUpdated = listen(
      "vault-user-name-mutations-updated",
      async (event) => {
        const payload = event.payload as { vault_id?: string } | undefined;
        if (!payload?.vault_id || payload.vault_id === membersVaultId) {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: queryKeys.workspaceUsers.byVault(
                membersVaultId || "none",
                workspaceUsersProfileKey,
              ),
            }),
            queryClient.invalidateQueries({
              queryKey: [
                "vault-users",
                membersVaultId || "none",
                "name-mutations",
              ],
            }),
          ]);
        }
      },
    );

    return () => {
      unlistenSyncCompleted.then((unlisten) => unlisten()).catch(() => {});
      unlistenWorkspaceChanged.then((unlisten) => unlisten()).catch(() => {});
      unlistenVaultUsersUpdated.then((unlisten) => unlisten()).catch(() => {});
      unlistenVaultUserNameMutationsUpdated
        .then((unlisten) => unlisten())
        .catch(() => {});
    };
  }, [
    activeSection,
    loadSyncData,
    membersVaultId,
    workspaceUsersProfileKey,
    queryClient,
  ]);

  const refreshMembersData = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceUsers.byVault(
          membersVaultId || "none",
          workspaceUsersProfileKey,
        ),
      }),
      queryClient.invalidateQueries({
        queryKey: ["vault-users", membersVaultId || "none", "name-mutations"],
      }),
      loadSyncData(),
    ]);
    await queryClient.invalidateQueries({
      queryKey: [...queryKeys.organizations.all, "users"],
    });
  }, [loadSyncData, membersVaultId, workspaceUsersProfileKey, queryClient]);

  const handleSendWorkspaceInvite = useCallback(async () => {
    const normalizedEmail = inviteEmail.trim().toLowerCase();

    if (!normalizedEmail) {
      toast.warning("Enter an email address");
      return;
    }

    if (!normalizedEmail.includes("@") || !normalizedEmail.includes(".")) {
      toast.warning("Enter a valid email address");
      return;
    }

    if (!membersVaultId) {
      toastError("No active workspace selected");
      return;
    }

    if (!canManageCurrentWorkspaceMembers) {
      toastError("You need admin access in this workspace to manage members");
      return;
    }

    try {
      setIsSendingInvite(true);
      const message = sendWorkspaceInviteEmail
        ? await invoke<string>("send_vault_invite", {
            email: normalizedEmail,
            vaultId: membersVaultId,
            canWrite: inviteCanWrite,
            canAdmin: inviteCanAdmin,
            customMessage: null,
            customSubject: null,
          })
        : await invoke<string>("add_vault_user", {
            email: normalizedEmail,
            vaultId: membersVaultId,
            canWrite: inviteCanWrite,
            canAdmin: inviteCanAdmin,
          });

      toast.success(
        sendWorkspaceInviteEmail
          ? message || `Invite sent to ${normalizedEmail}`
          : `Added ${normalizedEmail} to ${currentWorkspaceDisplayName}`,
      );
      setInviteEmail("");
      setInviteCanWrite(true);
      setInviteCanAdmin(false);
      await refreshMembersData();
    } catch (error) {
      console.error("Failed to send workspace invite:", error);
      toastError(
        error instanceof Error
          ? error.message
          : sendWorkspaceInviteEmail
            ? "Failed to send invite"
            : "Failed to add member",
      );
    } finally {
      setIsSendingInvite(false);
    }
  }, [
    canManageCurrentWorkspaceMembers,
    currentWorkspaceDisplayName,
    inviteCanAdmin,
    inviteCanWrite,
    inviteEmail,
    membersVaultId,
    sendWorkspaceInviteEmail,
    refreshMembersData,
  ]);

  const handleRemoveMember = useCallback(
    async (email: string) => {
      if (!membersVaultId) return;

      if (
        userInfo?.email &&
        userInfo.email.toLowerCase() === email.toLowerCase()
      ) {
        toast.warning("You cannot remove yourself");
        return;
      }

      const confirmed = await askDialog(
        `Remove ${email} from ${currentWorkspaceDisplayName}?`,
        {
          title: "Remove member",
          kind: "warning",
        },
      );

      if (!confirmed) return;

      try {
        setRemovingMemberEmail(email.toLowerCase());
        const message = await invoke<string>("remove_vault_user", {
          email,
          vaultId: membersVaultId,
        });

        toast.success(message || `Removed ${email}`);
        await refreshMembersData();
      } catch (error) {
        console.error("Failed to remove member:", error);
        toastError(
          error instanceof Error ? error.message : "Failed to remove member",
        );
      } finally {
        setRemovingMemberEmail(null);
      }
    },
    [
      currentWorkspaceDisplayName,
      membersVaultId,
      refreshMembersData,
      userInfo?.email,
    ],
  );

  const handleStartEditingMemberName = useCallback(
    (member: OrgUser) => {
      if (!canManageCurrentWorkspaceMembers) return;
      setEditingMemberEmail(member.email.toLowerCase());
      setEditingMemberName(resolveMemberDisplayName(member.name, member.email));
    },
    [canManageCurrentWorkspaceMembers],
  );

  const handleCancelEditingMemberName = useCallback(() => {
    setEditingMemberEmail(null);
    setEditingMemberName("");
  }, []);

  const handleSaveMemberName = useCallback(
    async (member: OrgUser) => {
      if (!membersVaultId || !canManageCurrentWorkspaceMembers) return;

      const normalizedEmail = member.email.toLowerCase();
      const nextName = editingMemberName.trim();

      if (!nextName) {
        toast.warning("Name cannot be empty");
        return;
      }

      const currentName = resolveMemberDisplayName(
        member.name,
        member.email,
      ).trim();
      if (nextName === currentName) {
        handleCancelEditingMemberName();
        return;
      }

      try {
        setUpdatingMemberNameEmail(normalizedEmail);
        const result = await invoke<LocalFirstMutationResponse>(
          "update_vault_user_name_local_first",
          {
            email: member.email,
            vaultId: membersVaultId,
            name: nextName,
          },
        );

        if (result.status === "queued") {
          toast(
            result.message || `Saved rename for ${member.email}; syncing soon`,
          );
        } else {
          toast.success(result.message || `Updated name for ${member.email}`);
        }
        handleCancelEditingMemberName();
        await refreshMembersData();
      } catch (error) {
        console.error("Failed to update member name:", error);
        const message =
          error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : typeof error === "object" &&
                  error !== null &&
                  "message" in error
                ? String(
                    (error as { message?: unknown }).message ||
                      "Failed to update member name",
                  )
                : "Failed to update member name";
        toastError(message);
      } finally {
        setUpdatingMemberNameEmail(null);
      }
    },
    [
      canManageCurrentWorkspaceMembers,
      editingMemberName,
      handleCancelEditingMemberName,
      membersVaultId,
      refreshMembersData,
    ],
  );

  const handleRetryMemberNameUpdate = useCallback(
    async (email: string) => {
      if (!membersVaultId) return;

      try {
        const result = await invoke<LocalFirstMutationResponse>(
          "retry_vault_user_name_update",
          {
            vaultId: membersVaultId,
            email,
          },
        );
        if (result.status === "queued") {
          toast(result.message || `Retry queued for ${email}`);
        } else {
          toast.success(result.message || `Updated name for ${email}`);
        }
      } catch (error) {
        console.error("Failed to retry member name update:", error);
        toastError(
          error instanceof Error
            ? error.message
            : "Failed to retry name update",
        );
      } finally {
        await refreshMembersData();
      }
    },
    [membersVaultId, refreshMembersData],
  );

  const getMemberRoleLabel = useCallback((member: OrgUser) => {
    if (member.can_admin) return "Admin";
    if (member.can_write) return "Editor";
    return "Viewer";
  }, []);

  const handleToggleCalendarSync = useCallback(
    async (enabled: boolean) => {
      if (isUpdatingCalendarSync) return;
      setIsUpdatingCalendarSync(true);
      queryClient.setQueryData<SyncStatus | null>(
        queryKeys.organizations.syncStatus(),
        (previous) =>
          previous
            ? { ...previous, calendar_sync_enabled: enabled }
            : {
                is_syncing: false,
                last_synced_at: 0,
                last_error: null,
                calendar_sync_enabled: enabled,
              },
      );

      try {
        const runCalendarSyncNow = async (reason: string) => {
          try {
            await syncCalendarEventTimes();
          } catch (calendarSyncError) {
            console.warn(
              "Failed to run calendar sync for calendar toggle:",
              calendarSyncError,
            );
          }

          await emit("sync-data-changed", {
            reason,
            domains: ["calendar"],
          });
        };

        // Do a final sync while still enabled before turning calendar sync off.
        if (!enabled) {
          await runCalendarSyncNow("calendar-sync-toggle-disable");
        }

        await invoke("set_calendar_sync_enabled", { enabled });

        // When enabling, refresh calendar-derived session times in the background
        // without triggering a full workspace sync/navigation side effects.
        if (enabled) {
          void runCalendarSyncNow("calendar-sync-toggle-enable");
        }

        if (enabled) {
          await emit("sync-data-changed", {
            reason: "calendar-sync-enabled",
            domains: ["calendar"],
          });
        } else {
          await emit("sync-data-changed", {
            reason: "calendar-sync-disabled",
            domains: ["calendar"],
          });
        }

        await queryClient.invalidateQueries({
          queryKey: queryKeys.organizations.syncStatus(),
        });
      } catch (error) {
        console.error("Failed to update calendar sync setting:", error);
        toastError("Failed to update calendar sync setting");
        void loadSyncData();
      } finally {
        setIsUpdatingCalendarSync(false);
      }
    },
    [isUpdatingCalendarSync, loadSyncData, queryClient],
  );

  // Documentation settings
  const [docsBaseUrlInput, setDocsBaseUrlInput] = useState(docsBaseUrl);
  const [savingDocsBaseUrl, setSavingDocsBaseUrl] = useState(false);

  const [instantRecsEnabled, setInstantRecsEnabled] = useState<boolean | null>(
    null,
  );
  const [recommendationSettingsLoading, setRecommendationSettingsLoading] =
    useState(false);
  const [savingRecommendationSettings, setSavingRecommendationSettings] =
    useState(false);
  const [fiscalYearConfig, setFiscalYearConfig] = useState<FiscalYearConfig>(
    () => normalizeFiscalYearConfig(null),
  );
  const [fiscalYearConfigHydrated, setFiscalYearConfigHydrated] =
    useState(false);
  const lastSavedFiscalYearConfigRef = useRef<string>(
    JSON.stringify(normalizeFiscalYearConfig(null)),
  );
  const [homeComingUpLimit, setHomeComingUpLimit] = useState<number>(
    DEFAULT_HOME_COMING_UP_LIMIT,
  );
  const [homeComingUpLimitHydrated, setHomeComingUpLimitHydrated] =
    useState(false);
  const lastSavedHomeComingUpLimitRef = useRef<string>(
    String(DEFAULT_HOME_COMING_UP_LIMIT),
  );
  const [calendarMetricsConfig, setCalendarMetricsConfig] =
    useState<CalendarMetricsConfig>(() => normalizeCalendarMetricsConfig(null));
  const [calendarMetricsConfigHydrated, setCalendarMetricsConfigHydrated] =
    useState(false);
  const lastSavedCalendarMetricsConfigRef = useRef<string>(
    JSON.stringify(normalizeCalendarMetricsConfig(null)),
  );
  const [calendarLookaheadConfig, setCalendarLookaheadConfig] =
    useState<CalendarLookaheadConfig>(() =>
      normalizeCalendarLookaheadConfig(null),
    );
  const [calendarLookaheadConfigHydrated, setCalendarLookaheadConfigHydrated] =
    useState(false);
  const lastSavedCalendarLookaheadConfigRef = useRef<string>(
    JSON.stringify(normalizeCalendarLookaheadConfig(null)),
  );
  const [calendarDomainRulesConfig, setCalendarDomainRulesConfig] =
    useState<CalendarDomainRulesConfig>(() =>
      normalizeCalendarDomainRules(null),
    );
  const [
    calendarDomainRulesConfigHydrated,
    setCalendarDomainRulesConfigHydrated,
  ] = useState(false);
  const lastSavedCalendarDomainRulesConfigRef = useRef<string>(
    JSON.stringify(normalizeCalendarDomainRules(null)),
  );
  const [accountStagesDraft, setAccountStagesDraft] = useState<StageConfig[]>(
    () => normalizeStageConfigs(null),
  );
  const [accountStagesHydrated, setAccountStagesHydrated] = useState(false);
  const [savingAccountStages, setSavingAccountStages] = useState(false);
  const [accountStagesError, setAccountStagesError] = useState<string | null>(
    null,
  );
  const [accountHandoffConfigDraft, setAccountHandoffConfigDraft] =
    useState<AccountHandoffConfig>(() => normalizeAccountHandoffConfig(null));
  const [accountHandoffConfigHydrated, setAccountHandoffConfigHydrated] =
    useState(false);
  const [savingAccountHandoffConfig, setSavingAccountHandoffConfig] =
    useState(false);
  const [draggedAccountStageIndex, setDraggedAccountStageIndex] = useState<
    number | null
  >(null);
  const [hoveredAccountStageIndex, setHoveredAccountStageIndex] = useState<
    number | null
  >(null);
  const [accountStageDropHint, setAccountStageDropHint] = useState<{
    index: number;
    placement: "before" | "after";
  } | null>(null);
  const [recentlyReorderedStageIndexes, setRecentlyReorderedStageIndexes] =
    useState<Set<number>>(new Set());
  const reorderFlashTimeoutRef = useRef<number | null>(null);
  const lastSavedAccountStagesRef = useRef<string>(
    stableSerializeAccountStages([...DEFAULT_STAGE_CONFIGS]),
  );
  const lastSavedAccountHandoffConfigRef = useRef<string>(
    JSON.stringify(normalizeAccountHandoffConfig(null)),
  );
  const [mcpServersDraft, setMcpServersDraft] = useState<
    Record<string, McpServerConfig>
  >({});
  const [savingMcpConfig, setSavingMcpConfig] = useState(false);
  const [mcpConfigError, setMcpConfigError] = useState<string | null>(null);
  const [mcpServerStatus, setMcpServerStatus] = useState<
    Record<string, McpServerTestResult>
  >({});
  const [mcpServerTools, setMcpServerTools] = useState<
    Record<string, McpServerToolsResult>
  >({});
  const [mcpServerTesting, setMcpServerTesting] = useState<
    Record<string, boolean>
  >({});
  const [mcpServerDiscovering, setMcpServerDiscovering] = useState<
    Record<string, boolean>
  >({});
  const [mcpFormServerName, setMcpFormServerName] = useState("");
  const [mcpFormUrl, setMcpFormUrl] = useState("");
  const [mcpFormBearerToken, setMcpFormBearerToken] = useState("");
  const [editingMcpServerName, setEditingMcpServerName] = useState<
    string | null
  >(null);
  const lastSavedMcpServersRef = useRef<string>(stableSerializeMcpServers({}));

  const runCalendarLookaheadForSettings = useCallback(
    async (
      lookaheadConfigToRun: CalendarLookaheadConfig,
      domainRulesConfigToRun: CalendarDomainRulesConfig,
    ) => {
      try {
        await autoLinkCalendarEventsDetailed(
          toCalendarLookaheadRunConfig(
            lookaheadConfigToRun,
            domainRulesConfigToRun,
          ),
          { force: true },
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all }),
          queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
          queryClient.invalidateQueries({ queryKey: queryKeys.calendar.all }),
        ]);
      } catch (error) {
        console.error(
          "Failed to run calendar lookahead after settings change:",
          error,
        );
        toastError("Failed to run calendar lookahead");
      }
    },
    [queryClient],
  );

  useEffect(() => {
    setDocsBaseUrlInput(docsBaseUrl);
  }, [docsBaseUrl]);

  useEffect(() => {
    let isActive = true;

    const loadRecommendationSettings = async () => {
      try {
        setRecommendationSettingsLoading(true);
        const enabled = await invoke<boolean>(
          "get_instant_recommendations_enabled",
        );
        if (isActive) {
          setInstantRecsEnabled(enabled);
        }
      } catch (error) {
        console.error("Failed to load recommendation settings:", error);
        toastError("Failed to load recommendation settings");
      } finally {
        if (isActive) {
          setRecommendationSettingsLoading(false);
        }
      }
    };

    void loadRecommendationSettings();

    return () => {
      isActive = false;
    };
  }, []);

  useEffect(() => {
    if (!workspaceConfigData) {
      return;
    }

    const normalized = normalizeFiscalYearConfig(
      workspaceConfigData.fiscal_year_config ?? null,
    );
    const serialized = JSON.stringify(normalized);
    lastSavedFiscalYearConfigRef.current = serialized;
    setFiscalYearConfig(normalized);
    setFiscalYearConfigHydrated(true);

    const normalizedHomeComingUpLimit = normalizeHomeComingUpLimit(
      workspaceConfigData.home_coming_up_limit,
    );
    lastSavedHomeComingUpLimitRef.current = String(
      normalizedHomeComingUpLimit,
    );
    setHomeComingUpLimit(normalizedHomeComingUpLimit);
    setHomeComingUpLimitHydrated(true);

    const normalizedAccountStages = normalizeStageConfigs(
      workspaceConfigData.account_stages ?? null,
    );
    const serializedAccountStages = stableSerializeAccountStages(
      normalizedAccountStages,
    );
    lastSavedAccountStagesRef.current = serializedAccountStages;
    setAccountStagesDraft(normalizedAccountStages);
    setAccountStagesHydrated(true);
    setAccountStagesError(null);

    const normalizedAccountHandoffConfig = normalizeAccountHandoffConfig(
      workspaceConfigData.account_handoff_config ?? null,
    );
    lastSavedAccountHandoffConfigRef.current = JSON.stringify(
      normalizedAccountHandoffConfig,
    );
    setAccountHandoffConfigDraft(normalizedAccountHandoffConfig);
    setAccountHandoffConfigHydrated(true);

    const normalizedMcpServers = normalizeMcpServers(
      workspaceConfigData.mcp_servers ?? null,
    );
    lastSavedMcpServersRef.current =
      stableSerializeMcpServers(normalizedMcpServers);
    setMcpServersDraft(normalizedMcpServers);
    setMcpConfigError(null);
    setEditingMcpServerName(null);
    setMcpFormServerName("");
    setMcpFormUrl("");
    setMcpFormBearerToken("");
  }, [workspaceConfigData]);

  useEffect(() => {
    let metricsParsed: unknown =
      workspaceConfigData?.calendar_metrics_config ?? null;
    let lookaheadParsed: unknown =
      workspaceConfigData?.calendar_lookahead_config ?? null;
    const domainRulesParsed: unknown =
      workspaceConfigData?.calendar_domain_rules ?? null;

    // Migration fallback for older local-only settings until workspace config exists.
    if (!metricsParsed) {
      try {
        const raw = localStorage.getItem("ida.calendarMetricsConfig.v1");
        if (raw) {
          metricsParsed = JSON.parse(raw);
        }
      } catch {
        metricsParsed = null;
      }
    }

    if (!lookaheadParsed) {
      try {
        const rawLookahead = localStorage.getItem(
          "ida.calendarLookaheadConfig.v1",
        );
        if (rawLookahead) {
          lookaheadParsed = JSON.parse(rawLookahead);
        }
      } catch {
        lookaheadParsed = null;
      }
    }

    const normalizedCalendarMetrics =
      normalizeCalendarMetricsConfig(metricsParsed);
    const serializedCalendarMetrics = JSON.stringify(normalizedCalendarMetrics);
    lastSavedCalendarMetricsConfigRef.current = serializedCalendarMetrics;
    setCalendarMetricsConfig(normalizedCalendarMetrics);
    setCalendarMetricsConfigHydrated(true);

    const normalizedLookaheadConfig =
      normalizeCalendarLookaheadConfig(lookaheadParsed);
    const serializedLookahead = JSON.stringify(normalizedLookaheadConfig);
    lastSavedCalendarLookaheadConfigRef.current = serializedLookahead;
    setCalendarLookaheadConfig(normalizedLookaheadConfig);
    setCalendarLookaheadConfigHydrated(true);

    const normalizedDomainRulesConfig =
      normalizeCalendarDomainRules(domainRulesParsed);
    const serializedDomainRules = JSON.stringify(normalizedDomainRulesConfig);
    lastSavedCalendarDomainRulesConfigRef.current = serializedDomainRules;
    setCalendarDomainRulesConfig(normalizedDomainRulesConfig);
    setCalendarDomainRulesConfigHydrated(true);
  }, [workspaceConfigData]);

  const sortedMcpServers = useMemo(
    () =>
      Object.entries(mcpServersDraft).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    [mcpServersDraft],
  );

  const hasUnsavedAccountStageChanges = useMemo(() => {
    if (!accountStagesHydrated) {
      return false;
    }

    return (
      stableSerializeAccountStages(accountStagesDraft) !==
      lastSavedAccountStagesRef.current
    );
  }, [accountStagesDraft, accountStagesHydrated]);

  const hasUnsavedAccountHandoffConfigChanges = useMemo(() => {
    if (!accountHandoffConfigHydrated) {
      return false;
    }

    return (
      JSON.stringify(accountHandoffConfigDraft) !==
      lastSavedAccountHandoffConfigRef.current
    );
  }, [accountHandoffConfigDraft, accountHandoffConfigHydrated]);

  useEffect(() => {
    if (!fiscalYearConfigHydrated) {
      return;
    }

    const serialized = JSON.stringify(fiscalYearConfig);
    if (serialized === lastSavedFiscalYearConfigRef.current) {
      return;
    }

    let isActive = true;
    const persistFiscalYearConfig = async () => {
      try {
        await invoke("set_workspace_fiscal_year_config", {
          fiscalYearConfig: toPersistedFiscalYearConfig(fiscalYearConfig),
        });
        if (isActive) {
          lastSavedFiscalYearConfigRef.current = serialized;
          await queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          });
        }
      } catch (error) {
        console.error("Failed to save fiscal year settings:", error);
        toastError("Failed to save fiscal year settings");
      }
    };

    void persistFiscalYearConfig();

    return () => {
      isActive = false;
    };
  }, [fiscalYearConfig, fiscalYearConfigHydrated, queryClient]);

  useEffect(() => {
    if (!homeComingUpLimitHydrated) {
      return;
    }

    const normalizedLimit = normalizeHomeComingUpLimit(homeComingUpLimit);
    const serialized = String(normalizedLimit);
    if (serialized === lastSavedHomeComingUpLimitRef.current) {
      return;
    }

    let isActive = true;
    const persistHomeComingUpLimit = async () => {
      try {
        await invoke("set_workspace_home_coming_up_limit", {
          homeComingUpLimit: normalizedLimit,
        });
        if (isActive) {
          lastSavedHomeComingUpLimitRef.current = serialized;
          setHomeComingUpLimit(normalizedLimit);
          await queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          });
        }
      } catch (error) {
        console.error("Failed to save home page settings:", error);
        toastError("Failed to save home page settings");
      }
    };

    void persistHomeComingUpLimit();

    return () => {
      isActive = false;
    };
  }, [homeComingUpLimit, homeComingUpLimitHydrated, queryClient]);

  useEffect(() => {
    if (!calendarMetricsConfigHydrated) {
      return;
    }

    const serialized = JSON.stringify(calendarMetricsConfig);
    if (serialized === lastSavedCalendarMetricsConfigRef.current) {
      return;
    }

    let isActive = true;
    const persistCalendarMetricsConfig = async () => {
      try {
        await invoke("set_workspace_calendar_metrics_config", {
          calendarMetricsConfig: toPersistedCalendarMetricsConfig(
            calendarMetricsConfig,
          ),
        });
        if (isActive) {
          lastSavedCalendarMetricsConfigRef.current = serialized;
          try {
            localStorage.setItem("ida.calendarMetricsConfig.v1", serialized);
          } catch {}
          await queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          });
          await queryClient.invalidateQueries({
            queryKey: queryKeys.calendar.all,
          });
        }
      } catch (error) {
        console.error("Failed to save calendar metrics settings:", error);
        toastError("Failed to save calendar metrics settings");
      }
    };

    void persistCalendarMetricsConfig();

    return () => {
      isActive = false;
    };
  }, [calendarMetricsConfig, calendarMetricsConfigHydrated, queryClient]);

  useEffect(() => {
    if (!calendarLookaheadConfigHydrated) {
      return;
    }

    const serialized = JSON.stringify(calendarLookaheadConfig);
    if (serialized === lastSavedCalendarLookaheadConfigRef.current) {
      return;
    }

    let isActive = true;
    const persistCalendarLookaheadConfig = async () => {
      try {
        await invoke("set_workspace_calendar_lookahead_config", {
          calendarLookaheadConfig: toPersistedCalendarLookaheadConfig(
            calendarLookaheadConfig,
          ),
        });
        void runCalendarLookaheadForSettings(
          calendarLookaheadConfig,
          calendarDomainRulesConfig,
        );
        if (isActive) {
          lastSavedCalendarLookaheadConfigRef.current = serialized;
          try {
            localStorage.setItem("ida.calendarLookaheadConfig.v1", serialized);
          } catch {}
          await queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          });
        }
      } catch (error) {
        console.error("Failed to save calendar lookahead settings:", error);
        toastError("Failed to save calendar lookahead settings");
      }
    };

    void persistCalendarLookaheadConfig();

    return () => {
      isActive = false;
    };
  }, [
    calendarDomainRulesConfig,
    calendarLookaheadConfig,
    calendarLookaheadConfigHydrated,
    queryClient,
    runCalendarLookaheadForSettings,
  ]);

  useEffect(() => {
    if (!calendarDomainRulesConfigHydrated) {
      return;
    }

    const serialized = JSON.stringify(calendarDomainRulesConfig);
    if (serialized === lastSavedCalendarDomainRulesConfigRef.current) {
      return;
    }

    let isActive = true;
    const persistCalendarDomainRulesConfig = async () => {
      try {
        await invoke("set_workspace_calendar_domain_rules", {
          calendarDomainRules: toPersistedCalendarDomainRules(
            calendarDomainRulesConfig,
          ),
        });
        void runCalendarLookaheadForSettings(
          calendarLookaheadConfig,
          calendarDomainRulesConfig,
        );
        if (isActive) {
          lastSavedCalendarDomainRulesConfigRef.current = serialized;
          await queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceConfig.all,
          });
          await queryClient.invalidateQueries({
            queryKey: queryKeys.calendar.all,
          });
        }
      } catch (error) {
        console.error("Failed to save calendar domain rules:", error);
        toastError("Failed to save calendar domain rules");
      }
    };

    void persistCalendarDomainRulesConfig();

    return () => {
      isActive = false;
    };
  }, [
    calendarDomainRulesConfig,
    calendarDomainRulesConfigHydrated,
    calendarLookaheadConfig,
    queryClient,
    runCalendarLookaheadForSettings,
  ]);

  const persistAccountStages = useCallback(
    async (stages: StageConfig[]) => {
      const normalizedStages = normalizeStageConfigs(stages);
      await invoke("set_workspace_account_stages", {
        accountStages: normalizedStages,
      });
      lastSavedAccountStagesRef.current =
        stableSerializeAccountStages(normalizedStages);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceConfig.all,
      });
    },
    [queryClient],
  );

  const handleAccountStageChange = useCallback(
    (index: number, field: keyof StageConfig, value: string) => {
      setAccountStagesDraft((previous) =>
        previous.map((stage, stageIndex) =>
          stageIndex === index ? { ...stage, [field]: value } : stage,
        ),
      );
      setAccountStagesError(null);
    },
    [],
  );

  const handleAddAccountStage = useCallback(() => {
    setAccountStagesDraft((previous) => [
      ...previous,
      { name: "", color: "gray", icon: "circle" },
    ]);
    setAccountStagesError(null);
  }, []);

  const handleRemoveAccountStage = useCallback((index: number) => {
    setAccountStagesDraft((previous) =>
      previous.filter((_, stageIndex) => stageIndex !== index),
    );
    setAccountStagesError(null);
  }, []);

  const resetAccountStageDragState = useCallback(() => {
    setDraggedAccountStageIndex(null);
    setAccountStageDropHint(null);
    setHoveredAccountStageIndex(null);
  }, []);

  const handleAccountStageDragStart = useCallback(
    (event: React.DragEvent, index: number) => {
      if (!canEditAccountStages || savingAccountStages) {
        event.preventDefault();
        return;
      }

      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(index));
      setDraggedAccountStageIndex(index);
      setHoveredAccountStageIndex(null);
      setAccountStageDropHint(null);
      setRecentlyReorderedStageIndexes(new Set());
      setAccountStagesError(null);
    },
    [canEditAccountStages, savingAccountStages],
  );

  const handleAccountStageDragOver = useCallback(
    (event: React.DragEvent, index: number) => {
      if (!canEditAccountStages || savingAccountStages) {
        return;
      }

      event.preventDefault();
      event.dataTransfer.dropEffect = "move";

      if (draggedAccountStageIndex === null) {
        return;
      }

      const rowRect = (
        event.currentTarget as HTMLElement
      ).getBoundingClientRect();
      const placement: "before" | "after" =
        event.clientY < rowRect.top + rowRect.height / 2 ? "before" : "after";
      setAccountStageDropHint((previous) => {
        if (previous?.index === index && previous.placement === placement) {
          return previous;
        }
        return { index, placement };
      });
    },
    [canEditAccountStages, draggedAccountStageIndex, savingAccountStages],
  );

  const handleAccountStageDrop = useCallback(
    (event: React.DragEvent, targetIndex: number) => {
      event.preventDefault();
      if (
        !canEditAccountStages ||
        savingAccountStages ||
        draggedAccountStageIndex === null
      ) {
        resetAccountStageDragState();
        return;
      }

      const placement =
        accountStageDropHint?.index === targetIndex
          ? accountStageDropHint.placement
          : "before";

      setAccountStagesDraft((previous) => {
        if (
          draggedAccountStageIndex < 0 ||
          draggedAccountStageIndex >= previous.length ||
          targetIndex < 0 ||
          targetIndex >= previous.length
        ) {
          return previous;
        }

        const insertionIndex =
          placement === "after" ? targetIndex + 1 : targetIndex;
        const normalizedInsertionIndex =
          draggedAccountStageIndex < insertionIndex
            ? insertionIndex - 1
            : insertionIndex;

        if (normalizedInsertionIndex === draggedAccountStageIndex) {
          return previous;
        }

        const next = [...previous];
        const [moved] = next.splice(draggedAccountStageIndex, 1);
        const boundedInsertionIndex = Math.max(
          0,
          Math.min(next.length, normalizedInsertionIndex),
        );
        next.splice(boundedInsertionIndex, 0, moved);

        setRecentlyReorderedStageIndexes(
          new Set([draggedAccountStageIndex, boundedInsertionIndex]),
        );
        if (reorderFlashTimeoutRef.current !== null) {
          window.clearTimeout(reorderFlashTimeoutRef.current);
        }
        reorderFlashTimeoutRef.current = window.setTimeout(() => {
          setRecentlyReorderedStageIndexes(new Set());
        }, 260);

        return next;
      });

      resetAccountStageDragState();
    },
    [
      accountStageDropHint,
      canEditAccountStages,
      draggedAccountStageIndex,
      resetAccountStageDragState,
      savingAccountStages,
    ],
  );

  const handleAccountStageRowPointerEnter = useCallback(
    (index: number) => {
      if (draggedAccountStageIndex !== null) {
        return;
      }
      setHoveredAccountStageIndex(index);
    },
    [draggedAccountStageIndex],
  );

  const handleAccountStageRowPointerLeave = useCallback((index: number) => {
    setHoveredAccountStageIndex((previous) =>
      previous === index ? null : previous,
    );
  }, []);

  useEffect(() => {
    if (draggedAccountStageIndex === null) {
      return;
    }

    const clearStageInteractionState = () => {
      setDraggedAccountStageIndex(null);
      setAccountStageDropHint(null);
      setHoveredAccountStageIndex(null);
    };

    window.addEventListener("drop", clearStageInteractionState);
    window.addEventListener("dragend", clearStageInteractionState);
    return () => {
      window.removeEventListener("drop", clearStageInteractionState);
      window.removeEventListener("dragend", clearStageInteractionState);
    };
  }, [draggedAccountStageIndex]);

  useEffect(() => {
    return () => {
      if (reorderFlashTimeoutRef.current !== null) {
        window.clearTimeout(reorderFlashTimeoutRef.current);
      }
    };
  }, []);

  const handleResetAccountStages = useCallback(() => {
    const resetStages = normalizeStageConfigs(
      workspaceConfigData?.account_stages ?? null,
    );
    setAccountStagesDraft(resetStages);
    setAccountStagesError(null);
  }, [workspaceConfigData]);

  const handleSaveAccountStages = useCallback(async () => {
    const normalizedStages = normalizeStageConfigs(accountStagesDraft);

    if (normalizedStages.length === 0) {
      setAccountStagesError("Add at least one stage");
      return;
    }

    const confirmed = await askDialog(
      "Saving stage changes updates stage pickers, filters, and pipeline columns for everyone in this workspace. The 'No Stage' option will still be available. Renamed or removed stages are not automatically converted to 'No Stage', so existing accounts may keep their previous stage label until manually updated.",
      {
        title: "Save stage changes?",
        kind: "warning",
        okLabel: "Save stages",
        cancelLabel: "Cancel",
      },
    );

    if (!confirmed) {
      return;
    }

    try {
      setSavingAccountStages(true);
      await persistAccountStages(normalizedStages);
      setAccountStagesDraft(normalizedStages);
      setAccountStagesError(null);
      toast.success("Account stages saved");
    } catch (error) {
      console.error("Failed to save account stages:", error);
      setAccountStagesError("Failed to save account stages");
      toastError("Failed to save account stages");
    } finally {
      setSavingAccountStages(false);
    }
  }, [accountStagesDraft, persistAccountStages]);

  const updateAccountHandoffConfigField = useCallback(
    <K extends keyof AccountHandoffConfig>(
      field: K,
      value: AccountHandoffConfig[K],
    ) => {
      setAccountHandoffConfigDraft((previous) => ({
        ...previous,
        [field]: value,
      }));
    },
    [],
  );

  const handleResetAccountHandoffConfig = useCallback(() => {
    const normalized = normalizeAccountHandoffConfig(
      workspaceConfigData?.account_handoff_config ?? null,
    );
    setAccountHandoffConfigDraft(normalized);
  }, [workspaceConfigData]);

  const handleSaveAccountHandoffConfig = useCallback(async () => {
    try {
      setSavingAccountHandoffConfig(true);
      const normalized = normalizeAccountHandoffConfig(
        accountHandoffConfigDraft,
      );
      await invoke("set_workspace_account_handoff_config", {
        accountHandoffConfig: toPersistedAccountHandoffConfig(normalized),
      });
      lastSavedAccountHandoffConfigRef.current = JSON.stringify(normalized);
      setAccountHandoffConfigDraft(normalized);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceConfig.all,
      });
      toast.success("Account handoff settings saved");
    } catch (error) {
      console.error("Failed to save account handoff settings:", error);
      toastError("Failed to save account handoff settings");
    } finally {
      setSavingAccountHandoffConfig(false);
    }
  }, [accountHandoffConfigDraft, queryClient]);

  const handleSaveDocsBaseUrl = useCallback(async () => {
    try {
      setSavingDocsBaseUrl(true);
      await onSaveDocsBaseUrl(docsBaseUrlInput);
    } catch (error) {
      console.error("Failed to save docs base URL:", error);
      toastError("Failed to save docs domain");
    } finally {
      setSavingDocsBaseUrl(false);
    }
  }, [docsBaseUrlInput, onSaveDocsBaseUrl]);

  const handleToggleInstantRecommendations = useCallback(
    async (enabled: boolean) => {
      try {
        setSavingRecommendationSettings(true);
        setInstantRecsEnabled(enabled);
        localStorage.setItem("instantKeywordRecsEnabled", enabled.toString());
        await invoke("set_instant_recommendations_enabled", { enabled });
      } catch (error) {
        console.error("Failed to update recommendation settings:", error);
        toastError("Failed to update recommendation settings");
      } finally {
        setSavingRecommendationSettings(false);
      }
    },
    [],
  );

  const resetMcpForm = useCallback(() => {
    setEditingMcpServerName(null);
    setMcpFormServerName("");
    setMcpFormUrl("");
    setMcpFormBearerToken("");
  }, []);

  const buildMcpServerFromForm = useCallback(() => {
    const trimmedName =
      mcpFormServerName.trim() || deriveMcpServerName(mcpFormUrl);
    const trimmedUrl = mcpFormUrl.trim();
    const trimmedToken = mcpFormBearerToken.trim();

    if (!trimmedUrl) {
      return null;
    }

    if (!trimmedName) {
      setMcpConfigError("Server name is required");
      return null;
    }

    let normalizedUrl = trimmedUrl;
    try {
      normalizedUrl = new URL(trimmedUrl).toString();
    } catch {
      setMcpConfigError("Endpoint URL must be a valid URL");
      return null;
    }

    return {
      name: trimmedName,
      config: {
        url: normalizedUrl,
        bearer_token: trimmedToken || undefined,
      } as McpServerConfig,
    };
  }, [mcpFormBearerToken, mcpFormServerName, mcpFormUrl]);

  const persistMcpServers = useCallback(
    async (servers: Record<string, McpServerConfig>) => {
      await invoke("set_workspace_mcp_servers", {
        mcpServers: servers,
      });
      lastSavedMcpServersRef.current = stableSerializeMcpServers(servers);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceConfig.all,
      });
    },
    [queryClient],
  );

  const handleApplyMcpServer = useCallback(async () => {
    const pendingServer = buildMcpServerFromForm();
    if (!pendingServer) {
      return;
    }

    const previousServers = mcpServersDraft;
    const nextServers = upsertMcpServer(
      previousServers,
      pendingServer.name,
      pendingServer.config,
      editingMcpServerName,
    );
    setMcpServersDraft(nextServers);

    try {
      setSavingMcpConfig(true);
      await persistMcpServers(nextServers);
      setMcpConfigError(null);
      resetMcpForm();
      toast.success("MCP server saved");
    } catch (error) {
      console.error("Failed to save MCP server:", error);
      setMcpServersDraft((current) =>
        current === nextServers ? previousServers : current,
      );
      setMcpConfigError("Failed to save MCP server. Please try again.");
      toastError("Failed to save MCP server");
    } finally {
      setSavingMcpConfig(false);
    }
  }, [
    buildMcpServerFromForm,
    editingMcpServerName,
    mcpServersDraft,
    persistMcpServers,
    resetMcpForm,
  ]);

  const handleEditMcpServer = useCallback(
    (name: string, config: McpServerConfig) => {
      setEditingMcpServerName(name);
      setMcpFormServerName(name);
      setMcpFormUrl(config.url);
      setMcpFormBearerToken(config.bearer_token ?? "");
      setMcpConfigError(null);
    },
    [],
  );

  const handleRemoveMcpServer = useCallback(
    (name: string) => {
      setMcpServersDraft((previous) => {
        const next = { ...previous };
        delete next[name];
        return next;
      });

      // Clean up per-server state
      setMcpServerStatus((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setMcpServerTools((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setMcpServerTesting((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setMcpServerDiscovering((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });

      if (editingMcpServerName === name) {
        resetMcpForm();
      }
    },
    [editingMcpServerName, resetMcpForm],
  );

  const handleUseNoAuthExample = useCallback(() => {
    setEditingMcpServerName(null);
    setMcpFormServerName(MCP_NO_AUTH_EXAMPLE_NAME);
    setMcpFormUrl(MCP_NO_AUTH_EXAMPLE_URL);
    setMcpFormBearerToken("");
    setMcpConfigError(null);
  }, []);

  const handleTestMcpServer = useCallback(
    async (serverName: string) => {
      setMcpServerTesting((prev) => ({ ...prev, [serverName]: true }));
      try {
        const results = await invoke<McpServerTestResult[]>(
          "test_workspace_mcp_servers",
        );
        const match = results.find((r) => r.server_name === serverName);
        if (match) {
          setMcpServerStatus((prev) => ({ ...prev, [serverName]: match }));
          if (match.ok) {
            toast.success(`${serverName}: connected`);
          } else {
            toastError(`${serverName}: ${match.error || "connection failed"}`);
          }
        }
        // Also update status for any other servers that came back
        for (const r of results) {
          if (r.server_name !== serverName) {
            setMcpServerStatus((prev) => ({ ...prev, [r.server_name]: r }));
          }
        }
      } catch (error) {
        console.error(`Failed to test MCP server ${serverName}:`, error);
        setMcpServerStatus((prev) => ({
          ...prev,
          [serverName]: {
            server_name: serverName,
            url: mcpServersDraft[serverName]?.url ?? "",
            ok: false,
            tool_count: 0,
            error: String(error),
          },
        }));
        toastError(`Failed to test ${serverName}`);
      } finally {
        setMcpServerTesting((prev) => ({ ...prev, [serverName]: false }));
      }
    },
    [mcpServersDraft],
  );

  const handleDiscoverMcpServerTools = useCallback(
    async (serverName: string) => {
      setMcpServerDiscovering((prev) => ({ ...prev, [serverName]: true }));
      try {
        const results = await invoke<McpServerToolsResult[]>(
          "discover_workspace_mcp_tools",
        );
        const match = results.find((r) => r.server_name === serverName);
        if (match) {
          setMcpServerTools((prev) => ({ ...prev, [serverName]: match }));
          // Also update connection status from the discovery result
          setMcpServerStatus((prev) => ({
            ...prev,
            [serverName]: {
              server_name: serverName,
              url: match.url,
              ok: match.ok,
              tool_count: match.tools.length,
              error: match.error,
            },
          }));
          if (match.ok) {
            toast.success(
              `${serverName}: ${match.tools.length} tool${match.tools.length === 1 ? "" : "s"} found`,
            );
          } else {
            toastError(`${serverName}: ${match.error || "discovery failed"}`);
          }
        }
        // Also update results for any other servers
        for (const r of results) {
          if (r.server_name !== serverName) {
            setMcpServerTools((prev) => ({ ...prev, [r.server_name]: r }));
            setMcpServerStatus((prev) => ({
              ...prev,
              [r.server_name]: {
                server_name: r.server_name,
                url: r.url,
                ok: r.ok,
                tool_count: r.tools.length,
                error: r.error,
              },
            }));
          }
        }
      } catch (error) {
        console.error(`Failed to discover tools for ${serverName}:`, error);
        setMcpServerTools((prev) => ({
          ...prev,
          [serverName]: {
            server_name: serverName,
            url: mcpServersDraft[serverName]?.url ?? "",
            ok: false,
            tools: [],
            error: String(error),
          },
        }));
        toastError(`Failed to discover tools for ${serverName}`);
      } finally {
        setMcpServerDiscovering((prev) => ({ ...prev, [serverName]: false }));
      }
    },
    [mcpServersDraft],
  );

  // Keyword triggers state
  const [keywordTriggers, setKeywordTriggers] = useState<KeywordTrigger[]>([]);
  const [triggersLoading, setTriggersLoading] = useState(false);
  const [editingTrigger, setEditingTrigger] = useState<KeywordTrigger | null>(
    null,
  );
  const [newTriggerKeywords, setNewTriggerKeywords] = useState("");
  const [newTriggerFtsQuery, setNewTriggerFtsQuery] = useState("");
  const [savingTrigger, setSavingTrigger] = useState(false);
  const [triggerSuggestions, setTriggerSuggestions] = useState<
    TriggerSuggestion[]
  >([]);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);

  const loadKeywordTriggers = useCallback(async () => {
    try {
      setTriggersLoading(true);
      const triggers = await invoke<KeywordTrigger[]>("get_keyword_triggers");
      setKeywordTriggers(triggers);
    } catch (error) {
      console.error("Failed to load keyword triggers:", error);
      toastError("Failed to load keyword triggers");
    } finally {
      setTriggersLoading(false);
    }
  }, []);

  useEffect(() => {
    if (instantRecsEnabled !== null) {
      void loadKeywordTriggers();
    }
  }, [instantRecsEnabled, loadKeywordTriggers]);

  const handleCreateTrigger = useCallback(async () => {
    if (!newTriggerKeywords.trim() || !newTriggerFtsQuery.trim()) {
      return;
    }

    try {
      setSavingTrigger(true);
      const keywords = newTriggerKeywords
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k);
      await invoke<KeywordTrigger>("create_keyword_trigger", {
        keywords,
        ftsQuery: newTriggerFtsQuery.trim(),
      });
      toast.success("Trigger added");
      setNewTriggerKeywords("");
      setNewTriggerFtsQuery("");
      await loadKeywordTriggers();
    } catch (error) {
      console.error("Failed to create trigger:", error);
      toastError("Failed to create trigger");
    } finally {
      setSavingTrigger(false);
    }
  }, [newTriggerKeywords, newTriggerFtsQuery, loadKeywordTriggers]);

  const handleUpdateTrigger = useCallback(
    async (trigger: KeywordTrigger) => {
      try {
        setSavingTrigger(true);
        await invoke<KeywordTrigger>("update_keyword_trigger", {
          id: trigger.id,
          keywords: trigger.keywords,
          ftsQuery: trigger.fts_query,
          enabled: trigger.enabled,
        });
        toast.success("Trigger updated");
        setEditingTrigger(null);
        await loadKeywordTriggers();
      } catch (error) {
        console.error("Failed to update trigger:", error);
        toastError("Failed to update trigger");
      } finally {
        setSavingTrigger(false);
      }
    },
    [loadKeywordTriggers],
  );

  const handleToggleTrigger = useCallback(
    async (trigger: KeywordTrigger) => {
      try {
        await invoke<KeywordTrigger>("update_keyword_trigger", {
          id: trigger.id,
          enabled: !trigger.enabled,
        });
        await loadKeywordTriggers();
      } catch (error) {
        console.error("Failed to toggle trigger:", error);
        toastError("Failed to toggle trigger");
      }
    },
    [loadKeywordTriggers],
  );

  const handleDeleteTrigger = useCallback(
    async (id: string) => {
      try {
        await invoke("delete_keyword_trigger", { id });
        toast.success("Trigger deleted");
        await loadKeywordTriggers();
      } catch (error) {
        console.error("Failed to delete trigger:", error);
        toastError("Failed to delete trigger");
      }
    },
    [loadKeywordTriggers],
  );

  const handleLoadSuggestions = useCallback(async () => {
    try {
      setSuggestionsLoading(true);
      const suggestions = await invoke<TriggerSuggestion[]>(
        "generate_trigger_suggestions",
      );
      setTriggerSuggestions(suggestions);
      if (suggestions.length === 0) {
        toast.info("No suggestions available. Try indexing some docs first.");
      }
    } catch (error) {
      console.error("Failed to load suggestions:", error);
      toastError("Failed to generate suggestions");
    } finally {
      setSuggestionsLoading(false);
    }
  }, []);

  const handleAddSuggestion = useCallback(
    async (suggestion: TriggerSuggestion) => {
      try {
        setSavingTrigger(true);
        await invoke<KeywordTrigger>("create_keyword_trigger", {
          keywords: suggestion.keywords,
          ftsQuery: suggestion.fts_query,
        });
        toast.success("Trigger added");
        // Remove this suggestion from the list
        setTriggerSuggestions((prev) => prev.filter((s) => s !== suggestion));
        await loadKeywordTriggers();
      } catch (error) {
        console.error("Failed to add suggestion:", error);
        toastError("Failed to add trigger");
      } finally {
        setSavingTrigger(false);
      }
    },
    [loadKeywordTriggers],
  );

  const handleClearTriggers = useCallback(async () => {
    try {
      setTriggersLoading(true);
      await invoke("clear_keyword_triggers");
      toast.success("All triggers cleared");
      await loadKeywordTriggers();
    } catch (error) {
      console.error("Failed to clear triggers:", error);
      toastError("Failed to clear triggers");
    } finally {
      setTriggersLoading(false);
    }
  }, [loadKeywordTriggers]);

  // Vaults state
  const { vaults, loadVaults, updateVault } = useVaults();
  const [isDeletingWorkspace, setIsDeletingWorkspace] = useState(false);
  const [workspaceNameInput, setWorkspaceNameInput] = useState("");
  const [workspaceSlugInput, setWorkspaceSlugInput] = useState("");
  const [workspaceDescriptionInput, setWorkspaceDescriptionInput] =
    useState("");
  const [isWorkspaceSlugModalOpen, setIsWorkspaceSlugModalOpen] =
    useState(false);
  const [workspaceSlugModalInput, setWorkspaceSlugModalInput] = useState("");
  const [
    workspaceSlugModalSubmitAttempted,
    setWorkspaceSlugModalSubmitAttempted,
  ] = useState(false);
  const [workspaceSlugCheckStatus, setWorkspaceSlugCheckStatus] =
    useState<WorkspaceSlugCheckStatus>("idle");
  const [workspaceSlugCheckMessage, setWorkspaceSlugCheckMessage] =
    useState("");
  const [workspaceSlugCheckedValue, setWorkspaceSlugCheckedValue] =
    useState("");
  const workspaceSlugLookupRequestIdRef = useRef(0);
  const [workspaceSlugPrefixWidthPx, setWorkspaceSlugPrefixWidthPx] =
    useState(0);
  const [isSavingWorkspaceProfile, setIsSavingWorkspaceProfile] =
    useState(false);
  const [isUploadingWorkspaceLogo, setIsUploadingWorkspaceLogo] =
    useState(false);
  const [isWorkspaceLogoDragActive, setIsWorkspaceLogoDragActive] =
    useState(false);
  const [isWorkspaceIdCopied, setIsWorkspaceIdCopied] = useState(false);
  const workspaceLogoInputRef = useRef<HTMLInputElement>(null);
  const workspaceIdCopyButtonRef = useRef<CopyButtonRef>(null);
  const workspaceSlugModalInputRef = useRef<HTMLInputElement>(null);
  const workspaceSlugPrefixMeasureRef = useRef<HTMLSpanElement>(null);
  const workspaceIdCopyResetTimeoutRef = useRef<number | null>(null);
  const workspaceHydrationSnapshotRef = useRef<{
    vaultId: string;
    name: string;
    slug: string;
    description: string;
  } | null>(null);
  const workspaceSavedSnapshotRef = useRef<{
    vaultId: string;
    name: string;
    slug: string;
    description: string;
  } | null>(null);

  useEffect(() => {
    const loadActiveWorkspace = async () => {
      try {
        const config = await invoke<WorkspaceConfig>("get_workspace_config");
        setActiveWorkspaceVaultId(config.active_vaults[0]?.vault_id ?? null);
      } catch (error) {
        console.error("Failed to load active workspace:", error);
      }
    };

    void loadActiveWorkspace();

    const unlistenWorkspaceChanged = listen<{
      active_vault_id?: string | null;
    }>("workspace-vault-changed", (event) => {
      if (typeof event.payload?.active_vault_id !== "undefined") {
        setActiveWorkspaceVaultId(event.payload.active_vault_id ?? null);
      } else {
        void loadActiveWorkspace();
      }
    });

    return () => {
      unlistenWorkspaceChanged.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const activeWorkspaceVault = useMemo(
    () => vaults.find((vault) => vault.id === activeWorkspaceVaultId) ?? null,
    [vaults, activeWorkspaceVaultId],
  );

  const activeWorkspaceDomain = useMemo(() => {
    if (activeWorkspaceVault?.creator_domain) {
      return activeWorkspaceVault.creator_domain;
    }
    return null;
  }, [activeWorkspaceVault?.creator_domain, userInfo?.email]);

  const canEditWorkspaceSettings = useMemo(() => {
    return Boolean(activeWorkspaceVault && canAccessWorkspaceSection);
  }, [activeWorkspaceVault, canAccessWorkspaceSection]);

  const workspaceSlugPrefix = getWorkspaceUrlPrefix();

  const resolvedWorkspaceSlug = useMemo(
    () =>
      (
        activeWorkspaceVault?.slug?.trim() ||
        activeWorkspaceSlug?.trim() ||
        ""
      ).toLowerCase(),
    [activeWorkspaceSlug, activeWorkspaceVault?.slug],
  );

  const normalizedWorkspaceSlugInput = useMemo(
    () => workspaceSlugInput.trim().toLowerCase(),
    [workspaceSlugInput],
  );

  const normalizedWorkspaceSlugModalInput = useMemo(
    () => workspaceSlugModalInput.trim().toLowerCase(),
    [workspaceSlugModalInput],
  );

  const workspaceSlugValidationError = useMemo(() => {
    return getWorkspaceSlugValidationError(
      normalizedWorkspaceSlugInput,
      resolvedWorkspaceSlug,
    );
  }, [normalizedWorkspaceSlugInput, resolvedWorkspaceSlug]);

  const workspaceSlugModalValidationError = useMemo(() => {
    return getWorkspaceSlugValidationError(
      normalizedWorkspaceSlugModalInput,
      resolvedWorkspaceSlug,
    );
  }, [normalizedWorkspaceSlugModalInput, resolvedWorkspaceSlug]);

  const workspaceSlugModalFeedback = useMemo(() => {
    if (
      workspaceSlugCheckStatus !== "idle" &&
      workspaceSlugCheckMessage.trim()
    ) {
      return {
        message: workspaceSlugCheckMessage,
        tone: workspaceSlugCheckStatus,
      };
    }

    if (
      workspaceSlugModalSubmitAttempted &&
      workspaceSlugModalValidationError
    ) {
      return {
        message: workspaceSlugModalValidationError,
        tone: "error" as WorkspaceSlugCheckStatus,
      };
    }

    return {
      message: "\u00a0",
      tone: "idle" as WorkspaceSlugCheckStatus,
    };
  }, [
    workspaceSlugCheckMessage,
    workspaceSlugCheckStatus,
    workspaceSlugModalSubmitAttempted,
    workspaceSlugModalValidationError,
  ]);

  const workspaceSlugModalInputPaddingLeftPx = useMemo(
    () => Math.max(workspaceSlugPrefixWidthPx, 110),
    [workspaceSlugPrefixWidthPx],
  );

  useEffect(() => {
    if (!activeWorkspaceVault) {
      workspaceHydrationSnapshotRef.current = null;
      workspaceSavedSnapshotRef.current = null;
      setWorkspaceNameInput("");
      setWorkspaceSlugInput("");
      setWorkspaceDescriptionInput("");
      return;
    }

    const incomingSnapshot = {
      vaultId: activeWorkspaceVault.id,
      name: activeWorkspaceVault.name,
      slug: resolvedWorkspaceSlug,
      description: activeWorkspaceVault.description || "",
    };

    const previousSnapshot = workspaceHydrationSnapshotRef.current;
    const hasSwitchedWorkspace =
      previousSnapshot?.vaultId !== incomingSnapshot.vaultId;
    const hasLocalWorkspaceEdits =
      workspaceNameInput !== (previousSnapshot?.name || "") ||
      normalizedWorkspaceSlugInput !== (previousSnapshot?.slug || "") ||
      workspaceDescriptionInput !== (previousSnapshot?.description || "");

    if (hasSwitchedWorkspace || !hasLocalWorkspaceEdits) {
      setWorkspaceNameInput(incomingSnapshot.name);
      setWorkspaceSlugInput(incomingSnapshot.slug);
      setWorkspaceDescriptionInput(incomingSnapshot.description);
    }

    workspaceHydrationSnapshotRef.current = incomingSnapshot;
    workspaceSavedSnapshotRef.current = {
      vaultId: incomingSnapshot.vaultId,
      name: incomingSnapshot.name.trim(),
      slug: incomingSnapshot.slug,
      description: incomingSnapshot.description.trim(),
    };
  }, [
    activeWorkspaceVault?.id,
    activeWorkspaceVault?.name,
    activeWorkspaceVault?.slug,
    activeWorkspaceVault?.description,
    resolvedWorkspaceSlug,
    normalizedWorkspaceSlugInput,
    workspaceDescriptionInput,
    workspaceNameInput,
  ]);

  const handleSaveWorkspaceProfile = useCallback(
    async (draft?: {
      name: string;
      slug: string;
      description: string;
    }): Promise<boolean> => {
      if (!activeWorkspaceVault || !canEditWorkspaceSettings) return false;

      const nextName = (draft?.name ?? workspaceNameInput).trim();
      if (!nextName) {
        toast.warning("Workspace name is required");
        return false;
      }

      const updates: VaultUpdate = {};
      if (nextName !== activeWorkspaceVault.name) {
        updates.name = nextName;
      }

      const nextSlug = (draft?.slug ?? workspaceSlugInput).trim().toLowerCase();
      const currentSlug = resolvedWorkspaceSlug;
      if (nextSlug) {
        const validationError = getWorkspaceSlugValidationError(
          nextSlug,
          currentSlug,
        );
        if (validationError) {
          toast.warning(validationError);
          return false;
        }

        if (nextSlug !== currentSlug) {
          updates.slug = nextSlug;
        }
      }

      const nextDescription = (
        draft?.description ?? workspaceDescriptionInput
      ).trim();
      const currentDescription = activeWorkspaceVault.description || "";
      if (nextDescription !== currentDescription) {
        updates.description = nextDescription;
      }

      if (Object.keys(updates).length === 0) {
        return true;
      }

      try {
        setIsSavingWorkspaceProfile(true);
        await updateVault(activeWorkspaceVault.id, updates);
        await Promise.all([loadVaults(), loadSyncData()]);
        const workspaceChangedPayload: WorkspaceVaultChangedEventPayload = {
          active_vault_id: activeWorkspaceVault.id,
          active_vault_slug: updates.slug ?? currentSlug,
        };
        await emit("workspace-vault-changed", workspaceChangedPayload);
        toast.success("Workspace settings saved", {
          id: "workspace-settings-saved",
          duration: 1200,
        });
        return true;
      } catch (error) {
        console.error("Failed to update workspace profile:", error);
        toastError("Failed to update workspace settings");
        return false;
      } finally {
        setIsSavingWorkspaceProfile(false);
      }
    },
    [
      activeWorkspaceVault,
      canEditWorkspaceSettings,
      workspaceNameInput,
      workspaceSlugInput,
      workspaceDescriptionInput,
      updateVault,
      loadVaults,
      loadSyncData,
      resolvedWorkspaceSlug,
    ],
  );

  const openWorkspaceSlugModal = useCallback(() => {
    setWorkspaceSlugModalInput(normalizedWorkspaceSlugInput);
    setWorkspaceSlugModalSubmitAttempted(false);
    setWorkspaceSlugCheckStatus("idle");
    setWorkspaceSlugCheckMessage("");
    setWorkspaceSlugCheckedValue("");
    setIsWorkspaceSlugModalOpen(true);
  }, [normalizedWorkspaceSlugInput]);

  const closeWorkspaceSlugModal = useCallback(() => {
    setIsWorkspaceSlugModalOpen(false);
    setWorkspaceSlugModalSubmitAttempted(false);
    setWorkspaceSlugCheckStatus("idle");
    setWorkspaceSlugCheckMessage("");
    setWorkspaceSlugCheckedValue("");
  }, []);

  const focusWorkspaceSlugModalInput = useCallback(() => {
    workspaceSlugModalInputRef.current?.focus();
  }, []);

  const verifyWorkspaceSlugAvailability = useCallback(
    async (
      slugCandidate?: string,
      options?: { showToast?: boolean },
    ): Promise<boolean> => {
      const candidate = (slugCandidate ?? normalizedWorkspaceSlugModalInput)
        .trim()
        .toLowerCase();
      const showToast = options?.showToast ?? false;
      const requestId = workspaceSlugLookupRequestIdRef.current + 1;
      workspaceSlugLookupRequestIdRef.current = requestId;

      const validationError = getWorkspaceSlugValidationError(
        candidate,
        resolvedWorkspaceSlug,
      );

      if (validationError) {
        setWorkspaceSlugCheckStatus("idle");
        setWorkspaceSlugCheckMessage("");
        setWorkspaceSlugCheckedValue("");
        return false;
      }

      setWorkspaceSlugCheckStatus("checking");
      setWorkspaceSlugCheckMessage("Checking URL availability...");
      setWorkspaceSlugCheckedValue(candidate);

      try {
        const result = await invoke<ResolveCloudVaultBySlugResponse>(
          "resolve_cloud_vault_by_slug",
          { slug: candidate },
        );

        if (workspaceSlugLookupRequestIdRef.current !== requestId) {
          return false;
        }

        if (result.status === "not_found") {
          setWorkspaceSlugCheckStatus("available");
          setWorkspaceSlugCheckMessage("URL is available.");
          setWorkspaceSlugCheckedValue(candidate);
          return true;
        }

        if (result.status === "accessible") {
          if (
            result.vault?.vault_id &&
            result.vault.vault_id === activeWorkspaceVault?.id
          ) {
            setWorkspaceSlugCheckStatus("current");
            setWorkspaceSlugCheckMessage(
              "This URL already points to your current workspace.",
            );
            setWorkspaceSlugCheckedValue(candidate);
            return true;
          }

          setWorkspaceSlugCheckStatus("collision");
          setWorkspaceSlugCheckMessage(
            "That URL is already in use by another workspace.",
          );
          setWorkspaceSlugCheckedValue(candidate);
          if (showToast) {
            toastError("That URL is already in use by another workspace.");
          }
          return false;
        }

        if (result.status === "forbidden") {
          setWorkspaceSlugCheckStatus("collision");
          setWorkspaceSlugCheckMessage(
            "That URL is already taken by another workspace.",
          );
          setWorkspaceSlugCheckedValue(candidate);
          if (showToast) {
            toastError("That URL is already taken by another workspace.");
          }
          return false;
        }

        setWorkspaceSlugCheckStatus("error");
        setWorkspaceSlugCheckMessage(
          "Unable to verify URL right now. Try again.",
        );
        if (showToast) {
          toastError("Unable to verify URL right now. Try again.");
        }
        return false;
      } catch (error) {
        if (workspaceSlugLookupRequestIdRef.current !== requestId) {
          return false;
        }

        console.error("Failed to verify workspace slug:", error);
        setWorkspaceSlugCheckStatus("error");
        setWorkspaceSlugCheckMessage("Failed to verify URL availability.");
        setWorkspaceSlugCheckedValue("");
        if (showToast) {
          toastError("Failed to verify URL availability.");
        }
        return false;
      }
    },
    [
      activeWorkspaceVault?.id,
      normalizedWorkspaceSlugModalInput,
      resolvedWorkspaceSlug,
    ],
  );

  const applyWorkspaceSlugFromModal = useCallback(async () => {
    if (!activeWorkspaceVault) {
      return;
    }

    setWorkspaceSlugModalSubmitAttempted(true);

    if (workspaceSlugModalValidationError) {
      setWorkspaceSlugCheckStatus("idle");
      setWorkspaceSlugCheckMessage("");
      setWorkspaceSlugCheckedValue("");
      return;
    }

    const candidate = normalizedWorkspaceSlugModalInput;
    if (candidate === normalizedWorkspaceSlugInput) {
      closeWorkspaceSlugModal();
      return;
    }

    const alreadyVerified =
      workspaceSlugCheckedValue === candidate &&
      (workspaceSlugCheckStatus === "available" ||
        workspaceSlugCheckStatus === "current");

    const isVerified = alreadyVerified
      ? true
      : await verifyWorkspaceSlugAvailability(candidate);

    if (!isVerified) {
      return;
    }

    setWorkspaceSlugInput(candidate);
    closeWorkspaceSlugModal();
  }, [
    activeWorkspaceVault,
    closeWorkspaceSlugModal,
    normalizedWorkspaceSlugInput,
    normalizedWorkspaceSlugModalInput,
    verifyWorkspaceSlugAvailability,
    workspaceSlugCheckStatus,
    workspaceSlugCheckedValue,
    workspaceSlugModalValidationError,
  ]);

  useEffect(() => {
    if (!isWorkspaceSlugModalOpen) {
      return;
    }

    const candidate = normalizedWorkspaceSlugModalInput;
    if (!candidate || workspaceSlugModalValidationError) {
      return;
    }

    if (
      workspaceSlugCheckedValue === candidate &&
      workspaceSlugCheckStatus !== "idle"
    ) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void verifyWorkspaceSlugAvailability(candidate);
    }, WORKSPACE_SLUG_LOOKUP_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    isWorkspaceSlugModalOpen,
    normalizedWorkspaceSlugModalInput,
    verifyWorkspaceSlugAvailability,
    workspaceSlugCheckStatus,
    workspaceSlugCheckedValue,
    workspaceSlugModalValidationError,
  ]);

  useEffect(() => {
    if (!isWorkspaceSlugModalOpen) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeWorkspaceSlugModal();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [closeWorkspaceSlugModal, isWorkspaceSlugModalOpen]);

  useLayoutEffect(() => {
    if (!isWorkspaceSlugModalOpen) {
      return;
    }

    const updatePrefixWidth = () => {
      const measured = workspaceSlugPrefixMeasureRef.current
        ? Math.ceil(
            workspaceSlugPrefixMeasureRef.current.getBoundingClientRect().width,
          )
        : 0;
      setWorkspaceSlugPrefixWidthPx(measured);
    };

    updatePrefixWidth();
    window.addEventListener("resize", updatePrefixWidth);

    return () => {
      window.removeEventListener("resize", updatePrefixWidth);
    };
  }, [isWorkspaceSlugModalOpen, workspaceSlugPrefix]);

  useEffect(() => {
    if (
      activeSection !== "workspace" ||
      !activeWorkspaceVault ||
      !canEditWorkspaceSettings ||
      isSavingWorkspaceProfile
    ) {
      return;
    }

    const draft = {
      name: workspaceNameInput.trim(),
      slug: normalizedWorkspaceSlugInput,
      description: workspaceDescriptionInput.trim(),
    };

    if (!draft.name || workspaceSlugValidationError) {
      return;
    }

    const previousSnapshot = workspaceSavedSnapshotRef.current;
    if (
      previousSnapshot &&
      previousSnapshot.vaultId === activeWorkspaceVault.id &&
      previousSnapshot.name === draft.name &&
      previousSnapshot.slug === draft.slug &&
      previousSnapshot.description === draft.description
    ) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void (async () => {
        const saved = await handleSaveWorkspaceProfile(draft);
        if (!saved) {
          return;
        }

        workspaceSavedSnapshotRef.current = {
          vaultId: activeWorkspaceVault.id,
          name: draft.name,
          slug: draft.slug,
          description: draft.description,
        };
      })();
    }, WORKSPACE_PROFILE_AUTOSAVE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    activeSection,
    activeWorkspaceVault,
    canEditWorkspaceSettings,
    handleSaveWorkspaceProfile,
    isSavingWorkspaceProfile,
    normalizedWorkspaceSlugInput,
    workspaceSlugValidationError,
    workspaceDescriptionInput,
    workspaceNameInput,
  ]);

  const handleWorkspaceIdCopied = useCallback(() => {
    setIsWorkspaceIdCopied(true);
    if (workspaceIdCopyResetTimeoutRef.current !== null) {
      window.clearTimeout(workspaceIdCopyResetTimeoutRef.current);
    }
    workspaceIdCopyResetTimeoutRef.current = window.setTimeout(() => {
      setIsWorkspaceIdCopied(false);
      workspaceIdCopyResetTimeoutRef.current = null;
    }, 1200);
  }, []);

  useEffect(() => {
    return () => {
      if (workspaceIdCopyResetTimeoutRef.current !== null) {
        window.clearTimeout(workspaceIdCopyResetTimeoutRef.current);
      }
    };
  }, []);

  const triggerWorkspaceIdCopy = useCallback(() => {
    if (!membersVaultId) return;
    workspaceIdCopyButtonRef.current?.triggerCopy();
  }, [membersVaultId]);

  const uploadWorkspaceLogoFile = useCallback(
    async (file: File) => {
      if (!activeWorkspaceVault || !canEditWorkspaceSettings) return;
      if (!isAllowedWorkspaceLogoFile(file)) {
        toast.warning("Use a PNG, JPG, WEBP, GIF, or AVIF image");
        return;
      }
      if (file.size > MAX_WORKSPACE_LOGO_BYTES) {
        toast.warning("Image must be 8MB or smaller");
        return;
      }

      try {
        setIsUploadingWorkspaceLogo(true);
        const dataUrl = await fileToDataUrl(file);
        const parsed = parseDataUrl(dataUrl);
        if (!parsed) {
          throw new Error("Unsupported image format");
        }

        const uploadedUrl = await invoke<string>("upload_note_image", {
          vaultId: activeWorkspaceVault.id,
          fileName: file.name,
          contentType: parsed.contentType,
          dataBase64: parsed.dataBase64,
        });

        const displayUrl = await resolveWorkspaceLogoUrl(uploadedUrl);
        const isLoadable = await canLoadImageUrl(displayUrl);
        if (!isLoadable) {
          console.warn(
            "Uploaded workspace logo URL is not reachable yet:",
            uploadedUrl,
          );
          toastError(
            "Workspace logo upload didn't become reachable in time. Please try again.",
          );
          return;
        }

        await updateVault(activeWorkspaceVault.id, {
          logo_url: uploadedUrl,
        });

        await Promise.all([loadVaults(), loadSyncData()]);
        toast.success("Workspace logo updated");
      } catch (error) {
        console.error("Failed to upload workspace logo:", error);
        toastError("Failed to update workspace logo");
      } finally {
        setIsUploadingWorkspaceLogo(false);
      }
    },
    [
      activeWorkspaceVault,
      canEditWorkspaceSettings,
      loadSyncData,
      loadVaults,
      updateVault,
    ],
  );

  const handleWorkspaceLogoFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.currentTarget.value = "";

      if (!file) return;
      void uploadWorkspaceLogoFile(file);
    },
    [uploadWorkspaceLogoFile],
  );

  const handleWorkspaceLogoDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!canEditWorkspaceSettings || isUploadingWorkspaceLogo) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setIsWorkspaceLogoDragActive(true);
    },
    [canEditWorkspaceSettings, isUploadingWorkspaceLogo],
  );

  const handleWorkspaceLogoDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node)) return;
      setIsWorkspaceLogoDragActive(false);
    },
    [],
  );

  const handleWorkspaceLogoDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!canEditWorkspaceSettings || isUploadingWorkspaceLogo) return;
      event.preventDefault();
      setIsWorkspaceLogoDragActive(false);

      const file = event.dataTransfer.files?.[0];
      if (!file) return;
      void uploadWorkspaceLogoFile(file);
    },
    [
      canEditWorkspaceSettings,
      isUploadingWorkspaceLogo,
      uploadWorkspaceLogoFile,
    ],
  );

  const handleResetWorkspaceLogo = useCallback(async () => {
    if (!activeWorkspaceVault || !canEditWorkspaceSettings) return;

    try {
      setIsUploadingWorkspaceLogo(true);
      await updateVault(activeWorkspaceVault.id, {
        logo_url: "",
      });
      await Promise.all([loadVaults(), loadSyncData()]);
      toast.success("Workspace logo reset");
    } catch (error) {
      console.error("Failed to reset workspace logo:", error);
      toastError("Failed to reset workspace logo");
    } finally {
      setIsUploadingWorkspaceLogo(false);
    }
  }, [
    activeWorkspaceVault,
    canEditWorkspaceSettings,
    loadSyncData,
    loadVaults,
    updateVault,
  ]);

  const canDeleteWorkspace = useMemo(() => {
    return Boolean(activeWorkspaceVault && canAccessWorkspaceSection);
  }, [activeWorkspaceVault, canAccessWorkspaceSection]);

  const handleDeleteWorkspace = useCallback(async () => {
    if (!activeWorkspaceVault || !canDeleteWorkspace || isDeletingWorkspace) {
      return;
    }

    const adminNotice = activeWorkspaceVault.org_id
      ? " Only workspace admins can do this."
      : "";
    const confirmationMessage = `Delete workspace "${activeWorkspaceVault.name}"? It will be soft-deleted and recoverable for 60 days, then permanently purged.${adminNotice}`;

    const confirmed = await askDialog(confirmationMessage, {
      title: "Delete Workspace",
      kind: "warning",
    });

    if (!confirmed) return;

    const fallbackWorkspace =
      vaults.find((vault) => vault.id !== activeWorkspaceVault.id) ?? null;
    const targetVaultId = fallbackWorkspace?.id ?? activeWorkspaceVault.id;
    const targetVaultName = fallbackWorkspace?.name ?? null;

    try {
      setIsDeletingWorkspace(true);
      emitWorkspaceSwitchTransition({
        phase: "start",
        vaultId: targetVaultId,
        vaultName: targetVaultName,
        previousVaultId: activeWorkspaceVault.id,
      });
      await invoke("nuke_workspace", { vaultId: activeWorkspaceVault.id });
      // Leave settings immediately after successful delete.
      onBack();

      // Refresh data best-effort; a failure here should not be surfaced as
      // a deletion failure after the workspace was already deleted.
      const refreshResults = await Promise.allSettled([
        loadVaults(),
        loadSyncData(),
      ]);
      refreshResults.forEach((result, index) => {
        if (result.status === "rejected") {
          const label = index === 0 ? "loadVaults" : "loadSyncData";
          console.warn(`Post-delete refresh failed (${label}):`, result.reason);
        }
      });

      toast.success(
        `Workspace "${activeWorkspaceVault.name}" moved to trash for 60 days`,
      );
    } catch (error) {
      emitWorkspaceSwitchTransition({
        phase: "end",
        vaultId: targetVaultId,
      });
      console.error("Failed to delete workspace:", error);
      toastError(
        error instanceof Error ? error.message : "Failed to delete workspace",
      );
    } finally {
      setIsDeletingWorkspace(false);
    }
  }, [
    activeWorkspaceVault,
    canDeleteWorkspace,
    isDeletingWorkspace,
    loadSyncData,
    loadVaults,
    onBack,
    vaults,
  ]);

  const handleRestoreDeletedWorkspace = useCallback(
    async (vault: DeletedVaultInfo) => {
      if (!userInfo || restoringWorkspaceId) return;

      const confirmed = await askDialog(`Restore workspace "${vault.name}"?`, {
        title: "Restore Workspace",
        kind: "info",
      });
      if (!confirmed) return;

      try {
        setRestoringWorkspaceId(vault.vault_id);
        await invoke("restore_workspace", { vaultId: vault.vault_id });
        await Promise.all([
          loadVaults(),
          loadSyncData(),
          queryClient.invalidateQueries({
            queryKey: ["deleted-cloud-vaults", "settings"],
          }),
          queryClient.invalidateQueries({
            queryKey: ["cloud-vaults", "settings"],
          }),
        ]);
        toast.success(`Workspace "${vault.name}" restored`);
      } catch (error) {
        console.error("Failed to restore workspace:", error);
        toastError(
          error instanceof Error
            ? error.message
            : "Failed to restore workspace",
        );
      } finally {
        setRestoringWorkspaceId(null);
      }
    },
    [loadSyncData, loadVaults, queryClient, restoringWorkspaceId, userInfo],
  );

  const checkPermissions = useCallback(async () => {
    if (!isDesktop()) {
      setPermissions({ microphone: false, screen_recording: false });
      setPermissionsLoaded(true);
      return;
    }
    try {
      const { checkMicrophonePermission, checkScreenRecordingPermission } =
        await import("tauri-plugin-macos-permissions-api");
      const [micGranted, screenGranted] = await Promise.all([
        checkMicrophonePermission(),
        checkScreenRecordingPermission(),
      ]);
      setPermissions({
        microphone: micGranted,
        screen_recording: screenGranted,
      });
      setPermissionsLoaded(true);
    } catch (error) {
      console.error("[Settings] Failed to check permissions:", error);
      setPermissionsLoaded(true);
    }
  }, []);

  // Check permissions when viewing the permissions section
  useEffect(() => {
    if (activeSection === "permissions") {
      checkPermissions();
      // Poll for permission changes
      const interval = setInterval(() => {
        checkPermissions();
      }, 2000);
      return () => clearInterval(interval);
    }
  }, [activeSection, checkPermissions]);

  const handleRequestMicrophonePermission = async () => {
    if (!isDesktop()) return;
    try {
      const { requestMicrophonePermission, checkMicrophonePermission } =
        await import("tauri-plugin-macos-permissions-api");
      const result = await requestMicrophonePermission();
      const granted =
        result === true ? true : await checkMicrophonePermission();
      if (!granted) {
        // Open system preferences if permission not granted
        try {
          await invoke("plugin:opener|open_url", {
            url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
          });
        } catch (openErr) {
          console.error("[Settings] Failed to open System Settings:", openErr);
        }
      }
      setTimeout(() => checkPermissions(), 1000);
    } catch (error) {
      console.error(
        "[Settings] Failed to request microphone permission:",
        error,
      );
      try {
        const { checkMicrophonePermission } =
          await import("tauri-plugin-macos-permissions-api");
        const granted = await checkMicrophonePermission();
        if (!granted) {
          await invoke("plugin:opener|open_url", {
            url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
          });
        }
      } catch (openErr) {
        console.error("[Settings] Failed to open System Settings:", openErr);
      }
    }
  };

  const handleRequestScreenRecordingPermission = async () => {
    if (!isDesktop()) return;
    try {
      const {
        requestScreenRecordingPermission,
        checkScreenRecordingPermission,
      } = await import("tauri-plugin-macos-permissions-api");
      const result = await requestScreenRecordingPermission();
      const granted =
        result === true ? true : await checkScreenRecordingPermission();
      if (!granted) {
        // Open system preferences if permission not granted
        try {
          await invoke("plugin:opener|open_url", {
            url: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
          });
        } catch (openErr) {
          console.error("[Settings] Failed to open System Settings:", openErr);
        }
      }
      setTimeout(() => checkPermissions(), 1000);
    } catch (error) {
      console.error(
        "[Settings] Failed to request screen recording permission:",
        error,
      );
      try {
        const { checkScreenRecordingPermission } =
          await import("tauri-plugin-macos-permissions-api");
        const granted = await checkScreenRecordingPermission();
        if (!granted) {
          await invoke("plugin:opener|open_url", {
            url: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
          });
        }
      } catch (openErr) {
        console.error("[Settings] Failed to open System Settings:", openErr);
      }
    }
  };

  const handleSignOut = async () => {
    const confirmed = await askDialog("Sign out of your Google account?", {
      title: "Sign Out",
      kind: "warning",
    });
    if (confirmed) {
      invoke("sign_out").catch((err) =>
        console.error("Failed to sign out:", err),
      );
    }
  };

  return (
    <div className="settings-view">
      <SettingsNavigation sections={sections} activeSection={activeSection} onSectionChange={onSectionChange} onBack={onBack} />

      <section className="settings-content">
        {activeSection === "profile" && (
          <ProfileSection
            subscriptionStatus={subscriptionStatus}
            workspaceId={billingWorkspaceId}
            userInfo={userInfo}
            onSignOut={() => void handleSignOut()}
          />
        )}

        {activeSection === "application" && (
          <ApplicationSection
            updateStatus={updateStatus}
            updateInfo={updateInfo}
            currentVersion={currentVersion}
            appBuildInfo={appBuildInfo}
            onCheckForUpdates={onCheckForUpdates}
            updateProgress={updateProgress}
            onInstallUpdate={onInstallUpdate}
          />
        )}

        {activeSection === "storage" && (
          <StorageSection
            key={userInfo?.email}
            onResearchChatDeleted={onResearchChatDeleted}
          />
        )}

        {activeSection === "workspace" && (
          <WorkspaceSection
            userInfoEmail={userInfo?.email}
            activeWorkspaceVault={activeWorkspaceVault}
            currentWorkspaceDisplayName={currentWorkspaceDisplayName}
            canAccessWorkspaceSection={canAccessWorkspaceSection}
            membersVaultId={membersVaultId}
            isWorkspaceIdCopied={isWorkspaceIdCopied}
            triggerWorkspaceIdCopy={triggerWorkspaceIdCopy}
            workspaceIdCopyButtonRef={workspaceIdCopyButtonRef}
            handleWorkspaceIdCopied={handleWorkspaceIdCopied}
            canEditWorkspaceSettings={canEditWorkspaceSettings}
            canAdministerWorkspace={canViewWorkspaceMemberSections}
            isUploadingWorkspaceLogo={isUploadingWorkspaceLogo}
            isWorkspaceLogoDragActive={isWorkspaceLogoDragActive}
            workspaceLogoInputRef={workspaceLogoInputRef}
            handleWorkspaceLogoDragOver={handleWorkspaceLogoDragOver}
            handleWorkspaceLogoDragLeave={handleWorkspaceLogoDragLeave}
            handleWorkspaceLogoDrop={handleWorkspaceLogoDrop}
            activeWorkspaceDomain={activeWorkspaceDomain}
            handleResetWorkspaceLogo={() => void handleResetWorkspaceLogo()}
            handleWorkspaceLogoFileChange={handleWorkspaceLogoFileChange}
            workspaceNameInput={workspaceNameInput}
            setWorkspaceNameInput={setWorkspaceNameInput}
            workspaceSlugPrefix={workspaceSlugPrefix}
            workspaceSlugInput={workspaceSlugInput}
            workspaceSlugValidationError={workspaceSlugValidationError}
            onOpenWorkspaceSlugModal={openWorkspaceSlugModal}
            workspaceDescriptionInput={workspaceDescriptionInput}
            setWorkspaceDescriptionInput={setWorkspaceDescriptionInput}
            canViewWorkspaceMemberSections={false}
            inviteEmail={inviteEmail}
            setInviteEmail={setInviteEmail}
            inviteCanWrite={inviteCanWrite}
            setInviteCanWrite={setInviteCanWrite}
            inviteCanAdmin={inviteCanAdmin}
            setInviteCanAdmin={setInviteCanAdmin}
            sendWorkspaceInviteEmail={sendWorkspaceInviteEmail}
            setSendWorkspaceInviteEmail={setSendWorkspaceInviteEmail}
            isSendingInvite={isSendingInvite}
            canManageCurrentWorkspaceMembers={canManageCurrentWorkspaceMembers}
            handleSendWorkspaceInvite={() => void handleSendWorkspaceInvite()}
            workspaceMembersCount={workspaceMembers.length}
            isWorkspaceMembersLoading={isWorkspaceMembersLoading}
            displayedWorkspaceMembers={displayedWorkspaceMembers}
            removingMemberEmail={removingMemberEmail}
            editingMemberEmail={editingMemberEmail}
            editingMemberName={editingMemberName}
            setEditingMemberName={setEditingMemberName}
            updatingMemberNameEmail={updatingMemberNameEmail}
            memberNameMutationByEmail={memberNameMutationByEmail}
            getMemberRoleLabel={getMemberRoleLabel}
            resolveMemberDisplayName={resolveMemberDisplayName}
            handleStartEditingMemberName={handleStartEditingMemberName}
            handleSaveMemberName={(member) => void handleSaveMemberName(member)}
            handleCancelEditingMemberName={handleCancelEditingMemberName}
            handleRetryMemberNameUpdate={(email) =>
              void handleRetryMemberNameUpdate(email)
            }
            handleRemoveMember={(email) => void handleRemoveMember(email)}
            isDeletedCloudVaultsLoading={isDeletedCloudVaultsLoading}
            deletedCloudVaults={deletedCloudVaults}
            restoringWorkspaceId={restoringWorkspaceId}
            handleRestoreDeletedWorkspace={(vault) =>
              void handleRestoreDeletedWorkspace(vault)
            }
            canDeleteWorkspace={canDeleteWorkspace}
            isDeletingWorkspace={isDeletingWorkspace}
            handleDeleteWorkspace={() => void handleDeleteWorkspace()}
          />
        )}

        {activeSection === "members" && (
          <MembersSection
            userInfoEmail={userInfo?.email}
            currentWorkspaceDisplayName={currentWorkspaceDisplayName}
            canAccessWorkspaceSection={canAccessWorkspaceSection}
            membersVaultId={membersVaultId}
            canViewWorkspaceMemberSections={canViewWorkspaceMemberSections}
            canManageDomainJoin={hasWorkspaceAdminPermission(currentWorkspaceVaultPermission)}
            inviteEmail={inviteEmail}
            setInviteEmail={setInviteEmail}
            inviteCanWrite={inviteCanWrite}
            setInviteCanWrite={setInviteCanWrite}
            inviteCanAdmin={inviteCanAdmin}
            setInviteCanAdmin={setInviteCanAdmin}
            sendWorkspaceInviteEmail={sendWorkspaceInviteEmail}
            setSendWorkspaceInviteEmail={setSendWorkspaceInviteEmail}
            isSendingInvite={isSendingInvite}
            canManageCurrentWorkspaceMembers={canManageCurrentWorkspaceMembers}
            handleSendWorkspaceInvite={() => void handleSendWorkspaceInvite()}
            workspaceMembersCount={workspaceMembers.length}
            isWorkspaceMembersLoading={isWorkspaceMembersLoading}
            displayedWorkspaceMembers={displayedWorkspaceMembers}
            removingMemberEmail={removingMemberEmail}
            editingMemberEmail={editingMemberEmail}
            editingMemberName={editingMemberName}
            setEditingMemberName={setEditingMemberName}
            updatingMemberNameEmail={updatingMemberNameEmail}
            memberNameMutationByEmail={memberNameMutationByEmail}
            getMemberRoleLabel={getMemberRoleLabel}
            resolveMemberDisplayName={resolveMemberDisplayName}
            handleStartEditingMemberName={handleStartEditingMemberName}
            handleSaveMemberName={(member) => void handleSaveMemberName(member)}
            handleCancelEditingMemberName={handleCancelEditingMemberName}
            handleRetryMemberNameUpdate={(email) =>
              void handleRetryMemberNameUpdate(email)
            }
            handleRemoveMember={(email) => void handleRemoveMember(email)}
          />
        )}

        {activeSection === "workflow" && (
          <WorkflowSection
            userInfoEmail={userInfo?.email}
            activeWorkspaceVault={activeWorkspaceVault}
            currentWorkspaceDisplayName={currentWorkspaceDisplayName}
            canAccessWorkspaceSection={canAccessWorkspaceSection}
            canEditWorkspaceSettings={canEditWorkspaceSettings}
            canEditAccountStages={canEditAccountStages}
            fiscalYearConfig={fiscalYearConfig}
            setFiscalYearConfig={setFiscalYearConfig}
            homeComingUpLimit={homeComingUpLimit}
            setHomeComingUpLimit={setHomeComingUpLimit}
            accountStagesDraft={accountStagesDraft}
            draggedAccountStageIndex={draggedAccountStageIndex}
            hoveredAccountStageIndex={hoveredAccountStageIndex}
            recentlyReorderedStageIndexes={recentlyReorderedStageIndexes}
            accountStageDropHint={accountStageDropHint}
            savingAccountStages={savingAccountStages}
            hasUnsavedAccountStageChanges={hasUnsavedAccountStageChanges}
            accountStagesError={accountStagesError}
            accountHandoffConfig={accountHandoffConfigDraft}
            savingAccountHandoffConfig={savingAccountHandoffConfig}
            hasUnsavedAccountHandoffConfigChanges={
              hasUnsavedAccountHandoffConfigChanges
            }
            onAccountStageDragOver={handleAccountStageDragOver}
            onAccountStageDrop={handleAccountStageDrop}
            onAccountStageRowPointerEnter={handleAccountStageRowPointerEnter}
            onAccountStageRowPointerLeave={handleAccountStageRowPointerLeave}
            onAccountStageChange={handleAccountStageChange}
            onRemoveAccountStage={handleRemoveAccountStage}
            onAccountStageDragStart={handleAccountStageDragStart}
            onResetAccountStageDragState={resetAccountStageDragState}
            onAddAccountStage={handleAddAccountStage}
            onResetAccountStages={handleResetAccountStages}
            onSaveAccountStages={() => void handleSaveAccountStages()}
            onAccountHandoffConfigChange={updateAccountHandoffConfigField}
            onResetAccountHandoffConfig={handleResetAccountHandoffConfig}
            onSaveAccountHandoffConfig={() =>
              void handleSaveAccountHandoffConfig()
            }
          />
        )}

        {activeSection === "calendar" && (
          <CalendarSection
            userInfoEmail={userInfo?.email}
            syncStatus={syncStatus}
            isSyncStatusLoading={isSyncStatusLoading}
            isCalendarSyncToggleDisabled={isUpdatingCalendarSync}
            calendarMetricsConfig={calendarMetricsConfig}
            setCalendarMetricsConfig={setCalendarMetricsConfig}
            calendarLookaheadConfig={calendarLookaheadConfig}
            setCalendarLookaheadConfig={setCalendarLookaheadConfig}
            calendarDomainRulesConfig={calendarDomainRulesConfig}
            setCalendarDomainRulesConfig={setCalendarDomainRulesConfig}
            onToggleCalendarSync={(enabled) =>
              void handleToggleCalendarSync(enabled)
            }
          />
        )}

        {activeSection === "documentation" && (
          <DocumentationSection
            docsBaseUrlInput={docsBaseUrlInput}
            docsBaseUrl={docsBaseUrl}
            setDocsBaseUrlInput={setDocsBaseUrlInput}
            handleSaveDocsBaseUrl={() => void handleSaveDocsBaseUrl()}
            savingDocsBaseUrl={savingDocsBaseUrl}
            instantRecsEnabled={instantRecsEnabled}
            handleToggleInstantRecommendations={(enabled) =>
              void handleToggleInstantRecommendations(enabled)
            }
            savingRecommendationSettings={savingRecommendationSettings}
            recommendationSettingsLoading={recommendationSettingsLoading}
            newTriggerKeywords={newTriggerKeywords}
            setNewTriggerKeywords={setNewTriggerKeywords}
            newTriggerFtsQuery={newTriggerFtsQuery}
            setNewTriggerFtsQuery={setNewTriggerFtsQuery}
            handleCreateTrigger={() => void handleCreateTrigger()}
            savingTrigger={savingTrigger}
            triggersLoading={triggersLoading}
            keywordTriggers={keywordTriggers}
            triggerSuggestions={triggerSuggestions}
            suggestionsLoading={suggestionsLoading}
            handleLoadSuggestions={() => void handleLoadSuggestions()}
            editingTrigger={editingTrigger}
            setEditingTrigger={setEditingTrigger}
            handleUpdateTrigger={(trigger) => void handleUpdateTrigger(trigger)}
            handleToggleTrigger={(trigger) => void handleToggleTrigger(trigger)}
            handleDeleteTrigger={(id) => void handleDeleteTrigger(id)}
            handleAddSuggestion={(suggestion) =>
              void handleAddSuggestion(suggestion)
            }
            handleClearTriggers={() => void handleClearTriggers()}
          />
        )}

        {activeSection === "integrations" && (
          <IntegrationsSection
            activeWorkspaceVaultId={currentWorkspaceVaultId}
            activeWorkspaceName={currentWorkspaceDisplayName}
            canManageWorkspaceIntegrations={Boolean(
              isSuperAdmin || canViewWorkspaceMemberSections,
            )}
            mcpFormServerName={mcpFormServerName}
            setMcpFormServerName={setMcpFormServerName}
            mcpFormUrl={mcpFormUrl}
            setMcpFormUrl={setMcpFormUrl}
            mcpFormBearerToken={mcpFormBearerToken}
            setMcpFormBearerToken={setMcpFormBearerToken}
            handleUseNoAuthExample={handleUseNoAuthExample}
            handleApplyMcpServer={() => void handleApplyMcpServer()}
            savingMcpConfig={savingMcpConfig}
            editingMcpServerName={editingMcpServerName}
            resetMcpForm={resetMcpForm}
            sortedMcpServers={sortedMcpServers}
            handleEditMcpServer={handleEditMcpServer}
            handleRemoveMcpServer={handleRemoveMcpServer}
            mcpConfigError={mcpConfigError}
            mcpServerStatus={mcpServerStatus}
            mcpServerTools={mcpServerTools}
            mcpServerTesting={mcpServerTesting}
            mcpServerDiscovering={mcpServerDiscovering}
            handleTestMcpServer={(name: string) =>
              void handleTestMcpServer(name)
            }
            handleDiscoverMcpServerTools={(name: string) =>
              void handleDiscoverMcpServerTools(name)
            }
          />
        )}

        {activeSection === "notifications" && <NotificationsSection />}

        {activeSection === "system-prompt" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>System Prompt</h1>
              <p>
                Customize Ida’s personality, role, and response style for your
                org.
              </p>
            </div>
            <form
              className="paste-form settings-form"
              onSubmit={(e) => {
                e.preventDefault();
                onSavePrompt();
              }}
            >
              <p className="form-help">
                These instructions are added to Ida's core system prompt. Use
                this to define your team's specific use case, formatting
                preferences, or domain focus.
              </p>
              <div className="form-group">
                <textarea
                  value={editedPrompt}
                  onChange={(e) => onEditedPromptChange(e.target.value)}
                  className="paste-textarea"
                  placeholder="Enter custom instructions..."
                  rows={16}
                />
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={onResetPrompt}
                  disabled={!canResetPrompt}
                >
                  Reset to Default
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!canSavePrompt}
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        )}

        {activeSection === "vocabulary" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Custom Vocabulary</h1>
              <p>Teach Ida brand names, jargon, and product language.</p>
            </div>
            <div className="settings-card settings-scroll-card">
              <VocabularySettings />
            </div>
          </div>
        )}

        {activeSection === "acronyms" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Company Acronyms</h1>
              <p>Expand internal abbreviations for clearer summaries.</p>
            </div>
            <div className="settings-card settings-scroll-card">
              <AcronymSettings />
            </div>
          </div>
        )}

        {activeSection === "shortcuts" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Keyboard Shortcuts</h1>
              <p>Power user commands to speed up your workflow.</p>
            </div>
            <div className="settings-card">
              <ShortcutEditor
                shortcuts={keyboardShortcuts}
                onUpdateShortcut={onUpdateShortcut}
                onResetShortcut={onResetShortcut}
                onResetAll={onResetAllShortcuts}
                isCustomized={isShortcutCustomized}
                findConflict={findShortcutConflict}
              />
            </div>
          </div>
        )}

        {activeSection === "permissions" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Permissions</h1>
              <p>Grant microphone, system audio, and screen access.</p>
            </div>
            <div className="settings-card">
              {permissionsLoaded ? (
                <div className="permissions-settings-grid">
                  <div
                    className={`permission-settings-item ${permissions.microphone ? "granted" : ""}`}
                  >
                    <div className="permission-settings-info">
                      <span className="permission-settings-name">
                        Microphone Access
                      </span>
                      <span className="permission-settings-description">
                        Required for voice capture during meetings
                      </span>
                    </div>
                    {permissions.microphone ? (
                      <span className="permission-settings-status granted">
                        <CheckIcon width={12} height={12} /> Granted
                      </span>
                    ) : (
                      <button
                        className="permission-settings-button"
                        onClick={handleRequestMicrophonePermission}
                      >
                        Grant Permission
                      </button>
                    )}
                  </div>

                  <div
                    className={`permission-settings-item ${permissions.screen_recording ? "granted" : ""}`}
                  >
                    <div className="permission-settings-info">
                      <span className="permission-settings-name">
                        Screen Recording Access
                      </span>
                      <span className="permission-settings-description">
                        Required for system audio capture (audio only, no visual
                        content)
                      </span>
                    </div>
                    {permissions.screen_recording ? (
                      <span className="permission-settings-status granted">
                        <CheckIcon width={12} height={12} /> Granted
                      </span>
                    ) : (
                      <button
                        className="permission-settings-button"
                        onClick={handleRequestScreenRecordingPermission}
                      >
                        Grant Permission
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <p className="settings-help">Checking permissions...</p>
              )}
            </div>
          </div>
        )}

        {activeSection === "appearance" && (
          <AppearanceSection theme={theme} onThemeChange={onThemeChange} bottomBarVisible={bottomBarVisible} onToggleBottomBar={onToggleBottomBar} useDefaultCursor={useDefaultCursor} onToggleDefaultCursor={onToggleDefaultCursor} avatarPicker={
            <>
              <AvatarStylePicker assigneeAvatarStyle={assigneeAvatarStyle} onAssigneeAvatarStyleChange={onAssigneeAvatarStyleChange} userInfo={userInfo} />
              <AccountLogoSetting />
            </>
          } />
        )}

        {activeSection === "developer" && (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Developer Tools</h1>
              <p>Diagnostics, logs, and internal tools.</p>
            </div>
            <div className="settings-card">
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Dev Tools Panel</div>
                  <p className="settings-item-description">
                    Toggle the live diagnostics panel for debug sessions.
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    type="checkbox"
                    checked={devMode}
                    onChange={onToggleDevMode}
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Sync Diagnostics</div>
                  <p className="settings-item-description">
                    Show the sync diagnostics button in the bottom bar and
                    enable its panel.
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    type="checkbox"
                    checked={syncDiagnosticsEnabled}
                    onChange={onToggleSyncDiagnostics}
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>
            </div>
          </div>
        )}

        {isWorkspaceSlugModalOpen && (
          <div className="modal-overlay" onClick={closeWorkspaceSlugModal}>
            <div
              className="modal-content settings-slug-modal-content"
              role="dialog"
              aria-modal="true"
              aria-labelledby="workspace-slug-modal-title"
              onClick={(event) => event.stopPropagation()}
            >
              <header className="modal-header">
                <h2 id="workspace-slug-modal-title">Change workspace URL</h2>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={closeWorkspaceSlugModal}
                  aria-label="Close"
                >
                  <CloseIcon width={18} height={18} />
                </button>
              </header>

              <form
                className="paste-form settings-slug-modal-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void applyWorkspaceSlugFromModal();
                }}
              >
                <p className="help-text settings-slug-modal-copy">
                  This will change all the workspace URLs and old ones will be
                  redirected.
                </p>

                <div className="form-group settings-slug-modal-form-group">
                  <label
                    className="settings-slug-modal-label"
                    htmlFor="workspace-slug-modal-input"
                  >
                    Enter the new workspace URL
                  </label>

                  <div
                    className="settings-workspace-slug-input-shell"
                    onPointerDown={(event) => {
                      if (event.target instanceof HTMLInputElement) {
                        return;
                      }
                      event.preventDefault();
                      focusWorkspaceSlugModalInput();
                    }}
                  >
                    <span className="settings-workspace-slug-input-prefix muted">
                      {workspaceSlugPrefix}
                    </span>
                    <span
                      ref={workspaceSlugPrefixMeasureRef}
                      className="settings-workspace-slug-input-prefix settings-workspace-slug-input-prefix-measure"
                      aria-hidden="true"
                    >
                      {workspaceSlugPrefix}
                    </span>
                    <input
                      ref={workspaceSlugModalInputRef}
                      id="workspace-slug-modal-input"
                      className="paste-input settings-workspace-slug-modal-input settings-workspace-slug-modal-input--prefixed"
                      style={{
                        paddingLeft: `${workspaceSlugModalInputPaddingLeftPx}px`,
                      }}
                      value={workspaceSlugModalInput}
                      onChange={(event) => {
                        setWorkspaceSlugModalInput(
                          event.target.value.toLowerCase(),
                        );
                        setWorkspaceSlugModalSubmitAttempted(false);
                        setWorkspaceSlugCheckStatus("idle");
                        setWorkspaceSlugCheckMessage("");
                        setWorkspaceSlugCheckedValue("");
                      }}
                      placeholder="workspace-slug"
                      autoFocus
                    />
                  </div>

                  <p
                    role="status"
                    aria-live="polite"
                    className={[
                      "settings-slug-check-message",
                      "settings-slug-modal-feedback-line",
                      workspaceSlugModalFeedback.message.trim()
                        ? "is-visible"
                        : "",
                      workspaceSlugModalFeedback.tone !== "idle"
                        ? `settings-slug-check-message--${workspaceSlugModalFeedback.tone}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    {workspaceSlugModalFeedback.message}
                  </p>
                </div>

                <footer className="modal-footer settings-slug-modal-footer">
                  <button
                    type="button"
                    className="btn-secondary btn-cancel"
                    onClick={closeWorkspaceSlugModal}
                    disabled={workspaceSlugCheckStatus === "checking"}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary settings-slug-modal-submit-btn"
                    disabled={
                      workspaceSlugCheckStatus === "checking" ||
                      normalizedWorkspaceSlugModalInput ===
                        normalizedWorkspaceSlugInput
                    }
                  >
                    {workspaceSlugCheckStatus === "checking"
                      ? "Checking..."
                      : "Update"}
                  </button>
                </footer>
              </form>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
