import { createAccountViewSessionMap } from "./accounts/accountViewSession";
import { SortMenuContent } from "../../packages/ui/src/SortMenu";
import { useState, useEffect, useLayoutEffect, useCallback, useDeferredValue, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { invoke, askDialog, listen, isDesktop, writeClipboardText } from "../lib/platform";
import { toast } from "sonner";
import { toastError } from "../utils/toastUtils";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useAccountsListQuery,
  useUpdateAccountAssigneesMutation,
  useUpdateAccountMutation,
} from "../hooks/queries/useAccountsQuery";
import { queryKeys } from "../lib/queryClient";
import { fetchWorkspaceUsers } from "../utils/workspaceUsers";
import { normalizeStageConfigs, stageNames } from "../utils/accountStages";
import { accountDomainMatchesPartnerDomains } from "../utils/accountDomains";
import { StageIcon as SharedStageIcon, stageIconColorStyle } from "./StageIcon";
import { PlusIcon, SearchIcon, CloseIcon, CheckIcon, EyeOffIcon, UserIcon, UsersIcon, NoAssigneeIcon, LinkIcon, EditIcon, TrashIcon, ResetIcon } from "./icons";
import { PiFunnelSimple } from "react-icons/pi";
import {
  LuArrowUpDown,
  LuColumns3,
  LuGalleryVerticalEnd,
  LuKanban,
  LuLayoutGrid,
  LuListFilter,
  LuPlus,
  LuRows3,
} from "react-icons/lu";
import { UserAvatar } from "./UserAvatar";
import { TaskAssigneePicker } from "./tasks/TaskAssigneePicker";
import { AccountModal } from "./AccountModal";
import { PresenceAvatars } from "./PresenceAvatars";
import type { Account, AccountPriority, AccountStage, AccountSummary, EntityId, NullableEntityId, OrgUser, StageConfig, UserInfo } from "../types";
import { ACCOUNT_PRIORITIES, PRIORITY_CONFIG } from "../types";
import { AccountsGrid, AccountsList, AccountsPipeline, focusAccountRowFromKeyboard, normalizeStageValue, type PipelineColumn } from "./accounts/AccountCardsLayouts";
import { isAccountCold } from "../utils/accountActivity";
import { compareAccountsByNextMeeting } from "../utils/accountSort";
import { InlineStageDropdown, InlinePriorityDropdown } from "./accounts/AccountInlineDropdowns";
import { PriorityIcon } from "./PriorityIcon";
import { createAccountPreferenceStorage, type AccountPreferenceStorage } from "./accounts/accountPreferences";
import { AccountFilterPillsBar } from "./accounts/AccountFilterPillsBar";
import { useResponsiveHeaderActionLabels } from "./shared/useResponsiveHeaderActionLabels";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionGroup } from "./HeaderActionGroup";
import { HeaderActionRow } from "./HeaderActionRow";
import { HeaderSearch } from "./HeaderSearch";
import { FilterMenu } from "./FilterMenu";
import {
  ALL_DEAL_RANGES,
  NO_PRIORITY,
  NO_STAGE,
  PROPERTY_FILTER_OPTIONS,
  isAccountScope,
  isAccountViewMode,
  isDealValueRange,
  isHasPropertyFilter,
  isPriorityFilter,
  isStageFilter,
  isStatusFilter,
  type AccountFiltersSnapshot,
  type AccountScope,
  type AccountViewMode,
  type DealValueRange,
  type FilterCategory,
  type HasPropertyFilter,
  type PriorityFilter,
  type StageFilter,
  type StatusFilter,
} from "./accounts/accountFilters";
import { normalizeAccountRouteSlug } from "../lib/accountRouting";
import { buildAccountViewShareLink } from "../utils/shareLinks";
import { isQualifiedAccount } from "../lib/prospects";
import "./shared/navigable-row.css";
import "./AccountCardsView.css";

type SortField = "last-meeting" | "next-meeting" | "name" | "meetings" | "duration" | "deal-value" | "stage" | "priority";
type SortDirection = "asc" | "desc";

const DEFAULT_ACCOUNT_SORT_FIELD: SortField = "next-meeting";
const DEFAULT_ACCOUNT_SORT_DIRECTION: SortDirection = "asc";
const ACCOUNT_SORT_OPTION_STORAGE_KEY = "accounts-sort-option";
const ACCOUNT_SCOPE_STORAGE_KEY = "accounts-scope";
const ACCOUNT_STATUS_FILTERS_STORAGE_KEY = "accounts-status-filters";
const ACCOUNT_STAGE_FILTERS_STORAGE_KEY = "accounts-stage-filters";
const ACCOUNT_PRIORITY_FILTERS_STORAGE_KEY = "accounts-priority-filters";
const ACCOUNT_DEAL_VALUE_FILTERS_STORAGE_KEY = "accounts-deal-value-filters";
const ACCOUNT_PROPERTY_FILTERS_STORAGE_KEY = "accounts-property-filters";
const ACCOUNT_ASSIGNEE_FILTERS_STORAGE_KEY = "accounts-assignee-filters";
const ACCOUNT_SORT_DEFAULT_MIGRATION_KEY = "accounts-sort-default-migration";
const ACCOUNT_DEAL_VALUE_DEFAULT_MIGRATION_KEY = "accounts-sort-deal-value-default-migration";
const LEGACY_ACCOUNT_SORT_DEFAULTS = new Set(["recent-desc", "last-meeting:desc"]);
const LEGACY_DEAL_VALUE_SORT_DEFAULTS = new Set(["deal-value-asc", "deal-value:asc"]);

const getInitialAccountScope = (storage: AccountPreferenceStorage): AccountScope => {
  try {
    const saved = storage.getItem(ACCOUNT_SCOPE_STORAGE_KEY);
    if (saved === "all" || saved === "mine") return saved;
  } catch {
    /* ignore */
  }
  return "mine";
};

const normalizeEmail = (value: string | null | undefined): string =>
  String(value ?? "").trim().toLowerCase();

const accountAssignedToUser = (account: Account, currentUserEmail: string): boolean =>
  (account.assignees ?? []).some((assignee) => normalizeEmail(assignee) === currentUserEmail);

const isSortField = (value: string): value is SortField =>
  value === "last-meeting" ||
  value === "next-meeting" ||
  value === "name" ||
  value === "meetings" ||
  value === "duration" ||
  value === "deal-value" ||
  value === "stage" ||
  value === "priority";

const getDefaultSortDirectionForField = (field: SortField): SortDirection => {
  switch (field) {
    case "next-meeting":
    case "name":
    case "stage":
    case "priority":
      return "asc";
    case "last-meeting":
    case "meetings":
    case "duration":
    case "deal-value":
      return "desc";
  }
};

const getInitialAccountSort = (storage: AccountPreferenceStorage): { field: SortField; direction: SortDirection } => {
  const fallback = {
    field: DEFAULT_ACCOUNT_SORT_FIELD,
    direction: DEFAULT_ACCOUNT_SORT_DIRECTION,
  };

  try {
    const saved = storage.getItem(ACCOUNT_SORT_OPTION_STORAGE_KEY);
    const hasMigratedDefault = storage.getItem(ACCOUNT_SORT_DEFAULT_MIGRATION_KEY) === "soonest";
    const hasMigratedDealValueDefault =
      storage.getItem(ACCOUNT_DEAL_VALUE_DEFAULT_MIGRATION_KEY) === "highest";
    const markDefaultMigrated = () => {
      storage.setItem(ACCOUNT_SORT_DEFAULT_MIGRATION_KEY, "soonest");
    };
    const markDealValueDefaultMigrated = () => {
      storage.setItem(ACCOUNT_DEAL_VALUE_DEFAULT_MIGRATION_KEY, "highest");
    };
    const writeDefaultSort = () => {
      storage.setItem(
        ACCOUNT_SORT_OPTION_STORAGE_KEY,
        `${fallback.field}:${fallback.direction}`,
      );
      markDefaultMigrated();
    };

    if (!saved) {
      writeDefaultSort();
      return fallback;
    }

    if (!hasMigratedDefault && LEGACY_ACCOUNT_SORT_DEFAULTS.has(saved)) {
      writeDefaultSort();
      return fallback;
    }

    if (!hasMigratedDealValueDefault && LEGACY_DEAL_VALUE_SORT_DEFAULTS.has(saved)) {
      storage.setItem(ACCOUNT_SORT_OPTION_STORAGE_KEY, "deal-value:desc");
      markDefaultMigrated();
      markDealValueDefaultMigrated();
      return { field: "deal-value", direction: "desc" };
    }

    if (saved.includes(":")) {
      const [field, direction] = saved.split(":");
      if (isSortField(field)) {
        markDefaultMigrated();
        return {
          field,
          direction:
            direction === "asc" || direction === "desc"
              ? direction
              : getDefaultSortDirectionForField(field),
        };
      }
    }

    switch (saved) {
      case "recent-asc":
        markDefaultMigrated();
        return { field: "last-meeting", direction: "asc" };
      case "next-meeting-asc":
        markDefaultMigrated();
        return { field: "next-meeting", direction: "asc" };
      case "next-meeting-desc":
        markDefaultMigrated();
        return { field: "next-meeting", direction: "desc" };
      case "name-asc":
        markDefaultMigrated();
        return { field: "name", direction: "asc" };
      case "name-desc":
        markDefaultMigrated();
        return { field: "name", direction: "desc" };
      case "meetings-asc":
        markDefaultMigrated();
        return { field: "meetings", direction: "asc" };
      case "meetings-desc":
        markDefaultMigrated();
        return { field: "meetings", direction: "desc" };
      case "duration-asc":
        markDefaultMigrated();
        return { field: "duration", direction: "asc" };
      case "duration-desc":
        markDefaultMigrated();
        return { field: "duration", direction: "desc" };
      case "deal-value-asc":
        markDefaultMigrated();
        return { field: "deal-value", direction: "asc" };
      case "deal-value-desc":
        markDefaultMigrated();
        return { field: "deal-value", direction: "desc" };
      default:
        writeDefaultSort();
        return fallback;
    }
  } catch {
    return fallback;
  }
};

const FILTER_CATEGORIES: { key: FilterCategory; label: string; icon: React.ReactNode }[] = [
  { key: "scope", label: "Scope", icon: <UsersIcon width={12} height={12} /> },
  { key: "status", label: "Status", icon: "○" },
  { key: "stage", label: "Stage", icon: "◐" },
  { key: "priority", label: "Priority", icon: "▲" },
  { key: "deal-value", label: "Deal Value", icon: "$" },
  { key: "has-property", label: "Has Property", icon: "✓" },
  { key: "assignee", label: "Assignee", icon: <UserIcon width={12} height={12} /> },
];

const UNASSIGNED_FILTER = "__unassigned__";
const ACCOUNT_VIEW_STORAGE_PREFIX = "ida:account-views:v1:";
const ACCOUNT_VIEW_HASH_PREFIX = "accountView=";
const ACCOUNT_VIEW_SNAPSHOT_VERSION = 1;

interface AccountViewSnapshot {
  version: 1;
  searchQuery: string;
  accountScope: AccountScope;
  sort: {
    field: SortField;
    direction: SortDirection;
  };
  viewMode: AccountViewMode;
  hiddenColumns: string[];
  filters: AccountFiltersSnapshot;
}

interface SavedAccountView {
  id: string;
  slug: string;
  name: string;
  description: string;
  snapshot: AccountViewSnapshot;
  createdAt: number;
  updatedAt: number;
}

type AccountViewDraftMode = "create" | "edit-details" | null;

interface AccountViewLocalOverrides {
  routeSlug: string;
  searchQuery?: string;
  accountScope?: AccountScope;
  sort?: Partial<AccountViewSnapshot["sort"]>;
  viewMode?: AccountViewMode;
  hiddenColumns?: string[];
  filters?: Partial<AccountFiltersSnapshot>;
}

const createEmptyAccountFilters = (): AccountFiltersSnapshot => ({
  status: [],
  stage: [],
  priority: [],
  dealValue: [],
  property: [],
  assignee: [],
});

const sortStrings = <T extends string>(values: Iterable<T>): T[] =>
  Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));

const isSortDirection = (value: unknown): value is SortDirection =>
  value === "asc" || value === "desc";

const sanitizeString = (value: unknown, maxLength: number): string =>
  typeof value === "string" ? value.trim().slice(0, maxLength) : "";

const sanitizeArray = <T extends string>(
  value: unknown,
  predicate: (entry: unknown) => entry is T,
): T[] => {
  if (!Array.isArray(value)) return [];
  return sortStrings(value.filter(predicate));
};

const sanitizeAssigneeFilters = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return sortStrings(
    value
      .map((entry) => String(entry ?? "").trim().toLowerCase())
      .filter((entry) => entry.length > 0 && entry.length <= 320),
  );
};

const readStoredFilterSet = <T extends string>(
  storage: AccountPreferenceStorage,
  storageKey: string,
  predicate: (entry: unknown) => entry is T,
): Set<T> => {
  try {
    const saved = storage.getItem(storageKey);
    if (!saved) return new Set<T>();
    return new Set(sanitizeArray(JSON.parse(saved), predicate));
  } catch {
    return new Set<T>();
  }
};

const readStoredAssigneeFilterSet = (storage: AccountPreferenceStorage, storageKey: string): Set<string> => {
  try {
    const saved = storage.getItem(storageKey);
    if (!saved) return new Set<string>();
    return new Set(sanitizeAssigneeFilters(JSON.parse(saved)));
  } catch {
    return new Set<string>();
  }
};

const normalizeAccountViewSnapshot = (snapshot: AccountViewSnapshot): AccountViewSnapshot => ({
  version: ACCOUNT_VIEW_SNAPSHOT_VERSION,
  searchQuery: sanitizeString(snapshot.searchQuery, 160),
  accountScope: snapshot.accountScope,
  sort: {
    field: snapshot.sort.field,
    direction: snapshot.sort.direction,
  },
  viewMode: snapshot.viewMode,
  hiddenColumns: sortStrings(snapshot.hiddenColumns.map((entry) => entry.trim()).filter(Boolean)),
  filters: {
    status: sortStrings(snapshot.filters.status),
    stage: sortStrings(snapshot.filters.stage),
    priority: sortStrings(snapshot.filters.priority),
    dealValue: sortStrings(snapshot.filters.dealValue),
    property: sortStrings(snapshot.filters.property),
    assignee: sortStrings(snapshot.filters.assignee),
  },
});

const parseAccountViewSnapshot = (value: unknown): AccountViewSnapshot | null => {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const sort = record.sort && typeof record.sort === "object"
    ? (record.sort as Record<string, unknown>)
    : {};
  const filters = record.filters && typeof record.filters === "object"
    ? (record.filters as Record<string, unknown>)
    : {};
  const sortField = typeof sort.field === "string" && isSortField(sort.field)
    ? sort.field
    : DEFAULT_ACCOUNT_SORT_FIELD;
  const sortDirection = isSortDirection(sort.direction)
    ? sort.direction
    : getDefaultSortDirectionForField(sortField);
  const viewMode = isAccountViewMode(record.viewMode) ? record.viewMode : "grid";
  const accountScope = isAccountScope(record.accountScope) ? record.accountScope : "mine";
  const hiddenColumns = Array.isArray(record.hiddenColumns)
    ? sortStrings(
        record.hiddenColumns
          .map((entry) => String(entry ?? "").trim())
          .filter((entry) => entry.length > 0 && entry.length <= 120),
      )
    : [];

  return normalizeAccountViewSnapshot({
    version: ACCOUNT_VIEW_SNAPSHOT_VERSION,
    searchQuery: sanitizeString(record.searchQuery, 160),
    accountScope,
    sort: {
      field: sortField,
      direction: sortDirection,
    },
    viewMode,
    hiddenColumns,
    filters: {
      status: sanitizeArray(filters.status, isStatusFilter),
      stage: sanitizeArray(filters.stage, isStageFilter),
      priority: sanitizeArray(filters.priority, isPriorityFilter),
      dealValue: sanitizeArray(filters.dealValue, isDealValueRange),
      property: sanitizeArray(filters.property, isHasPropertyFilter),
      assignee: sanitizeAssigneeFilters(filters.assignee),
    },
  });
};

const snapshotsEqual = (
  left: AccountViewSnapshot | null | undefined,
  right: AccountViewSnapshot | null | undefined,
): boolean => {
  if (!left || !right) return false;
  return JSON.stringify(normalizeAccountViewSnapshot(left)) === JSON.stringify(normalizeAccountViewSnapshot(right));
};

