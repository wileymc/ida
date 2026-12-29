import { createAccountViewSessionMap } from "./components/accounts/accountViewSession";
import { BrowserSyncStatus } from "./components/BrowserSyncStatus";
import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
  startTransition,
} from "react";
import { flushSync } from "react-dom";
import {
  invoke,
  listen,
  openUrl,
  askDialog,
  saveDialog,
  onOpenUrl,
  showAndFocusWindow,
  isDesktop,
  normalizeId,
  type GongSessionImportResult,
} from "./lib/platform";
import { useSessionManager } from "./hooks/useSessionManager";
import { useSessionTranscriptSync } from "./hooks/useSessionTranscriptSync";
import {
  getSessionTitleFromCache,
  getSessionAccountFromCache,
  getSessionFromCache,
  getSessionRouteIdFromCache,
  mapSessionsInCachedQueryData,
} from "./hooks/sessionCacheHelpers";
import {
  autoLinkCalendarEvents,
  autoLinkCalendarEventsDetailed,
  type CalendarSyncRunResult,
  getUpcomingCalendarEvents,
  refreshLinkedCalendarEvent,
  registerCalendarWatch,
  syncCalendarEventTimes,
} from "./lib/calendarSyncCoordinator";
import {
  useTranscription,
  type SpeakerRevisionUpdate,
  type TranscriptUpdate,
} from "./hooks/useTranscription";

import { useAppModals } from "./hooks/useAppModals";
import { useChatThreads } from "./hooks/useChatThreads";
import { useTalkTracksManager } from "./hooks/useTalkTracksManager";
import {
  useSettingsManager,
  type SettingsManagerDeps,
} from "./hooks/useSettingsManager";
import {
  useNotesEnhancement,
  type NotesEnhancementDeps,
} from "./hooks/useNotesEnhancement";
import { useIndexing, type IndexingDeps } from "./hooks/useIndexing";
import {
  useAudioRecording,
  type AudioRecordingDeps,
} from "./hooks/useAudioRecording";
import {
  usePinnedResources,
  type PinnedResourcesDeps,
} from "./hooks/usePinnedResources";
import { requestCloseAllModals } from "./hooks/useCloseAllModalsRequest";

import { toast } from "sonner";
import { Toaster } from "../packages/ui/src/Toaster";
import { useQuery } from "@tanstack/react-query";
import {
  useNavigate,
  useRouter,
  useMatchRoute,
  useRouterState,
} from "@tanstack/react-router";
import { toastError, getErrorMessage } from "./utils/toastUtils";
import { ErrorStateAnimatedLogo } from "./components/ErrorStateAnimatedLogo";
import { LoginPrompt } from "./components/LoginPrompt";
import { PageFind } from "./components/PageFind";
import { PinnedResourcesDropdown } from "./components/PinnedResourcesDropdown";
import type { SubscriptionStatus } from "./components/SubscriptionModal";
import { SubscriptionResultModal } from "./components/SubscriptionResultModal";
import { SessionNotesAiActions } from "./components/sessions/SessionNotesAiActions";
import { AccountDropdownPicker } from "./components/AccountDropdownPicker";
import { SessionAccountLogo } from "./components/SessionAccountLogo";
import {
  SessionInternalBadge,
  useActiveWorkspaceBadgeIdentity,
} from "./components/SessionInternalBadge";
import { PresenceAvatars } from "./components/PresenceAvatars";
import {
  useKeyboardShortcuts,
  KeyboardShortcut,
} from "./hooks/useKeyboardShortcuts";
import { formatShortcutDisplay, useCustomShortcuts } from "./hooks/useCustomShortcuts";
import { useMeetingNotifications } from "./hooks/useMeetingNotifications";
import { useTheme } from "./hooks/useTheme";
import { useTelemetry } from "./hooks/useTelemetry";
import { PresenceProvider, usePresence } from "./hooks/usePresence";
import {
  StopIcon,
  RecordIcon,
  TranscriptIcon,
  PencilIcon,
  SessionIcon,
  LinkIcon,
  IdaFullIcon,
  NavArrowLeftIcon,
  CalendarIcon,
} from "./components/icons";
import { LinkCalendarEventModal } from "./components/modals/LinkCalendarEventModal";
import {
  resolveSessionTitle,
  UNTITLED_SESSION_LABEL,
} from "./utils/sessionTitles";
import { isPlaceholderSessionMetadata } from "./utils/sessionPlaceholder";
import { LogsPanel, TranscriptionPanel } from "./components/panels";
import { RecommendationsPanel } from "./components/RecommendationsPanel";
import { ShortcutChip } from "./components/ShortcutChip";
import { SessionDetailNavigationControls } from "./components/sessions/SessionDetailNavigationControls";
import { HeaderActionButton } from "./components/HeaderActionButton";
import { HeaderActionGroup } from "./components/HeaderActionGroup";
import { HeaderActionRow } from "./components/HeaderActionRow";
import { Tooltip } from "./components/Tooltip";
import { NewLayout, NavSection, type NewLayoutHandle } from "./components/layout/NewLayout";
import { WorkspacePlaceholderPage } from "./components/WorkspacePlaceholderPage";
import { SettingsView, type SettingsSection } from "./components/settings/SettingsView";
import { CreateWorkspaceSplash } from "./components/CreateWorkspaceSplash";
import {
  ProfileOnboardingSplash,
  isUserProfileOnboardingRequired,
} from "./components/ProfileOnboardingSplash";
import { useUpdater } from "./hooks/useUpdater";
import { useDocumentTitle } from "./hooks/useDocumentTitle";
import { useDesktopTabs } from "./hooks/useDesktopTabs";
import {
  useAccountsListQuery,
  useCreateAccountTaskMutation,
} from "./hooks/queries/useAccountsQuery";
import type { TaskModalInitialValue } from "./components/tasks/TaskModal";
import { useVaultsListQuery } from "./hooks/queries/useVaultsQuery";
import {
  AudioStatus,
  UserInfo,
  ActiveProfile,
  VectorDbStats,
  Recommendation,
  LogEntry,
  PendingSource,
  DocumentSource,
  CalendarEvent,
  Session,
  SessionRouteRecord,
  Account,
  AccountSummary,
  AccountPersonRecord,
  AccountComment,
  AccountTask,
  AccountTaskWithAccount,
  PinnedResourceWithSession,
  SessionPageResult,
  TaskPageResult,
  DocChatThread,
  EntityId,
  NullableEntityId,
} from "./types";
import "./App.css";
import { ACCOUNT_EMAIL_CONTEXT_EVENT } from "./utils/accountEmailThreads";
import { BottomBar } from "./components/BottomBar";
import { queryClient, queryKeys } from "./lib/queryClient";
import {
  workspaceFeaturesKey,
  type WorkspaceFeatures,
} from "./lib/workspaceFeatures";
import { fetchWorkspaceUsers } from "./utils/workspaceUsers";
import {
  accountRouteParamNeedsCanonicalReplace,
  buildAccountRouteParam,
  buildCanonicalAccountRouteLookup,
  mergeAccountRouteLookup,
  normalizeAccountRouteSlug,
  reconcileLegacyAccountSlugAliases,
  resolveAccountIdentifierFromRouteParam as resolveAccountIdentifierFromRouteValue,
} from "./lib/accountRouting";
import {
  enableManualSplashMode,
  clearManualSplashMode,
  showSplashScreen,
  hideSplashScreen,
  hideSplashScreenImmediately,
  clearSplashScreenMessage,
  startWarmStartupHeartbeat,
} from "./utils/splashScreen";
import { formatCalendarSlot } from "./utils/meetingTime";
import {
  buildDefaultAllTasksPagedQueryKey,
  DEFAULT_TASKS_PAGE_SIZE,
  DEFAULT_TASKS_SORT_OPTION,
} from "./lib/taskQueryDefaults";
import {
  buildSessionsPagedQueryKey,
  readSessionListQueryPreferences,
  SESSIONS_PAGE_SIZE,
} from "./lib/sessionQueryDefaults";
import {
  ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT,
  clearAdminWorkspaceAccessSession,
  readAdminWorkspaceAccessSession,
  shouldRepairAdminWorkspaceAccess,
  type AdminWorkspaceAccessSession,
} from "./lib/adminWorkspaceAccess";
import {
  cacheWorkspaceNavigationConfig,
  isWorkspaceNavTabId,
  normalizeWorkspaceNavigationConfig,
  readCachedWorkspaceNavigationConfig,
  WORKSPACE_NAV_TAB_DEFINITIONS,
  type WorkspaceNavTabId,
  type WorkspaceNavigationConfig,
} from "./lib/workspaceNavigation";

const NotesEditor = lazy(() =>
  import("./components/NotesEditor").then((module) => ({
    default: module.NotesEditor,
  })),
);
const AccountModal = lazy(() =>
  import("./components/AccountModal").then((module) => ({
    default: module.AccountModal,
  })),
);
const TaskModal = lazy(() =>
  import("./components/tasks/TaskModal").then((module) => ({
    default: module.TaskModal,
  })),
);
const KeyboardShortcutsModal = lazy(() =>
  import("./components/KeyboardShortcutsModal").then((module) => ({
    default: module.KeyboardShortcutsModal,
  })),
);
const SubscriptionModal = lazy(() =>
  import("./components/SubscriptionModal").then((module) => ({
    default: module.SubscriptionModal,
  })),
);
const TestModal = lazy(() =>
  import("./components/modals/TestModal").then((module) => ({
    default: module.TestModal,
  })),
);
const TextPasteModal = lazy(() =>
  import("./components/modals/TextPasteModal").then((module) => ({
    default: module.TextPasteModal,
  })),
);
const UrlIngestModal = lazy(() =>
  import("./components/modals/UrlIngestModal").then((module) => ({
    default: module.UrlIngestModal,
  })),
);
const BugReportModal = lazy(() =>
  import("./components/modals/BugReportModal").then((module) => ({
    default: module.BugReportModal,
  })),
);
const NewSessionModal = lazy(() =>
  import("./components/modals/NewSessionModal").then((module) => ({
    default: module.NewSessionModal,
  })),
);
const SearchModal = lazy(() =>
  import("./components/modals/SearchModal").then((module) => ({
    default: module.SearchModal,
  })),
);
const AccountOverview = lazy(() =>
  import("./components/AccountOverview").then((module) => ({
    default: module.AccountOverview,
  })),
);
const AccountNotesPage = lazy(() =>
  import("./components/AccountNotesPage").then((module) => ({
    default: module.AccountNotesPage,
  })),
);
const AccountCardsView = lazy(() =>
  import("./components/AccountCardsView").then((module) => ({
    default: module.AccountCardsView,
  })),
);
const ProspectsView = lazy(() =>
  import("./components/prospects/ProspectsView").then((module) => ({
    default: module.ProspectsView,
  })),
);
const AllAccountsTasks = lazy(() =>
  import("./components/AllAccountsTasks").then((module) => ({
    default: module.AllAccountsTasks,
  })),
);
const SessionCardsView = lazy(() =>
  import("./components/SessionCardsView").then((module) => ({
    default: module.SessionCardsView,
  })),
);
const HomePage = lazy(() =>
  import("./components/HomePage").then((module) => ({
    default: module.HomePage,
  })),
);
const SourcesPanel = lazy(() => import("./components/SourcesPanel"));
const TalkTracksPage = lazy(() =>
  import("./components/TalkTracksPage").then((module) => ({
    default: module.TalkTracksPage,
  })),
);
const TalkTracksCardsView = lazy(() =>
  import("./components/TalkTracksCardsView").then((module) => ({
    default: module.TalkTracksCardsView,
  })),
);
const DocChatPanel = lazy(() =>
  import("./components/DocChatPanel").then((module) => ({
    default: module.DocChatPanel,
  })),
);
const AdminAnalyticsDashboard = lazy(
  () => import("./components/AdminAnalyticsDashboard"),
);
const UserInsightsDashboard = lazy(
  () => import("./components/UserInsightsDashboard"),
);
interface WorkspaceVaultChangedEventPayload {
  active_vault_id?: string | null;
  active_vault_slug?: string | null;
}

const BROWSER_LAST_ACTIVE_VAULT_SLUG_STORAGE_KEY = "ida:last-active-vault-slug";
const LAST_OPENED_RESEARCH_THREAD_STORAGE_PREFIX =
  "ida:last-opened-research-thread:";
const STARTUP_CALENDAR_MATERIALIZATION_CACHE_PREFIX =
  "ida:startup-calendar-materialization:v1:";
const STARTUP_CALENDAR_FRESH_MS = 5 * 60 * 1000;
const STARTUP_CALENDAR_WARM_TIMEOUT_MS = 2_500;
const STARTUP_CALENDAR_COLD_TIMEOUT_MS = 8_000;
const STARTUP_FAIL_OPEN_TIMEOUT_MS = 20_000;

type AccountDetailIdentifier = string | number;

function buildAccountDetailIdentifiers(
  routeAccountCandidate: EntityId,
  matchedAccount: Account,
): AccountDetailIdentifier[] {
  const identifiers: AccountDetailIdentifier[] = [];
  const seen = new Set<string>();

  for (const value of [
    routeAccountCandidate,
    String(routeAccountCandidate),
    matchedAccount.id,
    String(matchedAccount.id),
    matchedAccount.slug ?? null,
    normalizeAccountRouteSlug(matchedAccount.name),
  ]) {
    if (
      value === null ||
      value === undefined ||
      String(value).trim().length === 0
    ) {
      continue;
    }

    const dedupeKey = `${typeof value}:${String(value)}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      identifiers.push(value);
    }
  }

  return identifiers;
}

function seedAccountDetailQueryData({
  activeVaultId,
  accountDetailIdentifiers,
  account,
}: {
  activeVaultId: string;
  accountDetailIdentifiers: AccountDetailIdentifier[];
  account: Account;
}): void {
  for (const identifier of accountDetailIdentifiers) {
    queryClient.setQueryData(
      [...queryKeys.accounts.detail(identifier), activeVaultId],
      account,
    );
  }
}

function seedAccountIdentifierQueryData<T>(
  accountDetailIdentifiers: AccountDetailIdentifier[],
  queryKeyForIdentifier: (
    identifier: AccountDetailIdentifier,
  ) => readonly unknown[],
  data: T,
): void {
  for (const identifier of accountDetailIdentifiers) {
    queryClient.setQueryData(queryKeyForIdentifier(identifier), data);
  }
}

function accountMatchesRouteIdentifier(
  account: Account,
  identifier: EntityId | null | undefined,
): boolean {
  if (identifier === null || identifier === undefined) return false;

  const normalizedIdentifier = String(identifier).trim();
  if (!normalizedIdentifier) return false;

  if (String(account.id) === normalizedIdentifier) {
    return true;
  }

  const normalizedRouteSlug = normalizeAccountRouteSlug(normalizedIdentifier);
  return (
    String(account.slug ?? "") === normalizedIdentifier ||
    normalizeAccountRouteSlug(account.slug) === normalizedRouteSlug ||
    normalizeAccountRouteSlug(account.name) === normalizedRouteSlug
  );
}

function readOptimisticBrowserWorkspaceVaultId(): string | null {
  if (typeof window === "undefined" || isDesktop()) return null;

  try {
    const raw = window.localStorage.getItem("ida_workspace_config");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      active_vaults?: Array<{ vault_id?: string | null }>;
    };
    const vaultId = parsed?.active_vaults?.[0]?.vault_id;
    return typeof vaultId === "string" && vaultId.trim()
      ? vaultId.trim()
      : null;
  } catch {
    return null;
  }
}

function readOptimisticBrowserVaultSlug(): string | null {
  if (typeof window === "undefined" || isDesktop()) return null;

  try {
    const raw = window.localStorage.getItem(
      BROWSER_LAST_ACTIVE_VAULT_SLUG_STORAGE_KEY,
    );
    return typeof raw === "string" && raw.trim()
      ? normalizeVaultSlug(raw)
      : null;
  } catch {
    return null;
  }
}

function isReservedTopLevelPathSegment(
  segment: string | null | undefined,
): boolean {
  const normalized = String(segment ?? "")
    .trim()
    .toLowerCase();
  return (
    normalized === "login" ||
    normalized === "signup" ||
    normalized === "setup" ||
    normalized === "subscription"
  );
}

function hasWorkspaceScopedPath(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  const first = parts[0] ?? "";
  if (!first || isReservedTopLevelPathSegment(first)) {
    return false;
  }
  return parts.length >= 2;
}

function readWorkspaceScopedPathInfo(pathname: string): {
  vaultSlug: string;
  section: string | null;
} | null {
  const parts = pathname.split("/").filter(Boolean);
  const vaultSlug = parts[0] ?? "";
  const section = parts[1] ?? null;
  if (!vaultSlug || isReservedTopLevelPathSegment(vaultSlug) || !section) {
    return null;
  }
  return {
    vaultSlug: normalizeVaultSlug(vaultSlug) ?? vaultSlug,
    section,
  };
}

function mapWorkspaceSectionToNavSection(
  section: string | null | undefined,
): NavSection | null {
  switch (
    String(section ?? "")
      .trim()
      .toLowerCase()
  ) {
    case "home":
      return "home";
    case "sessions":
      return "sessions";
    case "prospects":
      return "prospects";
    case "accounts":
      return "accounts";
    case "tasks":
      return "tasks";
    case "sources":
      return "sources";
    case "chat":
      return "chat";
    case "talk-tracks":
      return "talk-tracks";
    case "settings":
      return "settings";
    case "analytics":
      return "analytics";
    case "placeholder":
      return "placeholder";
    case "admin":
      return "admin";
    default:
      return null;
  }
}

function PresenceReporter({ viewId }: { viewId: string }) {
  const { activeVaultId, setActiveViewId } = usePresence();
  const lastSentRef = useRef<{ vaultId: string; viewId: string } | null>(null);

  useEffect(() => {
    setActiveViewId(viewId);
  }, [viewId, setActiveViewId]);

  useEffect(() => {
    if (!activeVaultId || !viewId) return;
    const last = lastSentRef.current;
    if (last && last.vaultId === activeVaultId && last.viewId === viewId)
      return;

    lastSentRef.current = { vaultId: activeVaultId, viewId };
    invoke("set_presence_view", { vaultId: activeVaultId, viewId }).catch(
      (error) => {
        console.debug("Failed to update presence view:", error);
      },
    );
  }, [activeVaultId, viewId]);

  return null;
}

interface CloudVaultInfo {
  vault_id: string;
  name: string;
  slug?: string;
  owner_email: string;
  org_id: string | null;
  can_join_by_domain?: boolean;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

interface LocalVaultInfo {
  id: string;
  name?: string | null;
  slug?: string | null;
}

type CalendarLookaheadPreferencePayload = {
  include_internal_meetings: boolean;
  include_partner_meetings: boolean;
  include_external_meetings: boolean;
  include_unaccepted_internal_meetings: boolean;
  include_unaccepted_partner_meetings: boolean;
  include_unaccepted_external_meetings: boolean;
  partner_domains: string[];
  ignored_domains: string[];
};

type StartupCalendarMaterializationCache = {
  completedAt: number;
  result: CalendarSyncRunResult;
};

type StartupCalendarMaterializationResult = {
  completed: boolean;
  skippedFresh: boolean;
  hydrationStarted: boolean;
  hydratedLocal: boolean;
};

const DEFAULT_CALENDAR_IGNORED_DOMAINS = ["resource.calendar.google.com"];

async function readStartupCalendarLookaheadPreference(): Promise<CalendarLookaheadPreferencePayload> {
  const defaults: CalendarLookaheadPreferencePayload = {
    include_internal_meetings: false,
    include_partner_meetings: true,
    include_external_meetings: true,
    include_unaccepted_internal_meetings: false,
    include_unaccepted_partner_meetings: true,
    include_unaccepted_external_meetings: true,
    partner_domains: [],
    ignored_domains: [...DEFAULT_CALENDAR_IGNORED_DOMAINS],
  };

  try {
    const workspaceConfig = await invoke<{
      calendar_lookahead_config?: Partial<Record<string, unknown>> | null;
      calendar_domain_rules?: Partial<Record<string, unknown>> | null;
    }>("get_workspace_config").catch(() => null);

    let parsed: Partial<Record<string, unknown>> | null | undefined =
      workspaceConfig?.calendar_lookahead_config;
    const partnerDomains = normalizeStartupPartnerDomains(
      workspaceConfig?.calendar_domain_rules?.partner_domains ??
        workspaceConfig?.calendar_domain_rules?.partnerDomains,
    );
    const ignoredDomains = normalizeStartupIgnoredDomains(
      workspaceConfig?.calendar_domain_rules?.ignored_domains ??
        workspaceConfig?.calendar_domain_rules?.ignoredDomains,
    );

    if (!parsed) {
      const raw = localStorage.getItem("ida.calendarLookaheadConfig.v1");
      if (raw) {
        parsed = JSON.parse(raw) as Partial<Record<string, unknown>>;
      }
    }

    if (!parsed) {
      return {
        ...defaults,
        partner_domains: partnerDomains,
        ignored_domains: ignoredDomains,
      };
    }

    return {
      include_internal_meetings: Boolean(
        parsed.include_internal_meetings ??
        parsed.includeInternalMeetings ??
        defaults.include_internal_meetings,
      ),
      include_partner_meetings: Boolean(
        parsed.include_partner_meetings ??
        parsed.includePartnerMeetings ??
        defaults.include_partner_meetings,
      ),
      include_external_meetings: Boolean(
        parsed.include_external_meetings ??
        parsed.includeExternalMeetings ??
        defaults.include_external_meetings,
      ),
      include_unaccepted_internal_meetings: Boolean(
        parsed.include_unaccepted_internal_meetings ??
        parsed.includeUnacceptedInternalMeetings ??
        defaults.include_unaccepted_internal_meetings,
      ),
      include_unaccepted_partner_meetings: Boolean(
        parsed.include_unaccepted_partner_meetings ??
        parsed.includeUnacceptedPartnerMeetings ??
        defaults.include_unaccepted_partner_meetings,
      ),
      include_unaccepted_external_meetings: Boolean(
        parsed.include_unaccepted_external_meetings ??
        parsed.includeUnacceptedExternalMeetings ??
        defaults.include_unaccepted_external_meetings,
      ),
      partner_domains: partnerDomains,
      ignored_domains: ignoredDomains,
    };
  } catch {
    return defaults;
  }
}

function startupCalendarMaterializationCacheKey(
  email: string,
  vaultId: string,
  config: CalendarLookaheadPreferencePayload,
): string {
  const normalizedConfig = {
    ...config,
    partner_domains: [...config.partner_domains]
      .map((value) => value.toLowerCase())
      .sort(),
    ignored_domains: [...config.ignored_domains]
      .map((value) => value.toLowerCase())
      .sort(),
  };
  const input = `${email.trim().toLowerCase()}\0${vaultId.trim()}\0${JSON.stringify(normalizedConfig)}`;
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${STARTUP_CALENDAR_MATERIALIZATION_CACHE_PREFIX}${(hash >>> 0).toString(36)}`;
}

function readStartupCalendarMaterializationCache(
  key: string,
): StartupCalendarMaterializationCache | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(
      raw,
    ) as Partial<StartupCalendarMaterializationCache>;
    const completedAt = Number(parsed.completedAt);
    const result = parsed.result;
    if (
      !Number.isFinite(completedAt) ||
      !result ||
      typeof result.changed_session_count !== "number" ||
      typeof result.fetched_event_count !== "number" ||
      typeof result.materialized_session_count !== "number"
    ) {
      return null;
    }
    return {
      completedAt,
      result,
    };
  } catch {
    return null;
  }
}

function writeStartupCalendarMaterializationCache(
  key: string,
  result: CalendarSyncRunResult,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        completedAt: Date.now(),
        result,
      } satisfies StartupCalendarMaterializationCache),
    );
  } catch {
    // Storage is only a startup speed hint.
  }
}

function normalizeStartupPartnerDomains(value: unknown): string[] {
  const rawValues = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\n;]/)
      : [];
  const domains: string[] = [];
  rawValues.forEach((rawValue) => {
    const domain = String(rawValue ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/.*$/, "");
    if (domain && domain.includes(".") && !domains.includes(domain)) {
      domains.push(domain);
    }
  });
  return domains;
}

function normalizeStartupIgnoredDomains(value: unknown): string[] {
  const domains = [...DEFAULT_CALENDAR_IGNORED_DOMAINS];
  for (const domain of normalizeStartupPartnerDomains(value)) {
    if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
}

type SessionNavigationHint = {
  title?: string | null;
  slug?: string | null;
  routeId?: string | null;
  accountId?: NullableEntityId;
  orderedSessionIds?: EntityId[];
};

type AccountSessionNavigationScope = {
  accountId: EntityId;
  sessionIds: EntityId[];
};

function entityIdsMatch(a: NullableEntityId, b: NullableEntityId): boolean {
  if (a === null || b === null) return false;
  return String(a) === String(b);
}

function uniqueOrderedEntityIds(ids: readonly EntityId[]): EntityId[] {
  const seen = new Set<string>();
  const orderedIds: EntityId[] = [];

  for (const id of ids) {
    const key = String(id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    orderedIds.push(id);
  }

  return orderedIds;
}

function permissionAllowsWrite(permission?: string | null): boolean {
  if (!permission) return false;
  const normalized = permission.trim().toLowerCase();
  return (
    normalized === "owner" || normalized === "admin" || normalized === "write"
  );
}

type WorkspaceSwitchTransitionDetail = {
  phase: "start" | "end";
  vaultId: string;
  vaultName?: string | null;
  previousVaultId?: string | null;
};

type WorkspaceAccessErrorKind =
  | "account-not-found"
  | "workspace-not-found"
  | "workspace-access-denied";

type WorkspaceSlugResolution = {
  status: "accessible" | "not_found" | "forbidden" | "error";
  vault: CloudVaultInfo | null;
};

// Organization discovery can make a workspace visible before the user is a member.
async function joinListedWorkspaceFromUrl(vault: CloudVaultInfo): Promise<CloudVaultInfo> {
  if (!vault.can_join_by_domain || !vault.slug || readAdminWorkspaceAccessSession()) return vault;
  try {
    const result = await invoke<WorkspaceSlugResolution>("resolve_cloud_vault_by_slug", {
      slug: vault.slug,
      joinByDomain: true,
    });
    if (result.status === "accessible" && result.vault?.vault_id === vault.vault_id) {
      return result.vault;
    }
  } catch (error) {
    console.debug("Could not complete workspace domain join:", error);
  }
  return vault;
}

const SESSIONS_SEARCH_QUERY_STORAGE_KEY = "sessions-search-query";
const SESSIONS_SORT_OPTION_STORAGE_KEY = "sessions-sort-option";
const SESSIONS_FILTER_OPTION_STORAGE_KEY = "sessions-filter-option";
const SESSIONS_INCLUDE_SHARED_STORAGE_KEY = "sessions-include-shared";
const SESSIONS_TIME_FILTER_STORAGE_KEY = "sessions-time-filter";
const WORKSPACE_SETUP_RETURN_TO_STORAGE_KEY = "ida.workspaceSetup.returnTo";
const LOGIN_ROUTE_PATH = "/login";
const SIGNUP_ROUTE_PATH = "/signup";
const LOGIN_REDIRECT_QUERY_PARAM = "redirect";
const AUTH_REDIRECT_STORAGE_KEY = "ida.auth.pendingRedirect";
const AUTH_IN_FLIGHT_STORAGE_KEY = "ida.auth.inFlight";
const SUBSCRIPTION_SUCCESS_ROUTE_PATH = "/subscription/success";
const SUBSCRIPTION_CANCELED_ROUTE_PATH = "/subscription/canceled";

function isAuthPath(pathname: string | null | undefined): boolean {
  const normalized = String(pathname ?? "").trim();
  return normalized === LOGIN_ROUTE_PATH || normalized === SIGNUP_ROUTE_PATH;
}

function isSubscriptionResultPath(
  path: string | null | undefined,
): boolean {
  const pathname = String(path ?? "").split(/[?#]/, 1)[0];
  return (
    pathname === SUBSCRIPTION_SUCCESS_ROUTE_PATH ||
    pathname === SUBSCRIPTION_CANCELED_ROUTE_PATH
  );
}

type SessionSortOption =
  | "date-desc"
  | "date-asc"
  | "updated-desc"
  | "title-asc"
  | "title-desc"
  | "duration-desc"
  | "duration-asc";

type SessionMeetingClassFilterOption = "external" | "internal" | "partner";
type SessionTimeFilterOption = "all" | "upcoming" | "past";

type SessionFilterOption =
  | "all"
  | "has-notes"
  | "has-duration"
  | SessionMeetingClassFilterOption
  | `account-${string}`;

function compareEntityIdsDesc(a: EntityId, b: EntityId): number {
  const aNum = Number(a);
  const bNum = Number(b);
  if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
    return bNum - aNum;
  }
  return String(b).localeCompare(String(a));
}

function isSessionSortOption(value: string | null): value is SessionSortOption {
  return (
    value === "date-desc" ||
    value === "date-asc" ||
    value === "updated-desc" ||
    value === "title-asc" ||
    value === "title-desc" ||
    value === "duration-desc" ||
    value === "duration-asc"
  );
}

function isSessionMeetingClassFilterOption(
  value: string | null,
): value is SessionMeetingClassFilterOption {
  return value === "external" || value === "internal" || value === "partner";
}

function isSessionFilterOption(
  value: string | null,
): value is SessionFilterOption {
  if (!value) return false;
  if (
    value === "all" ||
    value === "has-notes" ||
    value === "has-duration" ||
    isSessionMeetingClassFilterOption(value)
  ) {
    return true;
  }
  return /^account-.+$/.test(value);
}

function isSessionTimeFilterOption(
  value: string | null,
): value is SessionTimeFilterOption {
  return value === "all" || value === "upcoming" || value === "past";
}

function getSessionNavigationDate(session: Session): number {
  if (session.calendar_event_start) {
    const ms = new Date(session.calendar_event_start).getTime();
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return session.created_at;
}

function getSessionCalendarStatus(session: Session): string {
  return session.calendar_event_status?.trim().toLowerCase() ?? "";
}

function isSessionCancelledForNavigation(session: Session): boolean {
  const status = getSessionCalendarStatus(session);
  return (
    status === "cancelled" ||
    status === "canceled" ||
    status === "deleted"
  );
}

function isSessionDeclinedForNavigation(session: Session): boolean {
  return getSessionCalendarStatus(session) === "declined";
}

function isSessionHappeningNowForNavigation(
  session: Session,
  nowMs: number,
): boolean {
  if (isSessionCancelledForNavigation(session)) {
    return false;
  }
  if (!session.calendar_event_start || !session.calendar_event_end) {
    return false;
  }

  const startMs = new Date(session.calendar_event_start).getTime();
  const endMs = new Date(session.calendar_event_end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return false;
  }

  return startMs <= nowMs && nowMs <= endMs;
}

function isSessionUpcomingOrOngoingForNavigation(
  session: Session,
  nowSeconds: number,
): boolean {
  if (isSessionCancelledForNavigation(session)) {
    return false;
  }
  if (session.calendar_event_end) {
    const endMs = new Date(session.calendar_event_end).getTime();
    if (Number.isFinite(endMs)) {
      return Math.floor(endMs / 1000) >= nowSeconds;
    }
  }

  return getSessionNavigationDate(session) >= nowSeconds;
}

function compareEntityIdsAsc(a: EntityId, b: EntityId): number {
  return -compareEntityIdsDesc(a, b);
}

function compareSessionNavigationFallbackDesc(
  a: Session,
  b: Session,
): number {
  const createdAtCompare = b.created_at - a.created_at;
  if (createdAtCompare !== 0) return createdAtCompare;
  return compareEntityIdsDesc(a.id, b.id);
}

function compareSessionNavigationFallbackAsc(
  a: Session,
  b: Session,
): number {
  const createdAtCompare = a.created_at - b.created_at;
  if (createdAtCompare !== 0) return createdAtCompare;
  return compareEntityIdsAsc(a.id, b.id);
}

function compareSessionBaseNavigationOrder(
  a: Session,
  b: Session,
  sortOption: SessionSortOption,
  nowSeconds: number,
): number {
  const placeholderCompare =
    Number(isPlaceholderSessionMetadata(b.metadata)) -
    Number(isPlaceholderSessionMetadata(a.metadata));
  if (placeholderCompare !== 0) return placeholderCompare;

  if (sortOption.startsWith("date-")) {
    const declinedCompare =
      Number(isSessionDeclinedForNavigation(a)) -
      Number(isSessionDeclinedForNavigation(b));
    if (declinedCompare !== 0) return declinedCompare;
  }

  switch (sortOption) {
    case "date-asc": {
      const dateCompare =
        getSessionNavigationDate(a) - getSessionNavigationDate(b);
      if (dateCompare !== 0) return dateCompare;
      return compareSessionNavigationFallbackAsc(a, b);
    }
    case "updated-desc": {
      const updatedAtCompare =
        (b.updated_at ?? b.created_at) - (a.updated_at ?? a.created_at);
      if (updatedAtCompare !== 0) return updatedAtCompare;
      return compareSessionNavigationFallbackDesc(a, b);
    }
    case "title-asc": {
      const titleCompare = resolveSessionTitle(a)
        .toLowerCase()
        .localeCompare(resolveSessionTitle(b).toLowerCase());
      if (titleCompare !== 0) return titleCompare;
      return compareSessionNavigationFallbackDesc(a, b);
    }
    case "title-desc": {
      const titleCompare = resolveSessionTitle(b)
        .toLowerCase()
        .localeCompare(resolveSessionTitle(a).toLowerCase());
      if (titleCompare !== 0) return titleCompare;
      return compareSessionNavigationFallbackDesc(a, b);
    }
    case "duration-desc": {
      const durationCompare = (b.total_duration || 0) - (a.total_duration || 0);
      if (durationCompare !== 0) return durationCompare;
      return compareSessionNavigationFallbackDesc(a, b);
    }
    case "duration-asc": {
      const durationCompare = (a.total_duration || 0) - (b.total_duration || 0);
      if (durationCompare !== 0) return durationCompare;
      return compareSessionNavigationFallbackDesc(a, b);
    }
    case "date-desc":
    default: {
      const aTime = getSessionNavigationDate(a);
      const bTime = getSessionNavigationDate(b);
      const aUpcoming =
        aTime > nowSeconds && !isSessionCancelledForNavigation(a);
      const bUpcoming =
        bTime > nowSeconds && !isSessionCancelledForNavigation(b);

      if (aUpcoming !== bUpcoming) return aUpcoming ? -1 : 1;
      if (aUpcoming && aTime !== bTime) return aTime - bTime;
      if (!aUpcoming && aTime !== bTime) return bTime - aTime;
      return compareSessionNavigationFallbackDesc(a, b);
    }
  }
}

function orderSessionsForDetailNavigation(
  sessions: Session[],
  sortOption: SessionSortOption,
): Session[] {
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const sortedSessions = [...sessions]
    .sort((a, b) =>
      compareSessionBaseNavigationOrder(a, b, sortOption, nowSeconds),
    )
    .sort((a, b) => {
      if (sortOption.startsWith("date-")) {
        const aDeclined = isSessionDeclinedForNavigation(a);
        const bDeclined = isSessionDeclinedForNavigation(b);
        if (aDeclined !== bDeclined) return aDeclined ? 1 : -1;
      }

      const aIsNow = isSessionHappeningNowForNavigation(a, nowMs);
      const bIsNow = isSessionHappeningNowForNavigation(b, nowMs);
      if (aIsNow === bIsNow) return 0;
      return aIsNow ? -1 : 1;
    });

  const isDateSort = sortOption.startsWith("date-");
  const declinedSessions = isDateSort
    ? sortedSessions.filter((session) =>
        isSessionDeclinedForNavigation(session),
      )
    : [];
  const rankableSessions =
    declinedSessions.length > 0
      ? sortedSessions.filter(
          (session) => !isSessionDeclinedForNavigation(session),
        )
      : sortedSessions;
  const placeholderSessions = rankableSessions.filter((session) =>
    isPlaceholderSessionMetadata(session.metadata),
  );
  const regularSessions =
    placeholderSessions.length > 0
      ? rankableSessions.filter(
          (session) => !isPlaceholderSessionMetadata(session.metadata),
        )
      : rankableSessions;
  const ongoingSessions = regularSessions.filter((session) =>
    isSessionHappeningNowForNavigation(session, nowMs),
  );
  const nonOngoingRegularSessions =
    ongoingSessions.length > 0
      ? regularSessions.filter(
          (session) => !isSessionHappeningNowForNavigation(session, nowMs),
        )
      : regularSessions;

  if (!isDateSort) {
    return [
      ...placeholderSessions,
      ...ongoingSessions,
      ...nonOngoingRegularSessions,
    ];
  }

  const upcomingSessions: Session[] = [];
  const pastSessions: Session[] = [];
  for (const session of nonOngoingRegularSessions) {
    if (isSessionUpcomingOrOngoingForNavigation(session, nowSeconds)) {
      upcomingSessions.push(session);
    } else {
      pastSessions.push(session);
    }
  }

  if (sortOption === "date-asc") {
    return [
      ...placeholderSessions,
      ...ongoingSessions,
      ...pastSessions,
      ...upcomingSessions,
      ...declinedSessions,
    ];
  }

  return [
    ...placeholderSessions,
    ...ongoingSessions,
    ...upcomingSessions,
    ...pastSessions,
    ...declinedSessions,
  ];
}

function getSessionNavigationIdsFromList({
  sessions,
  currentAccountId,
  searchQuery,
  filterOption,
  timeFilter,
  sortOption,
}: {
  sessions: Session[];
  currentAccountId: NullableEntityId;
  searchQuery: string;
  filterOption: SessionFilterOption;
  timeFilter: SessionTimeFilterOption;
  sortOption: SessionSortOption;
}): EntityId[] {
  const nowSeconds = Math.floor(Date.now() / 1000);
  let filteredSessions = sessions;

  if (currentAccountId !== null && currentAccountId !== undefined) {
    filteredSessions = filteredSessions.filter((session) =>
      entityIdsMatch(session.account_id, currentAccountId),
    );
  }

  if (filterOption !== "all") {
    if (filterOption === "has-duration") {
      filteredSessions = filteredSessions.filter(
        (session) => !!session.total_duration && session.total_duration > 0,
      );
    } else if (isSessionMeetingClassFilterOption(filterOption)) {
      filteredSessions = filteredSessions.filter(
        (session) => session.meeting_class === filterOption,
      );
    } else if (filterOption.startsWith("account-")) {
      const accountId = filterOption.replace("account-", "");
      filteredSessions = filteredSessions.filter(
        (session) => String(session.account_id) === accountId,
      );
    }
  }

  if (timeFilter !== "all") {
    filteredSessions = filteredSessions.filter((session) => {
      const isUpcomingOrOngoing = isSessionUpcomingOrOngoingForNavigation(
        session,
        nowSeconds,
      );
      return timeFilter === "upcoming"
        ? isUpcomingOrOngoing
        : !isUpcomingOrOngoing;
    });
  }

  const trimmedSearchQuery = searchQuery.trim().toLowerCase();
  if (trimmedSearchQuery) {
    filteredSessions = filteredSessions.filter((session) => {
      const displayTitle = resolveSessionTitle(session);
      return (
        displayTitle.toLowerCase().includes(trimmedSearchQuery) ||
        session.calendar_event_summary
          ?.toLowerCase()
          .includes(trimmedSearchQuery) ||
        session.account_name?.toLowerCase().includes(trimmedSearchQuery)
      );
    });
  }

  return orderSessionsForDetailNavigation(filteredSessions, sortOption).map(
    (session) => session.id,
  );
}

function parseIntegerSegment(value?: string): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse a route segment as an entity ID (numeric when possible). */
function parseIdSegment(value?: string): number | string | null {
  if (!value) return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  return trimmed;
}

function parseRouteSegment(value?: string): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getAccountRouteParamFromPath(value: string | null): string | null {
  if (!value) return null;
  const pathname = value.split(/[?#]/, 1)[0] ?? "";
  const parts = pathname.split("/").filter(Boolean);
  if (parts[1] !== "accounts" || !parts[2]) return null;
  if (parts[2] === "views") return null;

  try {
    return decodeURIComponent(parts[2]);
  } catch {
    return parts[2];
  }
}

function normalizeLoginRedirectTarget(
  value: string | null | undefined,
): string | null {
  if (!value) return null;

  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.startsWith("//")) return null;
  if (
    trimmed === LOGIN_ROUTE_PATH ||
    trimmed.startsWith(`${LOGIN_ROUTE_PATH}?`)
  ) {
    return null;
  }
  if (
    trimmed === SIGNUP_ROUTE_PATH ||
    trimmed.startsWith(`${SIGNUP_ROUTE_PATH}?`)
  ) {
    return null;
  }

  return trimmed;
}

function getLoginRedirectTargetFromSearch(search: string): string | null {
  const normalizedSearch = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(normalizedSearch);
  return normalizeLoginRedirectTarget(params.get(LOGIN_REDIRECT_QUERY_PARAM));
}

function resolveSessionFromRouteParam<T extends SessionRouteRecord>(
  sessions: T[],
  routeParam: string,
): T | undefined {
  const normalizedParam = routeParam.trim();
  if (!normalizedParam) return undefined;

  return sessions.find(
    (session) =>
      String(session.id) === normalizedParam ||
      String(session.slug ?? "") === normalizedParam,
  );
}

function getNormalizedSessionRouteParam(
  value: string | null | undefined,
): string | null {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : null;
}

function normalizeVaultSlug(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function App() {
  const formatSessionTimestamp = (timestampSeconds?: number) => {
    const date = new Date(
      (timestampSeconds ?? Math.floor(Date.now() / 1000)) * 1000,
    );

    return date.toLocaleTimeString("en-US", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const parseRecommendationSources = (sources: unknown): DocumentSource[] => {
    if (!sources) return [];

    if (Array.isArray(sources)) {
      return sources as DocumentSource[];
    }

    if (typeof sources === "string") {
      try {
        const parsed = JSON.parse(sources) as DocumentSource[];
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }

    return [];
  };

  const normalizeRecommendationFilterText = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");

  const getRecommendationSuppressionReason = (
    text: string,
    sources: DocumentSource[],
  ) => {
    const trimmed = text.trim();
    if (!trimmed) return "empty recommendation";

    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("listening") ||
      lower.startsWith("set groq_api_key") ||
      lower.startsWith("set openai_api_key")
    ) {
      return "placeholder recommendation";
    }

    const normalized = normalizeRecommendationFilterText(trimmed);
    if (
      normalized.startsWith("no rec") &&
      "no recommendation".startsWith(normalized)
    ) {
      return "unsupported recommendation";
    }

    const unhelpfulStarts = [
      "it sounds like",
      "it seems like",
      "it seems that",
      "it appears",
      "i notice",
      "i see that",
      "i see you",
      "from what you re saying",
      "from your description",
      "based on what you ve said",
      "you re discussing",
      "you re talking about",
      "you mentioned",
    ];

    if (unhelpfulStarts.some((prefix) => normalized.startsWith(prefix))) {
      return "meta-commentary recommendation";
    }

    const unsupportedPatterns = [
      "i don t have information",
      "i do not have information",
      "i dont have information",
      "i don t have access",
      "i do not have access",
      "i cannot answer",
      "i can t answer",
      "this isn t covered",
      "this is not covered",
      "not covered in the documentation",
      "not covered by the documentation",
      "not in the indexed documentation",
      "not found in the indexed documentation",
      "indexed documentation does not",
      "indexed documentation doesn t",
      "provided context does not",
      "provided context doesn t",
      "documentation does not mention",
      "documentation doesn t mention",
      "documentation provided does not",
      "documentation provided doesn t",
      "no relevant documentation",
      "no information about that",
      "not explicitly stated in the documentation",
      "not explicitly covered",
    ];

    if (unsupportedPatterns.some((pattern) => normalized.includes(pattern))) {
      return "unsupported recommendation";
    }

    if (sources.length === 0) {
      return "missing source attribution";
    }

    return null;
  };

  const mapSessionRecommendations = (
    recs: Array<{
      id?: number;
      content?: string;
      sources?: unknown;
      timestamp?: number;
    }>,
  ) => {
    return recs.flatMap((rec, index) => {
      const content = rec?.content?.trim() ?? "";
      const sources = parseRecommendationSources(rec?.sources);
      const suppressionReason = getRecommendationSuppressionReason(
        content,
        sources,
      );
      if (suppressionReason) return [];

      return [
        {
          type: "recommendation" as const,
          id: rec.id ?? Date.now() + index,
          content,
          sources,
          timestamp: formatSessionTimestamp(rec.timestamp),
        },
      ];
    });
  };
  const { theme, setTheme } = useTheme();
  const telemetry = useTelemetry();

  // Track app launch on mount
  useEffect(() => {
    if (localStorage.getItem("ida_updater_relaunch") === "true") {
      localStorage.removeItem("ida_updater_relaunch");
      void showAndFocusWindow();
    }

    telemetry.trackEvent("app_launch").catch(console.error);
    void telemetry.trackPerformance(
      "app_startup_renderer_mount",
      Math.max(0, Math.round(performance.now())),
      { source: "app_mount" },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const transcription = useTranscription();
  const {
    transcriptTurns,
    setTranscriptTurns,
    partialTranscript,
    setPartialTranscript,
    partialWords,
    setPartialWords,
    partialSpeaker,
    setPartialSpeaker,
    lastSpeakerRef,
    partialSpeakerRef,
    partialTranscriptRef,
    streamInstanceIdRef,
    partialStreamInstanceIdRef,
    processedTurnOrdersRef,
    lastUtteranceRef,
    lastEndOfTurnRef,
    partialTurnOrderRef,
  } = transcription;
  const [recommendations, setRecommendations] = useState<
    Array<{
      type: "recommendation";
      id: number;
      content: string;
      sources: DocumentSource[];
      timestamp: string;
    }>
  >([]);
  const audioRecordingDepsRef = useRef<AudioRecordingDeps>(null!);
  const audioRecording = useAudioRecording(audioRecordingDepsRef);
  const {
    isCapturing,
    setIsCapturing,
    audioLevel,
    setAudioLevel,
    inputDeviceLevel,
    inputDeviceName,
    setInputDeviceName,
    setAudioSource,
    showInputDeviceDropdown,
    setShowInputDeviceDropdown,
    inputDeviceDropdownRef,
    toggleCapture,
    startCaptureForSession,
  } = audioRecording;
  const notesEnhancementDepsRef = useRef<NotesEnhancementDeps>(null!);
  const notesEnhancement = useNotesEnhancement(notesEnhancementDepsRef);
  const {
    isEnhancingSessionNotes,
    isEnhanceNotesLanding,
    handleEnhanceSessionNotes,
    handleRestorePreservedNotes,
    hasTranscriptForEnhancement,
    canShowEnhanceAction,
    hasLocalPreservedNotesForSession,
  } = notesEnhancement;
  // Agent Chat panel state (right-side chat)
  const [agentChatOpen, setAgentChatOpen] = useState(false);
  useEffect(() => {
    const openEmailContext = () => setAgentChatOpen(true);
    window.addEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, openEmailContext);
    return () => window.removeEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, openEmailContext);
  }, []);
  const [taskSuggestionReview, setTaskSuggestionReview] = useState<{
    open: boolean;
    sessionId: NullableEntityId;
    notes: string;
    requestKey: number;
  }>({
    open: false,
    sessionId: null,
    notes: "",
    requestKey: 0,
  });
  const openTaskSuggestionsForEnhancedNotes = useCallback(
    ({ sessionId, notes }: { sessionId: EntityId; notes: string }) => {
      setTaskSuggestionReview((prev) => ({
        open: true,
        sessionId,
        notes,
        requestKey: prev.requestKey + 1,
      }));
      setAgentChatOpen(true);
    },
    [],
  );
  const closeTaskSuggestionReview = useCallback(() => {
    setTaskSuggestionReview((prev) => ({ ...prev, open: false }));
  }, []);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [dbStats, setDbStats] = useState<VectorDbStats>({
    total_chunks: 0,
    total_files: 0,
    is_indexed: false,
  });
  const [animatedIndexingStatus, setAnimatedIndexingStatus] = useState("");
  const animatedCountRef = useRef<number>(0);
  const animationFrameRef = useRef<number | null>(null);
  const indexingToastIdRef = useRef<string | number | null>(null);
  const [indexingProgress, setIndexingProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [testMode, setTestMode] = useState(false);
  const indexingDepsRef = useRef<IndexingDeps>(null!);
  const indexing = useIndexing(indexingDepsRef);
  const {
    isIndexing,
    indexingStatus,
    setIndexingStatus,
    isWaitingForGooglePicker,
    urlIngestMode,
    setUrlIngestMode,
    urlToIngest,
    setUrlToIngest,
    maxPagesToIngest,
    setMaxPagesToIngest,
    crawlMode,
    setCrawlMode,
    sourceFolder,
    setSourceFolder,
    indexingVaultId: _indexingVaultId,
    setIndexingVaultId,
    pasteTitle,
    setPasteTitle,
    pasteText,
    setPasteText,
    testInput,
    setTestInput,
    cancelGooglePickerWait,
    handleIndexDocuments,
    handleIngestUrl,
    handleOpenGoogleDocPicker,
    handleIndexPastedText,
    handleTestSubmit,
  } = indexing;
  const modals = useAppModals();
  const {
    showTestModal,
    setShowTestModal,
    showTextPasteModal,
    setShowTextPasteModal,
    showUrlIngestModal,
    setShowUrlIngestModal,
    showShortcutsModal,
    setShowShortcutsModal,
    showSubscriptionModal,
    setShowSubscriptionModal,
    showBugReportModal,
    setShowBugReportModal,
    showNewSessionModal,
    setShowNewSessionModal,
    showNewTaskModal,
    setShowNewTaskModal,
    showSearchModal,
    setShowSearchModal,
    showCreateWorkspaceSplash,
    setShowCreateWorkspaceSplash,
    closeAllModals,
  } = modals;
  const settingsManagerDepsRef = useRef<SettingsManagerDeps>(null!);
  const settingsManager = useSettingsManager(settingsManagerDepsRef);
  const {
    systemPrompt,
    setSystemPrompt,
    defaultSystemPrompt,
    setDefaultSystemPrompt,
    docsBaseUrl,
    setDocsBaseUrl,
    editedPrompt,
    setEditedPrompt,
    openSettings,
    handleSettingsSectionChange,
    handleOpenPromptEditor,
    handleSavePrompt,
    handleResetPrompt,
    handleSaveDocsBaseUrl,
  } = settingsManager;
  const [showLogsPanel, setShowLogsPanel] = useState(true);
  const [devMode, setDevMode] = useState(() => {
    const saved = localStorage.getItem("devMode");
    return saved === "true";
  });
  const [syncDiagnosticsEnabled, setSyncDiagnosticsEnabled] = useState(() => {
    const saved = localStorage.getItem("syncDiagnosticsEnabled");
    return saved === "true";
  });
  useEffect(() => {
    localStorage.setItem(
      "syncDiagnosticsEnabled",
      syncDiagnosticsEnabled.toString(),
    );
  }, [syncDiagnosticsEnabled]);
  const [showBottomBar, setShowBottomBar] = useState(() => {
    const saved = localStorage.getItem("showBottomBar");
    return saved !== "false";
  });
  useEffect(() => {
    localStorage.setItem("showBottomBar", showBottomBar.toString());
  }, [showBottomBar]);

  useEffect(() => {
    const saved = localStorage.getItem("instantKeywordRecsEnabled");
    if (saved === null) {
      return;
    }

    const enabled = saved === "true";
    void (async () => {
      try {
        await invoke("set_instant_recommendations_enabled", { enabled });
      } catch (error) {
        console.error("Failed to apply recommendation settings:", error);
      }
    })();
  }, []);
  const [useDefaultCursor, setUseDefaultCursor] = useState(() => {
    const saved = localStorage.getItem("useDefaultCursor");
    const value = saved === "true"; // Default to false (normal cursors)
    // Apply immediately on init
    document.documentElement.setAttribute(
      "data-default-cursor",
      value.toString(),
    );
    return value;
  });
  const [assigneeAvatarStyle, setAssigneeAvatarStyle] = useState<
    "google" | "pixel" | "sumi-e" | "radial-mandala"
  >(() => {
    const saved = localStorage.getItem("assigneeAvatarStyle");
    if (saved === "pixel" || saved === "sumi-e" || saved === "radial-mandala")
      return saved;
    if (saved === "ukiyo-e") return "sumi-e"; // migrate legacy value
    return "google";
  });
  // Independent panel visibility states (VS Code-style)
  const [showNotes, setShowNotes] = useState(() => {
    const saved = localStorage.getItem("showNotes");
    return saved !== "false"; // Default to true
  });

  // Resizable panel width state (percentage for sidebar-panels)
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem("sidebarWidth");
    return saved ? parseFloat(saved) : 50; // Default to 50%
  });
  const isDraggingRef = useRef(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [showTranscription, setShowTranscription] = useState(() => {
    const saved = localStorage.getItem("showTranscription");
    return saved === "true"; // Default to false
  });
  const pinnedResourcesDepsRef = useRef<PinnedResourcesDeps>(null!);
  const pinnedResourcesHook = usePinnedResources(pinnedResourcesDepsRef);
  const {
    pinnedResources,
    setPinnedResources,
    pinResource,
    unpinResource,
    renamePinnedResource,
    isPinned,
  } = pinnedResourcesHook;
  const [showLoginPrompt, setShowLoginPrompt] = useState(() => {
    if (typeof window === "undefined") return false;
    return isAuthPath(window.location.pathname);
  });
  const [loginPromptReason, setLoginPromptReason] = useState<
    "required" | "expired" | "signed-out"
  >("required");
  const [loginPromptForceSuccess, setLoginPromptForceSuccess] = useState(false);
  const [hasResolvedInitialAuth, setHasResolvedInitialAuth] = useState(false);
  const [hasBootstrappedAccountsCache, setHasBootstrappedAccountsCache] =
    useState(false);
  const [hasBootstrappedSessionsCache, setHasBootstrappedSessionsCache] =
    useState(false);
  const showLoginPromptRef = useRef(showLoginPrompt);
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const isAuthenticated = userInfo !== null;
  const [showProfileOnboardingSplash, setShowProfileOnboardingSplash] =
    useState(false);
  const pendingWorkspaceSlugAfterProfileRef = useRef<string | null>(null);
  const pendingWorkspaceVaultIdAfterProfileRef = useRef<string | null>(null);
  const pendingWorkspaceBootstrapPromiseRef = useRef<Promise<void> | null>(
    null,
  );
  const pendingWorkspaceBootstrapVaultIdRef = useRef<string | null>(null);

  useEffect(() => {
    const handleGlobalError = (event: ErrorEvent) => {
      void telemetry.trackErrorWithDetails(
        "frontend_unhandled_error",
        event.error ?? event.message,
        {
          source: event.filename || "unknown",
          line: event.lineno,
          column: event.colno,
          is_authenticated: userInfo !== null,
        },
      );
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      void telemetry.trackErrorWithDetails(
        "frontend_unhandled_rejection",
        event.reason,
        {
          is_authenticated: userInfo !== null,
        },
      );
    };

    window.addEventListener("error", handleGlobalError);
    window.addEventListener("unhandledrejection", handleUnhandledRejection);

    return () => {
      window.removeEventListener("error", handleGlobalError);
      window.removeEventListener(
        "unhandledrejection",
        handleUnhandledRejection,
      );
    };
  }, [telemetry, userInfo]);
  const [, setActiveProfile] = useState<ActiveProfile | null>(null);

  const [hasJoinedWorkspaceVault, setHasJoinedWorkspaceVault] = useState(
    () => !isDesktop() && Boolean(readOptimisticBrowserWorkspaceVaultId()),
  );
  const [isWorkspaceSetupRequired, setIsWorkspaceSetupRequired] =
    useState(false);
  const [workspaceAccessError, setWorkspaceAccessError] = useState<{
    kind: WorkspaceAccessErrorKind;
    workspaceTarget: string | null;
  } | null>(null);
  const [showReadOnlyWorkspaceBadge, setShowReadOnlyWorkspaceBadge] =
    useState(false);
  const [newSessionAccountId, setNewSessionAccountId] =
    useState<NullableEntityId>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [isAdminCheckPending, setIsAdminCheckPending] = useState(true);
  const [adminWorkspaceAccess, setAdminWorkspaceAccess] =
    useState<AdminWorkspaceAccessSession | null>(() =>
      readAdminWorkspaceAccessSession(),
    );
  const [isExitingAdminWorkspace, setIsExitingAdminWorkspace] =
    useState(false);
  const startupBootstrapStartedRef = useRef(false);
  const startupFallbackLogKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const refreshAdminWorkspaceAccess = () => {
      setAdminWorkspaceAccess(readAdminWorkspaceAccessSession());
    };
    window.addEventListener(
      ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT,
      refreshAdminWorkspaceAccess,
    );
    window.addEventListener("storage", refreshAdminWorkspaceAccess);
    return () => {
      window.removeEventListener(
        ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT,
        refreshAdminWorkspaceAccess,
      );
      window.removeEventListener("storage", refreshAdminWorkspaceAccess);
    };
  }, []);

  const exitAdminWorkspaceAccess = useCallback(async (target?: {
    vaultId: string | null;
    returnPath: string;
  }) => {
    if (!adminWorkspaceAccess || isExitingAdminWorkspace) return;
    setIsExitingAdminWorkspace(true);
    const returnPath = target?.returnPath ?? adminWorkspaceAccess.return_path;
    const destinationVaultId =
      target?.vaultId ?? adminWorkspaceAccess.previous_vault_id;
    try {
      await invoke("set_active_vaults", {
        activeVaults: destinationVaultId
          ? [
            {
              vault_id: destinationVaultId,
              enabled_for_chat: true,
              enabled_for_recommendations: true,
              priority: 1,
            },
          ]
          : [],
      });
      await invoke("close_admin_workspace");
      clearAdminWorkspaceAccessSession();
      queryClient.clear();
      window.location.assign(returnPath);
    } catch (error) {
      console.error("Failed to exit super-admin workspace access:", error);
      toastError("Couldn’t exit super-admin workspace access");
      setIsExitingAdminWorkspace(false);
    }
  }, [adminWorkspaceAccess, isExitingAdminWorkspace]);

  useEffect(() => {
    if (isAdminCheckPending || isSuperAdmin || !adminWorkspaceAccess) return;
    void exitAdminWorkspaceAccess();
  }, [
    adminWorkspaceAccess,
    exitAdminWorkspaceAccess,
    isAdminCheckPending,
    isSuperAdmin,
  ]);

  const bootstrapPersonalCloudVaults = useCallback(async () => {
    // Web deployments can have very large cloud datasets; avoid importing
    // every personal vault during startup. Active workspace import happens
    // in ensureActiveWorkspaceVault / explicit join flows.
    if (!isDesktop()) {
      return;
    }

    try {
      const [localVaults, cloudVaults] = await Promise.all([
        invoke<Array<{ id: string }>>("list_vaults"),
        invoke<CloudVaultInfo[]>("list_cloud_vaults"),
      ]);

      const localVaultIds = new Set(localVaults.map((vault) => vault.id));
      const missingPersonalVaults = cloudVaults.filter(
        (vault) => !vault.org_id && !localVaultIds.has(vault.vault_id),
      );

      if (missingPersonalVaults.length === 0) {
        return;
      }

      let importedCount = 0;
      for (const vault of missingPersonalVaults) {
        try {
          await invoke("import_cloud_vault", { vaultId: vault.vault_id });
          importedCount += 1;
        } catch (error) {
          console.error(
            "Failed to import personal cloud vault in app bootstrap:",
            vault.vault_id,
            error,
          );
        }
      }

      if (importedCount > 0) {
        console.log(
          `[SYNC] Imported ${importedCount} personal cloud vault(s) in app bootstrap`,
        );
      }
    } catch (error) {
      console.error("Personal cloud vault bootstrap failed:", error);
    }
  }, []);

  const refreshWorkspaceAccess = useCallback(async () => {
    if (!userInfo) {
      setShowReadOnlyWorkspaceBadge(false);
      return;
    }

    try {
      const workspaceConfig = await invoke<{
        active_vaults: Array<{ vault_id: string }>;
      }>("get_workspace_config");

      const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
      if (!activeVaultId) {
        setShowReadOnlyWorkspaceBadge(false);
        return;
      }

      // Keep local workspace reads available even if cloud metadata cannot be fetched.
      try {
        const cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");
        const activeCloudVault = cloudVaults.find(
          (vault) => vault.vault_id === activeVaultId,
        );

        if (!activeCloudVault) {
          setShowReadOnlyWorkspaceBadge(false);
          return;
        }

        const routeTarget = window.location.pathname.split("/")[1];
        const workspace = routeTarget === activeCloudVault.slug || routeTarget === activeVaultId
          ? await joinListedWorkspaceFromUrl(activeCloudVault)
          : activeCloudVault;
        setShowReadOnlyWorkspaceBadge(!permissionAllowsWrite(workspace.permission));
      } catch (error) {
        console.debug(
          "Skipping read-only workspace badge refresh (cloud vaults unavailable):",
          error,
        );
        setShowReadOnlyWorkspaceBadge(false);
      }
    } catch (error) {
      console.debug("Failed to refresh local workspace badge context:", error);
      setShowReadOnlyWorkspaceBadge(false);
    }
  }, [userInfo]);

  useEffect(() => {
    void refreshWorkspaceAccess();
  }, [refreshWorkspaceAccess]);

  useEffect(() => {
    const handleWorkspaceSwitchTransition = (event: Event) => {
      const customEvent = event as CustomEvent<WorkspaceSwitchTransitionDetail>;
      if (customEvent.detail?.phase === "end") {
        void refreshWorkspaceAccess();
      }
    };

    window.addEventListener(
      "workspace-switch-transition",
      handleWorkspaceSwitchTransition as EventListener,
    );

    return () => {
      window.removeEventListener(
        "workspace-switch-transition",
        handleWorkspaceSwitchTransition as EventListener,
      );
    };
  }, [refreshWorkspaceAccess]);

  const ensureActiveWorkspaceVault = useCallback(
    async (
      preferredVaultSlug?: string | null,
      options?: { requireExplicitChoice?: boolean; localOnly?: boolean },
    ): Promise<boolean> => {
      const requireExplicitChoice = options?.requireExplicitChoice ?? false;
      try {
        if (import.meta.env.DEV) {
          const forceWorkspacePrompt =
            localStorage.getItem("ida.dev.forceWorkspaceOnboarding") === "1";
          const forceWorkspacePromptOnce =
            localStorage.getItem("ida.dev.forceWorkspaceOnboarding.once") ===
            "1";

          if (forceWorkspacePromptOnce) {
            localStorage.removeItem("ida.dev.forceWorkspaceOnboarding.once");
          }

          if (forceWorkspacePrompt || forceWorkspacePromptOnce) {
            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(false);
            setIsWorkspaceSetupRequired(true);
            setShowCreateWorkspaceSplash(true);
            return false;
          }
        }

        if (options?.localOnly) {
          const targetVaultSlug = isReservedTopLevelPathSegment(
            preferredVaultSlug,
          )
            ? null
            : preferredVaultSlug;
          const [workspaceConfig, localVaults] = await Promise.all([
            invoke<{ active_vaults: Array<{ vault_id: string }> }>(
              "get_workspace_config", { localOnly: true },
            ),
            invoke<
              Array<{
                id: string;
                slug?: string | null;
                name?: string | null;
              }>
            >("list_vaults", { localOnly: true }),
          ]);
          const desiredActiveVaultId =
            workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
          const normalizedTargetSlug = normalizeVaultSlug(targetVaultSlug);
          const targetLocalVault = targetVaultSlug
            ? localVaults.find((vault) => {
                if (vault.id === targetVaultSlug) return true;
                return (
                  normalizeVaultSlug(vault.slug) === normalizedTargetSlug ||
                  normalizeVaultSlug(vault.name) === normalizedTargetSlug
                );
              }) ?? null
            : desiredActiveVaultId
              ? localVaults.find((vault) => vault.id === desiredActiveVaultId) ??
                null
              : null;

          // Do not guess when the profile has no persisted local selection or
          // when a deep link targets a workspace that has not been imported.
          // The cloud-backed path below can resolve those cold-start cases.
          if (!targetLocalVault) return false;

          if (targetLocalVault.id !== desiredActiveVaultId) {
            await invoke("set_active_vaults", {
              activeVaults: [
                {
                  vault_id: targetLocalVault.id,
                  enabled_for_chat: true,
                  enabled_for_recommendations: true,
                  priority: 1,
                },
              ],
            });
          }

          setActiveVaultSlug(
            normalizeVaultSlug(targetLocalVault.slug) ||
              normalizeVaultSlug(targetLocalVault.name) ||
              null,
          );
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(true);
          setIsWorkspaceSetupRequired(false);
          setShowCreateWorkspaceSplash(false);
          return true;
        }

        // IMPORTANT: workspace/vault storage is partially machine-shared. When the user changes,
        // we must scope any active/local vault selection to the *current* cloud identity.
        let cloudVaults: CloudVaultInfo[] | null = null;
        try {
          cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");
        } catch (cloudErr) {
          console.debug("list_cloud_vaults failed (continuing):", cloudErr);
        }

        const targetVaultSlug = isReservedTopLevelPathSegment(
          preferredVaultSlug,
        )
          ? null
          : preferredVaultSlug;

        const workspaceConfig = await invoke<{
          active_vaults: Array<{ vault_id: string }>;
        }>("get_workspace_config");

        const desiredActiveVaultId =
          workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
        const localVaults = await invoke<
          Array<{
            id: string;
            slug?: string | null;
            name?: string | null;
          }>
        >("list_vaults").catch(() => []);
        const localVaultIds = new Set(localVaults.map((vault) => vault.id));

        if (cloudVaults === null) {
          if (targetVaultSlug) {
            const normalizedTargetSlug = normalizeVaultSlug(targetVaultSlug);
            const matchedLocalVault = localVaults.find((vault) => {
              if (vault.id === targetVaultSlug) return true;
              const localSlug = normalizeVaultSlug(vault.slug);
              if (localSlug && localSlug === normalizedTargetSlug) return true;
              const localNameSlug = normalizeVaultSlug(vault.name);
              return Boolean(
                localNameSlug && localNameSlug === normalizedTargetSlug,
              );
            });

            if (matchedLocalVault) {
              await invoke("set_active_vaults", {
                activeVaults: [
                  {
                    vault_id: matchedLocalVault.id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ],
              });

              setWorkspaceAccessError(null);
              setHasJoinedWorkspaceVault(true);
              setIsWorkspaceSetupRequired(false);
              setShowCreateWorkspaceSplash(false);
              return true;
            }
          }

          const desiredActiveLocal = desiredActiveVaultId
            ? (localVaults.find((vault) => vault.id === desiredActiveVaultId) ??
              null)
            : null;
          const fallbackLocalVault =
            desiredActiveLocal ?? localVaults[0] ?? null;

          if (fallbackLocalVault) {
            if (fallbackLocalVault.id !== desiredActiveVaultId) {
              await invoke("set_active_vaults", {
                activeVaults: [
                  {
                    vault_id: fallbackLocalVault.id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ],
              });
            }

            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(true);
            setIsWorkspaceSetupRequired(false);
            setShowCreateWorkspaceSplash(false);
            return true;
          }

          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(false);
          setIsWorkspaceSetupRequired(true);
          setShowCreateWorkspaceSplash(true);
          return false;
        }

        if (cloudVaults && cloudVaults.length === 0) {
          if (targetVaultSlug) {
            // Cloud registration can lag immediately after workspace creation.
            // If the route matches a local vault, keep that workspace active.
            const normalizedTargetSlug = normalizeVaultSlug(targetVaultSlug);
            const matchedLocalVault = localVaults.find((vault) => {
              if (vault.id === targetVaultSlug) return true;
              const localSlug = normalizeVaultSlug(vault.slug);
              if (localSlug && localSlug === normalizedTargetSlug) return true;
              const localNameSlug = normalizeVaultSlug(vault.name);
              return Boolean(
                localNameSlug && localNameSlug === normalizedTargetSlug,
              );
            });

            if (matchedLocalVault) {
              await invoke("set_active_vaults", {
                activeVaults: [
                  {
                    vault_id: matchedLocalVault.id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ],
              });

              setWorkspaceAccessError(null);
              setHasJoinedWorkspaceVault(true);
              setIsWorkspaceSetupRequired(false);
              setShowCreateWorkspaceSplash(false);
              return true;
            }

            if (desiredActiveVaultId) {
              const desiredVault = await invoke<{
                id: string;
                slug?: string | null;
                name?: string | null;
              }>("get_vault", { vaultId: desiredActiveVaultId }).catch(
                () => null,
              );
              const desiredSlug = normalizeVaultSlug(desiredVault?.slug);
              const desiredNameSlug = normalizeVaultSlug(desiredVault?.name);
              if (
                desiredVault &&
                (desiredSlug === normalizedTargetSlug ||
                  desiredNameSlug === normalizedTargetSlug)
              ) {
                await invoke("set_active_vaults", {
                  activeVaults: [
                    {
                      vault_id: desiredVault.id,
                      enabled_for_chat: true,
                      enabled_for_recommendations: true,
                      priority: 1,
                    },
                  ],
                });

                setWorkspaceAccessError(null);
                setHasJoinedWorkspaceVault(true);
                setIsWorkspaceSetupRequired(false);
                setShowCreateWorkspaceSplash(false);
                return true;
              }
            }

            // A first-time visitor may be able to join by domain. Continue to
            // server-side resolution even when the workspace list is empty.
          } else {
            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(false);
            setIsWorkspaceSetupRequired(true);
            setShowCreateWorkspaceSplash(true);
            return false;
          }
        }

        const resolvedCloudVaults = cloudVaults;
        const allowedCloudVaultIds = new Set(
          resolvedCloudVaults.map((vault) => vault.vault_id),
        );

        // If URL targets a specific workspace slug, prefer that as active so all
        // session queries/filtering resolve against the same workspace.
        if (targetVaultSlug) {
          const normalizedRouteSlug = normalizeVaultSlug(targetVaultSlug);
          const routedVault = resolvedCloudVaults.find((vault) => {
            if (vault.vault_id === targetVaultSlug) return true;
            const vaultSlug = normalizeVaultSlug(vault.slug);
            return vaultSlug === normalizedRouteSlug;
          });

          if (routedVault) {
            await joinListedWorkspaceFromUrl(routedVault);
            // URL intent is explicit: if the user is associated to this workspace,
            // import it locally on-demand and activate it without extra prompts.
            if (!localVaultIds.has(routedVault.vault_id)) {
              await invoke("import_cloud_vault", {
                vaultId: routedVault.vault_id,
              });
            }

            if (routedVault.vault_id !== desiredActiveVaultId) {
              await invoke("set_active_vaults", {
                activeVaults: [
                  {
                    vault_id: routedVault.vault_id,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ],
              });
            }

            setShowCreateWorkspaceSplash(false);
            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(true);
            setIsWorkspaceSetupRequired(false);
            return true;
          }

          // Cloud registration can lag immediately after workspace creation; a vault
          // present locally (and set as desired-active) may not yet appear in
          // `list_cloud_vaults`. Accept the slug if it matches the desired-active
          // local vault's id/slug/name-slug before treating it as not-found.
          const localMatchedVault = localVaults.find((vault) => {
            if (vault.id === targetVaultSlug) return true;
            const localVaultSlug = normalizeVaultSlug(
              (vault as { slug?: string | null }).slug,
            );
            if (localVaultSlug && localVaultSlug === normalizedRouteSlug)
              return true;
            const localNameSlug = normalizeVaultSlug(
              (vault as { name?: string | null }).name,
            );
            return Boolean(
              localNameSlug && localNameSlug === normalizedRouteSlug,
            );
          });

          if (
            localMatchedVault &&
            localMatchedVault.id === desiredActiveVaultId
          ) {
            setShowCreateWorkspaceSplash(false);
            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(true);
            setIsWorkspaceSetupRequired(false);
            return true;
          }

          if (desiredActiveVaultId) {
            const desiredVault = await invoke<{
              id: string;
              slug?: string | null;
              name?: string | null;
            }>("get_vault", { vaultId: desiredActiveVaultId }).catch(
              () => null,
            );
            const desiredSlug = normalizeVaultSlug(desiredVault?.slug);
            const desiredNameSlug = normalizeVaultSlug(desiredVault?.name);
            if (
              desiredVault &&
              (desiredSlug === normalizedRouteSlug ||
                desiredNameSlug === normalizedRouteSlug)
            ) {
              setShowCreateWorkspaceSplash(false);
              setWorkspaceAccessError(null);
              setHasJoinedWorkspaceVault(true);
              setIsWorkspaceSetupRequired(false);
              return true;
            }
          }

          // URL specified a workspace, but it was not found in this user's cloud vaults.
          // Opening this URL can grant membership under this workspace’s domain rule.
          const resolution = await invoke<WorkspaceSlugResolution>(
            "resolve_cloud_vault_by_slug",
            { slug: targetVaultSlug, joinByDomain: !readAdminWorkspaceAccessSession() },
          ).catch(
            () => ({ status: "error", vault: null }) as WorkspaceSlugResolution,
          );

          if (resolution.status === "accessible" && resolution.vault) {
            const resolvedVaultId = resolution.vault.vault_id;
            if (!localVaultIds.has(resolvedVaultId)) {
              await invoke("import_cloud_vault", { vaultId: resolvedVaultId });
            }

            if (resolvedVaultId !== desiredActiveVaultId) {
              await invoke("set_active_vaults", {
                activeVaults: [
                  {
                    vault_id: resolvedVaultId,
                    enabled_for_chat: true,
                    enabled_for_recommendations: true,
                    priority: 1,
                  },
                ],
              });
            }

            setShowCreateWorkspaceSplash(false);
            setWorkspaceAccessError(null);
            setHasJoinedWorkspaceVault(true);
            setIsWorkspaceSetupRequired(false);
            return true;
          }

          setWorkspaceAccessError({
            kind:
              resolution.status === "not_found"
                ? "workspace-not-found"
                : "workspace-access-denied",
            workspaceTarget: targetVaultSlug,
          });
          setHasJoinedWorkspaceVault(false);
          setIsWorkspaceSetupRequired(false);
          setShowCreateWorkspaceSplash(false);
          return false;
        }

        if (requireExplicitChoice && resolvedCloudVaults.length > 0) {
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(false);
          setIsWorkspaceSetupRequired(true);
          setShowCreateWorkspaceSplash(true);
          return false;
        }

        const hasOrgVaults = resolvedCloudVaults.some(
          (vault) => vault.org_id !== null,
        );

        if (
          desiredActiveVaultId &&
          allowedCloudVaultIds.has(desiredActiveVaultId)
        ) {
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(true);
          setIsWorkspaceSetupRequired(false);
          return true;
        }

        if (hasOrgVaults) {
          // Never silently route org-associated users into another workspace.
          // Force explicit join/create choice during onboarding.
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(false);
          setIsWorkspaceSetupRequired(true);
          setShowCreateWorkspaceSplash(true);
          return false;
        }

        // If there are local vaults, only select one if it is visible to the current cloud user.
        const firstAllowedLocal = localVaults.find((vault) =>
          allowedCloudVaultIds.has(vault.id),
        );

        if (firstAllowedLocal) {
          await invoke("set_active_vaults", {
            activeVaults: [
              {
                vault_id: firstAllowedLocal.id,
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
              },
            ],
          });
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(true);
          setIsWorkspaceSetupRequired(false);
          return true;
        }

        const preferredPersonal =
          resolvedCloudVaults.find((vault) => vault.org_id === null) ?? null;

        if (preferredPersonal) {
          await invoke("import_cloud_vault", {
            vaultId: preferredPersonal.vault_id,
          });
          await invoke("set_active_vaults", {
            activeVaults: [
              {
                vault_id: preferredPersonal.vault_id,
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
              },
            ],
          });
          setWorkspaceAccessError(null);
          setHasJoinedWorkspaceVault(true);
          setIsWorkspaceSetupRequired(false);
          return true;
        }

        setWorkspaceAccessError(null);
        setHasJoinedWorkspaceVault(false);
        setIsWorkspaceSetupRequired(true);
        setShowCreateWorkspaceSplash(true);
        return false;
      } catch (error) {
        console.error("Failed to ensure active workspace vault:", error);
        const targetVaultSlug = isReservedTopLevelPathSegment(
          preferredVaultSlug,
        )
          ? null
          : preferredVaultSlug;

        if (targetVaultSlug) {
          const normalizedError = String(error).toLowerCase();
          const isAccountMissingError =
            normalizedError.includes("session user not found") ||
            normalizedError.includes("account does not exist") ||
            normalizedError.includes("user not found") ||
            normalizedError.includes('"not_found"');

          setWorkspaceAccessError({
            kind: isAccountMissingError
              ? "account-not-found"
              : "workspace-not-found",
            workspaceTarget: targetVaultSlug,
          });
          setHasJoinedWorkspaceVault(false);
          setIsWorkspaceSetupRequired(false);
          setShowCreateWorkspaceSplash(false);
          return false;
        }

        setWorkspaceAccessError(null);
        setHasJoinedWorkspaceVault(false);
        setIsWorkspaceSetupRequired(true);
        setShowCreateWorkspaceSplash(true);
        return false;
      }
    },
    [],
  );

  useEffect(() => {
    showLoginPromptRef.current = showLoginPrompt;
  }, [showLoginPrompt]);
  const [showMainPanel, setShowMainPanel] = useState(() => {
    const saved = localStorage.getItem("showMainPanel");
    return saved !== "false"; // Default to true
  });
  const layoutRef = useRef<NewLayoutHandle>(null);
  const [showPinnedDropdown, setShowPinnedDropdown] = useState(false);
  const [activeVaultSlug, setActiveVaultSlug] = useState<string | null>(() =>
    readOptimisticBrowserVaultSlug(),
  );
  const browserSyncBootstrapRef = useRef<{ key: string; ready: Promise<void> } | null>(null);
  const startBrowserWorkspaceSync = useCallback((email: string) => {
    const key = JSON.stringify([email, readOptimisticBrowserWorkspaceVaultId()]);
    const current = browserSyncBootstrapRef.current;
    if (current?.key === key) return current.ready;

    const ready = invoke<void>("trigger_sync").catch((error) => {
      console.warn("[SYNC] Browser sync bootstrap failed:", error);
      if (browserSyncBootstrapRef.current?.ready === ready) {
        browserSyncBootstrapRef.current = null;
      }
    });
    browserSyncBootstrapRef.current = { key, ready };
    return ready;
  }, []);

  const resolveActiveVaultSlug = useCallback(async (): Promise<
    string | null
  > => {
    try {
      const [workspaceConfig, localVaults, cloudVaults] = await Promise.all([
        invoke<{ active_vaults: Array<{ vault_id: string }> }>(
          "get_workspace_config",
        ),
        invoke<LocalVaultInfo[]>("list_vaults").catch(() => []),
        invoke<CloudVaultInfo[]>("list_cloud_vaults").catch(() => []),
      ]);

      const activeVaultId =
        workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

      // Local-first fallback: if cloud vault metadata is unavailable, resolve
      // routing from local workspace state so the shell can still render.
      if (cloudVaults.length === 0) {
        const activeLocalVault =
          (activeVaultId
            ? localVaults.find((vault) => vault.id === activeVaultId)
            : null) ??
          localVaults[0] ??
          null;

        return (
          normalizeVaultSlug(activeLocalVault?.slug) ||
          normalizeVaultSlug(activeLocalVault?.name) ||
          null
        );
      }

      // Only consider vaults that belong to the current cloud identity to
      // prevent stale workspace config from routing into another user's vault.
      const allowedCloudVaultIds = new Set(cloudVaults.map((v) => v.vault_id));
      const activeIsAllowed =
        activeVaultId !== null && allowedCloudVaultIds.has(activeVaultId);
      const activeLocalVault =
        (activeIsAllowed
          ? localVaults.find((vault) => vault.id === activeVaultId)
          : null) ??
        localVaults.find((v) => allowedCloudVaultIds.has(v.id)) ??
        null;
      const activeCloudVault =
        (activeIsAllowed
          ? cloudVaults.find((vault) => vault.vault_id === activeVaultId)
          : null) ??
        cloudVaults[0] ??
        null;

      return (
        normalizeVaultSlug(activeLocalVault?.slug) ||
        normalizeVaultSlug(activeCloudVault?.slug) ||
        normalizeVaultSlug(activeLocalVault?.name) ||
        normalizeVaultSlug(activeCloudVault?.name) ||
        null
      );
    } catch (error) {
      console.warn("[routing] unable to resolve active vault slug", error);
      return null;
    }
  }, []);

  // Resolve active vault slug from cloud vaults once the boot flow has confirmed
  // a workspace for the current user.  Running before ensureActiveWorkspaceVault
  // completes could pick a stale vault from the previous profile.
  useEffect(() => {
    if (activeVaultSlug) return;
    if (!hasJoinedWorkspaceVault) return;
    void resolveActiveVaultSlug().then((slug) => {
      if (slug) {
        setActiveVaultSlug(slug);
      }
    });
  }, [activeVaultSlug, hasJoinedWorkspaceVault, resolveActiveVaultSlug]);

  useEffect(() => {
    if (typeof window === "undefined" || isDesktop()) return;

    if (!hasJoinedWorkspaceVault || !activeVaultSlug) {
      window.localStorage.removeItem(
        BROWSER_LAST_ACTIVE_VAULT_SLUG_STORAGE_KEY,
      );
      return;
    }

    window.localStorage.setItem(
      BROWSER_LAST_ACTIVE_VAULT_SLUG_STORAGE_KEY,
      activeVaultSlug,
    );
  }, [activeVaultSlug, hasJoinedWorkspaceVault]);

  // Refresh slug when workspace changes
  useEffect(() => {
    const unlisten = listen<WorkspaceVaultChangedEventPayload>(
      "workspace-vault-changed",
      (event) => {
        const emittedSlug = normalizeVaultSlug(
          event.payload?.active_vault_slug,
        );
        if (emittedSlug) {
          setActiveVaultSlug(emittedSlug);
          return;
        }

        void resolveActiveVaultSlug().then((slug) => {
          if (slug) {
            setActiveVaultSlug(slug);
          }
        });
      },
    );
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [resolveActiveVaultSlug]);

  useEffect(() => {
    if (isDesktop() || !hasResolvedInitialAuth) return;
    if (!userInfo || !hasJoinedWorkspaceVault) {
      browserSyncBootstrapRef.current = null;
      return;
    }

    void startBrowserWorkspaceSync(userInfo.email);
  }, [
    activeVaultSlug,
    hasJoinedWorkspaceVault,
    hasResolvedInitialAuth,
    startBrowserWorkspaceSync,
    userInfo,
  ]);

  useEffect(() => {
    if (isDesktop()) return;
    const onSyncData = (event: Event) => {
      if ((event as CustomEvent<{ reason?: string }>).detail?.reason !== "full-sync") return;
      setHasBootstrappedAccountsCache(true);
      setHasBootstrappedSessionsCache(true);
    };
    window.addEventListener("ida:sync-data-changed", onSyncData);
    return () => window.removeEventListener("ida:sync-data-changed", onSyncData);
  }, []);

  const [previousNavSection, setPreviousNavSection] =
    useState<NavSection>("sessions");
  const [createAccountRequest, setCreateAccountRequest] = useState(0);
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("profile");
  const [lastOpenedSettingsSection, setLastOpenedSettingsSection] =
    useState<SettingsSection>("profile");

  // Doc Chat thread state
  const chat = useChatThreads();
  const {
    chatThreads,
    setChatThreads,
    activeChatThreadId,
    setActiveChatThreadId,
    chatContext,
    setChatContext,
    loadChatThreads,
    clearChat,
  } = chat;

  // Talk Tracks state
  const talkTracksManager = useTalkTracksManager(
    isAuthenticated,
    hasJoinedWorkspaceVault,
  );
  const {
    talkTracks,
    setTalkTracks,
    activeTalkTrackId,
    setActiveTalkTrackId,
    loadTalkTracks,
    clearTalkTracks,
  } = talkTracksManager;

  const navigate = useNavigate();
  const router = useRouter();
  const matchRoute = useMatchRoute();
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const lastAppliedRouteVaultSlugRef = useRef<string | null>(null);
  const accountViewReturnRoutes = useMemo(() => createAccountViewSessionMap(
    sessionStorage,
    "ida:account-view-return-routes:v1",
    value => typeof value === "string" ? normalizeAccountRouteSlug(value) || null : null,
  ), []);
  const lastAccountViewSlugByVaultRef = useRef(accountViewReturnRoutes);
  const navStackRef = useRef({
    currentIndex: 0,
    maxIndex: 0,
    lastPathname: "",
  });
  const routerLocation = useRouterState({
    select: (state) => ({
      searchStr: state.location.searchStr,
      fromProspects: state.location.state.fromProspects === true,
      href: state.location.href,
      key: state.location.state.__TSR_key,
      index: state.location.state.__TSR_index ?? 0,
      ready: state.location.state.__TSR_key === state.resolvedLocation?.state.__TSR_key &&
        state.location.href === state.resolvedLocation?.href,
    }),
  });
  const currentPathname = routerLocation.href;

  // Sources cache is now handled by TanStack Query in SourcesPanel
  const sessionManagerDepsRef = useRef<
    import("./hooks/useSessionManager").SessionManagerDeps
  >(null!);
  const sessionManager = useSessionManager(sessionManagerDepsRef);
  const {
    currentSessionId,
    setCurrentSessionId,
    currentSessionSlug: _currentSessionSlug,
    setCurrentSessionSlug,
    currentSessionCalendarEventId,
    setCurrentSessionCalendarEventId,
    currentSessionCalendarEventSummary,
    setCurrentSessionCalendarEventSummary,
    isSessionSwitching,
    setIsSessionSwitching,
    editingSessionTitle,
    setEditingSessionTitle,
    editingSessionTitleText,
    setEditingSessionTitleText,
    currentSessionIdRef,
    isSessionNoteLoading,
    currentSessionNote,
    handleSaveSessionTitle,
    handleCopySessionLink,
    handleSessionSwitch,
    refreshSession,
  } = sessionManager;
  useSessionTranscriptSync(
    currentSessionId,
    isCapturing,
    isSessionSwitching,
    setTranscriptTurns,
  );
  // Derive session title & account from the React Query cache (no separate state).
  const currentSessionTitle = getSessionTitleFromCache(currentSessionId);
  const { accountName: currentSessionAccountName } =
    getSessionAccountFromCache(currentSessionId);
  const currentSessionRecord = getSessionFromCache(currentSessionId);
  const [linkedSlot, setLinkedSlot] = useState<{
    eventId: string;
    start: string;
    end?: string | null;
  } | null>(null);
  const [isImportingGongTranscript, setIsImportingGongTranscript] =
    useState(false);
  const fallbackSlot = linkedSlot?.eventId === currentSessionCalendarEventId ? linkedSlot : null;
  const linkedMeetingTimeLabel = formatCalendarSlot(
    currentSessionRecord?.calendar_event_start ?? fallbackSlot?.start,
    currentSessionRecord?.calendar_event_end ?? fallbackSlot?.end,
  );
  const workspaceSwitchTimeoutRef = useRef<number | null>(null);
  const [currentAccountId, setCurrentAccountId] = useState<
    number | string | null
  >(null);
  const [accountSessionNavigationScope, setAccountSessionNavigationScope] =
    useState<AccountSessionNavigationScope | null>(null);
  const [
    sessionDetailNavigationAvailability,
    setSessionDetailNavigationAvailability,
  ] = useState({
    previous: false,
    next: false,
  });
  const [showLinkUpcomingCalendarModal, setShowLinkUpcomingCalendarModal] =
    useState(false);
  const [isLoadingUpcomingCalendarEvents, setIsLoadingUpcomingCalendarEvents] =
    useState(false);
  const [isLinkingUpcomingCalendarEvent, setIsLinkingUpcomingCalendarEvent] =
    useState(false);
  const [upcomingCalendarEvents, setUpcomingCalendarEvents] = useState<
    CalendarEvent[]
  >([]);
  const [showSessionCalendarMenu, setShowSessionCalendarMenu] = useState(false);
  const sessionCalendarMenuRef = useRef<HTMLDivElement | null>(null);
  const [sessionCalendarPopoverPosition, setSessionCalendarPopoverPosition] =
    useState<{
      top: number;
      left: number;
      maxHeight: number;
    } | null>(null);
  const [tasksAccountFilter, setTasksAccountFilter] = useState<string | null>(
    null,
  );
  const [viewingAccountNotesId, setViewingAccountNotesId] = useState<
    number | string | null
  >(null);
  const [isResolvingRouteSession, setIsResolvingRouteSession] = useState(false);
  const [isRouteSessionMissing, setIsRouteSessionMissing] = useState(false);
  const [isResolvingRouteEntity, setIsResolvingRouteEntity] = useState(false);
  const [routeEntityNotFound, setRouteEntityNotFound] = useState<{
    kind: "account" | "task" | "talk-track" | "chat-thread";
    identifier: string;
  } | null>(null);

  const { data: routingAccountSummaries = [] } = useAccountsListQuery();
  const createGlobalTaskMutation = useCreateAccountTaskMutation();
  const globalTaskModalAccounts = useMemo(
    () =>
      routingAccountSummaries
        .map((summary) => ({
          id: summary.account.id,
          name: summary.account.name,
          domain: summary.account.domain,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [routingAccountSummaries],
  );
  const { data: allVaults = [] } = useVaultsListQuery();
  const previousAccountIdToSlugRef = useRef<ReadonlyMap<string, string>>(
    new Map(),
  );
  const legacyAccountAliasesRef = useRef<Map<string, EntityId>>(new Map());

  const canonicalAccountRouteLookup = useMemo(
    () =>
      buildCanonicalAccountRouteLookup(
        routingAccountSummaries as AccountSummary[],
      ),
    [routingAccountSummaries],
  );

  const accountRouteAliases = useMemo(() => {
    const aliases = reconcileLegacyAccountSlugAliases({
      previousIdToSlug: previousAccountIdToSlugRef.current,
      nextLookup: canonicalAccountRouteLookup,
      previousAliases: legacyAccountAliasesRef.current,
    });

    previousAccountIdToSlugRef.current = canonicalAccountRouteLookup.idToSlug;
    legacyAccountAliasesRef.current = aliases;

    return aliases;
  }, [canonicalAccountRouteLookup]);

  const accountRouteLookup = useMemo(() => {
    return mergeAccountRouteLookup(
      canonicalAccountRouteLookup,
      accountRouteAliases,
    );
  }, [canonicalAccountRouteLookup, accountRouteAliases]);

  const resolveAccountRouteParam = useCallback(
    (accountIdentifier: number | string | null): string | null => {
      return buildAccountRouteParam(accountIdentifier, accountRouteLookup);
    },
    [accountRouteLookup],
  );

  const resolveAccountIdentifierFromRouteParam = useCallback(
    (routeParam: string | null): number | string | null => {
      return resolveAccountIdentifierFromRouteValue(
        routeParam,
        canonicalAccountRouteLookup,
        accountRouteAliases,
      );
    },
    [accountRouteAliases, canonicalAccountRouteLookup],
  );

  const routeVault = matchRoute({ to: "/$vaultSlug", fuzzy: true });
  const routeLogin = matchRoute({ to: "/login" });
  const routeSubscriptionSuccess = matchRoute({
    to: "/subscription/success",
  });
  const routeSubscriptionCanceled = matchRoute({
    to: "/subscription/canceled",
  });
  const routeWorkspaceSetup = matchRoute({ to: "/setup/workspace" });
  const routeWorkspaceSetupNew = matchRoute({
    to: "/setup/workspace/new",
  });
  const routeWorkspaceSetupProfile = matchRoute({ to: "/setup/profile" });
  const routeHome = matchRoute({ to: "/$vaultSlug/home" });
  const routeSession = matchRoute({ to: "/$vaultSlug/sessions/$sessionId" });
  const routeProspects = matchRoute({ to: "/$vaultSlug/prospects" });
  const routeAccounts = matchRoute({ to: "/$vaultSlug/accounts" });
  const routeAccountView = matchRoute({
    to: "/$vaultSlug/accounts/views/$accountViewSlug",
  });
  const routeAccountDetail = matchRoute({
    to: "/$vaultSlug/accounts/$accountSlug",
  });
  const routeAccountNotes = matchRoute({
    to: "/$vaultSlug/accounts/$accountSlug/notes",
  });
  const routeTasks = matchRoute({ to: "/$vaultSlug/tasks" });
  const routeTaskDetail = matchRoute({ to: "/$vaultSlug/tasks/$taskId" });
  const routeSources = matchRoute({ to: "/$vaultSlug/sources" });
  const routeChat = matchRoute({ to: "/$vaultSlug/chat" });
  const routeChatThread = matchRoute({ to: "/$vaultSlug/chat/$threadId" });
  const routeTalkTracks = matchRoute({ to: "/$vaultSlug/talk-tracks" });
  const routeTalkTrackDetail = matchRoute({
    to: "/$vaultSlug/talk-tracks/$talkTrackId",
  });
  const routeSettings = matchRoute({
    to: "/$vaultSlug/settings/$settingsSection",
  });
  const routeAnalytics = matchRoute({ to: "/$vaultSlug/analytics" });
  const routePlaceholder = matchRoute({ to: "/$vaultSlug/placeholder" });
  const routeAdmin = matchRoute({ to: "/$vaultSlug/admin" });

  const routeVaultSlug = routeVault ? routeVault.vaultSlug : null;
  const browserPathname =
    typeof window !== "undefined" ? window.location.pathname : "";
  const directWorkspacePath = useMemo(
    () =>
      browserPathname ? readWorkspaceScopedPathInfo(browserPathname) : null,
    [browserPathname],
  );
  const directWorkspaceResourceParam = useMemo(() => {
    if (!browserPathname) return null;

    const parts = browserPathname.split("/").filter(Boolean);
    const vaultSlug = parts[0] ?? "";
    const section = parts[1] ?? null;
    const resourceParam = parts[2] ?? null;
    const childResource = parts[3] ?? null;

    if (
      !vaultSlug ||
      isReservedTopLevelPathSegment(vaultSlug) ||
      !section ||
      !resourceParam
    ) {
      return null;
    }

    return { section, resourceParam, childResource };
  }, [browserPathname]);
  const directWorkspaceNavSection = mapWorkspaceSectionToNavSection(
    directWorkspacePath?.section,
  );
  const normalizedRouteVaultSlug = normalizeVaultSlug(routeVaultSlug);
  const effectiveRouteVaultSlug =
    normalizedRouteVaultSlug &&
    !isReservedTopLevelPathSegment(normalizedRouteVaultSlug)
      ? normalizedRouteVaultSlug
      : (directWorkspacePath?.vaultSlug ?? null);
  const isLoginRouteActive = Boolean(routeLogin);
  const isSignupRouteActive = browserPathname === SIGNUP_ROUTE_PATH;
  const isAuthRouteActive = isLoginRouteActive || isSignupRouteActive;
  const isSubscriptionSuccessRouteActive = Boolean(
    routeSubscriptionSuccess,
  );
  const isSubscriptionCanceledRouteActive = Boolean(
    routeSubscriptionCanceled,
  );
  const isSubscriptionResultRouteActive =
    isSubscriptionSuccessRouteActive || isSubscriptionCanceledRouteActive;
  const checkoutSessionId = useMemo(() => {
    if (!isSubscriptionSuccessRouteActive) return null;
    return (
      new URLSearchParams(routerLocation.searchStr).get("session_id")?.trim() ||
      null
    );
  }, [isSubscriptionSuccessRouteActive, routerLocation.searchStr]);
  const isWorkspaceSetupJoinRoute = Boolean(routeWorkspaceSetup);
  const isWorkspaceSetupCreateRoute = Boolean(routeWorkspaceSetupNew);
  const isWorkspaceSetupProfileRoute = Boolean(routeWorkspaceSetupProfile);
  const isWorkspaceSetupRouteActive =
    isWorkspaceSetupJoinRoute ||
    isWorkspaceSetupCreateRoute ||
    isWorkspaceSetupProfileRoute;
  const routeNavSection: NavSection = routeAdmin
    ? "admin"
    : routePlaceholder
      ? "placeholder"
      : routeAnalytics
        ? "analytics"
      : routeHome
        ? "home"
        : routeSettings
          ? "settings"
          : routeTalkTrackDetail || routeTalkTracks
            ? "talk-tracks"
            : routeChat || routeChatThread
              ? "chat"
              : routeSources
                ? "sources"
                : routeTasks || routeTaskDetail
                  ? "tasks"
                  : routeSession
                    ? "sessions"
                    : routeProspects
                      ? "prospects"
                      : routeAccounts || routeAccountView || routeAccountDetail || routeAccountNotes
                        ? "accounts"
                        : (directWorkspaceNavSection ?? "home");
  const directSessionRouteParam =
    directWorkspaceResourceParam?.section === "sessions"
      ? parseRouteSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const routeViewingSessionSlug = routeSession
    ? routeSession.sessionId
    : directSessionRouteParam;
  const directAccountResourceParam =
    directWorkspaceResourceParam?.section === "accounts" &&
    directWorkspaceResourceParam.resourceParam !== "views" &&
    directWorkspaceResourceParam.childResource !== "notes"
      ? parseRouteSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const directAccountNotesResourceParam =
    directWorkspaceResourceParam?.section === "accounts" &&
    directWorkspaceResourceParam.childResource === "notes"
      ? parseRouteSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const routeViewingAccountParam = routeAccountDetail
    ? parseRouteSegment(routeAccountDetail.accountSlug)
    : directAccountResourceParam;
  const routeAccountViewSlug = routeAccountView
    ? parseRouteSegment(routeAccountView.accountViewSlug)
    : null;

  useEffect(() => {
    if (!effectiveRouteVaultSlug) return;

    const normalizedViewSlug = normalizeAccountRouteSlug(routeAccountViewSlug);
    if (normalizedViewSlug) {
      lastAccountViewSlugByVaultRef.current.set(
        effectiveRouteVaultSlug,
        normalizedViewSlug,
      );
      return;
    }

    // The bare Accounts route represents an explicit return to Current list.
    // Account detail and notes routes should keep the originating saved view.
    if (routeAccounts) {
      lastAccountViewSlugByVaultRef.current.delete(effectiveRouteVaultSlug);
    }
  }, [effectiveRouteVaultSlug, routeAccountViewSlug, routeAccounts]);

  const routeViewingAccountNotesParam = routeAccountNotes
    ? parseRouteSegment(routeAccountNotes.accountSlug)
    : directAccountNotesResourceParam;
  const accountRouteParam = routeViewingAccountNotesParam ?? routeViewingAccountParam;
  const { data: mergedRouteTarget } = useQuery({
    queryKey: [...queryKeys.accounts.all, "merged-route", effectiveRouteVaultSlug, accountRouteParam],
    enabled: Boolean(accountRouteParam && effectiveRouteVaultSlug &&
      !canonicalAccountRouteLookup.normalizedIdToId.has(accountRouteParam) &&
      !accountRouteLookup.slugToId.has(normalizeAccountRouteSlug(accountRouteParam))),
    queryFn: () => invoke<string | null>("resolve_account_local_id", { accountId: accountRouteParam }),
  });
  const mergedRouteId = mergedRouteTarget && canonicalAccountRouteLookup.normalizedIdToId.get(mergedRouteTarget);
  const routeViewingAccountId = (routeViewingAccountParam && mergedRouteId) ||
    resolveAccountIdentifierFromRouteParam(routeViewingAccountParam);
  // viewingAccountId is derived directly from the URL (single source of truth).
  const viewingAccountId = routeViewingAccountId;
  const globalTaskModalInitialValue: TaskModalInitialValue = useMemo(
    () => ({
      // Keep the global shortcut contextual when invoked from an account detail page.
      accountId: viewingAccountId,
      title: "",
      details: "",
      dueDate: "",
      status: "todo",
      assignees: [],
    }),
    [viewingAccountId],
  );
  const routeViewingAccountNotesId = (routeViewingAccountNotesParam && mergedRouteId) ||
    resolveAccountIdentifierFromRouteParam(routeViewingAccountNotesParam);
  const routeCanonicalAccountId =
    routeViewingAccountNotesId ?? routeViewingAccountId;
  const routeCanonicalAccountParam =
    routeViewingAccountNotesParam ?? routeViewingAccountParam;
  const directTaskResourceId =
    directWorkspaceResourceParam?.section === "tasks"
      ? parseIdSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const routeViewingTaskId =
    (routeTaskDetail ? parseIdSegment(routeTaskDetail.taskId) : null) ??
    directTaskResourceId;
  const routeActiveTalkTrackId = routeTalkTrackDetail
    ? routeTalkTrackDetail.talkTrackId
    : directWorkspaceResourceParam?.section === "talk-tracks"
      ? parseRouteSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const routeActiveChatThreadId = routeChatThread
    ? parseIntegerSegment(routeChatThread.threadId)
    : directWorkspaceResourceParam?.section === "chat"
      ? parseIntegerSegment(directWorkspaceResourceParam.resourceParam)
      : null;
  const routeSettingsSection = routeSettings
    ? (routeSettings.settingsSection as SettingsSection)
    : ("profile" as SettingsSection);
  const renderedNavSection = routeNavSection;
  const isSessionsIndexRoute =
    renderedNavSection === "sessions" && routeViewingSessionSlug === null;
  const isSessionDetailRoute =
    renderedNavSection === "sessions" && routeViewingSessionSlug !== null;
  const [hasMountedSessionsIndex, setHasMountedSessionsIndex] = useState(
    isSessionsIndexRoute,
  );
  useEffect(() => {
    if (isSessionsIndexRoute) {
      setHasMountedSessionsIndex(true);
    }
  }, [isSessionsIndexRoute]);
  const renderedSettingsSection =
    renderedNavSection === "settings" ? routeSettingsSection : settingsSection;
  const renderedTalkTrackId =
    renderedNavSection === "talk-tracks"
      ? routeActiveTalkTrackId
      : activeTalkTrackId;
  const renderedChatThreadId =
    renderedNavSection === "chat"
      ? routeActiveChatThreadId
      : activeChatThreadId;
  const renderedAccountNotesId =
    renderedNavSection === "accounts"
      ? routeViewingAccountNotesId
      : viewingAccountNotesId;
  const { data: routeSessions = [], isFetching: isFetchingRouteSessions } =
    useQuery({
      queryKey: [
        ...queryKeys.sessions.list(),
        "route",
        effectiveRouteVaultSlug ?? "none",
      ],
      queryFn: () => invoke<SessionRouteRecord[]>("get_all_sessions", {}),
      enabled: hasResolvedInitialAuth && Boolean(effectiveRouteVaultSlug),
      staleTime: 30 * 1000,
      gcTime: 5 * 60 * 1000,
    });
  const sessionRouteParamLookupRef = useRef<Map<string, EntityId>>(new Map());
  useEffect(() => {
    sessionRouteParamLookupRef.current = new Map();
  }, [effectiveRouteVaultSlug]);
  useEffect(() => {
    if (routeSessions.length === 0) {
      return;
    }

    const next = new Map(sessionRouteParamLookupRef.current);
    for (const session of routeSessions) {
      const sessionId = session.id;
      const canonicalParam = getNormalizedSessionRouteParam(String(session.id));
      const slugParam = getNormalizedSessionRouteParam(session.slug ?? null);

      if (canonicalParam) {
        next.set(canonicalParam, sessionId);
      }
      if (slugParam) {
        next.set(slugParam, sessionId);
      }
    }
    sessionRouteParamLookupRef.current = next;
  }, [routeSessions]);
  const viewingSessionId = useMemo<NullableEntityId>(() => {
    const normalizedParam = getNormalizedSessionRouteParam(
      routeViewingSessionSlug,
    );
    if (!normalizedParam) return null;

    const resolvedFromSessions = resolveSessionFromRouteParam(
      routeSessions,
      normalizedParam,
    )?.id;
    if (resolvedFromSessions !== undefined) return resolvedFromSessions;

    const cachedResolved =
      sessionRouteParamLookupRef.current.get(normalizedParam);
    if (cachedResolved !== undefined) return cachedResolved;

    // Fast-path: parse canonical UUID or numeric IDs directly from the URL
    // so session detail and keyboard nav work before the sessions list loads.
    if (/^-?\d+$/.test(normalizedParam)) return parseIdSegment(normalizedParam);
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        normalizedParam,
      )
    ) {
      return normalizedParam;
    }
    return null;
  }, [routeSessions, routeViewingSessionSlug]);
  const headerSessionRecord = getSessionFromCache(
    viewingSessionId ?? currentSessionId,
  );
  const activeWorkspaceBadgeIdentity = useActiveWorkspaceBadgeIdentity(
    headerSessionRecord?.vault_id ?? currentSessionRecord?.vault_id ?? null,
  );
  const [isAddingHeaderSessionAccount, setIsAddingHeaderSessionAccount] =
    useState(false);
  const headerSessionAccountOptions = useMemo(() => {
    const sessionVaultId =
      headerSessionRecord?.vault_id ?? currentSessionRecord?.vault_id ?? null;
    return routingAccountSummaries
      .map((summary) => summary.account)
      .filter((account) => {
        if (!sessionVaultId || !account.vault_id) return true;
        return String(account.vault_id) === String(sessionVaultId);
      })
      .map((account) => ({
        id: account.id,
        name: account.name,
        domain: account.domain,
      }));
  }, [
    currentSessionRecord?.vault_id,
    headerSessionRecord?.vault_id,
    routingAccountSummaries,
  ]);
  const handleAddAccountToHeaderSession = useCallback(
    async (accountId: NullableEntityId) => {
      const sessionId = viewingSessionId ?? currentSessionId;
      if (sessionId === null || accountId === null) return;

      const account = headerSessionAccountOptions.find(
        (option) => String(option.id) === String(accountId),
      );
      if (!account) return;

      setIsAddingHeaderSessionAccount(true);
      try {
        await invoke("link_session_to_account", {
          sessionId,
          accountId,
        });

        queryClient.setQueriesData<Session[]>(
          { queryKey: queryKeys.sessions.all },
          (old) =>
            mapSessionsInCachedQueryData(old, (session) =>
              String(session.id) === String(sessionId)
                ? {
                    ...session,
                    account_id: account.id,
                    account_name: account.name,
                  }
                : session,
            ) as Session[],
        );

        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.accounts.sessions(accountId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.accounts.detail(accountId),
          }),
          queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() }),
        ]);

        window.dispatchEvent(new CustomEvent("session-updated"));
        toast.success("Account added to meeting");
      } catch (error) {
        console.error("Failed to add account to session:", error);
        toastError("Failed to add account to meeting");
      } finally {
        setIsAddingHeaderSessionAccount(false);
      }
    },
    [
      currentSessionId,
      headerSessionAccountOptions,
      viewingSessionId,
    ],
  );

  const [editingAccountFromOverview, setEditingAccountFromOverview] = useState<
    import("./types").Account | null
  >(null);
  const [showNewAccountModal, setShowNewAccountModal] = useState(false);

  const presenceViewId = useMemo(() => {
    switch (renderedNavSection) {
      case "sessions":
        return viewingSessionId
          ? `sessions:detail:${viewingSessionId}`
          : "sessions:list";
      case "prospects":
        return "prospects:list";
      case "accounts":
        if (routeAccountViewSlug)
          return `accounts:view:${routeAccountViewSlug}`;
        if (renderedAccountNotesId)
          return `accounts:notes:${renderedAccountNotesId}`;
        if (viewingAccountId) return `accounts:detail:${viewingAccountId}`;
        return "accounts:list";
      case "tasks":
        return routeViewingTaskId !== null
          ? `accounts:tasks:detail:${routeViewingTaskId}`
          : "accounts:tasks:list";
      case "sources":
        return "sources:list";
      case "chat":
        return null;
      case "talk-tracks":
        return renderedTalkTrackId
          ? `talk-tracks:detail:${renderedTalkTrackId}`
          : "talk-tracks:list";
      case "settings":
        return `settings:${renderedSettingsSection}`;
      case "analytics":
        return "analytics:overview";
      case "admin":
        return "admin:overview";
      default:
        return renderedNavSection;
    }
  }, [
    renderedNavSection,
    viewingSessionId,
    viewingAccountId,
    routeAccountViewSlug,
    renderedAccountNotesId,
    routeViewingTaskId,
    renderedTalkTrackId,
    renderedSettingsSection,
  ]);

  // ---------------------------------------------------------------------------
  // Dynamic document title (browser tab)
  // ---------------------------------------------------------------------------
  const activeVaultName = useMemo(() => {
    if (!activeVaultSlug) return null;
    const normalizedSlug = activeVaultSlug.toLowerCase();
    const match = allVaults.find((v) => {
      const vSlug = (v.slug ?? v.name ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return vSlug === normalizedSlug;
    });
    return match?.name ?? null;
  }, [activeVaultSlug, allVaults]);

  const activeWorkspaceVaultId = useMemo(() => {
    const workspaceSlug = effectiveRouteVaultSlug ?? activeVaultSlug;
    if (!workspaceSlug) return null;
    const normalizedSlug = workspaceSlug.toLowerCase();
    return (
      allVaults.find((vault) => {
        const candidate = (vault.slug ?? vault.name ?? "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "");
        return candidate === normalizedSlug;
      })?.id ?? null
    );
  }, [activeVaultSlug, allVaults, effectiveRouteVaultSlug]);
  const billingWorkspaceId = isSubscriptionResultRouteActive
    ? new URLSearchParams(routerLocation.searchStr).get("workspace_id")
    : activeWorkspaceVaultId;
  const billingKey = useMemo(
    () => ["subscription", userInfo?.email, billingWorkspaceId, effectiveRouteVaultSlug] as const,
    [userInfo?.email, billingWorkspaceId, effectiveRouteVaultSlug],
  );
  const {
    data: subscriptionStatus = null,
    isError: subscriptionLookupFailed,
  } = useQuery({
    queryKey: billingKey,
    queryFn: () => invoke<SubscriptionStatus>("get_subscription_status", {
      workspaceId: billingWorkspaceId,
    }),
    enabled: Boolean(
      hasResolvedInitialAuth && userInfo?.email && (!effectiveRouteVaultSlug || billingWorkspaceId),
    ),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 3,
  });
  const billingVisible = Boolean(
    subscriptionStatus && subscriptionStatus.status !== "sponsored" && !subscriptionLookupFailed,
  );
  const handleSubscriptionStatusChange = useCallback((status: SubscriptionStatus) => {
    queryClient.setQueryData(billingKey, status);
  }, [billingKey]);
  const handleSubscriptionConfirmed = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: billingKey });
  }, [billingKey]);
  useEffect(() => {
    setShowSubscriptionModal(false);
  }, [billingKey, setShowSubscriptionModal]);
  useEffect(() => {
    if (isSubscriptionResultRouteActive && (subscriptionStatus?.status === "sponsored" || subscriptionLookupFailed)) {
      void navigate({ to: "/", replace: true });
    }
  }, [isSubscriptionResultRouteActive, subscriptionStatus?.status, subscriptionLookupFailed, navigate]);

  // Pop the upgrade modal when the proxy returns 402 free_tier_required.
  // - Desktop: Tauri proxy layer emits `subscription:free-tier-required` (throttled to 10s).
  // - Webapp: anywhere a fetch sees 402 from /api/proxy/* it dispatches a CustomEvent on window.
  useEffect(() => {
    const onFreeTier = () => setShowSubscriptionModal(true);
    const unlistenPromise = listen(
      "subscription:free-tier-required",
      onFreeTier,
    );
    window.addEventListener("subscription:free-tier-required", onFreeTier);
    return () => {
      unlistenPromise.then((fn) => fn()).catch(() => {});
      window.removeEventListener("subscription:free-tier-required", onFreeTier);
    };
  }, [setShowSubscriptionModal]);

  const transcriptSpeakerVaultId = currentSessionRecord?.vault_id ?? activeWorkspaceVaultId;

  const {
    data: workspaceNavigationConfig,
    isFetchedAfterMount: isWorkspaceNavigationFetched,
    isError: isWorkspaceNavigationError,
  } = useQuery({
    queryKey: queryKeys.workspaceConfig.navigation(
      activeWorkspaceVaultId ?? "unresolved",
    ),
    queryFn: async (): Promise<WorkspaceNavigationConfig> => {
      if (!activeWorkspaceVaultId) {
        return normalizeWorkspaceNavigationConfig(null);
      }
      const response = await invoke<{ config: WorkspaceNavigationConfig }>(
        adminWorkspaceAccess && isSuperAdmin
          ? "get_admin_workspace_navigation"
          : "get_workspace_navigation_config",
        { workspaceId: activeWorkspaceVaultId },
      );
      const normalized = normalizeWorkspaceNavigationConfig(response.config);
      cacheWorkspaceNavigationConfig(activeWorkspaceVaultId, normalized);
      return normalized;
    },
    enabled: Boolean(activeWorkspaceVaultId && userInfo),
    initialData: () =>
      readCachedWorkspaceNavigationConfig(activeWorkspaceVaultId),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  const prospectsEnabled = workspaceNavigationConfig.enabled_tabs.includes("prospects");
  const companyFromProspects = routeCanonicalAccountParam !== null &&
    prospectsEnabled &&
    (routerLocation.fromProspects || !workspaceNavigationConfig.enabled_tabs.includes("accounts"));
  const navigationTab = companyFromProspects ? "prospects" : renderedNavSection;

  const workspaceTabTitle = useDocumentTitle({
    navSection: renderedNavSection,
    vaultName: activeVaultName,
    viewingSessionId,
    viewingAccountId,
    viewingAccountNotesId: renderedAccountNotesId,
    accountViewSlug: routeAccountViewSlug,
    viewingTaskId: routeViewingTaskId,
    activeTalkTrackId: renderedTalkTrackId,
    activeChatThreadId: renderedChatThreadId,
    settingsSection: renderedSettingsSection,
    accounts: routingAccountSummaries as AccountSummary[],
    talkTracks,
    chatThreads,
    isAuthenticated: !!userInfo,
  });

  const tabWorkspace = hasResolvedInitialAuth &&
    userInfo &&
    effectiveRouteVaultSlug &&
    !isAuthRouteActive &&
    !isWorkspaceSetupRouteActive &&
    !showProfileOnboardingSplash &&
    !showLoginPrompt &&
    !workspaceAccessError
    ? JSON.stringify([userInfo.email, effectiveRouteVaultSlug, Boolean(adminWorkspaceAccess)])
    : null;
  const readResolvedTabLocation = useCallback(() => router.state.resolvedLocation, [router]);
  const workspaceTabs = useDesktopTabs({
    workspace: tabWorkspace,
    href: currentPathname,
    locationKey: routerLocation.key,
    historyIndex: routerLocation.index,
    locationReady: routerLocation.ready,
    readResolvedLocation: readResolvedTabLocation,
    section: renderedNavSection,
    title: workspaceTabTitle,
    navigate: (href) => navigate({ href, replace: true }),
  });

  function openWorkspaceTab() {
    if (!workspaceTabs) return;

    const detailBySection: Partial<Record<WorkspaceNavTabId, boolean>> = {
      accounts: routeCanonicalAccountParam !== null,
      sessions: isSessionDetailRoute,
      tasks: routeViewingTaskId !== null,
      "talk-tracks": routeActiveTalkTrackId !== null,
      chat: routeActiveChatThreadId !== null,
    };
    const section = WORKSPACE_NAV_TAB_DEFINITIONS.find(
      ({ id }) => id === renderedNavSection,
    );

    if (section && detailBySection[section.id] && effectiveRouteVaultSlug) {
      const listLocation = router.buildLocation({
        to: `/$vaultSlug/${section.id}`,
        params: { vaultSlug: effectiveRouteVaultSlug },
      });
      workspaceTabs.newTab({
        href: listLocation.href,
        section: section.id,
        title: section.label,
      });
      return;
    }

    workspaceTabs.newTab();
  }

  const completeWorkspaceSwitchTransition = useCallback((delayMs = 0) => {
    if (workspaceSwitchTimeoutRef.current !== null) {
      clearTimeout(workspaceSwitchTimeoutRef.current);
      workspaceSwitchTimeoutRef.current = null;
    }

    workspaceSwitchTimeoutRef.current = window.setTimeout(() => {
      setIsSessionSwitching(false);
      workspaceSwitchTimeoutRef.current = null;
    }, delayMs);
  }, []);

  useEffect(() => {
    return () => {
      if (workspaceSwitchTimeoutRef.current !== null) {
        clearTimeout(workspaceSwitchTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleWorkspaceSwitchTransition = (event: Event) => {
      const customEvent = event as CustomEvent<WorkspaceSwitchTransitionDetail>;
      const detail = customEvent.detail;
      if (!detail) return;

      if (detail.phase === "start") {
        if (workspaceSwitchTimeoutRef.current !== null) {
          clearTimeout(workspaceSwitchTimeoutRef.current);
          workspaceSwitchTimeoutRef.current = null;
        }

        // Keep the app shell available while the destination's small local
        // page is primed. Workspace-scoped caches stay warm for fast switching
        // back; their keys prevent rows from crossing workspace boundaries.
        flushSync(() => {
          setIsSessionSwitching(true);
        });
        return;
      }

      completeWorkspaceSwitchTransition(0);
    };

    window.addEventListener(
      "workspace-switch-transition",
      handleWorkspaceSwitchTransition as EventListener,
    );

    return () => {
      window.removeEventListener(
        "workspace-switch-transition",
        handleWorkspaceSwitchTransition as EventListener,
      );
    };
  }, [completeWorkspaceSwitchTransition]);

  const goBack = useCallback(() => {
    if (workspaceTabs) workspaceTabs.go(-1);
    else router.history.back();
  }, [workspaceTabs, router]);

  const goForward = useCallback(() => {
    if (workspaceTabs) workspaceTabs.go(1);
    else router.history.forward();
  }, [workspaceTabs, router]);

  const resolveVaultSlugForRouting = useCallback(async (): Promise<
    string | null
  > => {
    const knownVaultSlug = effectiveRouteVaultSlug ?? activeVaultSlug;
    if (knownVaultSlug) return knownVaultSlug;

    const resolvedSlug = await resolveActiveVaultSlug();
    if (resolvedSlug) {
      setActiveVaultSlug(resolvedSlug);
      return resolvedSlug;
    }

    return null;
  }, [activeVaultSlug, effectiveRouteVaultSlug, resolveActiveVaultSlug]);

  const navigateToSessionRoute = useCallback(
    async (
      sessionId: EntityId | null = null,
      preferredRouteParam?: string | null,
    ) => {
      // The active slug is known during normal tab navigation. Use it directly
      // so opening Meetings does not wait for an otherwise unnecessary async
      // route-resolution turn.
      const vaultSlug =
        effectiveRouteVaultSlug ??
        activeVaultSlug ??
        (await resolveVaultSlugForRouting());
      if (!vaultSlug) return;

      if (sessionId === null) {
        await navigate({ to: "/$vaultSlug/sessions", params: { vaultSlug } });
        return;
      }

      let sessionRouteParam =
        parseRouteSegment(preferredRouteParam ?? undefined) ??
        getSessionRouteIdFromCache(sessionId);

      if (!sessionRouteParam) {
        try {
          const sessions =
            await invoke<SessionRouteRecord[]>("get_all_sessions");
          const matchedSession = sessions.find(
            (session) => String(session.id) === String(sessionId),
          );
          sessionRouteParam = matchedSession ? String(matchedSession.id) : null;
        } catch (error) {
          console.warn(
            "[routing] unable to resolve canonical session route uuid",
            error,
          );
        }
      }

      const finalSessionRouteParam = sessionRouteParam ?? String(sessionId);

      await navigate({
        to: "/$vaultSlug/sessions/$sessionId",
        params: { vaultSlug, sessionId: finalSessionRouteParam },
      });
    },
    [
      activeVaultSlug,
      effectiveRouteVaultSlug,
      navigate,
      resolveVaultSlugForRouting,
    ],
  );

  const applySessionNavigationHint = useCallback(
    (
      hint?: SessionNavigationHint | null,
      fallbackAccountId?: NullableEntityId,
    ) => {
      const scopedAccountId = hint?.accountId ?? fallbackAccountId ?? null;
      const orderedSessionIds = uniqueOrderedEntityIds(
        hint?.orderedSessionIds ?? [],
      );

      if (scopedAccountId !== null && scopedAccountId !== undefined) {
        setCurrentAccountId(scopedAccountId);
      }

      if (
        scopedAccountId !== null &&
        scopedAccountId !== undefined &&
        orderedSessionIds.length > 0
      ) {
        setAccountSessionNavigationScope({
          accountId: scopedAccountId,
          sessionIds: orderedSessionIds,
        });
        return;
      }

      setAccountSessionNavigationScope(null);
    },
    [],
  );

  const handleStartHomeSessionRecording = useCallback(
    async (session: Session) => {
      const sessionId = session.id;
      const routeParam =
        getSessionRouteIdFromCache(sessionId) ??
        session.slug ??
        String(sessionId);
      const shouldSwitchSession =
        currentSessionId === null ||
        String(currentSessionId) !== String(sessionId);

      try {
        setAccountSessionNavigationScope(null);

        if (shouldSwitchSession) {
          void handleSessionSwitch(sessionId, {
            title: session.title ?? session.calendar_event_summary ?? null,
            slug: session.slug ?? null,
          });
        }

        await navigateToSessionRoute(sessionId, routeParam);

        if (testMode) {
          toast.message("Meeting opened. Recording is disabled in test mode.");
          return;
        }

        if (isCapturing) {
          toast.message("Meeting opened. Recording is already running.");
          return;
        }

        await startCaptureForSession(sessionId);
        toast.success("Recording started");
      } catch (error) {
        console.error("Failed to start recording for session:", error);
        toastError("Failed to start recording");
      }
    },
    [
      currentSessionId,
      handleSessionSwitch,
      isCapturing,
      navigateToSessionRoute,
      startCaptureForSession,
      testMode,
    ],
  );

  const navigateToAccountRoute = useCallback(
    async (
      accountId: EntityId | null = null,
      options?: { notes?: boolean; fromProspects?: boolean },
    ) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      if (accountId === null) {
        if (options?.fromProspects) {
          await navigate({ to: "/$vaultSlug/prospects", params: { vaultSlug } });
          return;
        }
        const accountViewSlug = lastAccountViewSlugByVaultRef.current.get(vaultSlug);
        if (accountViewSlug) {
          await navigate({
            to: "/$vaultSlug/accounts/views/$accountViewSlug",
            params: { vaultSlug, accountViewSlug },
          });
        } else {
          await navigate({ to: "/$vaultSlug/accounts", params: { vaultSlug } });
        }
        return;
      }

      const accountSlug = resolveAccountRouteParam(accountId);
      if (!accountSlug) return;

      if (options?.notes) {
        await navigate({
          to: "/$vaultSlug/accounts/$accountSlug/notes",
          params: { vaultSlug, accountSlug },
          state: { fromProspects: options?.fromProspects },
        });
        return;
      }

      await navigate({
        to: "/$vaultSlug/accounts/$accountSlug",
        params: { vaultSlug, accountSlug },
        state: { fromProspects: options?.fromProspects },
      });
    },
    [navigate, resolveAccountRouteParam, resolveVaultSlugForRouting],
  );

  const navigateToAccountViewRoute = useCallback(
    async (viewSlug: string | null, options?: { replace?: boolean }) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      if (!viewSlug) {
        lastAccountViewSlugByVaultRef.current.delete(vaultSlug);
        await navigate({
          to: "/$vaultSlug/accounts",
          params: { vaultSlug },
          replace: options?.replace,
        });
        return;
      }

      const normalizedViewSlug = normalizeAccountRouteSlug(viewSlug);
      if (!normalizedViewSlug) return;
      lastAccountViewSlugByVaultRef.current.set(vaultSlug, normalizedViewSlug);
      await navigate({
        to: "/$vaultSlug/accounts/views/$accountViewSlug",
        params: { vaultSlug, accountViewSlug: normalizedViewSlug },
        replace: options?.replace,
      });
    },
    [navigate, resolveVaultSlugForRouting],
  );

  useEffect(() => {
    if (renderedNavSection !== "accounts") return;
    if (!effectiveRouteVaultSlug) return;
    if (!routeCanonicalAccountParam || routeCanonicalAccountId === null) return;

    const canonicalAccountParam = buildAccountRouteParam(
      routeCanonicalAccountId,
      canonicalAccountRouteLookup,
    );
    if (
      !canonicalAccountParam ||
      !accountRouteParamNeedsCanonicalReplace(
        routeCanonicalAccountParam,
        canonicalAccountParam,
      )
    ) {
      return;
    }

    if (routeViewingAccountNotesParam !== null) {
      void navigate({
        to: "/$vaultSlug/accounts/$accountSlug/notes",
        params: {
          vaultSlug: effectiveRouteVaultSlug,
          accountSlug: canonicalAccountParam,
        },
        replace: true,
        state: true,
        hash: true,
        search: true,
      });
      return;
    }

    void navigate({
      to: "/$vaultSlug/accounts/$accountSlug",
      params: {
        vaultSlug: effectiveRouteVaultSlug,
        accountSlug: canonicalAccountParam,
      },
      replace: true,
      state: true,
      hash: true,
      search: true,
    });
  }, [
    canonicalAccountRouteLookup,
    effectiveRouteVaultSlug,
    navigate,
    renderedNavSection,
    routeCanonicalAccountId,
    routeCanonicalAccountParam,
    routeViewingAccountNotesParam,
  ]);

  const handleTaskRouteChange = useCallback(
    async (taskId: EntityId | null = null) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) {
        console.warn("[routing] blocked task navigation without vault slug");
        return;
      }

      if (taskId === null) {
        await navigate({ to: "/$vaultSlug/tasks", params: { vaultSlug } });
        return;
      }

      await navigate({
        to: "/$vaultSlug/tasks/$taskId",
        params: { vaultSlug, taskId: String(taskId) },
      });
    },
    [navigate, resolveVaultSlugForRouting],
  );

  const navigateToChatRoute = useCallback(
    async (threadId: number | null = null) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      if (threadId === null) {
        await navigate({ to: "/$vaultSlug/chat", params: { vaultSlug } });
        return;
      }

      await navigate({
        to: "/$vaultSlug/chat/$threadId",
        params: { vaultSlug, threadId: String(threadId) },
      });
    },
    [navigate, resolveVaultSlugForRouting],
  );

  const navigateToTalkTrackRoute = useCallback(
    async (trackId: number | string | null = null) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      if (trackId === null) {
        await navigate({
          to: "/$vaultSlug/talk-tracks",
          params: { vaultSlug },
        });
        return;
      }

      await navigate({
        to: "/$vaultSlug/talk-tracks/$talkTrackId",
        params: { vaultSlug, talkTrackId: String(trackId) },
      });
    },
    [navigate, resolveVaultSlugForRouting],
  );

  const navigateToSectionRoute = useCallback(
    async (section: NavSection) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      switch (section) {
        case "home":
          await navigate({ to: "/$vaultSlug/home", params: { vaultSlug } });
          return;
        case "sessions":
          await navigateToSessionRoute(null);
          return;
        case "prospects":
          await navigate({
            to: "/$vaultSlug/prospects",
            params: { vaultSlug },
          });
          return;
        case "accounts":
          await navigateToAccountViewRoute(
            lastAccountViewSlugByVaultRef.current.get(vaultSlug) ?? null,
          );
          return;
        case "tasks":
          await handleTaskRouteChange(null);
          return;
        case "sources":
          await navigate({ to: "/$vaultSlug/sources", params: { vaultSlug } });
          return;
        case "chat":
          await navigateToChatRoute(null);
          return;
        case "talk-tracks":
          await navigateToTalkTrackRoute(null);
          return;
        case "settings":
          await navigate({
            to: "/$vaultSlug/settings/$settingsSection",
            params: { vaultSlug, settingsSection },
          });
          return;
        case "analytics":
          await navigate({
            to: "/$vaultSlug/analytics",
            params: { vaultSlug },
          });
          return;
        case "placeholder":
          await navigate({
            to: "/$vaultSlug/placeholder",
            params: { vaultSlug },
          });
          return;
        case "admin":
          await navigate({ to: "/$vaultSlug/admin", params: { vaultSlug } });
          return;
        default:
          return;
      }
    },
    [
      handleTaskRouteChange,
      navigate,
      navigateToAccountRoute,
      navigateToAccountViewRoute,
      navigateToChatRoute,
      navigateToSessionRoute,
      navigateToTalkTrackRoute,
      resolveVaultSlugForRouting,
      settingsSection,
    ],
  );

  useEffect(() => {
    if (!activeWorkspaceVaultId) return;
    if (!isWorkspaceNavigationFetched && !isWorkspaceNavigationError) return;
    if (!isWorkspaceNavTabId(navigationTab)) return;
    if (workspaceNavigationConfig.enabled_tabs.includes(navigationTab)) {
      return;
    }

    const fallback = workspaceNavigationConfig.enabled_tabs[0];
    if (fallback) {
      void navigateToSectionRoute(fallback);
    }
  }, [
    activeWorkspaceVaultId,
    isWorkspaceNavigationError,
    isWorkspaceNavigationFetched,
    navigateToSectionRoute,
    navigationTab,
    workspaceNavigationConfig.enabled_tabs,
  ]);

  const navigateToSettingsRoute = useCallback(
    async (section: SettingsSection) => {
      const vaultSlug = await resolveVaultSlugForRouting();
      if (!vaultSlug) return;

      await navigate({
        to: "/$vaultSlug/settings/$settingsSection",
        params: { vaultSlug, settingsSection: section },
      });
    },
    [navigate, resolveVaultSlugForRouting],
  );

  useEffect(() => {
    if (!hasResolvedInitialAuth) return;
    if (!userInfo && renderedNavSection === "settings") {
      void navigateToSessionRoute(null);
    }
  }, [
    hasResolvedInitialAuth,
    navigateToSessionRoute,
    renderedNavSection,
    userInfo,
  ]);

  useEffect(() => {
    const navState = navStackRef.current;
    const nextIndex = routerLocation.index;

    navState.lastPathname = currentPathname;
    navState.currentIndex = nextIndex;
    if (nextIndex > navState.maxIndex) {
      navState.maxIndex = nextIndex;
    }

    setCanGoBack(nextIndex > 0);
    setCanGoForward(nextIndex < navState.maxIndex);
  }, [currentPathname, routerLocation.index]);

  const rememberAuthRedirectTarget = useCallback((target: string | null) => {
    if (typeof window === "undefined") return;
    if (!target) {
      sessionStorage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(AUTH_REDIRECT_STORAGE_KEY, target);
  }, []);

  const resolvePostLoginRedirectTarget = useCallback((): string | null => {
    if (typeof window === "undefined") return null;

    const targetFromQuery = getLoginRedirectTargetFromSearch(
      window.location.search,
    );
    const targetFromStorage = normalizeLoginRedirectTarget(
      sessionStorage.getItem(AUTH_REDIRECT_STORAGE_KEY),
    );
    const resolvedTarget = targetFromQuery ?? targetFromStorage;

    sessionStorage.removeItem(AUTH_REDIRECT_STORAGE_KEY);

    // Skip redirect if we're already on the target path (e.g. server OAuth
    // already redirected to the deep link via return_to).
    if (resolvedTarget && resolvedTarget === window.location.pathname) {
      return null;
    }

    return resolvedTarget;
  }, []);

  const rememberWorkspaceSetupReturnTarget = useCallback(() => {
    if (typeof window === "undefined") return;
    const currentTarget = `${window.location.pathname}${window.location.search}`;
    if (currentTarget.startsWith("/setup/workspace")) return;
    sessionStorage.setItem(
      WORKSPACE_SETUP_RETURN_TO_STORAGE_KEY,
      currentTarget,
    );
  }, []);

  const restoreWorkspaceSetupReturnTarget = useCallback((): boolean => {
    if (typeof window === "undefined") return false;
    const nextTarget = sessionStorage.getItem(
      WORKSPACE_SETUP_RETURN_TO_STORAGE_KEY,
    );
    sessionStorage.removeItem(WORKSPACE_SETUP_RETURN_TO_STORAGE_KEY);

    if (!nextTarget || !nextTarget.startsWith("/")) {
      return false;
    }

    if (nextTarget.startsWith("/setup/workspace")) {
      return false;
    }

    window.location.assign(nextTarget);
    return true;
  }, []);

  useEffect(() => {
    if (!isWorkspaceSetupRouteActive) return;
    if (!showCreateWorkspaceSplash) return;
    setShowCreateWorkspaceSplash(false);
  }, [isWorkspaceSetupRouteActive, showCreateWorkspaceSplash]);

  useEffect(() => {
    if (!hasResolvedInitialAuth) return;
    if (isAuthRouteActive) return;
    if (isSubscriptionResultRouteActive) return;
    if (isWorkspaceSetupRouteActive) return;
    if (!isWorkspaceSetupRequired) return;

    rememberWorkspaceSetupReturnTarget();
    void navigate({ to: "/setup/workspace", replace: true });
  }, [
    hasResolvedInitialAuth,
    isAuthRouteActive,
    isSubscriptionResultRouteActive,
    isWorkspaceSetupRequired,
    isWorkspaceSetupRouteActive,
    navigate,
    rememberWorkspaceSetupReturnTarget,
  ]);

  useEffect(() => {
    if (!isAuthRouteActive) return;
    if (!userInfo) return;

    let cancelled = false;

    const redirectAuthenticatedLoginRoute = async () => {
      const postLoginRedirectTarget = resolvePostLoginRedirectTarget();
      if (
        postLoginRedirectTarget &&
        isSubscriptionResultPath(postLoginRedirectTarget)
      ) {
        setLoginPromptForceSuccess(false);
        setShowLoginPrompt(false);
        window.location.replace(postLoginRedirectTarget);
        return;
      }

      const hasWorkspace = await ensureActiveWorkspaceVault(
        effectiveRouteVaultSlug,
        {
          requireExplicitChoice: false,
        },
      );
      if (cancelled) {
        return;
      }

      // Navigate before hiding login prompt so the destination route is
      // rendered underneath before the LoginPrompt overlay unmounts –
      // this avoids a visible flash of the empty workspace shell.
      if (!hasWorkspace) {
        await navigate({ to: "/setup/workspace", replace: true });
        setLoginPromptForceSuccess(false);
        setShowLoginPrompt(false);
        return;
      }

      const vaultSlug = await resolveVaultSlugForRouting();
      if (cancelled) return;
      if (!vaultSlug) {
        await navigate({ to: "/setup/workspace", replace: true });
        return;
      }

      // Check for a pending deep link redirect (from query param or
      // sessionStorage) before falling back to the sessions list.
      const deepLinkTarget = postLoginRedirectTarget;
      const deepLinkAccountParam = getAccountRouteParamFromPath(deepLinkTarget);

      // Prime workspace config plus destination caches so deep links can render
      // against the route-selected vault immediately after OAuth returns.
      try {
        const workspaceConfig = await invoke<{
          active_vaults: Array<{ vault_id: string }>;
        }>("get_workspace_config");
        queryClient.setQueryData(
          queryKeys.workspaceConfig.all,
          workspaceConfig,
        );

        const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
        if (activeVaultId) {
          const freshSessions = await invoke<SessionRouteRecord[]>(
            "get_all_sessions",
            { includeShared: false },
          ).catch(() => [] as SessionRouteRecord[]);
          if (freshSessions.length > 0) {
            queryClient.setQueryData(
              [...queryKeys.sessions.list(), activeVaultId, "mineOnly"],
              freshSessions,
            );
            queryClient.setQueryData(
              [...queryKeys.sessions.list(), activeVaultId, "includeShared"],
              freshSessions,
            );
            queryClient.setQueryData(
              [...queryKeys.sessions.list(), "route", vaultSlug],
              freshSessions,
            );
          }

          let freshAccounts = await invoke<AccountSummary[]>(
            "get_all_accounts_with_stats",
          ).catch(() => [] as AccountSummary[]);
          let matchedAccount =
            deepLinkAccountParam === null
              ? null
              : (freshAccounts.find(
                  (entry) =>
                    accountMatchesRouteIdentifier(
                      entry.account,
                      deepLinkAccountParam,
                    ),
                )?.account ?? null);

          if (deepLinkAccountParam !== null && !matchedAccount) {
            try {
              await invoke("trigger_sync", { force: true });
              freshAccounts = await invoke<AccountSummary[]>(
                "get_all_accounts_with_stats",
              ).catch(() => freshAccounts);
              matchedAccount =
                freshAccounts.find(
                  (entry) =>
                    accountMatchesRouteIdentifier(
                      entry.account,
                      deepLinkAccountParam,
                    ),
                )?.account ?? null;
            } catch (error) {
              console.warn(
                "[AUTH-REDIRECT] Failed to sync account deep link data:",
                error,
              );
            }
          }

          if (freshAccounts.length > 0 || deepLinkAccountParam === null) {
            queryClient.setQueryData(
              [...queryKeys.accounts.list(), activeVaultId],
              freshAccounts,
            );
            setHasBootstrappedAccountsCache(true);
          } else {
            setHasBootstrappedAccountsCache(false);
          }

          if (deepLinkAccountParam !== null && matchedAccount) {
            seedAccountDetailQueryData({
              activeVaultId,
              accountDetailIdentifiers: buildAccountDetailIdentifiers(
                deepLinkAccountParam,
                matchedAccount,
              ),
              account: matchedAccount,
            });
          }
        }
      } catch (error) {
        console.warn("[AUTH-REDIRECT] Failed to prime caches:", error);
      }

      setHasBootstrappedSessionsCache(true);
      if (deepLinkTarget) {
        setLoginPromptForceSuccess(false);
        setShowLoginPrompt(false);
        // Full navigation so the target route initializes cleanly.
        window.location.replace(deepLinkTarget);
        return;
      }

      // Authenticated users should never stay on auth routes. Send them to the
      // last active workspace route.
      await navigate({
        to: "/$vaultSlug/sessions",
        params: { vaultSlug },
        replace: true,
      });
      setLoginPromptForceSuccess(false);
      setShowLoginPrompt(false);
    };

    void redirectAuthenticatedLoginRoute();

    return () => {
      cancelled = true;
    };
  }, [
    effectiveRouteVaultSlug,
    ensureActiveWorkspaceVault,
    isAuthRouteActive,
    navigate,
    resolveVaultSlugForRouting,
    userInfo,
  ]);

  useEffect(() => {
    if (isWorkspaceSetupRouteActive) return;
    if (isAuthRouteActive) return;
    if (routeVaultSlug) return;
    if (typeof window !== "undefined") {
      const path = window.location.pathname;
      // Never auto-redirect to sessions when the user is already on a
      // workspace-scoped route like `/vault/accounts` on hard refresh.
      if (hasWorkspaceScopedPath(path)) {
        return;
      }
      // Only apply the sessions fallback for root-like paths.
      const isRootLikePath = path === "/" || path === "";
      if (!isRootLikePath) {
        return;
      }
    }
    if (!activeVaultSlug) return;
    if (!hasJoinedWorkspaceVault) return;

    void navigate({
      to: "/$vaultSlug/sessions",
      params: { vaultSlug: activeVaultSlug },
      replace: true,
    });
  }, [
    activeVaultSlug,
    hasJoinedWorkspaceVault,
    isAuthRouteActive,
    isWorkspaceSetupRouteActive,
    navigate,
    routeVaultSlug,
  ]);

  useEffect(() => {
    if (!showLoginPrompt) return;
    if (userInfo) return;
    if (isAuthRouteActive) return;

    // Navigate to /login via the router to avoid a full page reload that
    // would re-trigger the splash screen and cause visible layout shift.
    // Carry the deep link in both the query param (so it flows through
    // server-side OAuth state) and sessionStorage (as a fallback).
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const redirectTarget = normalizeLoginRedirectTarget(currentPath);
    if (redirectTarget) {
      rememberAuthRedirectTarget(redirectTarget);
    }
    const loginSearch = redirectTarget
      ? `?${LOGIN_REDIRECT_QUERY_PARAM}=${encodeURIComponent(redirectTarget)}`
      : "";
    void navigate({ to: `/login${loginSearch}`, replace: true });
  }, [
    isAuthRouteActive,
    navigate,
    rememberAuthRedirectTarget,
    showLoginPrompt,
    userInfo,
  ]);

  useEffect(() => {
    if (isWorkspaceSetupRouteActive) return;

    // On hard refresh, the browser pathname can already be `/vault/section`
    // while TanStack Router has not yet resolved the route match. Avoid
    // hydrating local nav state from the fallback "sessions" route in that gap.
    if (directWorkspacePath && !routeVaultSlug) {
      return;
    }

    if (effectiveRouteVaultSlug) {
      if (effectiveRouteVaultSlug !== lastAppliedRouteVaultSlugRef.current) {
        setActiveVaultSlug(effectiveRouteVaultSlug);
        lastAppliedRouteVaultSlugRef.current = effectiveRouteVaultSlug;
      }
    } else {
      lastAppliedRouteVaultSlugRef.current = null;
    }

    setViewingAccountNotesId(routeViewingAccountNotesId);
    setActiveTalkTrackId(routeActiveTalkTrackId);
    setActiveChatThreadId(routeActiveChatThreadId);
    setSettingsSection(routeSettingsSection);
    if (routeNavSection === "settings") {
      setLastOpenedSettingsSection(routeSettingsSection);
    }

    if (!routeViewingSessionSlug) {
      setIsRouteSessionMissing(false);
      setIsResolvingRouteSession(false);
    } else {
      setIsResolvingRouteSession(isFetchingRouteSessions);
      setIsRouteSessionMissing(
        !isFetchingRouteSessions &&
          hasResolvedInitialAuth &&
          viewingSessionId === null,
      );
    }

  }, [
    hasResolvedInitialAuth,
    isFetchingRouteSessions,
    isWorkspaceSetupRouteActive,
    routeActiveChatThreadId,
    routeActiveTalkTrackId,
    routeNavSection,
    routeSettingsSection,
    effectiveRouteVaultSlug,
    directWorkspacePath,
    routeViewingAccountId,
    routeViewingAccountNotesId,
    routeViewingSessionSlug,
    routeViewingTaskId,
    viewingSessionId,
  ]);

  useEffect(() => {
    let cancelled = false;

    const verifyRouteEntity = async () => {
      if (!hasResolvedInitialAuth) return;

      setRouteEntityNotFound(null);

      if (routeNavSection === "accounts") {
        const target = routeViewingAccountNotesId ?? routeViewingAccountId;
        if (target === null) {
          setIsResolvingRouteEntity(false);
          return;
        }

        if (!hasBootstrappedAccountsCache) {
          setIsResolvingRouteEntity(false);
          return;
        }

        setIsResolvingRouteEntity(true);
        try {
          const accountExists = async () => {
            try {
              const account = await invoke<unknown>("get_account", {
                accountId: target,
              });
              return Boolean(account);
            } catch {
              return false;
            }
          };

          let exists = await accountExists();

          if (!exists) {
            try {
              await invoke("trigger_sync");
            } catch {
              // Best effort only.
            }
            exists = await accountExists();
          }

          if (!cancelled && !exists) {
            setRouteEntityNotFound({
              kind: "account",
              identifier: String(target),
            });
          }
        } catch {
          if (!cancelled) {
            setRouteEntityNotFound({
              kind: "account",
              identifier: String(target),
            });
          }
        } finally {
          if (!cancelled) setIsResolvingRouteEntity(false);
        }
        return;
      }

      if (routeNavSection === "tasks" && routeViewingTaskId !== null) {
        const target = String(routeViewingTaskId);
        setIsResolvingRouteEntity(true);
        try {
          const tasks = await invoke<Array<{ id: number | string }>>(
            "get_all_account_tasks",
          );
          const exists = tasks.some(
            (task) => normalizeId(task.id) === normalizeId(target),
          );
          if (!cancelled && !exists) {
            setRouteEntityNotFound({ kind: "task", identifier: target });
          }
        } catch {
          if (!cancelled) {
            setRouteEntityNotFound({ kind: "task", identifier: target });
          }
        } finally {
          if (!cancelled) setIsResolvingRouteEntity(false);
        }
        return;
      }

      if (
        routeNavSection === "talk-tracks" &&
        routeActiveTalkTrackId !== null
      ) {
        const target = String(routeActiveTalkTrackId);
        setIsResolvingRouteEntity(true);
        try {
          const tracks =
            await invoke<Array<{ id: number | string }>>("list_talk_tracks");
          const exists = tracks.some(
            (track) => normalizeId(track.id) === normalizeId(target),
          );
          if (!cancelled && !exists) {
            setRouteEntityNotFound({ kind: "talk-track", identifier: target });
          }
        } catch {
          if (!cancelled) {
            setRouteEntityNotFound({ kind: "talk-track", identifier: target });
          }
        } finally {
          if (!cancelled) setIsResolvingRouteEntity(false);
        }
        return;
      }

      if (routeNavSection === "chat" && routeActiveChatThreadId !== null) {
        const target = String(routeActiveChatThreadId);
        setIsResolvingRouteEntity(true);
        try {
          const thread = await invoke<unknown>("get_doc_chat_thread", {
            threadId: routeActiveChatThreadId,
          });
          if (!cancelled && !thread) {
            setRouteEntityNotFound({ kind: "chat-thread", identifier: target });
          }
        } catch {
          if (!cancelled) {
            setRouteEntityNotFound({ kind: "chat-thread", identifier: target });
          }
        } finally {
          if (!cancelled) setIsResolvingRouteEntity(false);
        }
        return;
      }

      setIsResolvingRouteEntity(false);
    };

    void verifyRouteEntity();

    return () => {
      cancelled = true;
    };
  }, [
    hasBootstrappedAccountsCache,
    hasResolvedInitialAuth,
    routeActiveChatThreadId,
    routeActiveTalkTrackId,
    routeNavSection,
    routeViewingAccountId,
    routeViewingAccountNotesId,
    routeViewingTaskId,
  ]);

  // Meeting notifications hook
  const { triggerTestNotification, triggerTestIndicator } =
    useMeetingNotifications(isCapturing);

  // Auto-updater hook
  const {
    status: updateStatus,
    checkForUpdates,
    updateInfo,
    progress: updateProgress,
    currentVersion,
    installUpdate,
    restartApp,
  } = useUpdater();
  const checkForUpdatesRef = useRef(checkForUpdates);
  const updateInfoRef = useRef(updateInfo);

  useEffect(() => {
    if (updateStatus !== "installed") return;
    void restartApp();
  }, [restartApp, updateStatus]);

  useEffect(() => {
    checkForUpdatesRef.current = checkForUpdates;
  }, [checkForUpdates]);

  useEffect(() => {
    updateInfoRef.current = updateInfo;
  }, [updateInfo]);

  const handleManualUpdateCheck = useCallback(async () => {
    const result = await checkForUpdates(false);

    if (result === null) {
      toast.error("Couldn't check for updates. Please try again later.");
      return;
    }

    if (result) {
      const nextVersion = updateInfoRef.current?.version;
      toast.success(
        nextVersion ? `Update available: v${nextVersion}` : "Update available",
      );
      return;
    }

    toast.message("Ida is up to date.");
  }, [checkForUpdates]);

  // Check for updates on app launch (after a short delay) — desktop only
  useEffect(() => {
    if (!isDesktop()) return;
    const timer = setTimeout(async () => {
      await checkForUpdates(true); // Silent check
    }, 5000); // Wait 5 seconds after launch

    return () => clearTimeout(timer);
  }, [checkForUpdates]);

  // Server-pushed "new release available" toast (via websocket). The server
  // broadcasts SyncMessage::UpdateAvailable as soon as a GitHub release is
  // published, which the Tauri client re-emits as the "update-available" event.
  useEffect(() => {
    if (!isDesktop()) return;
    const unlisten = listen<{
      version: string;
      notes: string | null;
      url: string | null;
    }>("update-available", (event) => {
      const { version } = event.payload;
      const toastId = toast.success(`Update available: v${version}`, {
        duration: Infinity,
        action: {
          label: "Update now",
          onClick: () => {
            toast.dismiss(toastId);
            // Silent check populates updateInfo and flips status to "available",
            // which surfaces the existing update modal flow with download progress.
            void checkForUpdatesRef.current(true);
          },
        },
      });
    });

    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    invoke<string>("get_app_version")
      .then((version) => setAppVersion(version))
      .catch((err) => console.error("Failed to get app version", err));
  }, []);

  // Reload when reconnecting to the internet to refresh auth status, account data, etc.
  useEffect(() => {
    const OFFLINE_TOAST_ID = "network-offline";
    let wasOffline = !navigator.onLine;

    const showOfflineToast = () => {
      toast.error("No network connection. Some features may be unavailable.", {
        id: OFFLINE_TOAST_ID,
        duration: Infinity,
      });
    };

    if (wasOffline) {
      showOfflineToast();
    }

    const handleOnline = () => {
      toast.dismiss(OFFLINE_TOAST_ID);
      if (wasOffline) {
        console.log("[NETWORK] Reconnected to internet, reloading app...");
        window.location.reload();
      }
    };

    const handleOffline = () => {
      wasOffline = true;
      console.log("[NETWORK] Lost internet connection");
      showOfflineToast();
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    if (
      renderedNavSection === "settings" &&
      renderedSettingsSection === "system-prompt"
    ) {
      setEditedPrompt(systemPrompt);
    }
  }, [renderedNavSection, renderedSettingsSection, systemPrompt]);

  // Clear account notes view when leaving accounts section
  useEffect(() => {
    if (renderedNavSection !== "accounts" && viewingAccountNotesId !== null) {
      setViewingAccountNotesId(null);
    }
  }, [renderedNavSection, viewingAccountNotesId]);

  // Load chat threads when navigating to chat section
  useEffect(() => {
    if (renderedNavSection === "chat") {
      loadChatThreads();
    }
  }, [renderedNavSection, loadChatThreads]);

  // Remember the last explicitly opened research thread per workspace so the
  // primary Research nav item can return to it after visiting another section.
  useEffect(() => {
    if (
      routeNavSection !== "chat" ||
      routeActiveChatThreadId === null ||
      !effectiveRouteVaultSlug
    ) {
      return;
    }

    try {
      localStorage.setItem(
        `${LAST_OPENED_RESEARCH_THREAD_STORAGE_PREFIX}${effectiveRouteVaultSlug}`,
        String(routeActiveChatThreadId),
      );
    } catch {
      // Storage can be unavailable in restricted browser contexts.
    }
  }, [
    effectiveRouteVaultSlug,
    routeActiveChatThreadId,
    routeNavSection,
  ]);

  const openResearchFromNav = useCallback(async () => {
    setRouteEntityNotFound(null);

    let availableThreads = chatThreads;
    let validatedFreshThreads = false;
    try {
      availableThreads = await invoke<DocChatThread[]>("get_doc_chat_threads");
      validatedFreshThreads = true;
      setChatThreads(availableThreads);
    } catch (error) {
      console.warn(
        "Failed to refresh research threads before navigation:",
        error,
      );
    }

    let storedThreadId: number | null = null;
    const storageKey = effectiveRouteVaultSlug
      ? `${LAST_OPENED_RESEARCH_THREAD_STORAGE_PREFIX}${effectiveRouteVaultSlug}`
      : null;
    if (storageKey) {
      try {
        const storedValue = Number(localStorage.getItem(storageKey));
        if (Number.isSafeInteger(storedValue) && storedValue > 0) {
          storedThreadId = storedValue;
        }
      } catch {
        // Fall through to a new research chat.
      }
    }

    const preferredThreadId = routeActiveChatThreadId ?? storedThreadId;
    const preferredThreadExists =
      preferredThreadId !== null &&
      availableThreads.some((thread) => thread.id === preferredThreadId);
    const targetThreadId =
      preferredThreadExists ||
      (!validatedFreshThreads && preferredThreadId !== null)
        ? preferredThreadId
        : null;

    if (storageKey && preferredThreadId !== null && targetThreadId === null) {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // Ignore unavailable storage.
      }
    }

    setActiveChatThreadId(targetThreadId);
    await navigateToChatRoute(targetThreadId);
  }, [
    chatThreads,
    effectiveRouteVaultSlug,
    navigateToChatRoute,
    routeActiveChatThreadId,
    setActiveChatThreadId,
    setChatThreads,
  ]);

  // Re-load talk tracks when entering the section
  useEffect(() => {
    if (
      renderedNavSection === "talk-tracks" &&
      isAuthenticated &&
      hasJoinedWorkspaceVault
    ) {
      loadTalkTracks();
    }
  }, [hasJoinedWorkspaceVault, isAuthenticated, renderedNavSection, loadTalkTracks]);

  // Handle navigation - Sessions always opens the index.
  const handleNavigate = useCallback(
    (section: NavSection) => {
      if (
        isWorkspaceNavTabId(section) &&
        !workspaceNavigationConfig.enabled_tabs.includes(section)
      ) {
        return;
      }
      if (section === "sessions") {
        setIsResolvingRouteSession(false);
        setIsRouteSessionMissing(false);
        setCurrentAccountId(null);
        setRouteEntityNotFound(null);
        void navigateToSessionRoute(null);
        return;
      }

      if (section === "accounts") {
        setViewingAccountNotesId(null);
        setRouteEntityNotFound(null);
      }

      if (section === "tasks") {
        setRouteEntityNotFound(null);
      }

      if (section === "chat") {
        void openResearchFromNav();
        return;
      }

      if (section === "talk-tracks") {
        setRouteEntityNotFound(null);
      }

      void navigateToSectionRoute(section);
    },
    [
      navigateToSessionRoute,
      navigateToSectionRoute,
      openResearchFromNav,
      workspaceNavigationConfig.enabled_tabs,
    ],
  );

  // Animate indexing status count for smoother progress display
  useEffect(() => {
    // Parse "Uploading to cloud: X/Y chunks" pattern
    const match = indexingStatus.match(/^(.+?):\s*(\d+)\/(\d+)\s*(.*)$/);

    if (!match) {
      // Not a progress string, just use as-is
      setAnimatedIndexingStatus(indexingStatus);
      animatedCountRef.current = 0;
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      return;
    }

    const [, prefix, currentStr, totalStr, suffix] = match;
    const targetCount = parseInt(currentStr, 10);
    const total = parseInt(totalStr, 10);
    const startCount = animatedCountRef.current;

    // If going backwards or to 0, snap immediately
    if (targetCount <= startCount || targetCount === 0) {
      animatedCountRef.current = targetCount;
      setAnimatedIndexingStatus(
        `${prefix}: ${targetCount}/${total} ${suffix}`.trim(),
      );
      return;
    }

    // Animate from current to target over ~500ms
    const duration = 500;
    const startTime = performance.now();
    const countDiff = targetCount - startCount;

    const animate = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      // Ease out quad
      const eased = 1 - (1 - progress) * (1 - progress);
      const current = Math.round(startCount + countDiff * eased);

      animatedCountRef.current = current;
      setAnimatedIndexingStatus(
        `${prefix}: ${current}/${total} ${suffix}`.trim(),
      );

      if (progress < 1) {
        animationFrameRef.current = requestAnimationFrame(animate);
      } else {
        animatedCountRef.current = targetCount;
        setAnimatedIndexingStatus(
          `${prefix}: ${targetCount}/${total} ${suffix}`.trim(),
        );
      }
    };

    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    animationFrameRef.current = requestAnimationFrame(animate);

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [indexingStatus]);

  useEffect(() => {
    const hasProgress =
      indexingProgress &&
      indexingProgress.total > 0 &&
      indexingProgress.current > 0;
    const progressPercent = hasProgress
      ? Math.round((indexingProgress!.current / indexingProgress!.total) * 100)
      : null;
    const progressText = hasProgress
      ? `${indexingProgress!.current}/${indexingProgress!.total} • ${progressPercent}%`
      : undefined;

    const message = animatedIndexingStatus || indexingStatus;

    if (message || hasProgress) {
      const toastMessage = message || "Indexing...";
      toast.loading(toastMessage, {
        id: "indexing-status",
        duration: Infinity,
        description: progressText,
      });
      indexingToastIdRef.current = "indexing-status";
    } else if (indexingToastIdRef.current) {
      toast.dismiss(indexingToastIdRef.current);
      indexingToastIdRef.current = null;
    }
  }, [animatedIndexingStatus, indexingStatus, indexingProgress]);

  const addLog = (type: LogEntry["type"], message: string) => {
    const timestamp = new Date().toLocaleTimeString("en-US", { hour12: false });
    setLogs((prev) => [...prev.slice(-99), { timestamp, type, message }]); // Keep last 100 logs
  };

  // Wire pinned resources deps.
  pinnedResourcesDepsRef.current = {
    addLog,
    currentSessionId,
    navSection: renderedNavSection,
    viewingAccountId,
  };

  // Wire session manager deps now that all referenced values are declared.
  sessionManagerDepsRef.current = {
    setTranscriptTurns,
    setPinnedResources,
    setPartialTranscript,
    setPartialWords,
    setPartialSpeaker,
    partialTranscriptRef,
    partialSpeakerRef,
    lastSpeakerRef,
    setRecommendations,
    mapSessionRecommendations,
    addLog,
  };

  const resolveSessionNavigationIds = useCallback(async (): Promise<
    EntityId[]
  > => {
    if (renderedNavSection !== "sessions" || viewingSessionId === null) {
      return [];
    }

    const scopedSessionIds =
      accountSessionNavigationScope &&
      (currentAccountId === null ||
        currentAccountId === undefined ||
        entityIdsMatch(
          accountSessionNavigationScope.accountId,
          currentAccountId,
        ))
        ? accountSessionNavigationScope.sessionIds
        : null;

    if (
      scopedSessionIds &&
      scopedSessionIds.some((sessionId) =>
        entityIdsMatch(sessionId, viewingSessionId),
      )
    ) {
      return scopedSessionIds;
    }

    const searchQuery =
      localStorage.getItem(SESSIONS_SEARCH_QUERY_STORAGE_KEY) ?? "";
    const savedSort = localStorage.getItem(SESSIONS_SORT_OPTION_STORAGE_KEY);
    const savedFilter = localStorage.getItem(
      SESSIONS_FILTER_OPTION_STORAGE_KEY,
    );
    const savedTimeFilter = localStorage.getItem(
      SESSIONS_TIME_FILTER_STORAGE_KEY,
    );
    const includeShared =
      localStorage.getItem(SESSIONS_INCLUDE_SHARED_STORAGE_KEY) === "true";
    const sortOption: SessionSortOption = isSessionSortOption(savedSort)
      ? savedSort
      : "date-desc";
    const filterOption: SessionFilterOption = isSessionFilterOption(
      savedFilter,
    )
      ? savedFilter
      : "all";
    const timeFilter: SessionTimeFilterOption = isSessionTimeFilterOption(
      savedTimeFilter,
    )
      ? savedTimeFilter
      : "all";

    const allSessions = await invoke<Session[]>("get_all_sessions", {
      includeShared,
    });

    return getSessionNavigationIdsFromList({
      sessions: allSessions,
      currentAccountId,
      searchQuery,
      filterOption,
      timeFilter,
      sortOption,
    });
  }, [
    accountSessionNavigationScope,
    currentAccountId,
    renderedNavSection,
    viewingSessionId,
  ]);

  const navigateSessionByOffset = useCallback(
    async (offset: -1 | 1) => {
      if (
        renderedNavSection !== "sessions" ||
        viewingSessionId === null ||
        isSessionSwitching
      ) {
        return;
      }

      let sortedSessionIds: EntityId[] = [];
      try {
        sortedSessionIds = await resolveSessionNavigationIds();
      } catch (error) {
        console.error(
          "Failed to load sessions for keyboard navigation:",
          error,
        );
        return;
      }

      if (sortedSessionIds.length <= 1) {
        return;
      }

      const currentIndex = sortedSessionIds.findIndex((sessionId) =>
        entityIdsMatch(sessionId, viewingSessionId),
      );
      if (currentIndex === -1) {
        return;
      }

      const nextIndex = currentIndex + offset;
      if (nextIndex < 0 || nextIndex >= sortedSessionIds.length) {
        return;
      }

      const targetSessionId = sortedSessionIds[nextIndex];
      if (entityIdsMatch(targetSessionId, viewingSessionId)) {
        return;
      }

      if (entityIdsMatch(targetSessionId, currentSessionId)) {
        setIsSessionSwitching(false);
      } else {
        setIsSessionSwitching(true);
      }
      void navigateToSessionRoute(targetSessionId);
    },
    [
      currentSessionId,
      navigateToSessionRoute,
      resolveSessionNavigationIds,
      renderedNavSection,
      viewingSessionId,
      isSessionSwitching,
    ],
  );

  useEffect(() => {
    if (renderedNavSection !== "sessions" || viewingSessionId === null) {
      setSessionDetailNavigationAvailability({ previous: false, next: false });
      return;
    }

    let cancelled = false;

    const updateSessionDetailNavigationAvailability = async () => {
      try {
        const sessionIds = await resolveSessionNavigationIds();
        if (cancelled) return;

        const currentIndex = sessionIds.findIndex((sessionId) =>
          entityIdsMatch(sessionId, viewingSessionId),
        );

        setSessionDetailNavigationAvailability({
          previous: currentIndex > 0,
          next:
            currentIndex >= 0 && currentIndex < sessionIds.length - 1,
        });
      } catch (error) {
        if (cancelled) return;
        console.error(
          "Failed to load sessions for detail navigation controls:",
          error,
        );
        setSessionDetailNavigationAvailability({
          previous: false,
          next: false,
        });
      }
    };

    void updateSessionDetailNavigationAvailability();

    return () => {
      cancelled = true;
    };
  }, [renderedNavSection, resolveSessionNavigationIds, viewingSessionId]);

  useEffect(() => {
    if (renderedNavSection !== "sessions" || viewingSessionId === null) {
      return;
    }

    const handleDetailNavigationShortcuts = (event: KeyboardEvent) => {
      // Match task detail: Option+Shift+ArrowUp/ArrowDown moves between detail
      // records without stealing plain arrow-key caret movement.
      if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) {
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopImmediatePropagation();
        void navigateSessionByOffset(-1);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopImmediatePropagation();
        void navigateSessionByOffset(1);
      }
    };

    window.addEventListener("keydown", handleDetailNavigationShortcuts, true);
    return () => {
      window.removeEventListener(
        "keydown",
        handleDetailNavigationShortcuts,
        true,
      );
    };
  }, [navigateSessionByOffset, renderedNavSection, viewingSessionId]);

  // Handle account switching - reset session if it doesn't belong to the new account
  const handleAccountSwitch = async (accountId: NullableEntityId) => {
    setCurrentAccountId(accountId);
    setAccountSessionNavigationScope(null);

    // If switching to "all accounts" view (null), keep the current session
    if (accountId === null) {
      return;
    }

    // Get sessions for this account
    try {
      const accountSessions = await invoke<Array<{ id: EntityId }>>(
        "get_account_sessions",
        { accountId },
      );

      // Check if current session belongs to this account
      const currentSessionInAccount = accountSessions.some(
        (s) => s.id === currentSessionId,
      );

      if (currentSessionInAccount) {
        // Current session already belongs to this account, keep it
        return;
      }

      // Do not auto-open a session on account switch; stay on sessions index.
      void navigateToSessionRoute(null);
      setCurrentSessionId(null);
      setCurrentSessionSlug(null);
      setCurrentSessionCalendarEventId(null);
      setCurrentSessionCalendarEventSummary(null);
      setTranscriptTurns([]);
      setRecommendations([]);
      setPinnedResources([]);
      setPartialTranscript("");
      setPartialWords([]);
      setPartialSpeaker(null);
      partialTranscriptRef.current = "";
      partialSpeakerRef.current = null;
      lastSpeakerRef.current = null;
    } catch (error) {
      console.error("Failed to get account sessions:", error);
    }
  };

  // Handle session switching when viewingSessionId changes (e.g., from navigation)
  useEffect(() => {
    if (renderedNavSection !== "sessions" || viewingSessionId === null) {
      return;
    }

    if (
      currentSessionId !== null &&
      String(viewingSessionId) === String(currentSessionId)
    ) {
      setIsSessionSwitching(false);
      return;
    }

    handleSessionSwitch(viewingSessionId);
  }, [currentSessionId, handleSessionSwitch, renderedNavSection, viewingSessionId]);

  // If the user navigates away from a session detail (or between sessions),
  // drop any in-progress breadcrumb title editing to avoid flashing stale text.
  useEffect(() => {
    if (renderedNavSection !== "sessions" || viewingSessionId === null) {
      setEditingSessionTitle(false);
      setEditingSessionTitleText("");
      return;
    }

    // Switching between sessions: clear edit buffer immediately.
    setEditingSessionTitle(false);
    setEditingSessionTitleText("");
  }, [renderedNavSection, viewingSessionId]);

  // Persist devMode to localStorage
  useEffect(() => {
    localStorage.setItem("devMode", devMode.toString());
  }, [devMode]);

  // Save current session ID to localStorage whenever it changes
  useEffect(() => {
    if (currentSessionId === null) return;
    const email = userInfo?.email?.toLowerCase();
    if (!email) return;

    localStorage.setItem(
      `lastActiveSessionId:${email}`,
      currentSessionId.toString(),
    );
  }, [currentSessionId, userInfo?.email]);

  // Persist devMode to localStorage
  useEffect(() => {
    localStorage.setItem("devMode", devMode.toString());
  }, [devMode]);

  // Persist useDefaultCursor and apply to document
  useEffect(() => {
    localStorage.setItem("useDefaultCursor", useDefaultCursor.toString());
    document.documentElement.setAttribute(
      "data-default-cursor",
      useDefaultCursor.toString(),
    );
  }, [useDefaultCursor]);

  useEffect(() => {
    localStorage.setItem("assigneeAvatarStyle", assigneeAvatarStyle);
  }, [assigneeAvatarStyle]);

  // Persist panel visibility states to localStorage
  useEffect(() => {
    localStorage.setItem("showNotes", showNotes.toString());
  }, [showNotes]);

  useEffect(() => {
    localStorage.setItem("showTranscription", showTranscription.toString());
  }, [showTranscription]);

  useEffect(() => {
    localStorage.setItem("showMainPanel", showMainPanel.toString());
  }, [showMainPanel]);

  // Persist sidebar width to localStorage
  useEffect(() => {
    localStorage.setItem("sidebarWidth", sidebarWidth.toString());
  }, [sidebarWidth]);

  // Drag handlers for resizable divider
  const handleDividerMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || !workspaceRef.current) return;

      const workspaceRect = workspaceRef.current.getBoundingClientRect();
      const newWidth =
        ((e.clientX - workspaceRect.left) / workspaceRect.width) * 100;

      // Close panels when dragging past thresholds
      if (newWidth > 85) {
        // Close the recommendations panel
        setShowMainPanel(false);
        setSidebarWidth(80);
        isDraggingRef.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        return;
      }

      if (newWidth < 15) {
        // Close sidebar panels (Notes/Transcription)
        setShowNotes(false);
        setShowTranscription(false);
        setSidebarWidth(20);
        isDraggingRef.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        return;
      }

      // Clamp between 20% and 80%
      const clampedWidth = Math.min(80, Math.max(20, newWidth));
      setSidebarWidth(clampedWidth);
    };

    const handleMouseUp = () => {
      if (isDraggingRef.current) {
        isDraggingRef.current = false;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, []);
  // Listen for AssemblyAI cleanup events for logging
  useEffect(() => {
    let unlistenStart: (() => void) | null = null;
    let unlistenFinish: (() => void) | null = null;

    const setupListeners = async () => {
      unlistenStart = await listen("assemblyai-cleanup-started", () => {
        addLog("info", "Stopping transcription...");
      });
      unlistenFinish = await listen("assemblyai-cleanup-finished", () => {
        addLog("info", "Transcription stopped");
      });
    };

    setupListeners();

    return () => {
      if (unlistenStart) void Promise.resolve(unlistenStart()).catch(() => {});
      if (unlistenFinish)
        void Promise.resolve(unlistenFinish()).catch(() => {});
    };
  }, []);

  // Listen for "open-chat-with-context" events from NotesEditor
  useEffect(() => {
    const handleOpenChatWithContext = (event: Event) => {
      const customEvent = event as CustomEvent<{
        context: string;
        source: string;
      }>;
      if (customEvent.detail?.context) {
        setChatContext({
          text: customEvent.detail.context,
          source: customEvent.detail.source || "notes",
        });
        setActiveChatThreadId(null); // Start a new thread
        void navigateToChatRoute(null);
      }
    };

    window.addEventListener(
      "open-chat-with-context",
      handleOpenChatWithContext,
    );
    return () => {
      window.removeEventListener(
        "open-chat-with-context",
        handleOpenChatWithContext,
      );
    };
  }, [navigateToChatRoute, setActiveChatThreadId, setChatContext]);

  useEffect(() => {
    if (startupBootstrapStartedRef.current) {
      return;
    }
    startupBootstrapStartedRef.current = true;

    const logStartupFallbackOnce = (
      key: string,
      message: string,
      error?: unknown,
    ) => {
      if (startupFallbackLogKeysRef.current.has(key)) {
        return;
      }
      startupFallbackLogKeysRef.current.add(key);
      if (error) {
        console.info(message, error);
      } else {
        console.info(message);
      }
    };

    let stopWarmStartHeartbeat: (() => void) | null = null;
    const finishStartupSplash = () => {
      clearManualSplashMode();
      hideSplashScreenImmediately();

      // Begin warm-start heartbeat so subsequent refreshes skip the splash.
      stopWarmStartHeartbeat = startWarmStartupHeartbeat();

      // The timeout and offline paths can still open with cached data.
      const renderMark = isDesktop() ? "ida-first-data-render" : "ida-shell-ready";
      const measureName = isDesktop() ? "ida-bootstrap-to-data" : "ida-bootstrap-to-shell";
      performance.mark(renderMark);
      try {
        performance.measure(
          measureName,
          "ida-bootstrap-start",
          renderMark,
        );
        const entry = performance.getEntriesByName(measureName)[0];
        if (entry) {
          console.log(
            `[perf] ${measureName}: ${entry.duration.toFixed(1)}ms`,
          );
        }
      } catch {
        // ida-bootstrap-start may not exist if navigating within SPA
      }
    };

    let hasFinalizedStartup = false;
    let startupTimeoutId: number | null = null;
    let authRouteSuccessTimeoutId: number | null = null;
    const finalizeStartup = () => {
      if (hasFinalizedStartup) return;
      hasFinalizedStartup = true;
      if (startupTimeoutId !== null) {
        window.clearTimeout(startupTimeoutId);
        startupTimeoutId = null;
      }
      finishStartupSplash();
      setHasResolvedInitialAuth(true);
    };

    const isAuthStartupRoute = (): boolean => {
      if (typeof window === "undefined") return false;
      return isAuthPath(window.location.pathname);
    };

    if (isAuthStartupRoute()) {
      // Auth routes should render immediately without workspace bootstrap.
      setLoginPromptReason("required");
      setShowLoginPrompt(true);

      invoke<UserInfo | null>("get_user_info")
        .then((info) => {
          const hasAuthInFlightMarker = (() => {
            try {
              return sessionStorage.getItem(AUTH_IN_FLIGHT_STORAGE_KEY) === "1";
            } catch {
              return false;
            }
          })();
          if (hasAuthInFlightMarker) {
            try {
              sessionStorage.removeItem(AUTH_IN_FLIGHT_STORAGE_KEY);
            } catch {
              // ignore
            }
          }

          if (info) {
            setUserInfo(info);
            localStorage.setItem("hasEverLoggedIn", "true");

            if (hasAuthInFlightMarker) {
              setLoginPromptForceSuccess(true);
              authRouteSuccessTimeoutId = window.setTimeout(() => {
                setLoginPromptForceSuccess(false);
                setShowLoginPrompt(false);
                finalizeStartup();
              }, 900);
              return;
            }

            // Keep the auth route shell visible for already-authenticated users
            // until auth redirect logic routes them to workspace/setup.
            setLoginPromptForceSuccess(false);
            setShowLoginPrompt(true);
          } else {
            setLoginPromptForceSuccess(false);
            setLoginPromptReason("required");
            setShowLoginPrompt(true);
          }
          finalizeStartup();
        })
        .catch((err) => {
          console.error("Failed to load user info:", err);
          setLoginPromptForceSuccess(false);
          setLoginPromptReason("required");
          setShowLoginPrompt(true);
          finalizeStartup();
        });

      return () => {
        if (authRouteSuccessTimeoutId !== null) {
          window.clearTimeout(authRouteSuccessTimeoutId);
          authRouteSuccessTimeoutId = null;
        }
        if (startupTimeoutId !== null) {
          window.clearTimeout(startupTimeoutId);
          startupTimeoutId = null;
        }
      };
    }

    const waitForBrowserSyncSettled = async (
      timeoutMs: number = 5_000,
    ): Promise<boolean> => {
      if (isDesktop()) return true;

      try {
        const { syncEngine } = await import("./lib/syncEngine");
        if (syncEngine.getStatus() === "synced") {
          return true;
        }

        return await new Promise<boolean>((resolve) => {
          let settled = false;
          let unsubscribe: (() => void) | null = null;

          const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            if (unsubscribe) {
              unsubscribe();
              unsubscribe = null;
            }
            window.clearTimeout(timeoutId);
            resolve(value);
          };

          const timeoutId = window.setTimeout(() => {
            settle(false);
          }, timeoutMs);

          unsubscribe = syncEngine.onStatusChange((status) => {
            if (status === "synced") {
              settle(true);
            } else if (status === "error") {
              settle(false);
            }
          });
        });
      } catch (error) {
        console.warn("[STARTUP] Unable to observe browser sync status:", error);
        return false;
      }
    };

    const isBrowserSyncInFlight = async (): Promise<boolean> => {
      if (isDesktop()) return false;
      try {
        const { syncEngine } = await import("./lib/syncEngine");
        return syncEngine.getStatus() === "syncing";
      } catch {
        return false;
      }
    };

    let hasAttemptedBrowserLocalDbRepair = false;

    const ensureBrowserLocalDbReady = async (): Promise<boolean> => {
      if (isDesktop()) return true;

      const localdb = await import("./lib/sqlitedb");
      try {
        await localdb.ensureReady();
        return true;
      } catch (initialError) {
        console.warn(
          "[STARTUP] Browser SQLite ensureReady failed; attempting one-time local DB reset",
          initialError,
        );

        if (hasAttemptedBrowserLocalDbRepair) {
          return false;
        }
        hasAttemptedBrowserLocalDbRepair = true;

        try {
          await localdb.destroyDB();
          await localdb.ensureReady();
          console.warn(
            "[STARTUP] Browser SQLite local DB reset succeeded; continuing startup",
          );
          return true;
        } catch (repairError) {
          console.error(
            "[STARTUP] Browser SQLite local DB reset failed",
            repairError,
          );
          return false;
        }
      }
    };

    const getStartupActiveVaultId = async (): Promise<string | null> => {
      try {
        const workspaceConfig = await invoke<{
          active_vaults?: Array<{ vault_id?: string | null }>;
        }>("get_workspace_config", { localOnly: !isDesktop() });
        const vaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
        return typeof vaultId === "string" && vaultId.trim()
          ? vaultId.trim()
          : null;
      } catch {
        return null;
      }
    };

    const hasStartupLocalSessionData = async (): Promise<boolean> => {
      try {
        const sessions = await invoke<
          Array<
            SessionRouteRecord & {
              calendar_event_id?: string | null;
            }
          >
        >("get_all_sessions", { includeShared: false });
        return sessions.length > 0;
      } catch {
        return false;
      }
    };

    const runStartupCalendarMaterialization = async (
      userEmail: string,
      timeoutMs: number = STARTUP_CALENDAR_COLD_TIMEOUT_MS,
    ): Promise<StartupCalendarMaterializationResult> => {
      const fallback: StartupCalendarMaterializationResult = {
        completed: false,
        skippedFresh: false,
        hydrationStarted: false,
        hydratedLocal: false,
      };
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return fallback;
      }

      let timeoutId: number | null = null;
      try {
        const lookaheadConfig = await readStartupCalendarLookaheadPreference();
        const vaultId = await getStartupActiveVaultId();
        const cacheKey = vaultId
          ? startupCalendarMaterializationCacheKey(
              userEmail,
              vaultId,
              lookaheadConfig,
            )
          : null;
        const cache = cacheKey
          ? readStartupCalendarMaterializationCache(cacheKey)
          : null;
        const hasLocalSessionData = await hasStartupLocalSessionData();
        const cacheIsFresh = Boolean(
          cache &&
          Date.now() - cache.completedAt < STARTUP_CALENDAR_FRESH_MS &&
          (cache.result.materialized_session_count === 0 ||
            hasLocalSessionData),
        );

        if (cacheIsFresh) {
          void registerCalendarWatch().catch((error) => {
            console.warn(
              "[CalendarWatch] Fresh startup registration skipped:",
              error,
            );
          });
          return {
            completed: true,
            skippedFresh: true,
            hydrationStarted: false,
            hydratedLocal: false,
          };
        }

        const effectiveTimeoutMs = hasLocalSessionData
          ? Math.min(timeoutMs, STARTUP_CALENDAR_WARM_TIMEOUT_MS)
          : timeoutMs;

        const materializePromise = (async () => {
          const syncResult = await autoLinkCalendarEventsDetailed(
            lookaheadConfig,
            {
              skipLocalHydration: true,
            },
          );
          if (cacheKey) {
            writeStartupCalendarMaterializationCache(cacheKey, syncResult);
          }

          const needsLocalHydration =
            syncResult.changed_session_count > 0 ||
            syncResult.materialized_session_count > 0 ||
            !hasLocalSessionData;

          // The server materializes sessions/accounts first, then the local
          // desktop or browser store needs one cloud sync before render can see them.
          if (needsLocalHydration) {
            await invoke("trigger_sync", { force: true });
          }
          void registerCalendarWatch({ force: true }).catch((error) => {
            console.warn(
              "[CalendarWatch] Startup registration skipped:",
              error,
            );
          });

          return {
            completed: true,
            skippedFresh: false,
            hydrationStarted: needsLocalHydration,
            hydratedLocal: needsLocalHydration,
          } satisfies StartupCalendarMaterializationResult;
        })().catch((error) => {
          logStartupFallbackOnce(
            "startup-calendar-materialization-failed-before-render",
            "[SYNC] Startup calendar materialization fell back to cached calendar state before first render",
            error,
          );
          return fallback;
        });
        const timeoutPromise =
          new Promise<StartupCalendarMaterializationResult>((resolve) => {
            timeoutId = window.setTimeout(() => {
              resolve({
                completed: false,
                skippedFresh: false,
                hydrationStarted: true,
                hydratedLocal: false,
              });
            }, effectiveTimeoutMs);
          });

        return await Promise.race([materializePromise, timeoutPromise]);
      } catch (error) {
        logStartupFallbackOnce(
          "startup-calendar-materialization-failed-before-render",
          "[SYNC] Startup calendar materialization fell back to cached calendar state before first render",
          error,
        );
        return fallback;
      } finally {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
        }
      }
    };

    // Last-resort guard for auth/workspace/SQLite initialization failures.
    startupTimeoutId = window.setTimeout(() => {
      if (hasFinalizedStartup) {
        return;
      }
      console.warn(
        `[STARTUP] Bootstrap timed out after ${STARTUP_FAIL_OPEN_TIMEOUT_MS}ms; forcing splash completion`,
      );
      finalizeStartup();
    }, STARTUP_FAIL_OPEN_TIMEOUT_MS);

    const refreshWorkspaceConfigCache = async () => {
      const workspaceConfig = await invoke<{
        active_vaults: Array<{ vault_id: string }>;
      }>("get_workspace_config");
      queryClient.setQueryData(queryKeys.workspaceConfig.all, workspaceConfig);
      return workspaceConfig;
    };

    const cacheWorkspaceUsersForUser = async (
      activeVaultId: string,
      currentUser: UserInfo,
    ): Promise<void> => {
      const workspaceUsers = await fetchWorkspaceUsers(activeVaultId).catch(
        () => [],
      );
      queryClient.setQueryData(
        queryKeys.workspaceUsers.byVault(
          activeVaultId,
          currentUser.email.toLowerCase(),
        ),
        workspaceUsers,
      );
    };

    const bootstrapWorkspaceUsers = async (currentUser: UserInfo) => {
      try {
        const workspaceConfig = await refreshWorkspaceConfigCache();
        const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
        if (!activeVaultId) return;

        await cacheWorkspaceUsersForUser(activeVaultId, currentUser);
      } catch (error) {
        console.debug("Workspace users bootstrap skipped:", error);
      }
    };

    const bootstrapCurrentUserWorkspaceCache = async (
      activeVaultId: string,
      currentUserPromise?: Promise<UserInfo | null>,
    ): Promise<UserInfo | null> => {
      const currentUser = currentUserPromise
        ? await currentUserPromise
        : await invoke<UserInfo | null>("get_user_info").catch(() => null);

      queryClient.setQueryData(queryKeys.user.info(), currentUser);
      if (currentUser && activeVaultId) {
        const profileKey = currentUser.email.toLowerCase();
        const workspaceFeatureQueryKey = [
          ...workspaceFeaturesKey(activeVaultId),
          profileKey,
        ] as const;
        const workspaceFeatures =
          queryClient.getQueryData<WorkspaceFeatures>(
            workspaceFeatureQueryKey,
          ) ??
          (await invoke<WorkspaceFeatures>("get_workspace_features", {
            workspaceId: activeVaultId,
          }).catch((error) => {
            console.debug("Workspace features bootstrap skipped:", error);
            return null;
          }));
        if (workspaceFeatures) {
          queryClient.setQueryData(workspaceFeatureQueryKey, workspaceFeatures);
        }

        // Workspace members come from the cloud. They decorate local records but
        // must never hold up account/task/session cache hydration.
        void cacheWorkspaceUsersForUser(activeVaultId, currentUser);
      }

      return currentUser;
    };

    const bootstrapRouteAccountPageCache = async ({
      activeVaultId,
      routeAccountCandidate,
      matchedAccount,
    }: {
      activeVaultId: string;
      routeAccountCandidate: EntityId;
      matchedAccount: Account;
    }): Promise<void> => {
      const accountVaultId = matchedAccount.vault_id ?? activeVaultId;
      const canonicalAccountId = String(matchedAccount.id);
      const accountDetailIdentifiers = buildAccountDetailIdentifiers(
        routeAccountCandidate,
        matchedAccount,
      );

      seedAccountDetailQueryData({
        activeVaultId,
        accountDetailIdentifiers,
        account: matchedAccount,
      });

      const currentUserPromise = invoke<UserInfo | null>(
        "get_user_info",
      ).catch(() => null);
      const [
        accountSessions,
        accountNotes,
        accountTasks,
        accountPins,
        accountComments,
        parentAccount,
        parentAccountMembers,
        accountPeople,
      ] = await Promise.all([
        invoke<Session[]>("get_account_sessions", {
          accountId: routeAccountCandidate,
        }).catch(() => []),
        invoke<Array<{ id: number | string; content: string }>>(
          "get_account_notes",
          { accountId: routeAccountCandidate },
        ).catch(() => []),
        invoke<AccountTask[]>("get_account_tasks", {
          accountId: routeAccountCandidate,
        }).catch(() => []),
        invoke<PinnedResourceWithSession[]>(
          "get_account_pinned_resources",
          { accountId: routeAccountCandidate },
        ).catch(() => []),
        invoke<AccountComment[]>("get_account_comments", {
          accountId: routeAccountCandidate,
        }).catch(() => []),
        invoke<Account | null>("get_account_parent", {
          memberAccountId: routeAccountCandidate,
        }).catch(() => null),
        invoke<Account[]>("get_parent_account_members", {
          parentAccountId: routeAccountCandidate,
        }).catch(() => []),
        invoke<AccountPersonRecord[]>("get_account_people", {
          vaultId: accountVaultId,
          accountId: canonicalAccountId,
        }).catch(() => []),
      ]);

      await bootstrapCurrentUserWorkspaceCache(activeVaultId, currentUserPromise);

      queryClient.setQueryData(
        queryKeys.people.byAccount(accountVaultId, canonicalAccountId),
        accountPeople,
      );
      if (accountVaultId !== activeVaultId) {
        queryClient.setQueryData(
          queryKeys.people.byAccount(activeVaultId, canonicalAccountId),
          accountPeople,
        );
      }
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        (identifier) =>
          queryKeys.people.byAccount(accountVaultId, String(identifier)),
        accountPeople,
      );
      if (accountVaultId !== activeVaultId) {
        seedAccountIdentifierQueryData(
          accountDetailIdentifiers,
          (identifier) =>
            queryKeys.people.byAccount(activeVaultId, String(identifier)),
          accountPeople,
        );
      }

      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.sessions,
        accountSessions,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.notes,
        accountNotes,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.tasks,
        accountTasks,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.pinnedResources,
        accountPins,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.comments,
        accountComments,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.parentAccount,
        parentAccount,
      );
      seedAccountIdentifierQueryData(
        accountDetailIdentifiers,
        queryKeys.accounts.parentAccountMembers,
        parentAccountMembers,
      );
    };

    const bootstrapRouteTasksPageCache = async ({
      activeVaultId,
      allTasks,
    }: {
      activeVaultId: string;
      allTasks: AccountTaskWithAccount[];
    }): Promise<void> => {
      const tasksPage = await invoke<TaskPageResult>("get_tasks_page", {
        limit: DEFAULT_TASKS_PAGE_SIZE,
        offset: 0,
        searchQuery: null,
        filterOption: null,
        sortOption: DEFAULT_TASKS_SORT_OPTION,
      }).catch((error) => {
        if (!isDesktop()) throw error;
        const pageTasks = allTasks.slice(0, DEFAULT_TASKS_PAGE_SIZE);
        return {
          tasks: pageTasks,
          total_count: allTasks.length,
          has_more: allTasks.length > pageTasks.length,
        } satisfies TaskPageResult;
      });

      queryClient.setQueryData(
        buildDefaultAllTasksPagedQueryKey(activeVaultId),
        {
          pages: [tasksPage],
          pageParams: [0],
        },
      );

      await bootstrapCurrentUserWorkspaceCache(activeVaultId);
    };

    const bootstrapAccountsCache = async (): Promise<boolean> => {
      try {
        const workspaceConfig = await refreshWorkspaceConfigCache();

        const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
        if (!activeVaultId) {
          return false;
        }

        const routeAccountCandidate =
          routeViewingAccountNotesId ?? routeViewingAccountId;

        const findRouteAccount = (accounts: AccountSummary[]) =>
          routeAccountCandidate === null
            ? null
            : (accounts.find(
                (entry) =>
                  accountMatchesRouteIdentifier(
                    entry.account,
                    routeAccountCandidate,
                  ),
              )?.account ?? null);

        const accounts = await invoke<AccountSummary[]>(
          "get_all_accounts_with_stats",
        );
        // When local SQLite is still catching up from background sync,
        // a transient empty list can appear on large prod datasets.
        // Keep the splash until sync settles or records materialize.
        if (accounts.length === 0 && (await isBrowserSyncInFlight())) {
          return false;
        }

        // Seed cache via setQueryData to avoid orphaned fetchQuery entries
        // that trigger "Missing queryFn" when sync events invalidate them.
        queryClient.setQueryData(
          [...queryKeys.accounts.list(), activeVaultId],
          accounts,
        );

        const matchedAccount = findRouteAccount(accounts);

        if (routeAccountCandidate !== null && matchedAccount) {
          try {
            await bootstrapRouteAccountPageCache({
              activeVaultId,
              routeAccountCandidate,
              matchedAccount,
            });
          } catch (error) {
            console.debug("Account detail bootstrap skipped:", error);
          }
        }

        if (isDesktop() || routeNavSection === "tasks") {
          const allTasks = await invoke<AccountTaskWithAccount[]>(
            "get_all_account_tasks",
          );
          if (allTasks.length === 0 && (await isBrowserSyncInFlight())) {
            return false;
          }
          queryClient.setQueryData(queryKeys.accounts.allTasks(), allTasks);
          // Seed the task page only when it is actually being opened.
          await bootstrapRouteTasksPageCache({
            activeVaultId,
            allTasks,
          });
        }
        setHasBootstrappedAccountsCache(true);
        return true;
      } catch (error) {
        console.debug("Accounts bootstrap skipped:", error);
        return false;
      }
    };

    const bootstrapSessionsCache = async (): Promise<boolean> => {
      try {
        const workspaceConfig = await refreshWorkspaceConfigCache();

        const activeVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id;
        if (!activeVaultId) {
          return false;
        }

        const preferences = readSessionListQueryPreferences();
        const [sessions, sessionsPage] = await Promise.all([
          isDesktop() || routeViewingSessionSlug
            ? invoke<SessionRouteRecord[]>("get_all_sessions", { includeShared: false })
            : Promise.resolve<SessionRouteRecord[]>([]),
          invoke<SessionPageResult>("get_sessions_page", {
            includeShared: preferences.includeShared,
            limit: SESSIONS_PAGE_SIZE,
            offset: 0,
            searchQuery: preferences.searchQuery || null,
            accountId:
              currentAccountId !== null && currentAccountId !== undefined
                ? String(currentAccountId)
                : null,
            filterOption: preferences.filterOption,
            timeFilter: preferences.timeFilter,
            sortOption: preferences.sortOption,
          }),
        ]);
        if (
          sessions.length === 0 &&
          sessionsPage.sessions.length === 0 &&
          (await isBrowserSyncInFlight())
        ) {
          return false;
        }

        // Seed the cache via setQueryData instead of fetchQuery so we don't
        // leave an orphaned query entry that lacks a permanent queryFn.
        // When sync-data-changed later invalidates queryKeys.sessions.all,
        // orphaned fetchQuery entries trigger "Missing queryFn" errors.
        if (isDesktop() || routeViewingSessionSlug) {
          queryClient.setQueryData(
            [...queryKeys.sessions.list(), activeVaultId, "mineOnly"],
            sessions,
          );
        }
        queryClient.setQueryData(
          buildSessionsPagedQueryKey({
            activeVaultId,
            accountId: currentAccountId,
            ...preferences,
          }),
          {
            pages: [sessionsPage],
            pageParams: [0],
          },
        );

        if (effectiveRouteVaultSlug && (isDesktop() || routeViewingSessionSlug)) {
          queryClient.setQueryData(
            [...queryKeys.sessions.list(), "route", effectiveRouteVaultSlug],
            sessions,
          );
        }
        setHasBootstrappedSessionsCache(true);
        return true;
      } catch (error) {
        console.debug("Sessions bootstrap skipped:", error);
        return false;
      }
    };

    // Session route hydration is handled by the router-sync effects above.
    // Startup should not run a second special session-detail bootstrap path.
    const initializeSession = async (workspaceAlreadyReady = false) => {
      try {
        const hasWorkspace = workspaceAlreadyReady
          ? true
          : await ensureActiveWorkspaceVault(effectiveRouteVaultSlug);
        if (!hasWorkspace) return;

        const sessions = await invoke<SessionRouteRecord[]>("get_all_sessions");
        if (!sessions || sessions.length === 0) {
          // Do not auto-create a session when none exist.
          setCurrentSessionId(null);
          setCurrentSessionSlug(null);
          setCurrentSessionCalendarEventId(null);
          setCurrentSessionCalendarEventSummary(null);
          addLog(
            "info",
            "No sessions found; waiting for manual session creation",
          );
          return;
        }

        if (!routeViewingSessionSlug) {
          setCurrentSessionCalendarEventId(null);
          setCurrentSessionCalendarEventSummary(null);
          addLog(
            "info",
            "Startup on sessions index; deferring session detail loading to router state",
          );
        }
      } catch (error) {
        console.error("Failed to initialize session:", error);
      }
    };

    const isSetupStartupRoute = (): boolean => {
      if (typeof window === "undefined") return false;
      const pathname = window.location.pathname;
      return pathname === "/setup" || pathname.startsWith("/setup/");
    };

    const preloadBrowserRoute = async () => {
      if (routeNavSection === "accounts" || routeNavSection === "prospects") {
        await bootstrapAccountsCache();
      } else if (routeNavSection === "sessions") {
        await bootstrapSessionsCache();
      } else if (routeNavSection === "tasks") {
        const activeVaultId = await getStartupActiveVaultId();
        if (activeVaultId) {
          await bootstrapRouteTasksPageCache({ activeVaultId, allTasks: [] });
        }
      }
    };

    const initializeBrowserWorkspace = async (info: UserInfo) => {
      const redirectTarget = resolvePostLoginRedirectTarget();
      if (redirectTarget) {
        window.location.replace(redirectTarget);
        return;
      }
      if (!isSetupStartupRoute()) {
        if (!(await ensureBrowserLocalDbReady())) {
          finalizeStartup();
          return;
        }
        // HTTP bootstrap resolves after the first snapshot or delta is applied.
        // WebSocket reconnects and later syncs do not own the startup splash.
        await startBrowserWorkspaceSync(info.email);
        await runStartupCalendarMaterialization(info.email);
        const localdb = await import("./lib/sqlitedb");
        const [actor, snapshot, previewPending] = await Promise.all([
          localdb.getSyncMeta("__actor_context"),
          localdb.getSyncMeta("__full_sync"),
          localdb.getSyncMeta("__workspace_preview_pending"),
        ]);
        // A partial cold preview is not proof that an absent entity is missing.
        // Keep empty/not-found guards until a complete snapshot has arrived.
        const hasSnapshot =
          actor?.cursor === info.email.trim().toLowerCase() &&
          Boolean(snapshot?.last_sync_at) && !previewPending;
        if (hasSnapshot) {
          await preloadBrowserRoute().catch((error) => {
            console.warn("[STARTUP] Could not preload the current workspace page:", error);
          });
          setHasBootstrappedAccountsCache(true);
          setHasBootstrappedSessionsCache(true);
        }
      }
      finalizeStartup();
      void bootstrapWorkspaceUsers(info);
    };

    let startupCalendarHydratedBeforeRender = false;
    let startupCalendarHydrationStarted = false;
    let startupCalendarSkippedFresh = false;
    const finalizeBrowserStartupFromLocalState = async (info: UserInfo) => {
      setHasJoinedWorkspaceVault(true);

      const optimisticRouteSlug = effectiveRouteVaultSlug;
      const rememberedSlug = readOptimisticBrowserVaultSlug();
      if (optimisticRouteSlug) {
        setActiveVaultSlug(optimisticRouteSlug);
      } else if (rememberedSlug) {
        setActiveVaultSlug(rememberedSlug);
      }

      // For direct workspace routes like `/example/sessions`, make the
      // route-targeted workspace active before hydrating page caches from the
      // local DB. Otherwise we can briefly bootstrap the wrong workspace,
      // render an empty state, then switch and refill a moment later.
      if (optimisticRouteSlug) {
        const hasWorkspace =
          (await ensureActiveWorkspaceVault(optimisticRouteSlug, { localOnly: true })) ||
          (await ensureActiveWorkspaceVault(optimisticRouteSlug));
        if (!hasWorkspace) {
          finalizeStartup();
          return;
        }
      }

      await initializeBrowserWorkspace(info);
    };

    // Get default input device name
    invoke<string>("get_default_input_device")
      .then((deviceName) => {
        setInputDeviceName(deviceName);
      })
      .catch((err) => {
        console.error("Failed to get input device:", err);
        setInputDeviceName("Unknown Device");
      });

    // Start device change monitoring
    invoke("start_device_change_monitor").catch((err) =>
      console.error("Failed to start device monitor:", err),
    );

    // Load active profile metadata (account-scoped storage)
    invoke<ActiveProfile | null>("get_active_profile")
      .then((profile) => {
        setActiveProfile(profile);
      })
      .catch((err) => console.error("Failed to load active profile:", err));

    // Load user info if available
    invoke<UserInfo | null>("get_user_info")
      .then(async (info) => {
        if (info) {
          let currentProfile: ActiveProfile | null = null;
          try {
            currentProfile = await invoke<ActiveProfile | null>(
              "get_active_profile",
            );
          } catch (err) {
            console.error("Failed to load active profile:", err);
          }

          if (!currentProfile || currentProfile.email !== info.email) {
            try {
              enableManualSplashMode();
              showSplashScreen();
              queryClient.clear();
              const profile = await invoke<ActiveProfile>(
                "switch_active_profile",
                { email: info.email },
              );
              setActiveProfile(profile);
              window.location.assign("/");
              return;
            } catch (err) {
              console.error("Failed to switch active profile:", err);
              toastError("Failed to switch local profile");
              clearManualSplashMode();
              hideSplashScreen();
              return;
            }
          }

          setActiveProfile(currentProfile);
          setUserInfo(info);
          // Admin authorization is independent of workspace hydration. Start it
          // before the browser's cached-workspace path can return early.
          void (async () => {
            setIsAdminCheckPending(true);
            try {
              const adminRetryDelaysMs = [0, 500, 1_000, 2_000];
              let adminStatusResolved = false;
              for (const retryDelayMs of adminRetryDelaysMs) {
                if (retryDelayMs > 0) {
                  await new Promise<void>((resolve) => {
                    window.setTimeout(resolve, retryDelayMs);
                  });
                }

                try {
                  const isAdmin = await invoke<boolean>("check_super_admin");
                  setIsSuperAdmin(isAdmin);
                  adminStatusResolved = true;
                  break;
                } catch (error) {
                  console.log("Failed to check admin status:", error);
                }
              }

              if (!adminStatusResolved) {
                setIsSuperAdmin(false);
              }
            } catch (error) {
              console.log("Failed to retry admin status check:", error);
              setIsSuperAdmin(false);
            } finally {
              setIsAdminCheckPending(false);
            }
          })();
          // Resolve entitlement alongside the rest of bootstrap. The existing
          // splash remains the only loading UI until this settles.
          const storedAdminWorkspaceAccess =
            readAdminWorkspaceAccessSession();
          if (storedAdminWorkspaceAccess) {
            const workspaceConfig = await invoke<{
              active_vaults?: Array<{ vault_id?: string | null }>;
            }>("get_workspace_config").catch(() => null);
            const activeVaultId =
              workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

            // A normal workspace selection may have completed before an older
            // client shut down, leaving only the persisted read-only marker and
            // native guard behind. Finish that interrupted exit before startup
            // so the actor's own workspace never inherits admin restrictions.
            if (
              workspaceConfig &&
              shouldRepairAdminWorkspaceAccess(
                storedAdminWorkspaceAccess,
                activeVaultId,
              )
            ) {
              await invoke("close_admin_workspace");
              clearAdminWorkspaceAccessSession();
              setAdminWorkspaceAccess(null);
              queryClient.clear();
            }
          }
          if (
            storedAdminWorkspaceAccess &&
            readAdminWorkspaceAccessSession() &&
            storedAdminWorkspaceAccess.actor_email !==
              info.email.trim().toLowerCase()
          ) {
            await invoke("set_active_vaults", {
              activeVaults: storedAdminWorkspaceAccess.previous_vault_id
                ? [
                    {
                      vault_id: storedAdminWorkspaceAccess.previous_vault_id,
                      enabled_for_chat: true,
                      enabled_for_recommendations: true,
                      priority: 1,
                    },
                  ]
                : [],
            }).catch((error) => {
              console.error(
                "Failed to restore actor workspace after admin identity changed:",
                error,
              );
              throw error;
            });
            await invoke("close_admin_workspace");
            clearAdminWorkspaceAccessSession();
            setAdminWorkspaceAccess(null);
          }
          localStorage.setItem("hasEverLoggedIn", "true");
          addLog("info", `Logged in as ${info.email}`);

          // When returning from an add-another-account OAuth flow, force the
          // workspace selection prompt so the new user can choose or create a
          // workspace instead of silently inheriting the previous user's.
          const isAddAccountReturn = (() => {
            try {
              const pending =
                sessionStorage.getItem("ida:add-account-pending") === "1";
              if (pending) sessionStorage.removeItem("ida:add-account-pending");
              return pending;
            } catch {
              return false;
            }
          })();

          let desktopLocalWorkspaceReady = false;
          let desktopLocalPreloadPromise: Promise<void> | null = null;
          if (isDesktop() && !isAddAccountReturn) {
            desktopLocalWorkspaceReady = await ensureActiveWorkspaceVault(
              effectiveRouteVaultSlug,
              { localOnly: true },
            ).catch((error) => {
              console.debug(
                "[STARTUP] Local workspace fast path unavailable:",
                error,
              );
              return false;
            });

            if (desktopLocalWorkspaceReady) {
              // These commands read the already-open local SQLite database. Kick
              // them off immediately, but make the shell interactive first.
              desktopLocalPreloadPromise = Promise.all([
                bootstrapAccountsCache(),
                bootstrapSessionsCache(),
                initializeSession(true),
              ]).then(() => undefined);
              finalizeStartup();
            }
          }

          // Discovery/import is reconciliation work. Existing local vaults are
          // usable without waiting for this request to cross the network.
          void bootstrapPersonalCloudVaults();

          if (!isDesktop() && readOptimisticBrowserWorkspaceVaultId()) {
            await finalizeBrowserStartupFromLocalState(info);
            return;
          }

          const hasWorkspace = await ensureActiveWorkspaceVault(
            effectiveRouteVaultSlug,
            {
              requireExplicitChoice: isAddAccountReturn,
            },
          );
          if (hasWorkspace && !isDesktop()) {
            await initializeBrowserWorkspace(info);
            return;
          }
          if (hasWorkspace && isDesktop()) {
            const calendarMaterializationPromise = isSetupStartupRoute()
              ? ({
                  completed: true,
                  skippedFresh: false,
                  hydrationStarted: false,
                  hydratedLocal: false,
                } satisfies StartupCalendarMaterializationResult)
              : runStartupCalendarMaterialization(info.email);
            const calendarMaterialization = desktopLocalWorkspaceReady
              ? null
              : await calendarMaterializationPromise;
            if (desktopLocalWorkspaceReady) {
              void Promise.resolve(calendarMaterializationPromise).then(
                (result) => {
                  if (!result.completed) {
                    console.warn(
                      "[SYNC] Background startup calendar materialization did not complete; cached calendar state remains active",
                    );
                  }
                },
              );
            }
            if (calendarMaterialization) {
              startupCalendarHydratedBeforeRender =
                calendarMaterialization.hydratedLocal;
              startupCalendarHydrationStarted =
                calendarMaterialization.hydrationStarted;
              startupCalendarSkippedFresh =
                calendarMaterialization.skippedFresh;
              if (!calendarMaterialization.completed) {
                console.warn(
                  "[SYNC] Startup calendar materialization did not finish before initial render; continuing with local cache fallback",
                );
              }
            }

            if (isDesktop()) {
              await (
                desktopLocalPreloadPromise ??
                Promise.all([
                  bootstrapAccountsCache(),
                  bootstrapSessionsCache(),
                  initializeSession(),
                ]).then(() => undefined)
              );
            }

            {
              const postLoginRedirectTarget = resolvePostLoginRedirectTarget();
              if (postLoginRedirectTarget) {
                window.location.replace(postLoginRedirectTarget);
                return;
              }
            }
          }

          // Resolve paid AI access in the background. The server remains the
          // authority and emits a contextual 402 if a paid action is attempted.
          finalizeStartup();

          const shouldRunBackgroundStartupSync =
            !isSetupStartupRoute() &&
            isDesktop() &&
            (startupCalendarSkippedFresh ||
              (!startupCalendarHydratedBeforeRender &&
                !startupCalendarHydrationStarted));

          if (shouldRunBackgroundStartupSync) {
            void (async () => {
              try {
                if (isDesktop()) {
                  await queryClient.invalidateQueries({
                    queryKey: queryKeys.accounts.all,
                    refetchType: "all",
                  });
                  await queryClient.invalidateQueries({
                    queryKey: queryKeys.people.all,
                    refetchType: "all",
                  });
                }

                await invoke("trigger_sync");
                const syncSettled = await waitForBrowserSyncSettled();
                if (syncSettled) {
                  console.log("[SYNC] Initial sync completed after startup");
                } else {
                  console.warn(
                    "[SYNC] Startup sync did not settle before timeout; continuing in background",
                  );
                }
              } catch (e) {
                console.log(
                  "Initial sync failed during startup (will retry in background):",
                  e,
                );
              }
            })();
          }

          if (!isDesktop()) {
            void bootstrapWorkspaceUsers(info);
          }

          // Defer tray calendar loading until after startup bootstrap is complete (desktop only).
          if (isDesktop()) {
            invoke("refresh_tray_menu_now").catch(() => {
              // ignore (tray may not be available on all platforms / during shutdown)
            });
          }
        } else {
          setIsAdminCheckPending(false);
          if (isDesktop()) {
            invoke("refresh_tray_menu_now").catch(() => {
              // ignore
            });
          }
          // Show login prompt BEFORE finalizing startup so there is never a
          // render frame where auth is "resolved" but no login gate is up.
          setLoginPromptReason("required");
          setShowLoginPrompt(true);
          finalizeStartup();
        }
      })
      .catch((err) => {
        setIsAdminCheckPending(false);
        console.error("Failed to load user info:", err);

        // Treat failures as unauthenticated — show login prompt before
        // finalizing so the user never lands in an empty workspace.
        setLoginPromptReason("required");
        setShowLoginPrompt(true);
        finalizeStartup();
      })
      .finally(() => {
        if (startupTimeoutId !== null) {
          window.clearTimeout(startupTimeoutId);
          startupTimeoutId = null;
        }
      });

    return () => {
      if (startupTimeoutId !== null) {
        window.clearTimeout(startupTimeoutId);
        startupTimeoutId = null;
      }
      stopWarmStartHeartbeat?.();
    };
  }, []);

  useEffect(() => {
    // Listen for streaming partial transcripts from AssemblyAI
    const unlistenStreamingTranscript = listen<TranscriptUpdate>(
      "transcript-stream",
      (event) => {
        const {
          text,
          is_partial,
          speaker,
          words,
          end_of_turn,
          turn_is_formatted,
          utterance,
          turn_order,
        } = event.payload;
        const currentStreamInstanceId = streamInstanceIdRef.current;
        const isFormattedFinal = end_of_turn && turn_is_formatted;

        // Trigger recommendations on utterance or end_of_turn (fastest signals)
        // Utterance is the fastest - it's finalized before end_of_turn in many cases
        const utteranceText = utterance?.trim() ?? "";
        const endOfTurnText = text.trim();

        const turnOrder = typeof turn_order === "number" ? turn_order : null;
        const turnKey = turnOrder !== null ? String(turnOrder) : null;
        const alreadyProcessed =
          turnKey !== null && processedTurnOrdersRef.current.has(turnKey);

        if (
          utteranceText &&
          !alreadyProcessed &&
          utteranceText !== lastUtteranceRef.current
        ) {
          const preview = utteranceText.slice(0, 80);
          addLog("info", `Utterance trigger: "${preview}"`);
          console.log(
            `[STREAM-REC] Utterance trigger (turn=${turnOrder ?? "n/a"}): ${preview}`,
          );
          // Utterance finalized - trigger recommendation generation immediately
          invoke("process_transcript_for_recommendations", {
            text: utteranceText,
            isUtterance: true,
          }).catch((error) => {
            console.error(
              "Failed to process utterance for recommendations:",
              error,
            );
          });
          lastUtteranceRef.current = utteranceText;
          if (turnKey !== null) {
            processedTurnOrdersRef.current.add(turnKey);
          }
        } else if (utteranceText && alreadyProcessed) {
          addLog("info", "Utterance skipped: turn already processed");
        } else if (
          utteranceText &&
          utteranceText === lastUtteranceRef.current
        ) {
          addLog("info", "Utterance skipped: duplicate text");
        } else if (
          isFormattedFinal &&
          endOfTurnText &&
          !alreadyProcessed &&
          endOfTurnText !== lastEndOfTurnRef.current
        ) {
          const preview = endOfTurnText.slice(0, 80);
          addLog("info", `End-of-turn trigger: "${preview}"`);
          console.log(
            `[STREAM-REC] End-of-turn trigger (turn=${turnOrder ?? "n/a"}): ${preview}`,
          );
          // End of turn - fallback trigger when utterance is missing
          invoke("process_transcript_for_recommendations", {
            text: endOfTurnText,
            isUtterance: false,
          }).catch((error) => {
            console.error(
              "Failed to process end_of_turn for recommendations:",
              error,
            );
          });
          lastEndOfTurnRef.current = endOfTurnText;
          if (turnKey !== null) {
            processedTurnOrdersRef.current.add(turnKey);
          }
        } else if (isFormattedFinal && endOfTurnText && alreadyProcessed) {
          addLog("info", "End-of-turn skipped: turn already processed");
        } else if (
          isFormattedFinal &&
          endOfTurnText &&
          endOfTurnText === lastEndOfTurnRef.current
        ) {
          addLog("info", "End-of-turn skipped: duplicate text");
        }

        if (processedTurnOrdersRef.current.size > 200) {
          processedTurnOrdersRef.current.clear();
        }

        const upsertTranscriptTurn = (isPartialTurn: boolean) => {
          const normalizedText = text.trim();
          if (!normalizedText || turnOrder === null) {
            return;
          }
          const nextWordsSignature = (words || [])
            .map((word) => `${word.text}:${word.word_is_final ? 1 : 0}`)
            .join("|");

          setTranscriptTurns((prev) => {
            let existingIndex = -1;

            for (let i = prev.length - 1; i >= 0; i--) {
              const turn = prev[i];
              if (
                turn?.turnOrder === turnOrder &&
                turn?.streamInstanceId === currentStreamInstanceId
              ) {
                existingIndex = i;
                break;
              }
            }

            if (existingIndex !== -1) {
              const existing = prev[existingIndex];
              const existingWordsSignature = (existing.words || [])
                .map((word) => `${word.text}:${word.word_is_final ? 1 : 0}`)
                .join("|");
              if (
                existing.text.trim() === normalizedText &&
                existing.isPartial === isPartialTurn &&
                existingWordsSignature === nextWordsSignature &&
                existing.turnIsFormatted === turn_is_formatted
              ) {
                return prev;
              }

              const updated = [...prev];
              updated[existingIndex] = {
                ...existing,
                speaker,
                alignmentSpeaker: existing.alignmentSpeaker ?? existing.speaker,
                text,
                isPartial: isPartialTurn,
                turnOrder: turnOrder ?? existing.turnOrder,
                words: words || existing.words,
                turnIsFormatted: turn_is_formatted,
                endOfTurn: end_of_turn,
                timestamp: new Date(),
              };
              return updated;
            }

            return [
              ...prev,
              {
                id: Date.now(),
                speaker,
                alignmentSpeaker: speaker,
                text,
                timestamp: new Date(),
                turnOrder: turnOrder ?? undefined,
                streamInstanceId: currentStreamInstanceId,
                isPartial: isPartialTurn,
                words: words || undefined,
                turnIsFormatted: turn_is_formatted,
                endOfTurn: end_of_turn,
              },
            ];
          });
        };

        if (is_partial) {
          // Strict provider path: partials build up within the provider turn key.
          upsertTranscriptTurn(true);

          if (turnOrder === null) {
            partialTranscriptRef.current = text;
            partialSpeakerRef.current = speaker;
            partialTurnOrderRef.current = null;
            partialStreamInstanceIdRef.current = currentStreamInstanceId;
            setPartialTranscript(text);
            setPartialWords(words || []);
            setPartialSpeaker(speaker);
          } else {
            partialTranscriptRef.current = "";
            partialSpeakerRef.current = null;
            partialTurnOrderRef.current = null;
            partialStreamInstanceIdRef.current = null;
            setPartialTranscript("");
            setPartialWords([]);
            setPartialSpeaker(null);
          }
        } else {
          // Strict provider path: finalize only when provider marks end_of_turn.
          if (!end_of_turn) {
            return;
          }

          lastSpeakerRef.current = speaker;

          upsertTranscriptTurn(!turn_is_formatted);

          // Fallback path when provider omitted turn_order.
          if (turnOrder === null && turn_is_formatted && text.trim()) {
            setTranscriptTurns((prev) => {
              const lastTurn = prev[prev.length - 1];
              if (
                lastTurn &&
                lastTurn.streamInstanceId === currentStreamInstanceId &&
                lastTurn.speaker === speaker &&
                lastTurn.text.trim() === text.trim() &&
                !lastTurn.isPartial
              ) {
                return prev;
              }

              return [
                ...prev,
                {
                  id: Date.now(),
                  speaker,
                  alignmentSpeaker: speaker,
                  text,
                  timestamp: new Date(),
                  streamInstanceId: currentStreamInstanceId,
                  isPartial: false,
                  words: words || undefined,
                  turnIsFormatted: turn_is_formatted,
                  endOfTurn: end_of_turn,
                },
              ];
            });
          }

          // AssemblyAI final transcript persistence is handled in the backend reader path.

          // Clear partial if it's from this speaker
          const partialTurnOrder = partialTurnOrderRef.current;
          const isMatchingTurnOrder =
            partialTurnOrder === null ||
            turnOrder === null ||
            partialTurnOrder === turnOrder;
          if (
            turn_is_formatted &&
            partialSpeakerRef.current === speaker &&
            partialStreamInstanceIdRef.current === currentStreamInstanceId &&
            isMatchingTurnOrder
          ) {
            partialTranscriptRef.current = "";
            partialSpeakerRef.current = null;
            partialTurnOrderRef.current = null;
            partialStreamInstanceIdRef.current = null;
            setPartialTranscript("");
            setPartialWords([]);
            setPartialSpeaker(null);
          }
        }
      },
    );

    const unlistenSpeakerRevision = listen<SpeakerRevisionUpdate>(
      "transcript-speaker-revision",
      (event) => {
        const currentStreamInstanceId = streamInstanceIdRef.current;
        const revisionsByTurn = new Map(
          event.payload.revisions.map((revision) => [revision.turn_order, revision]),
        );

        if (revisionsByTurn.size === 0) {
          return;
        }

        setTranscriptTurns((prev) => {
          let changed = false;
          const next = prev.map((turn) => {
            if (
              turn.turnOrder === undefined ||
              turn.streamInstanceId !== currentStreamInstanceId
            ) {
              return turn;
            }

            const revision = revisionsByTurn.get(turn.turnOrder);
            if (!revision) {
              return turn;
            }

            const revisedSpeaker = revision.speaker;
            const revisedWords = revision.words?.map((word) => ({
              text: word.text,
              start: word.start,
              end: word.end,
              confidence: 1,
              word_is_final: true,
              speaker: word.speaker,
            }));

            const speakerChanged = revisedSpeaker !== turn.speaker;
            const wordsChanged = revisedWords && revisedWords.length > 0;

            if (!speakerChanged && !wordsChanged) {
              return turn;
            }

            changed = true;
            return {
              ...turn,
              speaker: speakerChanged ? revisedSpeaker : turn.speaker,
              words: wordsChanged ? revisedWords : turn.words,
            };
          });

          return changed ? next : prev;
        });
      },
    );

    // Listen for recommendation events from Rust
    const unlistenRecommendation = listen<Recommendation>(
      "recommendation",
      (event) => {
        const rec = event.payload;
        const sources = parseRecommendationSources(rec.sources);
        const suppressionReason = getRecommendationSuppressionReason(
          rec.text,
          sources,
        );
        if (suppressionReason) {
          addLog("info", `Skipping recommendation: ${suppressionReason}`);
          return;
        }
        addLog(
          "info",
          `Generated new recommendation: ${rec.text.substring(0, 50)}... (${
            sources.length
          } sources)`,
        );
        console.log("[RECOMMENDATION]", rec);

        const newItem = {
          type: "recommendation" as const,
          id: Date.now(),
          content: rec.text,
          sources,
          timestamp: new Date().toLocaleTimeString("en-US", {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
          }),
        };

        setRecommendations((prev) => [...prev, newItem]);
      },
    );

    // Listen for OAuth success
    const unlistenOAuth = listen<UserInfo>("oauth-success", async (event) => {
      const info = event.payload;
      const isAuthRouteOauthFlow = isAuthPath(window.location.pathname);
      const hasAuthInFlightMarker = (() => {
        try {
          return sessionStorage.getItem(AUTH_IN_FLIGHT_STORAGE_KEY) === "1";
        } catch {
          return false;
        }
      })();
      const shouldUseAuthTransition =
        isAuthRouteOauthFlow ||
        showLoginPromptRef.current ||
        hasAuthInFlightMarker;

      if (hasAuthInFlightMarker) {
        try {
          sessionStorage.removeItem(AUTH_IN_FLIGHT_STORAGE_KEY);
        } catch {
          // ignore
        }
      }

      // Cover the UI during identity cutover to prevent any cross-account flashes.
      if (!shouldUseAuthTransition) {
        enableManualSplashMode();
        showSplashScreen();
      }

      // Best-effort: clear in-memory state before reload.
      queryClient.clear();
      setTranscriptTurns([]);
      setRecommendations([]);
      setPinnedResources([]);
      setPartialTranscript("");
      setPartialWords([]);
      setPartialSpeaker(null);
      partialTranscriptRef.current = "";
      partialSpeakerRef.current = null;
      lastSpeakerRef.current = null;
      clearChat();
      clearTalkTracks();
      try {
        const profile = await invoke<ActiveProfile>("switch_active_profile", {
          email: info.email,
        });
        setActiveProfile(profile);
      } catch (err) {
        console.error("Failed to switch active profile:", err);
        toastError("Failed to switch local profile");
        if (!shouldUseAuthTransition) {
          clearManualSplashMode();
          hideSplashScreen();
        }
        return;
      }

      // Clear the previous identity's plan decoration while the new status loads.
      setUserInfo(info);
      void telemetry.trackEvent("desktop_authenticated", {
        user_email: info.email,
      });
      if (!shouldUseAuthTransition) {
        setShowLoginPrompt(false);
      }
      addLog("info", `Logged in as ${info.email}`);
      toast.success(`Welcome, ${info.name}!`);

      await bootstrapPersonalCloudVaults();

      const hasWorkspace = await ensureActiveWorkspaceVault(null);
      if (!hasWorkspace) {
        if (shouldUseAuthTransition) {
          // On auth routes the redirectAuthenticatedLoginRoute effect handles
          // navigation – skip duplicate setShowLoginPrompt(false) here to
          // avoid flashing the empty shell before the setup route renders.
          return;
        }
        clearManualSplashMode();
        hideSplashScreen();
        setShowLoginPrompt(false);
        return;
      }

      const postLoginRedirectTarget = resolvePostLoginRedirectTarget();
      if (postLoginRedirectTarget) {
        setShowLoginPrompt(false);
        window.location.assign(postLoginRedirectTarget);
        return;
      }

      setShowLoginPrompt(false);
      window.location.assign("/");
      return;
    });

    // Listen for deep links (e.g., OAuth callback redirects)
    // This brings the app back to focus after OAuth completes
    const unlistenDeepLink = onOpenUrl((urls) => {
      console.log("[DeepLink] Received:", urls);
      // Bring the window to focus
      void showAndFocusWindow();

      const sessionLink = urls.find((url) => url.startsWith("ida-community://session/"));
      const accountLink = urls.find((url) => url.startsWith("ida-community://account/"));
      if (!sessionLink && !accountLink) return;

      if (sessionLink) {
        (async () => {
          try {
            const sessionId = await invoke<number>("open_session_by_link", {
              sessionLink,
            });
            setAccountSessionNavigationScope(null);
            void navigateToSessionRoute(sessionId);
          } catch (err) {
            console.error("Failed to open session link:", err);
            toastError("Failed to open session link");
          }
        })();
        return;
      }

      if (accountLink) {
        (async () => {
          try {
            const accountId = await invoke<number>("open_account_by_link", {
              accountLink,
            });
            setViewingAccountNotesId(null);
            void navigateToAccountRoute(accountId);
          } catch (err) {
            console.error("Failed to open account link:", err);
            toastError("Failed to open account link");
          }
        })();
      }
    });

    // Listen for OAuth sign out
    const unlistenOAuthSignOut = listen("oauth-signed-out", () => {
      console.log("[AUTH] Sign out event received, showing login prompt");
      setUserInfo(null);
      setLoginPromptReason("signed-out");
      setShowLoginPrompt(true);
      addLog("info", "Signed out");
    });

    // Listen for auth expiration (stale token)
    const unlistenAuthExpired = listen<string>("auth-expired", (event) => {
      setUserInfo(null);
      const hasEverLoggedIn =
        localStorage.getItem("hasEverLoggedIn") === "true";
      setLoginPromptReason(hasEverLoggedIn ? "expired" : "required");
      setShowLoginPrompt(true);
      addLog("info", "Session expired: " + event.payload);
    });

    // Listen for profile edits so account identity updates without reload.
    const unlistenUserInfoUpdated = listen<UserInfo>(
      "user-info-updated",
      (event) => {
        const info = event.payload;
        setUserInfo(info);
        queryClient.setQueryData(queryKeys.user.info(), info);
        void queryClient.invalidateQueries({ queryKey: queryKeys.user.info() });
      },
    );

    // Listen for transcription logs
    const unlistenLogs = listen<string>("transcription-log", (event) => {
      addLog("info", event.payload);
    });

    // Listen for transcription errors
    const unlistenErrors = listen<string>("transcription-error", (event) => {
      addLog("error", event.payload);
    });

    // Listen for audio capture errors
    const unlistenAudioErrors = listen<string>(
      "audio-capture-error",
      (event) => {
        addLog("error", `Audio capture error: ${event.payload}`);
        setIsCapturing(false);
        alert(
          `Audio capture failed: ${event.payload}. Please check your audio input device and try again.`,
        );
      },
    );

    // Listen for indexing status updates
    const unlistenIndexing = listen<string>("indexing-status", (event) => {
      setIndexingStatus(event.payload);
      if (event.payload) {
        addLog("info", `Indexing: ${event.payload}`);
      }
    });

    // Listen for indexing progress updates
    const unlistenIndexingProgress = listen<{
      current: number;
      total: number;
      message: string;
    }>("indexing-progress", (event) => {
      const { current, total, message } = event.payload;
      if (total > 0 && current > 0) {
        setIndexingProgress({ current, total });
        if (message) {
          setIndexingStatus(message);
        }
      } else {
        setIndexingProgress(null);
      }
    });

    const unlistenSyncCompleted = listen<{
      chunks_inserted?: number;
      chunks_deleted?: number;
      source?: string;
    }>("sync-completed", (event) => {
      const {
        chunks_inserted = 0,
        chunks_deleted = 0,
        source,
      } = event.payload || {};
      const totalChanges = chunks_inserted + chunks_deleted;
      if (
        (source === "background" || source === "realtime-bootstrap") &&
        totalChanges > 0
      ) {
        toast.info(
          `Cloud sync updated ${totalChanges} item${totalChanges === 1 ? "" : "s"}.`,
        );
      }
    });

    // Note: sources-updated is now handled by TauriQuerySync which invalidates React Query cache

    // Listen for input device changes
    const unlistenInputDevice = listen<string>(
      "input-device-changed",
      (event) => {
        const deviceName = event.payload;
        console.log("[INPUT DEVICE] Device changed to:", deviceName);
        setInputDeviceName(deviceName);
        addLog("info", `Input device changed: ${deviceName}`);
      },
    );

    const unlistenMenuNewSession = listen("menu-new-session", () => {
      setNewSessionAccountId(null);
      setShowNewSessionModal(true);
      void navigateToSessionRoute(null);
    });

    const unlistenTrayOpenSession = listen<number>(
      "tray-open-session",
      (event) => {
        const sessionId = event.payload;
        if (!sessionId) return;

        // Bring the window to focus (backend also attempts this, but keep it reliable).
        void showAndFocusWindow();

        if (
          currentSessionIdRef.current === null ||
          String(sessionId) !== String(currentSessionIdRef.current)
        ) {
          setIsSessionSwitching(true);
        }
        setAccountSessionNavigationScope(null);
        void navigateToSessionRoute(sessionId);
      },
    );

    const unlistenMenuNewAccount = listen("menu-new-account", () => {
      setViewingAccountNotesId(null);
      void navigateToAccountRoute(null);
      setCreateAccountRequest((prev) => prev + 1);
    });

    const unlistenMenuOpenSettings = listen("menu-open-settings", () => {
      openSettingsWithAuth();
    });

    const unlistenMenuCheckForUpdates = listen("menu-check-for-updates", () => {
      void checkForUpdatesRef.current(false).then((result) => {
        if (result === null) {
          toast.error("Couldn't check for updates. Please try again later.");
          return;
        }

        if (result) {
          const nextVersion = updateInfoRef.current?.version;
          toast.success(
            nextVersion
              ? `Update available: v${nextVersion}`
              : "Update available",
          );
          return;
        }

        toast.message("Ida is up to date.");
      });
    });

    const SETTINGS_SECTIONS: readonly SettingsSection[] = [
      "profile",
      "application",
      "storage",
      "workspace",
      "members",
      "workflow",
      "calendar",
      "documentation",
      "integrations",
      "notifications",
      "system-prompt",
      "vocabulary",
      "acronyms",
      "shortcuts",
      "permissions",
      "appearance",
      "developer",
    ];

    const isSettingsSection = (value: unknown): value is SettingsSection =>
      typeof value === "string" &&
      (SETTINGS_SECTIONS as readonly string[]).includes(value);

    const unlistenMenuOpenSettingsSection = listen<string>(
      "menu-open-settings-section",
      (event) => {
        const section = event.payload;
        if (isSettingsSection(section)) {
          openSettingsWithAuth(section);
          return;
        }
        openSettingsWithAuth();
      },
    );

    const unlistenMenuStartRecording = listen(
      "menu-start-recording",
      async () => {
        try {
          // Create a new session silently
          const sessionId = await invoke<number>("create_session", {
            title: null,
            metadata: JSON.stringify({
              startTime: new Date().toISOString(),
            }),
          });

          setCurrentSessionId(sessionId);
          setCurrentSessionSlug(null);
          setAccountSessionNavigationScope(null);
          void navigateToSessionRoute(sessionId, String(sessionId));
          window.dispatchEvent(new CustomEvent("session-updated"));

          // Start recording
          !testMode && toggleCapture();
          toast.success("Recording started in new meeting");
        } catch (error) {
          console.error("Failed to start recording:", error);
          toastError("Failed to start recording");
        }
      },
    );

    // Meeting indicator toggle-record event
    const unlistenIndicatorToggle = listen(
      "meeting-indicator-toggle-record",
      async () => {
        toggleCapture();
      },
    );

    // Poll audio status and DB stats (desktop only — no audio capture in webapp).
    // Self-scheduling loops prevent bridge calls from piling up if the machine
    // sleeps, wakes, or the backend is briefly busy.
    let statusPollingStopped = false;
    let audioStatusTimer: number | null = null;
    let vectorStatsTimer: number | null = null;
    let audioStatusInFlight = false;
    let vectorStatsInFlight = false;

    const clearStatusTimer = (timer: number | null) => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };

    const scheduleAudioStatusPoll = (delayMs: number) => {
      if (statusPollingStopped || !isDesktop()) return;
      clearStatusTimer(audioStatusTimer);
      audioStatusTimer = window.setTimeout(() => {
        audioStatusTimer = null;
        void pollAudioStatus();
      }, delayMs);
    };

    const scheduleVectorStatsPoll = (delayMs: number) => {
      if (statusPollingStopped || !isDesktop()) return;
      clearStatusTimer(vectorStatsTimer);
      vectorStatsTimer = window.setTimeout(() => {
        vectorStatsTimer = null;
        void pollVectorStats();
      }, delayMs);
    };

    const getAudioPollDelay = (isCapturingNow: boolean) => {
      if (document.visibilityState !== "visible") {
        return isCapturingNow ? 500 : 5000;
      }
      return isCapturingNow ? 100 : 1000;
    };

    const pollAudioStatus = async () => {
      if (statusPollingStopped || audioStatusInFlight || !isDesktop()) return;
      audioStatusInFlight = true;
      let nextDelayMs = getAudioPollDelay(false);

      try {
        const status = await invoke<AudioStatus & { test_mode?: boolean }>(
          "get_audio_status",
        );
        if (statusPollingStopped) return;

        setIsCapturing(status.is_capturing);
        setAudioLevel(status.is_capturing ? status.audio_level : 0);
        setAudioSource(status.audio_source);
        setTestMode(status.test_mode || false);
        nextDelayMs = getAudioPollDelay(status.is_capturing);
      } catch (error) {
        console.error("Failed to get audio status:", error);
        nextDelayMs = 2000;
      } finally {
        audioStatusInFlight = false;
        scheduleAudioStatusPoll(nextDelayMs);
      }
    };

    const pollVectorStats = async () => {
      if (statusPollingStopped || vectorStatsInFlight || !isDesktop()) return;
      vectorStatsInFlight = true;
      const nextDelayMs =
        document.visibilityState === "visible" ? 10000 : 60000;

      try {
        const stats = await invoke<VectorDbStats>("get_vector_db_stats");
        if (!statusPollingStopped) {
          setDbStats(stats);
        }
      } catch (error) {
        console.error("Failed to get vector DB stats:", error);
      } finally {
        vectorStatsInFlight = false;
        scheduleVectorStatsPoll(nextDelayMs);
      }
    };

    const handleStatusVisibilityChange = () => {
      if (document.visibilityState !== "visible" || !isDesktop()) {
        return;
      }
      if (!audioStatusInFlight) {
        scheduleAudioStatusPoll(0);
      }
      if (!vectorStatsInFlight) {
        scheduleVectorStatsPoll(0);
      }
    };

    if (isDesktop()) {
      void pollAudioStatus();
      void pollVectorStats();
      document.addEventListener("visibilitychange", handleStatusVisibilityChange);
      window.addEventListener("focus", handleStatusVisibilityChange);
    }

    // Load system prompt on startup
    invoke<string>("get_system_prompt")
      .then((prompt) => setSystemPrompt(prompt))
      .catch((err) => console.error("Failed to load system prompt:", err));

    // Load default system prompt for comparison
    invoke<string>("get_default_system_prompt")
      .then((prompt) => setDefaultSystemPrompt(prompt))
      .catch((err) =>
        console.error("Failed to load default system prompt:", err),
      );

    invoke<string | null>("get_docs_base_url")
      .then((baseUrl) => {
        const stored = localStorage.getItem("docsBaseUrl") || "";

        if (baseUrl && baseUrl.length > 0) {
          setDocsBaseUrl(baseUrl);
        } else if (stored) {
          setDocsBaseUrl(stored);
          invoke("set_docs_base_url", { baseUrl: stored }).catch((syncErr) => {
            console.error("Failed to sync stored docs base URL:", syncErr);
          });
        } else {
          setDocsBaseUrl("");
        }
      })
      .catch((err) => {
        console.error("Failed to load docs base URL:", err);
        const stored = localStorage.getItem("docsBaseUrl") || "";
        if (stored) {
          setDocsBaseUrl(stored);
          invoke("set_docs_base_url", { baseUrl: stored }).catch((syncErr) => {
            console.error("Failed to sync stored docs base URL:", syncErr);
          });
        }
      });

    return () => {
      unlistenStreamingTranscript.then((fn) => fn()).catch(() => {});
      unlistenSpeakerRevision.then((fn) => fn()).catch(() => {});
      unlistenRecommendation.then((fn) => fn()).catch(() => {});
      unlistenOAuth.then((fn) => fn()).catch(() => {});
      unlistenDeepLink.then((fn) => fn()).catch(() => {});
      unlistenOAuthSignOut.then((fn) => fn()).catch(() => {});
      unlistenAuthExpired.then((fn) => fn()).catch(() => {});
      unlistenUserInfoUpdated.then((fn) => fn()).catch(() => {});
      unlistenLogs.then((fn) => fn()).catch(() => {});
      unlistenErrors.then((fn) => fn()).catch(() => {});
      unlistenAudioErrors.then((fn) => fn()).catch(() => {});
      unlistenIndexing.then((fn) => fn()).catch(() => {});
      unlistenIndexingProgress.then((fn) => fn()).catch(() => {});
      unlistenSyncCompleted.then((fn) => fn()).catch(() => {});
      unlistenInputDevice.then((fn) => fn()).catch(() => {});
      unlistenMenuNewSession.then((fn) => fn()).catch(() => {});
      unlistenTrayOpenSession.then((fn) => fn()).catch(() => {});
      unlistenMenuNewAccount.then((fn) => fn()).catch(() => {});
      unlistenMenuOpenSettings.then((fn) => fn()).catch(() => {});
      unlistenMenuCheckForUpdates.then((fn) => fn()).catch(() => {});
      unlistenMenuOpenSettingsSection.then((fn) => fn()).catch(() => {});
      unlistenMenuStartRecording.then((fn) => fn()).catch(() => {});
      unlistenIndicatorToggle.then((fn) => fn()).catch(() => {});
      statusPollingStopped = true;
      clearStatusTimer(audioStatusTimer);
      clearStatusTimer(vectorStatsTimer);
      document.removeEventListener("visibilitychange", handleStatusVisibilityChange);
      window.removeEventListener("focus", handleStatusVisibilityChange);
    };
  }, []);

  // Listen for realtime sync updates to refresh current session state
  // This ensures the detail view stays in sync when data changes from another machine
  useEffect(() => {
    let sessionRefreshTimer: number | null = null;

    const refreshCurrentSession = async () => {
      const sessionId = currentSessionIdRef.current;
      if (!sessionId) return;

      try {
        const sessionData = await invoke<{
          session: {
            id: EntityId;
            title: string | null;
            account_id: EntityId | null;
            account_name: string | null;
            calendar_event_id: string | null;
            calendar_event_summary: string | null;
          } | null;
        }>("get_session_data", { sessionId });

        if (sessionData.session) {
          // Patch the title into the sessions-list cache so derived
          // lookups pick up realtime changes.
          const realtimeTitle = sessionData.session.title || null;
          if (realtimeTitle && sessionId) {
            queryClient.setQueriesData<Session[]>(
              { queryKey: queryKeys.sessions.all },
              (old) =>
                mapSessionsInCachedQueryData(old, (s) =>
                  String(s.id) === String(sessionId)
                    ? { ...s, title: realtimeTitle }
                    : s,
                ) as Session[],
            );
          }
          // Patch account info into sessions-list cache for realtime sync.
          const rtAccountId = sessionData.session.account_id || null;
          const rtAccountName = sessionData.session.account_name || null;
          if ((rtAccountId || rtAccountName) && sessionId) {
            queryClient.setQueriesData<Session[]>(
              { queryKey: queryKeys.sessions.all },
              (old) =>
                mapSessionsInCachedQueryData(old, (s) =>
                  String(s.id) === String(sessionId)
                    ? {
                        ...s,
                        account_id: rtAccountId,
                        account_name: rtAccountName,
                      }
                    : s,
                ) as Session[],
            );
          }
          setCurrentSessionCalendarEventId(
            sessionData.session.calendar_event_id || null,
          );
          setCurrentSessionCalendarEventSummary(
            sessionData.session.calendar_event_summary || null,
          );
        }
      } catch (error) {
        console.error("[REALTIME] Failed to refresh current session:", error);
      }
    };

    const scheduleCurrentSessionRefresh = () => {
      if (sessionRefreshTimer !== null) {
        return;
      }

      sessionRefreshTimer = window.setTimeout(() => {
        sessionRefreshTimer = null;
        void refreshCurrentSession();
      }, 120);
    };

    const unlistenSyncDataChanged = listen<{
      reason?: string;
      domains?: Array<
        | "accounts"
        | "sessions"
        | "account_notes"
        | "session_notes"
        | "account_comments"
        | "pinned_resources"
        | "talk_tracks"
        | "vaults"
        | "sources"
        | "calendar"
        | "workspace"
      >;
    }>("sync-data-changed", (event) => {
      const domains = event.payload?.domains ?? [];
      if (domains.includes("sessions") || domains.includes("session_notes")) {
        scheduleCurrentSessionRefresh();
      }
      if (domains.includes("talk_tracks")) {
        console.log(
          "[REALTIME] sync-data-changed for talk_tracks, refreshing talk tracks list",
        );
        loadTalkTracks();
      }
    });

    const unlistenTalkTracksUpdated = listen("talk-tracks-updated", () => {
      console.log(
        "[APP] talk-tracks-updated event received, refreshing talk tracks list",
      );
      loadTalkTracks();
    });

    const unlistenWorkspaceVaultChanged = listen(
      "workspace-vault-changed",
      async () => {
        console.log(
          "[APP] workspace-vault-changed event received, refreshing talk tracks list and session context",
        );
        loadTalkTracks();
        let reconcileHadError = false;

        if (renderedNavSection === "accounts") {
          setViewingAccountNotesId(null);
          void navigateToAccountRoute(null);
        }

        setCurrentAccountId(null);
        setAccountSessionNavigationScope(null);

        if (renderedNavSection === "sessions" && viewingSessionId !== null) {
          void navigateToSessionRoute(null);
        }

        try {
          if (currentSessionId !== null) {
            const sessions =
              await invoke<SessionRouteRecord[]>("get_all_sessions");
            const currentStillVisible = sessions.some(
              (session) => session.id === currentSessionId,
            );
            if (!currentStillVisible) {
              setCurrentSessionId(null);
              setCurrentSessionSlug(null);
              setCurrentSessionCalendarEventId(null);
              setCurrentSessionCalendarEventSummary(null);
              setTranscriptTurns([]);
              setPinnedResources([]);
              setPartialTranscript("");
              setPartialWords([]);
              setPartialSpeaker(null);
              partialTranscriptRef.current = "";
              partialSpeakerRef.current = null;
              lastSpeakerRef.current = null;

              await invoke("set_current_session_id", { sessionId: null });
            }
          }
        } catch (error) {
          console.error(
            "[APP] Failed to reconcile session state after workspace vault switch:",
            error,
          );
          reconcileHadError = true;
        }

        completeWorkspaceSwitchTransition(reconcileHadError ? 0 : 220);

        void invoke("trigger_sync")
          .then(() => {
            console.log("[SYNC] Workspace switch sync bootstrap completed");
          })
          .catch((error) => {
            console.warn(
              "[SYNC] Workspace switch sync bootstrap failed (continuing transition):",
              error,
            );
          });
      },
    );

    return () => {
      if (sessionRefreshTimer !== null) {
        window.clearTimeout(sessionRefreshTimer);
      }
      unlistenSyncDataChanged.then((fn) => fn()).catch(() => {});
      unlistenTalkTracksUpdated.then((fn) => fn()).catch(() => {});
      unlistenWorkspaceVaultChanged.then((fn) => fn()).catch(() => {});
    };
  }, [
    completeWorkspaceSwitchTransition,
    loadTalkTracks,
    renderedNavSection,
    viewingSessionId,
    currentSessionId,
  ]);

  // Auto-resume pending chunk indexing on startup
  // This runs in the background even when not in the knowledge base view
  useEffect(() => {
    const autoResumePendingIndexing = async () => {
      try {
        const pending = await invoke<PendingSource[]>("check_pending_indexing");
        if (pending.length === 0) return;

        console.log(
          `[AUTO-RESUME] Found ${pending.length} sources with pending chunks`,
        );

        // Resume each pending source
        for (const source of pending) {
          toast.info(
            `Resuming indexing for "${source.source_name}" (${source.pending_count} chunks)...`,
            { id: `resume-${source.source_id}`, duration: 3000 },
          );

          try {
            await invoke<string>("resume_pending_indexing", {
              sourceId: source.source_id,
              vaultId: source.vault_id,
            });
            toast.success(`Finished indexing "${source.source_name}"`, {
              id: `resume-${source.source_id}`,
            });
          } catch (error) {
            console.error(
              `Failed to resume indexing for ${source.source_name}:`,
              error,
            );
            toastError(`Failed to resume indexing for "${source.source_name}"`);
          }
        }
      } catch (error) {
        console.error("Failed to check pending indexing:", error);
      }
    };

    // Delay to let the app initialize first
    const timer = setTimeout(autoResumePendingIndexing, 2000);
    return () => clearTimeout(timer);
  }, []);

  // Wire audio recording deps.
  audioRecordingDepsRef.current = {
    addLog,
    currentSessionId,
    setCurrentSessionId,
    setCurrentSessionSlug,
    setCurrentSessionCalendarEventId,
    setCurrentSessionCalendarEventSummary,
    openSessionRoute: (sessionId) => {
      if (sessionId === null) return;
      setAccountSessionNavigationScope(null);
      void navigateToSessionRoute(sessionId, String(sessionId));
    },
    setPartialTranscript,
    setPartialWords,
    setPartialSpeaker,
    partialSpeakerRef,
    partialTranscriptRef,
    partialTurnOrderRef,
    partialStreamInstanceIdRef,
    streamInstanceIdRef,
    processedTurnOrdersRef,
    lastUtteranceRef,
    lastEndOfTurnRef,
    telemetry: telemetry as any,
  };

  // Wire notes enhancement deps.
  notesEnhancementDepsRef.current = {
    currentSessionId,
    isCapturing,
    transcriptTurns,
    showNotes,
    navSection: renderedNavSection,
    onSessionNotesEnhanced: openTaskSuggestionsForEnhancedNotes,
  };

  const handleSuggestSessionTasks = useCallback(async () => {
    if (isCapturing) {
      toast.info("Stop recording before suggesting tasks");
      return;
    }

    const sessionId = viewingSessionId ?? currentSessionId;
    if (!sessionId) {
      toastError("No active meeting selected");
      return;
    }

    const hasTranscript = transcriptTurns.some((turn) => turn.text.trim().length > 0);
    if (!hasTranscript) {
      toastError("No transcript found for this meeting yet");
      return;
    }

    window.dispatchEvent(new CustomEvent("force-save-notes"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    const notesEditable = document.querySelector(
      ".notes-panel .notes-content-editable",
    ) as HTMLElement | null;
    const currentNotes = notesEditable?.innerText?.trim() ?? "";

    setTaskSuggestionReview((prev) => ({
      open: true,
      sessionId,
      notes: currentNotes,
      requestKey: prev.requestKey + 1,
    }));
    setAgentChatOpen(true);
  }, [currentSessionId, isCapturing, transcriptTurns, viewingSessionId]);

  const handleImportGongTranscript = useCallback(async () => {
    if (!currentSessionId || !currentSessionRecord?.vault_id) {
      toastError("No workspace meeting selected");
      return;
    }
    if (!currentSessionCalendarEventId) {
      toastError("Link this meeting to a calendar event first");
      return;
    }

    setIsImportingGongTranscript(true);
    try {
      const result = await invoke<GongSessionImportResult>(
        "import_gong_transcript",
        {
          sessionId: currentSessionId,
          vaultId: currentSessionRecord.vault_id,
        },
      );
      await refreshSession(currentSessionId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() });
      if (result.importedCalls === 0) {
        toast.message("Gong found the call, but its transcript is not ready yet");
      } else {
        toast.success(
          result.importedCalls === 1
            ? "Gong transcript imported"
            : `${result.importedCalls} Gong call transcripts imported`,
        );
      }
    } catch (error) {
      console.error("Failed to import Gong transcript:", error);
      const message = getErrorMessage(error);
      if (message.includes("No Gong call matched")) {
        toastError("No Gong call matched this calendar meeting");
      } else {
        toastError(message || "Failed to import Gong transcript");
      }
    } finally {
      setIsImportingGongTranscript(false);
    }
  }, [
    currentSessionCalendarEventId,
    currentSessionId,
    currentSessionRecord?.vault_id,
    refreshSession,
  ]);

  // Wire settings manager deps.
  settingsManagerDepsRef.current = {
    addLog,
    setSettingsSection,
    setLastOpenedSettingsSection,
    lastOpenedSettingsSection,
    navigateToSettingsSection: (section) => {
      void navigateToSettingsRoute(section);
    },
  };

  // Auth-gated wrapper around the hook's openSettings.
  const openSettingsWithAuth = (
    section?: SettingsSection,
    options?: { rememberSection?: boolean },
  ) => {
    if (!userInfo) {
      const hasEverLoggedIn =
        localStorage.getItem("hasEverLoggedIn") === "true";
      setLoginPromptReason(hasEverLoggedIn ? "expired" : "required");
      setShowLoginPrompt(true);
      return;
    }

    const rememberSection = options?.rememberSection ?? true;
    setPreviousNavSection((prev) =>
      renderedNavSection === "settings" ? prev : renderedNavSection,
    );
    if (section && !rememberSection) {
      // Open settings but don't remember the section.
      setSettingsSection(section);
      void navigateToSettingsRoute(section);
      return;
    }
    openSettings(section);
  };

  // Wire indexing deps.
  indexingDepsRef.current = {
    addLog,
    docsBaseUrl,
    openSettingsWithAuth: openSettingsWithAuth as any,
    setShowUrlIngestModal,
    setShowTextPasteModal,
    setShowTestModal,
    telemetry,
  };

  // Custom keyboard shortcuts with user-editable bindings
  const {
    shortcuts: customShortcuts,
    updateShortcut,
    resetShortcut,
    resetAllShortcuts,
    isCustomized,
    findConflict,
  } = useCustomShortcuts({ desktop: isDesktop() });
  const newTabShortcut = customShortcuts.find((shortcut) => shortcut.id === "new-tab");

  const leaveSettings = () => {
    if (workspaceTabs?.leaveSettings()) return;
    void navigateToSectionRoute(workspaceTabs ? "sessions" : previousNavSection);
  };

  // Map shortcut IDs to their action functions
  const shortcutActions: Record<string, () => void> = {
    // Recording
    "start-stop-recording": () => {
      // In test mode we still must allow stopping an active recording.
      if (isCapturing) {
        void toggleCapture();
        return;
      }

      if (!testMode) {
        void toggleCapture();
      }
    },
    "inject-test-transcription": () => setShowTestModal(true),

    // Navigation
    "show-keyboard-shortcuts": () => setShowShortcutsModal(true),
    "search-everything": () => setShowSearchModal(true),
    "open-settings": () => openSettingsWithAuth(),

    // Actions
    "new-task": () => {
      if (renderedNavSection === "settings") return;
      setShowNewTaskModal(true);
    },
    "toggle-logs-panel": () => {
      setDevMode(true);
      setShowLogsPanel((prev) => !prev);
    },

    // Documentation
    "index-documents": () => !isIndexing && handleIndexDocuments(),
    "ingest-url": () => {
      setUrlIngestMode("website");
      setShowUrlIngestModal(true);
    },
    "index-pasted-text": () => setShowTextPasteModal(true),

    // UI
    "toggle-notes-panel": () => {
      setShowNotes((prev) => {
        if (!prev && showMainPanel) setSidebarWidth(50);
        return !prev;
      });
    },
    "toggle-transcription-panel": () => {
      setShowTranscription((prev) => {
        if (!prev && showMainPanel) setSidebarWidth(50);
        return !prev;
      });
    },
    "show-recommendations-panel": () => {
      setShowMainPanel((prev) => {
        if (!prev) setSidebarWidth(50);
        return !prev;
      });
    },
    "toggle-agent-chat": () => setAgentChatOpen((prev) => !prev),
    "toggle-sources-panel": () => {
      if (renderedNavSection === "sources") {
        void navigateToSessionRoute(null);
        return;
      }
      void navigateToSectionRoute("sources");
    },
    "toggle-pinned-resources": () => setShowPinnedDropdown((prev) => !prev),
    "toggle-sidebar": () => layoutRef.current?.toggleSidebar(),
    "new-tab": openWorkspaceTab,
    "navigate-back": () => goBack(),
    "navigate-forward": () => goForward(),
    "navigate-previous-session": () => {
      void navigateSessionByOffset(-1);
    },
    "navigate-next-session": () => {
      void navigateSessionByOffset(1);
    },

    // General
    "close-modal": () => {
      requestCloseAllModals();
      cancelGooglePickerWait("Google Picker selection canceled.");
      closeAllModals();
      if (!isLinkingUpcomingCalendarEvent) {
        setShowLinkUpcomingCalendarModal(false);
      }
      setEditingAccountFromOverview(null);
      if (renderedNavSection === "settings") {
        leaveSettings();
      }
    },
    "edit-system-prompt": () => handleOpenPromptEditor(),
    "test-meeting-notification": () => triggerTestNotification(),
  };

  // Combine custom shortcut bindings with their actions
  const keyboardShortcuts: KeyboardShortcut[] = customShortcuts
    .filter((shortcut) => shortcut.id !== "new-tab" || workspaceTabs !== null)
    .map((shortcut) => ({
      ...shortcut,
      action: shortcutActions[shortcut.id] || (() => {}),
    }));

  // Enable keyboard shortcuts
  useKeyboardShortcuts({
    shortcuts: keyboardShortcuts,
    enabled: !showLoginPrompt,
  });

  const handleOpenLinkUpcomingCalendarModal = useCallback(async () => {
    if (!currentSessionId) {
      toastError("No active meeting to link");
      return;
    }

    setShowSessionCalendarMenu(false);
    setShowLinkUpcomingCalendarModal(true);
    setUpcomingCalendarEvents([]);
    setIsLoadingUpcomingCalendarEvents(true);

    try {
      const events = await getUpcomingCalendarEvents({ maxResults: 20 });
      setUpcomingCalendarEvents(events);
    } catch (error) {
      console.error("Failed to fetch upcoming calendar events:", error);
      toastError("Failed to fetch calendar events");
    } finally {
      setIsLoadingUpcomingCalendarEvents(false);
    }
  }, [currentSessionId]);

  const handleLinkUpcomingCalendarEvent = useCallback(
    async (event: CalendarEvent) => {
      if (!currentSessionId) {
        toastError("No active meeting to link");
        return;
      }

      setIsLinkingUpcomingCalendarEvent(true);
      try {
        await invoke("link_session_to_calendar_event", {
          sessionId: currentSessionId,
          eventId: event.id,
          eventSummary: event.summary,
          eventStart: event.start,
          eventEnd: event.end,
        });

        setLinkedSlot(event.start ? { eventId: event.id, start: event.start, end: event.end } : null);
        setCurrentSessionCalendarEventId(event.id);
        setCurrentSessionCalendarEventSummary(event.summary || null);
        queryClient.setQueriesData<Session[]>(
          { queryKey: queryKeys.sessions.all },
          (old) =>
            mapSessionsInCachedQueryData(old, (s) =>
              String(s.id) === String(currentSessionId)
                ? {
                    ...s,
                    calendar_event_id: event.id,
                    calendar_event_summary: event.summary || null,
                    calendar_event_start: event.start || null,
                    calendar_event_end: event.end || null,
                  }
                : s,
            ) as Session[],
        );
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sessions.all,
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.all,
        });
        setShowLinkUpcomingCalendarModal(false);
        toast.success("Calendar event linked");
      } catch (error) {
        console.error("Failed to link calendar event:", error);
        toastError("Failed to link calendar event");
      } finally {
        setIsLinkingUpcomingCalendarEvent(false);
      }
    },
    [
      currentSessionId,
      setCurrentSessionCalendarEventId,
      setCurrentSessionCalendarEventSummary,
    ],
  );

  const handleSessionCalendarAction = useCallback(async () => {
    if (!currentSessionId) return;

    if (!currentSessionCalendarEventId) {
      await handleOpenLinkUpcomingCalendarModal();
      return;
    }

    setShowSessionCalendarMenu(false);
    try {
      const result = await refreshLinkedCalendarEvent(
        currentSessionId,
        currentSessionCalendarEventId,
      );
      if (result.status === "unlinked") {
        setLinkedSlot(null);
        setCurrentSessionCalendarEventId(null);
        setCurrentSessionCalendarEventSummary(null);
        toastError("Calendar event was deleted. Meeting unlinked.");
        return;
      }
      if (result.event?.start) {
        setLinkedSlot({ eventId: result.event.id || currentSessionCalendarEventId, start: result.event.start, end: result.event.end });
      }
      if (result.event?.summary) {
        setCurrentSessionCalendarEventSummary(result.event.summary);
      }
      if (
        result.event?.id ||
        result.event?.summary ||
        result.event?.start ||
        result.event?.end
      ) {
        queryClient.setQueriesData<Session[]>(
          { queryKey: queryKeys.sessions.all },
          (old) =>
            mapSessionsInCachedQueryData(old, (s) =>
              String(s.id) === String(currentSessionId)
                ? {
                    ...s,
                    calendar_event_id: result.event?.id ?? s.calendar_event_id,
                    calendar_event_summary:
                      result.event?.summary ?? s.calendar_event_summary,
                    calendar_event_start:
                      result.event?.start ?? s.calendar_event_start,
                    calendar_event_end:
                      result.event?.end ?? s.calendar_event_end,
                  }
                : s,
            ) as Session[],
        );
      }
      if (result.event?.html_link) {
        openUrl(result.event.html_link);
      }
    } catch (err) {
      console.error("Failed to open calendar event:", err);
    }
  }, [
    currentSessionId,
    currentSessionCalendarEventId,
    handleOpenLinkUpcomingCalendarModal,
    setCurrentSessionCalendarEventId,
    setCurrentSessionCalendarEventSummary,
  ]);

  const handleUnlinkSessionCalendarEvent = useCallback(async () => {
    if (!currentSessionId || !currentSessionCalendarEventId) return;

    try {
      await invoke("unlink_session_from_calendar_event", {
        sessionId: currentSessionId,
      });

      setShowSessionCalendarMenu(false);
      setLinkedSlot(null);
      setCurrentSessionCalendarEventId(null);
      setCurrentSessionCalendarEventSummary(null);
      queryClient.setQueriesData<Session[]>(
        { queryKey: queryKeys.sessions.all },
        (old) =>
          mapSessionsInCachedQueryData(old, (s) =>
            String(s.id) === String(currentSessionId)
              ? {
                  ...s,
                  calendar_event_id: null,
                  calendar_event_summary: null,
                  calendar_event_start: null,
                  calendar_event_end: null,
                }
              : s,
          ) as Session[],
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
      toast.success("Calendar event unlinked");
    } catch (error) {
      console.error("Failed to unlink calendar event:", error);
      toastError("Failed to unlink calendar event");
    }
  }, [
    currentSessionCalendarEventId,
    currentSessionId,
    setCurrentSessionCalendarEventId,
    setCurrentSessionCalendarEventSummary,
  ]);

  const calculateSessionCalendarPopoverPosition = useCallback(() => {
    const anchor = sessionCalendarMenuRef.current;
    if (!anchor) return null;

    const rect = anchor.getBoundingClientRect();
    const viewportPadding = 8;
    const estimatedWidth = 260;
    const nextTop = rect.bottom + 6;
    const unclampedLeft = rect.right - estimatedWidth;
    const nextLeft = Math.max(
      viewportPadding,
      Math.min(
        unclampedLeft,
        window.innerWidth - estimatedWidth - viewportPadding,
      ),
    );
    const nextMaxHeight = Math.max(
      160,
      window.innerHeight - nextTop - viewportPadding,
    );

    return {
      top: nextTop,
      left: nextLeft,
      maxHeight: nextMaxHeight,
    };
  }, []);

  useEffect(() => {
    if (!showSessionCalendarMenu) return;

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        sessionCalendarMenuRef.current &&
        !sessionCalendarMenuRef.current.contains(target)
      ) {
        setShowSessionCalendarMenu(false);
      }
    };

    document.addEventListener("mousedown", handleOutsideClick);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [showSessionCalendarMenu]);

  useEffect(() => {
    if (!showSessionCalendarMenu || !currentSessionCalendarEventId) {
      setSessionCalendarPopoverPosition(null);
      return;
    }

    const updatePopoverPosition = () => {
      const nextPosition = calculateSessionCalendarPopoverPosition();
      if (!nextPosition) return;
      setSessionCalendarPopoverPosition(nextPosition);
    };

    updatePopoverPosition();
    window.addEventListener("resize", updatePopoverPosition);
    window.addEventListener("scroll", updatePopoverPosition, true);

    return () => {
      window.removeEventListener("resize", updatePopoverPosition);
      window.removeEventListener("scroll", updatePopoverPosition, true);
    };
  }, [
    showSessionCalendarMenu,
    currentSessionCalendarEventId,
    calculateSessionCalendarPopoverPosition,
  ]);

  useEffect(() => {
    if (
      hasMountedSessionsIndex ||
      !hasBootstrappedSessionsCache ||
      renderedNavSection === "accounts" ||
      renderedNavSection === "prospects" ||
      (!isWorkspaceNavigationFetched && !isWorkspaceNavigationError) ||
      !workspaceNavigationConfig.enabled_tabs.includes("sessions")
    ) {
      return;
    }

    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: IdleRequestCallback,
        options?: IdleRequestOptions,
      ) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let idleHandle: number | null = null;

    const warmMeetingsView = () => {
      // This mounts a large hidden view. Keep it interruptible and only begin
      // when the browser reports genuine idle time so active pointer feedback
      // in Accounts always wins over speculative pre-rendering.
      startTransition(() => setHasMountedSessionsIndex(true));
    };
    if (idleWindow.requestIdleCallback) {
      idleHandle = idleWindow.requestIdleCallback(warmMeetingsView);
    }

    return () => {
      if (idleHandle !== null) {
        idleWindow.cancelIdleCallback?.(idleHandle);
      }
    };
  }, [
    hasBootstrappedSessionsCache,
    hasMountedSessionsIndex,
    isWorkspaceNavigationError,
    isWorkspaceNavigationFetched,
    renderedNavSection,
    workspaceNavigationConfig.enabled_tabs,
  ]);

  const shouldRenderPersistentSessionsIndex =
    isSessionsIndexRoute &&
    !(
      activeWorkspaceVaultId &&
      (isWorkspaceNavigationFetched || isWorkspaceNavigationError) &&
      !workspaceNavigationConfig.enabled_tabs.includes("sessions")
    );

  const renderSessionsIndexContent = () => (
    <SessionCardsView
      isActive={shouldRenderPersistentSessionsIndex}
      onNewSession={(accountId) => {
        setNewSessionAccountId(accountId ?? null);
        setShowNewSessionModal(true);
      }}
      onViewSession={(sessionId, hint?: SessionNavigationHint) => {
        // Set switching state BEFORE changing view to prevent flash of stale content
        if (!entityIdsMatch(sessionId, currentSessionId)) {
          setIsSessionSwitching(true);
        }
        applySessionNavigationHint(hint);
        void navigateToSessionRoute(
          sessionId,
          hint?.routeId ??
            getSessionRouteIdFromCache(sessionId) ??
            hint?.slug ??
            null,
        );
      }}
      currentAccountId={currentAccountId}
      onClearAccountFilter={() => {
        setCurrentAccountId(null);
        setAccountSessionNavigationScope(null);
      }}
      onOpenCalendarSettings={() => {
        openSettingsWithAuth("calendar", { rememberSection: false });
      }}
      emptyStateReady={hasBootstrappedSessionsCache}
    />
  );

  // Render content based on navigation section
  const renderMainContent = () => {
    if (
      (renderedNavSection === "prospects" && !prospectsEnabled) ||
      (activeWorkspaceVaultId &&
        (isWorkspaceNavigationFetched || isWorkspaceNavigationError) &&
        isWorkspaceNavTabId(navigationTab) &&
        !workspaceNavigationConfig.enabled_tabs.includes(navigationTab))
    ) {
      return (
        <div
          className="session-workspace session-workspace--route-loading"
          aria-busy="true"
          aria-live="polite"
        >
          <div className="loading-orb-container">
            <div className="loading-orb" aria-hidden="true">
              <div className="orb-core" />
              <div className="orb-ring" />
            </div>
            <span className="loading-text">Opening workspace…</span>
          </div>
        </div>
      );
    }

    if (renderedNavSection === "home") {
      return (
        <HomePage onStartSessionRecording={handleStartHomeSessionRecording} />
      );
    }

    if (renderedNavSection === "prospects") {
      return (
        <ProspectsView
          key={currentPathname}
          onViewAccount={(accountId) => {
            void navigateToAccountRoute(accountId, { fromProspects: true });
          }}
        />
      );
    }

    if (renderedNavSection === "analytics") {
      return (
        <div className="analytics-panel-wrapper analytics-panel-wrapper--standard ui-fill">
          <UserInsightsDashboard
            onSelectAccount={(accountId) => {
              void navigateToAccountRoute(accountId);
            }}
          />
        </div>
      );
    }

    if (renderedNavSection === "placeholder") {
      return <WorkspacePlaceholderPage />;
    }

    // Admin-only Analytics dashboard
    if (renderedNavSection === "admin") {
      if (isAdminCheckPending) {
        return (
          <div className="analytics-panel-wrapper ui-fill">
            <div className="admin-loading-container">
              <div className="loading-orb" aria-hidden="true">
                <div className="orb-core" />
                <div className="orb-ring" />
              </div>
              <div className="admin-loading-text">Loading admin tools...</div>
            </div>
          </div>
        );
      }
      if (!isSuperAdmin) {
        return (
          <div style={{ padding: 16 }}>
            <h2>Admin</h2>
            <p>Access restricted to super admins.</p>
          </div>
        );
      }
      return (
        <div className="analytics-panel-wrapper ui-fill">
          <AdminAnalyticsDashboard />
        </div>
      );
    }
    if (renderedNavSection === "settings") {
      return (
        <div className="settings-panel-wrapper ui-fill">
          <SettingsView
            subscriptionStatus={billingVisible ? subscriptionStatus : null}
            billingWorkspaceId={billingWorkspaceId}
            activeSection={renderedSettingsSection}
            onSectionChange={handleSettingsSectionChange}
            onBack={leaveSettings}
            activeWorkspaceSlug={activeVaultSlug}
            userInfo={userInfo}
            dbStats={dbStats}
            docsBaseUrl={docsBaseUrl}
            editedPrompt={editedPrompt}
            savedPrompt={systemPrompt}
            defaultPrompt={defaultSystemPrompt}
            onEditedPromptChange={setEditedPrompt}
            onSavePrompt={handleSavePrompt}
            onResetPrompt={handleResetPrompt}
            onSaveDocsBaseUrl={handleSaveDocsBaseUrl}
            keyboardShortcuts={customShortcuts}
            onUpdateShortcut={updateShortcut}
            onResetShortcut={resetShortcut}
            onResetAllShortcuts={resetAllShortcuts}
            isShortcutCustomized={isCustomized}
            findShortcutConflict={findConflict}
            devMode={devMode}
            onToggleDevMode={() => {
              const nextDevMode = !devMode;
              setDevMode(nextDevMode);
              setShowLogsPanel(nextDevMode);
            }}
            syncDiagnosticsEnabled={syncDiagnosticsEnabled}
            onToggleSyncDiagnostics={() =>
              setSyncDiagnosticsEnabled((prev) => !prev)
            }
            theme={theme}
            onThemeChange={setTheme}
            bottomBarVisible={showBottomBar}
            onToggleBottomBar={() => setShowBottomBar((prev) => !prev)}
            useDefaultCursor={useDefaultCursor}
            onToggleDefaultCursor={() => setUseDefaultCursor(!useDefaultCursor)}
            assigneeAvatarStyle={assigneeAvatarStyle}
            onAssigneeAvatarStyleChange={setAssigneeAvatarStyle}
            updateStatus={updateStatus}
            updateInfo={updateInfo}
            currentVersion={currentVersion}
            onCheckForUpdates={handleManualUpdateCheck}
            updateProgress={updateProgress}
            onInstallUpdate={installUpdate}
            isSuperAdmin={isSuperAdmin}
            onResearchChatDeleted={(threadId) => {
              setChatThreads((threads) =>
                threads.filter((thread) => thread.id !== threadId),
              );
              setActiveChatThreadId((current) =>
                current === threadId ? null : current,
              );
            }}
          />
        </div>
      );
    }
    // Sources view
    if (renderedNavSection === "sources") {
      return (
        <div className="sources-panel-wrapper ui-fill">
          <SourcesPanel
            onBack={() => {
              void navigateToSessionRoute(null);
            }}
            onAddUrl={(vaultId) => {
              setIndexingVaultId(vaultId);
              setUrlIngestMode("website");
              setShowUrlIngestModal(true);
            }}
            onAddGoogleDoc={(vaultId) => {
              if (isDesktop()) {
                void handleOpenGoogleDocPicker(vaultId);
                return;
              }
              setIndexingVaultId(vaultId);
              setUrlIngestMode("google-doc");
              setShowUrlIngestModal(true);
            }}
            onAddFolder={(vaultId) => {
              setIndexingVaultId(vaultId);
              void handleIndexDocuments();
            }}
            onAddPaste={(vaultId) => {
              setIndexingVaultId(vaultId);
              setShowTextPasteModal(true);
            }}
            docsBaseUrl={docsBaseUrl}
            onOpenDocsSettings={() => openSettingsWithAuth("documentation")}
          />
        </div>
      );
    }

    // Talk Tracks index view - show list of all talk tracks
    if (renderedNavSection === "talk-tracks" && renderedTalkTrackId === null) {
      return (
        <TalkTracksCardsView
          talkTracks={talkTracks}
          onViewTalkTrack={(trackId) => {
            void navigateToTalkTrackRoute(trackId);
          }}
          onNewTalkTrack={async () => {
            try {
              const newId = await invoke<number>("create_talk_track", {
                title: "Untitled Track",
              });
              await loadTalkTracks();
              await navigateToTalkTrackRoute(newId);
            } catch (error) {
              console.error("Failed to create talk track:", error);
              toastError(
                `Failed to create talk track: ${getErrorMessage(error)}`,
              );
            }
          }}
          onDeleteTalkTrack={async (trackId) => {
            const confirmed = await askDialog("Delete this talk track?", {
              title: "Delete Talk Track",
              kind: "warning",
            });
            if (confirmed) {
              try {
                await invoke("delete_talk_track", { id: trackId });
                await loadTalkTracks();
              } catch (error) {
                console.error("Failed to delete talk track:", error);
                toastError(
                  `Failed to delete talk track: ${getErrorMessage(error)}`,
                );
              }
            }
          }}
          onRefreshTalkTracks={loadTalkTracks}
        />
      );
    }

    // Talk Tracks detail view - show editor for specific talk track
    if (renderedNavSection === "talk-tracks" && renderedTalkTrackId !== null) {
      return (
        <div className="talk-tracks-panel-wrapper ui-fill-col">
          <TalkTracksPage
            activeTalkTrackId={renderedTalkTrackId}
            talkTracks={talkTracks}
            onBackToIndex={() => {
              void navigateToTalkTrackRoute(null);
            }}
            onNewTalkTrack={async () => {
              try {
                const newId = await invoke<number>("create_talk_track", {
                  title: "Untitled Track",
                });
                await loadTalkTracks();
                await navigateToTalkTrackRoute(newId);
              } catch (error) {
                console.error("Failed to create talk track:", error);
                toastError(
                  `Failed to create talk track: ${getErrorMessage(error)}`,
                );
              }
            }}
            onRenameTalkTrack={async (trackId, newTitle) => {
              const trimmedTitle = newTitle.trim();
              if (!trimmedTitle) {
                return;
              }

              const previousTracks = talkTracks;
              setTalkTracks((current) =>
                current.map((track) =>
                  track.id === trackId
                    ? { ...track, title: trimmedTitle }
                    : track,
                ),
              );

              try {
                await invoke("update_talk_track_title", {
                  id: trackId,
                  title: trimmedTitle,
                });
              } catch (error) {
                setTalkTracks(previousTracks);
                console.error("Failed to rename talk track:", error);
                toastError(
                  `Failed to rename talk track: ${getErrorMessage(error)}`,
                );
              }
            }}
            onUpdateTalkTrackIcon={async (trackId, icon) => {
              const previousTracks = talkTracks;
              setTalkTracks((current) =>
                current.map((track) =>
                  track.id === trackId ? { ...track, icon } : track,
                ),
              );

              try {
                await invoke("update_talk_track_icon", { id: trackId, icon });
              } catch (error) {
                setTalkTracks(previousTracks);
                console.error("Failed to update talk track icon:", error);
                toastError(
                  `Failed to update talk track icon: ${getErrorMessage(error)}`,
                );
              }
            }}
            onRefreshTalkTracks={loadTalkTracks}
          />
        </div>
      );
    }

    // Accounts view - show account notes full page
    if (renderedNavSection === "accounts" && renderedAccountNotesId !== null) {
      return (
        <div className="account-panel-wrapper ui-fill">
          <AccountNotesPage
            accountId={renderedAccountNotesId}
            collectionLabel={companyFromProspects ? "Prospects" : "Accounts"}
            onClose={() => {
              setViewingAccountNotesId(null);
              void navigateToAccountRoute(null, { fromProspects: companyFromProspects });
            }}
            onBackToAccount={() => {
              void navigateToAccountRoute(renderedAccountNotesId, { fromProspects: companyFromProspects });
              setViewingAccountNotesId(null);
            }}
          />
        </div>
      );
    }

    if (renderedNavSection === "tasks") {
      return (
        <div className="account-panel-wrapper ui-fill">
          <AllAccountsTasks
            selectedTaskId={routeViewingTaskId}
            onSelectedTaskIdChange={(taskId) => {
              void handleTaskRouteChange(taskId);
            }}
            emptyStateReady={hasBootstrappedAccountsCache}
            initialFilterOption={
              tasksAccountFilter ? `account-${tasksAccountFilter}` : null
            }
            onOpenAccount={(accountId) => {
              setViewingAccountNotesId(null);
              setTasksAccountFilter(null);
              void navigateToAccountRoute(accountId);
            }}
          />
        </div>
      );
    }

    // Accounts view - show account overview if viewing specific account
    if (renderedNavSection === "accounts" && viewingAccountId !== null) {
      const accountOverviewRouteIdentifier =
        !isDesktop() && routeViewingAccountParam !== null
          ? routeViewingAccountParam
          : viewingAccountId;
      return (
        <div className="account-panel-wrapper ui-fill">
          <AccountOverview
            accountId={accountOverviewRouteIdentifier}
            prospectsEnabled={prospectsEnabled}
            collectionLabel={companyFromProspects ? "Prospects" : "Accounts"}
            onClose={() => {
              void navigateToAccountRoute(null, { fromProspects: companyFromProspects });
            }}
            onSessionSelect={(sessionId, hint?: SessionNavigationHint) => {
              // Set switching state BEFORE changing view to prevent flash of stale content
              if (!entityIdsMatch(sessionId, currentSessionId)) {
                setIsSessionSwitching(true);
              }
              applySessionNavigationHint(hint, viewingAccountId);
              void navigateToSessionRoute(
                sessionId,
                hint?.routeId ??
                  getSessionRouteIdFromCache(sessionId) ??
                  hint?.slug ??
                  null,
              );
            }}
            onEditAccount={(account) => {
              setEditingAccountFromOverview(account);
            }}
            assigneeAvatarStyle={assigneeAvatarStyle}
            onNewSession={(accountId) => {
              setNewSessionAccountId(accountId);
              setShowNewSessionModal(true);
            }}
            onOpenNotes={(accountId) => {
              setViewingAccountNotesId(accountId);
              void navigateToAccountRoute(accountId, { notes: true, fromProspects: companyFromProspects });
            }}
            onNavigateToSessions={(accountId) => {
              setCurrentAccountId(accountId);
              setAccountSessionNavigationScope(null);
              void navigateToSessionRoute(null); // Go to sessions index, not a specific session
            }}
            onOpenTaskDetail={(taskId) => {
              setViewingAccountNotesId(null);
              void handleTaskRouteChange(taskId);
            }}
            onViewAllTasks={(accountId) => {
              setViewingAccountNotesId(null);
              setTasksAccountFilter(String(accountId));
              void handleTaskRouteChange(null);
            }}
            onSelectAccount={(accountId) => {
              void navigateToAccountRoute(accountId);
            }}
          />
        </div>
      );
    }

    // Accounts view - show account cards grid
    if (renderedNavSection === "accounts") {
      return (
        <AccountCardsView
          prospectsEnabled={prospectsEnabled}
          onViewAccount={(accountId) => void navigateToAccountRoute(accountId)}
          onSelectAccount={(accountId) => {
            handleAccountSwitch(accountId);
            void navigateToSessionRoute(null);
          }}
          assigneeAvatarStyle={assigneeAvatarStyle}
          createAccountRequest={createAccountRequest}
          emptyStateReady={hasBootstrappedAccountsCache}
          activeAccountViewSlug={routeAccountViewSlug}
          activeVaultSlug={effectiveRouteVaultSlug}
          onNavigateToAccountView={(viewSlug, options) => {
            void navigateToAccountViewRoute(viewSlug, options);
          }}
        />
      );
    }

    // Doc Chat view - standalone documentation chat
    if (renderedNavSection === "chat") {
      const activeThread = chatThreads.find(
        (t) => t.id === renderedChatThreadId,
      );
      return (
        <div className="doc-chat-panel-wrapper ui-fill">
          <DocChatPanel
            threadId={renderedChatThreadId}
            threadTitle={activeThread?.title}
            initialContext={chatContext}
            onContextCleared={() => setChatContext(null)}
            onThreadCreated={(threadId) => {
              setActiveChatThreadId(threadId);
              loadChatThreads();
              void navigateToChatRoute(threadId);
            }}
            onThreadDeleted={() => {
              setActiveChatThreadId(null);
              loadChatThreads();
              void navigateToChatRoute(null);
            }}
            onBackToIndex={() => {
              setActiveChatThreadId(null);
              void navigateToChatRoute(null);
            }}
            onRenameThread={async (threadId, newTitle) => {
              try {
                await invoke("update_doc_chat_thread_title", {
                  threadId,
                  title: newTitle,
                });
                loadChatThreads();
              } catch (error) {
                console.error("Failed to rename thread:", error);
              }
            }}
          />
        </div>
      );
    }

    if (
      isSessionDetailRoute &&
      viewingSessionId === null &&
      hasResolvedInitialAuth &&
      !isResolvingRouteSession &&
      isRouteSessionMissing
    ) {
      return (
        <div className="session-workspace error-state-view">
          <div className="error-state-card">
            <ErrorStateAnimatedLogo />
            <h2 className="error-state-title">Meeting not found</h2>
            <p className="error-state-message">
              We couldn't find what you're looking for
            </p>
          </div>
        </div>
      );
    }

    if (isSessionDetailRoute && viewingSessionId === null) {
      return (
        <div
          className="session-workspace session-workspace--route-loading"
          aria-busy="true"
          aria-live="polite"
        >
          <div className="loading-orb-container">
            <div className="loading-orb" aria-hidden="true">
              <div className="orb-core" />
              <div className="orb-ring" />
            </div>
            <span className="loading-text">Loading meeting...</span>
          </div>
        </div>
      );
    }

    if (
      hasResolvedInitialAuth &&
      !isResolvingRouteEntity &&
      routeEntityNotFound
    ) {
      return (
        <div className="session-workspace">
          <div
            className="session-cards-empty-state"
            style={{ minHeight: "50vh" }}
          >
            <h2>404 - {routeEntityNotFound.kind} not found</h2>
            <p>
              The requested {routeEntityNotFound.kind} could not be found in
              this workspace.
            </p>
            <button
              className="new-session-btn"
              onClick={() => {
                setRouteEntityNotFound(null);
                switch (routeEntityNotFound.kind) {
                  case "account":
                    void navigateToAccountRoute(null, { fromProspects: companyFromProspects });
                    break;
                  case "task":
                    void handleTaskRouteChange(null);
                    break;
                  case "talk-track":
                    void navigateToTalkTrackRoute(null);
                    break;
                  case "chat-thread":
                    setActiveChatThreadId(null);
                    void navigateToChatRoute(null);
                    break;
                }
              }}
            >
              Back
            </button>
          </div>
        </div>
      );
    }

    // Sessions detail view - the main workspace with panels
    if (!isSessionDetailRoute) {
      return null;
    }

    return (
      <div
        className={`session-workspace ${isSessionSwitching ? "session-workspace--switching" : ""}`}
      >
        <header className="app-header">
          <div className="menu-bar">
            <div className="menu-left">
              <div className="sessions-breadcrumb-bar-inline">
                <div className="sessions-breadcrumb">
                  <button
                    className="sessions-breadcrumb__label"
                    onClick={() => {
                      void navigateToSessionRoute(null);
                    }}
                  >
                    Meetings
                  </button>
                  <span className="sessions-breadcrumb__sep">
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
                  <div className="sessions-breadcrumb__input-wrapper">
                    <span className="sessions-breadcrumb__pill-session-icon">
                      <SessionIcon width={12} height={12} />
                    </span>
                    {(() => {
                      const breadcrumbSessionId =
                        viewingSessionId ?? currentSessionId;
                      const breadcrumbTitle =
                        getSessionTitleFromCache(breadcrumbSessionId);
                      const breadcrumbText = editingSessionTitle
                        ? editingSessionTitleText
                        : breadcrumbTitle ||
                          (breadcrumbSessionId
                            ? UNTITLED_SESSION_LABEL
                            : "No Meeting");

                      return (
                        <>
                          <span className="sessions-breadcrumb__input-sizer">
                            {breadcrumbText}
                          </span>
                          <input
                            type="text"
                            size={1}
                            className="sessions-breadcrumb__pill-input"
                            value={breadcrumbText}
                            onChange={(e) =>
                              setEditingSessionTitleText(e.target.value)
                            }
                            onFocus={(e) => {
                              setEditingSessionTitle(true);
                              setEditingSessionTitleText(
                                breadcrumbTitle ||
                                  (breadcrumbSessionId
                                    ? UNTITLED_SESSION_LABEL
                                    : ""),
                              );
                              // Select all text on focus
                              e.target.select();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                handleSaveSessionTitle();
                                e.currentTarget.blur();
                              }
                              if (e.key === "Escape") {
                                setEditingSessionTitle(false);
                                e.currentTarget.blur();
                              }
                            }}
                            onBlur={handleSaveSessionTitle}
                          />
                        </>
                      );
                    })()}
                  </div>
                  {(() => {
                    const badgeSessionId = (viewingSessionId ??
                      currentSessionId) as NullableEntityId;
                    const badgeSession = getSessionFromCache(badgeSessionId);
                    const {
                      accountId: badgeAccountId,
                      accountName: badgeAccountName,
                    } = getSessionAccountFromCache(badgeSessionId);
                    const resolvedBadgeAccount =
                      badgeAccountId !== null && badgeAccountId !== undefined
                        ? headerSessionAccountOptions.find(
                            (account) =>
                              String(account.id) === String(badgeAccountId),
                          )
                        : null;
                    const badgeAccountLabel =
                      badgeAccountName ?? resolvedBadgeAccount?.name ?? null;
                    if (badgeSessionId === null) return null;
                    if (
                      badgeAccountId !== null &&
                      badgeAccountId !== undefined &&
                      badgeAccountLabel
                    ) {
                      return (
                        <Tooltip
                          content="View account details"
                          position="bottom"
                        >
                          <button
                            className="session-account-badge"
                            onClick={() => {
                              void navigateToAccountRoute(badgeAccountId);
                            }}
                          >
                            <SessionAccountLogo
                              key={badgeAccountId}
                              name={badgeAccountLabel}
                              domain={resolvedBadgeAccount?.domain ?? null}
                            />
                            <span className="session-account-badge-text">
                              {badgeAccountLabel}
                            </span>
                          </button>
                        </Tooltip>
                      );
                    }
                    if (badgeSession?.meeting_class === "internal") {
                      return (
                        <>
                          <SessionInternalBadge
                            workspace={activeWorkspaceBadgeIdentity}
                            variant="header"
                          />
                          <div
                            className="session-account-link-picker session-account-link-picker--header"
                            onClick={(event) => event.stopPropagation()}
                            onMouseDown={(event) => event.stopPropagation()}
                          >
                            <AccountDropdownPicker
                              options={headerSessionAccountOptions}
                              value={null}
                              onChange={(accountId) => {
                                void handleAddAccountToHeaderSession(accountId);
                              }}
                              disabled={isAddingHeaderSessionAccount}
                              includeNoneOption={false}
                              placeholder="Add account"
                            />
                          </div>
                        </>
                      );
                    }
                    return null;
                  })()}
                  {!isCapturing &&
                    renderedNavSection === "sessions" &&
                    viewingSessionId !== null &&
                    (hasTranscriptForEnhancement || hasLocalPreservedNotesForSession) &&
                    currentSessionId !== null && (
                      <SessionNotesAiActions
                        key={viewingSessionId}
                        canEnhanceNotes={canShowEnhanceAction}
                        canSuggestTasks={hasTranscriptForEnhancement}
                        hasRestorableNotes={hasLocalPreservedNotesForSession}
                        isEnhancingNotes={isEnhancingSessionNotes}
                        onEnhanceNotes={handleEnhanceSessionNotes}
                        onSuggestTasks={handleSuggestSessionTasks}
                        onRestoreNotes={handleRestorePreservedNotes}
                      />
                    )}
                  <SessionDetailNavigationControls
                    canSelectPreviousSession={
                      sessionDetailNavigationAvailability.previous
                    }
                    canSelectNextSession={sessionDetailNavigationAvailability.next}
                    onPreviousSession={() => {
                      void navigateSessionByOffset(-1);
                    }}
                    onNextSession={() => {
                      void navigateSessionByOffset(1);
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="menu-center"></div>
            <div className="menu-right">
              <HeaderActionRow className="session-actions-bar">
                <PresenceAvatars maxVisible={3} className="session-presence" />
                <div
                  className="session-calendar-menu"
                  ref={sessionCalendarMenuRef}
                >
                  <HeaderActionButton
                    label={
                      currentSessionCalendarEventId
                        ? "Calendar actions"
                        : "Link upcoming event"
                    }
                    icon={<CalendarIcon />}
                    selected={showSessionCalendarMenu}
                    onClick={() => {
                      if (currentSessionCalendarEventId) {
                        if (showSessionCalendarMenu) {
                          setShowSessionCalendarMenu(false);
                          return;
                        }

                        const nextPosition =
                          calculateSessionCalendarPopoverPosition();
                        if (!nextPosition) return;
                        setSessionCalendarPopoverPosition(nextPosition);
                        setShowSessionCalendarMenu(true);
                        return;
                      }
                      void handleOpenLinkUpcomingCalendarModal();
                    }}
                    disabled={
                      !currentSessionId || isLinkingUpcomingCalendarEvent
                    }
                    aria-expanded={showSessionCalendarMenu}
                    aria-haspopup={currentSessionCalendarEventId ? "menu" : undefined}
                  />

                  {showSessionCalendarMenu &&
                    currentSessionCalendarEventId &&
                    sessionCalendarPopoverPosition && (
                      <div
                        className="session-calendar-menu__popover session-calendar-menu__popover--floating"
                        style={{
                          top: `${sessionCalendarPopoverPosition.top}px`,
                          left: `${sessionCalendarPopoverPosition.left}px`,
                          maxHeight: `${sessionCalendarPopoverPosition.maxHeight}px`,
                        }}
                        role="menu"
                      >
                        {currentSessionCalendarEventId ? (
                          <>
                            {(currentSessionCalendarEventSummary ||
                              linkedMeetingTimeLabel) && (
                              <div className="session-calendar-menu__meta">
                                {currentSessionCalendarEventSummary && (
                                  <div className="session-calendar-menu__meta-title">
                                    {currentSessionCalendarEventSummary}
                                  </div>
                                )}
                                {linkedMeetingTimeLabel && (
                                  <div className="session-calendar-menu__meta-time">
                                    {linkedMeetingTimeLabel}
                                  </div>
                                )}
                              </div>
                            )}
                            <button
                              className="session-calendar-menu__item"
                              onClick={() => {
                                void handleSessionCalendarAction();
                              }}
                              role="menuitem"
                            >
                              Open calendar event
                            </button>
                            <button
                              className="session-calendar-menu__item session-calendar-menu__item--danger"
                              onClick={() => {
                                void handleUnlinkSessionCalendarEvent();
                              }}
                              role="menuitem"
                            >
                              Unlink event
                            </button>
                          </>
                        ) : (
                          <button
                            className="session-calendar-menu__item"
                            onClick={() => {
                              void handleOpenLinkUpcomingCalendarModal();
                            }}
                            role="menuitem"
                          >
                            Link upcoming event
                          </button>
                        )}
                      </div>
                    )}
                </div>
                <HeaderActionButton
                  label="Copy meeting link"
                  icon={<LinkIcon />}
                  onClick={handleCopySessionLink}
                />

                <PinnedResourcesDropdown
                  pinnedResources={pinnedResources}
                  onUnpin={unpinResource}
                  onRename={renamePinnedResource}
                  onAddLink={(url, title) => {
                    pinResource({
                      type: "source",
                      title,
                      content: "",
                      url,
                      timestamp: new Date().toISOString(),
                    });
                  }}
                  isOpen={showPinnedDropdown}
                  onOpenChange={setShowPinnedDropdown}
                />
                <HeaderActionGroup label="Meeting panels">
                  <ShortcutChip label="Notes" shortcut="⌘1" position="bottom">
                    <HeaderActionButton
                      label="Notes"
                      tooltip={null}
                      icon={<PencilIcon />}
                      selected={showNotes}
                      aria-pressed={showNotes}
                      onClick={() => {
                        setShowNotes((prev) => {
                          if (!prev && showMainPanel) setSidebarWidth(50);
                          return !prev;
                        });
                      }}
                    />
                  </ShortcutChip>
                  <ShortcutChip
                    label="Transcription"
                    shortcut="⌘2"
                    position="bottom"
                  >
                    <HeaderActionButton
                      label="Transcription"
                      tooltip={null}
                      icon={<TranscriptIcon />}
                      selected={showTranscription}
                      aria-pressed={showTranscription}
                      onClick={() => {
                        setShowTranscription((prev) => {
                          if (!prev && showMainPanel) setSidebarWidth(50);
                          return !prev;
                        });
                      }}
                    />
                  </ShortcutChip>
                  <ShortcutChip
                    label="Recommendations"
                    shortcut="⌘3"
                    position="bottom"
                  >
                    <HeaderActionButton
                      label="Recommendations"
                      tooltip={null}
                      icon={
                        <IdaFullIcon
                          width={12}
                          height={12}
                          className="recommendations-toggle-icon"
                        />
                      }
                      selected={showMainPanel}
                      aria-pressed={showMainPanel}
                      onClick={() => {
                        setShowMainPanel((prev) => {
                          if (!prev) setSidebarWidth(50);
                          return !prev;
                        });
                      }}
                    />
                  </ShortcutChip>
                </HeaderActionGroup>
                {isDesktop() && (
                  <HeaderActionButton
                    label={isCapturing ? "Stop" : "Record"}
                    icon={isCapturing ? <StopIcon /> : <RecordIcon />}
                    iconOnly={false}
                    tone={isCapturing ? "danger" : "primary"}
                    onClick={toggleCapture}
                    className="session-record-btn"
                    disabled={testMode && !isCapturing}
                    aria-label={isCapturing ? "Stop recording" : "Start recording"}
                  />
                )}
              </HeaderActionRow>
            </div>
          </div>
        </header>
        <div className="main-layout">
          <div
            ref={workspaceRef}
            className={`workspace ${
              !showNotes && !showTranscription ? "no-sidebar" : ""
            } ${!showMainPanel ? "no-main-panel" : ""} ${
              showNotes && showTranscription ? "sidebar-split" : ""
            }`}
          >
            {/* Left Sidebar - Notes and/or Transcription */}
            {(showNotes || showTranscription) && (
              <div
                className="sidebar-panels"
                style={
                  showMainPanel ? { flex: `0 0 ${sidebarWidth}%` } : undefined
                }
              >
                {/* Notes Panel */}
                {showNotes && (
                  <section
                    className={`panel notes-panel ${
                      showTranscription ? "in-sidebar" : ""
                    } ${isEnhancingSessionNotes ? "notes-panel--enhancing" : ""} ${
                      isEnhanceNotesLanding ? "notes-panel--landing" : ""
                    }`}
                  >
                    {(() => {
                      const notesSessionId =
                        viewingSessionId ?? currentSessionId;
                      const notesSessionName =
                        getSessionTitleFromCache(notesSessionId) ?? undefined;
                      const matchingInitialSessionNote =
                        currentSessionNote &&
                        notesSessionId !== null &&
                        entityIdsMatch(currentSessionNote.sessionId, notesSessionId)
                          ? currentSessionNote
                          : null;
                      const isNotesSessionPending =
                        Boolean(notesSessionId) &&
                        (isSessionNoteLoading ||
                          (viewingSessionId !== null &&
                            !entityIdsMatch(viewingSessionId, currentSessionId)));
                      return (
                        <>
                          <div className="panel-header">
                            <h2>Notes</h2>
                          </div>
                          <NotesEditor
                            key={notesSessionId ?? "no-session"}
                            sessionId={notesSessionId ?? undefined}
                            initialSessionNote={matchingInitialSessionNote}
                            sessionName={notesSessionName}
                            hasTranscript={transcriptTurns.length > 0}
                            suppressEmptyPlaceholder={isNotesSessionPending}
                          />
                        </>
                      );
                    })()}
                    {isEnhancingSessionNotes && (
                      <div
                        className="notes-enhance-overlay notes-enhance-overlay--skeleton"
                        aria-live="polite"
                        aria-hidden="true"
                      >
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--title" />
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--long" />
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--med" />
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--short" />
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--long" />
                        <div className="notes-enhance-overlay__line notes-enhance-overlay__line--med" />
                      </div>
                    )}
                  </section>
                )}

                {/* Live Transcription */}
                {showTranscription && (
                  <TranscriptionPanel
                    transcriptTurns={transcriptTurns}
                    partialTranscript={partialTranscript}
                    partialWords={partialWords}
                    partialSpeaker={partialSpeaker}
                    speakerScope={
                      !isSessionSwitching &&
                      currentSessionId !== null &&
                      (viewingSessionId === null || entityIdsMatch(viewingSessionId, currentSessionId)) &&
                      transcriptSpeakerVaultId &&
                      userInfo?.email
                        ? {
                            sessionId: currentSessionId,
                            vaultId: transcriptSpeakerVaultId,
                            viewerEmail: userInfo.email,
                            accountId: currentSessionRecord?.account_id,
                            accountName: currentSessionAccountName,
                          }
                        : null
                    }
                    allowSpeakerEditing={!adminWorkspaceAccess}
                    onExport={async (lines) => {
                      if (lines.length === 0) {
                        toastError("Nothing to export");
                        return;
                      }

                      const baseName = (currentSessionTitle || "session")
                        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
                        .trim();

                      try {
                        const filePath = await saveDialog({
                          defaultPath: `${baseName || "session"}-transcription.md`,
                          filters: [{ name: "Markdown", extensions: ["md"] }],
                        });

                        if (!filePath) {
                          return;
                        }

                        const now = new Date();
                        const sessionTitle =
                          (currentSessionTitle || "Meeting").trim() ||
                          "Meeting";
                        const markdownContent = [
                          `# ${sessionTitle} Transcription`,
                          "",
                          "## Metadata",
                          `- Exported at: ${now.toISOString()}`,
                          `- Exported at (local): ${now.toLocaleString()}`,
                          "",
                          "## Transcript",
                          "",
                          lines.join("\n"),
                          "",
                        ].join("\n");

                        await invoke("export_markdown_to_file", {
                          path: filePath,
                          content: markdownContent,
                        });
                        toast.success("Transcription exported as markdown");
                      } catch (error) {
                        console.error("Failed to export transcription:", error);
                        toastError("Failed to export transcription");
                      }
                    }}
                    onImportFromGong={handleImportGongTranscript}
                    canImportFromGong={Boolean(
                      currentSessionId &&
                        currentSessionCalendarEventId &&
                        currentSessionRecord?.vault_id,
                    )}
                    isImportingFromGong={isImportingGongTranscript}
                    onClear={async () => {
                      const confirmed = await askDialog(
                        "Clear all transcription text? This will permanently delete the transcription history from the database.",
                        { title: "Clear Transcription", kind: "warning" },
                      );
                      if (confirmed && currentSessionId !== null) {
                        try {
                          await invoke("clear_session_transcriptions", {
                            sessionId: currentSessionId,
                          });
                          setTranscriptTurns([]);
                          setPartialTranscript("");
                          setPartialWords([]);
                          toast.success("Transcription cleared");
                        } catch (error) {
                          console.error(
                            "Failed to clear transcriptions:",
                            error,
                          );
                          toastError("Failed to clear transcription");
                        }
                      }
                    }}
                    isVisible={true}
                    inSidebar={showNotes}
                  />
                )}
              </div>
            )}

            {/* Resizable Divider */}
            {(showNotes || showTranscription) && showMainPanel && (
              <div
                className="panel-resize-divider"
                onMouseDown={handleDividerMouseDown}
                onDoubleClick={() => setSidebarWidth(50)}
              />
            )}

            {/* Main Panel - Recommendations */}
            {showMainPanel && (
              <section className="panel main-panel">
                <div className="panel-header">
                  <h2>Recommendations</h2>
                  <button
                    onClick={() => {
                      setRecommendations([]);
                      toast.success("Recommendations cleared");
                    }}
                    className="clear-btn"
                    disabled={recommendations.length === 0}
                  >
                    Clear
                  </button>
                </div>
                <RecommendationsPanel
                  recommendations={recommendations}
                  isPinned={isPinned}
                  pinnedResources={pinnedResources}
                  pinResource={pinResource}
                  unpinResource={unpinResource}
                />
              </section>
            )}
          </div>

          {/* Test Mode Modal */}
          {showTestModal && (
            <TestModal
              testInput={testInput}
              setTestInput={setTestInput}
              onSubmit={handleTestSubmit}
              onClose={() => setShowTestModal(false)}
            />
          )}
        </div>{" "}
        {/* End of main-layout */}
      </div>
    );
  };

  const bottomBarElement = (
    <BottomBar
      inputDeviceName={inputDeviceName}
      isCapturing={isCapturing}
      audioLevel={audioLevel}
      inputDeviceLevel={inputDeviceLevel}
      showInputDeviceDropdown={showInputDeviceDropdown}
      onToggleDropdown={() =>
        setShowInputDeviceDropdown(!showInputDeviceDropdown)
      }
      dropdownRef={inputDeviceDropdownRef}
      isAuthenticated={userInfo !== null}
      subscriptionStatus={billingVisible ? subscriptionStatus : null}
      isSuperAdmin={isSuperAdmin}
      onOpenSubscription={() => setShowSubscriptionModal(true)}
      onOpenBugReport={() => setShowBugReportModal(true)}
      onOpenCloudSyncSettings={() => openSettingsWithAuth("workspace")}
      showReadOnlyWorkspaceBadge={showReadOnlyWorkspaceBadge}
      syncDiagnosticsEnabled={syncDiagnosticsEnabled}
    />
  );

  const shouldShowWorkspaceUnauthorizedPage = Boolean(
    workspaceAccessError &&
    userInfo !== null &&
    !showLoginPrompt,
  );
  const workspaceSetupModalOpen =
    isWorkspaceSetupJoinRoute || isWorkspaceSetupCreateRoute;
  const isSetupOnboardingActive =
    isWorkspaceSetupRouteActive || showProfileOnboardingSplash;
  const workspaceSetupFlowIsRequired = isWorkspaceSetupRequired;
  const workspaceSetupJoinEnabled =
    isWorkspaceSetupRequired || isWorkspaceSetupJoinRoute;
  const shouldRenderWorkspaceShell =
    !isSetupOnboardingActive &&
    !isAuthRouteActive &&
    Boolean(effectiveRouteVaultSlug);

  const handleSubscriptionResultContinue = useCallback(() => {
    if (activeVaultSlug) {
      void navigate({
        to: "/$vaultSlug/settings/$settingsSection",
        params: { vaultSlug: activeVaultSlug, settingsSection: "profile" },
        replace: true,
      });
      return;
    }

    window.location.assign("/");
  }, [activeVaultSlug, navigate]);

  const openCreateWorkspaceFlow = useCallback(() => {
    rememberWorkspaceSetupReturnTarget();
    setIsWorkspaceSetupRequired(false);
    void navigate({ to: "/setup/workspace/new" });
  }, [navigate, rememberWorkspaceSetupReturnTarget]);

  const closeWorkspaceSetupFlow = useCallback(() => {
    setShowCreateWorkspaceSplash(false);

    if (!isWorkspaceSetupRouteActive) return;
    if (workspaceSetupFlowIsRequired) return;
    // Profile onboarding is the next step of the setup flow — don't yank the
    // user back to a workspace shell or reload while it's pending.
    if (showProfileOnboardingSplash) return;

    if (restoreWorkspaceSetupReturnTarget()) {
      return;
    }

    if (activeVaultSlug) {
      void navigate({
        to: "/$vaultSlug/sessions",
        params: { vaultSlug: activeVaultSlug },
        replace: true,
      });
      return;
    }

    window.location.assign("/");
  }, [
    activeVaultSlug,
    isWorkspaceSetupRouteActive,
    navigate,
    restoreWorkspaceSetupReturnTarget,
    showProfileOnboardingSplash,
    workspaceSetupFlowIsRequired,
  ]);

  const navigateToVaultAfterSetup = useCallback(
    async (vaultSlug: string, vaultId?: string) => {
      setActiveVaultSlug(vaultSlug);

      // Prefer explicit vault-id activation from workspace create/join flow.
      // This avoids slug/cloud-registration races during first navigation.
      let activatedTargetWorkspace = false;
      if (vaultId) {
        try {
          const isTargetActive = async (): Promise<boolean> => {
            const workspaceConfig = await invoke<{
              active_vaults?: Array<{ vault_id?: string | null }>;
            }>("get_workspace_config").catch(() => null);

            return workspaceConfig?.active_vaults?.[0]?.vault_id === vaultId;
          };

          for (let attempt = 0; attempt < 4; attempt += 1) {
            await invoke("set_active_vaults", {
              activeVaults: [
                {
                  vault_id: vaultId,
                  enabled_for_chat: true,
                  enabled_for_recommendations: true,
                  priority: 1,
                },
              ],
            });

            if (await isTargetActive()) {
              queryClient.setQueryData<{
                active_vaults: Array<{ vault_id: string }>;
              }>(queryKeys.workspaceConfig.all, {
                active_vaults: [{ vault_id: vaultId }],
              });
              activatedTargetWorkspace = true;
              break;
            }

            await new Promise<void>((resolve) => {
              window.setTimeout(resolve, 120 * (attempt + 1));
            });
          }
        } catch (error) {
          console.warn(
            "[STARTUP] Unable to activate target workspace by vault id during setup navigation:",
            vaultId,
            error,
          );
        }
      }

      if (!activatedTargetWorkspace) {
        // Fallback for flows without explicit vault id.
        activatedTargetWorkspace = await ensureActiveWorkspaceVault(vaultSlug, {
          requireExplicitChoice: false,
        }).catch(() => false);
      }

      if (!activatedTargetWorkspace) {
        console.warn(
          "[STARTUP] Unable to activate target workspace during setup navigation:",
          vaultSlug,
        );
      }

      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.workspaceConfig.all,
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all }),
      ]);

      // Prime caches before route transition to avoid stale first render.
      try {
        const resolvedActiveVaultId =
          vaultId ??
          (await invoke<{
            active_vaults?: Array<{ vault_id?: string | null }>;
          }>("get_workspace_config").then(
            (workspaceConfig) =>
              workspaceConfig?.active_vaults?.[0]?.vault_id ?? null,
          ));

        if (resolvedActiveVaultId) {
          const freshSessions = await invoke<SessionRouteRecord[]>(
            "get_all_sessions",
            {
              includeShared: false,
            },
          ).catch(() => []);

          if (freshSessions.length > 0) {
            queryClient.setQueryData(
              [...queryKeys.sessions.list(), resolvedActiveVaultId, "mineOnly"],
              freshSessions,
            );
            queryClient.setQueryData(
              [
                ...queryKeys.sessions.list(),
                resolvedActiveVaultId,
                "includeShared",
              ],
              freshSessions,
            );
            queryClient.setQueryData(
              [...queryKeys.sessions.list(), "route", vaultSlug],
              freshSessions,
            );
          } else {
            // Avoid freezing an empty first-read result in cache; let the
            // destination route fetch live data immediately.
            queryClient.removeQueries({
              queryKey: [
                ...queryKeys.sessions.list(),
                resolvedActiveVaultId,
                "mineOnly",
              ],
              exact: true,
            });
            queryClient.removeQueries({
              queryKey: [
                ...queryKeys.sessions.list(),
                resolvedActiveVaultId,
                "includeShared",
              ],
              exact: true,
            });
          }
        }
      } catch (error) {
        console.warn(
          "[STARTUP] Failed to prime sessions cache for workspace setup navigation:",
          error,
        );
      }

      setHasBootstrappedSessionsCache(true);
      setHasBootstrappedAccountsCache(true);

      void navigate({
        to: "/$vaultSlug/sessions",
        params: { vaultSlug },
        replace: true,
      });
    },
    [ensureActiveWorkspaceVault, navigate, setActiveVaultSlug],
  );

  // Triggered by LeftNav (and any other surface that lets the user pick a
  // different workspace from the active one). The Tauri command runs in
  // parallel inside LeftNav, but the URL update has to happen here because
  // the activeVaultSlug-driven navigation effect intentionally skips writes
  // while the URL slug and the resolved slug disagree (that branch exists to
  // protect bootstrap, where the URL is authoritative). Without an explicit
  // navigate here the URL keeps the old slug, so right-click → reload sends
  // the user back to the previous workspace.
  const handleWorkspaceSwitch = useCallback(
    (payload: {
      vaultId: string;
      vaultSlug: string | null;
      vaultName: string | null;
    }) => {
      const targetSlug = normalizeVaultSlug(payload.vaultSlug);
      if (!targetSlug) return;
      setActiveVaultSlug(targetSlug);
      void navigate({
        to: "/$vaultSlug/sessions",
        params: { vaultSlug: targetSlug },
        replace: true,
      });
    },
    [navigate],
  );

  const handleAdminWorkspaceSwitch = useCallback(
    async (payload: {
      vaultId: string;
      vaultSlug: string | null;
      vaultName: string | null;
    }) => {
      const targetSlug = normalizeVaultSlug(payload.vaultSlug);
      await exitAdminWorkspaceAccess({
        vaultId: payload.vaultId,
        returnPath: targetSlug
          ? `/${encodeURIComponent(targetSlug)}/sessions`
          : "/",
      });
    },
    [exitAdminWorkspaceAccess],
  );

  const completeWorkspaceSetupFlow = useCallback(
    (workspace?: {
      vaultSlug: string;
      vaultId?: string;
      source?: "created" | "joined";
    }) => {
      setHasJoinedWorkspaceVault(true);
      setIsWorkspaceSetupRequired(false);
      setShowCreateWorkspaceSplash(false);

      const shouldShowProfileOnboarding =
        workspace?.source === "created" ||
        workspace?.source === "joined" ||
        isUserProfileOnboardingRequired(userInfo);

      // If we were given the newly-created workspace slug, navigate straight
      // to it instead of restoring the previous (old-workspace) return target.
      if (workspace?.vaultSlug) {
        // Discard any stale return target so it doesn't interfere later.
        sessionStorage.removeItem(WORKSPACE_SETUP_RETURN_TO_STORAGE_KEY);

        if (
          workspace.source === "created" &&
          isDesktop() &&
          workspace.vaultId
        ) {
          const shouldStartBootstrap =
            pendingWorkspaceBootstrapVaultIdRef.current !== workspace.vaultId ||
            !pendingWorkspaceBootstrapPromiseRef.current;

          if (shouldStartBootstrap) {
            pendingWorkspaceBootstrapVaultIdRef.current = workspace.vaultId;
            const bootstrapPromise = (async () => {
              const runWithTimeout = async (
                command:
                  | "sync_calendar_event_times"
                  | "auto_link_calendar_events",
                timeoutMs: number,
              ): Promise<boolean> => {
                let timeoutId: number | null = null;
                try {
                  const runPromise = (
                    command === "sync_calendar_event_times"
                      ? syncCalendarEventTimes()
                      : autoLinkCalendarEvents()
                  ).then(() => true);
                  const timeoutPromise = new Promise<boolean>((resolve) => {
                    timeoutId = window.setTimeout(
                      () => resolve(false),
                      timeoutMs,
                    );
                  });
                  return await Promise.race([runPromise, timeoutPromise]);
                } catch (error) {
                  console.warn(
                    `[workspace-setup] ${command} failed during profile bootstrap:`,
                    error,
                  );
                  return false;
                } finally {
                  if (timeoutId !== null) {
                    window.clearTimeout(timeoutId);
                  }
                }
              };

              try {
                await invoke("set_active_vaults", {
                  activeVaults: [
                    {
                      vault_id: workspace.vaultId,
                      enabled_for_chat: true,
                      enabled_for_recommendations: true,
                      priority: 1,
                    },
                  ],
                });
              } catch (error) {
                console.warn(
                  "[workspace-setup] Failed to re-affirm active workspace before profile bootstrap:",
                  error,
                );
              }

              const calendarSyncCompleted = await runWithTimeout(
                "sync_calendar_event_times",
                12_000,
              );
              if (!calendarSyncCompleted) {
                console.warn(
                  "[workspace-setup] sync_calendar_event_times timed out during profile bootstrap",
                );
              }

              const autoLinkCompleted = await runWithTimeout(
                "auto_link_calendar_events",
                15_000,
              );
              if (!autoLinkCompleted) {
                console.warn(
                  "[workspace-setup] auto_link_calendar_events timed out during profile bootstrap; retrying once",
                );
                await new Promise<void>((resolve) => {
                  window.setTimeout(resolve, 120);
                });
                const autoLinkRetryCompleted = await runWithTimeout(
                  "auto_link_calendar_events",
                  15_000,
                );
                if (!autoLinkRetryCompleted) {
                  console.warn(
                    "[workspace-setup] auto_link_calendar_events retry timed out during profile bootstrap",
                  );
                }
              }

              await Promise.all([
                queryClient.invalidateQueries({
                  queryKey: queryKeys.sessions.all,
                }),
                queryClient.invalidateQueries({
                  queryKey: queryKeys.accounts.all,
                }),
              ]);
            })();

            pendingWorkspaceBootstrapPromiseRef.current =
              bootstrapPromise.finally(() => {
                if (
                  pendingWorkspaceBootstrapPromiseRef.current ===
                  bootstrapPromise
                ) {
                  pendingWorkspaceBootstrapPromiseRef.current = null;
                  pendingWorkspaceBootstrapVaultIdRef.current = null;
                }
              });
          }
        }

        if (shouldShowProfileOnboarding) {
          pendingWorkspaceSlugAfterProfileRef.current = workspace.vaultSlug;
          pendingWorkspaceVaultIdAfterProfileRef.current =
            workspace.vaultId ?? null;
          setShowProfileOnboardingSplash(true);
          void navigate({ to: "/setup/profile", replace: true });
          return;
        }

        navigateToVaultAfterSetup(workspace.vaultSlug, workspace.vaultId);
        return;
      }

      if (shouldShowProfileOnboarding) {
        pendingWorkspaceSlugAfterProfileRef.current = null;
        pendingWorkspaceVaultIdAfterProfileRef.current = null;
        setShowProfileOnboardingSplash(true);
        void navigate({ to: "/setup/profile", replace: true });
        return;
      }

      if (restoreWorkspaceSetupReturnTarget()) {
        return;
      }

      if (activeVaultSlug) {
        navigateToVaultAfterSetup(activeVaultSlug);
        return;
      }

      window.location.assign("/");
    },
    [
      activeVaultSlug,
      navigate,
      navigateToVaultAfterSetup,
      restoreWorkspaceSetupReturnTarget,
      userInfo,
    ],
  );

  const handleProfileOnboardingComplete = useCallback(async () => {
    const pendingWorkspaceSlug = pendingWorkspaceSlugAfterProfileRef.current;
    const pendingWorkspaceVaultId =
      pendingWorkspaceVaultIdAfterProfileRef.current;
    pendingWorkspaceSlugAfterProfileRef.current = null;
    pendingWorkspaceVaultIdAfterProfileRef.current = null;
    setShowProfileOnboardingSplash(false);

    const pendingBootstrap = pendingWorkspaceBootstrapPromiseRef.current;

    if (pendingBootstrap) {
      try {
        enableManualSplashMode();
        showSplashScreen({ message: "Setting up your new workspace" });
        await pendingBootstrap;
      } catch (error) {
        console.warn("[workspace-setup] Profile bootstrap wait failed:", error);
      } finally {
        pendingWorkspaceBootstrapPromiseRef.current = null;
        pendingWorkspaceBootstrapVaultIdRef.current = null;
        clearManualSplashMode();
        hideSplashScreen();
        window.setTimeout(() => {
          clearSplashScreenMessage();
        }, 700);
      }
    }

    if (pendingWorkspaceSlug) {
      await navigateToVaultAfterSetup(
        pendingWorkspaceSlug,
        pendingWorkspaceVaultId ?? undefined,
      );
      return;
    }

    if (restoreWorkspaceSetupReturnTarget()) return;
    if (activeVaultSlug) {
      await navigateToVaultAfterSetup(activeVaultSlug);
      return;
    }
    window.location.assign("/");
  }, [
    activeVaultSlug,
    navigateToVaultAfterSetup,
    restoreWorkspaceSetupReturnTarget,
  ]);

  return (
    <PresenceProvider>
      <>
        {presenceViewId ? <PresenceReporter viewId={presenceViewId} /> : null}
        {showLoginPrompt ? (
          <>
            <LoginPrompt
              reason={loginPromptReason}
              variant={isSignupRouteActive ? "signup" : "login"}
              forceSuccess={loginPromptForceSuccess}
              onSuccess={() => {
                queryClient.invalidateQueries({
                  queryKey: queryKeys.vaults.list(),
                });
                queryClient.invalidateQueries({
                  queryKey: queryKeys.workspaceConfig.all,
                });
              }}
            />
            <Toaster
              position="bottom-right"
              richColors
              closeButton
              offset="16px"
            />
          </>
        ) : (
          <>
            {isSubscriptionResultRouteActive && billingVisible && userInfo ? (
              <SubscriptionResultModal
                variant={
                  isSubscriptionSuccessRouteActive ? "success" : "canceled"
                }
                sessionId={checkoutSessionId}
                workspaceId={billingWorkspaceId}
                userEmail={userInfo.email}
                onContinue={handleSubscriptionResultContinue}
                onSubscriptionConfirmed={handleSubscriptionConfirmed}
              />
            ) : null}
            {adminWorkspaceAccess && isSuperAdmin && !shouldRenderWorkspaceShell ? (
              <div
                className="admin-workspace-access-banner"
                role="status"
                aria-live="polite"
              >
                <div>
                  <strong>Super admin workspace access · Read-only</strong>
                  <span>
                    {adminWorkspaceAccess.workspace.name} · {adminWorkspaceAccess.workspace.owner_email}
                  </span>
                </div>
                <button
                  onClick={() => void exitAdminWorkspaceAccess()}
                  disabled={isExitingAdminWorkspace}
                  aria-label="Exit super admin workspace access"
                >
                  {isExitingAdminWorkspace ? "Exiting…" : "Exit workspace"}
                </button>
              </div>
            ) : null}
            {shouldShowWorkspaceUnauthorizedPage ? (
              <div
                className="error-state-view error-state-view--fullscreen error-state-view--with-back"
                role="alert"
                aria-live="polite"
              >
                <button
                  className="error-state-back"
                  onClick={() => {
                    window.location.assign("/");
                  }}
                >
                  <NavArrowLeftIcon width={14} height={14} />
                  <span>Back to Ida</span>
                </button>
                <div className="error-state-card">
                  <ErrorStateAnimatedLogo />
                  <h2 className="error-state-title">Authentication error</h2>
                  <p className="error-state-message">
                    {workspaceAccessError?.kind === "account-not-found"
                      ? "This account does not exist."
                      : workspaceAccessError?.kind === "workspace-not-found"
                        ? "This workspace does not exist."
                        : "You don't have access to this workspace."}
                  </p>
                </div>
              </div>
            ) : shouldRenderWorkspaceShell ? (
              <NewLayout
                ref={layoutRef}
                activeSection={navigationTab}
                onNavigate={handleNavigate}
                topBanner={adminWorkspaceAccess && isSuperAdmin ? (
                  <div
                    className="admin-workspace-access-banner"
                    role="status"
                    aria-live="polite"
                  >
                    <div>
                      <strong>Super admin · Read-only</strong>
                      <span>
                        {adminWorkspaceAccess.workspace.name} · {adminWorkspaceAccess.workspace.owner_email}
                      </span>
                    </div>
                    <button
                      onClick={() => void exitAdminWorkspaceAccess()}
                      disabled={isExitingAdminWorkspace}
                      aria-label="Exit super admin workspace access"
                    >
                      {isExitingAdminWorkspace ? "Exiting…" : "Exit workspace"}
                    </button>
                  </div>
                ) : !isDesktop() && !isSetupOnboardingActive ? <BrowserSyncStatus /> : null}
                bottomBar={
                  isSetupOnboardingActive || !showBottomBar
                    ? null
                    : bottomBarElement
                }
                belowContent={
                  devMode &&
                  showLogsPanel &&
                  renderedNavSection === "sessions" &&
                  viewingSessionId !== null ? (
                    <LogsPanel
                      logs={logs}
                      onClearLogs={() => setLogs([])}
                      onInjectTranscription={() => setShowTestModal(true)}
                      onTestNotification={triggerTestNotification}
                      onTestIndicator={triggerTestIndicator}
                      onClose={() => {
                        setShowLogsPanel(false);
                        setDevMode(false);
                      }}
                    />
                  ) : null
                }
                isCapturing={isCapturing}
                audioLevel={audioLevel}
                onOpenSettings={openSettings}
                userEmail={userInfo?.email}
                isAuthenticated={userInfo !== null}
                userName={userInfo?.name}
                userPicture={userInfo?.picture}
                isSuperAdmin={isSuperAdmin}
                assigneeAvatarStyle={assigneeAvatarStyle}
                onNewSession={() => {
                  setNewSessionAccountId(null);
                  setShowNewSessionModal(true);
                }}
                onNewAccount={() => setShowNewAccountModal(true)}
                onNewTask={() => setShowNewTaskModal(true)}
                onOpenSearch={() => setShowSearchModal(true)}
                onOpenCreateWorkspace={openCreateWorkspaceFlow}
                workspaceTabs={workspaceTabs ? {
                  tabs: workspaceTabs.tabs,
                  activeTabId: workspaceTabs.activeTabId,
                  onSelectTab: workspaceTabs.selectTab,
                  onCloseTab: workspaceTabs.closeTab,
                  onNewTab: openWorkspaceTab,
                  newTabShortcut: newTabShortcut && formatShortcutDisplay(newTabShortcut),
                } : undefined}
                canGoBack={workspaceTabs?.canGoBack ?? canGoBack}
                canGoForward={workspaceTabs?.canGoForward ?? canGoForward}
                onGoBack={goBack}
                onGoForward={goForward}
                onReturnToActiveSession={() => {
                  if (currentSessionId === null) return;
                  setAccountSessionNavigationScope(null);
                  void navigateToSessionRoute(currentSessionId);
                }}
                updateStatus={updateStatus}
                updateInfo={updateInfo}
                updateProgress={updateProgress}
                onInstallUpdate={installUpdate}
                showReadOnlyWorkspaceBadge={showReadOnlyWorkspaceBadge}
                isAdminWorkspaceAccess={Boolean(
                  adminWorkspaceAccess && isSuperAdmin
                )}
                onAdminWorkspaceSwitch={handleAdminWorkspaceSwitch}
                onWorkspaceSwitch={handleWorkspaceSwitch}
                enabledTabs={workspaceNavigationConfig.enabled_tabs}
                chatThreads={chatThreads}
                activeChatThreadId={renderedChatThreadId}
                onSelectChatThread={(threadId) => {
                  setActiveChatThreadId(threadId);
                  void navigateToChatRoute(threadId);
                }}
                onNewChatThread={() => {
                  setActiveChatThreadId(null);
                  void navigateToChatRoute(null);
                }}
                onDeleteChatThread={async (threadId) => {
                  const confirmed = await askDialog(
                    "Delete this conversation thread?",
                    {
                      title: "Delete Thread",
                      kind: "warning",
                    },
                  );
                  if (confirmed) {
                    try {
                      await invoke("delete_doc_chat_thread", { threadId });
                      // If we're deleting the active thread, clear it
                      if (renderedChatThreadId === threadId) {
                        setActiveChatThreadId(null);
                        void navigateToChatRoute(null);
                      }
                      loadChatThreads();
                    } catch (error) {
                      console.error("Failed to delete thread:", error);
                    }
                  }
                }}
                onExpandChat={loadChatThreads}
                talkTracks={talkTracks}
                activeTalkTrackId={renderedTalkTrackId}
                onSelectTalkTrack={(trackId) => {
                  void navigateToTalkTrackRoute(trackId);
                }}
                onNewTalkTrack={async () => {
                  try {
                    const newId = await invoke<number>("create_talk_track", {
                      title: "Untitled Track",
                    });
                    await loadTalkTracks();
                    await navigateToTalkTrackRoute(newId);
                  } catch (error) {
                    console.error("Failed to create talk track:", error);
                    toastError(
                      `Failed to create talk track: ${getErrorMessage(error)}`,
                    );
                  }
                }}
                onRenameTalkTrack={async (trackId, newTitle) => {
                  const trimmedTitle = newTitle.trim();
                  if (!trimmedTitle) {
                    return;
                  }

                  const previousTracks = talkTracks;
                  setTalkTracks((current) =>
                    current.map((track) =>
                      track.id === trackId
                        ? { ...track, title: trimmedTitle }
                        : track,
                    ),
                  );

                  try {
                    await invoke("update_talk_track_title", {
                      id: trackId,
                      title: trimmedTitle,
                    });
                  } catch (error) {
                    setTalkTracks(previousTracks);
                    console.error("Failed to rename talk track:", error);
                    toastError(
                      `Failed to rename talk track: ${getErrorMessage(error)}`,
                    );
                  }
                }}
                onDeleteTalkTrack={async (trackId) => {
                  const confirmed = await askDialog("Delete this talk track?", {
                    title: "Delete Talk Track",
                    kind: "warning",
                  });
                  if (confirmed) {
                    try {
                      await invoke("delete_talk_track", { id: trackId });
                      // If we're deleting the active track, clear it
                      if (normalizeId(renderedTalkTrackId) === normalizeId(trackId)) {
                        void navigateToTalkTrackRoute(null);
                      }
                      await loadTalkTracks();
                    } catch (error) {
                      console.error("Failed to delete talk track:", error);
                      toastError(
                        `Failed to delete talk track: ${getErrorMessage(error)}`,
                      );
                    }
                  }
                }}
                onReorderTalkTracks={async (ids) => {
                  try {
                    await invoke("reorder_talk_tracks", { ids });
                    await loadTalkTracks();
                  } catch (error) {
                    console.error("Failed to reorder talk tracks:", error);
                  }
                }}
                agentChatOpen={agentChatOpen && renderedNavSection !== "chat"}
                onToggleAgentChat={() => setAgentChatOpen((prev) => !prev)}
                taskSuggestionRequest={(() => {
                  if (!taskSuggestionReview.open) return null;
                  const sessionId =
                    taskSuggestionReview.sessionId ??
                    viewingSessionId ??
                    currentSessionId;
                  const { accountId, accountName } =
                    getSessionAccountFromCache(sessionId);
                  return {
                    requestKey: taskSuggestionReview.requestKey,
                    sessionId,
                    sessionTitle: getSessionTitleFromCache(sessionId),
                    accountId,
                    accountName,
                    generatedNotes: taskSuggestionReview.notes,
                  };
                })()}
                onTaskSuggestionDismissed={closeTaskSuggestionReview}
                viewingAccountId={viewingAccountId}
                viewingSessionId={viewingSessionId}
                viewingAccountNotesId={renderedAccountNotesId}
                activeTalkTrackIdForContext={renderedTalkTrackId}
                activeTalkTrackTitleForContext={
                  talkTracks.find(
                    (t) =>
                      normalizeId(t.id) === normalizeId(renderedTalkTrackId),
                  )?.title ?? null
                }
                currentSessionId={currentSessionId}
                currentSessionTitle={currentSessionTitle}
                currentSessionAccountName={currentSessionAccountName}
                currentSessionCalendarEventSummary={
                  currentSessionCalendarEventSummary
                }
                talkTrackCount={talkTracks.length}
                onTalkTrackCreated={loadTalkTracks}
                pinnedResources={pinnedResources}
                isPinned={isPinned}
                pinResource={pinResource}
                unpinResource={unpinResource}
              >
                <Suspense
                  fallback={
                    <div
                      className="session-workspace session-workspace--route-loading"
                      aria-busy="true"
                      aria-live="polite"
                    >
                      <span className="loading-text">Opening…</span>
                    </div>
                  }
                >
                  {(hasMountedSessionsIndex || isSessionsIndexRoute) && (
                    <div
                      className="ui-fill-col"
                      hidden={!shouldRenderPersistentSessionsIndex}
                      aria-hidden={!shouldRenderPersistentSessionsIndex}
                      style={
                        shouldRenderPersistentSessionsIndex
                          ? undefined
                          : { display: "none" }
                      }
                    >
                      {renderSessionsIndexContent()}
                    </div>
                  )}
                  {!shouldRenderPersistentSessionsIndex && renderMainContent()}
                </Suspense>
              </NewLayout>
            ) : null}

            <PageFind
              enabled={shouldRenderWorkspaceShell}
              scopeKey={currentPathname}
            />

            <Suspense fallback={null}>
              {/* Keyboard Shortcuts Modal */}
              {showShortcutsModal && (
                <KeyboardShortcutsModal
                  shortcuts={keyboardShortcuts}
                  onClose={() => setShowShortcutsModal(false)}
                />
              )}

            <CreateWorkspaceSplash
              isOpen={workspaceSetupModalOpen}
              isRequired={workspaceSetupFlowIsRequired}
              allowJoin={workspaceSetupJoinEnabled}
              defaultShowCreateForm={isWorkspaceSetupCreateRoute}
              showAccountControl={isWorkspaceSetupRouteActive}
              signedInName={userInfo?.name ?? null}
              signedInEmail={userInfo?.email ?? null}
              // The parent (completeWorkspaceSetupFlow) is fully responsible for
              // post-success navigation — don't also fire onClose, which races and
              // can pull us back off /setup/profile mid-transition.
              closeAfterSuccess={false}
              onSwitchToCreate={() => {
                void navigate({ to: "/setup/workspace/new" });
              }}
              onSwitchToJoin={() => {
                void navigate({ to: "/setup/workspace" });
              }}
              onWorkspaceCreated={completeWorkspaceSetupFlow}
              onClose={closeWorkspaceSetupFlow}
            />

            <ProfileOnboardingSplash
              isOpen={
                showProfileOnboardingSplash || isWorkspaceSetupProfileRoute
              }
              userInfo={userInfo}
              onComplete={handleProfileOnboardingComplete}
            />

            {/* Bug Report Modal */}
            {showBugReportModal && (
              <BugReportModal
                isOpen
                onClose={() => setShowBugReportModal(false)}
                userEmail={userInfo?.email}
                appVersion={appVersion}
              />
            )}
            {billingVisible && !isSuperAdmin && showSubscriptionModal && (
              <SubscriptionModal
                isOpen
                workspaceId={billingWorkspaceId}
                initialStatus={subscriptionStatus}
                onStatusChange={handleSubscriptionStatusChange}
                onClose={() => setShowSubscriptionModal(false)}
              />
            )}

            {/* Global Search Modal */}
            {showSearchModal && (
              <SearchModal
                isOpen
                onClose={() => setShowSearchModal(false)}
                onSelectSession={(sessionId) => {
                  // Set switching state before navigation to prevent flash
                  if (!entityIdsMatch(sessionId, currentSessionId)) {
                    setIsSessionSwitching(true);
                  }
                  setAccountSessionNavigationScope(null);
                  void navigateToSessionRoute(sessionId);
                }}
                onSelectAccount={(accountId) => {
                  void navigateToAccountRoute(accountId);
                }}
                onSelectTask={() => {
                  void handleTaskRouteChange(null);
                }}
                onSelectTalkTrack={(talkTrackId) => {
                  void navigateToTalkTrackRoute(talkTrackId);
                }}
                onSelectResearchThread={(threadId) => {
                  setActiveChatThreadId(threadId);
                  void navigateToChatRoute(threadId);
                }}
              />
            )}

            {/* New Session Modal */}
            {showNewSessionModal && (
              <NewSessionModal
                initialAccountId={newSessionAccountId}
                onSubmit={async (name, accountId) => {
                  try {
                    const sessionId = await invoke<number>("create_session", {
                      title: name || null,
                      metadata: JSON.stringify({
                        startTime: new Date().toISOString(),
                      }),
                    });
                    if (accountId) {
                      await invoke("link_session_to_account", {
                        sessionId,
                        accountId,
                      });

                      await Promise.all([
                        queryClient.invalidateQueries({
                          queryKey: queryKeys.accounts.sessions(accountId),
                        }),
                        queryClient.invalidateQueries({
                          queryKey: queryKeys.accounts.detail(accountId),
                        }),
                        queryClient.invalidateQueries({
                          queryKey: queryKeys.accounts.list(),
                        }),
                        queryClient.invalidateQueries({
                          queryKey: queryKeys.sessions.all,
                        }),
                      ]);
                    }

                    // Avoid optimistic session list patching here because sessions cache
                    // can be array or paged data depending on active views.
                    await Promise.all([
                      queryClient.invalidateQueries({
                        queryKey: queryKeys.sessions.all,
                      }),
                      queryClient.invalidateQueries({
                        queryKey: queryKeys.sessions.list(),
                      }),
                    ]);

                    setCurrentSessionId(sessionId);
                    setAccountSessionNavigationScope(null);
                    void navigateToSessionRoute(sessionId, String(sessionId));
                    setShowNewSessionModal(false);
                    setNewSessionAccountId(null);
                    window.dispatchEvent(new CustomEvent("session-updated"));
                    toast.success("New meeting created");
                  } catch (error) {
                    console.error("Failed to create session:", error);
                    toastError(
                      `Failed to create meeting: ${getErrorMessage(error)}`,
                    );
                  }
                }}
                onClose={() => {
                  setShowNewSessionModal(false);
                  setNewSessionAccountId(null);
                }}
              />
            )}

            {/* Global New Task Modal - triggered via cmd+shift+n shortcut */}
            {showNewTaskModal && (
              <TaskModal
                open
                title="Create task"
                confirmLabel="Create task"
                accounts={globalTaskModalAccounts}
                initialValue={globalTaskModalInitialValue}
                allowAccountSelection
                onCancel={() => setShowNewTaskModal(false)}
                onConfirm={async (value) => {
                  createGlobalTaskMutation.mutate({
                    accountId: value.accountId,
                    title: value.title,
                    details: value.details || null,
                    dueDate: value.dueDate || null,
                    status: value.status,
                    assignees: value.assignees ?? [],
                  });
                  setShowNewTaskModal(false);
                }}
              />
            )}

            {showNewAccountModal && (
              <AccountModal
                account={null}
                onMerged={(id) => void navigateToAccountRoute(id)}
                onClose={() => setShowNewAccountModal(false)}
                onSave={async (data) => {
                  try {
                    const accountId = await invoke<number | string>(
                      "create_account",
                      {
                        name: data.name,
                        domain: data.domain || null,
                        industry: data.industry || null,
                        stage: data.stage || null,
                        estimatedDealSize: data.estimated_deal_size ?? null,
                      },
                    );

                    if (data.parent_account_id != null) {
                      try {
                        await invoke("set_account_parent", {
                          memberAccountId: accountId,
                          parentAccountId: data.parent_account_id,
                        });
                      } catch (error) {
                        console.error(
                          "Failed to persist parent account for new account:",
                          error,
                        );
                        toastError(
                          "Account created, but parent account failed to update",
                        );
                      }
                    }

                    setShowNewAccountModal(false);
                    await queryClient.invalidateQueries({
                      queryKey: queryKeys.accounts.all,
                    });
                    window.dispatchEvent(
                      new CustomEvent("account-updated", {
                        detail: { accountId },
                      }),
                    );
                    void navigateToAccountRoute(accountId);
                    toast.success("Account created");
                  } catch (error) {
                    console.error("Failed to create account:", error);
                    throw error;
                  }
                }}
              />
            )}

            {/* Text Paste Modal - rendered outside conditional so it overlays SourcesPanel */}
            {showTextPasteModal && (
              <TextPasteModal
                pasteTitle={pasteTitle}
                setPasteTitle={setPasteTitle}
                pasteText={pasteText}
                setPasteText={setPasteText}
                folder={sourceFolder}
                setFolder={setSourceFolder}
                isIndexing={isIndexing}
                onSubmit={handleIndexPastedText}
                onClose={() => {
                  setShowTextPasteModal(false);
                  setIndexingVaultId(null);
                }}
              />
            )}

            {/* URL Ingest Modal - rendered outside conditional so it overlays SourcesPanel */}
            {showUrlIngestModal && (
              <UrlIngestModal
                mode={urlIngestMode}
                urlToIngest={urlToIngest}
                setUrlToIngest={setUrlToIngest}
                maxPagesToIngest={maxPagesToIngest}
                setMaxPagesToIngest={setMaxPagesToIngest}
                crawlMode={crawlMode}
                setCrawlMode={setCrawlMode}
                folder={sourceFolder}
                setFolder={setSourceFolder}
                isIndexing={isIndexing}
                onSubmit={handleIngestUrl}
                onClose={() => {
                  setShowUrlIngestModal(false);
                  setUrlIngestMode("website");
                  setIndexingVaultId(null);
                }}
              />
            )}

            {isWaitingForGooglePicker && (
              <div
                className="modal-overlay"
                onClick={() => {
                  cancelGooglePickerWait("Google Picker selection canceled.");
                }}
              >
                <div
                  className="modal-content"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="modal-header">
                    <h2>Waiting for Google Picker selection...</h2>
                  </div>
                  <div className="paste-form">
                    <p className="help-text">
                      Finish selecting a Google Doc in your browser tab, or
                      cancel this wait and try again.
                    </p>
                    <div className="modal-footer">
                      <button
                        type="button"
                        className="btn-secondary btn-cancel"
                        onClick={() => {
                          cancelGooglePickerWait(
                            "Google Picker selection canceled by user.",
                          );
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            <LinkCalendarEventModal
              isOpen={showLinkUpcomingCalendarModal}
              title="Link Upcoming Event"
              isLoading={isLoadingUpcomingCalendarEvents}
              isSubmitting={isLinkingUpcomingCalendarEvent}
              events={upcomingCalendarEvents}
              onClose={() => {
                if (isLinkingUpcomingCalendarEvent) return;
                setShowLinkUpcomingCalendarModal(false);
              }}
              onSelectEvent={(event) => {
                void handleLinkUpcomingCalendarEvent(event);
              }}
            />

            {/* Account Edit Modal from Overview */}
            {editingAccountFromOverview && (
              <AccountModal
                account={editingAccountFromOverview}
                onSave={async (data) => {
                  try {
                    const accountId = editingAccountFromOverview.id;

                    await invoke("update_account", {
                      accountId,
                      name: data.name,
                      domain: data.domain || null,
                      industry: data.industry || null,
                      stage: data.stage || null,
                      estimatedDealSize: data.estimated_deal_size ?? undefined,
                      clearEstimatedDealSize: data.estimated_deal_size === null,
                      parentAccountId: data.parent_account_id ?? null,
                      clearParentAccount: data.parent_account_id == null,
                    });

                    setEditingAccountFromOverview(null);

                    // Dispatch event to notify components of the update
                    window.dispatchEvent(
                      new CustomEvent("account-updated", {
                        detail: { accountId },
                      }),
                    );

                    // Refresh account views without blocking modal close.
                    void queryClient.invalidateQueries({
                      queryKey: queryKeys.accounts.detail(accountId),
                    });
                    void queryClient.invalidateQueries({
                      queryKey: queryKeys.accounts.parentAccount(accountId),
                    });
                    if (data.parent_account_id != null) {
                      void queryClient.invalidateQueries({
                        queryKey: queryKeys.accounts.parentAccountMembers(
                          data.parent_account_id,
                        ),
                      });
                    }
                    void queryClient.invalidateQueries({
                      queryKey: queryKeys.accounts.sessions(accountId),
                    });
                    void queryClient.invalidateQueries({
                      queryKey: queryKeys.accounts.list(),
                    });
                  } catch (error) {
                    console.error("Failed to update account:", error);
                    toastError("Failed to update account");
                  }
                }}
                onClose={() => setEditingAccountFromOverview(null)}
              />
            )}
            </Suspense>

            <Toaster
              position="bottom-right"
              richColors
              closeButton
              offset="16px"
            />
          </>
        )}
      </>
    </PresenceProvider>
  );
}

export default App;
