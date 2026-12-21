import { getActiveVaultIdsFromWorkspaceConfig, workspaceHeaders } from "./workspaceHeaders";
import nonCompanyDomains from "../../shared/src/non_company_domains.txt?raw";
/**
 * Platform abstraction layer for Ida.
 *
 * Provides a unified API that delegates to Tauri native APIs when running
 * inside the Tauri shell, or falls back to browser-native / IndexedDB-backed
 * implementations when running as a standalone webapp.
 */

import { compareTasksInCustomOrder } from "./taskListPreferences";
import type {
  Account,
  AccountEmailPreview,
  CloudVaultInfo,
  GlobalSearchResults,
  KeywordTrigger,
  SearchResult,
  TriggerSuggestion,
} from "../types";
import type { LocalAccount } from "./sqlitedb";
import { validateTranscriptTurns } from "../utils/transcriptImport";
import { personHasEmail } from "../utils/personIdentity";
import {
  buildSearchSnippet,
  emptyGlobalSearchResults,
  extractPlainTextFromLexical,
  limitSearchResults,
  matchesSearchText,
  totalSearchResultCount,
} from "./search";
import { UNTITLED_SESSION_LABEL } from "../utils/sessionTitles";
import { GROQ_QUALITY_MODEL_ID } from "./aiModels";
import {
  PROSPECT_INDUSTRIES,
  buildProspectPage,
  normalizeProspectDomain,
  normalizeProspectIndustry,
} from "./prospects";
import {
  extractSessionIdFromViewContext,
  formatTranscriptForContext,
} from "../utils/meetingTranscriptContext";
import { streamBrowserAgent } from "./browserAgentChat";
import { buildAccountTranscriptContext, extractAccountIdFromViewContext } from "../utils/accountTranscriptContext";
import { v7 as uuidv7 } from "uuid";
import {
  includeAdminWorkspace,
  isAdminWorkspaceWriteCommand,
  readAdminWorkspaceAccessSession,
  type AdminWorkspaceDescriptor,
} from "./adminWorkspaceAccess";

const CALENDAR_SYNC_ENABLED_STORAGE_KEY = "ida.calendarSyncEnabled.v1";
const CALENDAR_SYNC_STATUS_STORAGE_KEY = "ida.calendarSyncStatus.v1";
const LEGACY_CALENDAR_CACHE_STATUS_STORAGE_KEY = "ida.calendarCacheStatus.v1";
const CALENDAR_EVENT_FETCH_TIMEOUT_MS = 10_000;
const BROWSER_AUTH_ME_RETRY_ATTEMPTS = 4;
const BROWSER_AUTH_ME_RETRY_DELAY_MS = 250;
const BROWSER_AUTH_ME_UNAUTH_COOLDOWN_MS = 4_000;
const BROWSER_VAULTS_UNAUTH_COOLDOWN_MS = 4_000;
const DOCS_BASE_URL_STORAGE_KEY = "docsBaseUrl";
const INSTANT_KEYWORD_RECS_ENABLED_STORAGE_KEY = "instantKeywordRecsEnabled";
const KEYWORD_TRIGGER_STORAGE_KEY_PREFIX = "ida:web:keyword-triggers:";
const VAULT_METADATA_OVERRIDES_STORAGE_KEY =
  "ida:web:vault-metadata-overrides:v1";
const CALENDAR_SYNC_MIN_INTERVAL_MS = 30 * 1000;
const CALENDAR_AUTO_LINK_MIN_INTERVAL_MS = 60 * 1000;
const CALENDAR_SYNC_RATE_LIMIT_COOLDOWN_MS = 90 * 1000;
const VAULT_SOURCE_SUMMARY_CACHE_TTL_MS = 1500;
const DEFAULT_CALENDAR_IGNORED_DOMAINS = ["resource.calendar.google.com"];

interface VaultMetadataOverride {
  name?: string;
  slug?: string;
  description?: string;
  updated_at: number;
}

type VaultMetadataOverrides = Record<string, VaultMetadataOverride>;

interface BrowserResolveAccountByRouteResponse {
  account?: Account | null;
}

let calendarSyncInFlight: Promise<number> | null = null;
let forcedCalendarSyncInFlight: Promise<number> | null = null;
let calendarAutoLinkInFlight: Promise<number> | null = null;
let lastCalendarSyncStartedAt = 0;
let lastCalendarAutoLinkStartedAt = 0;
let nextCalendarSyncAllowedAt = 0;
let calendarSyncRateLimitedUntil = 0;
let nextCalendarAutoLinkAllowedAt = 0;
const vaultSourceSummaryInFlight = new Map<
  string,
  Promise<BrowserVaultSourceSummary[]>
>();
const vaultSourceSummaryCache = new Map<
  string,
  { fetchedAt: number; rows: BrowserVaultSourceSummary[] }
>();

function isCalendarRateLimitError(error: unknown): boolean {
  const message = String(error ?? "").toLowerCase();
  return (
    message.includes("ratelimitexceeded") ||
    message.includes("rate limit exceeded") ||
    message.includes("quota exceeded") ||
    message.includes("queries per minute per user") ||
    message.includes("403 forbidden")
  );
}

async function runCoalescedCalendarSync(
  exec: () => Promise<number>,
  options: { force?: boolean } = {},
): Promise<number> {
  const now = Date.now();
  const force = options.force === true;

  if (now < calendarSyncRateLimitedUntil) {
    return 0;
  }

  if (force) {
    if (forcedCalendarSyncInFlight) {
      return forcedCalendarSyncInFlight;
    }

    forcedCalendarSyncInFlight = (async () => {
      try {
        const result = await exec();
        nextCalendarSyncAllowedAt = Date.now() + CALENDAR_SYNC_MIN_INTERVAL_MS;
        return result;
      } catch (error) {
        if (isCalendarRateLimitError(error)) {
          const retryAt = Date.now() + CALENDAR_SYNC_RATE_LIMIT_COOLDOWN_MS;
          calendarSyncRateLimitedUntil = retryAt;
          nextCalendarSyncAllowedAt = retryAt;
          return 0;
        }
        throw error;
      } finally {
        forcedCalendarSyncInFlight = null;
      }
    })();

    return forcedCalendarSyncInFlight;
  }

  if (calendarSyncInFlight) {
    return calendarSyncInFlight;
  }

  if (now < nextCalendarSyncAllowedAt) {
    return 0;
  }

  if (now - lastCalendarSyncStartedAt < CALENDAR_SYNC_MIN_INTERVAL_MS) {
    return 0;
  }

  lastCalendarSyncStartedAt = now;
  calendarSyncInFlight = (async () => {
    try {
      const result = await exec();
      nextCalendarSyncAllowedAt = Date.now() + CALENDAR_SYNC_MIN_INTERVAL_MS;
      return result;
    } catch (error) {
      if (isCalendarRateLimitError(error)) {
        const retryAt = Date.now() + CALENDAR_SYNC_RATE_LIMIT_COOLDOWN_MS;
        calendarSyncRateLimitedUntil = retryAt;
        nextCalendarSyncAllowedAt = retryAt;
        return 0;
      }
      throw error;
    } finally {
      calendarSyncInFlight = null;
    }
  })();

  return calendarSyncInFlight;
}

async function runCoalescedCalendarAutoLink(
  exec: () => Promise<number>,
): Promise<number> {
  const now = Date.now();
  if (calendarAutoLinkInFlight) {
    return calendarAutoLinkInFlight;
  }

  if (now < nextCalendarAutoLinkAllowedAt) {
    return 0;
  }

  if (
    now - lastCalendarAutoLinkStartedAt <
    CALENDAR_AUTO_LINK_MIN_INTERVAL_MS
  ) {
    return 0;
  }

  lastCalendarAutoLinkStartedAt = now;
  calendarAutoLinkInFlight = (async () => {
    try {
      const result = await exec();
      nextCalendarAutoLinkAllowedAt =
        Date.now() + CALENDAR_AUTO_LINK_MIN_INTERVAL_MS;
      return result;
    } catch (error) {
      if (isCalendarRateLimitError(error)) {
        nextCalendarAutoLinkAllowedAt =
          Date.now() + CALENDAR_SYNC_RATE_LIMIT_COOLDOWN_MS;
        return 0;
      }
      throw error;
    } finally {
      calendarAutoLinkInFlight = null;
    }
  })();

  return calendarAutoLinkInFlight;
}

function normalizeBrowserAuthReturnTarget(
  value: string | null | undefined,
): string | null {
  if (!value) return null;

  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.startsWith("//")) return null;

  return trimmed;
}

function resolveBrowserAuthReturnTarget(location: Location): string {
  const isAuthRoute =
    location.pathname === "/login" || location.pathname === "/signup";

  if (isAuthRoute) {
    // When on an auth route, check for a ?redirect= query param that carries
    // the original deep link the user was trying to reach. This ensures the
    // deep link flows through server-side OAuth state and survives the full
    // Google redirect chain (more robust than sessionStorage alone).
    try {
      const params = new URLSearchParams(location.search);
      const redirectTarget = params.get("redirect");
      if (redirectTarget) {
        const normalized = normalizeBrowserAuthReturnTarget(redirectTarget);
        if (normalized) return normalized;
      }
    } catch {
      // best-effort — fall through to auth route default
    }
    return location.pathname;
  }

  const currentTarget = normalizeBrowserAuthReturnTarget(
    `${location.pathname}${location.search}${location.hash}`,
  );

  if (!currentTarget) {
    return "/";
  }

  return currentTarget;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function fetchBrowserUserInfoFromApi(): Promise<BrowserUserInfo | null> {
  if (_browserAuthMeInFlightPromise) {
    return _browserAuthMeInFlightPromise;
  }

  const now = Date.now();
  if (now < _browserAuthMeUnauthorizedCooldownUntil) {
    return null;
  }

  const isLoginRoute =
    typeof window !== "undefined" && window.location.pathname === "/login";
  const attempts = isLoginRoute ? 1 : BROWSER_AUTH_ME_RETRY_ATTEMPTS;

  _browserAuthMeInFlightPromise = (async () => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const res = await fetch(buildBrowserApiUrl("/api/auth/me"), {
          credentials: "include",
          cache: "no-store",
        });
        if (res.ok) {
          const data = (await res.json()) as Partial<BrowserUserInfo>;
          const userInfo: BrowserUserInfo = {
            email: String(data.email ?? "").trim(),
            name: String(data.name ?? "").trim(),
            picture: typeof data.picture === "string" ? data.picture : "",
            username: typeof data.username === "string" ? data.username : null,
            role: typeof data.role === "string" ? data.role : null,
          };
          if (_cachedBrowserUserInfo?.email === userInfo.email &&
              _cachedBrowserUserInfo.picture !== userInfo.picture) {
            emitBrowserEvent("user-info-updated", userInfo);
          }
          return userInfo;
        }

        // Immediately after OAuth callback redirect, cookie visibility can lag
        // briefly in some dev/proxy flows. Retry 401s before declaring logout.
        if (res.status === 401) {
          _browserAuthMeUnauthorizedCooldownUntil =
            Date.now() + BROWSER_AUTH_ME_UNAUTH_COOLDOWN_MS;
        }
        if (res.status === 401 && attempt < attempts - 1) {
          await delayMs(BROWSER_AUTH_ME_RETRY_DELAY_MS);
          continue;
        }
        return null;
      } catch {
        if (attempt < attempts - 1) {
          await delayMs(BROWSER_AUTH_ME_RETRY_DELAY_MS);
          continue;
        }
        return null;
      }
    }

    return null;
  })();

  try {
    return await _browserAuthMeInFlightPromise;
  } finally {
    _browserAuthMeInFlightPromise = null;
  }
}

function normalizeBrowserAssignees(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(
      new Set(
        value
          .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
          .filter(Boolean),
      ),
    );
  }

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return normalizeBrowserAssignees(parsed);
      }
    } catch {
      const trimmed = value.trim();
      return trimmed ? [trimmed] : [];
    }
  }

  return [];
}

function browserCloudAccountToLocalAccount(account: Account): LocalAccount {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: String(account.id),
    slug: account.slug ?? null,
    name: account.name,
    domain: account.domain ?? null,
    industry: account.industry ?? null,
    stage: account.stage ?? null,
    disqualified_reason: account.disqualified_reason ?? null,
    estimated_deal_size: account.estimated_deal_size ?? null,
    priority: account.priority ?? null,
    people_overrides: account.people_overrides ?? null,
    custom_properties: account.custom_properties ?? null,
    assignees: normalizeBrowserAssignees(account.assignees),
    vault_id: account.vault_id ?? null,
    created_at:
      typeof account.created_at === "number" &&
      Number.isFinite(account.created_at)
        ? account.created_at
        : now,
    updated_at:
      typeof account.updated_at === "number" &&
      Number.isFinite(account.updated_at)
        ? account.updated_at
        : now,
  };
}

function browserLocalAccountToAccount(account: LocalAccount): Account {
  return {
    id: account.id,
    slug: account.slug,
    name: account.name,
    domain: account.domain,
    industry: account.industry,
    stage: account.stage,
    stage_entered_at: null,
    disqualified_reason: account.disqualified_reason,
    estimated_deal_size: account.estimated_deal_size,
    priority: account.priority,
    people_overrides: account.people_overrides,
    custom_properties: account.custom_properties,
    vault_id: account.vault_id,
    assignees: account.assignees,
    created_at: account.created_at,
    updated_at: account.updated_at,
  };
}

async function fetchBrowserRouteAccountFromCloud(
  accountIdOrSlug: string,
  activeVaultId: string | null,
): Promise<Account | null> {
  const identifier = accountIdOrSlug.trim();
  if (!identifier || !activeVaultId) return null;

  try {
    const url = buildBrowserApiUrl(
      `/api/sync/vault/${encodeURIComponent(activeVaultId)}/accounts/resolve-by-route?identifier=${encodeURIComponent(identifier)}`,
    );
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
      return null;
    }

    const data =
      (await response.json()) as BrowserResolveAccountByRouteResponse;
    if (!data.account) {
      return null;
    }

    const localdb = await import("./sqlitedb");
    const localAccount = browserCloudAccountToLocalAccount(data.account);
    await localdb.put(localdb.STORE_ACCOUNTS, localAccount);
    return browserLocalAccountToAccount(localAccount);
  } catch (error) {
    console.debug("[platform] cloud account route fallback skipped:", error);
    return null;
  }
}

function emitBrowserTaskDataChanged(reason: string): void {
  window.dispatchEvent(
    new CustomEvent("ida:sync-data-changed", {
      detail: {
        reason,
        domains: ["account_tasks", "accounts"],
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Runtime detection
// ---------------------------------------------------------------------------

/**
 * Returns `true` when running inside a Tauri webview (desktop app).
 */
export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function normalizeDesktopArgValue(key: string, value: unknown): unknown {
  if (Array.isArray(value) && (key === "ids" || /Ids$/.test(key))) {
    return value.map((entry) => normalizeDesktopArgValue("id", entry));
  }

  return value;
}

function buildDesktopInvokeArgs(
  args?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!args) return args;

  const normalized: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(args)) {
    const value = normalizeDesktopArgValue(key, rawValue);
    normalized[key] = value;

    // Some desktop commands are defined with snake_case params in Rust.
    // Keep camelCase keys for existing callers, and add snake_case aliases.
    if (/[A-Z]/.test(key)) {
      const snakeKey = key.replace(
        /[A-Z]/g,
        (match) => `_${match.toLowerCase()}`,
      );
      if (!(snakeKey in normalized)) {
        normalized[snakeKey] = value;
      }
    }
  }

  return normalized;
}

type RawDesktopInvoke = <T = void>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

const DESKTOP_ACCOUNT_ID_ARG_KEYS = new Set([
  "accountId",
  "account_id",
  "memberAccountId",
  "member_account_id",
  "parentAccountId",
  "parent_account_id",
]);

const DESKTOP_SESSION_ID_ARG_KEYS = new Set(["sessionId", "session_id"]);

const desktopAccountCanonicalIdCache = new Map<string, string>();
const desktopSessionCanonicalIdCache = new Map<string, string>();

async function resolveDesktopAccountLocalIdRaw(
  tauriInvoke: RawDesktopInvoke,
  value: unknown,
): Promise<unknown> {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }

  const trimmed = String(value).trim();
  if (!trimmed) return value;

  const resolved = await tauriInvoke<string | null>(
    "resolve_account_local_id",
    {
      accountId: trimmed,
    },
  );
  return resolved ?? trimmed;
}

async function resolveDesktopSessionLocalIdRaw(
  tauriInvoke: RawDesktopInvoke,
  value: unknown,
): Promise<unknown> {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }

  const trimmed = String(value).trim();
  if (!trimmed) return value;

  const resolved = await tauriInvoke<string | null>(
    "resolve_session_local_id",
    {
      sessionId: trimmed,
    },
  );
  return resolved ?? trimmed;
}

async function resolveDesktopAccountCanonicalIdRaw(
  tauriInvoke: RawDesktopInvoke,
  cache: Map<string, string>,
  value: unknown,
): Promise<unknown> {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "string" && !/^-?\d+$/.test(value.trim())) {
    return value;
  }

  const cacheKey = String(value);
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  let localId: number | null = null;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    localId = value;
  } else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed)) {
      localId = parsed;
    }
  }

  if (localId === null) return value;

  const resolved = await tauriInvoke<string | null>(
    "resolve_account_canonical_id",
    {
      accountId: String(localId),
    },
  );
  if (resolved && resolved.trim()) {
    cache.set(cacheKey, resolved);
    return resolved;
  }

  return value;
}

async function resolveDesktopSessionCanonicalIdRaw(
  tauriInvoke: RawDesktopInvoke,
  cache: Map<string, string>,
  value: unknown,
): Promise<unknown> {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "string" && !/^-?\d+$/.test(value.trim())) {
    return value;
  }

  const cacheKey = String(value);
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  let localId: number | null = null;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    localId = value;
  } else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed)) {
      localId = parsed;
    }
  }

  if (localId === null) return value;

  const resolved = await tauriInvoke<string | null>(
    "resolve_session_canonical_id",
    {
      sessionId: String(localId),
    },
  );
  if (resolved && resolved.trim()) {
    cache.set(cacheKey, resolved);
    return resolved;
  }

  return value;
}

async function batchResolveDesktopAccountCanonicalIds(
  tauriInvoke: RawDesktopInvoke,
  values: Array<number | string | null | undefined>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const missingLocalIds: number[] = [];
  const missingKeys: string[] = [];

  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "string" && !/^-?\d+$/.test(value.trim())) {
      result.set(String(value), value);
      continue;
    }

    const localId =
      typeof value === "number"
        ? value
        : Number.parseInt(String(value).trim(), 10);
    if (!Number.isSafeInteger(localId)) continue;

    const cacheKey = String(localId);
    const cached = desktopAccountCanonicalIdCache.get(cacheKey);
    if (cached) {
      result.set(cacheKey, cached);
    } else {
      missingLocalIds.push(localId);
      missingKeys.push(cacheKey);
    }
  }

  if (missingLocalIds.length > 0) {
    const resolved = await tauriInvoke<Array<string | null>>(
      "resolve_account_canonical_ids",
      {
        accountIds: missingLocalIds.map(String),
      },
    );
    resolved.forEach((canonicalId, index) => {
      const key = missingKeys[index];
      if (canonicalId && canonicalId.trim()) {
        desktopAccountCanonicalIdCache.set(key, canonicalId);
        result.set(key, canonicalId);
      }
    });
  }

  return result;
}

async function batchResolveDesktopSessionCanonicalIds(
  tauriInvoke: RawDesktopInvoke,
  values: Array<number | string | null | undefined>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const missingLocalIds: number[] = [];
  const missingKeys: string[] = [];

  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "string" && !/^-?\d+$/.test(value.trim())) {
      result.set(String(value), value);
      continue;
    }

    const localId =
      typeof value === "number"
        ? value
        : Number.parseInt(String(value).trim(), 10);
    if (!Number.isSafeInteger(localId)) continue;

    const cacheKey = String(localId);
    const cached = desktopSessionCanonicalIdCache.get(cacheKey);
    if (cached) {
      result.set(cacheKey, cached);
    } else {
      missingLocalIds.push(localId);
      missingKeys.push(cacheKey);
    }
  }

  if (missingLocalIds.length > 0) {
    const resolved = await tauriInvoke<Array<string | null>>(
      "resolve_session_canonical_ids",
      {
        sessionIds: missingLocalIds.map(String),
      },
    );
    resolved.forEach((canonicalId, index) => {
      const key = missingKeys[index];
      if (canonicalId && canonicalId.trim()) {
        desktopSessionCanonicalIdCache.set(key, canonicalId);
        result.set(key, canonicalId);
      }
    });
  }

  return result;
}

export async function normalizeDesktopCommandResult<T>(
  cmd: string,
  value: T,
  tauriInvoke: RawDesktopInvoke,
): Promise<T> {
  switch (cmd) {
    case "create_account":
      return (await resolveDesktopAccountCanonicalIdRaw(
        tauriInvoke,
        desktopAccountCanonicalIdCache,
        value,
      )) as T;
    case "create_session":
    case "get_current_session_id":
      return (await resolveDesktopSessionCanonicalIdRaw(
        tauriInvoke,
        desktopSessionCanonicalIdCache,
        value,
      )) as T;
    case "get_account":
    case "get_account_parent": {
      if (!isPlainRecord(value)) return value;
      const normalized: Record<string, unknown> = { ...value };
      normalized.id = await resolveDesktopAccountCanonicalIdRaw(
        tauriInvoke,
        desktopAccountCanonicalIdCache,
        normalized.id,
      );
      return normalized as T;
    }
    case "get_all_accounts":
    case "get_parent_account_members": {
      if (!Array.isArray(value)) return value;
      const accounts = value.filter(isPlainRecord).filter(hasUsableId);
      const idMap = await batchResolveDesktopAccountCanonicalIds(
        tauriInvoke,
        accounts.map(
          (account) => account.id as number | string | null | undefined,
        ),
      );
      return accounts.map((account) => {
        const normalized: Record<string, unknown> = { ...account };
        const resolved = idMap.get(String(normalized.id));
        if (resolved) normalized.id = resolved;
        return normalized;
      }) as T;
    }
    case "get_all_accounts_with_stats": {
      if (!Array.isArray(value)) return value;
      const accounts = value
        .filter(isPlainRecord)
        .map((summary) => summary.account)
        .filter(isPlainRecord)
        .filter(hasUsableId);
      const idMap = await batchResolveDesktopAccountCanonicalIds(
        tauriInvoke,
        accounts.map(
          (account) => account.id as number | string | null | undefined,
        ),
      );
      return value.filter(isPlainRecord).flatMap((summary) => {
        if (!isPlainRecord(summary.account) || !hasUsableId(summary.account)) {
          return [];
        }
        const account: Record<string, unknown> = { ...summary.account };
        const resolved = idMap.get(String(account.id));
        if (resolved) account.id = resolved;
        return [{ ...summary, account }];
      }) as T;
    }
    case "get_prospects_page": {
      if (!isPlainRecord(value) || !Array.isArray(value.prospects)) {
        return value;
      }
      const accounts = value.prospects
        .filter(isPlainRecord)
        .map((summary) => summary.account)
        .filter(isPlainRecord)
        .filter(hasUsableId);
      const idMap = await batchResolveDesktopAccountCanonicalIds(
        tauriInvoke,
        accounts.map(
          (account) => account.id as number | string | null | undefined,
        ),
      );
      const prospects = value.prospects
        .filter(isPlainRecord)
        .flatMap((summary) => {
          if (!isPlainRecord(summary.account) || !hasUsableId(summary.account)) {
            return [];
          }
          const account: Record<string, unknown> = { ...summary.account };
          const resolved = idMap.get(String(account.id));
          if (resolved) account.id = resolved;
          return [{ ...summary, account }];
        });
      return { ...value, prospects } as T;
    }
    case "get_all_sessions":
    case "get_account_sessions": {
      if (!Array.isArray(value)) return value;
      const sessions = value.filter(isPlainRecord).filter(hasUsableId);
      const sessionIdMap = await batchResolveDesktopSessionCanonicalIds(
        tauriInvoke,
        sessions.map(
          (session) => session.id as number | string | null | undefined,
        ),
      );
      const accountIdMap = await batchResolveDesktopAccountCanonicalIds(
        tauriInvoke,
        sessions.map(
          (session) => session.account_id as number | string | null | undefined,
        ),
      );
      return sessions.map((session) => {
        const normalized: Record<string, unknown> = { ...session };
        normalized.id =
          typeof normalized.cloud_id === "string" && normalized.cloud_id.trim()
            ? normalized.cloud_id
            : (sessionIdMap.get(String(normalized.id)) ?? normalized.id);
        if (
          normalized.account_id !== null &&
          normalized.account_id !== undefined
        ) {
          normalized.account_id =
            accountIdMap.get(String(normalized.account_id)) ??
            normalized.account_id;
        }
        return normalized;
      }) as T;
    }
    case "get_session_data": {
      if (!isPlainRecord(value)) return value;
      const normalized: Record<string, unknown> = { ...value };
      const session = isPlainRecord(normalized.session)
        ? normalized.session
        : null;
      if (session) {
        const accountIdMap = await batchResolveDesktopAccountCanonicalIds(
          tauriInvoke,
          [session.account_id as number | string | null | undefined],
        );
        const sessionIdMap = await batchResolveDesktopSessionCanonicalIds(
          tauriInvoke,
          [session.id as number | string | null | undefined],
        );
        session.id =
          typeof session.cloud_id === "string" && session.cloud_id.trim()
            ? session.cloud_id
            : (sessionIdMap.get(String(session.id)) ?? session.id);
        if (session.account_id !== null && session.account_id !== undefined) {
          session.account_id =
            accountIdMap.get(String(session.account_id)) ?? session.account_id;
        }
      }
      return normalized as T;
    }
    case "get_upcoming_calendar_events":
      return normalizeCalendarEventsPayload(value) as T;
    default:
      return value;
  }
}

function extractEmailDomain(email?: string | null): string | null {
  if (!email) return null;
  const separatorIndex = email.lastIndexOf("@");
  if (separatorIndex < 0 || separatorIndex >= email.length - 1) return null;

  const domain = email
    .slice(separatorIndex + 1)
    .trim()
    .toLowerCase();
  return domain || null;
}

function getStoredCalendarSyncEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = localStorage.getItem(CALENDAR_SYNC_ENABLED_STORAGE_KEY);
    return raw == null ? getDefaultCalendarSyncEnabled() : raw === "1";
  } catch {
    return getDefaultCalendarSyncEnabled();
  }
}

function getDefaultCalendarSyncEnabled(): boolean {
  return !Boolean(import.meta.env?.DEV);
}

function setStoredCalendarSyncEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      CALENDAR_SYNC_ENABLED_STORAGE_KEY,
      enabled ? "1" : "0",
    );
  } catch {
    // ignore storage failures
  }
}

function getStoredVaultMetadataOverrides(): VaultMetadataOverrides {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(VAULT_METADATA_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as VaultMetadataOverrides;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function setStoredVaultMetadataOverrides(
  overrides: VaultMetadataOverrides,
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      VAULT_METADATA_OVERRIDES_STORAGE_KEY,
      JSON.stringify(overrides),
    );
  } catch {
    // ignore storage failures
  }
}

function getBrowserBuildInfo(): {
  version: string;
  commit: string;
  build_date: string;
} {
  const version =
    typeof __IDA_BUILD_VERSION__ !== "undefined" && __IDA_BUILD_VERSION__.trim()
      ? __IDA_BUILD_VERSION__.trim()
      : "unknown";
  const commit =
    typeof __IDA_BUILD_COMMIT__ !== "undefined" && __IDA_BUILD_COMMIT__.trim()
      ? __IDA_BUILD_COMMIT__.trim()
      : "unknown";
  const buildDate =
    typeof __IDA_BUILD_DATE__ !== "undefined" && __IDA_BUILD_DATE__.trim()
      ? __IDA_BUILD_DATE__.trim()
      : "unknown";

  return {
    version,
    commit,
    build_date: buildDate,
  };
}

function parseCalendarTimestampSeconds(
  value: string | null | undefined,
): number | null {
  if (!value) return null;
  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs)) return null;
  return Math.floor(parsedMs / 1000);
}

type BrowserCalendarMetricsConfig = {
  include_internal_meetings: boolean;
  include_partner_meetings: boolean;
  include_external_meetings: boolean;
  include_unaccepted_internal_meetings: boolean;
  include_unaccepted_partner_meetings: boolean;
  include_unaccepted_external_meetings: boolean;
  internal_domains: string[];
  partner_domains: string[];
  ignored_domains: string[];
};

type BrowserMeetingClass = "internal" | "partner" | "external";

function isBrowserSessionMeetingClassFilterOption(
  value: string,
): value is BrowserMeetingClass {
  return value === "internal" || value === "partner" || value === "external";
}

type BrowserCalendarAttendee = {
  email?: string;
  display_name?: string | null;
  response_status?: string | null;
  is_self?: boolean;
};

type BrowserCalendarEvent = {
  id: string;
  summary: string;
  status?: string | null;
  recurring_event_id?: string | null;
  start: string;
  end: string;
  html_link: string;
  hangout_link?: string | null;
  attendees: BrowserCalendarAttendee[];
  attendees_omitted?: boolean;
};

type BrowserCalendarSyncStatus = {
  last_synced_at: number | null;
  last_error: string | null;
  fetched_event_count: number;
  updated_at: number | null;
};

type BrowserCalendarServerSyncResponse = {
  changed_session_count?: number;
  changedSessionCount?: number;
  fetched_event_count?: number;
  fetchedEventCount?: number;
  materialized_session_count?: number;
  materializedSessionCount?: number;
};

type BrowserCalendarEventRefreshStatus =
  "linked" | "updated" | "unlinked" | "cancelled" | "declined" | "deleted";

type BrowserCalendarServerRefreshResponse = {
  status?: string;
  event?: unknown;
};

export type GongSessionImportResult = {
  vaultId: string;
  sessionId: string;
  calendarEventId: string;
  matchedCalls: number;
  importedCalls: number;
  missingTranscripts: number;
  transcriptSegmentsUpserted: number;
  accountMatched: boolean;
  cached: boolean;
};

export type GongAccountImportResult = {
  vaultId: string;
  accountId: string;
  lookbackDays: number;
  scannedCalls: number;
  matchedCalls: number;
  createdSessions: number;
  linkedSessions: number;
  importedTranscripts: number;
  cachedTranscripts: number;
  missingTranscripts: number;
  transcriptSegmentsUpserted: number;
  accountConflicts: number;
};

export type GongIntegrationStatus = {
  configured: boolean;
  enabled: boolean;
  vaultId: string;
  authType: "manual" | "oauth" | null;
  oauthAvailable: boolean;
  apiBaseUrl: string | null;
  gongWorkspaceId: string | null;
  accessKeyLastFour: string | null;
  canManage: boolean;
  status: string;
  completedAt: string | null;
  lastError: string | null;
  callsImported: number;
  lastTestedAt: string | null;
  lastTestSucceeded: boolean | null;
  lastTestError: string | null;
};

export type GongOAuthStart = {
  authorizationUrl: string;
  expiresAt: string;
};

export type SaveGongIntegrationInput = {
  vaultId: string;
  accessKey?: string | null;
  accessKeySecret?: string | null;
  apiBaseUrl: string;
  gongWorkspaceId?: string | null;
  enabled: boolean;
  testConnection?: boolean;
};

const DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG: BrowserCalendarMetricsConfig =
  {
    include_internal_meetings: false,
    include_partner_meetings: true,
    include_external_meetings: true,
    include_unaccepted_internal_meetings: false,
    include_unaccepted_partner_meetings: true,
    include_unaccepted_external_meetings: true,
    internal_domains: [],
    partner_domains: [],
    ignored_domains: [...DEFAULT_CALENDAR_IGNORED_DOMAINS],
  };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeCalendarAttendeePayload(
  value: unknown,
): BrowserCalendarAttendee | null {
  if (!isPlainRecord(value)) return null;

  const email = optionalString(value.email)?.trim();
  if (!email) return null;

  return {
    email,
    display_name:
      optionalString(value.display_name ?? value.displayName) ?? undefined,
    response_status: optionalString(
      value.response_status ?? value.responseStatus,
    ),
    is_self: value.is_self === true || value.self === true,
  };
}

function normalizeCalendarEventPayload(
  value: unknown,
): BrowserCalendarEvent | null {
  if (!isPlainRecord(value)) return null;

  const id = optionalString(value.id)?.trim();
  if (!id) return null;

  const attendees = Array.isArray(value.attendees)
    ? value.attendees
        .map(normalizeCalendarAttendeePayload)
        .filter(
          (attendee): attendee is BrowserCalendarAttendee => attendee !== null,
        )
    : [];

  return {
    id,
    summary: optionalString(value.summary) ?? "(No title)",
    status: optionalString(value.status),
    recurring_event_id: optionalString(
      value.recurring_event_id ?? value.recurringEventId,
    ),
    start: optionalString(value.start) ?? "",
    end: optionalString(value.end) ?? "",
    html_link: optionalString(value.html_link ?? value.htmlLink) ?? "",
    hangout_link: optionalString(value.hangout_link ?? value.hangoutLink),
    attendees,
    attendees_omitted:
      value.attendees_omitted === true || value.attendeesOmitted === true,
  };
}

function normalizeCalendarEventsPayload(
  value: unknown,
): BrowserCalendarEvent[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(normalizeCalendarEventPayload)
    .filter((event): event is BrowserCalendarEvent => event !== null);
}

function hasUsableId(record: Record<string, unknown>): boolean {
  return (
    record.id !== null &&
    record.id !== undefined &&
    String(record.id).trim() !== ""
  );
}

function getDefaultBrowserCalendarSyncStatus(): BrowserCalendarSyncStatus {
  return {
    last_synced_at: null,
    last_error: null,
    fetched_event_count: 0,
    updated_at: null,
  };
}

function parseBrowserCalendarSyncStatus(
  raw: string | null,
): BrowserCalendarSyncStatus | null {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<BrowserCalendarSyncStatus> & {
    last_delta_sync_at?: unknown;
    cached_event_count?: unknown;
    last_cache_update_at?: unknown;
  };
  return {
    last_synced_at:
      typeof parsed.last_synced_at === "number"
        ? parsed.last_synced_at
        : typeof parsed.last_delta_sync_at === "number"
          ? parsed.last_delta_sync_at
          : null,
    last_error:
      typeof parsed.last_error === "string" ? parsed.last_error : null,
    fetched_event_count:
      typeof parsed.fetched_event_count === "number"
        ? Math.max(0, Math.floor(parsed.fetched_event_count))
        : typeof parsed.cached_event_count === "number"
          ? Math.max(0, Math.floor(parsed.cached_event_count))
          : 0,
    updated_at:
      typeof parsed.updated_at === "number"
        ? parsed.updated_at
        : typeof parsed.last_cache_update_at === "number"
          ? parsed.last_cache_update_at
          : null,
  };
}

function getStoredBrowserCalendarSyncStatus(): BrowserCalendarSyncStatus {
  if (typeof window === "undefined") {
    return getDefaultBrowserCalendarSyncStatus();
  }

  try {
    return (
      parseBrowserCalendarSyncStatus(
        localStorage.getItem(CALENDAR_SYNC_STATUS_STORAGE_KEY),
      ) ??
      parseBrowserCalendarSyncStatus(
        localStorage.getItem(LEGACY_CALENDAR_CACHE_STATUS_STORAGE_KEY),
      ) ??
      getDefaultBrowserCalendarSyncStatus()
    );
  } catch {
    return getDefaultBrowserCalendarSyncStatus();
  }
}

function setStoredBrowserCalendarSyncStatus(
  status: BrowserCalendarSyncStatus,
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      CALENDAR_SYNC_STATUS_STORAGE_KEY,
      JSON.stringify(status),
    );
    localStorage.removeItem(LEGACY_CALENDAR_CACHE_STATUS_STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
}

function markBrowserCalendarSyncStatus(
  options: {
    lastError?: string | null;
    touchedSyncAt?: boolean;
    fetchedEventCount?: number;
  } = {},
): BrowserCalendarSyncStatus {
  const previous = getStoredBrowserCalendarSyncStatus();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const next: BrowserCalendarSyncStatus = {
    ...previous,
    updated_at: nowSeconds,
  };

  if (options.touchedSyncAt) {
    next.last_synced_at = nowSeconds;
  }

  if (options.lastError !== undefined) {
    next.last_error = options.lastError;
  }

  if (typeof options.fetchedEventCount === "number") {
    next.fetched_event_count = Math.max(
      0,
      Math.floor(options.fetchedEventCount),
    );
  }

  setStoredBrowserCalendarSyncStatus(next);
  return next;
}

function normalizeCalendarMetricsConfigInput(
  value: unknown,
): BrowserCalendarMetricsConfig {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG };
  }

  const candidate = value as Partial<{
    include_internal_meetings: unknown;
    include_partner_meetings: unknown;
    include_external_meetings: unknown;
    include_unaccepted_internal_meetings: unknown;
    include_unaccepted_partner_meetings: unknown;
    include_unaccepted_external_meetings: unknown;
    includeInternalMeetings: unknown;
    includePartnerMeetings: unknown;
    includeExternalMeetings: unknown;
    includeUnacceptedInternalMeetings: unknown;
    includeUnacceptedPartnerMeetings: unknown;
    includeUnacceptedExternalMeetings: unknown;
    internal_domains: unknown;
    internalDomains: unknown;
    partner_domains: unknown;
    partnerDomains: unknown;
    ignored_domains: unknown;
    ignoredDomains: unknown;
  }>;

  return {
    include_internal_meetings: Boolean(
      candidate.include_internal_meetings ??
      candidate.includeInternalMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_internal_meetings,
    ),
    include_partner_meetings: Boolean(
      candidate.include_partner_meetings ??
      candidate.includePartnerMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_partner_meetings,
    ),
    include_external_meetings: Boolean(
      candidate.include_external_meetings ??
      candidate.includeExternalMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_external_meetings,
    ),
    include_unaccepted_internal_meetings: Boolean(
      candidate.include_unaccepted_internal_meetings ??
      candidate.includeUnacceptedInternalMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_unaccepted_internal_meetings,
    ),
    include_unaccepted_partner_meetings: Boolean(
      candidate.include_unaccepted_partner_meetings ??
      candidate.includeUnacceptedPartnerMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_unaccepted_partner_meetings,
    ),
    include_unaccepted_external_meetings: Boolean(
      candidate.include_unaccepted_external_meetings ??
      candidate.includeUnacceptedExternalMeetings ??
      DEFAULT_AUTO_LINK_CALENDAR_METRICS_CONFIG.include_unaccepted_external_meetings,
    ),
    internal_domains: normalizePartnerDomainsInput(
      candidate.internal_domains ?? candidate.internalDomains,
    ),
    partner_domains: normalizePartnerDomainsInput(
      candidate.partner_domains ?? candidate.partnerDomains,
    ),
    ignored_domains: normalizeIgnoredDomainsInput(
      candidate.ignored_domains ?? candidate.ignoredDomains,
    ),
  };
}

function normalizeCalendarDomainRulesInput(value: unknown): {
  internal_domains: string[];
  partner_domains: string[];
  ignored_domains: string[];
} {
  if (!value || typeof value !== "object") {
    return {
      internal_domains: [],
      partner_domains: [],
      ignored_domains: [...DEFAULT_CALENDAR_IGNORED_DOMAINS],
    };
  }

  const candidate = value as Partial<{
    internal_domains: unknown;
    internalDomains: unknown;
    partner_domains: unknown;
    partnerDomains: unknown;
    ignored_domains: unknown;
    ignoredDomains: unknown;
  }>;

  return {
    internal_domains: normalizePartnerDomainsInput(
      candidate.internal_domains ?? candidate.internalDomains,
    ),
    partner_domains: normalizePartnerDomainsInput(
      candidate.partner_domains ?? candidate.partnerDomains,
    ),
    ignored_domains: normalizeIgnoredDomainsInput(
      candidate.ignored_domains ?? candidate.ignoredDomains,
    ),
  };
}

async function getBrowserUserEmailLowercase(): Promise<string | null> {
  const now = Date.now();
  const hasFreshNullCache =
    _cachedBrowserUserInfo === null &&
    now - _cachedBrowserUserInfoFetchedAt < BROWSER_USER_INFO_NULL_CACHE_TTL_MS;

  const hasFreshUserCache = _cachedBrowserUserInfo != null &&
    now - _cachedBrowserUserInfoFetchedAt < BROWSER_USER_INFO_CACHE_TTL_MS;
  if (!hasFreshUserCache && !hasFreshNullCache) {
    _cachedBrowserUserInfo = await fetchBrowserUserInfoFromApi();
    _cachedBrowserUserInfoFetchedAt = now;
  }

  const email = _cachedBrowserUserInfo?.email?.trim().toLowerCase() ?? "";
  return email.length > 0 ? email : null;
}

function calendarSessionOwnedBy(
  session: { owner_email?: string | null },
  ownerEmail: string | null,
): boolean {
  if (!ownerEmail) return false;
  return (
    String(session.owner_email ?? "")
      .trim()
      .toLowerCase() === ownerEmail
  );
}

function shouldIncludeOwnedOrLegacyManualSession(
  session: { owner_email?: string | null; calendar_event_id?: string | null },
  ownerEmail: string | null,
): boolean {
  if (!ownerEmail) return true;

  const sessionOwner = String(session.owner_email ?? "")
    .trim()
    .toLowerCase();
  if (sessionOwner.length > 0) {
    return sessionOwner === ownerEmail;
  }

  return String(session.calendar_event_id ?? "").trim().length === 0;
}

function normalizeCalendarDomain(
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeDomainForAccountMatch(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeCalendarDomain(value);
  if (!normalized) return null;
  return (
    normalized
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/$/, "")
      .split("/")[0] ?? null
  );
}

const excludedCompanyHosts = new Set(nonCompanyDomains.trim().split(/\s+/));
const companyHostPattern = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function splitAccountDomains(value: string | null | undefined): string[] {
  if (!value) return [];
  const domains: string[] = [];
  for (const part of value.split(/[;,\n]/)) {
    const domain = normalizeDomainForAccountMatch(part)?.replace(/\.$/, "");
    if (domain && domain.length <= 253 && companyHostPattern.test(domain) && !excludedCompanyHosts.has(domain) && !domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
}

async function stableDomainAccountId(
  vaultId: string,
  domain: string,
): Promise<string | null> {
  const normalizedVaultId = vaultId.trim().toLowerCase();
  const normalizedDomain = normalizeDomainForAccountMatch(domain);
  if (!normalizedVaultId || !normalizedDomain) return null;

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${normalizedVaultId}\0${normalizedDomain}\0`),
  );
  const suffix = Array.from(new Uint8Array(digest).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `cal_acct_${suffix}`;
}

function accountDomainMatchesInput(accountDomain: string | null | undefined, requested: string): boolean {
  return splitAccountDomains(accountDomain).includes(requested);
}

function normalizePartnerDomainsInput(value: unknown): string[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\n;]/)
      : [];
  const domains: string[] = [];
  for (const raw of values) {
    const domain = normalizeDomainForAccountMatch(String(raw ?? ""));
    if (domain && domain.includes(".") && !domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
}

function normalizeIgnoredDomainsInput(value: unknown): string[] {
  const domains = [...DEFAULT_CALENDAR_IGNORED_DOMAINS];
  for (const domain of normalizePartnerDomainsInput(value)) {
    if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
}

function inferDisplayNameFromEmail(email: string): string {
  const emailPart = email.split("@")[0] ?? email;
  const normalized = emailPart
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim();
  return normalized || email;
}

function stablePersonId(vaultId: string, canonicalEmail: string): string {
  return `person:${vaultId}:${canonicalEmail}`;
}

function selectCanonicalPersonRecord<
  T extends {
    id: string;
    vault_id: string;
    canonical_email?: string | null;
    person_identity?: string | null;
    updated_at?: number | null;
    created_at?: number | null;
    deleted?: number | boolean | null;
  },
>(people: T[], vaultId: string, canonicalEmail: string): T | null {
  const normalizedEmail = canonicalEmail.trim().toLowerCase();
  const matches = people.filter(
    (person) =>
      person.vault_id === vaultId &&
      !person.deleted &&
      personHasEmail({ ...person, canonical_email: person.canonical_email || "" }, normalizedEmail),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const updatedDiff = Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0);
    if (updatedDiff !== 0) return updatedDiff;
    const createdDiff = Number(b.created_at ?? 0) - Number(a.created_at ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return String(a.id).localeCompare(String(b.id));
  });
  return matches[0] ?? null;
}

function stableAccountPersonId(
  vaultId: string,
  accountId: string,
  personId: string,
): string {
  return `account_person:${vaultId}:${accountId}:${personId}`;
}

function extractCanonicalEmailFromStablePersonId(
  personId: string | null | undefined,
  vaultId: string,
): string | null {
  const normalizedPersonId = String(personId ?? "").trim();
  if (!normalizedPersonId) return null;

  const prefix = `person:${vaultId}:`;
  if (!normalizedPersonId.startsWith(prefix)) {
    return null;
  }

  const email = normalizedPersonId.slice(prefix.length).trim().toLowerCase();
  return email && email.includes("@") ? email : null;
}

function resolveBrowserApiOrigin(): string {
  if (typeof window === "undefined") return "";

  const configuredOrigin = String(import.meta.env.VITE_API_ORIGIN ?? "").trim();
  if (configuredOrigin) {
    return configuredOrigin.replace(/\/+$/, "");
  }

  // Default to same-origin so local dev can rely on the Vite `/api` proxy
  // target instead of forcing requests to localhost:3000.
  return window.location.origin;
}

function buildBrowserApiUrl(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const origin = resolveBrowserApiOrigin();
  return origin ? `${origin}${normalizedPath}` : normalizedPath;
}

export interface EmailNotificationPreferences {
  enabled: boolean;
  task_assigned: boolean;
  account_comments: boolean;
}

export async function getEmailNotificationPreferences(): Promise<EmailNotificationPreferences> {
  if (isDesktop()) {
    return invoke<EmailNotificationPreferences>("get_email_notification_preferences");
  }
  const response = await fetch(
    buildBrowserApiUrl("/api/email/notification-preferences"),
    { credentials: "include" },
  );
  if (!response.ok) {
    throw new Error(`Failed to load email preferences (${response.status})`);
  }
  return (await response.json()) as EmailNotificationPreferences;
}

export async function updateEmailNotificationPreferences(
  preferences: EmailNotificationPreferences,
): Promise<EmailNotificationPreferences> {
  if (isDesktop()) {
    return invoke<EmailNotificationPreferences>("update_email_notification_preferences", { preferences });
  }
  const response = await fetch(
    buildBrowserApiUrl("/api/email/notification-preferences"),
    {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(preferences),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to save email preferences (${response.status})`);
  }
  return (await response.json()) as EmailNotificationPreferences;
}

async function fetchBrowserAccountEmails(
  vaultId: string,
  accountIdentifier: string,
  maxResults = 8,
  threadId?: string,
): Promise<AccountEmailPreview[]> {
  const url = new URL(buildBrowserApiUrl("/api/auth/gmail/account-emails"));
  url.searchParams.set("vault_id", vaultId);
  url.searchParams.set("account_identifier", accountIdentifier);
  if (threadId) url.searchParams.set("thread_id", threadId);
  url.searchParams.set(
    "max_results",
    String(Math.max(1, Math.min(8, Math.floor(maxResults) || 8))),
  );
  const response = await fetch(url.toString(), {
    credentials: "include",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      payload?.message ||
        payload?.error ||
        `Failed to fetch account emails (${response.status})`,
    );
  }
  const payload = (await response.json()) as unknown;
  return Array.isArray(payload) ? (payload as AccountEmailPreview[]) : [];
}

function previewApiResponseBody(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 200);
}

function isLikelyHtmlResponse(body: string): boolean {
  const trimmed = body.trim().toLowerCase();
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html");
}

async function parseJsonApiResponse<T>(
  response: Response,
  context: string,
): Promise<T> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const rawBody = await response.text();

  if (!rawBody) {
    throw new Error(`${context} returned an empty response body`);
  }

  if (isLikelyHtmlResponse(rawBody)) {
    const preview = previewApiResponseBody(rawBody);
    const loweredPreview = preview.toLowerCase();
    const htmlHint = loweredPreview.includes("<title>ida")
      ? " It looks like the Ida index.html shell, which means this API request was routed to the frontend app instead of the backend API."
      : loweredPreview.includes("google") || loweredPreview.includes("sign in")
        ? " It looks like a login/auth HTML page."
        : "";

    throw new Error(
      `${context} returned HTML instead of JSON (status ${response.status}, url ${response.url}, content-type ${contentType || "unknown"}).${htmlHint} Response preview: ${preview}`,
    );
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch {
    const preview = previewApiResponseBody(rawBody);
    throw new Error(
      `${context} returned invalid JSON (status ${response.status}, content-type ${contentType || "unknown"}). Response preview: ${preview}`,
    );
  }
}

async function fetchBrowserUpcomingCalendarEvents(
  maxResults = 25,
): Promise<BrowserCalendarEvent[]> {
  const clamped = Math.max(1, Math.min(250, Math.floor(maxResults) || 25));
  const response = await fetch(
    buildBrowserApiUrl(`/api/auth/calendar/upcoming?max_results=${clamped}`),
    {
      credentials: "include",
      headers: {
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    const detailsRaw = await response.text().catch(() => "");
    const details = previewApiResponseBody(detailsRaw);
    const htmlHint = isLikelyHtmlResponse(detailsRaw)
      ? " Received HTML response; check auth session and /api proxy configuration."
      : "";
    throw new Error(
      details
        ? `Failed to fetch upcoming calendar events (${response.status}): ${details}${htmlHint}`
        : `Failed to fetch upcoming calendar events (${response.status})`,
    );
  }

  const payload = await parseJsonApiResponse<unknown>(
    response,
    "Upcoming calendar events API",
  );
  return Array.isArray(payload) ? (payload as BrowserCalendarEvent[]) : [];
}

async function fetchBrowserCalendarEventById(
  eventId: string,
): Promise<BrowserCalendarEvent | null> {
  const trimmedEventId = eventId.trim();
  if (!trimmedEventId) {
    return null;
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => {
    controller.abort(new Error("Calendar event request timed out"));
  }, CALENDAR_EVENT_FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(
      buildBrowserApiUrl(
        `/api/auth/calendar/event/${encodeURIComponent(trimmedEventId)}`,
      ),
      {
        credentials: "include",
        headers: {
          Accept: "application/json",
        },
        signal: controller.signal,
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("Calendar event request timed out");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    const detailsRaw = await response.text().catch(() => "");
    const details = previewApiResponseBody(detailsRaw);
    const htmlHint = isLikelyHtmlResponse(detailsRaw)
      ? " Received HTML response; check auth session and /api proxy configuration."
      : "";
    throw new Error(
      details
        ? `Failed to fetch calendar event (${response.status}): ${details}${htmlHint}`
        : `Failed to fetch calendar event (${response.status})`,
    );
  }

  markBrowserCalendarSyncStatus({ lastError: null });
  return await parseJsonApiResponse<BrowserCalendarEvent | null>(
    response,
    "Calendar event API",
  );
}

async function runBrowserServerCalendarSync(
  endpoint: "sync" | "auto-link",
  rawConfig: unknown,
  options: { skipLocalHydration?: boolean; forceRefresh?: boolean } = {},
): Promise<{
  processedCount: number;
  fetchedEventCount: number;
  materializedSessionCount: number;
}> {
  if (!getStoredCalendarSyncEnabled()) {
    return {
      processedCount: 0,
      fetchedEventCount: 0,
      materializedSessionCount: 0,
    };
  }

  const vaultId = await resolvePrimaryActiveVaultId();
  if (!vaultId) {
    return {
      processedCount: 0,
      fetchedEventCount: 0,
      materializedSessionCount: 0,
    };
  }

  const response = await fetch(
    buildBrowserApiUrl(`/api/auth/calendar/${endpoint}`),
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        vault_id: vaultId,
        calendar_metrics_config: normalizeCalendarMetricsConfigInput(rawConfig),
        force_refresh: options.forceRefresh === true,
      }),
    },
  );

  if (!response.ok) {
    const detailsRaw = await response.text().catch(() => "");
    const details = previewApiResponseBody(detailsRaw);
    const htmlHint = isLikelyHtmlResponse(detailsRaw)
      ? " Received HTML response; check auth session and /api proxy configuration."
      : "";
    throw new Error(
      details
        ? `Calendar server sync failed (${response.status}): ${details}${htmlHint}`
        : `Calendar server sync failed (${response.status})`,
    );
  }

  const payload = await parseJsonApiResponse<BrowserCalendarServerSyncResponse>(
    response,
    "Calendar server sync API",
  );
  const processedCount = Number(
    payload.changed_session_count ?? payload.changedSessionCount ?? 0,
  );
  const fetchedEventCount = Number(
    payload.fetched_event_count ?? payload.fetchedEventCount ?? 0,
  );
  const materializedSessionCount = Number(
    payload.materialized_session_count ??
      payload.materializedSessionCount ??
      processedCount,
  );

  const shouldHydrateLocalCalendarChanges =
    (Number.isFinite(processedCount) && processedCount > 0) ||
    (Number.isFinite(materializedSessionCount) && materializedSessionCount > 0);

  if (!options.skipLocalHydration && shouldHydrateLocalCalendarChanges) {
    await browserInvoke("trigger_sync", { force: true });
  }

  return {
    processedCount: Number.isFinite(processedCount)
      ? Math.max(0, Math.floor(processedCount))
      : 0,
    fetchedEventCount: Number.isFinite(fetchedEventCount)
      ? Math.max(0, Math.floor(fetchedEventCount))
      : 0,
    materializedSessionCount: Number.isFinite(materializedSessionCount)
      ? Math.max(0, Math.floor(materializedSessionCount))
      : 0,
  };
}

async function runBrowserGongSessionImport(
  args?: Record<string, unknown>,
): Promise<GongSessionImportResult> {
  const sessionId = String(args?.sessionId ?? args?.session_id ?? "").trim();
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  if (!sessionId || !vaultId) {
    throw new Error("sessionId and vaultId are required");
  }

  const response = await fetch(
    buildBrowserApiUrl("/api/integrations/gong/import-session"),
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId,
        vaultId,
        forceRefresh:
          args?.forceRefresh === true || args?.force_refresh === true,
      }),
    },
  );
  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    const details = previewApiResponseBody(raw);
    throw new Error(
      details
        ? `Gong import failed (${response.status}): ${details}`
        : `Gong import failed (${response.status})`,
    );
  }

  const result = await parseJsonApiResponse<GongSessionImportResult>(
    response,
    "Gong session import API",
  );
  const { syncEngine } = await import("./syncEngine");
  await syncEngine.refreshUserDataAfterServerMutation();
  return result;
}

async function runBrowserGongAccountImport(
  args?: Record<string, unknown>,
): Promise<GongAccountImportResult> {
  const accountId = String(args?.accountId ?? args?.account_id ?? "").trim();
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  if (!accountId || !vaultId) {
    throw new Error("accountId and vaultId are required");
  }
  const rawLookbackDays = Number(
    args?.lookbackDays ?? args?.lookback_days ?? 90,
  );
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 600_000);
  let response: Response;
  try {
    response = await fetch(
      buildBrowserApiUrl("/api/integrations/gong/import-account"),
      {
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          accountId,
          vaultId,
          lookbackDays: Number.isFinite(rawLookbackDays)
            ? rawLookbackDays
            : 90,
          forceRefresh:
            args?.forceRefresh === true || args?.force_refresh === true,
        }),
      },
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Gong account import timed out after 10 minutes");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
  if (!response.ok) {
    await readBrowserGongError(response, "Gong account import");
  }
  const result = await parseJsonApiResponse<GongAccountImportResult>(
    response,
    "Gong account import API",
  );
  const { syncEngine } = await import("./syncEngine");
  await syncEngine.refreshUserDataAfterServerMutation();
  return result;
}

async function readBrowserGongError(
  response: Response,
  action: string,
): Promise<never> {
  const raw = await response.text().catch(() => "");
  let message = previewApiResponseBody(raw);
  try {
    const parsed = JSON.parse(raw) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      message = parsed.message.trim();
    }
  } catch {
    // Keep the safe response preview.
  }
  throw new Error(
    message
      ? `${action} failed (${response.status}): ${message}`
      : `${action} failed (${response.status})`,
  );
}

async function runBrowserGetGongIntegration(
  args?: Record<string, unknown>,
): Promise<GongIntegrationStatus> {
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  if (!vaultId) throw new Error("vaultId is required");
  const response = await fetch(
    buildBrowserApiUrl(
      `/api/integrations/gong/status?vaultId=${encodeURIComponent(vaultId)}`,
    ),
    { credentials: "include", headers: { Accept: "application/json" } },
  );
  if (!response.ok)
    return readBrowserGongError(response, "Load Gong integration");
  return parseJsonApiResponse<GongIntegrationStatus>(
    response,
    "Gong integration status API",
  );
}

async function runBrowserStartGongOAuth(
  args?: Record<string, unknown>,
): Promise<GongOAuthStart> {
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  if (!vaultId) throw new Error("vaultId is required");
  const response = await fetch(
    buildBrowserApiUrl("/api/integrations/gong/oauth/start"),
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ vaultId }),
    },
  );
  if (!response.ok) return readBrowserGongError(response, "Start Gong OAuth");
  return parseJsonApiResponse<GongOAuthStart>(response, "Gong OAuth start API");
}

async function runBrowserSaveGongIntegration(
  args?: Record<string, unknown>,
): Promise<GongIntegrationStatus> {
  const response = await fetch(
    buildBrowserApiUrl("/api/integrations/gong/config"),
    {
      method: "PUT",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        vaultId: String(args?.vaultId ?? args?.vault_id ?? "").trim(),
        accessKey: args?.accessKey ?? args?.access_key ?? null,
        accessKeySecret:
          args?.accessKeySecret ?? args?.access_key_secret ?? null,
        apiBaseUrl:
          args?.apiBaseUrl ?? args?.api_base_url ?? "https://api.gong.io",
        gongWorkspaceId:
          args?.gongWorkspaceId ?? args?.gong_workspace_id ?? null,
        enabled: args?.enabled !== false,
        testConnection:
          args?.testConnection === true || args?.test_connection === true,
      }),
    },
  );
  if (!response.ok)
    return readBrowserGongError(response, "Save Gong integration");
  return parseJsonApiResponse<GongIntegrationStatus>(
    response,
    "Gong integration config API",
  );
}

async function runBrowserTestGongIntegration(
  args?: Record<string, unknown>,
): Promise<{ ok: boolean; testedAt: string }> {
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  const response = await fetch(
    buildBrowserApiUrl("/api/integrations/gong/test"),
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ vaultId }),
    },
  );
  if (!response.ok)
    return readBrowserGongError(response, "Test Gong integration");
  return parseJsonApiResponse<{ ok: boolean; testedAt: string }>(
    response,
    "Gong integration test API",
  );
}

async function runBrowserDisconnectGongIntegration(
  args?: Record<string, unknown>,
): Promise<void> {
  const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
  const response = await fetch(
    buildBrowserApiUrl(
      `/api/integrations/gong/config?vaultId=${encodeURIComponent(vaultId)}`,
    ),
    { method: "DELETE", credentials: "include" },
  );
  if (!response.ok) {
    return readBrowserGongError(response, "Disconnect Gong integration");
  }
}

async function runBrowserServerRefreshLinkedCalendarEvent(
  args?: Record<string, unknown>,
): Promise<{
  status: BrowserCalendarEventRefreshStatus;
  event: BrowserCalendarEvent | null;
}> {
  const sessionId = String(args?.sessionId ?? args?.session_id ?? "").trim();
  const eventId = String(args?.eventId ?? args?.event_id ?? "").trim();
  if (!sessionId) {
    throw new Error("sessionId is required");
  }
  if (!eventId) {
    throw new Error("eventId is required");
  }

  const response = await fetch(
    buildBrowserApiUrl("/api/auth/calendar/refresh-linked"),
    {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        session_id: sessionId,
        event_id: eventId,
      }),
    },
  );

  if (!response.ok) {
    const detailsRaw = await response.text().catch(() => "");
    const details = previewApiResponseBody(detailsRaw);
    const htmlHint = isLikelyHtmlResponse(detailsRaw)
      ? " Received HTML response; check auth session and /api proxy configuration."
      : "";
    throw new Error(
      details
        ? `Calendar event refresh failed (${response.status}): ${details}${htmlHint}`
        : `Calendar event refresh failed (${response.status})`,
    );
  }

  const payload =
    await parseJsonApiResponse<BrowserCalendarServerRefreshResponse>(
      response,
      "Calendar linked event refresh API",
    );
  const rawStatus = String(payload.status ?? "linked").trim();
  const status = (
    [
      "linked",
      "updated",
      "unlinked",
      "cancelled",
      "declined",
      "deleted",
    ].includes(rawStatus)
      ? rawStatus
      : "linked"
  ) as BrowserCalendarEventRefreshStatus;
  const event =
    payload.event === null || payload.event === undefined
      ? null
      : normalizeCalendarEventPayload(payload.event);

  if (status !== "linked") {
    window.dispatchEvent(
      new CustomEvent("ida:sync-data-changed", {
        detail: {
          reason: "session-calendar-refresh",
          domains: ["sessions", "accounts", "calendar"],
        },
      }),
    );
    window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
  }

  return { status, event };
}

function isCalendarAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.includes("missing_auth") ||
    message.includes("forbidden") ||
    message.includes("Calendar access is unavailable for this session") ||
    message.includes("Calendar API access denied") ||
    message.includes("calendar.events.readonly") ||
    message.includes("Please sign in again")
  );
}

function hasStoredCalendarAuthError(): boolean {
  if (!getStoredCalendarSyncEnabled()) {
    return true;
  }

  const lastError = getStoredBrowserCalendarSyncStatus().last_error;
  if (!lastError) {
    return false;
  }

  return isCalendarAuthError(lastError);
}

// ---------------------------------------------------------------------------
// invoke – command dispatcher
// ---------------------------------------------------------------------------

/**
 * Call a backend command.
 *
 * - **Desktop (Tauri):** delegates to `@tauri-apps/api/core` invoke().
 * - **Browser:** reads/writes from SQLite (@sqlite.org/sqlite-wasm + OPFS) via sqlitedb.ts
 *   for data queries, and queues mutations for background sync (TODO: US-004 sync engine).
 *
 * The generic type parameter `T` is the expected return type.
 */
export async function invoke<T = void>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (
    readAdminWorkspaceAccessSession() &&
    isAdminWorkspaceWriteCommand(cmd)
  ) {
    throw new Error(
      "Super-admin workspace access is read-only. Exit the workspace before making changes or syncing calendar data.",
    );
  }

  if (cmd === "sync_calendar_event_times") {
    const forceRefresh = Boolean(
      args?.forceRefresh ?? args?.force_refresh ?? args?.force,
    );
    return runCoalescedCalendarSync(
      async () => {
        if (isDesktop()) {
          const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
          const transformedArgs = buildDesktopInvokeArgs(
            args ? { ...args } : undefined,
          );
          const result = await tauriInvoke<number>(cmd, transformedArgs);
          return normalizeDesktopCommandResult(
            cmd,
            result,
            tauriInvoke,
          ) as Promise<number>;
        }

        return browserInvoke<number>(cmd, args);
      },
      { force: forceRefresh },
    ) as T;
  }

  if (cmd === "auto_link_calendar_events") {
    return runCoalescedCalendarAutoLink(async () => {
      if (isDesktop()) {
        const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
        const transformedArgs = buildDesktopInvokeArgs(
          args ? { ...args } : undefined,
        );
        const result = await tauriInvoke<number>(cmd, transformedArgs);
        return normalizeDesktopCommandResult(
          cmd,
          result,
          tauriInvoke,
        ) as Promise<number>;
      }

      return browserInvoke<number>(cmd, args);
    }) as T;
  }

  if (isDesktop()) {
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    const transformedArgs: Record<string, unknown> | undefined = args
      ? { ...args }
      : undefined;

    if (cmd === "hydrate_admin_workspace" && transformedArgs) {
      delete transformedArgs.workspaceId;
    }

    if (transformedArgs) {
      for (const key of Object.keys(transformedArgs)) {
        if (DESKTOP_ACCOUNT_ID_ARG_KEYS.has(key)) {
          transformedArgs[key] = await resolveDesktopAccountLocalIdRaw(
            tauriInvoke,
            transformedArgs[key],
          );
        } else if (DESKTOP_SESSION_ID_ARG_KEYS.has(key)) {
          transformedArgs[key] = await resolveDesktopSessionLocalIdRaw(
            tauriInvoke,
            transformedArgs[key],
          );
        }
      }
    }

    try {
      const result = await tauriInvoke<T>(
        cmd,
        buildDesktopInvokeArgs(transformedArgs),
      );
      if (cmd === "list_cloud_vaults" && Array.isArray(result)) {
        return includeAdminWorkspace(
          result as Array<CloudVaultInfo & { vault_id: string }>,
        ) as T;
      }
      return normalizeDesktopCommandResult(cmd, result, tauriInvoke);
    } catch (error) {
      if (cmd === "update_user_profile") {
        const message = extractDesktopInvokeErrorMessage(error);
        const requestedUsername =
          typeof transformedArgs?.username === "string"
            ? normalizeUsernameInput(transformedArgs.username)
            : "";

        if (/username/i.test(message) && /taken/i.test(message)) {
          throw new Error(
            formatUsernameTakenMessage(requestedUsername || "username"),
          );
        }

        throw new Error(message || "Failed to update profile");
      }

      throw error;
    }
  }

  // Browser fallback: read from IndexedDB for known query commands.
  // Mutations will be handled by the sync engine (US-004).
  return browserInvoke<T>(cmd, args);
}

// ---------------------------------------------------------------------------
// Fun session name generator (mirrors petname crate from desktop app)
// ---------------------------------------------------------------------------

const ADJECTIVES = [
  "bold",
  "brave",
  "bright",
  "calm",
  "clever",
  "cool",
  "daring",
  "eager",
  "fierce",
  "gentle",
  "happy",
  "keen",
  "lively",
  "mighty",
  "noble",
  "proud",
  "quick",
  "sharp",
  "swift",
  "vivid",
  "warm",
  "witty",
  "zesty",
  "agile",
  "cosmic",
  "dapper",
  "epic",
  "fancy",
  "grand",
  "humble",
  "jolly",
  "lucky",
  "mystic",
  "neat",
  "plucky",
  "radiant",
  "savvy",
  "stellar",
  "tender",
  "upbeat",
];

const ANIMALS = [
  "badger",
  "bear",
  "bison",
  "bobcat",
  "caribou",
  "cheetah",
  "cobra",
  "condor",
  "coyote",
  "crane",
  "dolphin",
  "eagle",
  "falcon",
  "ferret",
  "fox",
  "gazelle",
  "hawk",
  "heron",
  "jaguar",
  "kestrel",
  "lemur",
  "leopard",
  "lion",
  "lynx",
  "marten",
  "moose",
  "mustang",
  "osprey",
  "otter",
  "owl",
  "panther",
  "parrot",
  "pelican",
  "penguin",
  "puma",
  "quail",
  "raven",
  "salmon",
  "shark",
  "sparrow",
  "stork",
  "swan",
  "tiger",
  "toucan",
  "viper",
  "walrus",
  "whale",
  "wolf",
];

function generateFunSessionName(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
  return `${adj[0].toUpperCase()}${adj.slice(1)} ${animal[0].toUpperCase()}${animal.slice(1)}`;
}

async function generateUniqueSessionSlug(
  baseTitle: string,
  vaultId: string | null,
): Promise<string> {
  const localdb = await import("./sqlitedb");
  const base =
    baseTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "untitled";

  const allSessions = await localdb.getAll(localdb.STORE_SESSIONS);
  const vaultSessions = vaultId
    ? allSessions.filter((s) => s.vault_id === vaultId)
    : allSessions;
  const existingSlugs = new Set(
    vaultSessions.map((s) => s.slug).filter(Boolean),
  );

  if (!existingSlugs.has(base)) return base;

  let counter = 2;
  while (existingSlugs.has(`${base}-${counter}`)) counter++;
  return `${base}-${counter}`;
}

async function generateUniqueAccountSlug(
  baseName: string,
  vaultId: string | null,
  excludeAccountId?: string,
): Promise<string> {
  const localdb = await import("./sqlitedb");
  const base =
    baseName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "account";

  const allAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
  const vaultAccounts = vaultId
    ? allAccounts.filter((a) => a.vault_id === vaultId)
    : allAccounts;
  const existingSlugs = new Set(
    vaultAccounts
      .filter((a) => !excludeAccountId || a.id !== excludeAccountId)
      .map((a) => a.slug)
      .filter(Boolean),
  );

  if (!existingSlugs.has(base)) return base;

  let counter = 2;
  while (existingSlugs.has(`${base}-${counter}`)) counter++;
  return `${base}-${counter}`;
}

async function getLocalAccountByIdOrSlug(
  accountIdOrSlug: string,
  preferredVaultId?: string | null,
  activeVaultIds: readonly string[] = [],
) {
  const localdb = await import("./sqlitedb");
  const byId = await localdb.getById(localdb.STORE_ACCOUNTS, accountIdOrSlug);
  if (byId) {
    if (!preferredVaultId || byId.vault_id === preferredVaultId || activeVaultIds.includes(byId.vault_id ?? "")) {
      return byId;
    }
  }

  const allAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
  const scopedAccounts = preferredVaultId
    ? allAccounts.filter((account) => account.vault_id === preferredVaultId)
    : allAccounts;

  const scopedById = scopedAccounts.find(
    (account) => account.id === accountIdOrSlug,
  );
  if (scopedById) return scopedById;

  const bySlug = await localdb.getAllByIndex(
    localdb.STORE_ACCOUNTS,
    "by_slug",
    accountIdOrSlug,
  );
  if (bySlug.length > 0) {
    const scopedBySlug = preferredVaultId
      ? bySlug.find((account) => account.vault_id === preferredVaultId)
      : bySlug[0];
    if (scopedBySlug) return scopedBySlug;
    const activeMatch = bySlug.find((account) => activeVaultIds.includes(account.vault_id ?? ""));
    if (activeMatch) return activeMatch;
  }

  const target = await localdb.resolveMergedAccount(accountIdOrSlug, preferredVaultId ?? null);
  if (target) return localdb.getById(localdb.STORE_ACCOUNTS, target);

  // Legacy fallback: older local rows may not have slug populated yet.
  const normalized = accountIdOrSlug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!normalized) return null;

  return (
    scopedAccounts.find((account) => {
      const nameSlug = account.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      return nameSlug === normalized;
    }) ?? null
  );
}

function normalizeTalkTrackId(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

export function normalizeId(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function normalizeTimestampSeconds(
  value: number | undefined,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  // Older web handlers wrote milliseconds; normalize back to unix seconds.
  if (value > 100_000_000_000) {
    return Math.floor(value / 1000);
  }
  return Math.floor(value);
}

function normalizeActivityQueryLimit(value: unknown, fallback = 18): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(1, Math.min(100, Math.floor(numeric)));
}

function findTalkTrackById<T extends { id: string | number }>(
  tracks: T[],
  rawId: unknown,
): T | undefined {
  const id = normalizeTalkTrackId(rawId);
  if (!id) return undefined;
  return tracks.find((t) => normalizeTalkTrackId(t.id) === id);
}

export function nextMonotonicUpdatedAt(previousUpdatedAt?: number): number {
  const now = Math.floor(Date.now() / 1000);
  const normalizedPrevious = normalizeTimestampSeconds(previousUpdatedAt);
  if (typeof normalizedPrevious !== "number") return now;
  return Math.max(now, normalizedPrevious + 1);
}

type CrdtFieldMeta = { clock: number; actor: string };
type CrdtState = { version: number; fields: Record<string, CrdtFieldMeta> };

function bumpCrdtFields(
  existingStateRaw: string | Record<string, unknown> | null | undefined,
  changedFields: string[],
  actor: string,
  nowClock: number,
): string | null {
  let state: CrdtState = { version: 1, fields: {} };
  if (existingStateRaw) {
    try {
      const parsed =
        typeof existingStateRaw === "string"
          ? (JSON.parse(existingStateRaw) as CrdtState)
          : (existingStateRaw as CrdtState);
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.fields &&
        typeof parsed.fields === "object"
      ) {
        state = {
          version: typeof parsed.version === "number" ? parsed.version : 1,
          fields: parsed.fields,
        };
      }
    } catch {
      state = { version: 1, fields: {} };
    }
  }

  let nextClock = Object.values(state.fields)
    .map((meta) => (typeof meta.clock === "number" ? meta.clock : 0))
    .reduce((max, value) => Math.max(max, value), 0);
  nextClock = Math.max(nextClock, nowClock);

  for (const field of changedFields) {
    nextClock += 1;
    state.fields[field] = { clock: nextClock, actor };
  }

  return JSON.stringify(state);
}

function getBrowserCrdtActor(): string {
  try {
    const deviceId = localStorage.getItem("ida_device_id")?.trim();
    return deviceId ? `web:${deviceId}` : "web";
  } catch {
    return "web";
  }
}

async function resolvePrimaryActiveVaultId(): Promise<string | null> {
  const configuredVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
  if (configuredVaultId) return configuredVaultId;

  // Avoid touching local SQLite before workspace selection is finalized.
  const cloudVaults = await browserInvoke<CloudVaultInfo[]>(
    "list_cloud_vaults",
    {
      force: true,
    },
  );
  const fallbackVaultId = cloudVaults[0]?.vault_id ?? null;
  if (!fallbackVaultId) return null;

  const config = {
    active_vaults: [
      {
        vault_id: fallbackVaultId,
        enabled_for_chat: true,
        enabled_for_recommendations: true,
        priority: 1,
      },
    ],
  };
  localStorage.setItem("ida_workspace_config", JSON.stringify(config));
  window.dispatchEvent(
    new CustomEvent("ida:workspace-vault-changed", {
      detail: { active_vault_id: fallbackVaultId },
    }),
  );

  return fallbackVaultId;
}

function readStoredWorkspaceConfig(): Record<string, unknown> {
  const storedConfig = localStorage.getItem("ida_workspace_config");
  if (!storedConfig) {
    return { active_vaults: [] };
  }

  try {
    const parsed = JSON.parse(storedConfig);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : { active_vaults: [] };
  } catch {
    return { active_vaults: [] };
  }
}

function writeStoredWorkspaceConfig(config: Record<string, unknown>): void {
  localStorage.setItem("ida_workspace_config", JSON.stringify(config));
  window.dispatchEvent(
    new CustomEvent("workspace-config-updated", { detail: {} }),
  );
}

function getPrimaryActiveVaultIdFromWorkspaceConfig(): string | null {
  return getActiveVaultIdsFromWorkspaceConfig()[0] ?? null;
}

function isWithinActiveVaultScope(vaultId: string | null | undefined): boolean {
  const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
  const normalizedVaultId = typeof vaultId === "string" ? vaultId.trim() : "";

  return (
    activeVaultIds.length > 0 &&
    normalizedVaultId.length > 0 &&
    activeVaultIds.includes(normalizedVaultId)
  );
}

// ---------------------------------------------------------------------------
// Browser invoke stub – maps Tauri commands → local reads
// ---------------------------------------------------------------------------

/** Cached user info from /api/auth/me to avoid repeated fetches. */
let _cachedBrowserUserInfo:
  | {
      email: string;
      name: string;
      picture: string;
      username?: string | null;
      role?: string | null;
    }
  | null
  | undefined;
let _cachedBrowserUserInfoFetchedAt = 0;
const BROWSER_USER_INFO_NULL_CACHE_TTL_MS = 2_000;
const BROWSER_USER_INFO_CACHE_TTL_MS = 60_000;
let _browserAuthMeInFlightPromise: Promise<BrowserUserInfo | null> | null =
  null;
let _browserAuthMeUnauthorizedCooldownUntil = 0;
let _cachedCloudVaults: CloudVaultInfo[] | null = null;
let _cachedCloudVaultsFetchedAt = 0;
let _cachedCloudVaultsPromise: Promise<CloudVaultInfo[]> | null = null;
const CLOUD_VAULTS_CACHE_TTL_MS = 30_000;
let _browserVaultsUnauthorizedCooldownUntil = 0;

type BrowserUserInfo = {
  email: string;
  name: string;
  picture: string;
  username?: string | null;
  role?: string | null;
};

type BrowserVaultSourceSummary = {
  source_id: string;
  source_name: string;
  source_type: string;
  chunk_count: number;
  created_at: number;
  updated_at: number;
  created_by?: string;
};

type BrowserChatRole = "system" | "user" | "assistant";

type BrowserChatMessage = {
  role: BrowserChatRole;
  content: string;
};

async function fetchBrowserCloudVaults(
  force = false,
): Promise<CloudVaultInfo[]> {
  const now = Date.now();
  const inUnauthorizedCooldown = now < _browserVaultsUnauthorizedCooldownUntil;

  if (inUnauthorizedCooldown) {
    return _cachedCloudVaults ?? [];
  }

  if (
    !force &&
    _cachedCloudVaults &&
    now - _cachedCloudVaultsFetchedAt < CLOUD_VAULTS_CACHE_TTL_MS
  ) {
    return _cachedCloudVaults;
  }

  if (!force && _cachedCloudVaultsPromise) {
    return _cachedCloudVaultsPromise;
  }

  _cachedCloudVaultsPromise = (async () => {
    try {
      const res = await fetch("/api/sync/vaults", { credentials: "include" });
      if (!res.ok) {
        if (res.status === 401) {
          _browserVaultsUnauthorizedCooldownUntil =
            Date.now() + BROWSER_VAULTS_UNAUTH_COOLDOWN_MS;
        }
        return _cachedCloudVaults ?? [];
      }
      const data = await res.json();
      const vaults = (data.vaults ?? data) as CloudVaultInfo[];
      _cachedCloudVaults = includeAdminWorkspace(vaults) as CloudVaultInfo[];
      _cachedCloudVaultsFetchedAt = Date.now();
      return _cachedCloudVaults;
    } catch {
      return _cachedCloudVaults ?? [];
    } finally {
      _cachedCloudVaultsPromise = null;
    }
  })();

  return _cachedCloudVaultsPromise;
}

/**
 * Patch the in-memory cloud vault cache so that a subsequent
 * `get_workspace_config` call does not overwrite a realtime-delivered
 * `account_stages` update with stale cached data.
 */
export function patchCachedCloudVaultStages(
  vaultId: string,
  accountStages: unknown,
): void {
  if (!_cachedCloudVaults) return;
  const idx = _cachedCloudVaults.findIndex((v) => v.vault_id === vaultId);
  if (idx >= 0) {
    _cachedCloudVaults[idx] = {
      ..._cachedCloudVaults[idx],
      account_stages: accountStages as CloudVaultInfo["account_stages"],
    };
  }
}

export function patchCachedCloudVaultDomainRules(
  vaultId: string,
  calendarDomainRules: unknown,
): void {
  if (!_cachedCloudVaults) return;
  const idx = _cachedCloudVaults.findIndex((v) => v.vault_id === vaultId);
  if (idx >= 0) {
    _cachedCloudVaults[idx] = {
      ..._cachedCloudVaults[idx],
      calendar_domain_rules:
        normalizeCalendarDomainRulesInput(calendarDomainRules),
    };
  }
}

type LocalDocChatThread = {
  id: number;
  vault_id?: string;
  title: string;
  created_at: number;
  updated_at: number;
};

type LocalDocChatMessage = {
  id: number;
  thread_id: number;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
};

const DOC_CHAT_THREADS_STORAGE_KEY = "ida:web:doc-chat:threads";
const DOC_CHAT_MESSAGES_STORAGE_KEY = "ida:web:doc-chat:messages";
const DOC_CHAT_NEXT_ID_STORAGE_KEY = "ida:web:doc-chat:next-id";

const DEFAULT_WEB_CHAT_SUGGESTIONS = [
  "What docs do I have indexed?",
  "Summarize main topics",
  "What are the key concepts?",
];

function normalizeUsernameInput(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

function isValidUsername(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value);
}

function extractApiErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown };
    if (typeof parsed?.message === "string") {
      return parsed.message.trim();
    }
  } catch {
    // Fall back to the raw response body.
  }

  return trimmed;
}

function formatUsernameTakenMessage(username: string): string {
  return `Username @${username} is already taken.`;
}

function extractDesktopInvokeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim()) {
    return error.trim();
  }
  if (error && typeof error === "object") {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === "string" && maybeMessage.trim()) {
      return maybeMessage.trim();
    }
  }
  return "Command failed";
}

function normalizeDocsBaseUrlValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\/+$/, "");
  return normalized.length > 0 ? normalized : null;
}

function getStoredDocsBaseUrl(): string | null {
  return normalizeDocsBaseUrlValue(
    localStorage.getItem(DOCS_BASE_URL_STORAGE_KEY),
  );
}

function setStoredDocsBaseUrl(baseUrl: string | null): void {
  if (baseUrl) {
    localStorage.setItem(DOCS_BASE_URL_STORAGE_KEY, baseUrl);
    return;
  }
  localStorage.removeItem(DOCS_BASE_URL_STORAGE_KEY);
}
function getStoredInstantKeywordRecsEnabled(): boolean {
  const raw = localStorage.getItem(INSTANT_KEYWORD_RECS_ENABLED_STORAGE_KEY);
  if (raw === null) return true;
  return raw === "true";
}

function setStoredInstantKeywordRecsEnabled(enabled: boolean): void {
  localStorage.setItem(
    INSTANT_KEYWORD_RECS_ENABLED_STORAGE_KEY,
    enabled ? "true" : "false",
  );
}

function getKeywordTriggerStorageKey(vaultId: string | null): string {
  const scope = (vaultId ?? "").trim() || "__global__";
  return `${KEYWORD_TRIGGER_STORAGE_KEY_PREFIX}${scope}`;
}

function normalizeKeywordList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    keywords.push(trimmed);
  }
  return keywords;
}

function normalizeKeywordTriggerRecord(value: unknown): KeywordTrigger | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<KeywordTrigger>;
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0)
    return null;

  const keywords = normalizeKeywordList(candidate.keywords);
  if (keywords.length === 0) return null;

  if (
    typeof candidate.fts_query !== "string" ||
    candidate.fts_query.trim().length === 0
  ) {
    return null;
  }

  const createdAt =
    typeof candidate.created_at === "number" &&
    Number.isFinite(candidate.created_at)
      ? Math.trunc(candidate.created_at)
      : Math.floor(Date.now() / 1000);
  const updatedAt =
    typeof candidate.updated_at === "number" &&
    Number.isFinite(candidate.updated_at)
      ? Math.trunc(candidate.updated_at)
      : createdAt;

  return {
    id: candidate.id,
    keywords,
    fts_query: candidate.fts_query.trim(),
    enabled: candidate.enabled !== false,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function readStoredKeywordTriggers(vaultId: string | null): KeywordTrigger[] {
  const raw = localStorage.getItem(getKeywordTriggerStorageKey(vaultId));
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed
      .map(normalizeKeywordTriggerRecord)
      .filter((entry): entry is KeywordTrigger => entry !== null);
    normalized.sort((left, right) => left.created_at - right.created_at);
    return normalized;
  } catch {
    return [];
  }
}

function writeStoredKeywordTriggers(
  vaultId: string | null,
  triggers: KeywordTrigger[],
): void {
  localStorage.setItem(
    getKeywordTriggerStorageKey(vaultId),
    JSON.stringify(triggers),
  );
}

function buildKeywordTriggerSuggestions(
  sources: BrowserVaultSourceSummary[],
): TriggerSuggestion[] {
  const suggestions: TriggerSuggestion[] = [];
  const seenQueries = new Set<string>();

  for (const source of sources) {
    const sourceName = source.source_name?.trim();
    if (!sourceName) continue;

    const normalizedQuery = sourceName
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!normalizedQuery || seenQueries.has(normalizedQuery)) continue;

    const keywordSet = new Set<string>([normalizedQuery]);
    const words = sourceName
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 1);
    const acronym = words.map((word) => word[0]).join("");
    if (acronym.length >= 3) keywordSet.add(acronym);

    suggestions.push({
      keywords: Array.from(keywordSet),
      fts_query: normalizedQuery,
    });
    seenQueries.add(normalizedQuery);

    if (suggestions.length >= 3) break;
  }

  return suggestions;
}

function createBrowserKeywordTriggerId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `kw-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

function createUuidV7(): string {
  return uuidv7();
}

function emitBrowserEvent(event: string, payload?: unknown): void {
  window.dispatchEvent(new CustomEvent(`ida:${event}`, { detail: payload }));
}

function getNextLocalDocChatId(): number {
  const fromStorage = Number(
    localStorage.getItem(DOC_CHAT_NEXT_ID_STORAGE_KEY) ?? "0",
  );
  const next =
    Number.isFinite(fromStorage) && fromStorage > 0 ? fromStorage : Date.now();
  localStorage.setItem(DOC_CHAT_NEXT_ID_STORAGE_KEY, String(next + 1));
  return next;
}

function readLocalDocChatThreads(): LocalDocChatThread[] {
  const raw = localStorage.getItem(DOC_CHAT_THREADS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LocalDocChatThread[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalDocChatThreads(threads: LocalDocChatThread[]): void {
  localStorage.setItem(DOC_CHAT_THREADS_STORAGE_KEY, JSON.stringify(threads));
}

function readLocalDocChatMessages(): LocalDocChatMessage[] {
  const raw = localStorage.getItem(DOC_CHAT_MESSAGES_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LocalDocChatMessage[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalDocChatMessages(messages: LocalDocChatMessage[]): void {
  localStorage.setItem(DOC_CHAT_MESSAGES_STORAGE_KEY, JSON.stringify(messages));
}

function toSearchEntityId(value: string | number | null | undefined): number {
  return (value ?? 0) as unknown as number;
}

async function buildBrowserGlobalSearchResults(
  query: string,
  limit: number,
): Promise<GlobalSearchResults> {
  const localdb = await import("./sqlitedb");
  const queryLower = query.trim().toLowerCase();
  if (!queryLower) {
    return emptyGlobalSearchResults();
  }

  const activeVaultIds = new Set(getActiveVaultIdsFromWorkspaceConfig());
  if (activeVaultIds.size === 0) {
    return emptyGlobalSearchResults();
  }
  const withinActiveVaults = (vaultId: string | null | undefined): boolean => {
    return typeof vaultId === "string" && activeVaultIds.has(vaultId);
  };

  const [
    allSessions,
    allAccounts,
    allTranscriptions,
    allNotes,
    allTasks,
    allPinnedResources,
    allTalkTracks,
    allAccountNotes,
    accountPeople,
  ] = await Promise.all([
    localdb.getAll(localdb.STORE_SESSIONS),
    localdb.getAll(localdb.STORE_ACCOUNTS),
    localdb.getAll(localdb.STORE_TRANSCRIPTIONS),
    localdb.getAll(localdb.STORE_SESSION_NOTES),
    localdb.getAll(localdb.STORE_ACCOUNT_TASKS),
    localdb.getAll(localdb.STORE_PINNED_RESOURCES),
    localdb.getAll(localdb.STORE_TALK_TRACKS),
    localdb.getAll(localdb.STORE_ACCOUNT_NOTES),
    localdb.searchAccountPeople([...activeVaultIds], query.trim(), limit),
  ]);

  const sessions = allSessions
    .filter((session) => withinActiveVaults(session.vault_id))
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  const sessionById = new Map(
    sessions.map((session) => [String(session.id), session]),
  );

  const accounts = allAccounts
    .filter((account) => withinActiveVaults(account.vault_id))
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  const accountById = new Map(
    accounts.map((account) => [String(account.id), account]),
  );

  const sessionsResults: SearchResult[] = sessions
    .filter(
      (session) =>
        matchesSearchText(session.title, queryLower) ||
        matchesSearchText(session.calendar_event_summary, queryLower),
    )
    .slice(0, limit)
    .map((session) => {
      const title =
        session.title?.trim() ||
        session.calendar_event_summary?.trim() ||
        UNTITLED_SESSION_LABEL;
      return {
        result_type: "session",
        id: toSearchEntityId(session.id),
        title,
        subtitle: session.calendar_event_summary ?? "",
        content_preview: session.title ?? "",
        timestamp: session.created_at ?? 0,
        session_id: toSearchEntityId(session.id),
        account_id: session.account_id
          ? toSearchEntityId(session.account_id)
          : undefined,
      };
    });

  const accountResults: SearchResult[] = accounts
    .filter(
      (account) =>
        matchesSearchText(account.name, queryLower) ||
        matchesSearchText(account.domain, queryLower) ||
        matchesSearchText(account.industry, queryLower),
    )
    .slice(0, limit)
    .map((account) => {
      const subtitleParts = [
        account.domain,
        account.industry,
        account.stage,
      ].filter((value): value is string => Boolean(value));
      return {
        result_type: "account",
        id: toSearchEntityId(account.id),
        title: account.name,
        subtitle: subtitleParts.join(" • "),
        content_preview: account.name,
        timestamp: account.updated_at ?? 0,
        account_id: toSearchEntityId(account.id),
      };
    });

  const transcriptResults: SearchResult[] = allTranscriptions
    .filter((transcription) => {
      const session = sessionById.get(String(transcription.session_id));
      return session && matchesSearchText(transcription.content, queryLower);
    })
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
    .slice(0, limit)
    .map((transcription) => {
      const session = sessionById.get(String(transcription.session_id));
      const sessionName =
        session?.title?.trim() ||
        session?.calendar_event_summary?.trim() ||
        UNTITLED_SESSION_LABEL;
      return {
        result_type: "transcript",
        id: toSearchEntityId(transcription.id),
        title: `[${transcription.speaker}]`,
        subtitle: sessionName,
        content_preview: buildSearchSnippet(transcription.content, queryLower),
        timestamp: transcription.timestamp ?? 0,
        session_id: toSearchEntityId(transcription.session_id),
        account_id: session?.account_id
          ? toSearchEntityId(session.account_id)
          : undefined,
      };
    });

  const noteResults: SearchResult[] = [];
  const accountNoteResults: SearchResult[] = [];

  // Session notes (v2 schema: `notes` table) — session-scoped.
  for (const note of allNotes) {
    const session = note.session_id
      ? sessionById.get(String(note.session_id))
      : undefined;
    if (!session) continue;

    const plainText = extractPlainTextFromLexical(note.content);
    const matches =
      matchesSearchText(note.title, queryLower) ||
      matchesSearchText(note.content, queryLower) ||
      matchesSearchText(plainText, queryLower);
    if (!matches) continue;

    noteResults.push({
      result_type: "note",
      id: toSearchEntityId(note.id),
      title: note.title?.trim() || "Untitled Note",
      subtitle:
        session.title?.trim() ||
        session.calendar_event_summary?.trim() ||
        UNTITLED_SESSION_LABEL,
      content_preview: buildSearchSnippet(plainText, queryLower),
      timestamp: note.updated_at ?? 0,
      session_id: toSearchEntityId(session.id),
      account_id: session.account_id
        ? toSearchEntityId(session.account_id)
        : undefined,
    });
  }

  // Account notes (v2 schema: `account_notes` table) — account-scoped.
  for (const note of allAccountNotes) {
    const account = note.account_id
      ? accountById.get(String(note.account_id))
      : undefined;
    if (!account) continue;

    const plainText = extractPlainTextFromLexical(note.content);
    const matches =
      matchesSearchText(note.title, queryLower) ||
      matchesSearchText(note.content, queryLower) ||
      matchesSearchText(plainText, queryLower);
    if (!matches) continue;

    accountNoteResults.push({
      result_type: "account_note",
      id: toSearchEntityId(note.id),
      title: note.title?.trim() || `(${account.name} Account Notes)`,
      subtitle: account.name,
      content_preview: buildSearchSnippet(plainText, queryLower),
      timestamp: note.updated_at ?? 0,
      account_id: toSearchEntityId(note.account_id),
    });
  }

  noteResults.sort((a, b) => b.timestamp - a.timestamp);
  accountNoteResults.sort((a, b) => b.timestamp - a.timestamp);

  const taskResults: SearchResult[] = allTasks
    .filter((task) => {
      const account = accountById.get(String(task.account_id));
      return (
        account !== undefined &&
        (matchesSearchText(task.title, queryLower) ||
          matchesSearchText(task.details, queryLower) ||
          matchesSearchText(account.name, queryLower))
      );
    })
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, limit)
    .map((task) => {
      const account = accountById.get(String(task.account_id));
      const statusLabel =
        task.status === "in_progress"
          ? "In Progress"
          : task.status
              .split("_")
              .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
              .join(" ");
      const dueText = task.due_date ? `Due ${task.due_date}` : "No due date";
      return {
        result_type: "task",
        id: toSearchEntityId(task.id),
        title: task.title,
        subtitle: `${account?.name ?? "Unknown account"} • ${statusLabel} • ${dueText}`,
        content_preview: buildSearchSnippet(task.details ?? "", queryLower),
        timestamp: task.updated_at ?? 0,
        account_id: toSearchEntityId(task.account_id),
      };
    });

  const pinnedResourceResults: SearchResult[] = allPinnedResources
    .filter((resource) => {
      const session = resource.session_id
        ? sessionById.get(String(resource.session_id))
        : undefined;
      const account = resource.account_id
        ? accountById.get(String(resource.account_id))
        : undefined;
      const inScope = Boolean(session) || Boolean(account);
      return (
        inScope &&
        (matchesSearchText(resource.title, queryLower) ||
          matchesSearchText(resource.content, queryLower))
      );
    })
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
    .slice(0, limit)
    .map((resource) => {
      const session = resource.session_id
        ? sessionById.get(String(resource.session_id))
        : undefined;
      const account = resource.account_id
        ? accountById.get(String(resource.account_id))
        : undefined;
      const subtitle =
        session?.title?.trim() ||
        session?.calendar_event_summary?.trim() ||
        account?.name ||
        "Pinned resource";
      return {
        result_type: "pinned_resource",
        id: toSearchEntityId(resource.id),
        title: `[${resource.resource_type}] ${resource.title}`,
        subtitle,
        content_preview: buildSearchSnippet(resource.content, queryLower),
        timestamp: resource.timestamp ?? resource.updated_at ?? 0,
        session_id: resource.session_id
          ? toSearchEntityId(resource.session_id)
          : undefined,
        account_id: resource.account_id
          ? toSearchEntityId(resource.account_id)
          : undefined,
      };
    });

  const talkTrackResults: SearchResult[] = allTalkTracks
    .filter(
      (track) =>
        withinActiveVaults(track.vault_id) &&
        (matchesSearchText(track.title, queryLower) ||
          matchesSearchText(track.content, queryLower)),
    )
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, limit)
    .map((track) => ({
      result_type: "talk_track",
      id: toSearchEntityId(track.id),
      title: track.title,
      subtitle: "Talk Track",
      content_preview: buildSearchSnippet(
        extractPlainTextFromLexical(track.content),
        queryLower,
      ),
      timestamp: track.updated_at ?? 0,
    }));

  const docChatMessages = readLocalDocChatMessages();
  const researchThreadResults: SearchResult[] = readLocalDocChatThreads()
    .filter((thread) => {
      if (!withinActiveVaults(thread.vault_id)) return false;
      if (matchesSearchText(thread.title, queryLower)) return true;
      return docChatMessages.some(
        (message) =>
          message.thread_id === thread.id &&
          matchesSearchText(message.content, queryLower),
      );
    })
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .slice(0, limit)
    .map((thread) => {
      const matchingMessage = docChatMessages
        .filter(
          (message) =>
            message.thread_id === thread.id &&
            matchesSearchText(message.content, queryLower),
        )
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
      return {
        result_type: "research_thread",
        id: toSearchEntityId(thread.id),
        title: thread.title,
        subtitle: "Research",
        content_preview: matchingMessage
          ? buildSearchSnippet(matchingMessage.content, queryLower)
          : "",
        timestamp: thread.updated_at ?? 0,
      };
    });

  const results: GlobalSearchResults = {
    sessions: sessionsResults,
    accounts: accountResults,
    account_people: accountPeople,
    transcripts: transcriptResults,
    notes: limitSearchResults(noteResults, limit),
    account_notes: limitSearchResults(accountNoteResults, limit),
    tasks: taskResults,
    pinned_resources: pinnedResourceResults,
    talk_tracks: talkTrackResults,
    research_threads: researchThreadResults,
    total_count: 0,
  };

  results.total_count = totalSearchResultCount(results);
  return results;
}

function normalizeChatHistoryEntry(item: unknown): BrowserChatMessage | null {
  if (!item || typeof item !== "object") return null;
  const candidate = item as { role?: string; content?: unknown };
  if (candidate.role !== "user" && candidate.role !== "assistant") return null;
  if (typeof candidate.content !== "string") return null;
  const content = candidate.content.trim();
  if (!content) return null;
  return { role: candidate.role, content };
}

function browserChatStreamEvents(streamId: unknown) {
  const scoped = typeof streamId === "string" && streamId.length > 0;
  const suffix = scoped ? `:${streamId}` : "";
  return {
    chunk: `chat-stream-chunk${suffix}`,
    done: `chat-stream-done${suffix}`,
    error: `chat-stream-error${suffix}`,
    scoped,
  };
}

async function streamChatCompletionFromProxy(
  messages: BrowserChatMessage[],
  streamEvents: { chunk: string; done: string; error: string },
  finalChunk = "",
): Promise<string> {
  const emitError = (message: string) => {
    emitBrowserEvent(streamEvents.error, message);
  };
  const complete = (response: string) => {
    if (finalChunk) emitBrowserEvent(streamEvents.chunk, finalChunk);
    emitBrowserEvent(streamEvents.done);
    return response + finalChunk;
  };

  try {
    const response = await fetch("/api/proxy/openai/chat", {
      method: "POST",
      headers: { ...workspaceHeaders(), "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages,
        stream: true,
        temperature: 0.4,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const error = `Chat request failed (${response.status})${body ? `: ${body}` : ""}`;
      throw new Error(error);
    }

    if (!response.body) {
      const error = "Chat response body was empty";
      throw new Error(error);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line === "data:") continue;
        if (!line.startsWith("data:")) continue;

        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return complete(fullText);

        try {
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const chunk = parsed.choices?.[0]?.delta?.content;
          if (!chunk) continue;
          fullText += chunk;
          emitBrowserEvent(streamEvents.chunk, chunk);
        } catch {
          // Ignore non-JSON metadata lines in SSE stream.
        }
      }
    }

    return complete(fullText);
  } catch (error) {
    if (error instanceof Error) {
      emitError(error.message);
    } else {
      emitError("Unknown chat error");
    }
    throw error;
  }
}

async function completeChatFromProxy(
  messages: BrowserChatMessage[],
  options: {
    endpoint?: string;
    model?: string;
    responseFormat?: "json_object";
  } = {},
): Promise<string> {
  const response = await fetch(options.endpoint ?? "/api/proxy/openai/chat", {
    method: "POST",
    headers: { ...workspaceHeaders(), "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      model: options.model ?? "gpt-4o-mini",
      messages,
      stream: false,
      temperature: 0.2,
      ...(options.responseFormat
        ? {
            response_format: { type: options.responseFormat },
            reasoning_format: "hidden",
          }
        : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Chat request failed (${response.status})${body ? `: ${body}` : ""}`,
    );
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  return payload.choices?.[0]?.message?.content?.trim() ?? "";
}

function parseJsonObjectFromModelResponse(content: string): unknown {
  const trimmed = content.trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error("AI response did not contain JSON");
  }
  return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as unknown;
}

function responseOutputText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const output = (payload as { output?: unknown }).output;
  if (!Array.isArray(output)) return "";
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { type?: unknown; content?: unknown }).content;
    if ((item as { type?: unknown }).type !== "message" || !Array.isArray(content))
      continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const typedPart = part as { type?: unknown; text?: unknown };
      if (typedPart.type === "output_text" && typeof typedPart.text === "string") {
        return typedPart.text;
      }
    }
  }
  return "";
}

function responseWebSearchUrls(payload: unknown): Set<string> {
  const urls = new Set<string>();
  if (!payload || typeof payload !== "object") return urls;
  const output = (payload as { output?: unknown }).output;
  if (!Array.isArray(output)) return urls;
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const typedItem = item as { type?: unknown; action?: unknown };
    if (
      typedItem.type !== "web_search_call" ||
      !typedItem.action ||
      typeof typedItem.action !== "object"
    )
      continue;
    const sources = (typedItem.action as { sources?: unknown }).sources;
    if (!Array.isArray(sources)) continue;
    for (const source of sources) {
      if (!source || typeof source !== "object") continue;
      const url = (source as { url?: unknown }).url;
      if (typeof url === "string" && url.startsWith("https://")) {
        urls.add(url.trim().replace(/\/$/, ""));
      }
    }
  }
  return urls;
}

async function readProspectResponsesStream(
  response: Response,
  progressId: string,
): Promise<unknown> {
  if (!response.body) throw new Error("Prospect research stream was empty");

  const emitProgress = (
    kind: string,
    details: {
      toolCallId?: string;
      action?: "search" | "open_page" | "find_in_page";
      query?: string;
      queries?: string[];
      url?: string;
      pattern?: string;
      domains?: string[];
    } = {},
  ) => {
    emitBrowserEvent("prospect-discovery-progress", {
      progressId,
      kind,
      ...details,
    });
  };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completedResponse: unknown;
  let synthesisStarted = false;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

    let frameEnd = buffer.indexOf("\n\n");
    while (frameEnd >= 0) {
      const frame = buffer.slice(0, frameEnd);
      buffer = buffer.slice(frameEnd + 2);
      frameEnd = buffer.indexOf("\n\n");

      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;

        const event = JSON.parse(data) as Record<string, unknown>;
        const type = typeof event.type === "string" ? event.type : "";
        const toolCallId =
          typeof event.item_id === "string" ? event.item_id : undefined;

        if (type === "response.created" || type === "response.in_progress") {
          emitProgress("started");
        } else if (type === "response.web_search_call.in_progress") {
          emitProgress("search_started", { toolCallId });
        } else if (type === "response.web_search_call.searching") {
          emitProgress("searching", { toolCallId });
        } else if (type === "response.web_search_call.completed") {
          emitProgress("search_completed", { toolCallId });
        } else if (
          type === "response.output_item.added" ||
          type === "response.output_item.done"
        ) {
          const item =
            event.item && typeof event.item === "object"
              ? (event.item as Record<string, unknown>)
              : null;
          if (item?.type !== "web_search_call") continue;
          const action =
            item.action && typeof item.action === "object"
              ? (item.action as Record<string, unknown>)
              : null;
          const actionType =
            action?.type === "search" ||
            action?.type === "open_page" ||
            action?.type === "find_in_page"
              ? action.type
              : undefined;
          const query =
            typeof action?.query === "string" ? action.query : undefined;
          const queries = Array.isArray(action?.queries)
            ? action.queries.filter(
                (value): value is string =>
                  typeof value === "string" && Boolean(value.trim()),
              )
            : [];
          const url =
            typeof action?.url === "string" ? action.url : undefined;
          const pattern =
            typeof action?.pattern === "string" ? action.pattern : undefined;
          const domains = Array.isArray(action?.sources)
            ? Array.from(
                new Set(
                  action.sources.flatMap((source) => {
                    if (!source || typeof source !== "object") return [];
                    const url = (source as { url?: unknown }).url;
                    if (typeof url !== "string") return [];
                    try {
                      return [new URL(url).hostname.replace(/^www\./, "")];
                    } catch {
                      return [];
                    }
                  }),
                ),
              )
            : [];
          emitProgress(
            type === "response.output_item.done"
              ? "search_completed"
              : "searching",
            {
              toolCallId:
                typeof item.id === "string" ? item.id : toolCallId,
              action: actionType,
              query,
              queries,
              url,
              pattern,
              domains,
            },
          );
        } else if (
          type === "response.output_text.delta" &&
          !synthesisStarted
        ) {
          synthesisStarted = true;
          emitProgress("synthesizing");
        } else if (type === "response.completed") {
          completedResponse = event.response;
        } else if (type === "response.failed" || type === "error") {
          const responseError =
            event.response && typeof event.response === "object"
              ? (event.response as { error?: { message?: unknown } }).error
              : undefined;
          const directError =
            event.error && typeof event.error === "object"
              ? (event.error as { message?: unknown })
              : undefined;
          const message =
            typeof responseError?.message === "string"
              ? responseError.message
              : typeof directError?.message === "string"
                ? directError.message
                : "Prospect research failed";
          throw new Error(message);
        }
      }
    }
  }

  if (!completedResponse) {
    throw new Error("Prospect research ended without a response");
  }
  return completedResponse;
}

async function resolveVaultIdFromArgs(
  args?: Record<string, unknown>,
): Promise<string> {
  const fromArgs = (args?.vaultId as string | undefined)?.trim();
  if (fromArgs) return fromArgs;
  const fallback = await resolvePrimaryActiveVaultId();
  if (!fallback) {
    throw new Error("No active vault available");
  }
  return fallback;
}

async function fetchVaultSourceSummaries(
  vaultId: string,
): Promise<BrowserVaultSourceSummary[]> {
  const now = Date.now();
  const cached = vaultSourceSummaryCache.get(vaultId);
  if (cached && now - cached.fetchedAt < VAULT_SOURCE_SUMMARY_CACHE_TTL_MS) {
    return cached.rows;
  }

  const inFlight = vaultSourceSummaryInFlight.get(vaultId);
  if (inFlight) {
    return inFlight;
  }

  const request = (async () => {
    const res = await fetch(
      `/api/sync/vault/${encodeURIComponent(vaultId)}/sources`,
      {
        credentials: "include",
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Failed to load sources (${res.status})${body ? `: ${body}` : ""}`,
      );
    }
    const payload = (await res.json()) as {
      sources?: BrowserVaultSourceSummary[];
    };
    const rows = payload.sources ?? [];
    vaultSourceSummaryCache.set(vaultId, {
      fetchedAt: Date.now(),
      rows,
    });
    return rows;
  })();

  vaultSourceSummaryInFlight.set(vaultId, request);

  try {
    return await request;
  } catch (error) {
    if (cached) {
      console.warn(
        "[platform] fetchVaultSourceSummaries failed; serving cached rows",
        error,
      );
      return cached.rows;
    }
    throw error;
  } finally {
    vaultSourceSummaryInFlight.delete(vaultId);
  }
}

type BrowserOrgUser = {
  email?: string;
  name?: string;
  username?: string | null;
  picture?: string | null;
  can_read?: boolean;
  can_write?: boolean;
  can_admin?: boolean;
};

function normalizeBrowserOrgUsers(usersRaw: unknown): BrowserOrgUser[] {
  if (!Array.isArray(usersRaw)) return [];

  return usersRaw
    .filter((entry): entry is BrowserOrgUser =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => {
      const email = typeof entry.email === "string" ? entry.email.trim() : "";
      const fallbackName = email || "Unknown User";
      return {
        email,
        name:
          typeof entry.name === "string" && entry.name.trim().length > 0
            ? entry.name
            : fallbackName,
        username: typeof entry.username === "string" ? entry.username : null,
        picture: typeof entry.picture === "string" ? entry.picture : null,
        can_read: entry.can_read === undefined ? true : Boolean(entry.can_read),
        can_write: Boolean(entry.can_write),
        can_admin: Boolean(entry.can_admin),
      };
    })
    .filter((entry) => entry.email.length > 0);
}

async function fetchOrgUsers(orgId: string): Promise<BrowserOrgUser[]> {
  const res = await fetch(`/api/sync/org/${encodeURIComponent(orgId)}/users`, {
    credentials: "include",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to load organization users (${res.status})${body ? `: ${body}` : ""}`,
    );
  }
  const payload = (await res.json().catch(() => ({}))) as { users?: unknown };
  return normalizeBrowserOrgUsers(payload.users);
}

async function fetchVaultUsers(vaultId: string): Promise<BrowserOrgUser[]> {
  const res = await fetch(
    `/api/sync/vault/${encodeURIComponent(vaultId)}/members`,
    {
      credentials: "include",
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to load workspace users (${res.status})${body ? `: ${body}` : ""}`,
    );
  }
  const payload = (await res.json().catch(() => ({}))) as { users?: unknown };
  return normalizeBrowserOrgUsers(payload.users);
}

type BrowserMutationResponse = {
  message?: string;
  status?: string;
};

async function mutateVaultMember(
  vaultId: string,
  method: "POST" | "PUT" | "DELETE",
  body: Record<string, unknown>,
  context: string,
  path = "members",
): Promise<string> {
  const response = await fetch(
    buildBrowserApiUrl(
      `/api/sync/vault/${encodeURIComponent(vaultId)}/${path}`,
    ),
    {
      method,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(
      `Failed to ${context} (${response.status})${errorBody ? `: ${errorBody}` : ""}`,
    );
  }

  const payload = await parseJsonApiResponse<BrowserMutationResponse>(
    response,
    context,
  );
  return typeof payload.message === "string" &&
    payload.message.trim().length > 0
    ? payload.message
    : `Workspace member ${context}d`;
}

async function addBrowserVaultUser(
  vaultId: string,
  email: string,
  canWrite: boolean,
  canAdmin: boolean,
): Promise<string> {
  return mutateVaultMember(
    vaultId,
    "POST",
    {
      email,
      can_write: canWrite,
      can_admin: canAdmin,
    },
    "add workspace member",
  );
}

async function sendBrowserVaultInvite(
  vaultId: string,
  email: string,
  canWrite: boolean,
  canAdmin: boolean,
): Promise<string> {
  return mutateVaultMember(
    vaultId,
    "POST",
    {
      email,
      can_write: canWrite,
      can_admin: canAdmin,
    },
    "send workspace invite",
    "members/invite",
  );
}

async function removeBrowserVaultUser(
  vaultId: string,
  email: string,
): Promise<string> {
  return mutateVaultMember(
    vaultId,
    "DELETE",
    { email },
    "remove workspace member",
  );
}

async function updateBrowserVaultUserName(
  vaultId: string,
  email: string,
  name: string,
): Promise<string> {
  return mutateVaultMember(
    vaultId,
    "PUT",
    { email, name },
    "update workspace user name",
    "members/name",
  );
}

async function deleteVaultSource(
  vaultId: string,
  sourceId: string,
): Promise<number> {
  const res = await fetch(
    `/api/sync/vault/${encodeURIComponent(vaultId)}/source/${encodeURIComponent(sourceId)}`,
    {
      method: "DELETE",
      credentials: "include",
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to delete source (${res.status})${body ? `: ${body}` : ""}`,
    );
  }

  const payload = (await res.json().catch(() => ({}))) as {
    affected_count?: number;
  };
  return Number.isFinite(payload.affected_count)
    ? Number(payload.affected_count)
    : 0;
}

async function generateEmbeddings(inputs: string[]): Promise<number[][]> {
  const body = {
    model: "text-embedding-3-small",
    input: inputs,
  };
  const res = await fetch("/api/proxy/openai/embeddings", {
    method: "POST",
    headers: { ...workspaceHeaders(), "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    throw new Error(
      `Failed to generate embeddings (${res.status})${errorText ? `: ${errorText}` : ""}`,
    );
  }
  const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
  const vectors = (json.data ?? []).map((item) => item.embedding ?? []);
  if (vectors.length !== inputs.length) {
    throw new Error("Embedding response length mismatch");
  }
  return vectors;
}

async function pushVaultChunks(
  vaultId: string,
  chunks: Record<string, unknown>[],
): Promise<void> {
  const res = await fetch(`/api/sync/vault/${encodeURIComponent(vaultId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ chunks }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to upload source chunks (${res.status})${body ? `: ${body}` : ""}`,
    );
  }

  window.dispatchEvent(
    new CustomEvent("ida:sync-data-changed", {
      detail: { reason: "source-upsert", domains: ["sources", "workspace"] },
    }),
  );
  window.dispatchEvent(new CustomEvent("ida:sources-updated", { detail: {} }));
}

async function ingestSingleUrlSource(
  args?: Record<string, unknown>,
): Promise<string> {
  const rawUrl = String(args?.url ?? "").trim();
  if (!rawUrl) {
    throw new Error("Please enter a URL");
  }
  if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
    throw new Error("URL must start with http:// or https://");
  }

  const vaultId = await resolveVaultIdFromArgs(args);
  const maxPages = Number(args?.maxPages ?? 100);
  const useSitemap = args?.useSitemap as boolean | undefined;
  const sourceType = String(args?.sourceType ?? "url");

  const crawlResponse = await fetch("/api/sync/crawl-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      url: rawUrl,
      maxPages: Number.isFinite(maxPages)
        ? Math.max(1, Math.min(1000, maxPages))
        : 100,
      useSitemap,
      vaultId,
    }),
  });

  if (!crawlResponse.ok) {
    const body = await crawlResponse.text().catch(() => "");
    throw new Error(
      `Failed to crawl URL (${crawlResponse.status})${body ? `: ${body}` : ""}`,
    );
  }

  const payload = (await crawlResponse.json()) as {
    pages?: Array<{ url: string; title: string; content: string }>;
  };
  const pages = (payload.pages ?? []).filter(
    (page) => page.content?.trim().length > 0,
  );
  if (pages.length === 0) {
    throw new Error("No readable content found at URL");
  }

  const maxChars = 12000;
  const embeddingInputs = pages.map(
    (page) => `${page.title} ${page.content.slice(0, maxChars)}`,
  );
  const embeddings: number[][] = [];

  const BATCH_SIZE = 20;
  for (let i = 0; i < embeddingInputs.length; i += BATCH_SIZE) {
    const batch = embeddingInputs.slice(i, i + BATCH_SIZE);
    const batchEmbeddings = await generateEmbeddings(batch);
    embeddings.push(...batchEmbeddings);
  }

  const sourceId = `${sourceType}-${crypto.randomUUID()}`;
  const sourceName = (() => {
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return pages[0]?.title ?? "Web Source";
    }
  })();

  const chunks = pages.map((page, index) => ({
    id: `chunk-${crypto.randomUUID()}`,
    source_id: sourceId,
    file_path: page.url,
    title: page.title,
    heading: "Page Content",
    content: page.content.slice(0, maxChars),
    chunk_index: index,
    url: page.url,
    embedding: embeddings[index] ?? [],
    source_type: sourceType,
    source_name: sourceName,
    source_url: rawUrl,
  }));

  await pushVaultChunks(vaultId, chunks);
  return `Successfully indexed ${chunks.length} page${chunks.length === 1 ? "" : "s"} from ${rawUrl}`;
}

async function ingestTextSnippet(
  args?: Record<string, unknown>,
): Promise<string> {
  const title = String(args?.title ?? "").trim();
  const text = String(args?.text ?? "").trim();
  if (!title || !text) {
    throw new Error("Please provide both a title and text content");
  }

  const vaultId = await resolveVaultIdFromArgs(args);
  const sourceId = `paste-${crypto.randomUUID()}`;
  const [embedding] = await generateEmbeddings([
    `${title} User Snippet ${text}`,
  ]);
  const chunk = {
    id: `chunk-${crypto.randomUUID()}`,
    source_id: sourceId,
    file_path: `pasted/${title}`,
    title,
    heading: "User Snippet",
    content: text,
    chunk_index: 0,
    url: null,
    embedding,
    source_type: "paste",
    source_name: title,
    source_url: null,
  };

  await pushVaultChunks(vaultId, [chunk]);
  return "Successfully indexed pasted text";
}

const SUPPORTED_LOCAL_FILE_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".json",
  ".yml",
  ".yaml",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".xml",
  ".toml",
  ".ini",
  ".conf",
  ".sh",
  ".zsh",
  ".fish",
  ".sql",
  ".rb",
  ".php",
  ".scala",
  ".dart",
  ".vue",
  ".svelte",
]);

const MAX_LOCAL_FILE_COUNT = 500;
const MAX_LOCAL_FILE_BYTES = 2 * 1024 * 1024;

function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function extensionFor(path: string): string {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "";
  return name.slice(dot);
}

function shouldIndexLocalFile(path: string, file: File): boolean {
  const ext = extensionFor(path);
  if (SUPPORTED_LOCAL_FILE_EXTENSIONS.has(ext)) return true;
  if (file.type.startsWith("text/")) return true;
  return false;
}

type BrowserDirectoryPicker = {
  showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
};

async function pickLocalDirectoryHandle(): Promise<FileSystemDirectoryHandle> {
  const picker = (window as Window & BrowserDirectoryPicker)
    .showDirectoryPicker;
  if (typeof picker !== "function") {
    throw new Error(
      "Your browser does not support local folder access. Use a Chromium-based browser for folder indexing.",
    );
  }

  return picker();
}

type LocalReadableFile = {
  relativePath: string;
  file: File;
};

type BrowserFsHandleBase = {
  kind: "file" | "directory";
  name: string;
};

type BrowserFsFileHandle = BrowserFsHandleBase & {
  kind: "file";
  getFile: () => Promise<File>;
};

type BrowserFsDirectoryHandle = BrowserFsHandleBase & {
  kind: "directory";
  entries: () => AsyncIterable<[string, BrowserFsHandle]>;
};

type BrowserFsHandle = BrowserFsFileHandle | BrowserFsDirectoryHandle;

type BrowserDirectoryIterableHandle = FileSystemDirectoryHandle & {
  entries: () => AsyncIterable<[string, BrowserFsHandle]>;
};

async function collectLocalFiles(
  root: FileSystemDirectoryHandle,
): Promise<{ rootName: string; files: LocalReadableFile[] }> {
  const queue: Array<{ path: string; handle: FileSystemDirectoryHandle }> = [
    { path: "", handle: root },
  ];
  const files: LocalReadableFile[] = [];

  while (queue.length > 0 && files.length < MAX_LOCAL_FILE_COUNT) {
    const current = queue.shift();
    if (!current) break;

    const iterableHandle =
      current.handle as unknown as BrowserDirectoryIterableHandle;
    for await (const [entryName, entry] of iterableHandle.entries()) {
      const relativePath = current.path
        ? `${current.path}/${entryName}`
        : entryName;

      if (entry.kind === "directory") {
        queue.push({
          path: relativePath,
          handle: entry as unknown as FileSystemDirectoryHandle,
        });
        continue;
      }

      if (entry.kind !== "file") continue;

      try {
        const file = await (entry as BrowserFsFileHandle).getFile();
        if (file.size <= 0 || file.size > MAX_LOCAL_FILE_BYTES) {
          continue;
        }
        if (!shouldIndexLocalFile(relativePath, file)) {
          continue;
        }
        files.push({ relativePath, file });
        if (files.length >= MAX_LOCAL_FILE_COUNT) {
          break;
        }
      } catch {
        // Skip unreadable files and continue best-effort indexing.
      }
    }
  }

  return { rootName: root.name || "local-folder", files };
}

async function ingestLocalFolderSource(
  args?: Record<string, unknown>,
): Promise<string> {
  const vaultId = await resolveVaultIdFromArgs(args);
  const providedHandle = args?.directoryHandle;
  const directoryHandle =
    providedHandle && typeof providedHandle === "object"
      ? (providedHandle as FileSystemDirectoryHandle)
      : await pickLocalDirectoryHandle();
  const { rootName, files } = await collectLocalFiles(directoryHandle);

  if (files.length === 0) {
    throw new Error("No supported text files found in the selected folder");
  }

  const maxChars = 12000;
  const sourceId = `folder-${crypto.randomUUID()}`;
  const embeddingInputs: string[] = [];
  const chunkSeed: Array<{ relativePath: string; content: string }> = [];

  for (const fileEntry of files) {
    try {
      const content = (await fileEntry.file.text()).trim();
      if (!content) continue;
      const clippedContent = content.slice(0, maxChars);
      embeddingInputs.push(`${fileEntry.relativePath}\n${clippedContent}`);
      chunkSeed.push({
        relativePath: fileEntry.relativePath,
        content: clippedContent,
      });
    } catch {
      // Skip unreadable files and continue best-effort indexing.
    }
  }

  if (chunkSeed.length === 0) {
    throw new Error("No readable text content found in the selected folder");
  }

  const embeddings: number[][] = [];
  const BATCH_SIZE = 20;
  for (let i = 0; i < embeddingInputs.length; i += BATCH_SIZE) {
    const batch = embeddingInputs.slice(i, i + BATCH_SIZE);
    const batchEmbeddings = await generateEmbeddings(batch);
    embeddings.push(...batchEmbeddings);
  }

  const chunks = chunkSeed.map((entry, index) => ({
    id: `chunk-${crypto.randomUUID()}`,
    source_id: sourceId,
    file_path: `${rootName}/${entry.relativePath}`,
    title: basename(entry.relativePath),
    heading: "File Content",
    content: entry.content,
    chunk_index: index,
    url: null,
    embedding: embeddings[index] ?? [],
    source_type: "folder",
    source_name: rootName,
    source_url: null,
  }));

  await pushVaultChunks(vaultId, chunks);
  return `Successfully indexed ${chunks.length} file${chunks.length === 1 ? "" : "s"} from ${rootName}`;
}

async function browserInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (cmd === "refresh_linked_calendar_event") {
    return (await runBrowserServerRefreshLinkedCalendarEvent(args)) as T;
  }

  // Summary previews omit note/transcript bodies. Wait only when a detail
  // reader is opened against that incomplete cache, never for list rendering.
  if (["get_session_data", "get_session_note", "get_session_pinned_resources",
       "get_account_notes", "get_account_comments", "get_account_pinned_resources",
       "get_account_session_notes", "get_session_notes_for_sessions"].includes(cmd)) {
    const { syncEngine } = await import("./syncEngine");
    await syncEngine.ensurePreviewDetailsReady();
  }

  switch (cmd) {
    // ---- Authentication ----
    case "get_admin_analytics_stats":
    case "get_admin_analytics_daily_stats":
    case "get_admin_analytics_recent_events":
    case "get_admin_analytics_users":
    case "get_admin_error_stats":
    case "get_admin_health_detailed":
    case "get_admin_performance_stats": {
      const bounded = (value: unknown, fallback: number, max: number) => {
        const number = Number(value ?? fallback);
        return Number.isFinite(number) ? Math.min(max, Math.max(1, Math.trunc(number))) : fallback;
      };
      const paths: Record<string, string> = {
        get_admin_analytics_stats: "/api/analytics/stats",
        get_admin_analytics_daily_stats: `/api/analytics/stats/last-days/${bounded(args?.days, 30, 365)}`,
        get_admin_analytics_recent_events: `/api/analytics/events/recent?limit=${bounded(args?.limit, 200, 1000)}`,
        get_admin_analytics_users: "/api/analytics/users",
        get_admin_health_detailed: "/api/admin/health/detailed",
        get_admin_error_stats: "/api/analytics/stats/errors",
        get_admin_performance_stats: "/api/analytics/stats/performance",
      };
      const response = await fetch(paths[cmd], { credentials: "include" });
      if (!response.ok) {
        throw new Error(`Admin analytics unavailable (HTTP ${response.status})`);
      }
      return await parseJsonApiResponse<T>(response, "Admin analytics API");
    }

    case "get_admin_website_analytics": {
      const requestedDays = Number(args?.days ?? 30);
      const days = Number.isFinite(requestedDays)
        ? Math.min(365, Math.max(1, Math.trunc(requestedDays)))
        : 30;
      const response = await fetch(`/api/admin/website-analytics?days=${days}`, {
        credentials: "include",
      });
      return (await parseJsonApiResponse<T>(
        response,
        "Website analytics API",
      )) as T;
    }

    case "get_admin_access_requests": {
      let response = await fetch("/api/admin/access-requests", {
        credentials: "include",
      });

      // Keep leads visible while the authenticated admin route rolls out to
      // servers that still expose the legacy read endpoint. Once the new
      // server is live, this branch is never reached.
      if (response.status === 404) {
        response = await fetch("/api/analytics/access-requests", {
          credentials: "include",
        });
      }

      if (!response.ok) {
        const details = await response.text().catch(() => "");
        throw new Error(
          details || `Unable to load website leads (${response.status})`,
        );
      }
      return (await response.json()) as T;
    }

    case "dismiss_admin_access_request": {
      const requestId = String(args?.requestId ?? args?.request_id ?? "").trim();
      if (!requestId) throw new Error("Access request ID is required");
      const response = await fetch(
        `/api/admin/access-requests/${encodeURIComponent(requestId)}`,
        { method: "DELETE", credentials: "include" },
      );
      if (!response.ok) {
        const details = await response.text().catch(() => "");
        throw new Error(
          details || `Unable to dismiss website lead (${response.status})`,
        );
      }
      return (await response.json()) as T;
    }

    case "get_admin_workspace_metrics": {
      const response = await fetch("/api/admin/workspaces", {
        credentials: "include",
      });
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace metrics API",
      )) as T;
    }

    case "get_admin_workspace_users": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/users`,
        { credentials: "include" },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace users API",
      )) as T;
    }

    case "get_workspace_features":
    case "get_admin_workspace_features":
    case "update_admin_workspace_features": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const admin = cmd !== "get_workspace_features";
      const update = cmd === "update_admin_workspace_features";
      const response = await fetch(
        admin
          ? `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/features`
          : `/api/sync/vault/${encodeURIComponent(workspaceId)}/features`,
        {
          credentials: "include",
          method: update ? "PUT" : "GET",
          ...(update ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(args?.config ?? {}),
          } : {}),
        },
      );
      return await parseJsonApiResponse<T>(response, "Workspace features API") as T;
    }

    case "get_admin_workspace_navigation": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/navigation`,
        { credentials: "include" },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace navigation API",
      )) as T;
    }

    case "update_admin_workspace_navigation": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/navigation`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args?.config ?? {}),
        },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace navigation update API",
      )) as T;
    }

    case "archive_admin_workspace": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/archive`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: "Archived from the super-admin workspace panel",
          }),
        },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Archive admin workspace API",
      )) as T;
    }

    case "restore_admin_workspace": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/restore`,
        { method: "POST", credentials: "include" },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Restore admin workspace API",
      )) as T;
    }

    case "open_admin_workspace": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/open`,
        { method: "POST", credentials: "include" },
      );
      const workspace = await parseJsonApiResponse<AdminWorkspaceDescriptor>(
        response,
        "Open admin workspace API",
      );
      const existingVaults = _cachedCloudVaults ?? [];
      _cachedCloudVaults = [
        workspace as CloudVaultInfo,
        ...existingVaults.filter(
          (vault) => vault.vault_id !== workspace.vault_id,
        ),
      ];
      _cachedCloudVaultsFetchedAt = Date.now();

      return workspace as T;
    }

    case "hydrate_admin_workspace": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      await browserInvoke("import_cloud_vault", {
        vaultId: workspaceId,
        adminWorkspaceId: workspaceId,
      });
      return undefined as T;
    }

    case "close_admin_workspace":
      return undefined as T;

    case "get_workspace_domain_join":
    case "update_workspace_domain_join": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(workspaceId)}/domain-join`,
        {
          credentials: "include",
          ...(cmd === "update_workspace_domain_join" && {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ access: args?.access }),
          }),
        },
      );
      return await parseJsonApiResponse<T>(response, "Workspace domain join settings");
    }

    case "get_workspace_comment_emails":
    case "update_workspace_comment_emails": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(workspaceId)}/comment-emails`,
        {
          credentials: "include",
          ...(cmd === "update_workspace_comment_emails" && {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: args?.enabled }),
          }),
        },
      );
      return await parseJsonApiResponse<T>(response, "Workspace comment emails API");
    }

    case "get_workspace_navigation_config": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(workspaceId)}/navigation`,
        { credentials: "include" },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace navigation API",
      )) as T;
    }

    case "update_workspace_navigation_config": {
      const workspaceId = String(args?.workspaceId ?? "").trim();
      if (!workspaceId) throw new Error("Workspace ID is required");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(workspaceId)}/navigation`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args?.config ?? {}),
        },
      );
      return (await parseJsonApiResponse<T>(
        response,
        "Workspace navigation update API",
      )) as T;
    }

    case "get_user_info": {
      const now = Date.now();
      const hasFreshNullCache =
        _cachedBrowserUserInfo === null &&
        now - _cachedBrowserUserInfoFetchedAt <
          BROWSER_USER_INFO_NULL_CACHE_TTL_MS;
      if (
        _cachedBrowserUserInfo !== undefined &&
        !args?.force &&
        ((_cachedBrowserUserInfo !== null &&
          now - _cachedBrowserUserInfoFetchedAt < BROWSER_USER_INFO_CACHE_TTL_MS) || hasFreshNullCache)
      ) {
        return _cachedBrowserUserInfo as T;
      }
      _cachedBrowserUserInfo = await fetchBrowserUserInfoFromApi();
      _cachedBrowserUserInfoFetchedAt = now;
      return _cachedBrowserUserInfo as T;
    }

    case "update_user_profile": {
      const current = await browserInvoke<BrowserUserInfo | null>(
        "get_user_info",
      );
      if (!current?.email) {
        throw new Error("Not signed in");
      }

      const nextNameRaw =
        typeof args?.fullName === "string" ? args.fullName : undefined;
      const nextUsernameRaw =
        typeof args?.username === "string" ? args.username : undefined;
      const nextRoleRaw =
        typeof args?.role === "string" ? args.role : undefined;
      const nextPictureRaw =
        typeof args?.picture === "string" ? args.picture : undefined;

      const nextName =
        nextNameRaw !== undefined ? nextNameRaw.trim() : current.name;
      if (!nextName) {
        throw new Error("Full name is required");
      }

      const nextUsernameInput =
        nextUsernameRaw !== undefined
          ? nextUsernameRaw
          : (current.username ?? "");
      const normalizedUsername = normalizeUsernameInput(nextUsernameInput);
      if (normalizedUsername.length === 0) {
        throw new Error("Username is required");
      }
      if (!isValidUsername(normalizedUsername)) {
        throw new Error(
          "Username can only use letters, numbers, periods, underscores, or hyphens",
        );
      }

      let nextPicture =
        nextPictureRaw !== undefined ? nextPictureRaw.trim() : current.picture;
      if (nextPictureRaw !== undefined) {
        if (
          nextPicture &&
          !nextPicture.startsWith("data:image/") &&
          !nextPicture.startsWith("http://") &&
          !nextPicture.startsWith("https://")
        ) {
          throw new Error("Avatar must be a valid image");
        }
      }

      const nextRole =
        nextRoleRaw !== undefined
          ? nextRoleRaw.trim() || null
          : (current.role ?? null);

      const profilePayload = {
        full_name: nextName,
        username: normalizedUsername,
        role: nextRole,
        picture: nextPicture,
      };

      let response = await fetch("/api/sync/profile", {
        method: "PUT",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(profilePayload),
      });

      if (response.status === 405) {
        response = await fetch("/api/sync/profile", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(profilePayload),
        });
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const errorMessage = extractApiErrorMessage(errorText);

        if (
          response.status === 409 &&
          /username/i.test(errorMessage) &&
          /taken/i.test(errorMessage)
        ) {
          throw new Error(formatUsernameTakenMessage(normalizedUsername));
        }

        if (response.status >= 400 && response.status < 500 && errorMessage) {
          throw new Error(errorMessage);
        }

        throw new Error(
          errorMessage
            ? `Failed to update profile (${response.status}): ${errorMessage}`
            : `Failed to update profile (${response.status})`,
        );
      }

      const data = (await response.json()) as Partial<BrowserUserInfo>;

      const updatedUserInfo: BrowserUserInfo = {
        email: String(data.email ?? current.email).trim(),
        name: String(data.name ?? nextName).trim(),
        picture: typeof data.picture === "string" ? data.picture : "",
        username: typeof data.username === "string" ? data.username : null,
        role: typeof data.role === "string" ? data.role : nextRole,
      };

      _cachedBrowserUserInfo = updatedUserInfo;
      _cachedBrowserUserInfoFetchedAt = Date.now();
      emitBrowserEvent("user-info-updated", updatedUserInfo);
      return updatedUserInfo as T;
    }

    case "authenticate":
    case "authenticate_add_account": {
      // Redirect to server OAuth login endpoint
      const isAddAccount = cmd === "authenticate_add_account";
      // When adding another account, always return to "/" so the new user
      // hits the workspace selection flow instead of the old user's vault URL.
      const returnTo = isAddAccount
        ? "/"
        : resolveBrowserAuthReturnTarget(window.location);
      const loginUrl = new URL(buildBrowserApiUrl("/api/auth/login"));
      loginUrl.searchParams.set("return_to", returnTo);
      if (isAddAccount) {
        // Ask Google to show the account chooser when adding another account.
        loginUrl.searchParams.set("prompt", "consent select_account");
        // Clear optimistic browser vault state so the new user's startup
        // doesn't short-circuit into the old user's workspace.
        try {
          localStorage.removeItem("ida_workspace_config");
          localStorage.removeItem("ida:last-active-vault-slug");
          sessionStorage.setItem("ida:add-account-pending", "1");
        } catch {
          // best-effort
        }
      }
      window.location.href = loginUrl.toString();
      // Never resolves — page will navigate away
      return new Promise<T>(() => {});
    }

    case "get_active_profile": {
      // Derive profile from cached user info
      if (_cachedBrowserUserInfo) {
        return {
          email: _cachedBrowserUserInfo.email,
          profile_dir: "browser",
          updated_at: Math.floor(Date.now() / 1000),
        } as T;
      }
      return null as T;
    }

    case "switch_active_profile": {
      // Single profile in browser — return the current one
      const email =
        (args?.email as string) ?? _cachedBrowserUserInfo?.email ?? "";
      return {
        email,
        profile_dir: "browser",
        updated_at: Math.floor(Date.now() / 1000),
      } as T;
    }

    // ---- Vaults & Workspace ----
    case "list_cloud_vaults": {
      const force = Boolean(args?.force);
      return (await fetchBrowserCloudVaults(force)) as T;
    }

    case "resolve_cloud_vault_by_slug": {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) {
        return { status: "error", vault: null } as T;
      }

      try {
        const join = args?.joinByDomain === true && !readAdminWorkspaceAccessSession();
        const res = await fetch(
          `/api/sync/vault/by-slug/${encodeURIComponent(slug)}${join ? "/join" : ""}`,
          { method: join ? "POST" : "GET", credentials: "include" },
        );

        if (res.status === 404) {
          return { status: "not_found", vault: null } as T;
        }

        if (res.status === 403) {
          return { status: "forbidden", vault: null } as T;
        }

        if (!res.ok) {
          return { status: "error", vault: null } as T;
        }

        const vault = (await res.json()) as CloudVaultInfo;
        if (join) {
          _cachedCloudVaults = [
            ...(_cachedCloudVaults ?? []).filter((item) => item.vault_id !== vault.vault_id),
            vault,
          ];
        }
        return { status: "accessible", vault } as T;
      } catch {
        return { status: "error", vault: null } as T;
      }
    }

    case "list_vaults": {
      if (args?.localOnly) {
        const localdb = await import("./sqlitedb");
        const actor = await localdb.getSyncMeta("__actor_context");
        if (actor?.cursor !== _cachedBrowserUserInfo?.email?.trim().toLowerCase()) return [] as T;
        return (await localdb.getAll(localdb.STORE_VAULTS)).map((vault) => ({
          id: vault.vault_id, name: vault.name, slug: vault.slug,
        })) as T;
      }
      // Do not touch local SQLite before explicit workspace join.
      // In browser mode, use cloud vault metadata as the source of truth.
      const cloudVaults =
        await browserInvoke<CloudVaultInfo[]>("list_cloud_vaults");
      const overrides = getStoredVaultMetadataOverrides();
      return cloudVaults.map((v) => ({
        id: v.vault_id,
        name: overrides[v.vault_id]?.name?.trim() || v.name,
        slug: overrides[v.vault_id]?.slug?.trim() || v.slug || null,
        org_id: v.org_id ?? null,
        creator_domain: extractEmailDomain(v.owner_email),
        logo_url: v.logo_url ?? null,
        description: overrides[v.vault_id]?.description ?? "",
        path: "",
        created_at: 0,
        updated_at: v.last_modified,
        sync_enabled: true,
        stats: {
          source_count: 0,
          chunk_count: v.chunk_count,
          total_size_bytes: 0,
        },
      })) as T;
    }

    case "get_workspace_config": {
      const config = readStoredWorkspaceConfig();
      if (args?.localOnly) return config as T;
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();

      if (!activeVaultId) {
        return config as T;
      }

      try {
        const cloudVaults = await fetchBrowserCloudVaults();
        const activeVault = cloudVaults.find(
          (vault) => vault.vault_id === activeVaultId,
        );
        if (!activeVault) {
          return config as T;
        }

        const cloudAccountStages = (
          activeVault as CloudVaultInfo & {
            account_stages?: unknown | null;
          }
        ).account_stages;
        const cloudDomainRules = (
          activeVault as CloudVaultInfo & {
            calendar_domain_rules?: unknown | null;
          }
        ).calendar_domain_rules;
        if (
          cloudAccountStages === undefined &&
          cloudDomainRules === undefined
        ) {
          return config as T;
        }

        const mergedConfig = {
          ...config,
          ...(cloudAccountStages !== undefined
            ? { account_stages: cloudAccountStages }
            : {}),
          ...(cloudDomainRules !== undefined
            ? {
                calendar_domain_rules:
                  normalizeCalendarDomainRulesInput(cloudDomainRules),
              }
            : {}),
        };
        writeStoredWorkspaceConfig(mergedConfig);
        return mergedConfig as T;
      } catch {
        return config as T;
      }
    }

    case "set_active_vaults": {
      const activeVaults = args?.activeVaults as unknown[];
      const primary = (activeVaults ?? []).slice(0, 1);
      const config = {
        ...readStoredWorkspaceConfig(),
        active_vaults: primary,
      };
      writeStoredWorkspaceConfig(config);
      const activeVaultId =
        (primary?.[0] as { vault_id?: string } | undefined)?.vault_id ?? null;
      // Notify listeners so LeftNav and other components refresh
      window.dispatchEvent(
        new CustomEvent("ida:workspace-vault-changed", {
          detail: { active_vault_id: activeVaultId },
        }),
      );
      return undefined as T;
    }

    case "set_workspace_calendar_metrics_config": {
      const rawMetricsConfig =
        args?.calendarMetricsConfig ?? args?.calendar_metrics_config ?? null;
      const calendarMetricsConfig =
        rawMetricsConfig && typeof rawMetricsConfig === "object"
          ? Object.fromEntries(
              Object.entries(
                rawMetricsConfig as Record<string, unknown>,
              ).filter(
                ([key]) =>
                  key !== "internal_domains" &&
                  key !== "internalDomains" &&
                  key !== "partner_domains" &&
                  key !== "partnerDomains" &&
                  key !== "ignored_domains" &&
                  key !== "ignoredDomains",
              ),
            )
          : rawMetricsConfig;
      const config = {
        ...readStoredWorkspaceConfig(),
        calendar_metrics_config: calendarMetricsConfig,
      };
      writeStoredWorkspaceConfig(config);
      return undefined as T;
    }

    case "set_workspace_calendar_lookahead_config": {
      const rawLookaheadConfig =
        args?.calendarLookaheadConfig ??
        args?.calendar_lookahead_config ??
        null;
      const calendarLookaheadConfig =
        rawLookaheadConfig && typeof rawLookaheadConfig === "object"
          ? Object.fromEntries(
              Object.entries(
                rawLookaheadConfig as Record<string, unknown>,
              ).filter(
                ([key]) =>
                  key !== "internal_domains" &&
                  key !== "internalDomains" &&
                  key !== "partner_domains" &&
                  key !== "partnerDomains" &&
                  key !== "ignored_domains" &&
                  key !== "ignoredDomains",
              ),
            )
          : rawLookaheadConfig;
      const config = {
        ...readStoredWorkspaceConfig(),
        calendar_lookahead_config: calendarLookaheadConfig,
      };
      writeStoredWorkspaceConfig(config);
      return undefined as T;
    }

    case "set_workspace_home_coming_up_limit": {
      const rawLimit =
        args?.homeComingUpLimit ?? args?.home_coming_up_limit ?? 5;
      const nextLimit = Number.isFinite(rawLimit)
        ? Math.min(20, Math.max(1, Math.trunc(Number(rawLimit))))
        : 5;
      const config = {
        ...readStoredWorkspaceConfig(),
        home_coming_up_limit: nextLimit,
      };
      writeStoredWorkspaceConfig(config);
      return undefined as T;
    }

    case "set_workspace_calendar_domain_rules": {
      const calendarDomainRules = normalizeCalendarDomainRulesInput(
        args?.calendarDomainRules ?? args?.calendar_domain_rules ?? null,
      );
      const config = {
        ...readStoredWorkspaceConfig(),
        calendar_domain_rules: calendarDomainRules,
      };
      writeStoredWorkspaceConfig(config);

      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      if (!activeVaultId) {
        return undefined as T;
      }

      try {
        const cloudVaults = await fetchBrowserCloudVaults(true);
        const activeVault = cloudVaults.find(
          (vault) => vault.vault_id === activeVaultId,
        );
        const payload = {
          name: activeVault?.name ?? "Workspace",
          slug:
            typeof activeVault?.slug === "string" &&
            activeVault.slug.trim().length > 0
              ? activeVault.slug.trim()
              : null,
          org_id:
            typeof activeVault?.org_id === "string" &&
            activeVault.org_id.trim().length > 0
              ? activeVault.org_id.trim()
              : null,
          logo_url:
            typeof activeVault?.logo_url === "string" &&
            activeVault.logo_url.trim().length > 0
              ? activeVault.logo_url.trim()
              : null,
          calendar_domain_rules: calendarDomainRules,
        };

        const response = await fetch(
          `/api/sync/vault/${encodeURIComponent(activeVaultId)}/register`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify(payload),
          },
        );

        if (response.ok) {
          const updatedVault = (await response.json()) as CloudVaultInfo;
          const existingVaults = _cachedCloudVaults ?? [];
          _cachedCloudVaults = [
            updatedVault,
            ...existingVaults.filter(
              (vault) => vault.vault_id !== updatedVault.vault_id,
            ),
          ];
          _cachedCloudVaultsFetchedAt = Date.now();
        } else {
          const errorBody = await response.text().catch(() => "");
          console.warn(
            `[platform] set_workspace_calendar_domain_rules cloud sync failed (${response.status})${errorBody ? `: ${errorBody}` : ""}`,
          );
        }
      } catch (error) {
        console.warn(
          "[platform] set_workspace_calendar_domain_rules cloud sync failed:",
          error,
        );
      }

      return undefined as T;
    }

    case "set_workspace_account_stages": {
      const accountStages = args?.accountStages ?? args?.account_stages ?? null;
      const config = {
        ...readStoredWorkspaceConfig(),
        account_stages: accountStages,
      };
      writeStoredWorkspaceConfig(config);

      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      if (!activeVaultId) {
        return undefined as T;
      }

      try {
        const cloudVaults = await fetchBrowserCloudVaults(true);
        const activeVault = cloudVaults.find(
          (vault) => vault.vault_id === activeVaultId,
        );
        const payload = {
          name: activeVault?.name ?? "Workspace",
          slug:
            typeof activeVault?.slug === "string" &&
            activeVault.slug.trim().length > 0
              ? activeVault.slug.trim()
              : null,
          org_id:
            typeof activeVault?.org_id === "string" &&
            activeVault.org_id.trim().length > 0
              ? activeVault.org_id.trim()
              : null,
          logo_url:
            typeof activeVault?.logo_url === "string" &&
            activeVault.logo_url.trim().length > 0
              ? activeVault.logo_url.trim()
              : null,
          account_stages: accountStages,
        };

        const response = await fetch(
          `/api/sync/vault/${encodeURIComponent(activeVaultId)}/register`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify(payload),
          },
        );

        if (response.ok) {
          const updatedVault = (await response.json()) as CloudVaultInfo;
          const existingVaults = _cachedCloudVaults ?? [];
          _cachedCloudVaults = [
            updatedVault,
            ...existingVaults.filter(
              (vault) => vault.vault_id !== updatedVault.vault_id,
            ),
          ];
          _cachedCloudVaultsFetchedAt = Date.now();
        } else {
          const errorBody = await response.text().catch(() => "");
          console.warn(
            `[platform] set_workspace_account_stages cloud sync failed (${response.status})${errorBody ? `: ${errorBody}` : ""}`,
          );
        }
      } catch (error) {
        console.warn(
          "[platform] set_workspace_account_stages cloud sync failed:",
          error,
        );
      }

      return undefined as T;
    }

    case "import_cloud_vault": {
      // In browser mode, import vault by syncing data from server into IndexedDB.
      const vaultId = args?.vaultId as string;
      const adminWorkspaceId =
        typeof args?.adminWorkspaceId === "string"
          ? args.adminWorkspaceId.trim()
          : undefined;
      if (vaultId) {
        const config = {
          ...readStoredWorkspaceConfig(),
          active_vaults: [
            {
              vault_id: vaultId,
              enabled_for_chat: true,
              enabled_for_recommendations: true,
              priority: 1,
            },
          ],
        };
        writeStoredWorkspaceConfig(config);
        // Eagerly sync data so IndexedDB is populated before UI reads from it
        try {
          const { syncEngine } = await import("./syncEngine");
          const actorEmail = await getBrowserUserEmailLowercase();
          await syncEngine.startWithCookies([vaultId], {
            activeVaultIds: [vaultId],
            force: Boolean(adminWorkspaceId),
            adminWorkspaceId,
            actorEmail: actorEmail ?? undefined,
          });
        } catch (err) {
          console.warn("[platform] import_cloud_vault sync failed:", err);
          if (adminWorkspaceId) throw err;
        }
      }
      return { id: vaultId, name: "Workspace" } as T;
    }

    case "get_vault": {
      const vaultId = args?.vaultId as string;
      const cloudVaults =
        await browserInvoke<CloudVaultInfo[]>("list_cloud_vaults");
      const v = cloudVaults.find((vault) => vault.vault_id === vaultId);
      if (!v) return null as T;
      const override = getStoredVaultMetadataOverrides()[vaultId];
      return {
        id: v.vault_id,
        name: override?.name?.trim() || v.name,
        slug: override?.slug?.trim() || v.slug || null,
        org_id: v.org_id ?? null,
        creator_domain: extractEmailDomain(v.owner_email),
        logo_url: v.logo_url ?? null,
        description: override?.description ?? "",
        path: "",
        created_at: 0,
        updated_at: v.last_modified,
        sync_enabled: true,
        stats: {
          source_count: 0,
          chunk_count: v.chunk_count,
          total_size_bytes: 0,
        },
      } as T;
    }

    case "update_vault": {
      const vaultId = String(args?.vaultId ?? "").trim();
      if (!vaultId) {
        throw new Error("vaultId is required");
      }

      const updates =
        (args?.updates as Record<string, unknown> | undefined) ?? {};
      const hasNameUpdate = typeof updates.name === "string";
      const hasSlugUpdate = typeof updates.slug === "string";
      const hasDescriptionUpdate = typeof updates.description === "string";
      const hasOrgUpdate = typeof updates.org_id === "string";

      const cloudVaults =
        await browserInvoke<CloudVaultInfo[]>("list_cloud_vaults");
      const existingVault = cloudVaults.find(
        (vault) => vault.vault_id === vaultId,
      );
      if (!existingVault) {
        throw new Error("Workspace not found");
      }

      const nextName = hasNameUpdate
        ? String(updates.name ?? "").trim()
        : existingVault.name;
      if (!nextName) {
        throw new Error("Workspace name is required");
      }

      const nextSlug = hasSlugUpdate
        ? String(updates.slug ?? "")
            .trim()
            .toLowerCase()
        : (existingVault.slug ?? "").trim().toLowerCase();

      const routeVaultSlug = (() => {
        if (typeof window === "undefined") return "";
        const pathParts = window.location.pathname.split("/").filter(Boolean);
        const firstPart = pathParts[0] ?? "";
        if (!firstPart || firstPart === "setup") {
          return "";
        }
        return firstPart.trim().toLowerCase();
      })();

      const slugToPersist = nextSlug || routeVaultSlug;

      const nextOrgId = hasOrgUpdate
        ? String(updates.org_id ?? "").trim() || null
        : (existingVault.org_id ?? null);

      // Include explicit empty logos so resetting a workspace logo persists.
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(vaultId)}/register`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            name: nextName,
            slug: slugToPersist || undefined,
            org_id: nextOrgId,
            logo_url: typeof updates.logo_url === "string" ? updates.logo_url.trim() : undefined,
          }),
        },
      );

      if (!response.ok) {
        let message = "Failed to update workspace";
        try {
          const errorPayload = (await response.json()) as { message?: string };
          if (errorPayload?.message) {
            message = errorPayload.message;
          }
        } catch {
          // Ignore JSON parsing failures and keep fallback message.
        }
        throw new Error(message);
      }

      const updatedVault = (await response.json()) as CloudVaultInfo;

      // Finish older reads before replacing their cached metadata with this write.
      await _cachedCloudVaultsPromise;
      if (_cachedCloudVaults) {
        _cachedCloudVaults = _cachedCloudVaults.map((vault) =>
          vault.vault_id === vaultId ? { ...vault, ...updatedVault } : vault,
        );
      }
      _cachedCloudVaultsFetchedAt = 0;

      const overrides = getStoredVaultMetadataOverrides();
      const previousOverride = overrides[vaultId] ?? { updated_at: 0 };
      const nextOverride: VaultMetadataOverride = {
        ...previousOverride,
        updated_at: Math.floor(Date.now() / 1000),
      };

      if (hasNameUpdate) {
        nextOverride.name = nextName;
      }
      if (hasSlugUpdate) {
        nextOverride.slug = nextSlug || undefined;
      }
      if (!hasSlugUpdate && slugToPersist) {
        nextOverride.slug = slugToPersist;
      }
      if (hasDescriptionUpdate) {
        nextOverride.description = String(updates.description ?? "");
      }

      overrides[vaultId] = nextOverride;
      setStoredVaultMetadataOverrides(overrides);

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));

      return {
        id: updatedVault.vault_id,
        name: nextOverride.name?.trim() || updatedVault.name,
        slug: nextOverride.slug?.trim() || updatedVault.slug || null,
        org_id: updatedVault.org_id ?? null,
        creator_domain: extractEmailDomain(updatedVault.owner_email),
        logo_url: updatedVault.logo_url ?? null,
        description: nextOverride.description ?? "",
        path: "",
        created_at: 0,
        updated_at: updatedVault.last_modified,
        sync_enabled: true,
        stats: {
          source_count: 0,
          chunk_count: updatedVault.chunk_count,
          total_size_bytes: 0,
        },
      } as T;
    }

    // ---- Sessions ----
    case "get_sessions_page": {
      const requestedVaultIdRaw = args?.vaultId ?? args?.vault_id;
      const requestedVaultId =
        typeof requestedVaultIdRaw === "string"
          ? requestedVaultIdRaw.trim()
          : "";
      const activeVaultIds = requestedVaultId
        ? [requestedVaultId]
        : getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) {
        return {
          sessions: [],
          total_count: 0,
          unfiltered_count: 0,
          has_more: false,
        } as T;
      }

      const limitRaw = Number(args?.limit);
      const limit = Number.isFinite(limitRaw)
        ? Math.max(1, Math.min(500, Math.floor(limitRaw)))
        : 100;
      const offsetRaw = Number(args?.offset);
      const offset = Number.isFinite(offsetRaw)
        ? Math.max(0, Math.floor(offsetRaw))
        : 0;

      const includeSharedRaw = args?.includeShared ?? args?.include_shared;
      const includeShared = Boolean(includeSharedRaw);
      const searchQueryRaw = args?.searchQuery ?? args?.search_query;
      const searchQuery =
        typeof searchQueryRaw === "string"
          ? searchQueryRaw.trim().toLowerCase()
          : "";
      const accountIdRaw = args?.accountId ?? args?.account_id;
      const accountId =
        typeof accountIdRaw === "string" ? accountIdRaw.trim() : "";
      const filterOption =
        typeof args?.filterOption === "string"
          ? args.filterOption.trim()
          : typeof args?.filter_option === "string"
            ? args.filter_option.trim()
            : "";
      const timeFilter =
        typeof args?.timeFilter === "string"
          ? args.timeFilter.trim()
          : typeof args?.time_filter === "string"
            ? args.time_filter.trim()
            : "all";
      const sortOption =
        typeof args?.sortOption === "string"
          ? args.sortOption.trim()
          : typeof args?.sort_option === "string"
            ? args.sort_option.trim()
            : "date-desc";

      try {
        const localdb = await import("./sqlitedb");
        await localdb.ensureReady();
        const [allSessions, allAccounts] = await Promise.all([
          Promise.all(activeVaultIds.map((id) => localdb.getAllByIndex(localdb.STORE_SESSIONS, "by_vault_id", id))).then((groups) => groups.flat()),
          Promise.all(activeVaultIds.map((id) => localdb.getAllByIndex(localdb.STORE_ACCOUNTS, "by_vault_id", id))).then((groups) => groups.flat()),
        ]);

        const activeVaultSet = new Set(activeVaultIds);
        const accountNameMap = new Map(
          allAccounts.map((account) => [account.id, account.name ?? null]),
        );

        const ownerEmail = (_cachedBrowserUserInfo?.email ?? "")
          .trim()
          .toLowerCase();

        const scopedSessions = allSessions.filter((session) => {
          if (!session.vault_id || !activeVaultSet.has(session.vault_id)) {
            return false;
          }

          if (
            !includeShared &&
            !shouldIncludeOwnedOrLegacyManualSession(session, ownerEmail)
          ) {
            return false;
          }

          return true;
        });
        const unfilteredCount = scopedSessions.length;
        const notesFilterIds = filterOption === "has-notes"
          ? new Set(await localdb.getSessionIdsWithNotes(scopedSessions.map((session) => session.id)))
          : null;
        const now = Math.floor(Date.now() / 1000);

        let filtered = scopedSessions.filter((session) => {
          if (notesFilterIds && !notesFilterIds.has(session.id)) return false;
          if (
            accountId.length > 0 &&
            String(session.account_id ?? "") !== accountId
          ) {
            return false;
          }

          if (
            filterOption === "has-duration" &&
            Number(session.total_duration ?? 0) <= 0
          ) {
            return false;
          }

          if (isBrowserSessionMeetingClassFilterOption(filterOption)) {
            const meetingClass = String(session.meeting_class ?? "").trim();
            if (meetingClass !== filterOption) {
              return false;
            }
          }

          if (timeFilter === "upcoming" || timeFilter === "past") {
            const status = String(session.calendar_event_status ?? "")
              .trim()
              .toLowerCase();
            const isCancelled =
              status === "cancelled" ||
              status === "canceled" ||
              status === "deleted";
            const effectiveTime =
              parseCalendarTimestampSeconds(session.calendar_event_end) ??
              parseCalendarTimestampSeconds(session.calendar_event_start) ??
              session.created_at;
            const isUpcomingOrOngoing = !isCancelled && effectiveTime >= now;
            if (
              (timeFilter === "upcoming" && !isUpcomingOrOngoing) ||
              (timeFilter === "past" && isUpcomingOrOngoing)
            ) {
              return false;
            }
          }

          if (filterOption.startsWith("account-")) {
            const filterAccountId = filterOption
              .slice("account-".length)
              .trim();
            if (
              filterAccountId.length > 0 &&
              String(session.account_id ?? "") !== filterAccountId
            ) {
              return false;
            }
          }

          if (searchQuery.length > 0) {
            const accountName =
              (session.account_id
                ? accountNameMap.get(session.account_id)
                : "") ?? "";
            const haystack = [
              session.title ?? "",
              session.calendar_event_summary ?? "",
              accountName,
            ]
              .join(" ")
              .toLowerCase();

            if (!haystack.includes(searchQuery)) {
              return false;
            }
          }

          return true;
        });

        const placeholderRank = (metadata: unknown): number => {
          const text = typeof metadata === "string" ? metadata : "";
          return text.includes('"placeholderSession":true') ||
            text.includes("ida-session-placeholder-v1")
            ? 0
            : 1;
        };
        const effectiveTime = (session: (typeof filtered)[number]): number =>
          parseCalendarTimestampSeconds(session.calendar_event_start) ??
          session.created_at;
        const declinedRank = (session: (typeof filtered)[number]): number =>
          String(session.calendar_event_status ?? "")
            .trim()
            .toLowerCase() === "declined"
            ? 1
            : 0;

        filtered.sort((left, right) => {
          const leftPlaceholderRank = placeholderRank(left.metadata);
          const rightPlaceholderRank = placeholderRank(right.metadata);
          if (leftPlaceholderRank !== rightPlaceholderRank) {
            return leftPlaceholderRank - rightPlaceholderRank;
          }
          if (sortOption === "date-asc" || sortOption === "date-desc") {
            const leftDeclinedRank = declinedRank(left);
            const rightDeclinedRank = declinedRank(right);
            if (leftDeclinedRank !== rightDeclinedRank) {
              return leftDeclinedRank - rightDeclinedRank;
            }
          }

          switch (sortOption) {
            case "date-asc": {
              const leftTime = effectiveTime(left);
              const rightTime = effectiveTime(right);
              if (leftTime !== rightTime) return leftTime - rightTime;
              return left.created_at - right.created_at;
            }
            case "updated-desc": {
              const leftUpdatedAt = Number(
                left.updated_at ?? left.created_at,
              );
              const rightUpdatedAt = Number(
                right.updated_at ?? right.created_at,
              );
              if (leftUpdatedAt !== rightUpdatedAt) {
                return rightUpdatedAt - leftUpdatedAt;
              }
              return right.created_at - left.created_at;
            }
            case "title-asc": {
              const byTitle = String(left.title ?? "").localeCompare(
                String(right.title ?? ""),
                undefined,
                {
                  sensitivity: "base",
                },
              );
              if (byTitle !== 0) return byTitle;
              return right.created_at - left.created_at;
            }
            case "title-desc": {
              const byTitle = String(right.title ?? "").localeCompare(
                String(left.title ?? ""),
                undefined,
                {
                  sensitivity: "base",
                },
              );
              if (byTitle !== 0) return byTitle;
              return right.created_at - left.created_at;
            }
            case "duration-desc": {
              const leftDuration = Number(left.total_duration ?? 0);
              const rightDuration = Number(right.total_duration ?? 0);
              if (leftDuration !== rightDuration)
                return rightDuration - leftDuration;
              return right.created_at - left.created_at;
            }
            case "duration-asc": {
              const leftDuration = Number(left.total_duration ?? 0);
              const rightDuration = Number(right.total_duration ?? 0);
              if (leftDuration !== rightDuration)
                return leftDuration - rightDuration;
              return right.created_at - left.created_at;
            }
            case "date-desc":
            default: {
              const leftTime = effectiveTime(left);
              const rightTime = effectiveTime(right);
              const leftUpcomingRank = leftTime > now ? 0 : 1;
              const rightUpcomingRank = rightTime > now ? 0 : 1;
              if (leftUpcomingRank !== rightUpcomingRank) {
                return leftUpcomingRank - rightUpcomingRank;
              }
              if (leftUpcomingRank === 0 && leftTime !== rightTime) {
                return leftTime - rightTime;
              }
              if (leftUpcomingRank === 1 && leftTime !== rightTime) {
                return rightTime - leftTime;
              }
              return right.created_at - left.created_at;
            }
          }
        });

        const totalCount = filtered.length;
        const pageSessions = filtered.slice(offset, offset + limit);
        const mappedSessions = pageSessions.map((session) => ({
          id: session.id,
          cloud_id: session.id,
          title: session.title,
          slug: session.slug,
          created_at: session.created_at,
          ended_at: session.ended_at,
          total_duration: session.total_duration,
          metadata: session.metadata,
          calendar_event_id: session.calendar_event_id,
          calendar_event_status: session.calendar_event_status ?? null,
          calendar_event_summary: session.calendar_event_summary,
          calendar_event_start: session.calendar_event_start,
          calendar_event_end: session.calendar_event_end,
          meeting_class: session.meeting_class ?? null,
          account_id: session.account_id ?? null,
          account_name: session.account_id
            ? (accountNameMap.get(session.account_id) ?? null)
            : null,
          vault_id: session.vault_id,
          owner_email: session.owner_email,
          updated_at: session.updated_at,
        }));

        return {
          sessions: mappedSessions,
          session_ids_with_notes: notesFilterIds
            ? pageSessions.map((session) => session.id)
            : await localdb.getSessionIdsWithNotes(pageSessions.map((session) => session.id)),
          total_count: totalCount,
          unfiltered_count: unfilteredCount,
          has_more: offset + mappedSessions.length < totalCount,
        } as T;
      } catch (error) {
        console.warn(
          "[platform] get_sessions_page local SQLite read failed",
          error,
        );
        throw error;
      }
    }

    case "get_all_sessions": {
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      if (!activeVaultId) {
        return [] as T;
      }

      try {
        const includeSharedRaw = args?.includeShared ?? args?.include_shared;
        const includeShared = Boolean(includeSharedRaw);
        const ownerEmail = (_cachedBrowserUserInfo?.email ?? "")
          .trim()
          .toLowerCase();
        const localdb = await import("./sqlitedb");
        await localdb.ensureReady();
        const sessions = await localdb.getAll(localdb.STORE_SESSIONS);
        const filtered = sessions.filter((s) => {
          if (s.vault_id !== activeVaultId) return false;
          return (
            includeShared ||
            shouldIncludeOwnedOrLegacyManualSession(s, ownerEmail)
          );
        });
        // Sort by created_at descending
        filtered.sort((a, b) => b.created_at - a.created_at);
        // Build account name lookup for account badges
        const allAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
        const accountNameMap = new Map(allAccounts.map((a) => [a.id, a.name]));
        // Keep ids as canonical strings (UUID/cloud ids) for consistent routing.
        return filtered.map((s) => ({
          id: s.id,
          cloud_id: s.id,
          title: s.title,
          slug: s.slug,
          created_at: s.created_at,
          ended_at: s.ended_at,
          total_duration: s.total_duration,
          metadata: s.metadata,
          calendar_event_id: s.calendar_event_id,
          calendar_event_status: s.calendar_event_status ?? null,
          calendar_event_summary: s.calendar_event_summary,
          calendar_event_start: s.calendar_event_start,
          calendar_event_end: s.calendar_event_end,
          meeting_class: s.meeting_class ?? null,
          // Keep canonical account ids as strings (UUID/cloud ids).
          // Numeric coercion can corrupt ids that start with digits.
          account_id: s.account_id ?? null,
          account_name: s.account_id
            ? (accountNameMap.get(s.account_id) ?? null)
            : null,
          vault_id: s.vault_id,
          owner_email: s.owner_email,
          updated_at: s.updated_at,
        })) as T;
      } catch (error) {
        console.warn(
          "[platform] get_all_sessions local SQLite read failed",
          error,
        );
        throw error;
      }
    }

    case "get_session_data": {
      const localdb = await import("./sqlitedb");
      const sessionId = String(
        args?.sessionId ?? args?.session_id ?? "",
      ).trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      const transcriptions = await localdb.getAllByIndex(
        localdb.STORE_TRANSCRIPTIONS,
        "by_session_id",
        sessionId,
      );
      transcriptions.sort((a, b) => a.timestamp - b.timestamp);
      // Resolve account name for session detail
      let accountName: string | null = null;
      if (session?.account_id) {
        const account = await localdb.getById(
          localdb.STORE_ACCOUNTS,
          session.account_id,
        );
        accountName = account?.name ?? null;
      }
      return {
        session: session
          ? {
              id: session.id,
              cloud_id: session.id,
              title: session.title,
              slug: session.slug,
              // Preserve canonical account ids; do not coerce to number.
              account_id: session.account_id ?? null,
              account_name: accountName,
              calendar_event_id: session.calendar_event_id,
              calendar_event_status: session.calendar_event_status ?? null,
              calendar_event_summary: session.calendar_event_summary,
              calendar_event_start: session.calendar_event_start,
              calendar_event_end: session.calendar_event_end,
              meeting_class: session.meeting_class ?? null,
              vault_id: session.vault_id ?? null,
            }
          : null,
        transcriptions: transcriptions.map((t) => ({
          id: parseInt(t.id, 10) || t.id,
          session_id: t.session_id,
          speaker: t.speaker,
          content: t.content,
          timestamp: t.timestamp,
        })),
        recommendations: [],
      } as T;
    }

    case "suggest_session_tasks": {
      const localdb = await import("./sqlitedb");
      const sessionId = String(
        args?.sessionId ?? args?.session_id ?? "",
      ).trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }

      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      const linkedAccount = session?.account_id
        ? await localdb.getById(localdb.STORE_ACCOUNTS, session.account_id)
        : null;
      const accountAssigneeSet = session?.account_id
        ? new Set(
            (linkedAccount?.assignees ?? [])
              .map((email) => email.trim().toLowerCase())
              .filter(Boolean),
          )
        : null;
      const transcriptions = await localdb.getAllByIndex(
        localdb.STORE_TRANSCRIPTIONS,
        "by_session_id",
        sessionId,
      );
      transcriptions.sort((a, b) => a.timestamp - b.timestamp);

      const orgUsers = Array.isArray(args?.orgUsers)
        ? (args.orgUsers as Array<{ email?: string; name?: string | null }>)
        : [];
      const currentUserEmail = String(args?.currentUserEmail ?? "")
        .trim()
        .toLowerCase();
      const assignmentUsers = orgUsers
        .filter((user) => {
          const email = String(user.email ?? "").trim().toLowerCase();
          return email && (!accountAssigneeSet || accountAssigneeSet.has(email));
        })
        .map((user) => ({
          email: String(user.email ?? "").trim(),
          name: String(user.name ?? "").trim(),
        }));
      if (accountAssigneeSet) {
        for (const email of accountAssigneeSet) {
          if (
            !assignmentUsers.some((user) =>
              user.email.toLowerCase() === email
            )
          ) {
            assignmentUsers.push({ email, name: "" });
          }
        }
      } else if (
        currentUserEmail &&
        !assignmentUsers.some(
          (user) => user.email.toLowerCase() === currentUserEmail,
        )
      ) {
        assignmentUsers.push({ email: currentUserEmail, name: "" });
      }

      const usersByNeedle = new Map<string, string>();
      for (const user of assignmentUsers) {
        const email = user.email;
        if (!email) continue;
        usersByNeedle.set(email.toLowerCase(), email);
        const name = user.name.toLowerCase();
        if (name && !name.includes("@")) {
          usersByNeedle.set(name, email);
        }
      }
      const identityKey = (value: string) =>
        value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

      const makeTitle = (content: string) => {
        const cleaned = content
          .replace(
            /^\s*(i'll|i will|we'll|we will|let me|we need to|need to|can you|could you|please)\s+/i,
            "",
          )
          .replace(/\s+/g, " ")
          .trim();
        const title = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
        return title.length > 92 ? `${title.slice(0, 89).trim()}...` : title;
      };

      const suggestions = transcriptions
        .filter((turn) => {
          const content = String(turn.content ?? "");
          return (
            /\b(i'll|i will|we'll|we will|can you|could you|please|need to|needs to|action item|todo)\b/i.test(
              content,
            ) ||
            /\b(follow up|send|share|schedule|book|confirm|review|draft|prepare|update|create|circle back|introduce|connect|check)\b/i.test(
              content,
            )
          );
        })
        .slice(0, 5)
        .map((turn) => {
          const content = String(turn.content ?? "").trim();
          const assignees = new Set<string>();
          const lowerContent = content.toLowerCase();
          const speaker = String(turn.speaker ?? "").trim();
          const speakerKey = identityKey(speaker);
          const speakerMatches = assignmentUsers.filter((user) => {
            const emailKey = identityKey(user.email);
            const emailLocalKey = identityKey(user.email.split("@")[0] ?? "");
            const nameKey = identityKey(user.name);
            return (
              speakerKey === emailKey ||
              speakerKey === emailLocalKey ||
              (nameKey && speakerKey === nameKey) ||
              (speakerKey === "you" &&
                emailKey === identityKey(currentUserEmail))
            );
          });
          if (speakerMatches.length === 1) {
            assignees.add(speakerMatches[0].email);
          }
          for (const [needle, email] of usersByNeedle) {
            if (needle && lowerContent.includes(needle)) {
              assignees.add(email);
            }
          }
          return {
            title: makeTitle(content),
            details: content,
            due_date: null,
            assignee_emails: Array.from(assignees),
            evidence: content,
            confidence: 0.48,
          };
        })
        .filter((task) => task.title.trim().length > 0);

      return suggestions as T;
    }

    case "get_session_pinned_resources": {
      const localdb = await import("./sqlitedb");
      const sessionId = String(
        args?.sessionId ?? args?.session_id ?? "",
      ).trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      const pins = await localdb.getAllByIndex(
        localdb.STORE_PINNED_RESOURCES,
        "by_session_id",
        sessionId,
      );
      return pins.map((p) => ({
        id: parseInt(p.id, 10) || p.id,
        resource_type: p.resource_type,
        title: p.title,
        content: p.content,
        url: p.url,
        timestamp: p.timestamp,
      })) as T;
    }

    case "get_session_pinned_resources_for_sessions": {
      const localdb = await import("./sqlitedb");
      const requestedSessionIds = Array.isArray(args?.sessionIds)
        ? args.sessionIds.map((id) => String(id).trim()).filter(Boolean)
        : Array.isArray(args?.session_ids)
          ? args.session_ids.map((id) => String(id).trim()).filter(Boolean)
          : [];
      if (requestedSessionIds.length === 0) return [] as T;

      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) return [] as T;
      const activeVaultSet = new Set(activeVaultIds);
      const requestedSessionIdSet = new Set(requestedSessionIds);
      const sessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const activeSessionIds = new Set(
        sessions
          .filter(
            (session) =>
              requestedSessionIdSet.has(session.id) &&
              typeof session.vault_id === "string" &&
              activeVaultSet.has(session.vault_id),
          )
          .map((session) => session.id),
      );
      if (activeSessionIds.size === 0) return [] as T;

      const limit = normalizeActivityQueryLimit(args?.limit);
      const pins = await localdb.getAll(localdb.STORE_PINNED_RESOURCES);
      return pins
        .filter(
          (pin) =>
            Boolean(pin.session_id) &&
            activeSessionIds.has(String(pin.session_id)),
        )
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
        .slice(0, limit)
        .map((pin) => ({
          id: pin.id,
          resource_type: pin.resource_type,
          title: pin.title,
          timestamp: pin.timestamp,
          session_id: String(pin.session_id),
        })) as T;
    }

    // ---- Accounts ----
    case "get_prospects_page": {
      const summaries = await browserInvoke<
        import("../types").AccountSummary[]
      >("get_all_accounts_with_stats");
      return buildProspectPage(summaries, {
        searchQuery: String(args?.searchQuery ?? args?.search_query ?? ""),
        statuses: Array.isArray(args?.statuses)
          ? args.statuses.map(String)
          : [],
        sources: Array.isArray(args?.sources) ? args.sources.map(String) : [],
        industries: Array.isArray(args?.industries)
          ? args.industries.map(String)
          : [],
        enrichment: Array.isArray(args?.enrichment)
          ? args.enrichment.map(String)
          : [],
        minimumScore: Number(args?.minimumScore ?? args?.minimum_score ?? 0),
        onlyMissingDomain: Boolean(
          args?.onlyMissingDomain ?? args?.only_missing_domain,
        ),
        sortField: String(
          args?.sortField ?? args?.sort_field ?? "score",
        ) as import("./prospects").ProspectPageOptions["sortField"],
        sortCustomField: String(
          args?.sortCustomField ?? args?.sort_custom_field ?? "",
        ),
        sortCustomFieldType: String(
          args?.sortCustomFieldType ?? args?.sort_custom_field_type ?? "text",
        ) as import("./prospects").ProspectPageOptions["sortCustomFieldType"],
        sortDirection: String(
          args?.sortDirection ?? args?.sort_direction ?? "desc",
        ) as import("./prospects").ProspectPageOptions["sortDirection"],
        limit: Number(args?.limit ?? 100),
        offset: Number(args?.offset ?? 0),
      }) as T;
    }

    case "get_all_accounts_with_stats": {
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) {
        return [] as T;
      }

      try {
        const localdb = await import("./sqlitedb");
        await localdb.ensureReady();
        const [accountGroups, sessionGroups] = await Promise.all([
          Promise.all(activeVaultIds.map((id) => localdb.getAllByIndex(localdb.STORE_ACCOUNTS, "by_vault_id", id))),
          Promise.all(activeVaultIds.map((id) => localdb.getAllByIndex(localdb.STORE_SESSIONS, "by_vault_id", id))),
        ]);
        const accounts = accountGroups.flat();
        const sessionsByAccount = new Map<string, typeof sessionGroups[number]>();
        for (const session of sessionGroups.flat()) {
          if (!session.account_id) continue;
          const group = sessionsByAccount.get(session.account_id) ?? [];
          group.push(session);
          sessionsByAccount.set(session.account_id, group);
        }
        // Match Tauri behavior: include accounts from any active workspace vault.
        const activeVaultSet = new Set(activeVaultIds);
        const filtered = accounts.filter(
          (a) =>
            typeof a.vault_id === "string" && activeVaultSet.has(a.vault_id),
        );
        return filtered.map((a) => {
          const accountSessions = sessionsByAccount.get(a.id) ?? [];
          const nowSeconds = Math.floor(Date.now() / 1000);
          const isCancelledCalendarStatus = (
            status: string | null | undefined,
          ): boolean => {
            const normalized = String(status ?? "")
              .trim()
              .toLowerCase();
            return (
              normalized === "cancelled" ||
              normalized === "canceled" ||
              normalized === "deleted"
            );
          };
          const isDeclinedCalendarStatus = (
            status: string | null | undefined,
          ): boolean =>
            String(status ?? "")
              .trim()
              .toLowerCase() === "declined";

          let lastSessionAt: number | null = null;
          let nextSessionAt: number | null = null;
          let nextSessionStatus: string | null = null;

          for (const session of accountSessions) {
            const calendarStartSeconds = parseCalendarTimestampSeconds(
              session.calendar_event_start,
            );
            const calendarEndSeconds = parseCalendarTimestampSeconds(
              session.calendar_event_end,
            );
            const eventStatusCancelled = isCancelledCalendarStatus(
              session.calendar_event_status,
            );

            const lastSessionCandidate =
              calendarStartSeconds ?? session.created_at;
            if (!eventStatusCancelled && lastSessionCandidate <= nowSeconds) {
              lastSessionAt =
                lastSessionAt === null
                  ? lastSessionCandidate
                  : Math.max(lastSessionAt, lastSessionCandidate);
            }

            if (calendarStartSeconds === null || eventStatusCancelled) {
              continue;
            }

            const nextWindowEndSeconds =
              calendarEndSeconds ?? calendarStartSeconds + 3600;
            if (nextWindowEndSeconds <= nowSeconds) {
              continue;
            }

            const candidateStatus =
              typeof session.calendar_event_status === "string"
                ? session.calendar_event_status
                : null;
            const shouldUseCandidate =
              nextSessionAt === null ||
              calendarStartSeconds < nextSessionAt ||
              (calendarStartSeconds === nextSessionAt &&
                isDeclinedCalendarStatus(nextSessionStatus) &&
                !isDeclinedCalendarStatus(candidateStatus));

            if (shouldUseCandidate) {
              nextSessionAt = calendarStartSeconds;
              nextSessionStatus = candidateStatus;
            }
          }

          return {
            account: {
              id: a.id,
              slug: a.slug,
              name: a.name,
              domain: a.domain,
              industry: a.industry,
              stage: a.stage,
              stage_entered_at: null,
              disqualified_reason: a.disqualified_reason,
              estimated_deal_size: a.estimated_deal_size,
              priority: a.priority ?? null,
              people_overrides: a.people_overrides,
              custom_properties: a.custom_properties,
              vault_id: a.vault_id,
              assignees: a.assignees,
              created_at: a.created_at,
              updated_at: a.updated_at,
            },
            session_count: accountSessions.length,
            total_duration: accountSessions.reduce(
              (sum, s) => sum + (s.total_duration ?? 0),
              0,
            ),
            last_session_at: lastSessionAt,
            next_session_at: nextSessionAt,
            next_session_status: nextSessionStatus,
          };
        }) as T;
      } catch (error) {
        console.warn(
          "[platform] get_all_accounts_with_stats local SQLite read failed",
          error,
        );
        throw error;
      }
    }

    case "resolve_account_local_id": {
      const localdb = await import("./sqlitedb");
      const vault = await resolvePrimaryActiveVaultId();
      if (!vault) return null as T;
      return await localdb.resolveMergedAccount(String(args?.accountId ?? ""), vault) as T;
    }

    case "get_account": {
      const accountIdOrSlug = String(args?.accountId);
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      const a = await getLocalAccountByIdOrSlug(accountIdOrSlug, activeVaultId, getActiveVaultIdsFromWorkspaceConfig());
      if (!a) {
        const cloudAccount = await fetchBrowserRouteAccountFromCloud(
          accountIdOrSlug,
          activeVaultId,
        );
        return (cloudAccount ?? null) as T;
      }
      return {
        id: a.id,
        slug: a.slug,
        name: a.name,
        domain: a.domain,
        industry: a.industry,
        stage: a.stage,
        stage_entered_at: null,
        disqualified_reason: a.disqualified_reason,
        estimated_deal_size: a.estimated_deal_size,
        priority: a.priority ?? null,
        people_overrides: a.people_overrides,
        custom_properties: a.custom_properties,
        vault_id: a.vault_id,
        assignees: a.assignees,
        created_at: a.created_at,
        updated_at: a.updated_at,
      } as T;
    }

    case "get_account_sessions": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId);
      const includeSharedRaw = args?.includeShared ?? args?.include_shared;
      const includeShared = Boolean(includeSharedRaw);
      const ownerEmail = (_cachedBrowserUserInfo?.email ?? "")
        .trim()
        .toLowerCase();
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      const account = await getLocalAccountByIdOrSlug(
        accountIdOrSlug,
        activeVaultId,
      );
      if (!account) return [] as T;
      const accountId = account.id;
      const allAccountSessions = await localdb.getAllByIndex(
        localdb.STORE_SESSIONS,
        "by_account_id",
        accountId,
      );
      const sessions = allAccountSessions.filter((s) => {
        if (s.vault_id !== activeVaultId) return false;
        return (
          includeShared ||
          shouldIncludeOwnedOrLegacyManualSession(s, ownerEmail)
        );
      });
      // Deduplicate by owner-scoped calendar_event_id: keep the most recently
      // updated session for each owner's calendar copy.
      const seenEventIds = new Map<string, (typeof sessions)[number]>();
      const deduped = sessions.filter((s) => {
        const eventId = String(s.calendar_event_id ?? "").trim();
        if (!eventId) return true; // sessions without calendar events are always included
        const ownerKey = String(s.owner_email ?? "")
          .trim()
          .toLowerCase();
        const dedupeKey = `${ownerKey}:${eventId}`;
        const existing = seenEventIds.get(dedupeKey);
        if (!existing || (s.updated_at ?? 0) > (existing.updated_at ?? 0)) {
          seenEventIds.set(dedupeKey, s);
          return true;
        }
        return false;
      });
      deduped.sort((a, b) => b.created_at - a.created_at);
      return deduped.map((s) => ({
        id: s.id,
        title: s.title,
        created_at: s.created_at,
        ended_at: s.ended_at,
        total_duration: s.total_duration,
        metadata: s.metadata,
        calendar_event_id: s.calendar_event_id,
        calendar_event_status: s.calendar_event_status ?? null,
        calendar_event_summary: s.calendar_event_summary,
        calendar_event_start: s.calendar_event_start,
        calendar_event_end: s.calendar_event_end,
        meeting_class: s.meeting_class ?? null,
        account_id: accountId,
        account_name: account.name ?? null,
        vault_id: s.vault_id,
        owner_email: s.owner_email,
      })) as T;
    }

    case "get_account_notes": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId);
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      const account = await getLocalAccountByIdOrSlug(
        accountIdOrSlug,
        activeVaultId,
      );
      if (!account) return [] as T;
      const accountId = account.id;
      const notes = await localdb.getAllByIndex(
        localdb.STORE_ACCOUNT_NOTES,
        "by_account_id",
        accountId,
      );
      notes.sort((a, b) => {
        const updatedDiff = (b.updated_at ?? 0) - (a.updated_at ?? 0);
        if (updatedDiff !== 0) return updatedDiff;
        return (b.created_at ?? 0) - (a.created_at ?? 0);
      });
      return notes.map((n) => ({
        id: n.id,
        content: n.content,
      })) as T;
    }

    case "global_search": {
      const query = String(args?.query ?? "").trim();
      const requestedLimit = Number(args?.limit);
      const limit =
        Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.floor(requestedLimit)
          : 20;
      return (await buildBrowserGlobalSearchResults(query, limit)) as T;
    }

    // ---- Notes ----
    case "get_session_note": {
      const localdb = await import("./sqlitedb");
      const sessionId = String(
        args?.sessionId ?? args?.session_id ?? "",
      ).trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      let notes = await localdb.getAllByIndex(
        localdb.STORE_SESSION_NOTES,
        "by_session_id",
        sessionId,
      );
      if (notes.length === 0) {
        // Compatibility fallback for historic mixed-type IDs (number vs string).
        const allNotes = await localdb.getAll(localdb.STORE_SESSION_NOTES);
        notes = allNotes.filter(
          (note) => String(note.session_id ?? "") === sessionId,
        );
      }
      notes.sort((a, b) => {
        const updatedDiff = (b.updated_at ?? 0) - (a.updated_at ?? 0);
        if (updatedDiff !== 0) return updatedDiff;
        return (b.created_at ?? 0) - (a.created_at ?? 0);
      });
      if (notes.length === 0) return null as T;
      const note = notes[0];
      return {
        id: note.id,
        session_id: note.session_id,
        content: note.content,
        crdt_state: note.crdt_state,
        created_at: note.created_at,
        updated_at: note.updated_at,
      } as T;
    }

    case "get_session_notes_for_sessions": {
      const localdb = await import("./sqlitedb");
      const requestedSessionIds = Array.isArray(args?.sessionIds)
        ? args.sessionIds.map((id) => String(id).trim()).filter(Boolean)
        : Array.isArray(args?.session_ids)
          ? args.session_ids.map((id) => String(id).trim()).filter(Boolean)
          : [];
      if (requestedSessionIds.length === 0) return [] as T;

      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) return [] as T;
      const activeVaultSet = new Set(activeVaultIds);
      const requestedSessionIdSet = new Set(requestedSessionIds);
      const sessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const activeSessionIds = new Set(
        sessions
          .filter(
            (session) =>
              requestedSessionIdSet.has(session.id) &&
              typeof session.vault_id === "string" &&
              activeVaultSet.has(session.vault_id),
          )
          .map((session) => session.id),
      );
      if (activeSessionIds.size === 0) return [] as T;

      const limit = normalizeActivityQueryLimit(args?.limit);
      const notes = await localdb.getAll(localdb.STORE_SESSION_NOTES);
      return notes
        .filter(
          (note) =>
            Boolean(note.session_id) &&
            activeSessionIds.has(String(note.session_id)),
        )
        .sort((a, b) => {
          const updatedDiff = (b.updated_at ?? 0) - (a.updated_at ?? 0);
          if (updatedDiff !== 0) return updatedDiff;
          return (b.created_at ?? 0) - (a.created_at ?? 0);
        })
        .slice(0, limit)
        .map((note) => ({
          id: note.id,
          session_id: note.session_id,
          title: note.title,
          content: note.content,
          created_at: note.created_at,
          updated_at: note.updated_at,
        })) as T;
    }

    // ---- Talk Tracks ----
    case "list_talk_tracks": {
      const localdb = await import("./sqlitedb");
      const tracks = (await localdb.getAll(localdb.STORE_TALK_TRACKS)).filter(
        (track) => isWithinActiveVaultScope(track.vault_id),
      );
      tracks.sort((a, b) => a.sort_order - b.sort_order);
      return tracks.map((t) => ({
        id: normalizeTalkTrackId(t.id),
        title: t.title,
        content: t.content,
        icon: t.icon,
        sort_order: t.sort_order,
        vault_id: t.vault_id,
        crdt_state: t.crdt_state,
        created_at: t.created_at,
        updated_at: t.updated_at,
      })) as T;
    }

    case "create_talk_track": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const title = (args?.title as string) ?? "Untitled Track";
      const now = Math.floor(Date.now() / 1000);
      const id = crypto.randomUUID();
      const vaultId = await resolvePrimaryActiveVaultId();
      if (!vaultId) {
        throw new Error("No active vault available for talk track creation");
      }
      // Get next sort_order
      const existing = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const maxSort = existing
        .filter((track) => isWithinActiveVaultScope(track.vault_id))
        .reduce((m, t) => Math.max(m, t.sort_order ?? -1), -1);
      const track = {
        id,
        title,
        content: "",
        icon: null,
        sort_order: maxSort + 1,
        vault_id: vaultId,
        crdt_state: bumpCrdtFields(
          null,
          ["title", "content", "icon", "sort_order", "vault_id"],
          getBrowserCrdtActor(),
          now,
        ),
        created_at: now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_TALK_TRACKS, track);
      await syncEngine.sendMutation({
        type: "talk_track",
        action: "create",
        id,
        data: {
          title,
          content: "",
          icon: null,
          sort_order: maxSort + 1,
          vault_id: vaultId,
          crdt_state: track.crdt_state,
          created_at: now,
          updated_at: now,
        },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "get_talk_track": {
      const localdb = await import("./sqlitedb");
      const id = normalizeTalkTrackId(args?.id);
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const track = findTalkTrackById(tracks, id);
      if (!track || !isWithinActiveVaultScope(track.vault_id)) return null as T;
      return {
        id: normalizeTalkTrackId(track.id),
        title: track.title,
        content: track.content,
        icon: track.icon,
        sort_order: track.sort_order,
        vault_id: track.vault_id,
        crdt_state: track.crdt_state,
        created_at: track.created_at,
        updated_at: track.updated_at,
      } as T;
    }

    case "delete_talk_track": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = normalizeTalkTrackId(args?.id);
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const track = findTalkTrackById(tracks, id);
      if (!track || !isWithinActiveVaultScope(track.vault_id)) {
        throw new Error("Talk track not found in active vault");
      }
      await localdb.del(localdb.STORE_TALK_TRACKS, id);
      await syncEngine.sendMutation({
        type: "talk_track",
        action: "delete",
        id,
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_talk_track_title": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = normalizeTalkTrackId(args?.id);
      const title = (args?.title as string) ?? "";
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const track = findTalkTrackById(tracks, id);
      if (!track || !isWithinActiveVaultScope(track.vault_id)) {
        throw new Error("Talk track not found in active vault");
      }
      const now = nextMonotonicUpdatedAt(track.updated_at);
      track.title = title;
      track.crdt_state = bumpCrdtFields(
        track.crdt_state,
        ["title"],
        getBrowserCrdtActor(),
        now,
      );
      track.updated_at = now;
      await localdb.put(localdb.STORE_TALK_TRACKS, track);
      await syncEngine.sendMutation({
        type: "talk_track",
        action: "update",
        id,
        data: { ...track, created_at: track.created_at, updated_at: now },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_talk_track_content": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = normalizeTalkTrackId(args?.id);
      const content = (args?.content as string) ?? "";
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const track = findTalkTrackById(tracks, id);
      if (!track || !isWithinActiveVaultScope(track.vault_id)) {
        throw new Error("Talk track not found in active vault");
      }
      const now = nextMonotonicUpdatedAt(track.updated_at);
      track.content = content;
      track.crdt_state = bumpCrdtFields(
        track.crdt_state,
        ["content"],
        getBrowserCrdtActor(),
        now,
      );
      track.updated_at = now;
      await localdb.put(localdb.STORE_TALK_TRACKS, track);
      await syncEngine.sendMutation({
        type: "talk_track",
        action: "update",
        id,
        data: { ...track, created_at: track.created_at, updated_at: now },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_talk_track_icon": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = normalizeTalkTrackId(args?.id);
      const icon = (args?.icon as string | null) ?? null;
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const track = findTalkTrackById(tracks, id);
      if (!track || !isWithinActiveVaultScope(track.vault_id)) {
        throw new Error("Talk track not found in active vault");
      }
      const now = nextMonotonicUpdatedAt(track.updated_at);
      track.icon = icon;
      track.crdt_state = bumpCrdtFields(
        track.crdt_state,
        ["icon"],
        getBrowserCrdtActor(),
        now,
      );
      track.updated_at = now;
      await localdb.put(localdb.STORE_TALK_TRACKS, track);
      await syncEngine.sendMutation({
        type: "talk_track",
        action: "update",
        id,
        data: { ...track, created_at: track.created_at, updated_at: now },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "reorder_talk_tracks": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const ids = (args?.ids as (number | string)[]) ?? [];
      const tracks = await localdb.getAll(localdb.STORE_TALK_TRACKS);
      const scopedTracksById = new Map(
        tracks
          .filter((track) => isWithinActiveVaultScope(track.vault_id))
          .map((track) => [normalizeTalkTrackId(track.id), track]),
      );
      for (const rawId of ids) {
        const id = normalizeTalkTrackId(rawId);
        if (!scopedTracksById.has(id)) {
          throw new Error("Talk track not found in active vault");
        }
      }
      for (let i = 0; i < ids.length; i++) {
        const id = normalizeTalkTrackId(ids[i]);
        const track = scopedTracksById.get(id)!;
        const now = nextMonotonicUpdatedAt(track.updated_at);
        track.sort_order = i;
        track.crdt_state = bumpCrdtFields(
          track.crdt_state,
          ["sort_order"],
          getBrowserCrdtActor(),
          now,
        );
        track.updated_at = now;
        await localdb.put(localdb.STORE_TALK_TRACKS, track);
        await syncEngine.sendMutation({
          type: "talk_track",
          action: "update",
          id,
          data: { ...track, created_at: track.created_at, updated_at: now },
        });
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    // ---- Sync ----
    case "get_account_merge_matches":
    case "merge_accounts": {
      const write = cmd === "merge_accounts";
      const path = `/api/sync/vault/${encodeURIComponent(String(args?.vaultId))}/accounts/merge`;
      const query = write ? "" : `?${new URLSearchParams(args?.request as Record<string, string>)}`;
      const response = await fetch(buildBrowserApiUrl(path + query), {
        method: write ? "POST" : "GET", credentials: "include",
        headers: write ? { "Content-Type": "application/json" } : undefined,
        body: write ? JSON.stringify(args?.request) : undefined,
        signal: AbortSignal.timeout(write ? 30_000 : 4_000),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.message || "The server could not complete the account merge.");
      }
      if (!write) return await response.json() as T;
      const result: { account: Record<string, unknown>; redirects: import("./sqlitedb").AccountMerge[] } = await response.json();
      const { syncEngine } = await import("./syncEngine");
      try {
        await syncEngine.installAccountMerges(result.redirects, result.account);
      } catch {
        void browserInvoke("trigger_sync", { force: true }).catch(console.error);
        throw new Error("Merge saved. Refresh the account to sync its history.");
      }
      return undefined as T;
    }
    case "people_identity": {
      const request = args?.request as Record<string, unknown>;
      const write = args?.write === true;
      const query = new URLSearchParams();
      if (!write) for (const key of ["vault_id", "person_id", "source_person_id"]) {
        if (typeof request?.[key] === "string") query.set(key, request[key] as string);
      }
      const response = await fetch(buildBrowserApiUrl("/api/people/identity" + (write ? "" : "?" + query.toString())), {
        signal: AbortSignal.timeout(30_000),
        credentials: "include", method: write ? "POST" : "GET",
        headers: write ? { "Content-Type": "application/json" } : undefined,
        body: write ? JSON.stringify(request) : undefined,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Could not update People.");
      if (write) {
        const { applyPeopleIdentitySnapshot } = await import("./peopleIdentity");
        try { await applyPeopleIdentitySnapshot(result); }
        catch { throw new Error("Saved on the server, but local People needs to sync. Refresh the account."); }
      }
      return result as T;
    }
    case "import_gong_transcript":
      return (await runBrowserGongSessionImport(args)) as T;
    case "import_gong_account_context":
      return (await runBrowserGongAccountImport(args)) as T;
    case "get_gong_integration":
      return (await runBrowserGetGongIntegration(args)) as T;
    case "start_gong_oauth":
      return (await runBrowserStartGongOAuth(args)) as T;
    case "save_gong_integration":
      return (await runBrowserSaveGongIntegration(args)) as T;
    case "test_gong_integration":
      return (await runBrowserTestGongIntegration(args)) as T;
    case "disconnect_gong_integration":
      await runBrowserDisconnectGongIntegration(args);
      return undefined as T;

    case "trigger_sync": {
      // Start the background sync engine if we have cookie auth
      try {
        const { syncEngine } = await import("./syncEngine");
        const storedConfig = localStorage.getItem("ida_workspace_config");
        let vaultIds: string[] = [];
        if (storedConfig) {
          try {
            const parsed = JSON.parse(storedConfig) as {
              active_vaults?: Array<{ vault_id?: string | null }>;
            };
            vaultIds = (parsed.active_vaults ?? [])
              .map((v) => v.vault_id)
              .filter(
                (vaultId): vaultId is string =>
                  typeof vaultId === "string" && vaultId.length > 0,
              );
          } catch {
            vaultIds = [];
          }
        }
        if (vaultIds.length === 0) {
          const fallbackVaultId = await resolvePrimaryActiveVaultId();
          if (fallbackVaultId) {
            vaultIds = [fallbackVaultId];
          }
        }
        if (vaultIds.length === 0) {
          const cloudVaults = await browserInvoke<CloudVaultInfo[]>(
            "list_cloud_vaults",
            {
              force: true,
            },
          );
          const cloudFallbackVaultId = cloudVaults[0]?.vault_id ?? null;
          if (cloudFallbackVaultId) {
            const config = {
              ...readStoredWorkspaceConfig(),
              active_vaults: [
                {
                  vault_id: cloudFallbackVaultId,
                  enabled_for_chat: true,
                  enabled_for_recommendations: true,
                  priority: 1,
                },
              ],
            };
            writeStoredWorkspaceConfig(config);
            vaultIds = [cloudFallbackVaultId];
          }
        }

        if (vaultIds.length === 0) {
          throw new Error("No active workspace available for sync");
        }

        // Subscribe to all accessible cloud vaults (not just active vaults) so
        // realtime fanout from desktop clients in another workspace still
        // reaches this browser client. UI queries remain scoped by active vaults.
        let syncVaultIds = [...vaultIds];
        try {
          const cloudVaults = await browserInvoke<CloudVaultInfo[]>(
            "list_cloud_vaults",
            {
              force: true,
            },
          );
          const allCloudVaultIds = cloudVaults
            .map((vault) =>
              typeof vault.vault_id === "string" ? vault.vault_id.trim() : "",
            )
            .filter((vaultId) => vaultId.length > 0);
          if (allCloudVaultIds.length > 0) {
            syncVaultIds = allCloudVaultIds;
          }
        } catch (vaultErr) {
          console.warn(
            "[platform] trigger_sync list_cloud_vaults failed; using active vault subscriptions",
            vaultErr,
          );
        }

        const actorEmail = await getBrowserUserEmailLowercase();
        await syncEngine.startWithCookies(syncVaultIds, {
          activeVaultIds: vaultIds,
          force: Boolean(args?.force),
          actorEmail: actorEmail ?? undefined,
        });
      } catch (err) {
        console.warn("[platform] trigger_sync in browser:", err);
        throw err;
      }
      return undefined as T;
    }

    // ---- Keyword Triggers / Docs recommendation settings ----
    case "get_docs_base_url":
      return getStoredDocsBaseUrl() as T;

    case "set_docs_base_url": {
      const normalized = normalizeDocsBaseUrlValue(
        args?.baseUrl ?? args?.base_url,
      );
      setStoredDocsBaseUrl(normalized);
      return undefined as T;
    }

    case "get_instant_recommendations_enabled":
      return getStoredInstantKeywordRecsEnabled() as T;

    case "set_instant_recommendations_enabled": {
      const enabled = Boolean(args?.enabled);
      setStoredInstantKeywordRecsEnabled(enabled);
      return undefined as T;
    }

    case "get_keyword_triggers": {
      let vaultId: string | null = null;
      try {
        vaultId = await resolvePrimaryActiveVaultId();
      } catch {
        vaultId = null;
      }
      return readStoredKeywordTriggers(vaultId) as T;
    }

    case "create_keyword_trigger": {
      const keywords = normalizeKeywordList(args?.keywords);
      const ftsQueryRaw = args?.ftsQuery ?? args?.fts_query;
      const ftsQuery =
        typeof ftsQueryRaw === "string" ? ftsQueryRaw.trim() : "";
      if (keywords.length === 0 || !ftsQuery) {
        throw new Error("Both keywords and ftsQuery are required");
      }

      let vaultId: string | null = null;
      try {
        vaultId = await resolvePrimaryActiveVaultId();
      } catch {
        vaultId = null;
      }

      const now = Math.floor(Date.now() / 1000);
      const nextTrigger: KeywordTrigger = {
        id: createBrowserKeywordTriggerId(),
        keywords,
        fts_query: ftsQuery,
        enabled: true,
        created_at: now,
        updated_at: now,
      };

      const current = readStoredKeywordTriggers(vaultId);
      current.push(nextTrigger);
      writeStoredKeywordTriggers(vaultId, current);
      return nextTrigger as T;
    }

    case "update_keyword_trigger": {
      const id = String(args?.id ?? "").trim();
      if (!id) throw new Error("id is required");

      let vaultId: string | null = null;
      try {
        vaultId = await resolvePrimaryActiveVaultId();
      } catch {
        vaultId = null;
      }

      const payload = args ?? {};
      const hasKeywords = Object.prototype.hasOwnProperty.call(
        payload,
        "keywords",
      );
      const hasFtsCamel = Object.prototype.hasOwnProperty.call(
        payload,
        "ftsQuery",
      );
      const hasFtsSnake = Object.prototype.hasOwnProperty.call(
        payload,
        "fts_query",
      );
      const hasEnabled = Object.prototype.hasOwnProperty.call(
        payload,
        "enabled",
      );

      const current = readStoredKeywordTriggers(vaultId);
      const index = current.findIndex((trigger) => trigger.id === id);
      if (index < 0) throw new Error(`Keyword trigger not found: ${id}`);

      const existing = current[index];
      const keywords = hasKeywords
        ? normalizeKeywordList(payload.keywords)
        : existing.keywords;
      const rawFtsQuery = hasFtsCamel
        ? payload.ftsQuery
        : hasFtsSnake
          ? payload.fts_query
          : existing.fts_query;
      const ftsQuery =
        typeof rawFtsQuery === "string" ? rawFtsQuery.trim() : "";
      const enabled = hasEnabled ? Boolean(payload.enabled) : existing.enabled;

      if (keywords.length === 0 || !ftsQuery) {
        throw new Error(
          "Keyword trigger requires non-empty keywords and ftsQuery",
        );
      }

      const updated: KeywordTrigger = {
        ...existing,
        keywords,
        fts_query: ftsQuery,
        enabled,
        updated_at: Math.floor(Date.now() / 1000),
      };
      current[index] = updated;
      writeStoredKeywordTriggers(vaultId, current);
      return updated as T;
    }

    case "delete_keyword_trigger": {
      const id = String(args?.id ?? "").trim();
      if (!id) throw new Error("id is required");

      let vaultId: string | null = null;
      try {
        vaultId = await resolvePrimaryActiveVaultId();
      } catch {
        vaultId = null;
      }

      const current = readStoredKeywordTriggers(vaultId);
      const next = current.filter((trigger) => trigger.id !== id);
      if (next.length === current.length) {
        throw new Error(`Keyword trigger not found: ${id}`);
      }
      writeStoredKeywordTriggers(vaultId, next);
      return undefined as T;
    }

    case "clear_keyword_triggers": {
      let vaultId: string | null = null;
      try {
        vaultId = await resolvePrimaryActiveVaultId();
      } catch {
        vaultId = null;
      }
      writeStoredKeywordTriggers(vaultId, []);
      return undefined as T;
    }

    case "generate_trigger_suggestions": {
      try {
        const vaultId = await resolvePrimaryActiveVaultId();
        if (!vaultId) return [] as T;
        const sourceRows = await fetchVaultSourceSummaries(vaultId);
        return buildKeywordTriggerSuggestions(sourceRows) as T;
      } catch (error) {
        console.warn(
          "[platform] generate_trigger_suggestions fallback failed:",
          error,
        );
        return [] as T;
      }
    }

    // ---- Desktop-only commands → return sensible defaults ----
    case "get_audio_status":
      return { status: "stopped", device: null, is_recording: false } as T;
    case "get_vector_db_stats":
      return { total_chunks: 0, total_sources: 0 } as T;
    case "get_default_input_device":
      return "Browser (no device)" as T;
    case "get_app_version":
      return getBrowserBuildInfo().version as T;
    case "get_app_build_info":
      return getBrowserBuildInfo() as T;
    case "check_super_admin": {
      const response = await fetch("/api/admin/beta/check", {
        credentials: "include",
      });
      if (!response.ok) {
        throw new Error(`Unable to verify admin status (${response.status})`);
      }
      const data = (await response.json()) as { is_super_admin?: boolean };
      return (data.is_super_admin === true) as T;
    }
    case "get_payment_email_campaign": {
      const response = await fetch(
        buildBrowserApiUrl("/api/email/admin/payment-campaign"),
        { credentials: "include" },
      );
      if (!response.ok) {
        throw new Error(
          (await response.text().catch(() => "")) ||
            `Failed to load campaign (${response.status})`,
        );
      }
      return (await response.json()) as T;
    }
    case "save_payment_email_campaign":
    case "send_payment_email_campaign_test":
    case "launch_payment_email_campaign": {
      const endpoint =
        cmd === "save_payment_email_campaign"
          ? "/api/email/admin/payment-campaign"
          : cmd === "send_payment_email_campaign_test"
            ? "/api/email/admin/payment-campaign/test"
            : "/api/email/admin/payment-campaign/launch";
      const body =
        cmd === "send_payment_email_campaign_test"
          ? { email: args?.email, campaign: args?.campaign }
          : cmd === "launch_payment_email_campaign"
            ? {
                campaign: args?.campaign,
                selected_recipient_emails: args?.selectedRecipientEmails,
              }
            : args?.campaign;
      const response = await fetch(buildBrowserApiUrl(endpoint), {
        method:
          cmd === "save_payment_email_campaign" ? "PUT" : "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new Error(
          (await response.text().catch(() => "")) ||
            `Campaign request failed (${response.status})`,
        );
      }
      return (await response.json()) as T;
    }
    case "get_subscription_status": {
      try {
        const res = await fetch(
          buildBrowserApiUrl("/api/subscription/subscription"),
          {
            credentials: "include",
            headers: workspaceHeaders(args?.workspaceId as string | null | undefined),
          },
        );
        if (res.ok) {
          return (await res.json()) as T;
        }
        console.warn("[platform] get_subscription_status failed:", res.status);
        throw new Error(`Unable to verify subscription status (${res.status})`);
      } catch (e) {
        console.warn("[platform] get_subscription_status error:", e);
        throw e instanceof Error
          ? e
          : new Error("Unable to verify subscription status");
      }
    }
    case "open_subscription_checkout": {
      // Open the tab during the click event. Waiting for the checkout request first
      // causes browsers to classify window.open() as an unsolicited popup.
      const checkoutWindow = window.open("", "_blank");
      if (checkoutWindow) checkoutWindow.opener = null;

      try {
        const res = await fetch(
          buildBrowserApiUrl("/api/subscription/subscription/checkout"),
          {
            method: "POST",
            credentials: "include",
            headers: { ...workspaceHeaders(args?.workspaceId as string | null | undefined), "Content-Type": "application/json" },
            body: "{}",
          },
        );
        if (!res.ok) {
          const raw = await res.text().catch(() => "");
          let message = raw || `Checkout request failed (${res.status})`;
          try {
            const parsed = JSON.parse(raw) as { message?: unknown };
            if (typeof parsed.message === "string" && parsed.message.trim()) {
              message = parsed.message.trim();
            }
          } catch {
            // Keep the plain-text server response.
          }
          throw new Error(message);
        }
        const body = (await res.json()) as { checkout_url?: string };
        if (!body.checkout_url) throw new Error("No checkout URL returned");

        if (checkoutWindow) {
          checkoutWindow.location.replace(body.checkout_url);
        } else {
          window.location.assign(body.checkout_url);
        }
        return undefined as T;
      } catch (error) {
        checkoutWindow?.close();
        throw error;
      }
    }
    case "open_customer_portal": {
      const res = await fetch(
        buildBrowserApiUrl("/api/subscription/subscription/portal"),
        {
          method: "POST",
          credentials: "include",
          headers: { ...workspaceHeaders(args?.workspaceId as string | null | undefined), "Content-Type": "application/json" },
          body: "{}",
        },
      );
      if (!res.ok) {
        const msg = await res.text().catch(() => "Unknown error");
        throw new Error(`Failed to open billing portal: ${msg}`);
      }
      const body = (await res.json()) as { portal_url?: string };
      if (!body.portal_url) throw new Error("No portal URL returned");
      window.open(body.portal_url, "_blank", "noopener,noreferrer");
      return undefined as T;
    }
    case "get_system_prompt":
    case "get_default_system_prompt":
      return "" as T;
    case "get_doc_chat_threads":
      return readLocalDocChatThreads()
        .slice()
        .sort((a, b) => b.updated_at - a.updated_at) as T;
    case "get_doc_chat_thread": {
      const threadId = Number(args?.threadId);
      if (!Number.isFinite(threadId)) return null as T;
      const thread = readLocalDocChatThreads().find(
        (entry) => entry.id === threadId,
      );
      return (thread ?? null) as T;
    }
    case "create_doc_chat_thread": {
      const title =
        String(args?.title ?? "New conversation").trim() || "New conversation";
      const now = Math.floor(Date.now() / 1000);
      const nextId = getNextLocalDocChatId();
      const vaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      if (!vaultId) throw new Error("No active workspace");
      const threads = readLocalDocChatThreads();
      threads.push({
        id: nextId,
        vault_id: vaultId,
        title,
        created_at: now,
        updated_at: now,
      });
      writeLocalDocChatThreads(threads);
      return nextId as T;
    }
    case "update_doc_chat_thread_title": {
      const threadId = Number(args?.threadId);
      const title = String(args?.title ?? "").trim();
      if (!Number.isFinite(threadId) || !title) return undefined as T;
      const now = Math.floor(Date.now() / 1000);
      const threads = readLocalDocChatThreads().map((thread) =>
        thread.id === threadId
          ? {
              ...thread,
              title,
              updated_at: now,
            }
          : thread,
      );
      writeLocalDocChatThreads(threads);
      return undefined as T;
    }
    case "delete_doc_chat_thread": {
      const threadId = Number(args?.threadId);
      if (!Number.isFinite(threadId)) return undefined as T;
      writeLocalDocChatThreads(
        readLocalDocChatThreads().filter((thread) => thread.id !== threadId),
      );
      writeLocalDocChatMessages(
        readLocalDocChatMessages().filter(
          (message) => message.thread_id !== threadId,
        ),
      );
      return undefined as T;
    }
    case "add_doc_chat_message": {
      const threadId = Number(args?.threadId);
      const role = args?.role === "assistant" ? "assistant" : "user";
      const content = String(args?.content ?? "");
      if (!Number.isFinite(threadId)) return undefined as T;

      const timestamp = Math.floor(Date.now() / 1000);
      const messages = readLocalDocChatMessages();
      messages.push({
        id: getNextLocalDocChatId(),
        thread_id: threadId,
        role,
        content,
        timestamp,
      });
      writeLocalDocChatMessages(messages);

      const threads = readLocalDocChatThreads().map((thread) =>
        thread.id === threadId
          ? {
              ...thread,
              updated_at: timestamp,
            }
          : thread,
      );
      writeLocalDocChatThreads(threads);
      return undefined as T;
    }
    case "get_doc_chat_messages": {
      const threadId = Number(args?.threadId);
      if (!Number.isFinite(threadId)) return [] as T;
      return readLocalDocChatMessages()
        .filter((entry) => entry.thread_id === threadId)
        .sort((a, b) => a.timestamp - b.timestamp) as T;
    }
    case "update_doc_chat_message": {
      const messageId = Number(args?.messageId);
      const content = String(args?.content ?? "");
      if (!Number.isFinite(messageId)) return undefined as T;
      const messages = readLocalDocChatMessages().map((message) =>
        message.id === messageId
          ? {
              ...message,
              content,
            }
          : message,
      );
      writeLocalDocChatMessages(messages);
      return undefined as T;
    }
    case "generate_chat_suggestions":
      return DEFAULT_WEB_CHAT_SUGGESTIONS as T;
    case "find_hunter_contacts": {
      const domain = String(args?.domain ?? "").trim();
      if (!domain) throw new Error("A company domain is required");
      const response = await fetch("/api/proxy/hunter/domain-search", {
        method: "POST",
        headers: { ...workspaceHeaders(), "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          domain,
          limit: Math.max(1, Math.min(10, Number(args?.limit) || 10)),
          department: String(args?.department ?? "").trim() || null,
          seniority: String(args?.seniority ?? "").trim() || null,
          decisionMaker: args?.decisionMaker !== false,
        }),
      });
      const responseBody = await response.text();
      let payload: Record<string, unknown> | null = null;
      try {
        payload = JSON.parse(responseBody) as Record<string, unknown>;
      } catch {
        // Some proxy-level errors are intentionally plain text. Preserve that
        // message below instead of replacing it with a JSON decoding error.
      }
      if (!response.ok) {
        const errors = Array.isArray(payload?.errors) ? payload.errors : [];
        const firstError =
          errors[0] && typeof errors[0] === "object"
            ? (errors[0] as Record<string, unknown>)
            : null;
        throw new Error(
          String(
            firstError?.details ??
              payload?.message ??
              (responseBody.trim() || "Contact search failed"),
          ),
        );
      }
      if (!payload) {
        throw new Error("Contact search returned an unreadable response");
      }
      return payload as T;
    }
    case "enhance_prospects": {
      const prospects = Array.isArray(args?.prospects)
        ? (args.prospects as Array<Record<string, unknown>>).slice(0, 25)
        : [];
      if (!prospects.length) return [] as T;

      const content = await completeChatFromProxy(
        [
          {
            role: "system",
            content: `You enrich B2B prospect records using reliable company knowledge and clues in company names, domains, industries, and existing attributes. Return only JSON in the shape {"prospects":[{"id":"input id","industry":"string or null","industry_confidence":0.0,"domain":"string or null","domain_confidence":0.0,"attributes":[{"key":"exact input key","value":"suggested value","confidence":0.0}]}]}. Return exactly one item per input id. Industry MUST be exactly one of these values or null: ${PROSPECT_INDUSTRIES.join(", ")}. Never create, combine, or reword an industry label. If an existing industry is not exactly in the allowed list, use it as context and return the closest allowed value. Return null for an existing industry that is already canonical. Suggest a canonical domain only when strongly associated with that exact company; never invent one from the name. Never replace a non-empty domain. Each input includes attributes eligible for enhancement. Suggest values only for blank attributes, use the exact input key, and omit any attribute you cannot fill reliably. Encode every attribute value as a JSON string: numbers contain only a number, percentages only the numeric percentage, booleans are "true" or "false", dates are ISO-8601, URLs are canonical HTTPS URLs, and lists are concise comma-separated values. Omit an attribute rather than returning a null value. Keep descriptions factual and under 300 characters. Never overwrite non-empty values or invent facts. Confidence must be between 0 and 1.`,
          },
          {
            role: "user",
            content: `Enhance these prospect records:\n${JSON.stringify(prospects)}`,
          },
        ],
        {
          endpoint: "/api/proxy/groq/chat",
          model: GROQ_QUALITY_MODEL_ID,
          responseFormat: "json_object",
        },
      );
      const parsed = parseJsonObjectFromModelResponse(content) as {
        prospects?: unknown;
      };
      const normalized = (Array.isArray(parsed.prospects)
        ? parsed.prospects
        : []
      ).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const suggestion = value as Record<string, unknown>;
        if (suggestion.id === null || suggestion.id === undefined) return [];
        const input = prospects.find(
          (prospect) => String(prospect.id) === String(suggestion.id),
        );
        const inputAttributes = Array.isArray(input?.attributes)
          ? (input.attributes as Array<Record<string, unknown>>)
          : [];
        const blankAttributesByKey = new Map(
          inputAttributes
            .filter((attribute) => !String(attribute.value ?? "").trim())
            .map((attribute) => [
              String(attribute.key ?? "").trim().toLowerCase(),
              String(attribute.key ?? "").trim(),
            ]),
        );
        const seenAttributeKeys = new Set<string>();
        const attributes = (Array.isArray(suggestion.attributes)
          ? suggestion.attributes
          : []
        ).flatMap((candidate) => {
          if (!candidate || typeof candidate !== "object") return [];
          const attribute = candidate as Record<string, unknown>;
          const normalizedKey = String(attribute.key ?? "")
            .trim()
            .toLowerCase();
          const key = blankAttributesByKey.get(normalizedKey);
          const attributeValue = String(attribute.value ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 1_000);
          if (!key || !attributeValue || seenAttributeKeys.has(normalizedKey)) {
            return [];
          }
          seenAttributeKeys.add(normalizedKey);
          return [
            {
              key,
              value: attributeValue,
              confidence: Math.max(
                0,
                Math.min(1, Number(attribute.confidence) || 0),
              ),
            },
          ];
        });
        return [
          {
            ...suggestion,
            id: String(suggestion.id),
            industry: normalizeProspectIndustry(
              typeof suggestion.industry === "string"
                ? suggestion.industry
                : null,
            ),
            attributes,
          },
        ];
      });
      return normalized as T;
    }
    case "discover_prospects": {
      const prompt = String(args?.prompt ?? "").trim();
      const progressId = String(args?.progressId ?? "").trim();
      if (!prompt) throw new Error("A prospecting prompt is required");
      if (prompt.length > 1_200) {
        throw new Error("Keep the prospecting prompt under 1,200 characters");
      }
      const existingNames = Array.isArray(args?.existingNames)
        ? (args.existingNames as unknown[])
            .map((value) => String(value).trim())
            .filter(Boolean)
            .slice(0, 500)
        : [];
      const existingDomains = Array.isArray(args?.existingDomains)
        ? (args.existingDomains as unknown[])
            .map((value) => normalizeProspectDomain(String(value)))
            .filter(Boolean)
            .slice(0, 500)
        : [];
      const allowedIndustries = [...PROSPECT_INDUSTRIES, null];
      const response = await fetch("/api/proxy/openai/responses", {
        method: "POST",
        headers: { ...workspaceHeaders(), "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          model: "gpt-5.5",
          instructions: `You are a precise B2B prospect researcher. Find up to 8 companies that strongly match the user's ideal-customer prompt.\n\nResearch process:\n1. Break the prompt into no more than 3 focused web searches.\n2. Verify each company and its canonical domain using current, reliable sources. Prefer the company website and high-quality independent sources.\n3. Return fewer companies when the evidence is weak. Quality beats quantity.\n\nRules:\n- Exclude every supplied existing company and domain.\n- Do not include directories, news publications, consulting lists, subsidiaries that are not independently buyable accounts, or a company whose canonical domain cannot be verified.\n- The reason must be one concise, evidence-based sentence explaining why the company matches the prompt.\n- fit_score measures fit to the user's prompt, not company size or fame.\n- confidence measures confidence that the company identity, domain, and stated fit are correct.\n- Every candidate needs at least one directly relevant HTTPS source URL.\n- Industry must be null or exactly one of: ${PROSPECT_INDUSTRIES.join(", ")}.\n- Never pad the list to reach 8.`,
          input: JSON.stringify({
            ideal_customer_prompt: prompt,
            exclude_company_names: existingNames,
            exclude_domains: existingDomains,
            today: new Date().toISOString().slice(0, 10),
          }),
          tools: [{ type: "web_search", search_context_size: "medium" }],
          include: ["web_search_call.action.sources"],
          tool_choice: "required",
          max_tool_calls: 4,
          reasoning: { effort: "low" },
          text: {
            format: {
              type: "json_schema",
              name: "prospect_discovery",
              strict: true,
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  prospects: {
                    type: "array",
                    maxItems: 8,
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        name: { type: "string" },
                        domain: { type: "string" },
                        industry: { enum: allowedIndustries },
                        fit_score: {
                          type: "integer",
                          minimum: 0,
                          maximum: 100,
                        },
                        confidence: {
                          type: "number",
                          minimum: 0,
                          maximum: 1,
                        },
                        reason: { type: "string" },
                        sources: {
                          type: "array",
                          minItems: 1,
                          maxItems: 3,
                          items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                              title: { type: "string" },
                              url: { type: "string" },
                            },
                            required: ["title", "url"],
                          },
                        },
                      },
                      required: [
                        "name",
                        "domain",
                        "industry",
                        "fit_score",
                        "confidence",
                        "reason",
                        "sources",
                      ],
                    },
                  },
                },
                required: ["prospects"],
              },
            },
          },
          store: false,
          stream: true,
        }),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `Prospect research failed (${response.status})${body ? `: ${body}` : ""}`,
        );
      }
      const responsePayload = await readProspectResponsesStream(
        response,
        progressId,
      );
      const outputText = responseOutputText(responsePayload);
      if (!outputText) throw new Error("Prospect research returned no results");
      const researchedUrls = responseWebSearchUrls(responsePayload);
      const parsed = JSON.parse(outputText) as { prospects?: unknown };
      const seenNames = new Set(existingNames.map((value) => value.toLowerCase()));
      const seenDomains = new Set(existingDomains);
      const candidates = (Array.isArray(parsed.prospects)
        ? parsed.prospects
        : []
      ).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const candidate = value as Record<string, unknown>;
        const name = String(candidate.name ?? "").trim();
        const nameKey = name.toLowerCase();
        const domain = normalizeProspectDomain(String(candidate.domain ?? ""));
        const reason = String(candidate.reason ?? "").trim();
        const sources = (Array.isArray(candidate.sources)
          ? candidate.sources
          : []
        )
          .flatMap((source) => {
            if (!source || typeof source !== "object") return [];
            const item = source as Record<string, unknown>;
            const url = String(item.url ?? "").trim();
            if (
              !url.startsWith("https://") ||
              (researchedUrls.size > 0 &&
                !researchedUrls.has(url.replace(/\/$/, "")))
            )
              return [];
            return [{ title: String(item.title ?? "Source").trim() || "Source", url }];
          })
          .slice(0, 3);
        if (
          !name ||
          !domain ||
          !reason ||
          !sources.length ||
          (Number(candidate.confidence) || 0) < 0.7 ||
          seenNames.has(nameKey) ||
          seenDomains.has(domain)
        )
          return [];
        seenNames.add(nameKey);
        seenDomains.add(domain);
        return [
          {
            name,
            domain,
            industry: normalizeProspectIndustry(
              typeof candidate.industry === "string"
                ? candidate.industry
                : null,
            ),
            fit_score: Math.max(
              0,
              Math.min(100, Math.round(Number(candidate.fit_score) || 0)),
            ),
            confidence: Math.max(
              0,
              Math.min(1, Number(candidate.confidence) || 0),
            ),
            reason,
            sources,
          },
        ];
      });
      return candidates.slice(0, 8) as T;
    }
    case "generate_chat_title": {
      const userMessage = String(args?.userMessage ?? "").trim();
      const assistantResponse = String(args?.assistantResponse ?? "").trim();
      if (!userMessage) return "New conversation" as T;
      try {
        const title = await completeChatFromProxy([
          {
            role: "system",
            content:
              "You write short chat thread titles. Return only the title, max 6 words, no quotes, no punctuation at the end.",
          },
          {
            role: "user",
            content: `User message: ${userMessage}\nAssistant response: ${assistantResponse}`,
          },
        ]);
        const compact = title.replace(/[\r\n]+/g, " ").trim();
        return (compact || "New conversation") as T;
      } catch {
        return "New conversation" as T;
      }
    }
    case "doc_chat": {
      const events = browserChatStreamEvents(args?.streamId);
      const message = String(args?.message ?? "").trim();
      if (!message) {
        emitBrowserEvent(events.error, "Message cannot be empty");
        if (events.scoped) throw new Error("Message cannot be empty");
        return "" as T;
      }
      const history = Array.isArray(args?.history)
        ? (args?.history as unknown[])
            .map((item) => normalizeChatHistoryEntry(item))
            .filter((item): item is BrowserChatMessage => item !== null)
        : [];
      const viewContext = String(args?.viewContext ?? "").trim();
      const messageWithContext = viewContext
        ? `${message}\n\nCurrent View Context:\n${viewContext}`
        : message;

      // RAG: retrieve relevant documentation chunks via vector search
      let docContext = "";
      let sourcesFooter = "";
      try {
        const vaultId = await resolvePrimaryActiveVaultId();
        if (vaultId) {
          const [embedding] = await generateEmbeddings([messageWithContext]);
          if (embedding && embedding.length > 0) {
            const res = await fetch(
              `/api/sync/vault/${encodeURIComponent(vaultId)}/search`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "include",
                body: JSON.stringify({ embedding, limit: 5 }),
              },
            );
            if (res.ok) {
              const payload = (await res.json()) as {
                results?: Array<Record<string, unknown>>;
              };
              const results = payload.results ?? [];
              if (results.length > 0) {
                const chunks = results
                  .filter((r) => Number(r.score ?? 0) > 0.12)
                  .slice(0, 5);
                if (chunks.length > 0) {
                  docContext =
                    "**Relevant Documentation:**\n" +
                    chunks
                      .map(
                        (r, i) =>
                          `${i + 1}. **${r.title ?? ""}** - ${r.heading ?? ""}\n${String(r.content ?? "").slice(0, 400)}`,
                      )
                      .join("\n\n");
                  // Build sources footer
                  const seen = new Set<string>();
                  const sourceLinks: string[] = [];
                  for (const r of chunks) {
                    const url = String(r.url ?? r.source_url ?? "").trim();
                    const title = String(r.title ?? "").trim();
                    const heading = String(r.heading ?? "").trim();
                    const key = url || `${title}:${heading}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    const displayName = heading
                      ? `${title} › ${heading}`
                      : title;
                    if (url) {
                      sourceLinks.push(`- [${displayName}](${url})`);
                    } else {
                      sourceLinks.push(`- ${displayName}`);
                    }
                  }
                  if (sourceLinks.length > 0) {
                    sourcesFooter = `\n\n**Sources:**\n${sourceLinks.join("\n")}`;
                  }
                }
              }
            }
          }
        }
      } catch (e) {
        console.warn(
          "[platform] doc_chat RAG retrieval failed, proceeding without context",
          e,
        );
      }

      const systemParts = [
        "You are Ida, a documentation assistant. Answer using indexed documentation context when present. Be concise and factual. If uncertain, say so.",
        'In standard chat mode, do NOT include a "Sources:" section — the system appends sources automatically.',
      ];
      if (docContext) {
        systemParts.push(docContext);
      }

      const response = await streamChatCompletionFromProxy(
        [
          { role: "system", content: systemParts.join("\n\n") },
          ...history,
          { role: "user", content: messageWithContext },
        ],
        events,
        sourcesFooter,
      );
      return response as T;
    }
    case "agent_chat": {
      const events = browserChatStreamEvents(args?.streamId);
      const message = String(args?.message ?? "").trim();
      if (!message) {
        emitBrowserEvent(events.error, "Message cannot be empty");
        if (events.scoped) throw new Error("Message cannot be empty");
        return "" as T;
      }
      const history = Array.isArray(args?.history)
        ? (args?.history as unknown[])
            .map((item) => normalizeChatHistoryEntry(item))
            .filter((item): item is BrowserChatMessage => item !== null)
        : [];
      let viewContext = String(args?.viewContext ?? "").trim();
      const sessionId = extractSessionIdFromViewContext(viewContext);
      if (sessionId) {
        try {
          const localdb = await import("./sqlitedb");
          const transcriptions = await localdb.getAllByIndex(
            localdb.STORE_TRANSCRIPTIONS,
            "by_session_id",
            sessionId,
          );
          transcriptions.sort((a, b) => a.timestamp - b.timestamp);
          if (transcriptions.length > 0) {
            viewContext +=
              `\n\n### Session Transcript (${transcriptions.length} segments)\n` +
              formatTranscriptForContext(transcriptions);
          }
        } catch (error) {
          console.warn(
            "[platform] agent_chat session transcript enrichment failed",
            error,
          );
        }
      }
      const accountId = args?.accountId == null ? extractAccountIdFromViewContext(viewContext) : String(args.accountId);
      const vaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      const toolEvent = events.chunk.replace("chat-stream-chunk", "agent-tool-status");
      try {
        const response = await streamBrowserAgent({
          vaultId, accountId,
          messages: [
            ...history.slice(-20),
            { role: "user", content: viewContext ? `${message}\n\nCurrent View Context:\n${viewContext}` : message },
          ],
          onChunk: (chunk) => emitBrowserEvent(events.chunk, chunk),
          onStatus: (name, phase) => emitBrowserEvent(toolEvent, { type: "tool_status", tool_name: name, tool_kind: "internal", phase }),
          onReferences: (references) => emitBrowserEvent(toolEvent, { type: "research_references", references }),
          searchAccounts: async (query) => {
            const accounts = await browserInvoke<Account[]>("get_all_accounts", {});
            const needle = query.trim().toLowerCase();
            const hits = accounts.filter((a) => a.vault_id === vaultId && [a.name, a.domain].some((s) => s?.toLowerCase().includes(needle)));
            return { total: hits.length, accounts: hits.slice(0, 30).map(({ id, name, domain }) => ({ id, name, domain })) };
          },
          searchTranscripts: async (identifier, query) => {
            const account = await getLocalAccountByIdOrSlug(identifier, vaultId, vaultId ? [vaultId] : []);
            if (!account || account.vault_id !== vaultId) throw new Error("Account not found in this workspace");
            const localdb = await import("./sqlitedb");
            const meetings = await browserInvoke<Parameters<typeof buildAccountTranscriptContext>[1]>("get_account_sessions", { accountId: account.id });
            return buildAccountTranscriptContext(account.id, meetings, (id) =>
              localdb.getAllByIndex(localdb.STORE_TRANSCRIPTIONS, "by_session_id", id), query);
          },
        });
        emitBrowserEvent(events.done);
        return response as T;
      } catch (error) {
        emitBrowserEvent(events.error, error instanceof Error ? error.message : "Agent chat failed");
        throw error;
      }
    }
    case "send_account_chat_message": {
      const message = String(args?.message ?? "").trim();
      if (!message) {
        emitBrowserEvent(
          "account-chat-stream-error",
          "Message cannot be empty",
        );
        return "" as T;
      }

      const accountContext = String(args?.accountContext ?? "").trim();
      const history = Array.isArray(args?.conversationHistory)
        ? (args?.conversationHistory as unknown[])
            .map((item) => normalizeChatHistoryEntry(item))
            .filter((item): item is BrowserChatMessage => item !== null)
        : [];

      const response = await streamChatCompletionFromProxy(
        [
          {
            role: "system",
            content:
              "You are Ida, helping with account-level analysis. Use the provided account context to answer clearly and suggest concrete next actions.",
          },
          ...history,
          {
            role: "user",
            content: `Account context:\n${accountContext || "(none provided)"}\n\nQuestion:\n${message}`,
          },
        ],
        {
          chunk: "account-chat-stream-chunk",
          done: "account-chat-stream-done",
          error: "account-chat-stream-error",
        },
      );
      return response as T;
    }
    case "get_account_tasks": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId ?? "");
      const acct = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!acct) return [] as T;
      const tasks = await localdb.getAllByIndex(
        localdb.STORE_ACCOUNT_TASKS,
        "by_account_id",
        acct.id,
      );
      return tasks.map((t) => ({
        id: t.id,
        account_id: t.account_id,
        title: t.title,
        details: t.details,
        due_date: t.due_date,
        status: t.status,
        completed: !!t.completed,
        assignees: t.assignees ?? [],
        created_at: t.created_at,
        updated_at: t.updated_at,
      })) as T;
    }

    case "get_all_account_tasks": {
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) {
        return [] as T;
      }

      try {
        const localdb = await import("./sqlitedb");
        const allTasks = await localdb.getAll(localdb.STORE_ACCOUNT_TASKS);
        const allAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
        const activeVaultSet = new Set(activeVaultIds);
        const activeAccounts = allAccounts.filter(
          (account) =>
            typeof account.vault_id === "string" &&
            activeVaultSet.has(account.vault_id),
        );
        const activeAccountIds = new Set(
          activeAccounts.map((account) => account.id),
        );
        const accountMap = new Map(activeAccounts.map((a) => [a.id, a.name]));

        return allTasks
          .filter((task) => {
            if (task.vault_id) return activeVaultSet.has(task.vault_id);
            // Legacy linked rows can be scoped through their parent account.
            // Legacy inbox rows are hidden fail-closed because they have no
            // trustworthy workspace identity.
            return Boolean(task.account_id && activeAccountIds.has(task.account_id));
          })
          .map((t) => ({
            id: t.id,
            account_id:
              t.account_id && String(t.account_id).trim().length > 0
                ? t.account_id
                : null,
            title: t.title,
            details: t.details,
            due_date: t.due_date,
            status: t.status,
            completed: !!t.completed,
            assignees: t.assignees ?? [],
            created_at: t.created_at,
            updated_at: t.updated_at,
            account_name:
              t.account_id && String(t.account_id).trim().length > 0
                ? (accountMap.get(t.account_id) ?? "Unknown account")
                : "No account",
          })) as T;
      } catch (error) {
        console.warn(
          "[platform] get_all_account_tasks local SQLite read failed; returning empty list",
          error,
        );
        return [] as T;
      }
    }

    case "get_tasks_page": {
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) {
        return { tasks: [], total_count: 0, has_more: false } as T;
      }

      try {
        const localdb = await import("./sqlitedb");
        await localdb.ensureReady();
        const [allTasks, allAccounts] = await Promise.all([
          localdb.getAll(localdb.STORE_ACCOUNT_TASKS),
          localdb.getAll(localdb.STORE_ACCOUNTS),
        ]);

        const activeVaultSet = new Set(activeVaultIds);
        const activeAccounts = allAccounts.filter(
          (a) =>
            typeof a.vault_id === "string" && activeVaultSet.has(a.vault_id),
        );
        const activeAccountIds = new Set(activeAccounts.map((a) => a.id));
        const accountMap = new Map(activeAccounts.map((a) => [a.id, a.name]));

        const limit = Math.max(
          1,
          Math.min(Number(args?.limit ?? args?.limit) || 100, 500),
        );
        const offset = Math.max(0, Number(args?.offset ?? 0));
        const searchQuery = (args?.searchQuery ??
          args?.search_query ??
          "") as string;
        const filterOption = (args?.filterOption ??
          args?.filter_option ??
          null) as string | null;
        const sortOption = (args?.sortOption ??
          args?.sort_option ??
          "due-asc") as string;

        // Filter by vault membership
        let filtered = allTasks.filter((task) => {
          if (task.vault_id) return activeVaultSet.has(task.vault_id);
          return Boolean(task.account_id && activeAccountIds.has(task.account_id));
        });

        // Apply filter option
        if (filterOption) {
          const todayStr = new Date().toISOString().slice(0, 10);
          const isOpen = (t: (typeof filtered)[0]) =>
            !t.completed && t.status !== "done" && t.status !== "canceled";
          switch (filterOption) {
            case "open":
              filtered = filtered.filter(isOpen);
              break;
            case "completed":
              filtered = filtered.filter((t) => !isOpen(t));
              break;
            case "due-today":
              filtered = filtered.filter(
                (t) => isOpen(t) && t.due_date === todayStr,
              );
              break;
            case "overdue":
              filtered = filtered.filter(
                (t) => isOpen(t) && t.due_date && t.due_date < todayStr,
              );
              break;
            case "has-due-date":
              filtered = filtered.filter(
                (t) => t.due_date && String(t.due_date).trim().length > 0,
              );
              break;
            case "has-details":
              filtered = filtered.filter(
                (t) => t.details && String(t.details).trim().length > 0,
              );
              break;
            default:
              if (filterOption.startsWith("account-")) {
                const accId = filterOption.replace("account-", "");
                filtered = filtered.filter(
                  (t) => String(t.account_id) === accId,
                );
              }
              break;
          }
        }

        // Apply search — split into terms so "auth 4410" matches "authentication flow (#4410)"
        const searchTerms = searchQuery
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
        if (searchTerms.length > 0) {
          filtered = filtered.filter((t) => {
            const title = String(t.title ?? "").toLowerCase();
            const details = String(t.details ?? "").toLowerCase();
            const accName = (
              t.account_id ? (accountMap.get(t.account_id) ?? "") : ""
            ).toLowerCase();
            const combined = `${title} ${details} ${accName}`;
            return searchTerms.every((term) => combined.includes(term));
          });
        }

        const compareCustom = compareTasksInCustomOrder(
          (args?.customOrder ?? args?.custom_order ?? []) as string[],
        );

        // Sort
        const cmp = (
          a: (typeof filtered)[0],
          b: (typeof filtered)[0],
        ): number => {
          const createdDesc = (b.created_at ?? 0) - (a.created_at ?? 0);

          switch (sortOption) {
            case "custom":
              return compareCustom(a, b);
            case "updated-desc":
              return (b.updated_at ?? 0) - (a.updated_at ?? 0);
            case "updated-asc":
              return (a.updated_at ?? 0) - (b.updated_at ?? 0);
            case "due-desc": {
              const aD = a.due_date || "0000-00-00";
              const bD = b.due_date || "0000-00-00";
              if (aD !== bD) return bD.localeCompare(aD);
              return createdDesc;
            }
            case "title-asc":
              return (
                String(a.title ?? "").localeCompare(String(b.title ?? "")) ||
                createdDesc
              );
            case "title-desc":
              return (
                String(b.title ?? "").localeCompare(String(a.title ?? "")) ||
                createdDesc
              );
            default: {
              // due-asc
              const compA = a.completed ? 1 : 0;
              const compB = b.completed ? 1 : 0;
              if (compA !== compB) return compA - compB;
              const aD = a.due_date || "9999-12-31";
              const bD = b.due_date || "9999-12-31";
              if (aD !== bD) return aD.localeCompare(bD);
              return createdDesc;
            }
          }
        };
        filtered.sort(cmp);

        const totalCount = filtered.length;
        const paged = filtered.slice(offset, offset + limit);
        const hasMore = offset + paged.length < totalCount;

        const tasks = paged.map((t) => ({
          id: t.id,
          account_id:
            t.account_id && String(t.account_id).trim().length > 0
              ? t.account_id
              : null,
          title: t.title,
          details: t.details,
          due_date: t.due_date,
          status: t.status,
          completed: !!t.completed,
          assignees: t.assignees ?? [],
          created_at: t.created_at,
          updated_at: t.updated_at,
          account_name:
            t.account_id && String(t.account_id).trim().length > 0
              ? (accountMap.get(t.account_id) ?? "Unknown account")
              : "No account",
        }));

        return { tasks, total_count: totalCount, has_more: hasMore } as T;
      } catch (error) {
        console.warn(
          "[platform] get_tasks_page local SQLite read failed",
          error,
        );
        return { tasks: [], total_count: 0, has_more: false } as T;
      }
    }

    case "get_account_stage_transitions": {
      const localdb = await import("./sqlitedb");
      const accountIdArg = args?.accountId;
      const rows =
        typeof accountIdArg === "string" && accountIdArg.trim().length > 0
          ? await (async () => {
              const acct = await getLocalAccountByIdOrSlug(accountIdArg);
              if (!acct) return [];
              return localdb.getAllByIndex(
                localdb.STORE_ACCOUNT_STAGE_TRANSITIONS,
                "by_account_id",
                acct.id,
              );
            })()
          : await localdb.getAll(localdb.STORE_ACCOUNT_STAGE_TRANSITIONS);
      return rows
        .slice()
        .sort((a, b) => b.transitioned_at - a.transitioned_at) as T;
    }

    case "get_account_updates": {
      const vaultId = encodeURIComponent(String(args?.vaultId ?? ""));
      const accountId = encodeURIComponent(String(args?.accountId ?? ""));
      const response = await fetch(`/api/sync/vault/${vaultId}/accounts/${accountId}/updates`, {
        credentials: "include",
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`Account update history request failed (${response.status})`);
      return parseJsonApiResponse<T>(response, "Account update history API");
    }

    case "get_account_comments": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      if (!accountIdOrSlug) return [] as T;

      const acct = await getLocalAccountByIdOrSlug(accountIdOrSlug);

      // Handle mixed identifier namespaces (local id / slug / legacy raw ids)
      // by reading comments from all plausible keys, then de-duping by comment id.
      const candidateAccountKeys = new Set<string>([accountIdOrSlug]);
      if (acct?.id) candidateAccountKeys.add(acct.id);
      if (acct?.slug) candidateAccountKeys.add(acct.slug);

      const allComments: import("./sqlitedb").LocalAccountComment[] = [];
      for (const key of candidateAccountKeys) {
        const commentsForKey = await localdb.getAllByIndex(
          localdb.STORE_ACCOUNT_COMMENTS,
          "by_account_id",
          key,
        );
        allComments.push(...commentsForKey);
      }

      const dedupedComments = Array.from(
        new Map(allComments.map((comment) => [comment.id, comment])).values(),
      );

      const comments = dedupedComments;
      return comments.map((c) => ({
        id: c.id,
        account_id: c.account_id,
        parent_id: c.parent_id,
        author_email: c.author_email,
        content: c.content,
        created_at: c.created_at,
        updated_at: c.updated_at,
      })) as T;
    }

    case "get_recent_account_comments": {
      const localdb = await import("./sqlitedb");
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) return [] as T;

      const activeVaultSet = new Set(activeVaultIds);
      const accounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
      const activeAccountIds = new Set(
        accounts
          .filter(
            (account) =>
              typeof account.vault_id === "string" &&
              activeVaultSet.has(account.vault_id),
          )
          .map((account) => account.id),
      );
      if (activeAccountIds.size === 0) return [] as T;

      const limit = normalizeActivityQueryLimit(args?.limit);
      const comments = await localdb.getAll(localdb.STORE_ACCOUNT_COMMENTS);
      return comments
        .filter((comment) => activeAccountIds.has(comment.account_id))
        .sort((a, b) => {
          const bChangedAt = Math.max(b.created_at ?? 0, b.updated_at ?? 0);
          const aChangedAt = Math.max(a.created_at ?? 0, a.updated_at ?? 0);
          return bChangedAt - aChangedAt;
        })
        .slice(0, limit)
        .map((comment) => ({
          id: comment.id,
          account_id: comment.account_id,
          parent_id: comment.parent_id,
          author_email: comment.author_email,
          content: comment.content,
          created_at: comment.created_at,
          updated_at: comment.updated_at,
        })) as T;
    }

    case "get_account_pinned_resources": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      const acct = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!acct) return [] as T;

      const candidateAccountKeys = new Set<string>([accountIdOrSlug]);
      if (acct.id) candidateAccountKeys.add(acct.id);
      if (acct.slug) candidateAccountKeys.add(acct.slug);

      const allPins: import("./sqlitedb").LocalPinnedResource[] = [];
      for (const key of candidateAccountKeys) {
        const pinsForKey = await localdb.getAllByIndex(
          localdb.STORE_PINNED_RESOURCES,
          "by_account_id",
          key,
        );
        allPins.push(...pinsForKey);
      }

      const pins = Array.from(
        new Map(allPins.map((pin) => [pin.id, pin])).values(),
      );
      const sessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const sessionMap = new Map(sessions.map((s) => [s.id, s]));
      return pins.map((p) => {
        const session = p.session_id ? sessionMap.get(p.session_id) : null;
        return {
          id: p.id,
          resource_type: p.resource_type,
          title: p.title,
          content: p.content,
          url: p.url,
          timestamp: p.timestamp,
          session_id: p.session_id
            ? parseInt(p.session_id, 10) || p.session_id
            : null,
          session_title: session?.title ?? null,
          calendar_event_summary: session?.calendar_event_summary ?? null,
          session_created_at: session?.created_at ?? 0,
        };
      }) as T;
    }

    case "get_recent_account_pinned_resources": {
      const localdb = await import("./sqlitedb");
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) return [] as T;

      const activeVaultSet = new Set(activeVaultIds);
      const accounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
      const activeAccountIds = new Set(
        accounts
          .filter(
            (account) =>
              typeof account.vault_id === "string" &&
              activeVaultSet.has(account.vault_id),
          )
          .map((account) => account.id),
      );
      if (activeAccountIds.size === 0) return [] as T;

      const sessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const sessionMap = new Map(
        sessions.map((session) => [session.id, session]),
      );
      const activeSessionIds = new Set(
        sessions
          .filter(
            (session) =>
              typeof session.account_id === "string" &&
              activeAccountIds.has(session.account_id),
          )
          .map((session) => session.id),
      );
      const limit = normalizeActivityQueryLimit(args?.limit);
      const pins = await localdb.getAll(localdb.STORE_PINNED_RESOURCES);

      return pins
        .filter((pin) => {
          if (pin.session_id) {
            return activeSessionIds.has(pin.session_id);
          }
          return (
            Boolean(pin.account_id) &&
            activeAccountIds.has(String(pin.account_id))
          );
        })
        .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))
        .slice(0, limit)
        .map((pin) => {
          const session = pin.session_id
            ? sessionMap.get(pin.session_id)
            : null;
          return {
            id: pin.id,
            resource_type: pin.resource_type,
            title: pin.title,
            content: pin.content,
            url: pin.url,
            timestamp: pin.timestamp,
            session_id: pin.session_id ?? null,
            session_title: session?.title ?? null,
            calendar_event_summary: session?.calendar_event_summary ?? null,
            session_created_at: session?.created_at ?? pin.timestamp,
          };
        }) as T;
    }

    case "get_account_session_notes": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      const activeVaultId = getPrimaryActiveVaultIdFromWorkspaceConfig();
      const account = await getLocalAccountByIdOrSlug(
        accountIdOrSlug,
        activeVaultId,
      );
      if (!account) return [] as T;

      const sessions = (
        await localdb.getAllByIndex(
          localdb.STORE_SESSIONS,
          "by_account_id",
          account.id,
        )
      ).filter((session) => session.vault_id === activeVaultId);
      const sessionById = new Map(
        sessions.map((session) => [session.id, session]),
      );
      const notes = await localdb.getAll(localdb.STORE_SESSION_NOTES);

      // Match desktop behavior: expose the best available note per session,
      // ordered by the session date rather than the note update date.
      const bestNoteBySession = new Map<string, (typeof notes)[number]>();
      for (const note of notes) {
        const sessionId = String(note.session_id ?? "");
        if (!sessionById.has(sessionId)) continue;
        const existing = bestNoteBySession.get(sessionId);
        if (
          !existing ||
          note.content.length > existing.content.length ||
          (note.content.length === existing.content.length &&
            note.updated_at > existing.updated_at)
        ) {
          bestNoteBySession.set(sessionId, note);
        }
      }

      return Array.from(bestNoteBySession.entries())
        .map(([sessionId, note]) => {
          const session = sessionById.get(sessionId)!;
          return {
            note_id: note.id,
            session_id: session.id,
            session_title: session.title,
            session_created_at: session.created_at,
            calendar_event_summary: session.calendar_event_summary,
            note_content: note.content,
            note_updated_at: note.updated_at,
          };
        })
        .sort((a, b) => b.session_created_at - a.session_created_at) as T;
    }
    case "get_account_parent":
      return null as T;
    case "get_parent_account_members":
      return [] as T;
    case "get_vault_user_name_mutation_statuses":
      return [] as T;
    case "update_vault_user_name_local_first": {
      const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
      const email = String(args?.email ?? "")
        .trim()
        .toLowerCase();
      const name = String(args?.name ?? "").trim();
      if (!vaultId || !email || !name) {
        throw new Error("vaultId, email, and name are required");
      }

      const message = await updateBrowserVaultUserName(vaultId, email, name);
      await emit("vault-users-updated", vaultId);
      await emit("vault-user-name-mutations-updated", { vault_id: vaultId });
      return {
        status: "sent",
        message,
      } as T;
    }
    case "retry_vault_user_name_update":
      throw new Error(
        "Retrying queued member renames is only available in the desktop app.",
      );

    // ── People commands (web parity) ──────────────────────────────────────
    case "get_account_people": {
      const localdb = await import("./sqlitedb");
      const vaultId = String(args?.vaultId ?? "").trim();
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      if (!vaultId || !accountIdOrSlug) return [] as T;
      try {
        const account = await getLocalAccountByIdOrSlug(
          accountIdOrSlug,
          vaultId,
        );
        const canUseRawAccountId =
          /^-?\d+$/.test(accountIdOrSlug) ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            accountIdOrSlug,
          );
        if (!account && !canUseRawAccountId) {
          return [] as T;
        }
        const canonicalAccountId = account?.id ?? accountIdOrSlug;
        const indexedRows = await localdb.getAllByIndex(
          localdb.STORE_ACCOUNT_PEOPLE,
          "by_account_id",
          canonicalAccountId,
        );

        const filtered = indexedRows.filter(
          (ap) => ap.vault_id === vaultId && !ap.deleted,
        );
        const allPeople = await localdb.getAll(localdb.STORE_PEOPLE);
        const repairedLinks = new Map<string, (typeof filtered)[number]>();
        for (const link of filtered) {
          const linkedPerson = await localdb.getById(
            localdb.STORE_PEOPLE,
            link.person_id,
          );
          const fallbackEmail = extractCanonicalEmailFromStablePersonId(
            link.person_id,
            vaultId,
          );
          const canonicalEmail =
            String(linkedPerson?.canonical_email ?? "")
              .trim()
              .toLowerCase() ||
            fallbackEmail ||
            "";
          const canonicalPerson = canonicalEmail
            ? selectCanonicalPersonRecord(allPeople, vaultId, canonicalEmail)
            : null;
          if (canonicalPerson && canonicalPerson.id !== link.person_id) {
            const canonicalLink = filtered.find(
              (row) =>
                row.id !== link.id &&
                row.vault_id === link.vault_id &&
                row.account_id === link.account_id &&
                row.person_id === canonicalPerson.id &&
                !row.deleted,
            );
            if (canonicalLink) {
              const merged = {
                ...canonicalLink,
                override_role:
                  canonicalLink.override_role ?? link.override_role ?? null,
                updated_at: Math.max(
                  Number(canonicalLink.updated_at ?? 0),
                  Number(link.updated_at ?? 0),
                ),
                deleted: 0,
              };
              await localdb.put(localdb.STORE_ACCOUNT_PEOPLE, merged);
              await localdb.put(localdb.STORE_ACCOUNT_PEOPLE, {
                ...link,
                deleted: 1,
                updated_at: merged.updated_at,
              });
              repairedLinks.set(merged.id, merged);
              continue;
            }
            const repaired = { ...link, person_id: canonicalPerson.id };
            await localdb.put(localdb.STORE_ACCOUNT_PEOPLE, repaired);
            repairedLinks.set(repaired.id, repaired);
            continue;
          }
          repairedLinks.set(link.id, link);
        }
        const canonicalLinks = Array.from(repairedLinks.values()).filter(
          (ap) => !ap.deleted,
        );
        const personIds = Array.from(
          new Set(canonicalLinks.map((ap) => ap.person_id).filter(Boolean)),
        );
        const people = await Promise.all(
          personIds.map((personId) =>
            localdb.getById(localdb.STORE_PEOPLE, personId),
          ),
        );
        const personMap = new Map<string, (typeof people)[number]>();
        for (const person of people) {
          if (!person) continue;
          if (person.vault_id !== vaultId || person.deleted) continue;
          personMap.set(person.id, person);
        }
        return canonicalLinks.flatMap((ap) => {
          const person = personMap.get(ap.person_id);
          if (!person) return [];
          const fallbackEmail = extractCanonicalEmailFromStablePersonId(
            ap.person_id,
            vaultId,
          );
          const canonicalEmail =
            String(person?.canonical_email ?? "")
              .trim()
              .toLowerCase() ||
            fallbackEmail ||
            "";
          const personName =
            person?.name ??
            inferDisplayNameFromEmail(canonicalEmail || ap.person_id);
          return {
            id: ap.id,
            vault_id: ap.vault_id,
            account_id: canonicalAccountId,
            person_id: ap.person_id,
            canonical_email: canonicalEmail,
            person_identity: person.person_identity ?? null,
            person_name: personName,
            person_title: person?.title ?? null,
            is_internal: !!person?.is_internal,
            internal_user_email: person?.internal_user_email ?? null,
            override_role: ap.override_role ?? null,
            created_at: ap.created_at,
            updated_at: ap.updated_at,
          };
        }) as T;
      } catch (err) {
        console.warn("[platform] get_account_people failed:", err);
        return [] as T;
      }
    }

    case "get_session_people": {
      const localdb = await import("./sqlitedb");
      const vaultId = String(args?.vaultId ?? "").trim();
      const sessionId = String(args?.sessionId ?? "").trim();
      if (!vaultId || !sessionId) return [] as T;
      try {
        const spRows = await localdb.getAllByIndex(
          localdb.STORE_SESSION_PEOPLE,
          "by_session_id",
          sessionId,
        );
        const filtered = spRows.filter(
          (sp) => sp.vault_id === vaultId && !sp.deleted,
        );
        const personIds = Array.from(
          new Set(filtered.map((sp) => sp.person_id).filter(Boolean)),
        );
        const people = await Promise.all(
          personIds.map((personId) =>
            localdb.getById(localdb.STORE_PEOPLE, personId),
          ),
        );
        const personMap = new Map<string, (typeof people)[number]>();
        for (const person of people) {
          if (!person) continue;
          if (person.vault_id !== vaultId || person.deleted) continue;
          personMap.set(person.id, person);
        }
        return filtered.map((sp) => {
          const person = personMap.get(sp.person_id);
          const fallbackEmail = extractCanonicalEmailFromStablePersonId(
            sp.person_id,
            vaultId,
          );
          const canonicalEmail =
            String(person?.canonical_email ?? "")
              .trim()
              .toLowerCase() ||
            fallbackEmail ||
            "";
          const personName =
            person?.name ??
            inferDisplayNameFromEmail(canonicalEmail || sp.person_id);
          return {
            id: sp.id,
            vault_id: sp.vault_id,
            session_id: sp.session_id,
            person_id: sp.person_id,
            canonical_email: canonicalEmail,
            person_identity: person?.person_identity ?? null,
            person_name: personName,
            person_title: person?.title ?? null,
            is_internal: !!person?.is_internal,
            response_status: sp.response_status ?? null,
            is_self: !!sp.is_self,
            attendees_omitted: !!sp.attendees_omitted,
            source_event_id: sp.source_event_id ?? null,
            created_at: sp.created_at,
            updated_at: sp.updated_at,
          };
        }) as T;
      } catch (err) {
        console.warn("[platform] get_session_people failed:", err);
        return [] as T;
      }
    }

    case "upsert_person": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const vaultId = String(args?.vaultId ?? "").trim();
      const canonicalEmail = String(args?.canonicalEmail ?? "")
        .trim()
        .toLowerCase();
      const now = Math.floor(Date.now() / 1000);
      if (!vaultId || !canonicalEmail)
        throw new Error("vaultId and canonicalEmail are required");

      const allPeople = await localdb.getAll(localdb.STORE_PEOPLE);
      const existing = selectCanonicalPersonRecord(
        allPeople,
        vaultId,
        canonicalEmail,
      );

      const requestedId = typeof args?.id === "string" ? args.id.trim() : "";
      const id =
        existing?.id || requestedId || stablePersonId(vaultId, canonicalEmail);
      const createdAt = existing?.created_at ?? now;
      const updatedAt = Math.max(
        now,
        (existing?.updated_at ?? 0) + (existing ? 1 : 0),
      );

      await localdb.put(localdb.STORE_PEOPLE, {
        id,
        vault_id: vaultId,
        canonical_email: existing?.canonical_email || canonicalEmail,
        person_identity: existing?.person_identity ?? null,
        name: (args?.name as string) ?? existing?.name ?? null,
        title: (args?.title as string) ?? existing?.title ?? null,
        is_internal: args?.isInternal ? 1 : (existing?.is_internal ?? 0),
        internal_user_email:
          (args?.internalUserEmail as string) ??
          existing?.internal_user_email ??
          null,
        created_at: createdAt,
        updated_at: updatedAt,
        deleted: 0,
      });
      await syncEngine.sendMutation({
        type: "person",
        action: "update",
        id,
        data: {
          vault_id: vaultId,
          canonical_email: existing?.canonical_email || canonicalEmail,
          name: (args?.name as string) ?? existing?.name ?? null,
          title: (args?.title as string) ?? existing?.title ?? null,
          is_internal: args?.isInternal ? true : !!existing?.is_internal,
          internal_user_email:
            (args?.internalUserEmail as string) ??
            existing?.internal_user_email ??
            null,
          created_at: createdAt,
          updated_at: updatedAt,
        },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "upsert_account_person": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const vaultId = String(args?.vaultId ?? "").trim();
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      const personId = String(args?.personId ?? "").trim();
      const now = Math.floor(Date.now() / 1000);
      const account = await getLocalAccountByIdOrSlug(accountIdOrSlug, vaultId);
      const accountId = account?.id ?? accountIdOrSlug;
      const allAccountPeople = await localdb.getAll(
        localdb.STORE_ACCOUNT_PEOPLE,
      );
      const existing =
        allAccountPeople.find(
          (link) =>
            link.vault_id === vaultId &&
            link.account_id === accountId &&
            link.person_id === personId,
        ) ?? null;
      const id =
        (args?.id as string) ||
        existing?.id ||
        stableAccountPersonId(vaultId, accountId, personId);
      await localdb.put(localdb.STORE_ACCOUNT_PEOPLE, {
        id,
        vault_id: vaultId,
        account_id: accountId,
        person_id: personId,
        override_role: (args?.overrideRole as string) ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        deleted: 0,
      });
      await syncEngine.sendMutation({
        type: "account_person",
        action: "update",
        id,
        data: {
          vault_id: vaultId,
          account_id: accountId,
          person_id: personId,
          override_role: (args?.overrideRole as string) ?? null,
          created_at: now,
          updated_at: now,
        },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "delete_account_person_link": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = String(args?.id ?? "");
      const existing = await localdb.getById(localdb.STORE_ACCOUNT_PEOPLE, id);
      if (existing) {
        await localdb.put(localdb.STORE_ACCOUNT_PEOPLE, {
          ...existing,
          deleted: 1,
          updated_at: nextMonotonicUpdatedAt(existing.updated_at),
        });
      }
      await syncEngine.sendMutation({
        type: "account_person",
        action: "delete",
        id,
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "get_vault_users": {
      const vaultId = String(args?.vaultId ?? "").trim();
      if (!vaultId) return [] as T;
      try {
        return (await fetchVaultUsers(vaultId)) as T;
      } catch (error) {
        console.warn("[platform] get_vault_users failed:", error);
        return [] as T;
      }
    }

    case "add_vault_user": {
      const vaultId = String(args?.vaultId ?? "").trim();
      const email = String(args?.email ?? "")
        .trim()
        .toLowerCase();
      if (!vaultId || !email) {
        throw new Error("vaultId and email are required");
      }

      const message = await addBrowserVaultUser(
        vaultId,
        email,
        Boolean(args?.canWrite ?? args?.can_write),
        Boolean(args?.canAdmin ?? args?.can_admin),
      );
      await emit("vault-users-updated", vaultId);
      return message as T;
    }

    case "send_vault_invite": {
      const vaultId = String(args?.vaultId ?? "").trim();
      const email = String(args?.email ?? "")
        .trim()
        .toLowerCase();
      if (!vaultId || !email) {
        throw new Error("vaultId and email are required");
      }

      const message = await sendBrowserVaultInvite(
        vaultId,
        email,
        Boolean(args?.canWrite ?? args?.can_write),
        Boolean(args?.canAdmin ?? args?.can_admin),
      );
      await emit("vault-users-updated", vaultId);
      return message as T;
    }

    case "remove_vault_user": {
      const vaultId = String(args?.vaultId ?? "").trim();
      const email = String(args?.email ?? "")
        .trim()
        .toLowerCase();
      if (!vaultId || !email) {
        throw new Error("vaultId and email are required");
      }

      const message = await removeBrowserVaultUser(vaultId, email);
      await emit("vault-users-updated", vaultId);
      return message as T;
    }

    case "get_vault_sources":
    case "get_documentation_sources": {
      const vaultId = await resolveVaultIdFromArgs(args);
      const sourceRows = await fetchVaultSourceSummaries(vaultId);
      return sourceRows.map((source) => ({
        id: source.source_id,
        source_type: (source.source_type || "url") as
          "url" | "folder" | "paste" | "cloud" | "google-doc",
        name: source.source_name,
        chunk_count: source.chunk_count,
        created_at: source.created_at,
        updated_at: source.updated_at,
        synced_to_cloud: true,
        status: "ready" as const,
        is_cloud_source: true,
        created_by: source.created_by,
        excluded_paths: [],
      })) as T;
    }

    case "delete_documentation_source": {
      const vaultId = await resolveVaultIdFromArgs(args);
      const sourceId = String(args?.sourceId ?? "").trim();
      if (!sourceId) {
        throw new Error("sourceId is required");
      }

      const chunksDeleted = await deleteVaultSource(vaultId, sourceId);

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "source-delete",
            domains: ["sources", "workspace"],
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("ida:sources-updated", { detail: {} }),
      );

      return {
        source_id: sourceId,
        chunks_deleted: chunksDeleted,
      } as T;
    }

    case "get_source_chunks": {
      const vaultId = await resolveVaultIdFromArgs(args);
      const sourceId = String(args?.sourceId ?? "");
      if (!sourceId) return [] as T;
      try {
        const res = await fetch(
          `/api/sync/vault/${encodeURIComponent(vaultId)}/source/${encodeURIComponent(sourceId)}/chunks?limit=500&offset=0`,
          { credentials: "include" },
        );
        if (!res.ok) return [] as T;
        const payload = (await res.json()) as {
          chunks?: Array<Record<string, unknown>>;
        };
        return (payload.chunks ?? []).map((c) => ({
          id: String(c.id ?? ""),
          file_path: String(c.file_path ?? ""),
          url: c.url != null ? String(c.url) : undefined,
          title: String(c.title ?? ""),
          heading: String(c.heading ?? ""),
          content: String(c.content ?? ""),
          chunk_index: Number(c.chunk_index ?? 0),
        })) as T;
      } catch (e) {
        console.warn("[platform] get_source_chunks failed", e);
        return [] as T;
      }
    }

    case "get_chunks_for_file": {
      const vaultId = await resolveVaultIdFromArgs(args);
      const sourceId = String(args?.sourceId ?? "");
      const filePath = String(args?.filePath ?? "");
      if (!sourceId) return [] as T;
      try {
        const res = await fetch(
          `/api/sync/vault/${encodeURIComponent(vaultId)}/source/${encodeURIComponent(sourceId)}/chunks?limit=1000&offset=0`,
          { credentials: "include" },
        );
        if (!res.ok) return [] as T;
        const payload = (await res.json()) as {
          chunks?: Array<Record<string, unknown>>;
        };
        return (payload.chunks ?? [])
          .filter((c) => String(c.file_path ?? "") === filePath)
          .map((c) => ({
            id: String(c.id ?? ""),
            file_path: String(c.file_path ?? ""),
            url: c.url != null ? String(c.url) : undefined,
            title: String(c.title ?? ""),
            heading: String(c.heading ?? ""),
            content: String(c.content ?? ""),
            chunk_index: Number(c.chunk_index ?? 0),
          })) as T;
      } catch (e) {
        console.warn("[platform] get_chunks_for_file failed", e);
        return [] as T;
      }
    }

    case "search_vault_chunks": {
      const vaultId = await resolveVaultIdFromArgs(args);
      const query = String(args?.query ?? "").trim();
      const limit = Number(args?.limit ?? 20);
      if (!query) return [] as T;
      try {
        const [embedding] = await generateEmbeddings([query]);
        if (!embedding || embedding.length === 0) return [] as T;
        const res = await fetch(
          `/api/sync/vault/${encodeURIComponent(vaultId)}/search`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ embedding, limit }),
          },
        );
        if (!res.ok) return [] as T;
        const payload = (await res.json()) as {
          results?: Array<Record<string, unknown>>;
        };
        return (payload.results ?? []).map((r) => ({
          chunk_id: String(r.id ?? ""),
          file_path: String(r.file_path ?? ""),
          title: String(r.title ?? ""),
          heading: String(r.heading ?? ""),
          content: String(r.content ?? ""),
          url: r.url != null ? String(r.url) : undefined,
          source_id: String(r.source_id ?? ""),
          source_name: String(r.source_name ?? ""),
          source_type: String(r.source_type ?? ""),
          rank: Number(r.score ?? 0),
        })) as T;
      } catch (e) {
        console.warn("[platform] search_vault_chunks failed", e);
        return [] as T;
      }
    }

    case "get_source_file_tree":
      return [] as T;

    case "check_source_needs_refresh":
      return {
        needs_refresh: false,
        files_changed: 0,
        files_deleted: 0,
        files_added: 0,
      } as T;

    case "update_source_excluded_paths":
      return undefined as T;

    case "list_cloud_vault_sources": {
      const vaultId = await resolveVaultIdFromArgs(args);
      return (await fetchVaultSourceSummaries(vaultId)) as T;
    }

    case "index_text_snippet": {
      return (await ingestTextSnippet(args)) as T;
    }

    case "ingest_url_docs": {
      return (await ingestSingleUrlSource({
        ...(args ?? {}),
        sourceType: "url",
      })) as T;
    }

    case "index_google_doc": {
      const googleDocUrl = String(args?.googleDocUrl ?? "").trim();
      return (await ingestSingleUrlSource({
        ...(args ?? {}),
        url: googleDocUrl,
        sourceType: "google-doc",
      })) as T;
    }

    case "index_documents":
    case "index_documents_local": {
      return (await ingestLocalFolderSource(args)) as T;
    }

    case "create_session": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = crypto.randomUUID();
      const title = (args?.title as string) ?? generateFunSessionName();
      const metadata = (args?.metadata as string) ?? null;
      const now = Math.floor(Date.now() / 1000);
      const vaultId = await resolvePrimaryActiveVaultId();
      if (!vaultId) {
        throw new Error(
          "Active workspace is required before creating a session",
        );
      }
      const ownerEmail = await getBrowserUserEmailLowercase();

      // Resolve optional account link (accepts slug or UUID).
      const rawAccountId = (args?.accountId as string | undefined) ?? null;
      let accountId: string | null = null;
      if (rawAccountId) {
        const resolvedAccount = await getLocalAccountByIdOrSlug(rawAccountId);
        accountId = resolvedAccount?.id ?? rawAccountId;
      }

      // Optional calendar event fields for atomic session+calendar link.
      const calendarEventId =
        (args?.calendarEventId as string | undefined) ?? null;
      const calendarEventSummary =
        (args?.calendarEventSummary as string | undefined) ?? null;
      const calendarEventStart =
        (args?.calendarEventStart as string | undefined) ?? null;
      const calendarEventEnd =
        (args?.calendarEventEnd as string | undefined) ?? null;
      const rawMeetingClass = String(
        args?.meetingClass ?? args?.meeting_class ?? "",
      ).trim();
      const meetingClass: BrowserMeetingClass | null =
        rawMeetingClass === "internal" ||
        rawMeetingClass === "partner" ||
        rawMeetingClass === "external"
          ? rawMeetingClass
          : null;

      // Upsert by owner-scoped calendar_event_id: if a session already exists
      // for this owner/event pair, update it instead of creating a duplicate.
      if (calendarEventId) {
        const existing = (
          await localdb.getAllByIndex(
            localdb.STORE_SESSIONS,
            "calendar_event_id",
            calendarEventId,
          )
        ).filter((session) => calendarSessionOwnedBy(session, ownerEmail));
        if (existing.length > 0) {
          const existingSession = existing[0];
          const updatedSession = {
            ...existingSession,
            account_id: accountId ?? existingSession.account_id,
            title: title ?? existingSession.title,
            metadata: metadata ?? existingSession.metadata,
            calendar_event_summary:
              calendarEventSummary ?? existingSession.calendar_event_summary,
            calendar_event_start:
              calendarEventStart ?? existingSession.calendar_event_start,
            calendar_event_end:
              calendarEventEnd ?? existingSession.calendar_event_end,
            meeting_class:
              meetingClass ?? existingSession.meeting_class ?? null,
            updated_at: now,
          };
          await localdb.put(localdb.STORE_SESSIONS, updatedSession);
          await syncEngine.sendMutation({
            type: "session",
            action: "update",
            id: existingSession.id,
            data: {
              account_id: updatedSession.account_id,
              vault_id: updatedSession.vault_id,
              owner_email: updatedSession.owner_email ?? ownerEmail,
              title: updatedSession.title,
              slug: updatedSession.slug,
              created_at: updatedSession.created_at,
              ended_at: updatedSession.ended_at,
              total_duration: updatedSession.total_duration,
              metadata: updatedSession.metadata,
              calendar_event_id: updatedSession.calendar_event_id,
              calendar_event_status:
                updatedSession.calendar_event_status ?? null,
              calendar_event_summary: updatedSession.calendar_event_summary,
              calendar_event_start: updatedSession.calendar_event_start,
              calendar_event_end: updatedSession.calendar_event_end,
              meeting_class: updatedSession.meeting_class ?? null,
              updated_at: updatedSession.updated_at,
            },
          });
          window.dispatchEvent(
            new CustomEvent("ida:data-saved", { detail: {} }),
          );
          return existingSession.id as T;
        }
      }

      const slug = await generateUniqueSessionSlug(title, vaultId);
      await localdb.put(localdb.STORE_SESSIONS, {
        id,
        account_id: accountId,
        vault_id: vaultId,
        owner_email: ownerEmail,
        title,
        slug,
        created_at: now,
        ended_at: null,
        total_duration: null,
        metadata,
        calendar_event_id: calendarEventId,
        calendar_event_status: null,
        calendar_event_summary: calendarEventSummary,
        calendar_event_start: calendarEventStart,
        calendar_event_end: calendarEventEnd,
        meeting_class: meetingClass,
        updated_at: now,
      });

      await syncEngine.sendMutation({
        type: "session",
        action: "create",
        id,
        data: {
          account_id: accountId,
          vault_id: vaultId,
          owner_email: ownerEmail,
          title,
          slug,
          created_at: now,
          ended_at: null,
          total_duration: null,
          metadata,
          calendar_event_id: calendarEventId,
          calendar_event_summary: calendarEventSummary,
          calendar_event_start: calendarEventStart,
          calendar_event_end: calendarEventEnd,
          meeting_class: meetingClass,
          updated_at: now,
        },
      });

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "create_vault": {
      // Register vault via server API
      const name = args?.name as string;
      const requestedSlug =
        typeof args?.slug === "string" && args.slug.trim().length > 0
          ? (args.slug as string).trim().toLowerCase()
          : null;
      const vaultId = crypto.randomUUID();
      try {
        const res = await fetch(`/api/sync/vault/${vaultId}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ name, slug: requestedSlug }),
        });
        if (!res.ok) {
          const errorBody = await res.text().catch(() => "");
          throw new Error(
            `create_vault register failed (${res.status})${errorBody ? `: ${errorBody}` : ""}`,
          );
        }
        const data = await res.json();
        const returnedId = data.vault_id ?? vaultId;
        const resolvedSlug =
          (data.slug as string | null) ?? requestedSlug ?? null;
        const resolvedName = (data.name as string | null) ?? name;
        // Best effort only; browser list_vaults is sourced from cloud metadata.
        try {
          const localdb = await import("./sqlitedb");
          await localdb.putMany(localdb.STORE_VAULTS, [
            {
              vault_id: returnedId,
              name: resolvedName,
              slug: resolvedSlug,
              logo_url: null,
              fiscal_year_config: null,
              account_stages: null,
              calendar_domain_rules: null,
              owner_email: _cachedBrowserUserInfo?.email ?? "",
              org_id: null,
              permission: "admin",
              chunk_count: 0,
              last_modified: Date.now(),
            },
          ]);
        } catch (localCacheErr) {
          console.warn(
            "[platform] create_vault local SQLite cache write failed; continuing with cloud-created vault",
            localCacheErr,
          );
        }

        // Inject the new vault into the cached cloud list so that subsequent
        // `list_cloud_vaults` / `list_vaults` / `get_vault` calls return it
        // immediately, even while the server's vault index is still catching up.
        // Without this the webapp shows "No workspace" until the user refreshes.
        const injectedVault: CloudVaultInfo = {
          vault_id: returnedId,
          name: resolvedName,
          slug: resolvedSlug ?? undefined,
          logo_url: undefined,
          fiscal_year_config: null,
          account_stages: null,
          calendar_domain_rules: null,
          owner_email: _cachedBrowserUserInfo?.email ?? "",
          org_id: undefined,
          permission: "admin",
          chunk_count: 0,
          last_modified: Date.now(),
        };
        const existing = _cachedCloudVaults ?? [];
        const withoutDupe = existing.filter((v) => v.vault_id !== returnedId);
        _cachedCloudVaults = [injectedVault, ...withoutDupe];
        _cachedCloudVaultsFetchedAt = Date.now();

        return { id: returnedId, name: resolvedName, slug: resolvedSlug } as T;
      } catch (error) {
        console.error("[platform] create_vault failed:", error);
        throw error;
      }
    }

    case "get_session_share_link":
    case "get_account_share_link":
      return window.location.href as T;
    case "get_sync_organizations":
      return [] as T;

    case "check_pending_indexing":
      return [] as T;

    case "get_transcript_speakers":
    case "set_transcript_speaker": {
      const vaultId = String(args?.vaultId ?? "");
      const sessionId = String(args?.sessionId ?? "");
      if (!sessionId || !vaultId || !isWithinActiveVaultScope(vaultId)) {
        throw new Error("Meeting is not in the active workspace.");
      }
      const contactRoute = cmd === "set_transcript_speaker" && (args?.personId || args?.newPerson);
      const path = `/api/sync/vault/${encodeURIComponent(vaultId)}/sessions/${encodeURIComponent(sessionId)}/speakers`;
      const url = buildBrowserApiUrl(contactRoute ? `${path}/people` : path);
      const response = cmd === "get_transcript_speakers"
        ? await fetch(url, { credentials: "include" })
        : await fetch(url, {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            speakerLabel: args?.speakerLabel,
            userEmail: args?.userEmail ?? null,
            accountId: args?.accountId ?? null,
            personId: args?.personId ?? null,
            newPerson: args?.newPerson ?? null,
          }),
        });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.message ?? "Could not load or save speaker assignments.");
      }
      const result = await parseJsonApiResponse<(T & {
        peopleSnapshot?: import("./peopleIdentity").IdentitySnapshot;
      }) | null>(response, "Transcript speaker assignments");
      if (cmd === "set_transcript_speaker" && result?.peopleSnapshot) {
        const { peopleSnapshot, ...assignment } = result;
        try {
          const { applyPeopleIdentitySnapshot } = await import("./peopleIdentity");
          await applyPeopleIdentitySnapshot(peopleSnapshot);
        } catch (error) {
          console.warn("Saved the speaker, but contact refresh was deferred.", error);
        }
        return assignment as T;
      }
      return result as T;
    }

    case "import_session_transcript": {
      const turns = validateTranscriptTurns(args?.turns);
      const localdb = await import("./sqlitedb");
      const sessionId = String(args?.sessionId ?? "");
      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      if (!session || !isWithinActiveVaultScope(session.vault_id)) {
        throw new Error("Meeting is not in the active workspace.");
      }
      const existing = await localdb.getAllByIndex(localdb.STORE_TRANSCRIPTIONS, "by_session_id", sessionId);
      const start = existing.reduce((latest, turn) => Math.max(latest, turn.timestamp + 1), Math.floor(Date.now() / 1000));
      const records = turns.map((turn, index) => ({
        id: crypto.randomUUID(), session_id: sessionId,
        speaker: turn.speaker, content: turn.content, timestamp: start + index,
      }));
      const { syncEngine } = await import("./syncEngine");
      await syncEngine.importTranscript(records);
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return records.length as T;
    }

    // ---- Mutation commands — write to IndexedDB + emit data-saved ----
    case "save_session_note": {
      const localdb = await import("./sqlitedb");
      const existingNoteId = args?.noteId != null ? String(args.noteId) : null;
      const sessionId = String(args?.sessionId);
      const content = (args?.content as string) ?? "";
      const title = (args?.title as string) ?? null;

      let noteId: string;
      let noteAction: "create" | "update";
      let existingNote: import("./sqlitedb").LocalSessionNote | undefined;
      if (existingNoteId) {
        existingNote = await localdb.getById(
          localdb.STORE_SESSION_NOTES,
          existingNoteId,
        );
      }

      // Session identity is authoritative. Mobile/browser hydration can race
      // the first keystroke, so a missing or stale noteId must never mint a
      // second note for a session that already has one locally.
      if (!existingNote) {
        const sessionNotes = await localdb.getAllByIndex(
          localdb.STORE_SESSION_NOTES,
          "by_session_id",
          sessionId,
        );
        sessionNotes.sort((a, b) => {
          const updatedDiff = (b.updated_at ?? 0) - (a.updated_at ?? 0);
          if (updatedDiff !== 0) return updatedDiff;
          return (b.created_at ?? 0) - (a.created_at ?? 0);
        });
        existingNote = sessionNotes[0];
      }

      if (existingNote) {
        noteId = existingNote.id;
        noteAction = "update";
      } else {
        noteId = crypto.randomUUID();
        noteAction = "create";
      }

      const now =
        noteAction === "update"
          ? nextMonotonicUpdatedAt(existingNote?.updated_at)
          : Math.floor(Date.now() / 1000);

      const changedFields: string[] = [];
      if ((existingNote?.session_id ?? null) !== sessionId)
        changedFields.push("session_id");
      if ((existingNote?.title ?? null) !== title) changedFields.push("title");
      if ((existingNote?.content ?? "") !== content)
        changedFields.push("content");

      const nextCrdtState =
        changedFields.length > 0
          ? bumpCrdtFields(
              existingNote?.crdt_state ?? null,
              changedFields,
              "web",
              now,
            )
          : (existingNote?.crdt_state ?? null);

      const note: import("./sqlitedb").LocalSessionNote = {
        id: noteId,
        session_id: sessionId,
        title,
        content,
        crdt_state: nextCrdtState,
        created_at: existingNote?.created_at ?? now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_SESSION_NOTES, note);
      const { syncEngine } = await import("./syncEngine");
      await syncEngine.sendMutation({
        type: "session_note",
        action: noteAction,
        id: noteId,
        data: {
          session_id: sessionId,
          title,
          content,
          crdt_state: note.crdt_state,
          created_at: note.created_at,
          updated_at: now,
        },
      });
      emitBrowserEvent("session-notes-updated");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return noteId as T;
    }

    case "save_account_note": {
      const localdb = await import("./sqlitedb");
      const accountIdOrSlug = String(args?.accountId);
      const account = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!account) throw new Error(`Account not found: ${accountIdOrSlug}`);
      const accountId = account.id;
      const content = (args?.content as string) ?? "";
      const existingNoteId = args?.noteId != null ? String(args.noteId) : null;

      let noteId: string;
      let noteAction: "create" | "update";
      let existingNote: import("./sqlitedb").LocalAccountNote | undefined;
      if (existingNoteId) {
        noteId = existingNoteId;
        existingNote = await localdb.getById(
          localdb.STORE_ACCOUNT_NOTES,
          existingNoteId,
        );
        noteAction = existingNote ? "update" : "create";
      } else {
        noteId = createUuidV7();
        noteAction = "create";
      }

      const now =
        noteAction === "update"
          ? nextMonotonicUpdatedAt(existingNote?.updated_at)
          : Math.floor(Date.now() / 1000);

      const changedFields: string[] = [];
      if ((existingNote?.account_id ?? null) !== String(accountId)) {
        changedFields.push("account_id");
      }
      if ((existingNote?.title ?? null) !== null) {
        changedFields.push("title");
      }
      if ((existingNote?.content ?? "") !== content) {
        changedFields.push("content");
      }

      const nextCrdtState =
        changedFields.length > 0
          ? bumpCrdtFields(
              existingNote?.crdt_state ?? null,
              changedFields,
              "web",
              now,
            )
          : (existingNote?.crdt_state ?? null);

      const note: import("./sqlitedb").LocalAccountNote = {
        id: noteId,
        account_id: String(accountId),
        title: null,
        content,
        crdt_state: nextCrdtState,
        created_at: existingNote?.created_at ?? now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_ACCOUNT_NOTES, note);

      const { syncEngine } = await import("./syncEngine");
      await syncEngine.sendMutation({
        type: "account_note",
        action: noteAction,
        id: noteId,
        data: {
          account_id: String(accountId),
          title: null,
          content,
          crdt_state: note.crdt_state,
          created_at: note.created_at,
          updated_at: now,
        },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return noteId as T;
    }

    case "update_session_title": {
      const localdb = await import("./sqlitedb");
      const sid = String(args?.sessionId);
      const newTitle = (args?.title as string) ?? null;
      const existing = await localdb.getById(localdb.STORE_SESSIONS, sid);
      if (existing) {
        const { syncEngine } = await import("./syncEngine");
        existing.title = newTitle;
        if (newTitle) {
          const localdb2 = await import("./sqlitedb");
          const allSessions = await localdb2.getAll(localdb2.STORE_SESSIONS);
          const vaultSessions = existing.vault_id
            ? allSessions.filter(
                (s) => s.vault_id === existing.vault_id && s.id !== existing.id,
              )
            : allSessions.filter((s) => s.id !== existing.id);
          const existingSlugs = new Set(
            vaultSessions.map((s) => s.slug).filter(Boolean),
          );
          let base =
            newTitle
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "") || "untitled";
          let slug = base;
          let counter = 2;
          while (existingSlugs.has(slug)) {
            slug = `${base}-${counter}`;
            counter++;
          }
          existing.slug = slug;
        }
        if (!existing.vault_id) {
          existing.vault_id = await resolvePrimaryActiveVaultId();
        }
        if (!existing.vault_id) {
          throw new Error(
            "Active workspace is required before updating a session",
          );
        }

        const now = nextMonotonicUpdatedAt(existing.updated_at);
        existing.updated_at = now;
        await localdb.put(localdb.STORE_SESSIONS, existing);

        await syncEngine.sendMutation({
          type: "session",
          action: "update",
          id: existing.id,
          data: {
            account_id: existing.account_id,
            owner_email: existing.owner_email ?? null,
            title: existing.title,
            slug: existing.slug,
            created_at: existing.created_at,
            ended_at: existing.ended_at,
            total_duration: existing.total_duration,
            metadata: existing.metadata,
            calendar_event_id: existing.calendar_event_id,
            calendar_event_summary: existing.calendar_event_summary,
            calendar_event_start: existing.calendar_event_start,
            calendar_event_end: existing.calendar_event_end,
            meeting_class: existing.meeting_class ?? null,
            vault_id: existing.vault_id,
            updated_at: existing.updated_at,
          },
        });
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "delete_session": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const sessionId = String(args?.sessionId ?? "").trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }

      await localdb.del(localdb.STORE_SESSIONS, sessionId);
      await syncEngine.sendMutation({
        type: "session",
        action: "delete",
        id: sessionId,
      });

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "session-delete",
            domains: [
              "sessions",
              "session_notes",
              "transcriptions",
              "accounts",
              "workspace",
            ],
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("ida:sessions-updated", { detail: {} }),
      );
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "save_pinned_resource": {
      const localdb = await import("./sqlitedb");
      const pinId = String(args?.id ?? crypto.randomUUID());
      const existing = await localdb.getById(
        localdb.STORE_PINNED_RESOURCES,
        pinId,
      );
      const now = nextMonotonicUpdatedAt(existing?.updated_at);
      const pin: import("./sqlitedb").LocalPinnedResource = {
        id: pinId,
        session_id: String(args?.sessionId ?? ""),
        account_id: null,
        resource_type: (args?.resourceType as string) ?? "",
        title: (args?.title as string) ?? "",
        content: (args?.content as string) ?? "",
        url: (args?.url as string) ?? null,
        timestamp: now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_PINNED_RESOURCES, pin);
      const { syncEngine } = await import("./syncEngine");
      await syncEngine.sendMutation({
        type: "pinned_resource",
        action: existing ? "update" : "create",
        id: pinId,
        data: { ...pin },
      });
      emitBrowserEvent("pinned-resources-updated");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "save_account_pinned_resource": {
      const localdb = await import("./sqlitedb");
      const pinId = String(args?.id ?? crypto.randomUUID());
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      const account = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!account) {
        throw new Error("accountId is required for account pinned resources");
      }
      const existing = await localdb.getById(
        localdb.STORE_PINNED_RESOURCES,
        pinId,
      );
      const now = nextMonotonicUpdatedAt(existing?.updated_at);
      const pin: import("./sqlitedb").LocalPinnedResource = {
        id: pinId,
        session_id: null,
        account_id: account.id,
        resource_type: (args?.resourceType as string) ?? "",
        title: (args?.title as string) ?? "",
        content: (args?.content as string) ?? "",
        url: (args?.url as string) ?? null,
        timestamp: now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_PINNED_RESOURCES, pin);
      const { syncEngine } = await import("./syncEngine");
      await syncEngine.sendMutation({
        type: "pinned_resource",
        action: existing ? "update" : "create",
        id: pinId,
        data: { ...pin },
      });
      emitBrowserEvent("pinned-resources-updated");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "delete_pinned_resource": {
      const localdb = await import("./sqlitedb");
      const delId = String(args?.id);
      await localdb.del(localdb.STORE_PINNED_RESOURCES, delId);
      const { syncEngine } = await import("./syncEngine");
      await syncEngine.sendMutation({
        type: "pinned_resource",
        action: "delete",
        id: delId,
      });
      emitBrowserEvent("pinned-resources-updated");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_pinned_resource_title": {
      const localdb = await import("./sqlitedb");
      const updateId = String(args?.id);
      const newTitle = (args?.title as string) ?? "";
      const existing = await localdb.getById(
        localdb.STORE_PINNED_RESOURCES,
        updateId,
      );
      if (existing) {
        const now = nextMonotonicUpdatedAt(existing.updated_at);
        existing.title = newTitle;
        existing.timestamp = now;
        existing.updated_at = now;
        await localdb.put(localdb.STORE_PINNED_RESOURCES, existing);
        const { syncEngine } = await import("./syncEngine");
        await syncEngine.sendMutation({
          type: "pinned_resource",
          action: "update",
          id: updateId,
          data: { ...existing },
        });
        emitBrowserEvent("pinned-resources-updated");
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "create_account": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const now = Math.floor(Date.now() / 1000);
      const vaultId = await resolvePrimaryActiveVaultId();
      if (!vaultId) {
        throw new Error(
          "Active workspace is required before creating an account",
        );
      }
      const requestedDomains = splitAccountDomains(
        args?.domain as string | null,
      );
      // Use the same workspace+domain identity as server-side calendar sync.
      // Otherwise a local-first modal account and calendar materialization can
      // race and create two ids for the same account.
      const id = requestedDomains[0]
        ? ((await stableDomainAccountId(vaultId, requestedDomains[0])) ??
          crypto.randomUUID())
        : crypto.randomUUID();
      if (requestedDomains.length > 0) {
        const existingAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
        const existingByDomain = existingAccounts.find(
          (account) =>
            account.vault_id === vaultId &&
            requestedDomains.some((requestedDomain) =>
              accountDomainMatchesInput(account.domain, requestedDomain),
            ),
        );
        if (existingByDomain) {
          if (typeof args?.customProperties === "string") throw new Error(`Duplicate: ${existingByDomain.name}`);
          return (existingByDomain.slug ?? existingByDomain.id) as T;
        }
      }

      let defaultAssigneeEmail = _cachedBrowserUserInfo?.email?.trim() ?? "";
      if (!defaultAssigneeEmail && _cachedBrowserUserInfo === undefined) {
        try {
          _cachedBrowserUserInfo = await fetchBrowserUserInfoFromApi();
          _cachedBrowserUserInfoFetchedAt = Date.now();
          defaultAssigneeEmail = _cachedBrowserUserInfo?.email?.trim() ?? "";
        } catch {
          defaultAssigneeEmail = "";
        }
      }

      const account: import("./sqlitedb").LocalAccount = {
        id,
        slug: await generateUniqueAccountSlug(
          ((args?.name as string) ?? "").trim(),
          vaultId,
        ),
        name: (args?.name as string) ?? "",
        domain: (args?.domain as string) ?? null,
        industry: (args?.industry as string) ?? null,
        stage: (args?.stage as string) ?? null,
        disqualified_reason: null,
        estimated_deal_size: (args?.estimatedDealSize as number) ?? null,
        priority: (args?.priority as string) ?? null,
        people_overrides: null,
        custom_properties: (args?.customProperties as string | undefined) ?? null,
        assignees: defaultAssigneeEmail ? [defaultAssigneeEmail] : [],
        vault_id: vaultId,
        created_at: now,
        updated_at: now,
      };

      if (account.custom_properties !== null) await localdb.insertProspectAccount(account);
      else await localdb.put(localdb.STORE_ACCOUNTS, account);
      await syncEngine.sendMutation({
        type: "account",
        action: "create",
        id,
        data: {
          name: account.name,
          slug: account.slug,
          domain: account.domain,
          industry: account.industry,
          stage: account.stage,
          disqualified_reason: account.disqualified_reason,
          estimated_deal_size: account.estimated_deal_size,
          priority: account.priority,
          people_overrides: account.people_overrides,
          custom_properties: account.custom_properties,
          assignees: account.assignees,
          vault_id: account.vault_id,
          created_at: account.created_at,
          updated_at: account.updated_at,
        },
      });

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return (account.slug ?? account.id) as T;
    }

    case "remove_prospect_attribute_background": {
      const attributeKey = String(args?.attributeKey ?? "").trim();
      if (!attributeKey) throw new Error("Attribute key is required");
      const rawUpdates = Array.isArray(args?.updates) ? args.updates : [];
      if (rawUpdates.length > 25_000) {
        throw new Error("Attribute removal is limited to 25000 accounts");
      }
      const updates = rawUpdates
        .map((value) =>
          value && typeof value === "object"
            ? (value as Record<string, unknown>)
            : null,
        )
        .filter(
          (value): value is Record<string, unknown> =>
            value !== null &&
            typeof value.accountId === "string" &&
            typeof value.customProperties === "string",
        );
      const jobId = createUuidV7();

      window.setTimeout(() => {
        void (async () => {
          try {
            const localdb = await import("./sqlitedb");
            const { syncEngine } = await import("./syncEngine");
            const accounts: LocalAccount[] = [];

            for (const update of updates) {
              const account = await getLocalAccountByIdOrSlug(
                String(update.accountId),
              );
              if (!account) {
                throw new Error(`Account not found: ${update.accountId}`);
              }
              account.custom_properties = String(update.customProperties);
              account.updated_at = nextMonotonicUpdatedAt(account.updated_at);
              accounts.push(account);
            }

            await localdb.putMany(localdb.STORE_ACCOUNTS, accounts);
            emitBrowserEvent("prospect-attribute-removal-finished", {
              jobId,
              attributeKey,
              updatedCount: accounts.length,
              error: null,
            });
            window.dispatchEvent(
              new CustomEvent("ida:data-saved", { detail: {} }),
            );

            await Promise.allSettled(
              accounts.map((account) =>
                syncEngine.sendMutation({
                  type: "account",
                  action: "update",
                  id: account.id,
                  data: {
                    name: account.name,
                    slug: account.slug,
                    domain: account.domain,
                    industry: account.industry,
                    stage: account.stage,
                    disqualified_reason: account.disqualified_reason,
                    estimated_deal_size: account.estimated_deal_size,
                    priority: account.priority,
                    people_overrides: account.people_overrides,
                    custom_properties: account.custom_properties,
                    assignees: account.assignees,
                    vault_id: account.vault_id,
                    created_at: account.created_at,
                    updated_at: account.updated_at,
                  },
                }),
              ),
            );
          } catch (error) {
            emitBrowserEvent("prospect-attribute-removal-finished", {
              jobId,
              attributeKey,
              updatedCount: 0,
              error:
                error instanceof Error
                  ? error.message
                  : "Background attribute removal failed",
            });
          }
        })();
      }, 0);

      return jobId as T;
    }

    case "update_account": {
      const { syncEngine } = await import("./syncEngine");
      const accountIdOrSlug = String(args?.accountId ?? "");
      let existing = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!existing) {
        throw new Error(`Account not found: ${accountIdOrSlug}`);
      }

      if (!existing.vault_id) {
        existing.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!existing.vault_id) {
        throw new Error(
          "Active workspace is required before updating an account",
        );
      }

      const localdb = await import("./sqlitedb");
      const previousName = existing.name;

      const now = nextMonotonicUpdatedAt(existing.updated_at);
      if (args?.name !== undefined)
        existing.name = (args.name as string) ?? existing.name;
      if (args?.domain !== undefined)
        existing.domain = (args.domain as string | null) ?? null;
      if (args?.industry !== undefined)
        existing.industry = (args.industry as string | null) ?? null;
      if (args?.stage !== undefined)
        existing.stage = (args.stage as string | null) ?? null;
      if (args?.disqualifiedReason !== undefined) {
        existing.disqualified_reason =
          (args.disqualifiedReason as string | null) ?? null;
      }
      if (args?.peopleOverrides !== undefined) {
        existing.people_overrides =
          (args.peopleOverrides as string | null) ?? null;
      }
      if (args?.customProperties !== undefined) {
        existing.custom_properties =
          (args.customProperties as string | null) ?? null;
      }
      if ((args?.clearEstimatedDealSize as boolean | undefined) === true) {
        existing.estimated_deal_size = null;
      } else if (args?.estimatedDealSize !== undefined) {
        existing.estimated_deal_size =
          (args.estimatedDealSize as number | null) ?? null;
      }
      if ((args?.clear_priority as boolean | undefined) === true) {
        existing.priority = null;
      } else if (args?.priority !== undefined) {
        existing.priority = (args.priority as string | null) ?? null;
      }

      // Keep slug canonical with account naming updates in webapp mode.
      if (args?.name !== undefined) {
        const nextName = existing.name.trim();
        if (nextName && nextName !== previousName.trim()) {
          existing.slug = await generateUniqueAccountSlug(
            nextName,
            existing.vault_id,
            existing.id,
          );
        }
      }

      existing.updated_at = now;

      if (typeof args?.expectedCustomProperties === "string") {
        if (!existing.vault_id || !isWithinActiveVaultScope(existing.vault_id)) {
          throw new Error("Account is outside the active workspace");
        }
        existing = await localdb.updateProspectProperties(
          existing.id, existing.vault_id, args.expectedCustomProperties, String(args.customProperties), now,
        );
      } else {
        await localdb.put(localdb.STORE_ACCOUNTS, existing);
      }
      await syncEngine.sendMutation({
        type: "account",
        action: "update",
        id: existing.id,
        data: {
          name: existing.name,
          slug: existing.slug,
          domain: existing.domain,
          industry: existing.industry,
          stage: existing.stage,
          disqualified_reason: existing.disqualified_reason,
          estimated_deal_size: existing.estimated_deal_size,
          priority: existing.priority,
          people_overrides: existing.people_overrides,
          custom_properties: existing.custom_properties,
          assignees: existing.assignees,
          vault_id: existing.vault_id,
          created_at: existing.created_at,
          updated_at: existing.updated_at,
        },
      });

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_account_assignees": {
      const { syncEngine } = await import("./syncEngine");
      const accountIdOrSlug = String(args?.accountId ?? "");
      const existing = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!existing) {
        throw new Error(`Account not found: ${accountIdOrSlug}`);
      }

      if (!existing.vault_id) {
        existing.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!existing.vault_id) {
        throw new Error(
          "Active workspace is required before updating account assignees",
        );
      }

      const localdb = await import("./sqlitedb");

      const nextAssignees = Array.isArray(args?.assignees)
        ? Array.from(
            new Set(
              (args.assignees as string[]).map((a) => a.trim()).filter(Boolean),
            ),
          )
        : [];
      existing.assignees = nextAssignees;
      existing.updated_at = nextMonotonicUpdatedAt(existing.updated_at);

      await localdb.put(localdb.STORE_ACCOUNTS, existing);
      await syncEngine.sendMutation({
        type: "account",
        action: "update",
        id: existing.id,
        data: {
          name: existing.name,
          slug: existing.slug,
          domain: existing.domain,
          industry: existing.industry,
          stage: existing.stage,
          disqualified_reason: existing.disqualified_reason,
          estimated_deal_size: existing.estimated_deal_size,
          priority: existing.priority,
          people_overrides: existing.people_overrides,
          custom_properties: existing.custom_properties,
          assignees: existing.assignees,
          vault_id: existing.vault_id,
          created_at: existing.created_at,
          updated_at: existing.updated_at,
        },
      });

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "delete_account": {
      const { syncEngine } = await import("./syncEngine");
      const accountIdOrSlug = String(args?.accountId ?? "");
      const existing = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      if (!existing) {
        throw new Error(`Account not found: ${accountIdOrSlug}`);
      }

      const accountId = existing.id;
      const localdb = await import("./sqlitedb");

      // Mirror desktop behavior by unlinking sessions tied to the account.
      const sessions = await localdb.getAllByIndex(
        localdb.STORE_SESSIONS,
        "by_account_id",
        accountId,
      );
      for (const session of sessions) {
        session.account_id = null;
        session.updated_at = Math.floor(Date.now() / 1000);
        await localdb.put(localdb.STORE_SESSIONS, session);
        await syncEngine.sendMutation({
          type: "session",
          action: "update",
          id: session.id,
          data: {
            account_id: null,
            owner_email: session.owner_email ?? null,
            title: session.title,
            slug: session.slug,
            created_at: session.created_at,
            ended_at: session.ended_at,
            total_duration: session.total_duration,
            metadata: session.metadata,
            calendar_event_id: session.calendar_event_id,
            calendar_event_status: session.calendar_event_status ?? null,
            calendar_event_summary: session.calendar_event_summary,
            calendar_event_start: session.calendar_event_start,
            calendar_event_end: session.calendar_event_end,
            meeting_class: session.meeting_class ?? null,
            vault_id: session.vault_id,
            updated_at: session.updated_at,
          },
        });
      }

      await localdb.del(localdb.STORE_ACCOUNTS, accountId);
      await syncEngine.sendMutation({
        type: "account",
        action: "delete",
        id: accountId,
      });

      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "link_session_to_account": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");

      const sessionId = String(args?.sessionId ?? "").trim();
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      if (!accountIdOrSlug) {
        throw new Error("accountId is required");
      }

      // Resolve slug to actual account ID so the session index matches queries.
      const resolvedAccount = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      const accountId = resolvedAccount?.id ?? accountIdOrSlug;

      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      if (!session.vault_id) {
        session.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!session.vault_id) {
        throw new Error(
          "Active workspace is required before linking session to account",
        );
      }

      session.account_id = accountId;
      session.updated_at = nextMonotonicUpdatedAt(session.updated_at);
      await localdb.put(localdb.STORE_SESSIONS, session);

      await syncEngine.sendMutation({
        type: "session",
        action: "update",
        id: session.id,
        data: {
          account_id: session.account_id,
          owner_email: session.owner_email ?? null,
          title: session.title,
          slug: session.slug,
          created_at: session.created_at,
          ended_at: session.ended_at,
          total_duration: session.total_duration,
          metadata: session.metadata,
          calendar_event_id: session.calendar_event_id,
          calendar_event_status: session.calendar_event_status ?? null,
          calendar_event_summary: session.calendar_event_summary,
          calendar_event_start: session.calendar_event_start,
          calendar_event_end: session.calendar_event_end,
          meeting_class: session.meeting_class ?? null,
          vault_id: session.vault_id,
          updated_at: session.updated_at,
        },
      });

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "session-account-link",
            domains: ["sessions", "accounts", "workspace"],
          },
        }),
      );
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "unlink_session_from_account": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");

      const sessionId = String(args?.sessionId ?? "").trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }

      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      if (!session.vault_id) {
        session.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!session.vault_id) {
        throw new Error(
          "Active workspace is required before unlinking session from account",
        );
      }

      session.account_id = null;
      session.updated_at = nextMonotonicUpdatedAt(session.updated_at);
      await localdb.put(localdb.STORE_SESSIONS, session);

      await syncEngine.sendMutation({
        type: "session",
        action: "update",
        id: session.id,
        data: {
          account_id: session.account_id,
          owner_email: session.owner_email ?? null,
          title: session.title,
          slug: session.slug,
          created_at: session.created_at,
          ended_at: session.ended_at,
          total_duration: session.total_duration,
          metadata: session.metadata,
          calendar_event_id: session.calendar_event_id,
          calendar_event_status: session.calendar_event_status ?? null,
          calendar_event_summary: session.calendar_event_summary,
          calendar_event_start: session.calendar_event_start,
          calendar_event_end: session.calendar_event_end,
          meeting_class: session.meeting_class ?? null,
          vault_id: session.vault_id,
          updated_at: session.updated_at,
        },
      });

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "session-account-unlink",
            domains: ["sessions", "accounts", "workspace"],
          },
        }),
      );
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "link_session_to_calendar_event": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");

      const sessionId = String(args?.sessionId ?? "").trim();
      const eventId = String(args?.eventId ?? "").trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      if (!eventId) {
        throw new Error("eventId is required");
      }

      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      const ownerEmail = await getBrowserUserEmailLowercase();
      if (!session.owner_email && ownerEmail) {
        session.owner_email = ownerEmail;
      }

      // Uniqueness guard: if another session for the same calendar owner
      // already owns this event, don't create a duplicate link. Other users
      // may legitimately have their own provider copy of the same meeting.
      const allSessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const existingOwner = allSessions.find(
        (s) =>
          s.calendar_event_id === eventId &&
          s.id !== sessionId &&
          calendarSessionOwnedBy(s, ownerEmail),
      );
      if (existingOwner) {
        console.warn(
          "[platform] calendar event already linked to another session",
          {
            eventId,
            existingSessionId: existingOwner.id,
            requestedSessionId: sessionId,
          },
        );
        return undefined as T;
      }

      if (!session.vault_id) {
        session.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!session.vault_id) {
        throw new Error(
          "Active workspace is required before linking a calendar event",
        );
      }

      session.calendar_event_id = eventId;
      session.calendar_event_summary =
        String(args?.eventSummary ?? "").trim() || null;
      session.calendar_event_start =
        typeof args?.eventStart === "string" ? args.eventStart : null;
      session.calendar_event_end =
        typeof args?.eventEnd === "string" ? args.eventEnd : null;
      const rawMeetingClass = String(
        args?.meetingClass ?? args?.meeting_class ?? "",
      ).trim();
      session.meeting_class =
        rawMeetingClass === "internal" ||
        rawMeetingClass === "partner" ||
        rawMeetingClass === "external"
          ? rawMeetingClass
          : (session.meeting_class ?? null);
      session.updated_at = nextMonotonicUpdatedAt(session.updated_at);
      await localdb.put(localdb.STORE_SESSIONS, session);

      await syncEngine.sendMutation({
        type: "session",
        action: "update",
        id: session.id,
        data: {
          account_id: session.account_id,
          owner_email: session.owner_email ?? null,
          title: session.title,
          slug: session.slug,
          created_at: session.created_at,
          ended_at: session.ended_at,
          total_duration: session.total_duration,
          metadata: session.metadata,
          calendar_event_id: session.calendar_event_id,
          calendar_event_status: session.calendar_event_status ?? null,
          calendar_event_summary: session.calendar_event_summary,
          calendar_event_start: session.calendar_event_start,
          calendar_event_end: session.calendar_event_end,
          meeting_class: session.meeting_class ?? null,
          vault_id: session.vault_id,
          updated_at: session.updated_at,
        },
      });

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "session-calendar-link",
            domains: ["sessions", "accounts", "calendar"],
          },
        }),
      );
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "unlink_session_from_calendar_event": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");

      const sessionId = String(args?.sessionId ?? "").trim();
      if (!sessionId) {
        throw new Error("sessionId is required");
      }

      const session = await localdb.getById(localdb.STORE_SESSIONS, sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      if (!session.vault_id) {
        session.vault_id = await resolvePrimaryActiveVaultId();
      }
      if (!session.vault_id) {
        throw new Error(
          "Active workspace is required before unlinking a calendar event",
        );
      }

      session.calendar_event_id = null;
      session.calendar_event_summary = null;
      session.calendar_event_start = null;
      session.calendar_event_end = null;
      session.meeting_class = null;
      session.updated_at = nextMonotonicUpdatedAt(session.updated_at);
      await localdb.put(localdb.STORE_SESSIONS, session);

      await syncEngine.sendMutation({
        type: "session",
        action: "update",
        id: session.id,
        data: {
          account_id: session.account_id,
          owner_email: session.owner_email ?? null,
          title: session.title,
          slug: session.slug,
          created_at: session.created_at,
          ended_at: session.ended_at,
          total_duration: session.total_duration,
          metadata: session.metadata,
          calendar_event_id: session.calendar_event_id,
          calendar_event_status: session.calendar_event_status ?? null,
          calendar_event_summary: session.calendar_event_summary,
          calendar_event_start: session.calendar_event_start,
          calendar_event_end: session.calendar_event_end,
          meeting_class: session.meeting_class ?? null,
          vault_id: session.vault_id,
          updated_at: session.updated_at,
        },
      });

      window.dispatchEvent(
        new CustomEvent("ida:sync-data-changed", {
          detail: {
            reason: "session-calendar-unlink",
            domains: ["sessions", "accounts", "calendar"],
          },
        }),
      );
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "refresh_linked_calendar_event": {
      return (await runBrowserServerRefreshLinkedCalendarEvent(args)) as T;
    }

    case "sync_calendar_event_times": {
      const calendarMetricsConfig =
        args?.calendarMetricsConfig ?? args?.calendar_metrics_config;

      if (!getStoredCalendarSyncEnabled()) {
        markBrowserCalendarSyncStatus({ lastError: null, touchedSyncAt: true });
        await emit("sync-data-changed", {
          reason: "calendar-sync-disabled",
          domains: ["calendar"],
        });
        return 0 as T;
      }

      try {
        const { processedCount, fetchedEventCount, materializedSessionCount } =
          await runBrowserServerCalendarSync("sync", calendarMetricsConfig, {
            skipLocalHydration: Boolean(
              args?.skipLocalHydration ?? args?.skip_local_hydration,
            ),
            forceRefresh: Boolean(
              args?.forceRefresh ?? args?.force_refresh ?? args?.force,
            ),
          });
        markBrowserCalendarSyncStatus({
          lastError: null,
          touchedSyncAt: true,
          fetchedEventCount: fetchedEventCount,
        });
        const changedCalendarBackedSessions =
          materializedSessionCount > 0 || processedCount > 0;
        await emit("sync-data-changed", {
          reason: "calendar-sync",
          domains: changedCalendarBackedSessions
            ? ["sessions", "accounts", "calendar"]
            : ["calendar"],
        });
        return processedCount as T;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        markBrowserCalendarSyncStatus({
          lastError: message,
          touchedSyncAt: true,
        });
        await emit("sync-data-changed", {
          reason: "calendar-sync-error",
          domains: ["calendar"],
        });
        if (!isCalendarRateLimitError(error)) {
          console.warn(
            "[platform] sync_calendar_event_times failed in browser:",
            error,
          );
        }
        return 0 as T;
      }
    }

    case "repair_account_people_sync": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const vaultId = String(args?.vaultId ?? "").trim();
      const accountIdOrSlug = String(args?.accountId ?? "").trim();
      if (!vaultId || !accountIdOrSlug) {
        return {
          people_count: 0,
          account_link_count: 0,
          session_link_count: 0,
        } as T;
      }

      const account = await getLocalAccountByIdOrSlug(accountIdOrSlug, vaultId);
      if (!account) {
        return {
          people_count: 0,
          account_link_count: 0,
          session_link_count: 0,
        } as T;
      }

      const accountPeople = (
        await localdb.getAllByIndex(
          localdb.STORE_ACCOUNT_PEOPLE,
          "by_account_id",
          account.id,
        )
      ).filter((row) => row.vault_id === vaultId && !row.deleted);

      const sessions = (
        await localdb.getAllByIndex(
          localdb.STORE_SESSIONS,
          "by_account_id",
          account.id,
        )
      ).filter((row) => row.vault_id === vaultId);

      const sessionPeopleRows = (
        await Promise.all(
          sessions.map((session) =>
            localdb.getAllByIndex(
              localdb.STORE_SESSION_PEOPLE,
              "by_session_id",
              session.id,
            ),
          ),
        )
      )
        .flat()
        .filter((row) => row.vault_id === vaultId && !row.deleted);

      const personIds = Array.from(
        new Set(
          [
            ...accountPeople.map((row) => row.person_id),
            ...sessionPeopleRows.map((row) => row.person_id),
          ].filter(Boolean),
        ),
      );
      const people = await Promise.all(
        personIds.map((personId) =>
          localdb.getById(localdb.STORE_PEOPLE, personId),
        ),
      );
      const peopleRecords = people.filter(
        (row): row is NonNullable<typeof row> =>
          Boolean(row && row.vault_id === vaultId && !row.deleted),
      );

      await Promise.all(
        peopleRecords.map((person) =>
          syncEngine.sendMutation({
            type: "person",
            action: "update",
            id: person.id,
            data: {
              vault_id: person.vault_id,
              canonical_email: person.canonical_email,
              name: person.name,
              title: person.title,
              is_internal: !!person.is_internal,
              internal_user_email: person.internal_user_email,
              created_at: person.created_at,
              updated_at: person.updated_at,
            },
          }),
        ),
      );

      await Promise.all(
        accountPeople.map((row) =>
          syncEngine.sendMutation({
            type: "account_person",
            action: "update",
            id: row.id,
            data: {
              vault_id: row.vault_id,
              account_id: row.account_id,
              person_id: row.person_id,
              override_role: row.override_role,
              created_at: row.created_at,
              updated_at: row.updated_at,
            },
          }),
        ),
      );

      await Promise.all(
        sessionPeopleRows.map((row) =>
          syncEngine.sendMutation({
            type: "session_person",
            action: "update",
            id: row.id,
            data: {
              vault_id: row.vault_id,
              session_id: row.session_id,
              person_id: row.person_id,
              response_status: row.response_status,
              is_self: !!row.is_self,
              attendees_omitted: !!row.attendees_omitted,
              source_event_id: row.source_event_id,
              created_at: row.created_at,
              updated_at: row.updated_at,
            },
          }),
        ),
      );

      return {
        people_count: peopleRecords.length,
        account_link_count: accountPeople.length,
        session_link_count: sessionPeopleRows.length,
      } as T;
    }

    case "open_session_by_link":
    case "open_account_by_link":
      return undefined as T;

    case "sign_out": {
      // Remove all user-scoped browser data before ending the server session.
      _cachedBrowserUserInfo = undefined;
      try {
        const localdb = await import("./sqlitedb");
        await localdb.destroyDB();
      } catch (error) {
        console.warn("[platform] Failed to destroy browser database during sign out", error);
      }
      localStorage.clear();
      sessionStorage.clear();
      if ("caches" in window) {
        try {
          const cacheNames = await window.caches.keys();
          await Promise.all(cacheNames.map((cacheName) => window.caches.delete(cacheName)));
        } catch (error) {
          console.warn("[platform] Failed to clear browser caches during sign out", error);
        }
      }
      try {
        await fetch(buildBrowserApiUrl("/api/auth/logout"), {
          credentials: "include",
        });
      } catch {
        /* ignore */
      }
      window.location.href = "/";
      return undefined as T;
    }

    case "get_all_accounts": {
      const activeVaultIds = getActiveVaultIdsFromWorkspaceConfig();
      if (activeVaultIds.length === 0) {
        return [] as T;
      }

      try {
        const localdb = await import("./sqlitedb");
        await localdb.ensureReady();
        const accounts = await localdb.getAll(localdb.STORE_ACCOUNTS);

        const activeVaultSet = new Set(activeVaultIds);
        const filtered = accounts.filter(
          (a) =>
            typeof a.vault_id === "string" && activeVaultSet.has(a.vault_id),
        );

        return filtered.map((a) => ({
          id: a.id,
          name: a.name,
          domain: a.domain,
          industry: a.industry,
          stage: a.stage,
          stage_entered_at: null,
          disqualified_reason: a.disqualified_reason,
          estimated_deal_size: a.estimated_deal_size,
          people_overrides: a.people_overrides,
          custom_properties: a.custom_properties,
          vault_id: a.vault_id,
          assignees: a.assignees,
          created_at: a.created_at,
          updated_at: a.updated_at,
        })) as T;
      } catch (error) {
        console.warn(
          "[platform] get_all_accounts local SQLite read failed",
          error,
        );
        throw error;
      }
    }

    case "fetch_page_title": {
      const url = args?.url as string;
      if (!url) return "" as T;
      try {
        const res = await fetch(
          `/api/sync/fetch-page-title?url=${encodeURIComponent(url)}`,
          { credentials: "include" },
        );
        if (res.ok) {
          return (await res.text()) as T;
        }
      } catch {
        /* fall through */
      }
      try {
        return new URL(url).hostname as T;
      } catch {
        return url as T;
      }
    }

    case "upload_note_image": {
      const vaultId = String(args?.vaultId ?? "").trim();
      if (!vaultId) throw new Error("A workspace is required for image uploads");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(vaultId)}/images/upload`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            file_name: String(args?.fileName ?? ""),
            content_type: String(args?.contentType ?? "application/octet-stream"),
            data_base64: String(args?.dataBase64 ?? ""),
          }),
        },
      );
      const payload = await parseJsonApiResponse<{ url: string }>(
        response,
        "Note image upload API",
      );
      return payload.url as T;
    }

    case "resolve_note_image": {
      const vaultId = String(args?.vaultId ?? "").trim();
      const imageUrl = String(args?.url ?? "").trim();
      if (!vaultId || !imageUrl) {
        throw new Error("A workspace and image URL are required");
      }
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(vaultId)}/images/resolve`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ url: imageUrl }),
        },
      );
      const payload = await parseJsonApiResponse<{ url: string }>(
        response,
        "Note image resolve API",
      );
      return payload.url as T;
    }

    case "upload_pinned_resource_file": {
      const vaultId = String(args?.vaultId ?? "").trim();
      if (!vaultId) throw new Error("A workspace is required for file uploads");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(vaultId)}/files/upload`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            file_name: String(args?.fileName ?? ""),
            content_type: String(
              args?.contentType ?? "application/octet-stream",
            ),
            data_base64: String(args?.dataBase64 ?? ""),
          }),
        },
      );
      const payload = await parseJsonApiResponse<{ url: string }>(
        response,
        "Pinned resource file upload API",
      );
      return payload.url as T;
    }

    case "delete_pinned_resource_files": {
      const vaultId = String(args?.vaultId ?? "").trim();
      if (!vaultId) throw new Error("A workspace is required for file deletion");
      const response = await fetch(
        `/api/sync/vault/${encodeURIComponent(vaultId)}/files/delete`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ urls: args?.urls ?? [] }),
        },
      );
      await parseJsonApiResponse<{ deleted_keys: string[] }>(
        response,
        "Pinned resource file delete API",
      );
      return undefined as T;
    }

    case "get_avatar":
      return null as T;

    case "get_calendar_event_by_id": {
      if (hasStoredCalendarAuthError()) {
        return null as T;
      }

      const eventId = String(args?.eventId ?? "").trim();
      if (!eventId) {
        return null as T;
      }

      try {
        return (await fetchBrowserCalendarEventById(eventId)) as T;
      } catch (error) {
        if (isCalendarAuthError(error)) {
          markBrowserCalendarSyncStatus({
            lastError:
              error instanceof Error ? error.message : String(error ?? ""),
          });
          return null as T;
        }
        console.warn(
          "[platform] get_calendar_event_by_id failed in browser:",
          error,
        );
        return null as T;
      }
    }

    case "get_sync_manager_status": {
      try {
        const { syncEngine } = await import("./syncEngine");
        const localdb = await import("./sqlitedb");
        const meta = await localdb.getSyncMeta("__server_seq");
        const engineStatus = syncEngine.getStatus();
        return {
          is_syncing: engineStatus === "syncing",
          last_synced_at: meta?.last_sync_at ?? 0,
          last_error: engineStatus === "error" ? "Sync failed" : null,
          calendar_sync_enabled: getStoredCalendarSyncEnabled(),
          status: engineStatus,
        } as T;
      } catch {
        return {
          is_syncing: false,
          last_synced_at: 0,
          last_error: null,
          calendar_sync_enabled: getStoredCalendarSyncEnabled(),
          status: "offline",
        } as T;
      }
    }

    case "get_browser_sqlite_health": {
      try {
        const localdb = await import("./sqlitedb");
        return (await localdb.getSqliteHealthReport()) as T;
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error ?? "Unknown error"),
        } as T;
      }
    }

    case "set_calendar_sync_enabled": {
      const enabled = Boolean(args?.enabled);
      setStoredCalendarSyncEnabled(enabled);
      return undefined as T;
    }

    case "get_chat_model":
      return null as T;
    case "get_realtime_status": {
      try {
        const { syncEngine } = await import("./syncEngine");
        const s = syncEngine.getStatus();
        return {
          connected: s === "synced",
          status:
            s === "synced"
              ? "authenticated"
              : s === "syncing"
                ? "connecting"
                : "disconnected",
          last_error: s === "error" ? "Sync failed" : null,
        } as T;
      } catch {
        return {
          connected: false,
          status: "disconnected",
          last_error: null,
        } as T;
      }
    }
    case "get_upcoming_calendar_events": {
      if (!getStoredCalendarSyncEnabled()) {
        return [] as T;
      }

      const maxResults = Number(args?.maxResults ?? args?.max_results ?? 25);
      try {
        return normalizeCalendarEventsPayload(
          await fetchBrowserUpcomingCalendarEvents(maxResults),
        ) as T;
      } catch (error) {
        console.warn(
          "[platform] get_upcoming_calendar_events failed in browser:",
          error,
        );
        return [] as T;
      }
    }
    case "get_account_email_sync_status": {
      const url = new URL(buildBrowserApiUrl("/api/auth/gmail/sync-status"));
      url.searchParams.set("vault_id", String(args?.vaultId ?? ""));
      url.searchParams.set("account_identifier", String(args?.accountIdentifier ?? ""));
      const response = await fetch(url, { credentials: "include", cache: "no-store", signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`Email sync status unavailable (${response.status})`);
      return await response.json() as T;
    }
    case "get_account_email_page": {
      const url = new URL(buildBrowserApiUrl("/api/auth/gmail/account-email-page"));
      url.searchParams.set("vault_id", String(args?.vaultId ?? ""));
      url.searchParams.set("account_identifier", String(args?.accountIdentifier ?? ""));
      if (args?.pageToken) url.searchParams.set("page_token", String(args.pageToken));
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(payload?.message || `Gmail conversations couldn't load (${response.status})`);
      }
      return await response.json() as T;
    }
    case "get_account_email_inline_image": {
      const url = new URL(
        buildBrowserApiUrl("/api/auth/gmail/account-email-inline-image"),
      );
      url.searchParams.set("vault_id", String(args?.vaultId ?? ""));
      url.searchParams.set(
        "account_identifier",
        String(args?.accountIdentifier ?? ""),
      );
      url.searchParams.set("thread_id", String(args?.threadId ?? ""));
      url.searchParams.set("message_id", String(args?.messageId ?? ""));
      url.searchParams.set(
        "attachment_id",
        String(args?.attachmentId ?? ""),
      );
      url.searchParams.set("content_id", String(args?.contentId ?? ""));
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(
          payload?.message ||
            `Gmail inline image couldn't load (${response.status})`,
        );
      }
      return (await response.json()) as T;
    }
    case "get_account_emails": {
      const vaultId = String(args?.vaultId ?? args?.vault_id ?? "").trim();
      const accountIdentifier = String(
        args?.accountIdentifier ?? args?.account_identifier ?? "",
      ).trim();
      const maxResults = Number(args?.maxResults ?? args?.max_results ?? 8);
      if (!vaultId || !accountIdentifier) {
        return [] as T;
      }
      return (await fetchBrowserAccountEmails(
        vaultId,
        accountIdentifier,
        maxResults,
        String(args?.threadId ?? args?.thread_id ?? "").trim() || undefined,
      )) as T;
    }
    case "list_profiles":
      return [] as T;

    case "get_org_users": {
      const orgId = String(args?.orgId ?? "").trim();
      if (!orgId) return [] as T;
      try {
        return (await fetchOrgUsers(orgId)) as T;
      } catch (error) {
        console.warn("[platform] get_org_users failed:", error);
        return [] as T;
      }
    }

    // ---- Account task mutations ----
    case "create_account_task": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const rawAccountId = args?.accountId;
      const accountIdOrSlug =
        rawAccountId == null ? "" : String(rawAccountId).trim();
      const acct = accountIdOrSlug
        ? await getLocalAccountByIdOrSlug(accountIdOrSlug)
        : null;
      // Resolved local account id, or null for accountless ("inbox") tasks.
      const resolvedAccountId: string | null =
        acct?.id ?? (accountIdOrSlug.length > 0 ? accountIdOrSlug : null);
      // Empty string on the wire means "no account" (matches server semantics
      // for nullable account_id on vault_account_tasks).
      const wireAccountId = resolvedAccountId ?? "";
      const vaultId = acct?.vault_id ?? await resolvePrimaryActiveVaultId();
      if (!vaultId) throw new Error("No active workspace available for task creation");

      const task: import("./sqlitedb").LocalAccountTask = {
        id,
        vault_id: vaultId,
        account_id: resolvedAccountId,
        title: (args?.title as string) ?? "",
        details: (args?.details as string) ?? null,
        due_date: (args?.dueDate as string) ?? null,
        status: (args?.status as string) ?? "todo",
        completed: 0,
        assignees: (args?.assignees as string[]) ?? [],
        crdt_state: bumpCrdtFields(
          null,
          [
            "account_id",
            "title",
            "details",
            "due_date",
            "status",
            "completed",
            "assignees",
          ],
          "web",
          now,
        ),
        created_at: now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_ACCOUNT_TASKS, task);
      await syncEngine.sendMutation({
        type: "account_task",
        action: "create",
        id,
        data: {
          vault_id: vaultId,
          account_id: wireAccountId,
          title: task.title,
          details: task.details,
          due_date: task.due_date,
          status: task.status,
          completed: false,
          assignees: task.assignees,
          crdt_state: task.crdt_state,
          created_at: now,
          updated_at: now,
        },
      });
      emitBrowserTaskDataChanged("account-task-created");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "update_account_task": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const taskId = String(args?.taskId ?? "");
      const rawAccountId = args?.accountId;
      const accountIdOrSlug =
        rawAccountId == null ? "" : String(rawAccountId).trim();
      const acct = accountIdOrSlug
        ? await getLocalAccountByIdOrSlug(accountIdOrSlug)
        : null;
      // Null for accountless ("inbox") tasks.
      const resolvedAccountId: string | null =
        acct?.id ?? (accountIdOrSlug.length > 0 ? accountIdOrSlug : null);
      // Empty string on the wire represents "no account".
      const wireAccountId = resolvedAccountId ?? "";

      const existing = await localdb.getById(
        localdb.STORE_ACCOUNT_TASKS,
        taskId,
      );
      const vaultId = acct?.vault_id ?? existing?.vault_id ?? await resolvePrimaryActiveVaultId();
      if (!vaultId) throw new Error("Task workspace scope is missing");
      const now = nextMonotonicUpdatedAt(existing?.updated_at);
      const title = (args?.title as string) ?? existing?.title ?? "";
      const details =
        (args?.details as string | undefined) !== undefined
          ? (args?.details as string | null)
          : (existing?.details ?? null);
      const dueDate =
        (args?.dueDate as string | undefined) !== undefined
          ? (args?.dueDate as string | null)
          : (existing?.due_date ?? null);
      const status = (args?.status as string) ?? existing?.status ?? "todo";
      const completed = (args?.completed as boolean) ? 1 : 0;

      const changedFields: string[] = [];
      if (resolvedAccountId !== (existing?.account_id ?? null))
        changedFields.push("account_id");
      if (title !== (existing?.title ?? "")) changedFields.push("title");
      if (details !== (existing?.details ?? null))
        changedFields.push("details");
      if (dueDate !== (existing?.due_date ?? null))
        changedFields.push("due_date");
      if (status !== (existing?.status ?? "todo")) changedFields.push("status");
      if (completed !== (existing?.completed ?? 0))
        changedFields.push("completed");

      const task: import("./sqlitedb").LocalAccountTask = {
        id: taskId,
        vault_id: vaultId,
        account_id: resolvedAccountId,
        title,
        details,
        due_date: dueDate,
        status,
        completed,
        assignees: existing?.assignees ?? [],
        crdt_state:
          changedFields.length > 0
            ? bumpCrdtFields(
                existing?.crdt_state ?? null,
                changedFields,
                "web",
                now,
              )
            : (existing?.crdt_state ?? null),
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_ACCOUNT_TASKS, task);
      await syncEngine.sendMutation({
        type: "account_task",
        action: "update",
        id: taskId,
        data: {
          vault_id: vaultId,
          account_id: wireAccountId,
          title: task.title,
          details: task.details,
          due_date: task.due_date,
          status: task.status,
          completed: !!task.completed,
          assignees: task.assignees,
          crdt_state: task.crdt_state,
          created_at: task.created_at,
          updated_at: now,
        },
      });
      emitBrowserTaskDataChanged("account-task-updated");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "update_task_assignees": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const taskId = String(args?.taskId ?? "");
      const assignees = (args?.assignees as string[]) ?? [];

      const existing = await localdb.getById(
        localdb.STORE_ACCOUNT_TASKS,
        taskId,
      );
      if (existing) {
        const now = nextMonotonicUpdatedAt(existing.updated_at);
        existing.assignees = assignees;
        existing.crdt_state = bumpCrdtFields(
          existing.crdt_state ?? null,
          ["assignees"],
          "web",
          now,
        );
        existing.updated_at = now;
        await localdb.put(localdb.STORE_ACCOUNT_TASKS, existing);
        await syncEngine.sendMutation({
          type: "account_task",
          action: "update",
          id: taskId,
          data: {
            // Wire format uses empty string for accountless tasks.
            account_id: existing.account_id ?? "",
            title: existing.title,
            details: existing.details,
            due_date: existing.due_date,
            status: existing.status,
            completed: !!existing.completed,
            assignees,
            crdt_state: existing.crdt_state,
            created_at: existing.created_at,
            updated_at: now,
          },
        });
        emitBrowserTaskDataChanged("account-task-assignees-updated");
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "delete_account_task": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const taskId = String(args?.taskId ?? "");
      await localdb.del(localdb.STORE_ACCOUNT_TASKS, taskId);
      await syncEngine.sendMutation({
        type: "account_task",
        action: "delete",
        id: taskId,
      });
      emitBrowserTaskDataChanged("account-task-deleted");
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    // ---- Account comment mutations ----
    case "add_account_comment": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const id = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const accountIdOrSlug = String(args?.accountId ?? "");
      const acct = await getLocalAccountByIdOrSlug(accountIdOrSlug);
      const accountId = acct?.id ?? accountIdOrSlug;

      const content = String(args?.content ?? "").trim();
      if (!content) {
        throw new Error("Comment cannot be empty");
      }

      const comment: import("./sqlitedb").LocalAccountComment = {
        id,
        account_id: accountId,
        parent_id: args?.parentId ? String(args.parentId) : null,
        author_email: _cachedBrowserUserInfo?.email ?? null,
        content,
        created_at: now,
        updated_at: now,
      };
      await localdb.put(localdb.STORE_ACCOUNT_COMMENTS, comment);
      await syncEngine.sendMutation({
        type: "account_comment",
        action: "create",
        id,
        data: {
          account_id: accountId,
          parent_id: comment.parent_id,
          author_email: comment.author_email,
          content: comment.content,
          created_at: now,
          updated_at: now,
        },
      });
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return id as T;
    }

    case "update_account_comment": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const commentId = String(args?.commentId ?? "");
      const content = String(args?.content ?? "").trim();
      if (!content) {
        throw new Error("Comment cannot be empty");
      }

      const existing = await localdb.getById(
        localdb.STORE_ACCOUNT_COMMENTS,
        commentId,
      );
      if (existing) {
        const now = nextMonotonicUpdatedAt(existing.updated_at);
        existing.content = content;
        existing.updated_at = now;
        await localdb.put(localdb.STORE_ACCOUNT_COMMENTS, existing);
        await syncEngine.sendMutation({
          type: "account_comment",
          action: "update",
          id: commentId,
          data: {
            account_id: existing.account_id,
            parent_id: existing.parent_id,
            author_email: existing.author_email,
            content,
            created_at: existing.created_at,
            updated_at: now,
          },
        });
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    case "delete_account_comment": {
      const localdb = await import("./sqlitedb");
      const { syncEngine } = await import("./syncEngine");
      const commentId = String(args?.commentId ?? "");

      // Cascade: delete child comments too (same pattern as desktop)
      const allComments = await localdb.getAll(localdb.STORE_ACCOUNT_COMMENTS);
      const toDelete = new Set<string>([commentId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const c of allComments) {
          if (c.parent_id && toDelete.has(c.parent_id) && !toDelete.has(c.id)) {
            toDelete.add(c.id);
            changed = true;
          }
        }
      }

      for (const delId of toDelete) {
        await localdb.del(localdb.STORE_ACCOUNT_COMMENTS, delId);
        await syncEngine.sendMutation({
          type: "account_comment",
          action: "delete",
          id: delId,
        });
      }
      window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
      return undefined as T;
    }

    // Desktop-only session tracking — browser has no global "current session"
    case "get_current_session_id":
      return null as T;

    case "find_session_by_calendar_event": {
      const localdb = await import("./sqlitedb");
      const eventId = String(args?.eventId ?? "").trim();
      if (!eventId) return null as T;
      const ownerEmail = await getBrowserUserEmailLowercase();
      const allSessions = await localdb.getAll(localdb.STORE_SESSIONS);
      const match = allSessions.find(
        (s) =>
          s.calendar_event_id === eventId &&
          calendarSessionOwnedBy(s, ownerEmail),
      );
      if (!match) return null as T;
      return { id: match.id, account_id: match.account_id } as T;
    }

    // ---- No-op commands (side-effect-only, desktop-only) ----
    case "set_current_session_id":
    case "set_presence_view":
    case "start_device_change_monitor":
    case "refresh_tray_menu_now":
    case "process_transcript_for_recommendations":
    case "track_telemetry_event":
    case "track_telemetry_performance":
    case "track_telemetry_error":
      return undefined as T;

    case "register_calendar_watch": {
      if (!getStoredCalendarSyncEnabled()) {
        return null as T;
      }

      try {
        const response = await fetch(
          buildBrowserApiUrl("/api/auth/calendar/watch"),
          {
            method: "POST",
            credentials: "include",
            headers: {
              Accept: "application/json",
            },
          },
        );

        if (!response.ok) {
          const detailsRaw = await response.text().catch(() => "");
          const details = previewApiResponseBody(detailsRaw);
          const routeMissing =
            response.status === 404 &&
            detailsRaw.toLowerCase().includes("unknown api route");

          if (routeMissing) {
            console.warn(
              "[platform] register_calendar_watch unavailable: backend route /api/auth/calendar/watch is missing. Restart or redeploy the server with the latest calendar watch endpoint.",
            );
            return null as T;
          }

          console.warn(
            "[platform] register_calendar_watch failed in browser:",
            details || `status ${response.status}`,
          );
          return null as T;
        }

        const payload = await parseJsonApiResponse<{
          expiration_ms?: number | null;
        }>(response, "Calendar watch API");
        return (
          typeof payload.expiration_ms === "number"
            ? payload.expiration_ms
            : null
        ) as T;
      } catch (error) {
        console.warn(
          "[platform] register_calendar_watch failed in browser:",
          error,
        );
        return null as T;
      }
    }

    case "auto_link_calendar_events": {
      if (!getStoredCalendarSyncEnabled()) {
        markBrowserCalendarSyncStatus({ lastError: null, touchedSyncAt: true });
        await emit("sync-data-changed", {
          reason: "calendar-sync-disabled",
          domains: ["calendar"],
        });
        return 0 as T;
      }

      try {
        const { processedCount, fetchedEventCount, materializedSessionCount } =
          await runBrowserServerCalendarSync(
            "auto-link",
            args?.calendarMetricsConfig ?? args?.calendar_metrics_config,
            {
              skipLocalHydration: Boolean(
                args?.skipLocalHydration ?? args?.skip_local_hydration,
              ),
              forceRefresh: Boolean(
                args?.forceRefresh ?? args?.force_refresh ?? args?.force,
              ),
            },
          );
        markBrowserCalendarSyncStatus({
          lastError: null,
          touchedSyncAt: true,
          fetchedEventCount: fetchedEventCount,
        });
        const changedCalendarBackedSessions =
          materializedSessionCount > 0 || processedCount > 0;
        await emit("sync-data-changed", {
          reason: "calendar-auto-link",
          domains: changedCalendarBackedSessions
            ? ["sessions", "accounts", "calendar"]
            : ["calendar"],
        });
        return processedCount as T;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        markBrowserCalendarSyncStatus({
          lastError: message,
          touchedSyncAt: true,
        });
        await emit("sync-data-changed", {
          reason: "calendar-auto-link-error",
          domains: ["calendar"],
        });
        console.warn(
          "[platform] auto_link_calendar_events failed in browser:",
          error,
        );
        return 0 as T;
      }
    }

    case "auto_link_calendar_events_detailed": {
      if (!getStoredCalendarSyncEnabled()) {
        markBrowserCalendarSyncStatus({ lastError: null, touchedSyncAt: true });
        await emit("sync-data-changed", {
          reason: "calendar-sync-disabled",
          domains: ["calendar"],
        });
        return {
          changed_session_count: 0,
          fetched_event_count: 0,
          materialized_session_count: 0,
        } as T;
      }

      try {
        const { processedCount, fetchedEventCount, materializedSessionCount } =
          await runBrowserServerCalendarSync(
            "auto-link",
            args?.calendarMetricsConfig ?? args?.calendar_metrics_config,
            {
              skipLocalHydration: Boolean(
                args?.skipLocalHydration ?? args?.skip_local_hydration,
              ),
              forceRefresh: Boolean(
                args?.forceRefresh ?? args?.force_refresh ?? args?.force,
              ),
            },
          );
        markBrowserCalendarSyncStatus({
          lastError: null,
          touchedSyncAt: true,
          fetchedEventCount,
        });
        const changedCalendarBackedSessions =
          materializedSessionCount > 0 || processedCount > 0;
        await emit("sync-data-changed", {
          reason: "calendar-auto-link",
          domains: changedCalendarBackedSessions
            ? ["sessions", "accounts", "calendar"]
            : ["calendar"],
        });
        return {
          changed_session_count: processedCount,
          fetched_event_count: fetchedEventCount,
          materialized_session_count: materializedSessionCount,
        } as T;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        markBrowserCalendarSyncStatus({
          lastError: message,
          touchedSyncAt: true,
        });
        await emit("sync-data-changed", {
          reason: "calendar-auto-link-error",
          domains: ["calendar"],
        });
        console.warn(
          "[platform] auto_link_calendar_events_detailed failed in browser:",
          error,
        );
        return {
          changed_session_count: 0,
          fetched_event_count: 0,
          materialized_session_count: 0,
        } as T;
      }
    }

    default:
      console.warn(`[platform] browser invoke unhandled: ${cmd}`, args);
      return undefined as T;
  }
}

// ---------------------------------------------------------------------------
// openUrl
// ---------------------------------------------------------------------------

/**
 * Open a URL in the default browser / a new tab.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-opener`.
 * - **Browser:** uses `window.open()`.
 */
export async function openUrl(url: string): Promise<void> {
  if (isDesktop()) {
    const { openUrl: tauriOpenUrl } = await import("@tauri-apps/plugin-opener");
    await tauriOpenUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

/**
 * Write text to the system clipboard.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-clipboard-manager`.
 * - **Browser:** uses `navigator.clipboard.writeText()`.
 */
export async function writeClipboardText(text: string | Promise<string>): Promise<void> {
  if (isDesktop()) {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(await text);
    return;
  }
  // WebKit requires the clipboard call during the click, before a private file
  // URL finishes resolving. ClipboardItem accepts the asynchronously built data.
  if (typeof text !== "string" && typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
    await navigator.clipboard.write([new ClipboardItem({
      "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })),
    })]);
    return;
  }
  await navigator.clipboard.writeText(await text);
}

// ---------------------------------------------------------------------------
// Dialog helpers
// ---------------------------------------------------------------------------

/**
 * Show a confirmation dialog (yes / no).
 *
 * - **Desktop:** uses `@tauri-apps/plugin-dialog` `ask()`.
 * - **Browser:** uses `window.confirm()`.
 */
export async function askDialog(
  message: string,
  options?: {
    title?: string;
    kind?: "info" | "warning" | "error";
    okLabel?: string;
    cancelLabel?: string;
  },
): Promise<boolean> {
  if (isDesktop()) {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    return ask(message, options);
  }
  return window.confirm(message);
}

/**
 * Show a file-open dialog.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-dialog` `open()`.
 * - **Browser:** uses an `<input type="file">` element.
 *
 * Returns the selected path(s) or null.
 */
export async function openDialog(
  options?: Record<string, unknown>,
): Promise<string | string[] | null> {
  if (isDesktop()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    return open(options as Parameters<typeof open>[0]);
  }
  // Browser fallback: not supported in webapp context (desktop-only feature)
  return null;
}

/**
 * Show a file-save dialog.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-dialog` `save()`.
 * - **Browser:** returns null (not applicable).
 */
export async function saveDialog(
  options?: Record<string, unknown>,
): Promise<string | null> {
  if (isDesktop()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    return save(options as Parameters<typeof save>[0]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Window helpers
// ---------------------------------------------------------------------------

/**
 * Show and focus the current window.
 *
 * - **Desktop:** uses `@tauri-apps/api/window` getCurrentWindow().
 * - **Browser:** no-op (already visible).
 */
export async function showAndFocusWindow(): Promise<void> {
  if (isDesktop()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    await win.show();
    await win.setFocus();
    return;
  }
  // Browser: window is already visible — no-op.
}

// ---------------------------------------------------------------------------
// Deep-link handler
// ---------------------------------------------------------------------------

/**
 * Register a handler for deep-link (custom-protocol) URLs.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-deep-link` `onOpenUrl()`.
 * - **Browser:** returns a no-op cleanup function (deep links are desktop-only).
 */
export async function onOpenUrl(
  handler: (urls: string[]) => void,
): Promise<() => void> {
  if (isDesktop()) {
    const { onOpenUrl: tauriOnOpenUrl } =
      await import("@tauri-apps/plugin-deep-link");
    return tauriOnOpenUrl(handler);
  }
  return () => {};
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------

/**
 * Listen to a Tauri event.
 *
 * - **Desktop:** delegates to `@tauri-apps/api/event` `listen()`.
 * - **Browser:** subscribes to the corresponding `ida:` CustomEvent on window.
 */
export async function listen<T = unknown>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<() => void> {
  if (isDesktop()) {
    const { listen: tauriListen } = await import("@tauri-apps/api/event");
    const unlisten = await tauriListen<T>(event, handler);
    let isDisposed = false;

    return () => {
      if (isDisposed) {
        return;
      }
      isDisposed = true;
      void Promise.resolve(unlisten()).catch(() => {
        // Listener may already be gone during fast route/window transitions.
      });
    };
  }
  // Browser: use a simple CustomEvent-based event bus.
  const listener = (e: Event) => {
    handler({ payload: (e as CustomEvent).detail as T });
  };
  window.addEventListener(`ida:${event}`, listener);
  return () => window.removeEventListener(`ida:${event}`, listener);
}

/**
 * Emit a Tauri event.
 *
 * - **Desktop:** delegates to `@tauri-apps/api/event` `emit()`.
 * - **Browser:** dispatches a CustomEvent on window.
 */
export async function emit(event: string, payload?: unknown): Promise<void> {
  if (isDesktop()) {
    const { emit: tauriEmit } = await import("@tauri-apps/api/event");
    await tauriEmit(event, payload);
    return;
  }
  window.dispatchEvent(new CustomEvent(`ida:${event}`, { detail: payload }));
}

// ---------------------------------------------------------------------------
// Window theme
// ---------------------------------------------------------------------------

/**
 * Sync native appearance and report whether the window has a glass backdrop.
 */
export async function setWindowTheme(theme: "light" | "dark", glass: boolean): Promise<boolean> {
  if (!isDesktop()) return false;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().setTheme(theme);
  return invoke<boolean>("set_window_glass", { enabled: glass });
}

// ---------------------------------------------------------------------------
// Monitor info
// ---------------------------------------------------------------------------

export interface MonitorInfo {
  scaleFactor: number;
  position: { x: number; y: number };
  size: { width: number; height: number };
}

/**
 * Get the current (or primary) monitor info.
 *
 * - **Desktop:** uses `@tauri-apps/api/window` currentMonitor / primaryMonitor.
 * - **Browser:** returns info derived from `window.screen`.
 */
export async function getMonitorInfo(): Promise<MonitorInfo | null> {
  if (isDesktop()) {
    const { currentMonitor, primaryMonitor } =
      await import("@tauri-apps/api/window");
    const monitor = (await currentMonitor()) ?? (await primaryMonitor());
    if (!monitor) return null;
    return {
      scaleFactor: monitor.scaleFactor || 1,
      position: { x: monitor.position.x, y: monitor.position.y },
      size: { width: monitor.size.width, height: monitor.size.height },
    };
  }
  return {
    scaleFactor: window.devicePixelRatio || 1,
    position: { x: 0, y: 0 },
    size: { width: window.screen.width, height: window.screen.height },
  };
}

// ---------------------------------------------------------------------------
// Webview window
// ---------------------------------------------------------------------------

/**
 * Create a new webview window.
 *
 * - **Desktop:** uses `@tauri-apps/api/webviewWindow` WebviewWindow.
 * - **Browser:** returns null (not applicable).
 */
export async function createWebviewWindow(
  label: string,
  options: Record<string, unknown>,
): Promise<{
  once: (event: string, handler: (e: unknown) => void) => void;
} | null> {
  if (isDesktop()) {
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    return new WebviewWindow(label, options);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Webview zoom
// ---------------------------------------------------------------------------

/** Apply desktop page zoom and lay out the native title bar at the same scale. */
export async function setWebviewZoom(factor: number): Promise<void> {
  if (isDesktop()) {
    await invoke("set_window_zoom", { factor });
  }
}

// ---------------------------------------------------------------------------
// Window label
// ---------------------------------------------------------------------------

/**
 * Get the current window label.
 *
 * - **Desktop:** uses `getCurrentWindow().label` (cached after first call).
 * - **Browser:** returns `"main"`.
 */
let _cachedWindowLabel: string | undefined;
export function getWindowLabel(): string {
  if (_cachedWindowLabel !== undefined) return _cachedWindowLabel;
  _cachedWindowLabel = "main";
  if (isDesktop()) {
    // Dynamic import is async, so we eagerly resolve it and cache.
    // On desktop the module is already bundled and available synchronously
    // via the Tauri internals, but we trigger an async import to stay
    // tree-shake-friendly. The first call returns "main" until resolved.
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      _cachedWindowLabel = getCurrentWindow().label;
    });
  }
  return _cachedWindowLabel;
}

/**
 * Asynchronously get the current window label (guaranteed accurate on first call).
 */
export async function getWindowLabelAsync(): Promise<string> {
  if (!isDesktop()) return "main";
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const label = getCurrentWindow().label;
  _cachedWindowLabel = label;
  return label;
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

/**
 * Relaunch the application.
 *
 * - **Desktop:** uses `@tauri-apps/plugin-process` relaunch().
 * - **Browser:** reloads the page.
 */
export async function relaunch(): Promise<void> {
  if (isDesktop()) {
    const { relaunch: tauriRelaunch } =
      await import("@tauri-apps/plugin-process");
    await tauriRelaunch();
    return;
  }
  window.location.reload();
}