const encodeAccountViewPayload = (view: Pick<SavedAccountView, "name" | "description" | "snapshot">): string => {
  const json = JSON.stringify({
    version: ACCOUNT_VIEW_SNAPSHOT_VERSION,
    name: view.name,
    description: view.description,
    snapshot: normalizeAccountViewSnapshot(view.snapshot),
  });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const decodeAccountViewPayload = (encoded: string): SavedAccountView | null => {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/").padEnd(
      Math.ceil(encoded.length / 4) * 4,
      "=",
    );
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const snapshot = parseAccountViewSnapshot(parsed.snapshot);
    if (!snapshot) return null;
    const now = Date.now();
    const name = sanitizeString(parsed.name, 80) || "Shared view";
    const slug = normalizeAccountRouteSlug(name) || "shared-view";
    return {
      id: `shared-${now.toString(36)}`,
      slug,
      name,
      description: sanitizeString(parsed.description, 240),
      snapshot,
      createdAt: now,
      updatedAt: now,
    };
  } catch {
    return null;
  }
};

const readAccountViewFromHash = (routeSlug: string | null): SavedAccountView | null => {
  if (typeof window === "undefined" || !routeSlug) return null;
  const hash = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  if (!hash.startsWith(ACCOUNT_VIEW_HASH_PREFIX)) return null;
  const decoded = decodeAccountViewPayload(hash.slice(ACCOUNT_VIEW_HASH_PREFIX.length));
  if (!decoded) return null;
  return {
    ...decoded,
    slug: normalizeAccountRouteSlug(routeSlug) || decoded.slug,
  };
};

const buildAccountViewHash = (view: Pick<SavedAccountView, "name" | "description" | "snapshot">): string =>
  `#${ACCOUNT_VIEW_HASH_PREFIX}${encodeAccountViewPayload(view)}`;

const clearAccountViewHashFromLocation = () => {
  if (typeof window === "undefined") return;
  const hash = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  if (!hash.startsWith(ACCOUNT_VIEW_HASH_PREFIX)) return;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${window.location.search}`,
  );
};

const readSavedAccountViews = (storageKey: string): SavedAccountView[] => {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): SavedAccountView[] => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      const snapshot = parseAccountViewSnapshot(record.snapshot);
      const name = sanitizeString(record.name, 80);
      const slug = normalizeAccountRouteSlug(record.slug as string) || normalizeAccountRouteSlug(name);
      if (!snapshot || !name || !slug) return [];
      return [{
        id: sanitizeString(record.id, 80) || crypto.randomUUID(),
        slug,
        name,
        description: sanitizeString(record.description, 240),
        snapshot,
        createdAt: Number(record.createdAt) || Date.now(),
        updatedAt: Number(record.updatedAt) || Date.now(),
      }];
    }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
};

const writeSavedAccountViews = (storageKey: string, views: SavedAccountView[]) => {
  localStorage.setItem(storageKey, JSON.stringify(views));
};

const createUniqueAccountViewSlug = (
  name: string,
  existingViews: readonly SavedAccountView[],
  ignoredViewId?: string | null,
): string => {
  const base = normalizeAccountRouteSlug(name) || "account-view";
  const used = new Set(
    existingViews
      .filter((view) => view.id !== ignoredViewId)
      .map((view) => normalizeAccountRouteSlug(view.slug)),
  );
  if (!used.has(base)) return base;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
};

const suggestAccountViewName = (snapshot: AccountViewSnapshot): string => {
  if (snapshot.searchQuery) return `Search: ${snapshot.searchQuery}`;
  if (snapshot.filters.stage.length === 1) return `${snapshot.filters.stage[0]} accounts`;
  if (snapshot.filters.priority.length === 1) return `${snapshot.filters.priority[0]} priority`;
  if (snapshot.accountScope === "mine") return "My accounts";
  return "Workspace accounts";
};

// Helper to get deal value range for an account
const getDealValueRange = (dealSize: number | null | undefined): DealValueRange => {
  if (dealSize === null || dealSize === undefined) return "No Value";
  if (dealSize < 10000) return "$0-$10k";
  if (dealSize < 50000) return "$10k-$50k";
  if (dealSize < 100000) return "$50k-$100k";
  return "$100k+";
};

interface AccountCardsViewProps {
  prospectsEnabled: boolean;
  onViewAccount: (accountId: EntityId) => void;
  onSelectAccount?: (accountId: NullableEntityId) => void;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  createAccountRequest?: number;
  emptyStateReady?: boolean;
  activeAccountViewSlug?: string | null;
  activeVaultSlug?: string | null;
  onNavigateToAccountView?: (
    viewSlug: string | null,
    options?: { replace?: boolean },
  ) => void;
}

interface WorkspaceConfig {
  active_vaults: Array<{ vault_id: string }>;
  account_stages?: StageConfig[] | string[];
  calendar_domain_rules?: {
    partner_domains?: string[] | string | null;
  } | null;
}

export function AccountCardsView(props: AccountCardsViewProps) {
  const {
    data: workspaceConfig,
    isPending: isWorkspaceConfigPending,
  } = useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });
  const workspaceId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

  // Reset filters, current-list snapshots, named-view drafts, and open menus
  // together before rendering a different workspace's accounts.
  return (
    <WorkspaceAccountCardsView
      key={workspaceId ?? "unresolved"}
      {...props}
      workspaceConfig={workspaceConfig}
      isWorkspaceConfigPending={isWorkspaceConfigPending}
    />
  );
}

function WorkspaceAccountCardsView({
  prospectsEnabled,
  onViewAccount,
  assigneeAvatarStyle,
  createAccountRequest,
  emptyStateReady = true,
  activeAccountViewSlug = null,
  activeVaultSlug = null,
  onNavigateToAccountView,
  workspaceConfig,
  isWorkspaceConfigPending,
}: AccountCardsViewProps & {
  workspaceConfig: WorkspaceConfig | undefined;
  isWorkspaceConfigPending: boolean;
}) {
  const activeWorkspaceVaultId = workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const accountPreferences = useMemo(
    () => createAccountPreferenceStorage(localStorage, activeWorkspaceVaultId),
    [activeWorkspaceVaultId],
  );
  const MOBILE_ACCOUNTS_BREAKPOINT = 900;
  const queryClient = useQueryClient();
  const updateAccountMutation = useUpdateAccountMutation();
  const updateAccountAssigneesMutation = useUpdateAccountAssigneesMutation();
  const didKickoffCalendarSyncRef = useRef(false);
  const prevNextMeetingRef = useRef<Map<EntityId, number | null>>(new Map());
  const highlightTimeoutRef = useRef<number | null>(null);
  const viewDropdownRef = useRef<HTMLDivElement>(null);
  const missingViewToastRef = useRef<string | null>(null);
  const hydratedAccountViewKeyRef = useRef<string | null>(null);
  const hydratedAccountViewDraftKeyRef = useRef<string | null>(null);
  const accountViewDrafts = useMemo(() => createAccountViewSessionMap(
    sessionStorage,
    activeWorkspaceVaultId ? `ida:account-view-drafts:v1:${encodeURIComponent(activeWorkspaceVaultId)}` : null,
    parseAccountViewSnapshot,
  ), [activeWorkspaceVaultId]);
  const accountViewDraftsRef = useRef(accountViewDrafts);
  const applyingAccountViewSnapshotRef = useRef<AccountViewSnapshot | null>(null);
  const accountViewLocalOverridesRef = useRef<AccountViewLocalOverrides | null>(null);
  const currentAccountListSnapshotRef = useRef<AccountViewSnapshot | null>(null);
  const normalizedActiveAccountViewSlug = useMemo(
    () => normalizeAccountRouteSlug(activeAccountViewSlug),
    [activeAccountViewSlug],
  );
  const [nextMeetingHighlights, setNextMeetingHighlights] = useState<Set<EntityId>>(new Set());
  const [savedAccountViews, setSavedAccountViews] = useState<SavedAccountView[]>([]);
  const [savedAccountViewsLoaded, setSavedAccountViewsLoaded] = useState(false);
  const [loadedAccountViewsStorageKey, setLoadedAccountViewsStorageKey] = useState<
    string | null | undefined
  >(undefined);
  const [sharedAccountView, setSharedAccountView] = useState<SavedAccountView | null>(null);
  const [showViewDropdown, setShowViewDropdown] = useState(false);
  const [accountViewDraftMode, setAccountViewDraftMode] = useState<AccountViewDraftMode>(null);
  const [accountViewDraftName, setAccountViewDraftName] = useState("");
  const [accountViewDraftDescription, setAccountViewDraftDescription] = useState("");
  const [accountViewDraftTargetId, setAccountViewDraftTargetId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState(() => accountPreferences.getItem("accounts-search-query") ?? "");
  const [showModal, setShowModal] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [isBaseEmptyConfirmed, setIsBaseEmptyConfirmed] = useState(false);
  const [isSyncSettledForEmptyState, setIsSyncSettledForEmptyState] = useState(true);
  const [viewMode, setViewMode] = useState<"grid" | "list" | "pipeline">(() => {
    const saved = accountPreferences.getItem("accounts-view-mode");
    const isMobileWebapp =
      typeof window !== "undefined" &&
      !isDesktop() &&
      window.innerWidth <= MOBILE_ACCOUNTS_BREAKPOINT;
    if (saved === "grid" || saved === "list" || saved === "pipeline") {
      if (isMobileWebapp && saved !== "grid") {
        return "grid";
      }
      return saved;
    }
    return "grid";
  });
  const [isNarrowMobileLayout, setIsNarrowMobileLayout] = useState(() => {
    if (typeof window === "undefined") return false;
    return !isDesktop() && window.innerWidth <= MOBILE_ACCOUNTS_BREAKPOINT;
  });
  const {
    headerRef: accountsHeaderRef,
    showTextLabels: showFullHeaderActionLabels,
  } = useResponsiveHeaderActionLabels<HTMLDivElement>(960);
  const [gridHoverReady, setGridHoverReady] = useState(viewMode !== "grid");
  const [sortField, setSortField] = useState<SortField>(() => {
    return getInitialAccountSort(accountPreferences).field;
  });
  const [sortDirection, setSortDirection] = useState<SortDirection>(() => {
    return getInitialAccountSort(accountPreferences).direction;
  });

  useEffect(() => {
    if (!createAccountRequest) return;
    setEditingAccount(null);
    setShowModal(true);
  }, [createAccountRequest]);

  useEffect(() => {
    if (isDesktop()) return;

    const handleResize = () => {
      const nextIsNarrow = window.innerWidth <= MOBILE_ACCOUNTS_BREAKPOINT;
      setIsNarrowMobileLayout(nextIsNarrow);
      if (nextIsNarrow && viewMode !== "grid") {
        setViewMode("grid");
      }
    };

    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [MOBILE_ACCOUNTS_BREAKPOINT, viewMode]);

  const { data: currentUserInfo } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });
  const currentUserEmail = useMemo(
    () => normalizeEmail(currentUserInfo?.email) || null,
    [currentUserInfo?.email],
  );
  const accountViewsStorageKey = activeWorkspaceVaultId
    ? `${ACCOUNT_VIEW_STORAGE_PREFIX}${activeWorkspaceVaultId}`
    : null;
  const configuredStageConfigs = useMemo<StageConfig[]>(
    () => normalizeStageConfigs(workspaceConfig?.account_stages ?? null),
    [workspaceConfig?.account_stages]
  );
  const configuredStages = useMemo<AccountStage[]>(
    () => stageNames(configuredStageConfigs),
    [configuredStageConfigs]
  );
  const partnerDomains = useMemo(() => {
    const rawDomains = workspaceConfig?.calendar_domain_rules?.partner_domains;
    if (Array.isArray(rawDomains)) {
      return rawDomains;
    }
    if (typeof rawDomains === "string") {
      return rawDomains.split(/[,\n;]/);
    }
    return [];
  }, [workspaceConfig?.calendar_domain_rules?.partner_domains]);
  const isPartnerAccount = useCallback(
    (account: Account) => accountDomainMatchesPartnerDomains(account.domain, partnerDomains),
    [partnerDomains],
  );
  const stageSortOrder = configuredStages;
  const allStages = useMemo<StageFilter[]>(() => [NO_STAGE, ...configuredStages], [configuredStages]);
  const workspaceUsersProfileKey = currentUserInfo?.email?.toLowerCase() || "unknown";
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
        name: currentUserInfo.name || user.name || currentUserInfo.email,
        picture: currentUserInfo.picture || user.picture || null,
      };
    });
    const exists = merged.some((user) => user.email.toLowerCase() === normalizedEmail);
    if (exists) return merged;
    return [
      {
        email: currentUserInfo.email,
        name: currentUserInfo.name || currentUserInfo.email,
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

  const assigneeNameOverrides = useMemo<Record<string, string>>(() => ({}), []);

  const getAssigneeDisplayName = useCallback(
    (email: string) => {
      const normalized = email.toLowerCase();
      const override = assigneeNameOverrides[normalized];
      const user = orgUsersByEmail.get(normalized);
      if (currentUserInfo && normalized === currentUserInfo.email.toLowerCase()) {
        return override || currentUserInfo.name || user?.name || email;
      }
      return override || user?.name || email;
    },
    [assigneeNameOverrides, currentUserInfo, orgUsersByEmail]
  );

  // Linear-style filter state
  const [statusFilters, setStatusFilters] = useState<Set<StatusFilter>>(() =>
    readStoredFilterSet(accountPreferences, ACCOUNT_STATUS_FILTERS_STORAGE_KEY, isStatusFilter)
  );
  const [stageFilters, setStageFilters] = useState<Set<StageFilter>>(() =>
    readStoredFilterSet(accountPreferences, ACCOUNT_STAGE_FILTERS_STORAGE_KEY, isStageFilter)
  );
  const [priorityFilters, setPriorityFilters] = useState<Set<PriorityFilter>>(() =>
    readStoredFilterSet(accountPreferences, ACCOUNT_PRIORITY_FILTERS_STORAGE_KEY, isPriorityFilter)
  );
  const [dealValueFilters, setDealValueFilters] = useState<Set<DealValueRange>>(() =>
    readStoredFilterSet(accountPreferences, ACCOUNT_DEAL_VALUE_FILTERS_STORAGE_KEY, isDealValueRange)
  );
  const [propertyFilters, setPropertyFilters] = useState<Set<HasPropertyFilter>>(() =>
    readStoredFilterSet(accountPreferences, ACCOUNT_PROPERTY_FILTERS_STORAGE_KEY, isHasPropertyFilter)
  );
  const [assigneeFilters, setAssigneeFilters] = useState<Set<string>>(() =>
    readStoredAssigneeFilterSet(accountPreferences, ACCOUNT_ASSIGNEE_FILTERS_STORAGE_KEY)
  );
  const [accountScope, setAccountScope] = useState<AccountScope>(() => getInitialAccountScope(accountPreferences));

  // Filter UI state
  const [showFilterMenu, setShowFilterMenu] = useState(false);
  const [assigneeSearchQuery, setAssigneeSearchQuery] = useState("");

  const closeAccountFilterMenu = useCallback(() => {
    setShowFilterMenu(false);
    setAssigneeSearchQuery("");
  }, []);

  const ASSIGNEE_SEARCH_THRESHOLD = 0;
  const [stageDropdownAnchorRect, setStageDropdownAnchorRect] = useState<
    { top: number; bottom: number; left: number; right: number } | null
  >(null);

  const getSafeViewportBottom = useCallback((): number => {
    const padding = 8;
    const bottomBar = document.querySelector(".bottom-bar") as HTMLElement | null;
    const bottomBarTop = bottomBar ? bottomBar.getBoundingClientRect().top : window.innerHeight;
    const safeBottom = bottomBarTop > 0 ? bottomBarTop : window.innerHeight;
    return Math.max(padding, safeBottom - padding);
  }, []);

  const computeMenuPosition = useCallback(
    (anchorRect: DOMRect, menuWidth: number) => {
      const viewportWidth = window.innerWidth;
      const viewportPadding = 8;
      const gap = 4;
      const safeBottom = getSafeViewportBottom();

      const availableBelow = safeBottom - (anchorRect.bottom + gap);
      const availableAbove = anchorRect.top - gap - viewportPadding;
      const openAbove = availableBelow < 160 && availableAbove > availableBelow;
      const availableHeight = openAbove ? availableAbove : availableBelow;
      const maxHeight = Math.max(0, Math.min(360, availableHeight));

      const top = openAbove
        ? Math.max(viewportPadding, anchorRect.top - gap - maxHeight)
        : Math.min(
            Math.max(viewportPadding, anchorRect.bottom + gap),
            safeBottom - maxHeight,
          );

      const desiredLeft = anchorRect.right - menuWidth;
      const left = Math.min(
        Math.max(viewportPadding, desiredLeft),
        viewportWidth - menuWidth - viewportPadding,
      );

      return { top, left, maxHeight };
    },
    [getSafeViewportBottom],
  );

  const updateAccountAssignees = useCallback(async (accountId: number | string, nextAssignees: string[]) => {
    const dedupedAssignees = Array.from(
      new Set(nextAssignees.map((a) => a.trim()).filter(Boolean))
    );

    try {
      await updateAccountAssigneesMutation.mutateAsync({
        accountId,
        assignees: dedupedAssignees,
      });
    } catch (error) {
      console.error("Failed to update assignees:", error);
      toastError("Failed to update assignees");
    }
  }, [updateAccountAssigneesMutation]);

  // Inline stage dropdown state
  const [stageDropdownAccountId, setStageDropdownAccountId] = useState<NullableEntityId>(null);
  const [stageDropdownPos, setStageDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [stageDropdownShouldAutoFocus, setStageDropdownShouldAutoFocus] = useState(true);
  const [stageDropdownPlacement, setStageDropdownPlacement] = useState<"dropdown" | "submenu">("dropdown");
  const stageDropdownRef = useRef<HTMLDivElement>(null);
  const stageDropdownTriggerRef = useRef<HTMLElement | null>(null);
  const stageDropdownHoverCloseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Inline priority dropdown state
  const [priorityDropdownAccountId, setPriorityDropdownAccountId] = useState<NullableEntityId>(null);
  const [priorityDropdownPos, setPriorityDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const priorityDropdownRef = useRef<HTMLDivElement>(null);

  // Inline assignee dropdown state
  const [assigneeDropdownAccountId, setAssigneeDropdownAccountId] = useState<NullableEntityId>(null);

  const [showStageDisqualifiedSubmenu, setShowStageDisqualifiedSubmenu] = useState(false);
  const [stageDisqualifiedSubmenuPos, setStageDisqualifiedSubmenuPos] = useState<{ top: number; left: number; maxHeight: number | null } | null>(null);
  const [stageDisqualifiedSubmenuSide, setStageDisqualifiedSubmenuSide] = useState<"left" | "right">("right");
  const stageDisqualifiedAnchorRef = useRef<HTMLButtonElement>(null);
  const stageDisqualifiedSubmenuPortalRef = useRef<HTMLDivElement>(null);
  const [stageDisqualifiedAnchorRect, setStageDisqualifiedAnchorRect] = useState<{ top: number; bottom: number } | null>(null);
  const stageDisqualifiedSubmenuTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openStageDropdown = useCallback((
    e: React.MouseEvent | React.KeyboardEvent,
    accountId: EntityId,
    placement: "dropdown" | "submenu" = "dropdown",
  ) => {
    e.stopPropagation();
    e.preventDefault();
    if (stageDropdownHoverCloseTimeoutRef.current) {
      clearTimeout(stageDropdownHoverCloseTimeoutRef.current);
      stageDropdownHoverCloseTimeoutRef.current = null;
    }
    // Submenus stay open while the pointer moves between their trigger and flyout.
    // A click/keyboard activation after hover transfers focus into the stage picker.
    if (stageDropdownAccountId === accountId) {
      if (placement === "submenu") {
        if (e.type !== "mouseenter") setStageDropdownShouldAutoFocus(true);
        return;
      }
      setStageDropdownAccountId(null);
      setStageDropdownPos(null);
      setStageDropdownAnchorRect(null);
      setShowStageDisqualifiedSubmenu(false);
      setStageDisqualifiedSubmenuPos(null);
      setStageDisqualifiedAnchorRect(null);
      return;
    }
    const trigger = e.currentTarget as HTMLElement;
    stageDropdownTriggerRef.current = trigger;
    const rect = trigger.getBoundingClientRect();
    setStageDropdownShouldAutoFocus(e.type !== "mouseenter");
    setStageDropdownPlacement(placement);
    setStageDropdownPos(placement === "submenu"
      ? { top: rect.top, left: rect.right - 1 }
      : { top: rect.bottom + 4, left: rect.left });
    setStageDropdownAnchorRect({
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
    });
    setStageDropdownAccountId(accountId);
    setShowStageDisqualifiedSubmenu(false);
    setStageDisqualifiedSubmenuPos(null);
    setStageDisqualifiedAnchorRect(null);
    setPriorityDropdownAccountId(null);
    setPriorityDropdownPos(null);
    setAssigneeDropdownAccountId(null);
  }, [stageDropdownAccountId]);

  const closeStageDropdown = useCallback(() => {
    if (stageDropdownHoverCloseTimeoutRef.current) {
      clearTimeout(stageDropdownHoverCloseTimeoutRef.current);
      stageDropdownHoverCloseTimeoutRef.current = null;
    }
    setStageDropdownAccountId(null);
    setStageDropdownPos(null);
    setStageDropdownAnchorRect(null);
    setShowStageDisqualifiedSubmenu(false);
    setStageDisqualifiedSubmenuPos(null);
    setStageDisqualifiedAnchorRect(null);
  }, []);

  const cancelStageDropdownHoverClose = useCallback(() => {
    if (!stageDropdownHoverCloseTimeoutRef.current) return;
    clearTimeout(stageDropdownHoverCloseTimeoutRef.current);
    stageDropdownHoverCloseTimeoutRef.current = null;
  }, []);

  const scheduleStageDropdownHoverClose = useCallback(() => {
    if (stageDropdownPlacement !== "submenu") return;
    cancelStageDropdownHoverClose();
    stageDropdownHoverCloseTimeoutRef.current = setTimeout(() => {
      closeStageDropdown();
    }, 260);
  }, [cancelStageDropdownHoverClose, closeStageDropdown, stageDropdownPlacement]);

  useEffect(() => () => {
    if (stageDropdownHoverCloseTimeoutRef.current) {
      clearTimeout(stageDropdownHoverCloseTimeoutRef.current);
    }
  }, []);

  const focusAccountRowInList = useCallback((accountId: EntityId) => {
    if (viewMode !== "list") return;
    window.requestAnimationFrame(() => {
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>(".account-list .account-row[data-account-id]")
      );
      const row = rows.find((candidate) => candidate.dataset.accountId === String(accountId));
      row?.focus({ preventScroll: true });
    });
  }, [viewMode]);

  const openPriorityDropdown = useCallback((e: React.MouseEvent | React.KeyboardEvent, accountId: EntityId) => {
    e.stopPropagation();
    e.preventDefault();
    if (priorityDropdownAccountId === accountId) {
      setPriorityDropdownAccountId(null);
      setPriorityDropdownPos(null);
      return;
    }
    closeStageDropdown();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setPriorityDropdownPos({ top: rect.bottom + 4, left: rect.left });
    setPriorityDropdownAccountId(accountId);
    setAssigneeDropdownAccountId(null);
  }, [closeStageDropdown, priorityDropdownAccountId]);

  const closePriorityDropdown = useCallback(() => {
    setPriorityDropdownAccountId(null);
    setPriorityDropdownPos(null);
  }, []);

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
    const submenuWidth = 180;

    const fitsRight = rect.right + horizontalGap + submenuWidth <= viewportWidth - viewportPadding;
    const left = fitsRight
      ? rect.right + horizontalGap
      : Math.max(viewportPadding, rect.left - submenuWidth - horizontalGap);

    // Initial position: align to the hovered row; we'll measure and adjust in an effect.
    const top = Math.min(Math.max(viewportPadding, rect.top), safeBottom - 140);
    setStageDisqualifiedAnchorRect({ top: rect.top, bottom: rect.bottom });
    setStageDisqualifiedSubmenuPos({ top, left, maxHeight: null });
    setStageDisqualifiedSubmenuSide(fitsRight ? "right" : "left");
    setShowStageDisqualifiedSubmenu(true);
  }, [getSafeViewportBottom]);

  // After the submenu renders, measure its natural height and shift/flip it to fit without scrolling.
  useEffect(() => {
    if (!showStageDisqualifiedSubmenu || !stageDisqualifiedSubmenuPos) return;
    if (!stageDisqualifiedSubmenuPortalRef.current || !stageDisqualifiedAnchorRect) return;

    const padding = 8;
    const safeBottom = getSafeViewportBottom();
    const submenuRect = stageDisqualifiedSubmenuPortalRef.current.getBoundingClientRect();
    const naturalHeight = submenuRect.height;
    const availableHeight = Math.max(80, safeBottom - padding * 2);

    let nextMaxHeight: number | null = null;
    let nextTop: number;

    if (naturalHeight <= availableHeight) {
      // Fit fully: keep it unscrolled and clamp within safe bounds.
      nextTop = Math.min(
        Math.max(padding, stageDisqualifiedAnchorRect.top),
        safeBottom - naturalHeight - padding
      );
    } else {
      // Only when the window is truly too small: allow scrolling.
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

  // Clamp the inline stage dropdown before paint so bottom-row menus don't flash below the row.
  useLayoutEffect(() => {
    if (!stageDropdownPos || !stageDropdownRef.current) return;
    const padding = 8;
    const viewportWidth = window.innerWidth;
    const safeBottom = getSafeViewportBottom();
    const rect = stageDropdownRef.current.getBoundingClientRect();

    let nextTop = stageDropdownPos.top;
    let nextLeft = stageDropdownPos.left;

    // Flip above anchor if needed; otherwise clamp within safe bounds.
    if (stageDropdownAnchorRect && rect.bottom > safeBottom) {
      const topAbove = stageDropdownAnchorRect.top - 4 - rect.height;
      nextTop = topAbove >= padding ? topAbove : Math.max(padding, safeBottom - rect.height);
    } else {
      const overflowBottom = rect.bottom - safeBottom;
      if (overflowBottom > 0) nextTop = Math.max(padding, nextTop - overflowBottom);
    }
    const overflowRight = rect.right - (viewportWidth - padding);
    if (overflowRight > 0) nextLeft = Math.max(padding, nextLeft - overflowRight);
    if (rect.top < padding) nextTop = padding;
    if (rect.left < padding) nextLeft = padding;

    if (nextTop !== stageDropdownPos.top || nextLeft !== stageDropdownPos.left) {
      setStageDropdownPos({ top: nextTop, left: nextLeft });
    }
  }, [stageDropdownPos, stageDropdownAnchorRect, getSafeViewportBottom]);

  const [showSortDropdown, setShowSortDropdown] = useState(false);
  const [sortMenuPosition, setSortMenuPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [showColumnsDropdown, setShowColumnsDropdown] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(() => {
    try {
      const saved = accountPreferences.getItem("kanban-hidden-columns");
      if (saved) {
        return new Set(JSON.parse(saved));
      }
    } catch {
      // Ignore parse errors
    }
    return new Set();
  });
  const [draggingAccountId, setDraggingAccountId] = useState<NullableEntityId>(null);
  const [dropTargetColumn, setDropTargetColumn] = useState<string | null>(null);
  const [suppressPipelineHover, setSuppressPipelineHover] = useState(false);
  const hoverSuppressPointerHandlerRef = useRef<((event: PointerEvent) => void) | null>(null);
  const sortDropdownRef = useRef<HTMLDivElement>(null);
  const sortMenuPortalRef = useRef<HTMLDivElement>(null);
  const columnsDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showSortDropdown) return;

    const updateSortMenuPosition = () => {
      const anchor = sortDropdownRef.current?.querySelector(
        ".header-action-button",
      ) as HTMLElement | null;
      if (!anchor) return;
      setSortMenuPosition(computeMenuPosition(anchor.getBoundingClientRect(), 220));
    };

    updateSortMenuPosition();
    window.addEventListener("resize", updateSortMenuPosition);
    window.visualViewport?.addEventListener("resize", updateSortMenuPosition);
    window.visualViewport?.addEventListener("scroll", updateSortMenuPosition);
    return () => {
      window.removeEventListener("resize", updateSortMenuPosition);
      window.visualViewport?.removeEventListener("resize", updateSortMenuPosition);
      window.visualViewport?.removeEventListener("scroll", updateSortMenuPosition);
    };
  }, [computeMenuPosition, showSortDropdown]);

  // Persist view mode to localStorage
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem("accounts-view-mode", viewMode);
  }, [accountPreferences, normalizedActiveAccountViewSlug, viewMode]);

  useEffect(() => {
    if (viewMode !== "grid") {
      setGridHoverReady(true);
      return;
    }
    setGridHoverReady(false);
    const raf = requestAnimationFrame(() => setGridHoverReady(true));
    return () => cancelAnimationFrame(raf);
  }, [viewMode]);

  // Persist sort option to localStorage
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_SORT_OPTION_STORAGE_KEY, `${sortField}:${sortDirection}`);
    if (sortField === "deal-value") {
      accountPreferences.setItem(ACCOUNT_DEAL_VALUE_DEFAULT_MIGRATION_KEY, "highest");
    }
  }, [accountPreferences, normalizedActiveAccountViewSlug, sortField, sortDirection]);

  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_SCOPE_STORAGE_KEY, accountScope);
  }, [accountPreferences, accountScope, normalizedActiveAccountViewSlug]);

  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem("accounts-search-query", searchQuery);
  }, [accountPreferences, normalizedActiveAccountViewSlug, searchQuery]);

  // Persist filter state to localStorage
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_STATUS_FILTERS_STORAGE_KEY, JSON.stringify([...statusFilters]));
  }, [accountPreferences, normalizedActiveAccountViewSlug, statusFilters]);
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_STAGE_FILTERS_STORAGE_KEY, JSON.stringify([...stageFilters]));
  }, [accountPreferences, normalizedActiveAccountViewSlug, stageFilters]);
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_PRIORITY_FILTERS_STORAGE_KEY, JSON.stringify([...priorityFilters]));
  }, [accountPreferences, normalizedActiveAccountViewSlug, priorityFilters]);
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_DEAL_VALUE_FILTERS_STORAGE_KEY, JSON.stringify([...dealValueFilters]));
  }, [accountPreferences, dealValueFilters, normalizedActiveAccountViewSlug]);
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_PROPERTY_FILTERS_STORAGE_KEY, JSON.stringify([...propertyFilters]));
  }, [accountPreferences, normalizedActiveAccountViewSlug, propertyFilters]);
  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    accountPreferences.setItem(ACCOUNT_ASSIGNEE_FILTERS_STORAGE_KEY, JSON.stringify([...assigneeFilters]));
  }, [accountPreferences, assigneeFilters, normalizedActiveAccountViewSlug]);

  const recordAccountViewLocalOverride = useCallback((
    patch: Omit<Partial<AccountViewLocalOverrides>, "routeSlug">,
  ) => {
    if (!normalizedActiveAccountViewSlug) return;
    const existing = accountViewLocalOverridesRef.current?.routeSlug === normalizedActiveAccountViewSlug
      ? accountViewLocalOverridesRef.current
      : { routeSlug: normalizedActiveAccountViewSlug };
    accountViewLocalOverridesRef.current = {
      ...existing,
      ...patch,
      routeSlug: normalizedActiveAccountViewSlug,
      sort: patch.sort
        ? { ...existing.sort, ...patch.sort }
        : existing.sort,
      filters: patch.filters
        ? { ...existing.filters, ...patch.filters }
        : existing.filters,
    };
  }, [normalizedActiveAccountViewSlug]);

  const setAccountViewSearchQuery = useCallback((value: string) => {
    recordAccountViewLocalOverride({ searchQuery: value });
    setSearchQuery(value);
  }, [recordAccountViewLocalOverride]);

  const setAccountViewScope = useCallback((scope: AccountScope) => {
    recordAccountViewLocalOverride({ accountScope: scope });
    setAccountScope(scope);
  }, [recordAccountViewLocalOverride]);

  const setAccountViewSortField = useCallback((field: SortField) => {
    recordAccountViewLocalOverride({ sort: { field } });
    setSortField(field);
  }, [recordAccountViewLocalOverride]);

  const setAccountViewSortDirection = useCallback((direction: SortDirection) => {
    recordAccountViewLocalOverride({ sort: { direction } });
    setSortDirection(direction);
  }, [recordAccountViewLocalOverride]);

  // Toggle filter helpers
  const toggleStatusFilter = (status: StatusFilter) => {
    setStatusFilters((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      recordAccountViewLocalOverride({ filters: { status: sortStrings(next) } });
      return next;
    });
  };
  const toggleStageFilter = (stage: StageFilter) => {
    setStageFilters((prev) => {
      const next = new Set(prev);
      if (next.has(stage)) next.delete(stage);
      else next.add(stage);
      recordAccountViewLocalOverride({ filters: { stage: sortStrings(next) } });
      return next;
    });
  };
  const togglePriorityFilter = (priority: PriorityFilter) => {
    setPriorityFilters((prev) => {
      const next = new Set(prev);
      if (next.has(priority)) next.delete(priority);
      else next.add(priority);
      recordAccountViewLocalOverride({ filters: { priority: sortStrings(next) } });
      return next;
    });
  };
  const toggleDealValueFilter = (range: DealValueRange) => {
    setDealValueFilters((prev) => {
      const next = new Set(prev);
      if (next.has(range)) next.delete(range);
      else next.add(range);
      recordAccountViewLocalOverride({ filters: { dealValue: sortStrings(next) } });
      return next;
    });
  };
  const togglePropertyFilter = (prop: HasPropertyFilter) => {
    setPropertyFilters((prev) => {
      const next = new Set(prev);
      if (next.has(prop)) next.delete(prop);
      else next.add(prop);
      recordAccountViewLocalOverride({ filters: { property: sortStrings(next) } });
      return next;
    });
  };
  const toggleAssigneeFilter = (assignee: string) => {
    setAssigneeFilters((prev) => {
      const next = new Set(prev);
      if (next.has(assignee)) next.delete(assignee);
      else next.add(assignee);
      recordAccountViewLocalOverride({ filters: { assignee: sortStrings(next) } });
      return next;
    });
  };

  // Check if any filters are active
  const hasActiveFilters = statusFilters.size > 0 || stageFilters.size > 0 || priorityFilters.size > 0 || dealValueFilters.size > 0 || propertyFilters.size > 0 || assigneeFilters.size > 0;

  // Persist hidden columns to localStorage
  useEffect(() => {
    if (normalizedActiveAccountViewSlug) return;
    accountPreferences.setItem("kanban-hidden-columns", JSON.stringify([...hiddenColumns]));
  }, [accountPreferences, hiddenColumns, normalizedActiveAccountViewSlug]);

  // Saved views live in localStorage, so restore them before the first paint.
  // Otherwise returning from account detail briefly shows the current-list
  // filters (or no filter bar) before the saved view is applied.
  useLayoutEffect(() => {
    setSavedAccountViewsLoaded(false);
    setLoadedAccountViewsStorageKey(undefined);
    setSharedAccountView(null);
    if (!accountViewsStorageKey) {
      setSavedAccountViews([]);
      setLoadedAccountViewsStorageKey(null);
      setSavedAccountViewsLoaded(true);
      return;
    }
    setSavedAccountViews(readSavedAccountViews(accountViewsStorageKey));
    setLoadedAccountViewsStorageKey(accountViewsStorageKey);
    setSavedAccountViewsLoaded(true);
  }, [accountViewsStorageKey]);

  const persistSavedAccountViews = useCallback(
    (updater: (views: SavedAccountView[]) => SavedAccountView[]) => {
      if (!accountViewsStorageKey) return [];
      const nextViews = updater(savedAccountViews).sort((a, b) => a.name.localeCompare(b.name));
      setSavedAccountViews(nextViews);
      writeSavedAccountViews(accountViewsStorageKey, nextViews);
      return nextViews;
    },
    [accountViewsStorageKey, savedAccountViews],
  );

  const currentAccountViewSnapshot = useMemo<AccountViewSnapshot>(() => {
    return normalizeAccountViewSnapshot({
      version: ACCOUNT_VIEW_SNAPSHOT_VERSION,
      searchQuery,
      accountScope,
      sort: {
        field: sortField,
        direction: sortDirection,
      },
      viewMode,
      hiddenColumns: sortStrings(hiddenColumns),
      filters: {
        status: sortStrings(statusFilters),
        stage: sortStrings(stageFilters),
        priority: sortStrings(priorityFilters),
        dealValue: sortStrings(dealValueFilters),
        property: sortStrings(propertyFilters),
        assignee: sortStrings(assigneeFilters),
      },
    });
  }, [
    accountScope,
    assigneeFilters,
    dealValueFilters,
    hiddenColumns,
    priorityFilters,
    propertyFilters,
    searchQuery,
    sortDirection,
    sortField,
    stageFilters,
    statusFilters,
    viewMode,
  ]);

  if (currentAccountListSnapshotRef.current === null) {
    currentAccountListSnapshotRef.current = currentAccountViewSnapshot;
  }

  useEffect(() => {
    if (normalizedActiveAccountViewSlug || hydratedAccountViewDraftKeyRef.current) return;
    currentAccountListSnapshotRef.current = currentAccountViewSnapshot;
  }, [currentAccountViewSnapshot, normalizedActiveAccountViewSlug]);

  const selectAccountViewMode = useCallback((nextViewMode: AccountViewMode) => {
    recordAccountViewLocalOverride({ viewMode: nextViewMode });
    setViewMode(nextViewMode);
  }, [recordAccountViewLocalOverride]);

  const activeSavedAccountView = useMemo(
    () =>
      normalizedActiveAccountViewSlug
        ? savedAccountViews.find(
            (view) => normalizeAccountRouteSlug(view.slug) === normalizedActiveAccountViewSlug,
          ) ?? null
        : null,
    [normalizedActiveAccountViewSlug, savedAccountViews],
  );

  const visibleAccountView = activeSavedAccountView ?? sharedAccountView;
  const isViewingAccountView = Boolean(normalizedActiveAccountViewSlug);
  const activeAccountViewDraftKey = useMemo(() => {
    if (activeSavedAccountView && accountViewsStorageKey) {
      return `saved:${accountViewsStorageKey}:${activeSavedAccountView.id}`;
    }
    if (sharedAccountView && normalizedActiveAccountViewSlug) {
      return `shared:${normalizedActiveAccountViewSlug}:${window.location.hash}`;
    }
    return null;
  }, [
    accountViewsStorageKey,
    activeSavedAccountView,
    normalizedActiveAccountViewSlug,
    sharedAccountView,
  ]);
  const hasUnsavedAccountViewChanges = Boolean(
    visibleAccountView &&
    !snapshotsEqual(visibleAccountView.snapshot, currentAccountViewSnapshot),
  );

  useEffect(() => {
    if (
      !activeAccountViewDraftKey ||
      !visibleAccountView ||
      hydratedAccountViewDraftKeyRef.current !== activeAccountViewDraftKey
    ) return;
    // A layout-effect hydration can flush effects from the previous render.
    // Never persist that stale render over the draft we are restoring.
    if (applyingAccountViewSnapshotRef.current) {
      if (!snapshotsEqual(applyingAccountViewSnapshotRef.current, currentAccountViewSnapshot)) return;
      applyingAccountViewSnapshotRef.current = null;
    }
    if (snapshotsEqual(visibleAccountView.snapshot, currentAccountViewSnapshot)) {
      accountViewDraftsRef.current.delete(activeAccountViewDraftKey);
      return;
    }
    accountViewDraftsRef.current.set(
      activeAccountViewDraftKey,
      normalizeAccountViewSnapshot(currentAccountViewSnapshot),
    );
  }, [activeAccountViewDraftKey, currentAccountViewSnapshot, visibleAccountView]);

  const closeAccountViewDraft = useCallback(() => {
    setAccountViewDraftMode(null);
    setAccountViewDraftName("");
    setAccountViewDraftDescription("");
    setAccountViewDraftTargetId(null);
  }, []);

  const applyAccountViewSnapshot = useCallback((
    snapshot: AccountViewSnapshot,
    routeSlug: string,
  ) => {
    const normalized = normalizeAccountViewSnapshot(snapshot);
    const localOverrides = accountViewLocalOverridesRef.current?.routeSlug === routeSlug
      ? accountViewLocalOverridesRef.current
      : null;
    const filters = {
      ...normalized.filters,
      ...localOverrides?.filters,
    };
    applyingAccountViewSnapshotRef.current = normalizeAccountViewSnapshot({
      ...normalized,
      ...localOverrides,
      sort: { ...normalized.sort, ...localOverrides?.sort },
      filters,
    });
    setSearchQuery(localOverrides?.searchQuery ?? normalized.searchQuery);
    setAccountScope(localOverrides?.accountScope ?? normalized.accountScope);
    setSortField(localOverrides?.sort?.field ?? normalized.sort.field);
    setSortDirection(localOverrides?.sort?.direction ?? normalized.sort.direction);
    setViewMode(localOverrides?.viewMode ?? normalized.viewMode);
    setHiddenColumns(new Set(localOverrides?.hiddenColumns ?? normalized.hiddenColumns));
    setStatusFilters(new Set(filters.status));
    setStageFilters(new Set(filters.stage));
    setPriorityFilters(new Set(filters.priority));
    setDealValueFilters(new Set(filters.dealValue));
    setPropertyFilters(new Set(filters.property));
    setAssigneeFilters(new Set(filters.assignee));
  }, []);

  // Apply the saved view in the same pre-paint cycle as the storage read so
  // the filter pills and account rows appear together on navigation back.
  useLayoutEffect(() => {
    if (!normalizedActiveAccountViewSlug) {
      if (
        hydratedAccountViewDraftKeyRef.current &&
        currentAccountListSnapshotRef.current
      ) {
        accountViewLocalOverridesRef.current = null;
        applyAccountViewSnapshot(
          currentAccountListSnapshotRef.current,
          "current-list",
        );
      }
      hydratedAccountViewKeyRef.current = null;
      hydratedAccountViewDraftKeyRef.current = null;
      accountViewLocalOverridesRef.current = null;
      setSharedAccountView(null);
      missingViewToastRef.current = null;
      return;
    }

    const sharedView = readAccountViewFromHash(normalizedActiveAccountViewSlug);
    if (sharedView) {
      const hydrationKey = `shared:${normalizedActiveAccountViewSlug}:${window.location.hash}`;
      if (hydratedAccountViewKeyRef.current === hydrationKey) return;
      hydratedAccountViewKeyRef.current = hydrationKey;
      hydratedAccountViewDraftKeyRef.current = hydrationKey;
      setSharedAccountView(sharedView);
      applyAccountViewSnapshot(
        accountViewDraftsRef.current.get(hydrationKey) ?? sharedView.snapshot,
        normalizedActiveAccountViewSlug,
      );
      accountViewLocalOverridesRef.current = null;
      missingViewToastRef.current = null;
      return;
    }

    // A saved view is workspace-scoped. Do not declare it missing (or hydrate
    // stale entries from the prior workspace) while the workspace key is still
    // resolving.
    if (
      !accountViewsStorageKey ||
      !savedAccountViewsLoaded ||
      loadedAccountViewsStorageKey !== accountViewsStorageKey
    ) return;

    if (activeSavedAccountView) {
      const hydrationKey = `saved:${accountViewsStorageKey}:${activeSavedAccountView.id}:${activeSavedAccountView.updatedAt}`;
      if (hydratedAccountViewKeyRef.current === hydrationKey) return;
      const draftKey = `saved:${accountViewsStorageKey}:${activeSavedAccountView.id}`;
      hydratedAccountViewKeyRef.current = hydrationKey;
      hydratedAccountViewDraftKeyRef.current = draftKey;
      setSharedAccountView(null);
      applyAccountViewSnapshot(
        accountViewDraftsRef.current.get(draftKey) ?? activeSavedAccountView.snapshot,
        normalizedActiveAccountViewSlug,
      );
      accountViewLocalOverridesRef.current = null;
      missingViewToastRef.current = null;
      return;
    }

    if (missingViewToastRef.current !== normalizedActiveAccountViewSlug) {
      missingViewToastRef.current = normalizedActiveAccountViewSlug;
      toastError("That account view is not saved in this workspace");
    }
    clearAccountViewHashFromLocation();
    onNavigateToAccountView?.(null, { replace: true });
  }, [
    activeSavedAccountView,
    accountViewsStorageKey,
    applyAccountViewSnapshot,
    loadedAccountViewsStorageKey,
    normalizedActiveAccountViewSlug,
    onNavigateToAccountView,
    savedAccountViewsLoaded,
  ]);

  const openSaveAccountViewDraft = useCallback(() => {
    const sourceView = visibleAccountView;
    const suggestedName = sourceView?.name ?? suggestAccountViewName(currentAccountViewSnapshot);
    setAccountViewDraftMode("create");
    setAccountViewDraftTargetId(null);
    setAccountViewDraftName(activeSavedAccountView ? `${suggestedName} Copy` : suggestedName);
    setAccountViewDraftDescription(sourceView?.description ?? "");
    setShowViewDropdown(false);
  }, [activeSavedAccountView, currentAccountViewSnapshot, visibleAccountView]);

  const openEditAccountViewDraft = useCallback((view: SavedAccountView) => {
    setAccountViewDraftMode("edit-details");
    setAccountViewDraftTargetId(view.id);
    setAccountViewDraftName(view.name);
    setAccountViewDraftDescription(view.description);
    setShowViewDropdown(false);
  }, []);

  const saveAccountViewDraft = useCallback(() => {
    const name = accountViewDraftName.trim();
    if (!name) {
      toastError("Name the view before saving");
      return;
    }
    if (!hasActiveFilters) {
      toastError("Add at least one filter before saving a view");
      return;
    }
    if (!accountViewsStorageKey) {
      toastError("Workspace is still loading");
      return;
    }

    const now = Date.now();
    const targetId = accountViewDraftTargetId;
    let savedView: SavedAccountView | null = null;

    persistSavedAccountViews((views) => {
      const existing = targetId ? views.find((view) => view.id === targetId) ?? null : null;
      const nextSlug = createUniqueAccountViewSlug(name, views, existing?.id ?? null);
      if (existing && accountViewDraftMode === "edit-details") {
        savedView = {
          ...existing,
          name,
          slug: nextSlug,
          description: accountViewDraftDescription.trim(),
          updatedAt: now,
        };
        return views.map((view) => view.id === existing.id ? savedView! : view);
      }

      savedView = {
        id: existing?.id ?? crypto.randomUUID(),
        slug: nextSlug,
        name,
        description: accountViewDraftDescription.trim(),
        snapshot: currentAccountViewSnapshot,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      return existing
        ? views.map((view) => view.id === existing.id ? savedView! : view)
        : [...views, savedView];
    });

    const savedViewToNavigate = savedView as SavedAccountView | null;
    if (!savedViewToNavigate) return;
    if (accountViewDraftMode === "create" && activeAccountViewDraftKey) {
      accountViewDraftsRef.current.delete(activeAccountViewDraftKey);
      accountViewLocalOverridesRef.current = null;
    }
    setSharedAccountView(null);
    clearAccountViewHashFromLocation();
    closeAccountViewDraft();
    onNavigateToAccountView?.(savedViewToNavigate.slug, {
      replace: accountViewDraftMode === "edit-details",
    });
    toast.success(accountViewDraftMode === "edit-details" ? "View updated" : "View saved");
  }, [
    accountViewDraftDescription,
    accountViewDraftMode,
    accountViewDraftName,
    accountViewDraftTargetId,
    accountViewsStorageKey,
    activeAccountViewDraftKey,
    closeAccountViewDraft,
    currentAccountViewSnapshot,
    hasActiveFilters,
    onNavigateToAccountView,
    persistSavedAccountViews,
  ]);

  const saveActiveAccountViewSnapshot = useCallback(() => {
    if (!hasActiveFilters) {
      toastError("Add at least one filter before saving a view");
      return;
    }
    if (!activeSavedAccountView) {
      openSaveAccountViewDraft();
      return;
    }

    if (activeAccountViewDraftKey) {
      accountViewDraftsRef.current.delete(activeAccountViewDraftKey);
    }
    accountViewLocalOverridesRef.current = null;
    persistSavedAccountViews((views) =>
      views.map((view) =>
        view.id === activeSavedAccountView.id
          ? {
              ...view,
              snapshot: currentAccountViewSnapshot,
              updatedAt: Date.now(),
            }
          : view,
      ),
    );
    setShowViewDropdown(false);
    toast.success("View changes saved");
  }, [
    activeSavedAccountView,
    activeAccountViewDraftKey,
    currentAccountViewSnapshot,
    hasActiveFilters,
    openSaveAccountViewDraft,
    persistSavedAccountViews,
  ]);

  const revertAccountViewChanges = useCallback(() => {
    if (!visibleAccountView || !normalizedActiveAccountViewSlug) return;
    if (activeAccountViewDraftKey) {
      accountViewDraftsRef.current.delete(activeAccountViewDraftKey);
    }
    accountViewLocalOverridesRef.current = null;
    applyAccountViewSnapshot(
      visibleAccountView.snapshot,
      normalizedActiveAccountViewSlug,
    );
    setShowViewDropdown(false);
    toast.success("View changes reverted");
  }, [
    activeAccountViewDraftKey,
    applyAccountViewSnapshot,
    normalizedActiveAccountViewSlug,
    visibleAccountView,
  ]);

  const deleteAccountView = useCallback(async (view: SavedAccountView) => {
    const confirmed = await askDialog(`Delete "${view.name}"?`, {
      title: "Delete Account View",
      kind: "warning",
      okLabel: "Delete",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;

    persistSavedAccountViews((views) => views.filter((entry) => entry.id !== view.id));
    if (accountViewsStorageKey) {
      accountViewDraftsRef.current.delete(`saved:${accountViewsStorageKey}:${view.id}`);
    }
    if (activeSavedAccountView?.id === view.id) {
      setSharedAccountView(null);
      accountViewLocalOverridesRef.current = null;
      hydratedAccountViewDraftKeyRef.current = null;
      if (currentAccountListSnapshotRef.current) {
        applyAccountViewSnapshot(currentAccountListSnapshotRef.current, "current-list");
      }
      onNavigateToAccountView?.(null, { replace: true });
    }
    setShowViewDropdown(false);
    toast.success("View deleted");
  }, [
    accountViewsStorageKey,
    activeSavedAccountView?.id,
    applyAccountViewSnapshot,
    onNavigateToAccountView,
    persistSavedAccountViews,
  ]);

  const buildCurrentAccountViewForSharing = useCallback((): SavedAccountView => {
    const source = visibleAccountView;
    const name = source?.name ?? suggestAccountViewName(currentAccountViewSnapshot);
    return {
      id: source?.id ?? "current",
      slug: normalizeAccountRouteSlug(source?.slug ?? name) || "account-view",
      name,
      description: source?.description ?? "",
      snapshot: currentAccountViewSnapshot,
      createdAt: source?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
  }, [currentAccountViewSnapshot, visibleAccountView]);

  const copyAccountViewLink = useCallback(async () => {
    try {
      const view = buildCurrentAccountViewForSharing();
      const hash = buildAccountViewHash(view);
      const link = buildAccountViewShareLink(
        view.slug,
        hash,
        activeVaultSlug ? `/${activeVaultSlug}/accounts` : undefined,
      );
      await writeClipboardText(link);
      setShowViewDropdown(false);
      toast.success("View link copied");
    } catch (error) {
      console.error("Failed to copy account view link:", error);
      toastError("Failed to copy view link");
    }
  }, [activeVaultSlug, buildCurrentAccountViewForSharing]);

  const navigateToSavedAccountView = useCallback((view: SavedAccountView) => {
    setShowViewDropdown(false);
    setSharedAccountView(null);
    clearAccountViewHashFromLocation();
    onNavigateToAccountView?.(view.slug);
  }, [onNavigateToAccountView]);

  const navigateToAccountsIndex = useCallback(() => {
    setShowViewDropdown(false);
    setSharedAccountView(null);
    accountViewLocalOverridesRef.current = null;
    hydratedAccountViewDraftKeyRef.current = null;
    if (currentAccountListSnapshotRef.current) {
      applyAccountViewSnapshot(currentAccountListSnapshotRef.current, "current-list");
    }
    clearAccountViewHashFromLocation();
    onNavigateToAccountView?.(null);
  }, [applyAccountViewSnapshot, onNavigateToAccountView]);

  const clearAllFilters = useCallback(() => {
    if (normalizedActiveAccountViewSlug) {
      if (activeAccountViewDraftKey) {
        accountViewDraftsRef.current.delete(activeAccountViewDraftKey);
      }

      const currentListSnapshot =
        currentAccountListSnapshotRef.current ?? currentAccountViewSnapshot;
      const clearedDefaultSnapshot = normalizeAccountViewSnapshot({
        ...currentListSnapshot,
        filters: createEmptyAccountFilters(),
      });

      currentAccountListSnapshotRef.current = clearedDefaultSnapshot;
      accountViewLocalOverridesRef.current = null;
      hydratedAccountViewDraftKeyRef.current = null;
      setSharedAccountView(null);
      setShowViewDropdown(false);
      applyAccountViewSnapshot(clearedDefaultSnapshot, "current-list");
      clearAccountViewHashFromLocation();
      onNavigateToAccountView?.(null);
    } else {
      setStatusFilters(new Set());
      setStageFilters(new Set());
      setPriorityFilters(new Set());
      setDealValueFilters(new Set());
      setPropertyFilters(new Set());
      setAssigneeFilters(new Set());
    }

    closeAccountFilterMenu();
  }, [
    activeAccountViewDraftKey,
    applyAccountViewSnapshot,
    currentAccountViewSnapshot,
    normalizedActiveAccountViewSlug,
    onNavigateToAccountView,
  ]);

  // Pipeline column definitions
  const pipelineColumns: PipelineColumn[] = [
    { key: "no-stage", label: NO_STAGE, stage: null },
    ...configuredStages.map((stage) => ({
      key: `stage-${stage.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      label: stage,
      stage,
    })),
  ];

  const toggleColumnVisibility = (columnKey: string) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      if (next.has(columnKey)) {
        next.delete(columnKey);
      } else {
        next.add(columnKey);
      }
      recordAccountViewLocalOverride({ hiddenColumns: sortStrings(next) });
      return next;
    });
  };

  // Drag and drop handlers for pipeline view
  const handleDragStart = (e: React.DragEvent, accountId: EntityId) => {
    setDraggingAccountId(accountId);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(accountId));
  };

  const suppressPipelineHoverTemporarily = useCallback(() => {
    setSuppressPipelineHover(true);

    if (hoverSuppressPointerHandlerRef.current) {
      window.removeEventListener("pointermove", hoverSuppressPointerHandlerRef.current);
      window.removeEventListener("pointerdown", hoverSuppressPointerHandlerRef.current);
      hoverSuppressPointerHandlerRef.current = null;
    }

    const release = () => {
      setSuppressPipelineHover(false);
      if (hoverSuppressPointerHandlerRef.current) {
        window.removeEventListener("pointermove", hoverSuppressPointerHandlerRef.current);
        window.removeEventListener("pointerdown", hoverSuppressPointerHandlerRef.current);
        hoverSuppressPointerHandlerRef.current = null;
      }
    };

    hoverSuppressPointerHandlerRef.current = release;
    window.addEventListener("pointermove", release, { once: true });
    window.addEventListener("pointerdown", release, { once: true });
  }, []);

  const handleDragEnd = () => {
    suppressPipelineHoverTemporarily();
    setDraggingAccountId(null);
    setDropTargetColumn(null);
  };

  useEffect(() => {
    const clearDragState = () => {
      suppressPipelineHoverTemporarily();
      setDraggingAccountId(null);
      setDropTargetColumn(null);
    };

    window.addEventListener("dragend", clearDragState);
    window.addEventListener("drop", clearDragState);

    return () => {
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState);
      if (hoverSuppressPointerHandlerRef.current) {
        window.removeEventListener("pointermove", hoverSuppressPointerHandlerRef.current);
        window.removeEventListener("pointerdown", hoverSuppressPointerHandlerRef.current);
        hoverSuppressPointerHandlerRef.current = null;
      }
    };
  }, [suppressPipelineHoverTemporarily]);

  const handleDragOver = (e: React.DragEvent, columnKey: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    // Set drop target on dragOver - more reliable than dragEnter/Leave
    if (dropTargetColumn !== columnKey) {
      setDropTargetColumn(columnKey);
    }
  };

  const handleDrop = async (e: React.DragEvent, targetStage: AccountStage | null) => {
    e.preventDefault();
    setDropTargetColumn(null);

    const dataTransferId = e.dataTransfer.getData("text/plain").trim();
    const accountId = dataTransferId || (draggingAccountId !== null ? String(draggingAccountId) : "");
    if (!accountId) {
      setDraggingAccountId(null);
      return;
    }

    // Find the account to get its current data
    const accountSummary = safeAccounts.find((s) => String(s.account.id) === accountId);
    if (!accountSummary) {
      setDraggingAccountId(null);
      return;
    }

    const account = accountSummary.account;
    if (isPartnerAccount(account)) {
      setDraggingAccountId(null);
      return;
    }
    const currentStage = account.stage as AccountStage | null;
    const currentDisqualifiedReason = account.disqualified_reason;
    const nextDisqualifiedReason = targetStage === "Disqualified"
      ? currentDisqualifiedReason
      : null;

    // Don't update if dropping on the same stage
    if (normalizeStageValue(currentStage) === normalizeStageValue(targetStage)) {
      setDraggingAccountId(null);
      return;
    }

    // Optimistically move the card between columns for immediate UI feedback.
    patchAccountStageInListCache(account.id, targetStage, nextDisqualifiedReason);

    try {
      await invoke("update_account", {
        accountId: account.id,
        name: account.name,
        domain: account.domain || null,
        industry: account.industry || null,
        stage: targetStage,
        disqualifiedReason: nextDisqualifiedReason,
      });
      window.dispatchEvent(
        new CustomEvent("account-updated", {
          detail: { accountId: account.id },
        })
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      }).catch((error) => {
        console.error("Failed to refresh accounts after stage update:", error);
      });
    } catch (error) {
      console.error("Failed to update account stage:", error);
      // Roll back optimistic patch if persistence fails.
      patchAccountStageInListCache(account.id, currentStage, currentDisqualifiedReason);
      toastError("Failed to move account to the selected stage");
    } finally {
      setDraggingAccountId(null);
    }
  };

  // Use TanStack Query for accounts - provides automatic caching and refetching
  const accountsQuery = useAccountsListQuery();
  const accounts = accountsQuery.data ?? [];
  const safeAccounts = useMemo(
    () =>
      accounts.filter(
        (summary): summary is AccountSummary =>
          Boolean(summary?.account?.name) &&
          (typeof summary?.account?.id === "number" || typeof summary?.account?.id === "string") &&
          (viewMode !== "pipeline" || isQualifiedAccount(summary.account))
      ),
    [accounts, viewMode]
  );

  useEffect(() => {
    if (draggingAccountId === null) return;
    const stillPresent = safeAccounts.some((summary) => summary.account.id === draggingAccountId);
    if (!stillPresent) {
      setDraggingAccountId(null);
      setDropTargetColumn(null);
    }
  }, [draggingAccountId, safeAccounts]);

  const hasNoAccountsLoaded = safeAccounts.length === 0;
  const isInitialAccountsPending =
    (!emptyStateReady && hasNoAccountsLoaded) ||
    isWorkspaceConfigPending ||
    !activeWorkspaceVaultId ||
    !accountsQuery.isFetched ||
    (accountsQuery.isPending && accountsQuery.data === undefined);
  const hasLoadError =
    accountsQuery.isError && hasNoAccountsLoaded && !isInitialAccountsPending;
  const loadErrorMessage = hasLoadError
    ? String(accountsQuery.error ?? "Failed to load accounts")
    : null;
  useEffect(() => {
    const shouldConfirmBaseEmpty =
      !isInitialAccountsPending &&
      !hasLoadError &&
      hasNoAccountsLoaded &&
      !searchQuery.trim() &&
      Boolean(activeWorkspaceVaultId);

    if (!shouldConfirmBaseEmpty) {
      setIsBaseEmptyConfirmed(false);
      return;
    }

    let cancelled = false;
    setIsBaseEmptyConfirmed(false);

    const confirmFromSqlite = async () => {
      try {
        const localdb = await import("../lib/sqlitedb");
        await localdb.ensureReady();

        const readForVault = async () => {
          const allAccounts = await localdb.getAll(localdb.STORE_ACCOUNTS);
          return allAccounts.filter((account) => account.vault_id === activeWorkspaceVaultId);
        };

        const firstPass = await readForVault();
        if (cancelled) return;
        if (firstPass.length > 0) return;

        await new Promise<void>((resolve) => window.setTimeout(resolve, 200));
        const secondPass = await readForVault();
        if (cancelled) return;

        if (secondPass.length === 0) {
          setIsBaseEmptyConfirmed(true);
        }
      } catch (error) {
        if (!cancelled) {
          // Fail closed to avoid showing a false "No accounts yet" placeholder
          // while local SQLite is still warming up on refresh.
          console.debug("[AccountCardsView] empty-state confirmation fallback:", error);
        }
      }
    };

    void confirmFromSqlite();
    return () => {
      cancelled = true;
    };
  }, [
    activeWorkspaceVaultId,
    hasLoadError,
    hasNoAccountsLoaded,
    isInitialAccountsPending,
    searchQuery,
  ]);
  const showEmptyState =
    !isInitialAccountsPending &&
    !hasLoadError &&
    hasNoAccountsLoaded &&
    isBaseEmptyConfirmed &&
    isSyncSettledForEmptyState;

  useEffect(() => {
    const shouldWaitForSyncBeforeEmpty =
      !isInitialAccountsPending &&
      !hasLoadError &&
      hasNoAccountsLoaded &&
      !searchQuery.trim() &&
      !hasActiveFilters;

    if (!shouldWaitForSyncBeforeEmpty || isDesktop()) {
      setIsSyncSettledForEmptyState(true);
      return;
    }

    let cancelled = false;
    let timeoutId: number | null = null;
    let unsubscribe: (() => void) | null = null;
    setIsSyncSettledForEmptyState(false);

    const settle = () => {
      if (cancelled) return;
      setIsSyncSettledForEmptyState(true);
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    void (async () => {
      try {
        const { syncEngine } = await import("../lib/syncEngine");
        const status = syncEngine.getStatus();
        if (status === "synced" || status === "error" || status === "offline") {
          settle();
          return;
        }

        unsubscribe = syncEngine.onStatusChange((nextStatus) => {
          if (
            nextStatus === "synced" ||
            nextStatus === "error" ||
            nextStatus === "offline"
          ) {
            settle();
          }
        });
      } catch {
        settle();
      }
    })();

    timeoutId = window.setTimeout(() => {
      settle();
    }, 6000);

    return () => {
      cancelled = true;
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, [
    hasActiveFilters,
    hasLoadError,
    hasNoAccountsLoaded,
    isInitialAccountsPending,
    searchQuery,
  ]);

  const stageDropdownAccount = useMemo(() => {
    if (stageDropdownAccountId === null) return null;
    return safeAccounts.find((s) => s.account.id === stageDropdownAccountId)?.account ?? null;
  }, [stageDropdownAccountId, safeAccounts]);

  const priorityDropdownAccount = useMemo(() => {
    if (priorityDropdownAccountId === null) return null;
    return safeAccounts.find((s) => s.account.id === priorityDropdownAccountId)?.account ?? null;
  }, [priorityDropdownAccountId, safeAccounts]);

  const patchAccountStageInListCache = useCallback(
    (accountId: EntityId, nextStage: string | null, nextDisqualifiedReason: string | null) => {
      queryClient.setQueriesData(
        { queryKey: queryKeys.accounts.list() },
        (prev: AccountSummary[] | undefined) => {
          if (!prev) return prev;
          return prev.map((summary) =>
            summary?.account && summary.account.id === accountId
              ? {
                  ...summary,
                  account: {
                    ...summary.account,
                    stage: nextStage,
                    disqualified_reason: nextDisqualifiedReason,
                  },
                }
              : summary
          );
        }
      );

      queryClient.setQueryData(
        queryKeys.accounts.detail(accountId),
        (prev: Account | undefined) => {
          if (!prev) return prev;
          return {
            ...prev,
            stage: nextStage,
            disqualified_reason: nextDisqualifiedReason,
          };
        }
      );
    },
    [queryClient]
  );

  const handleInlineStageChange = useCallback(async (accountId: EntityId, newStage: AccountStage, reason?: string) => {
    const accountSummary = safeAccounts.find((s) => s.account.id === accountId);
    if (!accountSummary) return;
    closeStageDropdown();
    focusAccountRowInList(accountId);
    const account = accountSummary.account;
    if (isPartnerAccount(account)) return;
    const currentStage = account.stage as AccountStage | null;
    const currentDisqualifiedReason = account.disqualified_reason;
    const nextDisqualifiedReason = newStage === "Disqualified"
      ? (reason ?? account.disqualified_reason)
      : null;

    // Optimistically update list/detail caches for immediate visual feedback.
    patchAccountStageInListCache(account.id, newStage, nextDisqualifiedReason);

    try {
      await invoke("update_account", {
        accountId: account.id,
        name: account.name,
        domain: account.domain || null,
        industry: account.industry || null,
        stage: newStage,
        disqualifiedReason: nextDisqualifiedReason,
      });
      window.dispatchEvent(
        new CustomEvent("account-updated", {
          detail: { accountId: account.id },
        })
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      }).catch((error) => {
        console.error("Failed to refresh accounts after stage update:", error);
      });
    } catch (error) {
      patchAccountStageInListCache(account.id, currentStage, currentDisqualifiedReason);
      console.error("Failed to update stage:", error);
      toastError("Failed to update stage");
    }
  }, [safeAccounts, queryClient, closeStageDropdown, focusAccountRowInList, patchAccountStageInListCache, isPartnerAccount]);

  const handleInlinePriorityChange = useCallback(async (accountId: EntityId, newPriority: AccountPriority | null) => {
    const accountSummary = safeAccounts.find((s) => s.account.id === accountId);
    if (!accountSummary) return;
    closePriorityDropdown();
    focusAccountRowInList(accountId);

    // Optimistically update the list cache (use setQueriesData to match vault-scoped keys)
    queryClient.setQueriesData(
      { queryKey: queryKeys.accounts.list() },
      (old: AccountSummary[] | undefined) => {
        if (!old) return old;
        return old.map((s) =>
          s.account.id === accountId
            ? { ...s, account: { ...s.account, priority: newPriority } }
            : s
        );
      }
    );

    try {
      await updateAccountMutation.mutateAsync({
        accountId: accountSummary.account.id,
        updates: { priority: newPriority },
      });
      window.dispatchEvent(
        new CustomEvent("account-updated", {
          detail: { accountId: accountSummary.account.id },
        })
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      });
    } catch (error) {
      // Rollback optimistic update
      queryClient.setQueriesData(
        { queryKey: queryKeys.accounts.list() },
        (old: AccountSummary[] | undefined) => {
          if (!old) return old;
          return old.map((s) =>
            s.account.id === accountId
              ? { ...s, account: { ...s.account, priority: accountSummary.account.priority } }
              : s
          );
        }
      );
      console.error("Failed to update priority:", error);
      toastError("Failed to update priority");
    }
  }, [safeAccounts, queryClient, closePriorityDropdown, focusAccountRowInList, updateAccountMutation]);

  useEffect(() => {
    if (safeAccounts.length === 0) {
      prevNextMeetingRef.current = new Map();
      return;
    }

    const prev = prevNextMeetingRef.current;
    const updatedIds: EntityId[] = [];

    safeAccounts.forEach((summary) => {
      const prevValue = prev.get(summary.account.id);
      const nextValue = summary.next_session_at ?? null;
      if (prevValue !== undefined && prevValue !== nextValue && nextValue) {
        updatedIds.push(summary.account.id);
      }
    });

    const nextMap = new Map<EntityId, number | null>();
    safeAccounts.forEach((summary) => {
      nextMap.set(summary.account.id, summary.next_session_at ?? null);
    });
    prevNextMeetingRef.current = nextMap;

    if (updatedIds.length > 0) {
      setNextMeetingHighlights(new Set(updatedIds));
      if (highlightTimeoutRef.current !== null) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = window.setTimeout(() => {
        setNextMeetingHighlights(new Set());
      }, 1400);
    }
  }, [safeAccounts]);

  useEffect(() => {
    const handleAccountUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ accountId?: EntityId }>).detail;
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      });
      if (detail?.accountId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.detail(detail.accountId),
          refetchType: "active",
        });
      }
    };

    window.addEventListener("account-updated", handleAccountUpdated);
    return () => window.removeEventListener("account-updated", handleAccountUpdated);
  }, [queryClient]);

  useEffect(() => {
    const unlistenCalendarUpdated = listen("calendar-updated", () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.all,
        refetchType: "active",
      });
    });

    return () => {
      unlistenCalendarUpdated.then((fn) => fn()).catch(() => {});
    };
  }, [queryClient]);

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (didKickoffCalendarSyncRef.current) return;
    didKickoffCalendarSyncRef.current = true;

    const syncInterval = window.setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.accounts.list() });
    }, 60 * 1000);

    return () => {
      clearInterval(syncInterval);
    };
  }, [queryClient]);

  // Note: account-updated event is now handled by TauriQuerySync which invalidates React Query cache

  const handleCreateAccount = () => {
    setEditingAccount(null);
    setShowModal(true);
  };

  const handleEditAccount = (account: Account, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingAccount(account);
    setShowModal(true);
  };

  const handleDeleteAccount = async (accountId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();

    const account = safeAccounts.find((a) => a.account.id === accountId);
    const accountName = account?.account.name || "this account";

    const confirmed = await askDialog(
      `Are you sure you want to delete "${accountName}"? This will remove all associated meetings and data.`,
      {
        title: "Delete Account",
        kind: "warning",
        okLabel: "Delete",
        cancelLabel: "Cancel",
      }
    );

    if (!confirmed) return;

    try {
      await invoke("delete_account", { accountId });
      await queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
      toast.success("Account deleted");
    } catch (error) {
      console.error("Failed to delete account:", error);
      toastError("Failed to delete account");
    }
  };

  const handleModalSave = async (data: {
    name: string;
    domain?: string;
    industry?: string;
    stage?: string;
    estimated_deal_size: number | null;
    parent_account_id?: NullableEntityId;
  }) => {
    try {
      let savedAccountId: NullableEntityId = null;

      if (editingAccount) {
        savedAccountId = editingAccount.id;
        const pendingAccountId = editingAccount.id;
        await invoke("update_account", {
          accountId: editingAccount.id,
          name: data.name,
          domain: data.domain || null,
          industry: data.industry || null,
          stage: data.stage || null,
          estimatedDealSize: data.estimated_deal_size ?? undefined,
          clearEstimatedDealSize: data.estimated_deal_size === null,
          parentAccountId: data.parent_account_id ?? null,
          clearParentAccount: data.parent_account_id == null,
        });
        toast.success("Account updated");
        // Dispatch event for other components that might be listening
        window.dispatchEvent(
          new CustomEvent("account-updated", {
            detail: { accountId: pendingAccountId },
          })
        );
      } else {
        const newId = await invoke<number | string>("create_account", {
          name: data.name,
          domain: data.domain || null,
          industry: data.industry || null,
          stage: data.stage || null,
          estimatedDealSize: data.estimated_deal_size ?? null,
        });
        savedAccountId = newId;
        toast.success("Account created");
        onViewAccount(newId);
      }

      // New-account flow still needs an explicit parent assignment call.
      if (savedAccountId !== null && !editingAccount && data.parent_account_id != null) {
        try {
          await invoke("set_account_parent", {
            memberAccountId: savedAccountId,
            parentAccountId: data.parent_account_id,
          });
        } catch (error) {
          console.error("Failed to persist parent account for new account:", error);
          toastError("Account saved, but parent account failed to update");
        }
      }

      setShowModal(false);

      // Refresh in the background so modal close is not blocked by refetch latency.
      void queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
      if (savedAccountId !== null) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.detail(savedAccountId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.parentAccount(savedAccountId),
        });
      }
      if (data.parent_account_id != null) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.accounts.parentAccountMembers(data.parent_account_id),
        });
      }
    } catch (error) {
      console.error("Failed to save account:", error);
      toastError("Failed to save account");
    }
  };

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const isInsideSortMenu =
        !!sortMenuPortalRef.current && sortMenuPortalRef.current.contains(target);

      if (
        sortDropdownRef.current &&
        !sortDropdownRef.current.contains(target) &&
        !isInsideSortMenu
      ) {
        setShowSortDropdown(false);
        setSortMenuPosition(null);
      }
      if (columnsDropdownRef.current && !columnsDropdownRef.current.contains(target)) {
        setShowColumnsDropdown(false);
      }
      if (viewDropdownRef.current && !viewDropdownRef.current.contains(target)) {
        setShowViewDropdown(false);
      }
      const elementTarget = e.target as HTMLElement;
      const isStageTrigger = elementTarget.closest('.stage-clickable, [data-stage-dropdown-trigger="true"]');
      // Close inline stage dropdown when clicking outside (skip if clicking a trigger)
      const stageSubmenuEl = document.querySelector('.inline-stage-dropdown__submenu--portal');
      const isClickInsideStageSubmenu = stageSubmenuEl && stageSubmenuEl.contains(elementTarget);
      if (stageDropdownRef.current && !stageDropdownRef.current.contains(elementTarget) && !isStageTrigger && !isClickInsideStageSubmenu) {
        setStageDropdownAccountId(null);
        setStageDropdownPos(null);
        setStageDropdownAnchorRect(null);
        setShowStageDisqualifiedSubmenu(false);
        setStageDisqualifiedSubmenuPos(null);
      }
      // Close inline priority dropdown when clicking outside
      const isPriorityTrigger = elementTarget.closest('.priority-clickable');
      if (priorityDropdownRef.current && !priorityDropdownRef.current.contains(elementTarget) && !isPriorityTrigger) {
        setPriorityDropdownAccountId(null);
        setPriorityDropdownPos(null);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [closeAccountFilterMenu]);

  // Close assignee/stage dropdowns on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showSortDropdown) {
          setShowSortDropdown(false);
          setSortMenuPosition(null);
        }
        if (showViewDropdown) {
          setShowViewDropdown(false);
        }
        if (showFilterMenu) {
          closeAccountFilterMenu();
        }
        if (accountViewDraftMode) {
          closeAccountViewDraft();
        }
        if (stageDropdownAccountId !== null) {
          setStageDropdownAccountId(null);
          setStageDropdownPos(null);
          setStageDropdownAnchorRect(null);
          setShowStageDisqualifiedSubmenu(false);
          setStageDisqualifiedSubmenuPos(null);
        }
        if (priorityDropdownAccountId !== null) {
          setPriorityDropdownAccountId(null);
          setPriorityDropdownPos(null);
        }
        if (assigneeDropdownAccountId !== null) {
          setAssigneeDropdownAccountId(null);
        }

        if (viewMode === "list") {
          const active = document.activeElement as HTMLElement | null;
          const focusedRow = active?.closest(".account-row") as HTMLElement | null;
          if (focusedRow) {
            if (active && active !== focusedRow) {
              active.blur();
            }
            focusedRow.blur();
          }
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [accountViewDraftMode, assigneeDropdownAccountId, closeAccountFilterMenu, closeAccountViewDraft, priorityDropdownAccountId, showFilterMenu, showSortDropdown, showViewDropdown, stageDropdownAccountId, viewMode]);

  // In list view, allow arrow/home/end keys to enter row keyboard navigation
  // even when no account row is focused yet.
  useEffect(() => {
    if (viewMode !== "list") return;

    const handleListEntryKeys = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Home" &&
        event.key !== "End"
      ) {
        return;
      }

      const target = event.target as HTMLElement | null;
      if (!target) return;

      // Don't hijack typing/navigation inside text inputs or dropdowns
      // within the list itself, but allow arrow keys when focus is on nav
      // buttons outside the list so keyboard nav works immediately.
      const tagName = target.tagName.toLowerCase();
      if (tagName === "input" || tagName === "textarea" || tagName === "select") return;
      if (target.isContentEditable) return;
      if (target.closest("[contenteditable='true'], [role='textbox']")) return;

      const rows = Array.from(
        document.querySelectorAll<HTMLElement>(".account-list .account-row")
      );
      if (rows.length === 0) return;

      const active = document.activeElement as HTMLElement | null;
      const focusedRow = active?.closest(".account-row") as HTMLElement | null;

      // If a row already has focus, row-level handlers take over.
      if (focusedRow) return;

      event.preventDefault();

      if (event.key === "ArrowUp" || event.key === "End") {
        focusAccountRowFromKeyboard(rows[rows.length - 1] ?? null);
        return;
      }

      // ArrowDown or Home
      focusAccountRowFromKeyboard(rows[0] ?? null);
    };

    document.addEventListener("keydown", handleListEntryKeys);
    return () => document.removeEventListener("keydown", handleListEntryKeys);
  }, [viewMode]);

  const assigneeFilterOptions = useMemo(() => {
    const base = combinedOrgUsers
      .map((user) => {
        const label = getAssigneeDisplayName(user.email);
        const initials = label
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 1)
          .map((part) => part[0]?.toUpperCase() || "")
          .join("");
        return {
          id: user.email.toLowerCase(),
          label,
          picture: user.picture || null,
          initials: initials || "?",
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label));

    const existingIds = new Set(base.map((item) => item.id));
    const extra = [...assigneeFilters]
      .filter((id) => id !== UNASSIGNED_FILTER && !existingIds.has(id))
      .map((id) => ({
        id,
        label: id,
        picture: null,
        initials: id.split("@")[0]?.slice(0, 2).toUpperCase() || "?",
      }));

    return [
      { id: UNASSIGNED_FILTER, label: "Unassigned", picture: null, initials: "" },
      ...base,
      ...extra,
    ];
  }, [assigneeFilters, combinedOrgUsers, getAssigneeDisplayName]);
  const assigneeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    assigneeFilterOptions.forEach((option) => {
      map.set(option.id, option.label);
    });
    return map;
  }, [assigneeFilterOptions]);

  const renderAssigneeControl = useCallback((account: Account) => {
    return (
      <TaskAssigneePicker
        assignees={account.assignees ?? []}
        orgUsers={combinedOrgUsers}
        orgUsersByEmail={orgUsersByEmail}
        onChange={(next) => {
          void updateAccountAssignees(account.id, next);
        }}
        buttonClassName="task-assignee-picker__row-button"
        triggerAvatarSize={18}
        triggerLabel="Set assignees"
        tooltipContent="Set assignees"
        showChevron={false}
        avatarStyle={assigneeAvatarStyle}
        onBeforeOpen={() => {
          closeStageDropdown();
          closePriorityDropdown();
          void refetchOrgUsers();
        }}
        onOpenChange={(isOpen) => {
          setAssigneeDropdownAccountId((current) => {
            if (isOpen) return account.id;
            return current === account.id ? null : current;
          });
        }}
        onCloseAutoFocus={() => {
          focusAccountRowInList(account.id);
        }}
        stopPropagationOnClick
      />
    );
  }, [assigneeAvatarStyle, closePriorityDropdown, closeStageDropdown, combinedOrgUsers, focusAccountRowInList, orgUsersByEmail, refetchOrgUsers, updateAccountAssignees]);

  const assignedAccountsCount = useMemo(() => {
    if (!currentUserEmail) return safeAccounts.length;
    return safeAccounts.filter((summary) =>
      accountAssignedToUser(summary.account, currentUserEmail),
    ).length;
  }, [currentUserEmail, safeAccounts]);

  const accountScopeOptions = useMemo(
    () => [
      {
        scope: "mine" as const,
        label: "Mine",
        count: assignedAccountsCount,
        icon: <UserIcon width={14} height={14} />,
        title: currentUserEmail
          ? `${assignedAccountsCount} assigned ${assignedAccountsCount === 1 ? "account" : "accounts"}`
          : "Accounts assigned to me",
      },
      {
        scope: "all" as const,
        label: "Workspace",
        count: safeAccounts.length,
        icon: <UsersIcon width={14} height={14} />,
        title: `${safeAccounts.length} workspace ${safeAccounts.length === 1 ? "account" : "accounts"}`,
      },
    ],
    [assignedAccountsCount, currentUserEmail, safeAccounts.length],
  );

  // Filter accounts based on Linear-style filters and search
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const filteredAccounts = useMemo(() => {
    let filtered = safeAccounts;

    if (accountScope === "mine" && currentUserEmail) {
      filtered = filtered.filter((summary) =>
        accountAssignedToUser(summary.account, currentUserEmail),
      );
    }

    // Apply status filters (if any selected, show only those that match)
    if (statusFilters.size > 0) {
      filtered = filtered.filter((summary) => {
        const isCold = isAccountCold(summary.last_session_at, summary.next_session_at);
        const isActive = !isCold;
        if (statusFilters.has("active") && isActive) return true;
        if (statusFilters.has("cold") && isCold) return true;
        return false;
      });
    }

    // Apply stage filters (if any selected, show only those that match)
    if (stageFilters.size > 0) {
      filtered = filtered.filter((summary) => {
        const stage = summary.account.stage as AccountStage | null;
        if (!stage) return stageFilters.has(NO_STAGE);
        return stageFilters.has(stage);
      });
    }

    // Apply priority filters (if any selected, show only those that match)
    if (priorityFilters.size > 0) {
      filtered = filtered.filter((summary) => {
        const priority = summary.account.priority as AccountPriority | null;
        if (!priority) return priorityFilters.has(NO_PRIORITY);
        return priorityFilters.has(priority);
      });
    }

    // Apply deal value filters (if any selected, show only those that match)
    if (dealValueFilters.size > 0) {
      filtered = filtered.filter((summary) => {
        const range = getDealValueRange(summary.account.estimated_deal_size);
        return dealValueFilters.has(range);
      });
    }

    // Apply property filters (must match all selected)
    if (propertyFilters.size > 0) {
      filtered = filtered.filter((summary) => {
        if (propertyFilters.has("has-domain") && !summary.account.domain) return false;
        if (propertyFilters.has("has-industry") && !summary.account.industry) return false;
        if (propertyFilters.has("has-next-meeting-booked") && !summary.next_session_at) return false;
        return true;
      });
    }

    // Apply assignee filters (if any selected, show those that match any assignee or unassigned)
    if (assigneeFilters.size > 0) {
      const selected = new Set([...assigneeFilters].map((a) => a.toLowerCase()));
      const wantsUnassigned = selected.has(UNASSIGNED_FILTER);
      filtered = filtered.filter((summary) => {
        const assignees = summary.account.assignees ?? [];
        if (assignees.length === 0) return wantsUnassigned;
        return assignees.some((assignee) => selected.has(assignee.toLowerCase()));
      });
    }

    if (deferredSearchQuery.trim()) {
      const query = deferredSearchQuery.toLowerCase();
      filtered = filtered.filter(
        (summary) =>
          summary.account.name.toLowerCase().includes(query) ||
          summary.account.domain?.toLowerCase().includes(query) ||
          summary.account.industry?.toLowerCase().includes(query)
      );
    }

    return filtered;
  }, [safeAccounts, accountScope, currentUserEmail, statusFilters, stageFilters, priorityFilters, dealValueFilters, propertyFilters, assigneeFilters, deferredSearchQuery]);

  // Sort accounts
  const sortedAccounts = useMemo(() => {
    const sorted = [...filteredAccounts];
    sorted.sort((a, b) => {
      switch (sortField) {
        case "last-meeting": {
          if (a.last_session_at && b.last_session_at) {
            return sortDirection === "desc" ? b.last_session_at - a.last_session_at : a.last_session_at - b.last_session_at;
          }
          if (a.last_session_at) return -1;
          if (b.last_session_at) return 1;
          return a.account.name.localeCompare(b.account.name);
        }
        case "next-meeting": {
          return compareAccountsByNextMeeting(a, b, sortDirection);
        }
        case "name": {
          return sortDirection === "desc"
            ? b.account.name.localeCompare(a.account.name)
            : a.account.name.localeCompare(b.account.name);
        }
        case "meetings": {
          return sortDirection === "desc" ? b.session_count - a.session_count : a.session_count - b.session_count;
        }
        case "duration": {
          return sortDirection === "desc" ? b.total_duration - a.total_duration : a.total_duration - b.total_duration;
        }
        case "deal-value": {
          const aValue = a.account.estimated_deal_size ?? 0;
          const bValue = b.account.estimated_deal_size ?? 0;
          if (aValue === bValue) return a.account.name.localeCompare(b.account.name);
          return sortDirection === "desc" ? bValue - aValue : aValue - bValue;
        }
        case "stage": {
          const aStage = (a.account.stage ?? NO_STAGE) as AccountStage | "No Stage";
          const bStage = (b.account.stage ?? NO_STAGE) as AccountStage | "No Stage";
          const rawAIndex = aStage === NO_STAGE ? Number.POSITIVE_INFINITY : stageSortOrder.indexOf(aStage);
          const rawBIndex = bStage === NO_STAGE ? Number.POSITIVE_INFINITY : stageSortOrder.indexOf(bStage);
          const aIndex = rawAIndex < 0 ? Number.POSITIVE_INFINITY : rawAIndex;
          const bIndex = rawBIndex < 0 ? Number.POSITIVE_INFINITY : rawBIndex;
          if (aIndex !== bIndex) {
            if (aIndex === Number.POSITIVE_INFINITY) return 1;
            if (bIndex === Number.POSITIVE_INFINITY) return -1;
            return sortDirection === "desc" ? bIndex - aIndex : aIndex - bIndex;
          }
          return a.account.name.localeCompare(b.account.name);
        }
        case "priority": {
          const priorityOrder = ["Urgent", "High", "Medium", "Low"];
          const aIdx = a.account.priority ? priorityOrder.indexOf(a.account.priority) : Number.POSITIVE_INFINITY;
          const bIdx = b.account.priority ? priorityOrder.indexOf(b.account.priority) : Number.POSITIVE_INFINITY;
          if (aIdx !== bIdx) {
            if (aIdx === Number.POSITIVE_INFINITY) return 1;
            if (bIdx === Number.POSITIVE_INFINITY) return -1;
            return sortDirection === "desc" ? bIdx - aIdx : aIdx - bIdx;
          }
          return a.account.name.localeCompare(b.account.name);
        }
        default:
          return 0;
      }
    });
    return sorted;
  }, [filteredAccounts, sortField, sortDirection, stageSortOrder]);

  const getSortFieldLabel = (field: SortField): string => {
    switch (field) {
      case "last-meeting":
        return "Last Touch";
      case "next-meeting":
        return "Next Meeting";
      case "name":
        return "Name";
      case "meetings":
        return "Meetings";
      case "duration":
        return "Time";
      case "deal-value":
        return "Deal Value";
      case "stage":
        return "Stage";
      case "priority":
        return "Priority";
    }
  };

  const getSortDirectionLabel = (field: SortField, direction: SortDirection): string => {
    switch (field) {
      case "last-meeting":
        return direction === "desc" ? "Newest" : "Oldest";
      case "next-meeting":
        return direction === "asc" ? "Soonest" : "Furthest";
      case "name":
        return direction === "asc" ? "A-Z" : "Z-A";
      case "meetings":
        return direction === "desc" ? "Most" : "Fewest";
      case "duration":
        return direction === "desc" ? "Longest" : "Shortest";
      case "deal-value":
        return direction === "desc" ? "Highest" : "Lowest";
      case "stage":
        return direction === "asc" ? "Pipeline" : "Reverse";
      case "priority":
        return direction === "asc" ? "Highest First" : "Lowest First";
    }
  };

  const getSortLabel = (field: SortField, direction: SortDirection): string => {
    return `${getSortFieldLabel(field)} (${getSortDirectionLabel(field, direction)})`;
  };

  return (
    <div className={`account-cards-view ${isNarrowMobileLayout ? "account-cards-view--mobile" : ""}`}>
      {/* Header Bar */}
      <div className="accounts-breadcrumb-bar" ref={accountsHeaderRef}>
        <div className="accounts-breadcrumb">
          <span className="accounts-breadcrumb__label">Accounts</span>
          <span className="breadcrumb-pill accounts-breadcrumb__pill">
            {sortedAccounts.length === safeAccounts.length
              ? `${safeAccounts.length} accounts`
              : `${sortedAccounts.length} of ${safeAccounts.length} accounts`}
          </span>
        </div>
        <HeaderActionRow className="accounts-breadcrumb__actions">
          {safeAccounts.length > 0 && (
            <HeaderSearch
              value={searchQuery}
              onValueChange={setAccountViewSearchQuery}
              label="Search accounts"
            />
          )}
          <PresenceAvatars />
          {safeAccounts.length > 0 && (
            <>
              {/* Columns dropdown (pipeline view only) */}
              {viewMode === "pipeline" && (
                <div
                  className="accounts-dropdown accounts-columns-control"
                  ref={columnsDropdownRef}
                >
                  <HeaderActionButton
                    label="Manage columns"
                    icon={<LuColumns3 />}
                    selected={showColumnsDropdown}
                    onClick={() => setShowColumnsDropdown(!showColumnsDropdown)}
                  />
                  {showColumnsDropdown && (
                    <div className="accounts-dropdown__menu">
                      {(() => {
                        const hasPartnerAccounts = safeAccounts.some((summary) => isPartnerAccount(summary.account));
                        const partnerEntry = hasPartnerAccounts
                          ? [{ key: "partner", label: "Partners" }]
                          : [];
                        const entries = [...partnerEntry, ...pipelineColumns];
                        return entries.map((col) => (
                          <button
                            key={col.key}
                            className={`accounts-dropdown__item ${!hiddenColumns.has(col.key) ? "accounts-dropdown__item--active" : ""}`}
                            onClick={() => toggleColumnVisibility(col.key)}
                          >
                            {hiddenColumns.has(col.key) ? <EyeOffIcon width={12} height={12} /> : <CheckIcon width={12} height={12} />}
                            <span>{col.label}</span>
                          </button>
                        ));
                      })()}
                    </div>
                  )}
                </div>
              )}

              {/* View toggle */}
              <HeaderActionGroup label="Account view">
                <HeaderActionButton
                  label="Grid view"
                  icon={<LuLayoutGrid />}
                  selected={viewMode === "grid"}
                  onClick={() => selectAccountViewMode("grid")}
                  aria-pressed={viewMode === "grid"}
                />
                <HeaderActionButton
                  label="Row view"
                  icon={<LuRows3 />}
                  selected={viewMode === "list"}
                  onClick={() => selectAccountViewMode("list")}
                  aria-pressed={viewMode === "list"}
                />
                <HeaderActionButton
                  label="Kanban view"
                  icon={<LuKanban />}
                  selected={viewMode === "pipeline"}
                  onClick={() => selectAccountViewMode("pipeline")}
                  aria-pressed={viewMode === "pipeline"}
                />
              </HeaderActionGroup>

              {(safeAccounts.length > 0 || savedAccountViews.length > 0 || isViewingAccountView) && (
                <div
                  className="accounts-dropdown accounts-view-menu accounts-view-control"
                  ref={viewDropdownRef}
                >
                  <HeaderActionButton
                    label="Views"
                    aria-label={`${visibleAccountView?.name ?? "Account views"}${hasUnsavedAccountViewChanges ? " — unsaved changes" : ""}`}
                    tooltip={`${visibleAccountView?.name ?? "Account views"}${hasUnsavedAccountViewChanges ? " — unsaved changes" : ""}`}
                    icon={<LuGalleryVerticalEnd />}
                    iconOnly={!showFullHeaderActionLabels}
                    selected={showViewDropdown || isViewingAccountView}
                    className="accounts-view-control__trigger"
                    onClick={() => {
                      setShowViewDropdown((prev) => !prev);
                      closeAccountFilterMenu();
                      setShowSortDropdown(false);
                      setShowColumnsDropdown(false);
                    }}
                  />
                  {hasUnsavedAccountViewChanges ? (
                    <span
                      className="accounts-view-control__dirty"
                      aria-label="Unsaved changes"
                    />
                  ) : null}
                  {showViewDropdown && (
                    <div className="accounts-dropdown__menu accounts-view-menu__dropdown">
                      <div className="accounts-dropdown__label">Account views</div>
                      <button
                        className={`accounts-dropdown__item ${!isViewingAccountView ? "accounts-dropdown__item--active" : ""}`}
                        onClick={navigateToAccountsIndex}
                      >
                        {!isViewingAccountView ? <CheckIcon width={12} height={12} /> : <span className="accounts-view-menu__item-spacer" />}
                        <span>Current list</span>
                      </button>
                      {savedAccountViews.length > 0 ? (
                        savedAccountViews.map((view) => {
                          const isActive =
                            activeSavedAccountView?.id === view.id &&
                            !sharedAccountView;
                          return (
                            <button
                              key={view.id}
                              className={`accounts-dropdown__item accounts-view-menu__item ${isActive ? "accounts-dropdown__item--active" : ""}`}
                              onClick={() => navigateToSavedAccountView(view)}
                              title={view.description || view.name}
                            >
                              {isActive ? <CheckIcon width={12} height={12} /> : <span className="accounts-view-menu__item-spacer" />}
                              <span className="accounts-view-menu__item-copy">
                                <span className="accounts-view-menu__item-title">{view.name}</span>
                                {view.description && (
                                  <span className="accounts-view-menu__item-description">{view.description}</span>
                                )}
                              </span>
                            </button>
                          );
                        })
                      ) : (
                        <div className="accounts-view-menu__empty">No saved views</div>
                      )}
                      <div className="accounts-dropdown__divider" />
                      {hasActiveFilters && (
                        <button className="accounts-dropdown__item" onClick={openSaveAccountViewDraft}>
                          <PlusIcon width={12} height={12} />
                          <span>{visibleAccountView ? "Save as new view" : "Save current view"}</span>
                        </button>
                      )}
                      {visibleAccountView && hasUnsavedAccountViewChanges && (
                        <button className="accounts-dropdown__item" onClick={revertAccountViewChanges}>
                          <ResetIcon width={12} height={12} />
                          <span>Revert changes</span>
                        </button>
                      )}
                      {activeSavedAccountView && hasUnsavedAccountViewChanges && hasActiveFilters && (
                        <button className="accounts-dropdown__item" onClick={saveActiveAccountViewSnapshot}>
                          <CheckIcon width={12} height={12} />
                          <span>Save changes</span>
                        </button>
                      )}
                      {activeSavedAccountView && (
                        <button className="accounts-dropdown__item" onClick={() => openEditAccountViewDraft(activeSavedAccountView)}>
                          <EditIcon width={12} height={12} />
                          <span>Edit details</span>
                        </button>
                      )}
                      <button className="accounts-dropdown__item" onClick={copyAccountViewLink}>
                        <LinkIcon width={12} height={12} />
                        <span>Copy share link</span>
                      </button>
                      {activeSavedAccountView && (
                        <>
                          <div className="accounts-dropdown__divider" />
                          <button
                            className="accounts-dropdown__item accounts-dropdown__item--danger"
                            onClick={() => void deleteAccountView(activeSavedAccountView)}
                          >
                            <TrashIcon width={12} height={12} />
                            <span>Delete view</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Filter Button */}
              <FilterMenu
                open={showFilterMenu}
                onOpenChange={(open) => {
                  setShowFilterMenu(open);
                  if (!open) setAssigneeSearchQuery("");
                }}
                categories={FILTER_CATEGORIES}
                renderSubmenu={(activeFilterCategory) => (
                  <>
                        {activeFilterCategory === "scope" && (
                          <>
                            {accountScopeOptions.map((option) => {
                              const isActive = accountScope === option.scope;
                              return (
                                <button
                                  key={option.scope}
                                  className={`filter-menu__item ${isActive ? "filter-menu__item--active" : ""}`}
                                  onClick={() => {
                                    setAccountViewScope(option.scope);
                                  }}
                                  title={option.title}
                                  aria-pressed={isActive}
                                >
                                  {isActive ? <CheckIcon width={12} height={12} /> : option.icon}
                                  <span className="filter-menu__item-label">{option.label}</span>
                                  <span className="filter-menu__item-count">{option.count}</span>
                                </button>
                              );
                            })}
                          </>
                        )}
                        {activeFilterCategory === "status" && (
                          <>
                            {[{ value: "active" as StatusFilter, label: "Active" }, { value: "cold" as StatusFilter, label: "Cold" }].map((s) => (
                              <button
                                key={s.value}
                                className={`filter-menu__item ${statusFilters.has(s.value) ? "filter-menu__item--active" : ""}`}
                                onClick={() => toggleStatusFilter(s.value)}
                              >
                                {statusFilters.has(s.value) && <CheckIcon width={12} height={12} />}
                                <span>{s.label}</span>
                              </button>
                            ))}
                          </>
                        )}
                        {activeFilterCategory === "stage" && (
                          <>
                            {allStages.map((stage) => (
                              <button
                                key={stage}
                                className={`filter-menu__item accounts-filter-menu__stage accounts-filter-menu__stage--${stage.toLowerCase().replace(/\s+/g, '-')} ${stageFilters.has(stage) ? "filter-menu__item--active" : ""}`}
                                onClick={() => toggleStageFilter(stage)}
                              >
                                {stageFilters.has(stage) ? (
                                  <CheckIcon width={12} height={12} />
                                ) : (
                                  <span style={stage === NO_STAGE ? undefined : stageIconColorStyle(stage, configuredStageConfigs)}>
                                    <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={12} />
                                  </span>
                                )}
                                <span>{stage}</span>
                              </button>
                            ))}
                          </>
                        )}
                        {activeFilterCategory === "priority" && (
                          <>
                            {([NO_PRIORITY, ...ACCOUNT_PRIORITIES] as PriorityFilter[]).map((p) => (
                              <button
                                key={p}
                                className={`filter-menu__item ${priorityFilters.has(p) ? "filter-menu__item--active" : ""}`}
                                onClick={() => togglePriorityFilter(p)}
                                aria-label={`Priority ${p}`}
                                title={p}
                              >
                                {priorityFilters.has(p) ? (
                                  <CheckIcon width={12} height={12} />
                                ) : (
                                  <span style={{ color: p === NO_PRIORITY ? "#94a3b8" : PRIORITY_CONFIG[p as AccountPriority].color }}>
                                    <PriorityIcon priority={p === NO_PRIORITY ? null : p} size={12} />
                                  </span>
                                )}
                              </button>
                            ))}
                          </>
                        )}
                        {activeFilterCategory === "deal-value" && (
                          <>
                            {ALL_DEAL_RANGES.map((range) => (
                              <button
                                key={range}
                                className={`filter-menu__item ${dealValueFilters.has(range) ? "filter-menu__item--active" : ""}`}
                                onClick={() => toggleDealValueFilter(range)}
                              >
                                {dealValueFilters.has(range) && <CheckIcon width={12} height={12} />}
                                <span>{range}</span>
                              </button>
                            ))}
                          </>
                        )}
                        {activeFilterCategory === "has-property" && (
                          <>
                            {PROPERTY_FILTER_OPTIONS.map((p) => (
                              <button
                                key={p.value}
                                className={`filter-menu__item ${propertyFilters.has(p.value) ? "filter-menu__item--active" : ""}`}
                                onClick={() => togglePropertyFilter(p.value)}
                              >
                                {propertyFilters.has(p.value) && <CheckIcon width={12} height={12} />}
                                <span>{p.label}</span>
                              </button>
                            ))}
                          </>
                        )}
                        {activeFilterCategory === "assignee" && (
                          <>
                            {assigneeFilterOptions.length >= ASSIGNEE_SEARCH_THRESHOLD && (
                              <div className="filter-menu__submenu-search">
                                <SearchIcon width={12} height={12} />
                                <input
                                  type="text"
                                  placeholder="Search teammates"
                                  value={assigneeSearchQuery}
                                  onChange={(e) => setAssigneeSearchQuery(e.target.value)}
                                />
                              </div>
                            )}
                            {assigneeFilterOptions
                              .filter((assignee) => {
                                const query = assigneeSearchQuery.trim().toLowerCase();
                                if (!query) return true;
                                return assignee.label.toLowerCase().includes(query);
                              })
                              .map((assignee) => (
                                <button
                                  key={assignee.id}
                                  className={`filter-menu__item ${assigneeFilters.has(assignee.id) ? "filter-menu__item--active" : ""}`}
                                  onClick={() => toggleAssigneeFilter(assignee.id)}
                                >
                                  <span
                                    className={`accounts-filter-menu__avatar ${assignee.id === UNASSIGNED_FILTER ? "accounts-filter-menu__avatar--empty" : ""} ${assigneeFilters.has(assignee.id) ? "accounts-filter-menu__avatar--selected" : ""}`}
                                  >
                                    {assignee.id === UNASSIGNED_FILTER ? (
                                      <NoAssigneeIcon width={16} height={16} />
                                    ) : (
                                      <UserAvatar
                                        style={assigneeAvatarStyle}
                                        seed={assignee.id}
                                        size={16}
                                        googlePhotoUrl={assignee.picture}
                                        googlePhotoAlt={assignee.label}
                                        className="accounts-filter-menu__avatar-svg"
                                      />
                                    )}
                                  </span>
                                  <span>{assignee.label}</span>
                                </button>
                              ))}
                          </>
                        )}
                  </>
                )}
                label="Filter"
                ariaLabel="Filter accounts"
                icon={<LuListFilter />}
                iconOnly={!showFullHeaderActionLabels}
                selected={hasActiveFilters}
                onBeforeOpen={() => {
                  setAssigneeSearchQuery("");
                  setShowViewDropdown(false);
                  setShowSortDropdown(false);
                  setSortMenuPosition(null);
                  setShowColumnsDropdown(false);
                }}
                onCategoryChange={(category) => {
                  if (category !== "assignee") setAssigneeSearchQuery("");
                }}
              />

              {/* Sort dropdown */}
              <div className="accounts-dropdown" ref={sortDropdownRef}>
                <HeaderActionButton
                  label="Sort"
                  aria-label={`Sort accounts: ${getSortLabel(sortField, sortDirection)}`}
                  tooltip={`Sort accounts: ${getSortLabel(sortField, sortDirection)}`}
                  icon={<LuArrowUpDown />}
                  iconOnly={!showFullHeaderActionLabels}
                  selected={showSortDropdown}
                  onClick={() => {
                    const next = !showSortDropdown;
                    setShowSortDropdown(next);
                    closeAccountFilterMenu();
                    setShowColumnsDropdown(false);

                    if (next) {
                      const rect = (
                        sortDropdownRef.current?.querySelector(
                          ".header-action-button",
                        ) as HTMLElement | null
                      )?.getBoundingClientRect();
                      if (rect) {
                        setSortMenuPosition(computeMenuPosition(rect, 220));
                      }
                    } else {
                      setSortMenuPosition(null);
                    }
                  }}
                />
              </div>
              {showSortDropdown &&
                sortMenuPosition &&
                createPortal(
                  <div
                    className="accounts-dropdown__menu accounts-dropdown__menu--portal accounts-sort-menu"
                    ref={sortMenuPortalRef}
                    style={{
                      top: sortMenuPosition.top,
                      left: sortMenuPosition.left,
                      maxHeight: sortMenuPosition.maxHeight,
                    }}
                  >
                    <SortMenuContent
                      options={(["last-meeting", "next-meeting", "name", "meetings", "duration", "deal-value", "stage", "priority"] as SortField[]).map(field => ({value:field,label:getSortFieldLabel(field)}))}
                      field={sortField}
                      direction={sortDirection}
                      onFieldChange={field => {
                        if (field !== sortField) setAccountViewSortDirection(getDefaultSortDirectionForField(field));
                        setAccountViewSortField(field);
                      }}
                      onDirectionChange={setAccountViewSortDirection}
                      ascendingLabel={getSortDirectionLabel(sortField, "asc")}
                      descendingLabel={getSortDirectionLabel(sortField, "desc")}
                    />
                  </div>,
                  document.body,
                )}
            </>
          )}

          <HeaderActionButton
            label="Add account"
            icon={<LuPlus />}
            iconOnly={false}
            tone="primary"
            onClick={handleCreateAccount}
          />
        </HeaderActionRow>
      </div>

      {hasActiveFilters && (
        <AccountFilterPillsBar
          statusFilters={statusFilters}
          stageFilters={stageFilters}
          priorityFilters={priorityFilters}
          dealValueFilters={dealValueFilters}
          propertyFilters={propertyFilters}
          assigneeFilters={assigneeFilters}
          assigneeLabelMap={assigneeLabelMap}
          configuredStageConfigs={configuredStageConfigs}
          noStageLabel={NO_STAGE}
          propertyFilterOptions={PROPERTY_FILTER_OPTIONS}
          onClearStatusFilters={() => {
            recordAccountViewLocalOverride({ filters: { status: [] } });
            setStatusFilters(new Set());
          }}
          onClearStageFilters={() => {
            recordAccountViewLocalOverride({ filters: { stage: [] } });
            setStageFilters(new Set());
          }}
          onClearPriorityFilters={() => {
            recordAccountViewLocalOverride({ filters: { priority: [] } });
            setPriorityFilters(new Set());
          }}
          onClearDealValueFilters={() => {
            recordAccountViewLocalOverride({ filters: { dealValue: [] } });
            setDealValueFilters(new Set());
          }}
          onClearPropertyFilters={() => {
            recordAccountViewLocalOverride({ filters: { property: [] } });
            setPropertyFilters(new Set());
          }}
          onClearAssigneeFilters={() => {
            recordAccountViewLocalOverride({ filters: { assignee: [] } });
            setAssigneeFilters(new Set());
          }}
          onClearAll={clearAllFilters}
        />
      )}

      <div
        className={`account-cards-view__content ${
          isInitialAccountsPending || sortedAccounts.length === 0 || viewMode === "grid" ? "account-cards-view__content--padded" : ""
        } ${viewMode === "pipeline" ? "account-cards-view__content--pipeline" : ""} ${viewMode === "list" ? "account-cards-view__content--list" : ""}`}
      >
        {sortedAccounts.length === 0 ? (
          <div className="account-cards-view__empty">
            {searchQuery ? (
              <>
                <SearchIcon width={40} height={40} />
                <h3>No matches</h3>
                <p>No accounts match "{searchQuery}"</p>
              </>
            ) : hasActiveFilters ? (
              <>
                <PiFunnelSimple size={40} />
                <h3>Filtered out</h3>
                <p>{safeAccounts.length} {safeAccounts.length === 1 ? 'account' : 'accounts'} hidden by filters</p>
                <button className="account-cards-view__empty-btn" onClick={clearAllFilters}>
                  Clear filters
                </button>
              </>
            ) : accountScope === "mine" && currentUserEmail && safeAccounts.length > 0 ? (
              <>
                <UserIcon width={40} height={40} />
                <h3>No assigned accounts</h3>
                <p>Switch to All to see workspace accounts.</p>
                <button className="account-cards-view__empty-btn" onClick={() => setAccountViewScope("all")}>
                  Show all
                </button>
              </>
            ) : hasLoadError ? (
              <>
                <CloseIcon width={40} height={40} />
                <h3>Error loading</h3>
                <p>{loadErrorMessage || "Failed to load accounts"}</p>
                <button
                  className="account-cards-view__empty-btn"
                  onClick={() => {
                    void accountsQuery.refetch();
                  }}
                >
                  Retry
                </button>
              </>
            ) : viewMode === "pipeline" && !isInitialAccountsPending && accounts.length > 0 && !safeAccounts.length ? (
              <>
                <h3>No companies in the pipeline</h3>
                <p>{prospectsEnabled
                  ? "Qualify a prospect or set a sales stage to add a company here."
                  : "Set a sales stage to add a company here."}</p>
              </>
            ) : showEmptyState ? (
              <>
                <div className="account-cards-view__empty-art" aria-hidden="true">
                  <svg viewBox="20 0 220 170" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <defs>
                      <linearGradient id="accountCardGrad" x1="110" y1="30" x2="110" y2="120" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--surface-1)" />
                        <stop offset="1" stopColor="var(--surface-2)" />
                      </linearGradient>
                      <linearGradient id="accountAccentGrad" x1="110" y1="20" x2="110" y2="130" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--accent-color)" stopOpacity="0.15" />
                        <stop offset="1" stopColor="var(--accent-color)" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>

                    {/* Floor Shadow */}
                    <ellipse cx="128" cy="136" rx="72" ry="8" fill="color-mix(in srgb, var(--accent-color) 10%, transparent)" />

                    {/* Background card (tilted right) */}
                    <rect x="95" y="32" width="76" height="96" rx="12" transform="rotate(6 133 80)" fill="url(#accountAccentGrad)" stroke="color-mix(in srgb, var(--accent-color) 20%, transparent)" strokeWidth="1.5" />

                    {/* Foreground card */}
                    <rect x="85" y="24" width="86" height="104" rx="12" fill="url(#accountCardGrad)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />

                    {/* Mini Account Graphic (derived from AccountIcon) */}
                    <g transform="translate(104, 36) scale(2)" fill="none" strokeLinecap="round" strokeLinejoin="round">
                      {/* Floor line */}
                      <path d="M3 21h18" stroke="color-mix(in srgb, var(--accent-color) 40%, transparent)" strokeWidth="1" />
                      {/* Right wing/building */}
                      <path d="M19 21V11l-6-4" fill="color-mix(in srgb, var(--text-tertiary) 10%, transparent)" stroke="color-mix(in srgb, var(--text-tertiary) 40%, transparent)" strokeWidth="1" />
                      {/* Main building */}
                      <path d="M5 21V7l8-4v18" fill="color-mix(in srgb, var(--accent-color) 15%, transparent)" stroke="var(--accent-color)" strokeWidth="1" />
                      {/* Windows */}
                      <g stroke="color-mix(in srgb, var(--accent-color) 50%, transparent)" strokeWidth="1.5">
                        <path d="M9 9v.01" />
                        <path d="M9 12v.01" />
                        <path d="M9 15v.01" />
                        <path d="M9 18v.01" />
                      </g>
                    </g>

                    {/* Org Name line */}
                    <rect x="108" y="86" width="40" height="5" rx="2.5" fill="var(--text-tertiary)" opacity="0.4" />

                    {/* Sub Line 1 */}
                    <rect x="115" y="96" width="26" height="3" rx="1.5" fill="var(--accent-color)" opacity="0.4" />

                    {/* Sub Line 2 */}
                    <rect x="110" y="104" width="36" height="3" rx="1.5" fill="var(--text-tertiary)" opacity="0.2" />

                  </svg>
                </div>
                <h3>No accounts yet</h3>
                <p>Track your customer relationships, deal progress, and account notes.</p>
                <button className="account-cards-view__empty-btn" onClick={handleCreateAccount}>
                  <PlusIcon width={16} height={16} />
                  Create Account
                </button>
              </>
            ) : (
              null
            )}
          </div>
        ) : viewMode === "grid" ? (
          <AccountsGrid
            sortedAccounts={sortedAccounts}
            configuredStageConfigs={configuredStageConfigs}
            nextMeetingHighlights={nextMeetingHighlights}
            onViewAccount={onViewAccount}
            openStageDropdown={openStageDropdown}
            openPriorityDropdown={openPriorityDropdown}
            renderAssigneeControl={renderAssigneeControl}
            isPartnerAccount={isPartnerAccount}
            gridHoverReady={gridHoverReady}
          />
        ) : viewMode === "list" ? (
          <AccountsList
            sortedAccounts={sortedAccounts}
            configuredStageConfigs={configuredStageConfigs}
            nextMeetingHighlights={nextMeetingHighlights}
            stageDropdownAccountId={stageDropdownAccountId}
            priorityDropdownAccountId={priorityDropdownAccountId}
            assigneeDropdownAccountId={assigneeDropdownAccountId}
            onViewAccount={onViewAccount}
            openStageDropdown={openStageDropdown}
            openPriorityDropdown={openPriorityDropdown}
            handleEditAccount={handleEditAccount}
            handleDeleteAccount={handleDeleteAccount}
            renderAssigneeControl={renderAssigneeControl}
            isPartnerAccount={isPartnerAccount}
          />
        ) : (
          <AccountsPipeline
            sortedAccounts={sortedAccounts}
            configuredStages={configuredStages}
            configuredStageConfigs={configuredStageConfigs}
            pipelineColumns={pipelineColumns}
            hiddenColumns={hiddenColumns}
            dropTargetColumn={dropTargetColumn}
            draggingAccountId={draggingAccountId}
            suppressPipelineHover={suppressPipelineHover}
            nextMeetingHighlights={nextMeetingHighlights}
            stageDropdownAccountId={stageDropdownAccountId}
            stageDropdownRef={stageDropdownRef}
            stageDisqualifiedSubmenuPortalRef={stageDisqualifiedSubmenuPortalRef}
            onViewAccount={onViewAccount}
            openStageDropdown={openStageDropdown}
            scheduleStageDropdownHoverClose={scheduleStageDropdownHoverClose}
            handleEditAccount={handleEditAccount}
            handleDeleteAccount={handleDeleteAccount}
            renderAssigneeControl={renderAssigneeControl}
            isPartnerAccount={isPartnerAccount}
            handleDragOver={handleDragOver}
            handleDrop={handleDrop}
            handleDragStart={handleDragStart}
            handleDragEnd={handleDragEnd}
          />
        )}
      </div>

      <InlineStageDropdown
        stageDropdownAccountId={stageDropdownAccountId}
        stageDropdownPos={stageDropdownPos}
        stageDropdownAccount={stageDropdownAccount}
        stageDropdownRef={stageDropdownRef}
        configuredStages={configuredStages}
        configuredStageConfigs={configuredStageConfigs}
        shouldAutoFocus={stageDropdownShouldAutoFocus}
        closeOnMouseLeave={stageDropdownPlacement === "submenu"}
        onMouseEnter={cancelStageDropdownHoverClose}
        onMouseLeave={scheduleStageDropdownHoverClose}
        stageDisqualifiedAnchorRef={stageDisqualifiedAnchorRef}
        showStageDisqualifiedSubmenuNow={showStageDisqualifiedSubmenuNow}
        hideStageDisqualifiedSubmenu={hideStageDisqualifiedSubmenu}
        handleInlineStageChange={handleInlineStageChange}
        showStageDisqualifiedSubmenu={showStageDisqualifiedSubmenu}
        stageDisqualifiedSubmenuPos={stageDisqualifiedSubmenuPos}
        stageDisqualifiedSubmenuPortalRef={stageDisqualifiedSubmenuPortalRef}
        stageDisqualifiedSubmenuSide={stageDisqualifiedSubmenuSide}
        cancelHideStageDisqualifiedSubmenu={cancelHideStageDisqualifiedSubmenu}
        onClose={() => {
          const accountId = stageDropdownAccountId;
          const trigger = stageDropdownTriggerRef.current;
          if (trigger?.isConnected) trigger.focus({ preventScroll: true });
          closeStageDropdown();
          if (!trigger?.isConnected && accountId !== null) {
            focusAccountRowInList(accountId);
          }
        }}
      />

      <InlinePriorityDropdown
        priorityDropdownAccountId={priorityDropdownAccountId}
        priorityDropdownPos={priorityDropdownPos}
        priorityDropdownAccount={priorityDropdownAccount}
        priorityDropdownRef={priorityDropdownRef}
        handleInlinePriorityChange={handleInlinePriorityChange}
        onClose={() => {
          const accountId = priorityDropdownAccountId;
          closePriorityDropdown();
          if (accountId !== null) {
            focusAccountRowInList(accountId);
          }
        }}
      />

      {accountViewDraftMode && createPortal(
        <div
          className="account-view-modal__backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              closeAccountViewDraft();
            }
          }}
        >
          <form
            className="account-view-modal"
            onSubmit={(event) => {
              event.preventDefault();
              saveAccountViewDraft();
            }}
          >
            <div className="account-view-modal__header">
              <h3>{accountViewDraftMode === "edit-details" ? "Edit View" : "Save View"}</h3>
              <button
                type="button"
                className="account-view-modal__close"
                onClick={closeAccountViewDraft}
                aria-label="Close"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>
            <label className="account-view-modal__field">
              <span>Name</span>
              <input
                value={accountViewDraftName}
                onChange={(event) => setAccountViewDraftName(event.target.value)}
                maxLength={80}
                autoFocus
              />
            </label>
            <label className="account-view-modal__field">
              <span>Description</span>
              <textarea
                value={accountViewDraftDescription}
                onChange={(event) => setAccountViewDraftDescription(event.target.value)}
                maxLength={240}
                rows={3}
              />
            </label>
            <div className="account-view-modal__actions">
              <button type="button" className="account-view-modal__button" onClick={closeAccountViewDraft}>
                Cancel
              </button>
              <button type="submit" className="account-view-modal__button account-view-modal__button--primary">
                {accountViewDraftMode === "edit-details" ? "Save Details" : "Save View"}
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {showModal && (
        <AccountModal
          account={editingAccount}
          onMerged={onViewAccount}
          onClose={() => setShowModal(false)}
          onSave={handleModalSave}
        />
      )}
    </div>
  );
}
