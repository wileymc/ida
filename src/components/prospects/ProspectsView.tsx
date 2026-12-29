import { updateProspectTracking } from "../../lib/prospectTracking";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { createPortal } from "react-dom";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  FiAlertCircle,
  FiArrowDown,
  FiArrowUp,
  FiBarChart2,
  FiCheck,
  FiCircle,
  FiClock,
  FiCpu,
  FiDatabase,
  FiExternalLink,
  FiFlag,
  FiGlobe,
  FiInbox,
  FiMoreHorizontal,
  FiPlus,
  FiSliders,
  FiTag,
  FiTrash2,
  FiUserPlus,
  FiX,
} from "react-icons/fi";
import {
  LuArrowDownToLine,
  LuArrowUpFromLine,
  LuGripVertical,
  LuListFilter,
  LuLink2,
  LuPlus,
  LuRadar,
  LuSlidersHorizontal,
} from "react-icons/lu";
import { PiBuildings, PiTarget } from "react-icons/pi";
import { toast } from "sonner";
import { useAccountsListQuery } from "../../hooks/queries/useAccountsQuery";
import { ActionIconButton } from "../ActionIconButton";
import { useWorkspaceConfigQuery } from "../../hooks/queries/useVaultsQuery";
import {
  askDialog,
  invoke,
  isDesktop,
  listen,
  saveDialog,
  writeClipboardText,
} from "../../lib/platform";
import {
  buildProspectViewLink,
  parseProspectViewHash,
  type ProspectFilters,
  type ProspectSortField as SortField,
} from "../../lib/prospectViewLink";
import { queryKeys } from "../../lib/queryClient";
import {
  DEFAULT_PROSPECTS_PAGE_SIZE,
  buildProspectsPagedQueryKey,
} from "../../lib/prospectQueryDefaults";
import { isProspectResearchToolEvent } from "../../lib/prospectResearch";
import {
  moveProspectColumn,
  prospectColumnOrderStorageKey,
  reconcileProspectColumnOrder,
  type ProspectColumnDropPlacement,
} from "../../lib/prospectColumnOrder";
import {
  PROSPECT_ENRICHMENT_STATUSES,
  PROSPECT_INDUSTRIES,
  PROSPECT_ATTRIBUTE_DISPLAY_TYPES,
  PROSPECT_PROPERTY_KEYS,
  PROSPECT_STATUS_CONFIGS,
  PROSPECT_SYSTEM_PROPERTY_KEYS,
  PROSPECT_STATUSES,
  findDuplicateAccount,
  getAccountProperty,
  inferProspectAttributeDisplayType,
  inferProspectNameFromDomain,
  isProspectAccount,
  isQualifiedAccount,
  normalizeProspectDomain,
  normalizeProspectIndustry,
  parseAccountCustomProperties,
  parseProspectCsv,
  prospectCustomPropertiesFromCsvRow,
  prospectCustomAttributeKeys,
  prospectNeedsAiEnhancement,
  serializeProspectsCsv,
  setAccountProperties,
  setAccountPropertyType,
  type CsvProspectRow,
  type ProspectAttributeDisplayType,
  type ProspectStatus,
} from "../../lib/prospects";
import type { Account, EntityId, ProspectPageResult } from "../../types";
import { toastError } from "../../utils/toastUtils";
import { AccountFaviconImage } from "../AccountFaviconImage";
import { ProspectAttributeCell } from "./ProspectAttributeCell";
import { ProspectStatusCell } from "./ProspectStatusCell";
import { StageIcon, stageBadgeStyle } from "../StageIcon";
import { HeaderActionButton } from "../HeaderActionButton";
import { HeaderActionRow } from "../HeaderActionRow";
import { HeaderSearch } from "../HeaderSearch";
import { FilterMenu } from "../FilterMenu";
import { useResponsiveHeaderActionLabels } from "../shared/useResponsiveHeaderActionLabels";
import { estimateMenuHeight } from "../shared/menuPosition";
import {
  AccountDropdownPicker,
  type AccountDropdownOption,
} from "../AccountDropdownPicker";
import { CloseIcon, SearchIcon } from "../icons";
import { FindPeopleModal } from "../FindPeopleModal";
import "../AccountCardsView.css";
import "../AccountModal.css";
import "../shared/navigable-row.css";
import "./ProspectsView.css";

interface ProspectDraft {
  name: string;
  domain: string;
  industry: string;
  source: string;
  bulk: string;
}

type ProspectFilterCategory =
  "status" | "source" | "industry" | "enrichment" | "score" | "domain";

interface ProspectsViewProps {
  onViewAccount?: (accountId: EntityId) => void;
}

interface ProspectAiEnhancement {
  id: string;
  domain?: string | null;
  domain_confidence?: number | null;
  industry?: string | null;
  industry_confidence?: number | null;
  attributes?: ProspectAiAttributeSuggestion[];
}

interface ProspectAiAttributeSuggestion {
  key: string;
  value: string;
  confidence: number;
}

interface ProspectEnhancementAttributeDefinition {
  key: string;
  type: ProspectAttributeDisplayType;
}

interface ProspectEnhancementDiff {
  key: string;
  accountId: string;
  accountName: string;
  field: "domain" | "industry" | "attribute";
  attributeKey?: string;
  attributeType?: ProspectAttributeDisplayType;
  currentValue: string;
  suggestedValue: string;
  confidence: number;
  selected: boolean;
}

interface ProspectViewIndexEntry {
  completeness: number;
  enrichment: string;
  properties: ReadonlyMap<string, string>;
  propertyTypes: ReadonlyMap<string, ProspectAttributeDisplayType>;
  score: number;
  searchable: string;
  source: string;
  status: ProspectStatus;
}

type ProspectTableColumnKind =
  | "company"
  | "status"
  | "score"
  | "industry"
  | "source"
  | "completeness"
  | "custom"
  | "updated";

interface ProspectTableColumn {
  id: string;
  kind: ProspectTableColumnKind;
  label: string;
  width: number;
  sortField: SortField;
  customKey?: string;
  customDisplayType?: ProspectAttributeDisplayType;
}

interface ProspectResearchSource {
  title: string;
  url: string;
}

interface ProspectDiscoveryCandidate {
  name: string;
  domain: string;
  industry?: string | null;
  fit_score: number;
  confidence: number;
  reason: string;
  sources: ProspectResearchSource[];
  selected: boolean;
}

interface ProspectDiscoveryProgress {
  progressId: string;
  kind:
    | "request_started"
    | "started"
    | "search_started"
    | "searching"
    | "search_completed"
    | "synthesizing";
  toolCallId?: string;
  action?: "search" | "open_page" | "find_in_page";
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
  domains?: string[];
}

interface ProspectAttributeRemovalFinished {
  jobId: string;
  attributeKey: string;
  updatedCount: number;
  error: string | null;
}

const EMPTY_DRAFT: ProspectDraft = {
  name: "",
  domain: "",
  industry: "",
  source: "Manual",
  bulk: "",
};

const EMPTY_FILTERS: ProspectFilters = {
  statuses: [],
  sources: [],
  industries: [],
  enrichment: [],
  minimumScore: 0,
  onlyMissingDomain: false,
};

const DEFAULT_SOURCES = [
  "AI research",
  "Outbound",
  "Inbound",
  "Event",
  "Referral",
  "Partner",
  "Research",
  "CSV import",
  "Manual",
];

const DEFAULT_AI_ENRICHMENT_ATTRIBUTES = [
  { key: "Company description", type: "text" },
  { key: "Headquarters", type: "text" },
  { key: "Employee range", type: "text" },
  { key: "Founded year", type: "number" },
  { key: "Company type", type: "text" },
  { key: "LinkedIn URL", type: "url" },
  { key: "Target market", type: "text" },
  { key: "Primary offerings", type: "list" },
] as const satisfies readonly ProspectEnhancementAttributeDefinition[];

const INDUSTRY_DROPDOWN_OPTIONS: AccountDropdownOption[] =
  PROSPECT_INDUSTRIES.map((industry) => ({
    id: industry,
    name: industry,
  }));

function industryDropdownOptions(
  currentIndustry: string | null | undefined,
): AccountDropdownOption[] {
  const current = currentIndustry?.trim();
  if (
    !current ||
    PROSPECT_INDUSTRIES.some((industry) => industry === current)
  ) {
    return INDUSTRY_DROPDOWN_OPTIONS;
  }
  return [
    { id: current, name: `${current} (nonstandard)` },
    ...INDUSTRY_DROPDOWN_OPTIONS,
  ];
}

const PROSPECT_STANDARD_ATTRIBUTES = [
  ["Company", "Account"],
  ["Status", "Lifecycle"],
  ["ICP score", "Number"],
  ["Industry", "Text"],
  ["Source", "Text"],
  ["Data health", "Calculated"],
  ["Updated", "Date"],
] as const;

const PROSPECT_TABLE_MIN_WIDTH = 1100;
const PROSPECT_TABLE_BASE_WIDTH = 960;
const PROSPECT_STANDARD_TABLE_COLUMNS: readonly ProspectTableColumn[] = [
  {
    id: "company",
    kind: "company",
    label: "Company",
    width: 230,
    sortField: "name",
  },
  {
    id: "status",
    kind: "status",
    label: "Status",
    width: 112,
    sortField: "status",
  },
  {
    id: "score",
    kind: "score",
    label: "ICP score",
    width: 80,
    sortField: "score",
  },
  {
    id: "industry",
    kind: "industry",
    label: "Industry",
    width: 150,
    sortField: "industry",
  },
  {
    id: "source",
    kind: "source",
    label: "Source",
    width: 118,
    sortField: "source",
  },
  {
    id: "completeness",
    kind: "completeness",
    label: "Data health",
    width: 110,
    sortField: "completeness",
  },
  {
    id: "updated",
    kind: "updated",
    label: "Updated",
    width: 92,
    sortField: "updated",
  },
];
const PROSPECT_ATTRIBUTE_COLUMN_WIDTHS: Record<
  ProspectAttributeDisplayType,
  number
> = {
  boolean: 88,
  currency: 112,
  date: 112,
  list: 174,
  number: 84,
  percentage: 84,
  text: 174,
  url: 174,
};

const PROSPECT_ATTRIBUTE_TYPE_LABELS: Record<
  ProspectAttributeDisplayType,
  string
> = {
  boolean: "Yes / No",
  currency: "Currency",
  date: "Date",
  list: "List",
  number: "Number",
  percentage: "Percent",
  text: "Text",
  url: "URL",
};

const getStatus = (account: Account): ProspectStatus => {
  const value = getAccountProperty(account, PROSPECT_PROPERTY_KEYS.status);
  return PROSPECT_STATUSES.includes(value as ProspectStatus)
    ? (value as ProspectStatus)
    : "New";
};

const normalizeProspectPropertyKey = (key: string): string =>
  key.trim().toLowerCase();

const formatRelativeDate = (unixSeconds: number): string => {
  const elapsed = Math.max(0, Date.now() - unixSeconds * 1000);
  const days = Math.floor(elapsed / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
};

const prospectEnhancementErrorMessage = (error: unknown): string => {
  const message = String(
    error instanceof Error ? error.message : (error ?? ""),
  ).trim();
  const normalized = message.toLowerCase();
  if (
    normalized.includes("unknown command") ||
    normalized.includes("command enhance_prospects not found")
  )
    return "Restart Ida to load the AI enhancement service.";
  if (
    normalized.includes("401") ||
    normalized.includes("unauthorized") ||
    normalized.includes("missing_auth")
  )
    return "Your sign-in has expired. Sign in again and retry.";
  if (
    normalized.includes("402") ||
    normalized.includes("free_tier") ||
    normalized.includes("subscription")
  )
    return "AI enhancement requires an active plan.";
  if (
    normalized.includes("valid json") ||
    normalized.includes("did not contain json")
  )
    return "AI returned an unreadable response. Please retry.";
  if (!message) return "The AI service did not return an error message.";
  return message.length > 180 ? `${message.slice(0, 177)}…` : message;
};

const normalizeEnhancementAttributeValue = (
  value: unknown,
  type: ProspectAttributeDisplayType,
): string => {
  const normalized = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";

  if (type === "boolean") {
    if (/^(?:true|yes|y|1)$/i.test(normalized)) return "true";
    if (/^(?:false|no|n|0)$/i.test(normalized)) return "false";
    return "";
  }
  if (type === "number" || type === "currency" || type === "percentage") {
    const numeric = normalized
      .replace(/[$€£¥,%]/g, "")
      .replace(/,/g, "")
      .trim();
    if (!numeric || !Number.isFinite(Number(numeric))) return "";
    return numeric;
  }
  if (type === "date" && Number.isNaN(Date.parse(normalized))) return "";
  if (type === "url") {
    const candidate = /^https?:\/\//i.test(normalized)
      ? normalized
      : `https://${normalized}`;
    try {
      const parsed = new URL(candidate);
      if (!parsed.hostname.includes(".")) return "";
      return parsed.toString().replace(/\/$/, "");
    } catch {
      return "";
    }
  }
  return normalized.slice(0, type === "text" ? 1_000 : 500);
};

function ProspectResearchActivity({
  prompt,
  events,
}: {
  prompt: string;
  events: ProspectDiscoveryProgress[];
}) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  useEffect(() => {
    const startedAt = Date.now();
    const interval = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(interval);
  }, []);

  const searches = useMemo(() => {
    const byId = new Map<
      string,
      {
        id: string;
        status: "active" | "complete";
        action?: ProspectDiscoveryProgress["action"];
        query?: string;
        queries: string[];
        url?: string;
        pattern?: string;
        domains: string[];
      }
    >();
    let anonymousToolCallId: string | null = null;
    for (const event of events) {
      if (!isProspectResearchToolEvent(event.kind)) continue;
      if (!event.toolCallId && event.kind === "search_started") {
        anonymousToolCallId = `search-${byId.size + 1}`;
      }
      const id: string =
        event.toolCallId ?? anonymousToolCallId ?? `search-${byId.size + 1}`;
      if (!event.toolCallId) anonymousToolCallId = id;
      const current = byId.get(id);
      byId.set(id, {
        id,
        status:
          event.kind === "search_completed"
            ? "complete"
            : (current?.status ?? "active"),
        action: event.action ?? current?.action,
        query: event.query ?? current?.query,
        queries: event.queries?.length
          ? event.queries
          : (current?.queries ?? []),
        url: event.url ?? current?.url,
        pattern: event.pattern ?? current?.pattern,
        domains: event.domains?.length
          ? event.domains
          : (current?.domains ?? []),
      });
      if (!event.toolCallId && event.kind === "search_completed") {
        anonymousToolCallId = null;
      }
    }
    return Array.from(byId.values());
  }, [events]);

  const isSynthesizing = events.some((event) => event.kind === "synthesizing");
  const hasModelStarted = events.some((event) => event.kind === "started");
  const hasActiveSearch = searches.some((search) => search.status === "active");
  const activityLabel = isSynthesizing
    ? "Reviewing evidence"
    : hasActiveSearch
      ? "Searching the web"
      : hasModelStarted
        ? "Planning research"
        : "Starting research";

  return (
    <div
      className="prospects-research-activity"
      role="status"
      aria-live="polite"
    >
      <div className="prospects-research-activity__heading">
        <span className="prospects-research-activity__icon">
          <LuRadar />
        </span>
        <div>
          <strong>{activityLabel}</strong>
          <span>{elapsedSeconds}s</span>
        </div>
      </div>

      <p className="prospects-research-activity__prompt">“{prompt}”</p>

      <div className="prospects-research-activity__steps">
        {searches.length ? (
          searches.map((search) => (
            <ResearchActivityRow
              key={search.id}
              action={search.action}
              query={search.query}
              queries={search.queries}
              url={search.url}
              pattern={search.pattern}
              domains={search.domains}
              status={search.status}
            />
          ))
        ) : (
          <div className="prospects-research-activity__status">
            <span aria-hidden="true" />
            {hasModelStarted
              ? "Choosing search queries and sources"
              : "Connecting to the research model"}
          </div>
        )}

        {isSynthesizing ? (
          <div className="prospects-research-activity__synthesis">
            <span aria-hidden="true" />
            Reading tool output and preparing matches
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ResearchActivityRow({
  action,
  query,
  queries,
  url,
  pattern,
  domains,
  status,
}: {
  action?: ProspectDiscoveryProgress["action"];
  query?: string;
  queries: string[];
  url?: string;
  pattern?: string;
  domains: string[];
  status: "active" | "complete";
}) {
  const actionLabel =
    action === "open_page"
      ? "Open page"
      : action === "find_in_page"
        ? "Find on page"
        : "Search the web";
  const toolName =
    action === "open_page"
      ? "web.open"
      : action === "find_in_page"
        ? "web.find"
        : "web.search";
  const toolInput =
    queries.length > 0
      ? queries.join(" · ")
      : query
        ? query
        : action === "find_in_page" && pattern
          ? `${pattern}${url ? ` · ${url}` : ""}`
          : url;

  return (
    <div className={`prospects-research-step is-${status}`}>
      <span className="prospects-research-step__icon">
        {status === "complete" ? <FiCheck /> : <FiGlobe />}
      </span>
      <div className="prospects-research-step__body">
        <div>
          <strong>{actionLabel}</strong>
          <code>{toolName}</code>
          <span>{status === "complete" ? "Done" : "Running"}</span>
        </div>
        <span>{toolInput || "Tool call started"}</span>
        {domains.length ? (
          <small>
            {domains.length} source{domains.length === 1 ? "" : "s"} ·{" "}
            {domains.slice(0, 4).join(" · ")}
          </small>
        ) : null}
      </div>
    </div>
  );
}

function ProspectNameCell({
  account,
  disabled,
  onCommit,
}: {
  account: Account;
  disabled: boolean;
  onCommit: (name: string) => void | Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [draftName, setDraftName] = useState(account.name);

  useEffect(() => {
    if (!isEditing) setDraftName(account.name);
  }, [account.name, isEditing]);

  useEffect(() => {
    if (!isEditing) return;
    const focusFrame = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(focusFrame);
  }, [isEditing]);

  const cancelEditing = () => {
    setDraftName(account.name);
    setIsEditing(false);
  };

  const commitName = async () => {
    if (isSaving) return;
    const nextName = draftName.trim();
    if (!nextName || nextName === account.name) {
      if (!nextName) setDraftName(account.name);
      setIsEditing(false);
      return;
    }

    setIsSaving(true);
    try {
      await onCommit(nextName);
      setIsEditing(false);
    } catch (error) {
      console.error("Failed to update prospect name", error);
      toastError("Could not update prospect name");
      inputRef.current?.focus({ preventScroll: true });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="prospects-company">
      <span className="prospects-company__open" aria-hidden="true">
        <span className="prospects-company-logo account-card__logo">
          <AccountFaviconImage
            domain={account.domain}
            requestSize={32}
            className="account-card__logo-image"
            alt=""
            fallback={
              <span className="account-card__logo-initials">
                {account.name.charAt(0).toUpperCase()}
              </span>
            }
          />
        </span>
      </span>
      {isEditing ? (
        <input
          ref={inputRef}
          className="prospects-company__input"
          value={draftName}
          onChange={(event) => setDraftName(event.target.value)}
          onBlur={() => void commitName()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelEditing();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              void commitName();
            }
          }}
          readOnly={isSaving}
          aria-busy={isSaving}
          aria-label={`Edit name for ${account.name}`}
        />
      ) : (
        <button
          className="prospects-company__name"
          type="button"
          onClick={() => {
            setDraftName(account.name);
            setIsEditing(true);
          }}
          disabled={disabled}
          aria-label={`Edit name for ${account.name}`}
          title="Edit prospect name"
        >
          <strong>{account.name}</strong>
        </button>
      )}
    </div>
  );
}

const isProspectRowInteractiveTarget = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  Boolean(
    target.closest(
      "button, a, input, select, textarea, [contenteditable='true'], [role='button'], [role='textbox']",
    ),
  );

export function ProspectsView({ onViewAccount }: ProspectsViewProps) {
  const queryClient = useQueryClient();
  const accountsQuery = useAccountsListQuery();
  const allAccounts = accountsQuery.data ?? [];
  const { data: workspaceConfig, isPending: isWorkspaceConfigPending } =
    useWorkspaceConfigQuery();
  const activeWorkspaceVaultId =
    workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
  const [initialView] = useState(() => parseProspectViewHash(window.location.hash));
  const [search, setSearch] = useState(initialView.search);
  const [sortField, setSortField] = useState(initialView.sortField);
  const [sortCustomField, setSortCustomField] = useState(initialView.sortCustomField);
  const [sortCustomFieldType, setSortCustomFieldType] = useState(initialView.sortCustomFieldType);
  const [sortDirection, setSortDirection] = useState(initialView.sortDirection);
  const [filters, setFilters] = useState(initialView.filters);
  const [linkCopied, setLinkCopied] = useState(false);

  useEffect(() => {
    if (!linkCopied) return;
    const timer = window.setTimeout(() => setLinkCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [linkCopied]);

  const copyViewLink = async () => {
    try {
      await writeClipboardText(buildProspectViewLink({
        search, filters, sortField, sortDirection, sortCustomField, sortCustomFieldType,
      }));
      setLinkCopied(true);
    } catch {
      toastError("Failed to copy prospects link");
    }
  };

  const [showFilters, setShowFilters] = useState(false);
  const [filterValueSearch, setFilterValueSearch] = useState("");
  const [showSourceModal, setShowSourceModal] = useState(false);
  const [showDiscoveryModal, setShowDiscoveryModal] = useState(false);
  const [showAttributesDrawer, setShowAttributesDrawer] = useState(false);
  const [showQualifyModal, setShowQualifyModal] = useState(false);
  const [draft, setDraft] = useState<ProspectDraft>(EMPTY_DRAFT);
  const [attributeName, setAttributeName] = useState("");
  const [attributeType, setAttributeType] = useState<
    ProspectAttributeDisplayType | "auto"
  >("text");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [qualifyIds, setQualifyIds] = useState<string[]>([]);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [isApplyingEnhancements, setIsApplyingEnhancements] = useState(false);
  const [enhancementDiffs, setEnhancementDiffs] = useState<
    ProspectEnhancementDiff[]
  >([]);
  const [isImporting, setIsImporting] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isUpdatingTracking, setIsUpdatingTracking] = useState(false);
  const [discoveryPrompt, setDiscoveryPrompt] = useState("");
  const [discoveryCandidates, setDiscoveryCandidates] = useState<
    ProspectDiscoveryCandidate[]
  >([]);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [discoveryProgress, setDiscoveryProgress] = useState<
    ProspectDiscoveryProgress[]
  >([]);
  const [isAddingDiscovered, setIsAddingDiscovered] = useState(false);
  const [removingAttributeKey, setRemovingAttributeKey] = useState<
    string | null
  >(null);
  const [hiddenAttributeKeys, setHiddenAttributeKeys] = useState<Set<string>>(
    new Set(),
  );
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [draggedColumnId, setDraggedColumnId] = useState<string | null>(null);
  const [columnDropHint, setColumnDropHint] = useState<{
    columnId: string;
    placement: ProspectColumnDropPlacement;
  } | null>(null);
  const [columnOrderAnnouncement, setColumnOrderAnnouncement] = useState("");
  const [updatingAttributeTypeKey, setUpdatingAttributeTypeKey] = useState<
    string | null
  >(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [rowMenuPosition, setRowMenuPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const [hunterAccount, setHunterAccount] = useState<Account | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    headerRef: prospectsHeaderRef,
    showTextLabels: showProspectsHeaderActionLabels,
  } = useResponsiveHeaderActionLabels<HTMLElement>(960);
  const attributeDrawerRef = useRef<HTMLElement>(null);
  const attributeNameInputRef = useRef<HTMLInputElement>(null);
  const pendingAttributeRemovalKeysRef = useRef<Set<string>>(new Set());
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  // The input stays urgent while the paged query transitions independently.
  const deferredSearch = useDeferredValue(search);
  const {
    data: prospectsPageData,
    fetchNextPage: fetchNextProspectsPage,
    hasNextPage: hasNextProspectsPage,
    isError: isProspectsQueryError,
    isFetching: isFetchingProspects,
    isFetchingNextPage: isFetchingNextProspectsPage,
    isLoading: isLoadingProspects,
    error: prospectsQueryError,
    refetch: refetchProspects,
  } = useInfiniteQuery({
    queryKey: buildProspectsPagedQueryKey({
      activeVaultId: activeWorkspaceVaultId ?? "none",
      searchQuery: deferredSearch,
      statuses: filters.statuses,
      sources: filters.sources,
      industries: filters.industries,
      enrichment: filters.enrichment,
      minimumScore: filters.minimumScore,
      onlyMissingDomain: filters.onlyMissingDomain,
      sortField,
      sortCustomField,
      sortCustomFieldType,
      sortDirection,
    }),
    queryFn: async ({ pageParam }) => {
      if (!activeWorkspaceVaultId) {
        return {
          prospects: [],
          total_count: 0,
          unfiltered_count: 0,
          has_more: false,
        } satisfies ProspectPageResult;
      }
      return invoke<ProspectPageResult>("get_prospects_page", {
        limit: DEFAULT_PROSPECTS_PAGE_SIZE,
        offset: pageParam,
        searchQuery: deferredSearch.trim() || null,
        statuses: filters.statuses,
        sources: filters.sources,
        industries: filters.industries,
        enrichment: filters.enrichment,
        minimumScore: filters.minimumScore,
        onlyMissingDomain: filters.onlyMissingDomain,
        sortField,
        sortCustomField,
        sortCustomFieldType,
        sortDirection,
      });
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      if (!lastPage?.has_more) return undefined;
      return pages.reduce(
        (count, page) => count + (page?.prospects.length ?? 0),
        0,
      );
    },
    enabled: !isWorkspaceConfigPending && Boolean(activeWorkspaceVaultId),
    placeholderData: (previousData) => previousData,
    retry: (failureCount, error) =>
      String(error ?? "").includes("Session DB not initialized")
        ? failureCount < 5
        : failureCount < 1,
    retryDelay: (attemptIndex) => Math.min(4000, 300 * 2 ** attemptIndex),
  });

  const prospects = useMemo(
    () => allAccounts.filter((summary) => isProspectAccount(summary.account)),
    [allAccounts],
  );

  const visibleProspects = useMemo(
    () =>
      prospectsPageData?.pages.flatMap((page) => page?.prospects ?? []) ?? [],
    [prospectsPageData],
  );
  const totalProspectCount = prospectsPageData?.pages[0]?.total_count ?? 0;
  const unfilteredProspectCount =
    prospectsPageData?.pages[0]?.unfiltered_count ?? prospects.length;

  const prospectViewIndex = useMemo(() => {
    const index = new Map<string, ProspectViewIndexEntry>();

    for (const summary of prospects) {
      const { account } = summary;
      const properties = new Map<string, string>();
      const propertyTypes = new Map<string, ProspectAttributeDisplayType>();
      for (const property of parseAccountCustomProperties(
        account.custom_properties,
      )) {
        const key = normalizeProspectPropertyKey(property.key);
        if (key && !properties.has(key)) properties.set(key, property.value);
        if (key && property.type && !propertyTypes.has(key)) {
          propertyTypes.set(key, property.type);
        }
      }

      const property = (key: string) =>
        properties.get(normalizeProspectPropertyKey(key)) ?? "";
      const rawStatus = property(PROSPECT_PROPERTY_KEYS.status);
      const status = PROSPECT_STATUSES.includes(rawStatus as ProspectStatus)
        ? (rawStatus as ProspectStatus)
        : "New";
      const source = property(PROSPECT_PROPERTY_KEYS.source);
      const rawScore = property(PROSPECT_PROPERTY_KEYS.score);
      const numericScore = Number(rawScore);
      const score = Number.isFinite(numericScore)
        ? Math.max(0, Math.min(100, numericScore))
        : 0;
      const completedFields = [
        account.name,
        account.domain,
        account.industry,
        source,
        rawScore,
      ].filter((value) => String(value ?? "").trim()).length;

      index.set(String(account.id), {
        completeness: Math.round((completedFields / 5) * 100),
        enrichment:
          property(PROSPECT_PROPERTY_KEYS.enrichment) || "Not started",
        properties,
        score,
        searchable: [
          account.name,
          account.domain,
          account.industry,
          status,
          ...properties.values(),
        ]
          .join(" ")
          .toLowerCase(),
        source,
        status,
        propertyTypes,
      });
    }

    return index;
  }, [prospects]);

  const indexedProperty = useCallback(
    (account: Account, key: string) =>
      prospectViewIndex
        .get(String(account.id))
        ?.properties.get(normalizeProspectPropertyKey(key)) ?? "",
    [prospectViewIndex],
  );

  const customAttributeKeys = useMemo(
    () =>
      prospectCustomAttributeKeys(
        prospects.map((summary) => summary.account),
      ).filter((key) => !hiddenAttributeKeys.has(key.toLowerCase())),
    [hiddenAttributeKeys, prospects],
  );

  const customAttributeExplicitTypes = useMemo(
    () =>
      new Map(
        customAttributeKeys.map((key) => [
          key,
          prospects
            .map((summary) =>
              prospectViewIndex
                .get(String(summary.account.id))
                ?.propertyTypes.get(normalizeProspectPropertyKey(key)),
            )
            .find(
              (type): type is ProspectAttributeDisplayType =>
                type !== undefined,
            ),
        ]),
      ),
    [customAttributeKeys, prospectViewIndex, prospects],
  );

  const customAttributeDisplayTypes = useMemo(
    () =>
      new Map(
        customAttributeKeys.map(
          (key) =>
            [
              key,
              customAttributeExplicitTypes.get(key) ??
                inferProspectAttributeDisplayType(
                  key,
                  prospects.map((summary) =>
                    indexedProperty(summary.account, key),
                  ),
                ),
            ] as const,
        ),
      ),
    [
      customAttributeExplicitTypes,
      customAttributeKeys,
      indexedProperty,
      prospects,
    ],
  );

  useEffect(() => {
    if (accountsQuery.isPending || sortField !== "custom" || !sortCustomField) return;
    const normalizedSortField = normalizeProspectPropertyKey(sortCustomField);
    const currentKey = customAttributeKeys.find(
      (key) => normalizeProspectPropertyKey(key) === normalizedSortField,
    );
    if (!currentKey) {
      setSortField("score");
      setSortCustomField(null);
      setSortCustomFieldType(null);
      setSortDirection("desc");
      return;
    }
    const currentType = customAttributeDisplayTypes.get(currentKey) ?? "text";
    if (currentKey !== sortCustomField) setSortCustomField(currentKey);
    if (currentType !== sortCustomFieldType) {
      setSortCustomFieldType(currentType);
    }
  }, [
    accountsQuery.isPending,
    customAttributeDisplayTypes,
    customAttributeKeys,
    sortCustomField,
    sortCustomFieldType,
    sortField,
  ]);

  const enhancementAttributeDefinitions = useMemo(() => {
    const definitions = new Map<
      string,
      ProspectEnhancementAttributeDefinition
    >();
    for (const definition of DEFAULT_AI_ENRICHMENT_ATTRIBUTES) {
      definitions.set(definition.key.toLowerCase(), { ...definition });
    }
    for (const key of customAttributeKeys) {
      definitions.set(key.toLowerCase(), {
        key,
        type: customAttributeDisplayTypes.get(key) ?? "text",
      });
    }
    return Array.from(definitions.values()).slice(0, 30);
  }, [customAttributeDisplayTypes, customAttributeKeys]);

  const needsAiEnhancement = useCallback(
    (account: Account) =>
      prospectNeedsAiEnhancement(account) ||
      enhancementAttributeDefinitions.some(
        ({ key }) => !getAccountProperty(account, key).trim(),
      ),
    [enhancementAttributeDefinitions],
  );

  const customAttributeColumnWidths = useMemo(
    () =>
      customAttributeKeys.map(
        (key) =>
          PROSPECT_ATTRIBUTE_COLUMN_WIDTHS[
            customAttributeDisplayTypes.get(key) ?? "text"
          ],
      ),
    [customAttributeDisplayTypes, customAttributeKeys],
  );

  const availableProspectColumns = useMemo<ProspectTableColumn[]>(() => {
    const updatedColumn = PROSPECT_STANDARD_TABLE_COLUMNS.at(-1);
    const leadingColumns = PROSPECT_STANDARD_TABLE_COLUMNS.slice(0, -1);
    const customColumns = customAttributeKeys.map((key) => {
      const displayType = customAttributeDisplayTypes.get(key) ?? "text";
      return {
        id: `custom:${normalizeProspectPropertyKey(key)}`,
        kind: "custom" as const,
        label: key,
        width: PROSPECT_ATTRIBUTE_COLUMN_WIDTHS[displayType],
        sortField: "custom" as const,
        customKey: key,
        customDisplayType: displayType,
      };
    });
    return updatedColumn
      ? [...leadingColumns, ...customColumns, updatedColumn]
      : [...leadingColumns, ...customColumns];
  }, [customAttributeDisplayTypes, customAttributeKeys]);

  const defaultProspectColumnIds = useMemo(
    () => availableProspectColumns.map((column) => column.id),
    [availableProspectColumns],
  );

  const orderedProspectColumns = useMemo(() => {
    const columnsById = new Map(
      availableProspectColumns.map((column) => [column.id, column]),
    );
    return reconcileProspectColumnOrder(
      columnOrder,
      defaultProspectColumnIds,
    ).flatMap((columnId) => {
      const column = columnsById.get(columnId);
      return column ? [column] : [];
    });
  }, [availableProspectColumns, columnOrder, defaultProspectColumnIds]);

  useEffect(() => {
    if (!activeWorkspaceVaultId) {
      setColumnOrder([]);
      return;
    }
    try {
      const savedOrder = window.localStorage.getItem(
        prospectColumnOrderStorageKey(activeWorkspaceVaultId),
      );
      const parsedOrder: unknown = savedOrder ? JSON.parse(savedOrder) : [];
      setColumnOrder(
        Array.isArray(parsedOrder)
          ? parsedOrder.filter(
              (value): value is string => typeof value === "string",
            )
          : [],
      );
    } catch {
      setColumnOrder([]);
    }
  }, [activeWorkspaceVaultId]);

  const customAttributeFillCounts = useMemo(
    () =>
      new Map(
        customAttributeKeys.map((key) => [
          key,
          prospects.reduce(
            (count, summary) =>
              count + (indexedProperty(summary.account, key).trim() ? 1 : 0),
            0,
          ),
        ]),
      ),
    [customAttributeKeys, indexedProperty, prospects],
  );

  const prospectsTableMinWidth = useMemo(
    () =>
      Math.max(
        PROSPECT_TABLE_MIN_WIDTH,
        PROSPECT_TABLE_BASE_WIDTH +
          customAttributeColumnWidths.reduce(
            (total, width) => total + width,
            0,
          ),
      ),
    [customAttributeColumnWidths],
  );

  const sources = useMemo(
    () =>
      Array.from(
        new Set([
          ...DEFAULT_SOURCES,
          ...prospects
            .map(
              (summary) =>
                prospectViewIndex.get(String(summary.account.id))?.source ?? "",
            )
            .filter(Boolean),
        ]),
      ).sort(),
    [prospectViewIndex, prospects],
  );

  const industries = useMemo(
    () =>
      Array.from(
        new Set(
          prospects
            .map((summary) => summary.account.industry?.trim())
            .filter(Boolean) as string[],
        ),
      ).sort(),
    [prospects],
  );

  const activeFilterCount =
    filters.statuses.length +
    filters.sources.length +
    filters.industries.length +
    filters.enrichment.length +
    (filters.minimumScore > 0 ? 1 : 0) +
    (filters.onlyMissingDomain ? 1 : 0);

  const prospectRowVirtualizer = useVirtualizer({
    count: visibleProspects.length + (hasNextProspectsPage ? 1 : 0),
    getScrollElement: () => tableScrollRef.current,
    getItemKey: (index) =>
      index < visibleProspects.length
        ? String(visibleProspects[index]?.account.id ?? index)
        : "prospects-page-loader",
    estimateSize: () => 40,
    measureElement: (element) => element.getBoundingClientRect().height,
    overscan: 12,
  });
  const virtualProspectRows = prospectRowVirtualizer.getVirtualItems();
  const prospectRowsPaddingTop = virtualProspectRows.length
    ? virtualProspectRows[0].start
    : 0;
  const prospectRowsPaddingBottom = virtualProspectRows.length
    ? prospectRowVirtualizer.getTotalSize() -
      virtualProspectRows[virtualProspectRows.length - 1].end
    : 0;
  const prospectTableColumnCount = orderedProspectColumns.length + 2;

  useEffect(() => {
    prospectRowVirtualizer.scrollToOffset(0);
  }, [
    deferredSearch,
    filters,
    prospectRowVirtualizer,
    sortCustomField,
    sortCustomFieldType,
    sortDirection,
    sortField,
  ]);

  useEffect(() => {
    const lastItem = virtualProspectRows.at(-1);
    if (
      !lastItem ||
      !hasNextProspectsPage ||
      isFetchingProspects ||
      lastItem.index < visibleProspects.length - 1
    ) {
      return;
    }
    void fetchNextProspectsPage();
  }, [
    fetchNextProspectsPage,
    hasNextProspectsPage,
    isFetchingProspects,
    virtualProspectRows,
    visibleProspects.length,
  ]);

  const focusProspectRow = useCallback(
    (index: number) => {
      if (index < 0 || index >= visibleProspects.length) return;

      const focusRenderedRow = () => {
        const row = tableScrollRef.current?.querySelector<HTMLElement>(
          `[data-prospect-index="${index}"]`,
        );
        row?.focus();
        row?.scrollIntoView({ block: "nearest", inline: "nearest" });
        return Boolean(row);
      };

      if (focusRenderedRow()) return;

      prospectRowVirtualizer.scrollToIndex(index, { align: "auto" });
      window.requestAnimationFrame(() => {
        focusRenderedRow();
      });
    },
    [prospectRowVirtualizer, visibleProspects.length],
  );

  // Match the meetings/accounts list keyboard model while leaving editable
  // prospect cells and their dropdowns in control of their own key events.
  useEffect(() => {
    const handleProspectRowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        ![
          "ArrowDown",
          "ArrowUp",
          "Home",
          "End",
          "Enter",
          " ",
          "Escape",
        ].includes(event.key)
      ) {
        return;
      }
      if (isProspectRowInteractiveTarget(event.target)) return;

      const active = document.activeElement as HTMLElement | null;
      const focusedRow = active?.closest<HTMLElement>(".prospects-row") ?? null;
      const focusedIndex = focusedRow
        ? Number(focusedRow.dataset.prospectIndex)
        : -1;

      if (event.key === "Escape") {
        if (focusedRow) {
          event.preventDefault();
          focusedRow.blur();
        }
        return;
      }

      if (event.key === " ") {
        const summary = visibleProspects[focusedIndex];
        if (focusedRow && summary) {
          event.preventDefault();
          const id = String(summary.account.id);
          setSelectedIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          });
        }
        return;
      }

      if (event.key === "Enter") {
        const summary = visibleProspects[focusedIndex];
        if (focusedRow && summary) {
          event.preventDefault();
          onViewAccount?.(summary.account.id);
        }
        return;
      }

      if (visibleProspects.length === 0) return;

      event.preventDefault();
      if (event.key === "Home") {
        focusProspectRow(0);
        return;
      }
      if (event.key === "End") {
        focusProspectRow(visibleProspects.length - 1);
        return;
      }
      if (event.key === "ArrowDown") {
        focusProspectRow(
          focusedIndex < 0
            ? 0
            : Math.min(focusedIndex + 1, visibleProspects.length - 1),
        );
        return;
      }
      focusProspectRow(
        focusedIndex < 0
          ? visibleProspects.length - 1
          : Math.max(0, focusedIndex - 1),
      );
    };

    window.addEventListener("keydown", handleProspectRowKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleProspectRowKeyDown, true);
  }, [focusProspectRow, onViewAccount, visibleProspects]);

  useEffect(() => {
    setSelectedIds((current) => {
      if (!current.size) return current;
      const validIds = new Set(
        prospects.map((summary) => String(summary.account.id)),
      );
      return new Set(Array.from(current).filter((id) => validIds.has(id)));
    });
  }, [prospects]);

  useEffect(() => {
    if (!openMenuId) return;

    const focusFrame = window.requestAnimationFrame(() => {
      rowMenuRef.current
        ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
        ?.focus({ preventScroll: true });
    });
    const closeMenu = () => {
      setOpenMenuId(null);
      setRowMenuPosition(null);
    };
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        rowMenuTriggerRef.current?.contains(target) ||
        rowMenuRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeMenu();
      rowMenuTriggerRef.current?.focus({ preventScroll: true });
    };
    const closeOnViewportChange = () => closeMenu();

    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (!showSourceModal || isImporting) return;

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowSourceModal(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [isImporting, showSourceModal]);

  useEffect(() => {
    if (!showAttributesDrawer) return;

    const focusFrame = window.requestAnimationFrame(() => {
      attributeNameInputRef.current?.focus({ preventScroll: true });
    });
    const closeOnOutsidePress = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (
        target.closest("[data-prospects-attributes-trigger]") ||
        attributeDrawerRef.current?.contains(target)
      ) {
        return;
      }
      setShowAttributesDrawer(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowAttributesDrawer(false);
    };
    const listenerTimer = window.setTimeout(() => {
      document.addEventListener("mousedown", closeOnOutsidePress);
      document.addEventListener("keydown", closeOnEscape);
    }, 0);

    return () => {
      window.cancelAnimationFrame(focusFrame);
      window.clearTimeout(listenerTimer);
      document.removeEventListener("mousedown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [showAttributesDrawer]);

  const refreshAccounts = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
  }, [queryClient]);

  useEffect(() => {
    let disposed = false;
    let unlisten = () => {};

    void listen<ProspectAttributeRemovalFinished>(
      "prospect-attribute-removal-finished",
      ({ payload }) => {
        const normalizedKey = payload.attributeKey.trim().toLowerCase();
        if (!pendingAttributeRemovalKeysRef.current.has(normalizedKey)) return;

        void (async () => {
          if (!payload.error) await refreshAccounts();
          if (disposed) return;

          pendingAttributeRemovalKeysRef.current.delete(normalizedKey);
          setHiddenAttributeKeys((current) => {
            const next = new Set(current);
            next.delete(normalizedKey);
            return next;
          });

          if (payload.error) {
            console.error(
              "Background prospect attribute removal failed",
              payload.error,
            );
            toastError(`Could not remove ${payload.attributeKey}`);
          } else {
            toast.success(
              `${payload.attributeKey} removed from ${payload.updatedCount} prospect${payload.updatedCount === 1 ? "" : "s"}`,
            );
          }
        })();
      },
    ).then((disposeListener) => {
      if (disposed) disposeListener();
      else unlisten = disposeListener;
    });

    return () => {
      disposed = true;
      unlisten();
    };
  }, [refreshAccounts]);

  const updateAccount = useCallback(
    async (
      account: Account,
      updates: Record<string, unknown>,
      options: { refresh?: boolean } = {},
    ) => {
      const id = String(account.id);
      setBusyIds((current) => new Set(current).add(id));
      try {
        await invoke("update_account", { accountId: account.id, ...updates });
        if (options.refresh !== false) await refreshAccounts();
      } finally {
        setBusyIds((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    },
    [refreshAccounts],
  );

  const updateProperty = useCallback(
    async (account: Account, key: string, value: string) => {
      await updateAccount(account, {
        customProperties: setAccountProperties(account, { [key]: value }),
      });
    },
    [updateAccount],
  );

  const createProspect = useCallback(
    async (row: CsvProspectRow) => {
      const domain = normalizeProspectDomain(row.domain);
      const name = row.name.trim() || inferProspectNameFromDomain(domain);
      const duplicate = findDuplicateAccount(allAccounts, { name, domain });
      if (duplicate) {
        throw new Error(`Duplicate: ${duplicate.account.name}`);
      }
      return invoke<number | string>("create_account", {
        name,
        domain: domain || null,
        industry: row.industry.trim() || null,
        stage: null,
        customProperties: prospectCustomPropertiesFromCsvRow(row, new Date().toISOString()),
      });
    },
    [allAccounts],
  );

  const draftRows = useMemo(() => {
    const bulkRows = draft.bulk
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [first, second] = line.split(/[\t,]/).map((part) => part.trim());
        const firstLooksLikeDomain =
          first.includes(".") && !first.includes(" ");
        const domain = firstLooksLikeDomain ? first : (second ?? "");
        return {
          name: firstLooksLikeDomain
            ? inferProspectNameFromDomain(first)
            : first,
          domain,
          industry: draft.industry,
          source: draft.source,
          score: "",
          attributes: {},
        } satisfies CsvProspectRow;
      });
    return bulkRows.length
      ? bulkRows
      : [
          {
            name: draft.name,
            domain: draft.domain,
            industry: draft.industry,
            source: draft.source,
            score: "",
            attributes: {},
          },
        ];
  }, [draft]);
  const match = showSourceModal && draftRows.length === 1
    ? findDuplicateAccount(allAccounts, draftRows[0])?.account
    : undefined;
  const alreadyTracked = Boolean(match && isProspectAccount(match));
  const matchedSource = match ? getAccountProperty(match, PROSPECT_PROPERTY_KEYS.source) : "";
  const sourceOptions = matchedSource
    ? Array.from(new Set([...DEFAULT_SOURCES, matchedSource]))
    : DEFAULT_SOURCES;

  const handleCreate = async () => {
    if (isImporting || !accountsQuery.isSuccess) return;
    const rows = draftRows;
    if (!rows[0]?.name.trim() && !rows[0]?.domain.trim()) {
      toastError("Add a company name or domain");
      return;
    }
    setIsImporting(true);
    let created = 0;
    let skipped = 0;
    try {
      if (match) {
        if (!alreadyTracked) {
          await updateProspectTracking(match.id, "track", draft.source);
          await refreshAccounts();
          toast.success(`Tracking ${match.name} in Prospects`);
        }
        setShowSourceModal(false);
        setDraft(EMPTY_DRAFT);
        onViewAccount?.(match.id);
        return;
      }
      let addedId: EntityId | undefined;
      for (const row of rows) {
        try {
          addedId = await createProspect(row);
          created += 1;
        } catch (error) {
          if (!String(error).includes("Duplicate:")) throw error;
          skipped += 1;
        }
      }
      await refreshAccounts();
      // A concurrent create can discover a match after the user submits.
      if (rows.length === 1 && skipped) {
        toast.info("This company already exists. Review the match to continue.");
        return;
      }
      setShowSourceModal(false);
      setDraft(EMPTY_DRAFT);
      toast.success(
        `${created} prospect${created === 1 ? "" : "s"} added${skipped ? ` · ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped` : ""}`,
      );
      if (rows.length === 1 && addedId != null) onViewAccount?.(addedId);
    } catch (error) {
      console.error("Failed to create prospects", error);
      toastError("Could not add prospects");
    } finally {
      setIsImporting(false);
    }
  };

  const handleCsvImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setIsImporting(true);
    try {
      const rows = parseProspectCsv(await file.text());
      if (!rows.length) throw new Error("No valid rows");
      let created = 0;
      let skipped = 0;
      for (const row of rows) {
        try {
          await createProspect(row);
          created += 1;
        } catch (error) {
          if (String(error).includes("Duplicate:")) skipped += 1;
          else throw error;
        }
      }
      await refreshAccounts();
      toast.success(
        `Imported ${created} prospect${created === 1 ? "" : "s"}${skipped ? ` · skipped ${skipped} duplicate${skipped === 1 ? "" : "s"}` : ""}`,
      );
    } catch (error) {
      console.error("Prospect CSV import failed", error);
      toastError("CSV import failed. Include a company or domain column.");
    } finally {
      setIsImporting(false);
    }
  };

  const discoverProspects = async () => {
    const prompt = discoveryPrompt.trim();
    if (!prompt || isDiscovering) return;

    setIsDiscovering(true);
    setDiscoveryCandidates([]);
    const progressId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `prospect-research-${Date.now()}`;
    setDiscoveryProgress([{ progressId, kind: "request_started" }]);
    let stopListening = () => {};
    try {
      stopListening = await listen<ProspectDiscoveryProgress>(
        "prospect-discovery-progress",
        ({ payload }) => {
          if (payload.progressId !== progressId) return;
          setDiscoveryProgress((current) => [...current, payload]);
        },
      );
      const results = await invoke<
        Omit<ProspectDiscoveryCandidate, "selected">[]
      >("discover_prospects", {
        prompt,
        progressId,
        existingNames: allAccounts.map(({ account }) => account.name),
        existingDomains: allAccounts
          .map(({ account }) => normalizeProspectDomain(account.domain ?? ""))
          .filter(Boolean),
      });
      const candidates = results
        .filter(
          (candidate) =>
            !findDuplicateAccount(allAccounts, {
              name: candidate.name,
              domain: candidate.domain,
            }),
        )
        .map((candidate) => ({ ...candidate, selected: true }));
      setDiscoveryCandidates(candidates);
      if (!candidates.length) {
        toast.info(
          "No verified new companies matched. Try broadening the prompt.",
        );
      }
    } catch (error) {
      console.error("Prospect discovery failed", error);
      toastError(
        `Prospect research failed: ${prospectEnhancementErrorMessage(error)}`,
      );
    } finally {
      stopListening();
      setIsDiscovering(false);
    }
  };

  const addDiscoveredProspects = async () => {
    if (isAddingDiscovered) return;
    const selected = discoveryCandidates.filter(
      (candidate) => candidate.selected,
    );
    if (!selected.length) return;

    setIsAddingDiscovered(true);
    let created = 0;
    let skipped = 0;
    let failed = 0;
    const handledDomains = new Set<string>();
    try {
      for (const candidate of selected) {
        try {
          await createProspect({
            name: candidate.name,
            domain: candidate.domain,
            industry: candidate.industry ?? "",
            source: "AI research",
            score: String(candidate.fit_score),
            attributes: {
              [PROSPECT_PROPERTY_KEYS.discoveryReason]: candidate.reason,
              [PROSPECT_PROPERTY_KEYS.researchSources]: candidate.sources
                .map((source) => source.url)
                .join("\n"),
              [PROSPECT_PROPERTY_KEYS.researchPrompt]: discoveryPrompt.trim(),
            },
          });
          created += 1;
          handledDomains.add(candidate.domain);
        } catch (error) {
          if (String(error).includes("Duplicate:")) {
            skipped += 1;
            handledDomains.add(candidate.domain);
          } else {
            failed += 1;
            console.error(
              `Failed to add discovered prospect ${candidate.domain}`,
              error,
            );
          }
        }
      }
      if (created) await refreshAccounts();
      setDiscoveryCandidates((current) =>
        current.filter((candidate) => !handledDomains.has(candidate.domain)),
      );
      if (created) {
        toast.success(
          `Added ${created} researched prospect${created === 1 ? "" : "s"}${skipped ? ` · ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped` : ""}`,
        );
      } else if (skipped) {
        toast.info(
          `${skipped} matching prospect${skipped === 1 ? " was" : "s were"} already in Ida`,
        );
      }
      if (failed) {
        toastError(
          `Could not add ${failed} prospect${failed === 1 ? "" : "s"}. They are still selected for retry.`,
        );
      } else {
        setShowDiscoveryModal(false);
        setDiscoveryCandidates([]);
        setDiscoveryPrompt("");
      }
    } catch (error) {
      console.error("Failed to add discovered prospects", error);
      toastError("Could not add all selected prospects");
    } finally {
      setIsAddingDiscovered(false);
    }
  };

  const enhanceAccountsWithAi = async (ids: readonly string[]) => {
    if (isEnhancing) return;
    const targets = prospects.filter((summary) =>
      ids.includes(String(summary.account.id)),
    );
    if (!targets.length) return;
    const aiTargets = targets.filter(({ account }) =>
      needsAiEnhancement(account),
    );
    if (!aiTargets.length) {
      setOpenMenuId(null);
      toast.info(
        targets.length === 1
          ? "This prospect has no blank fields that AI can enhance"
          : "These prospects have no blank fields that AI can enhance",
      );
      return;
    }
    const targetIds = new Set(
      targets.map((summary) => String(summary.account.id)),
    );
    const suggestions = new Map<string, ProspectAiEnhancement>();
    const failedAiIds = new Set<string>();
    const aiErrors: unknown[] = [];

    setIsEnhancing(true);
    setEnhancementDiffs([]);
    setOpenMenuId(null);
    setBusyIds((current) => new Set([...current, ...targetIds]));
    try {
      for (let index = 0; index < aiTargets.length; index += 10) {
        const batch = aiTargets.slice(index, index + 10);
        try {
          const results = await invoke<ProspectAiEnhancement[]>(
            "enhance_prospects",
            {
              prospects: batch.map(({ account }) => ({
                id: String(account.id),
                name: account.name,
                domain: account.domain?.trim() || null,
                industry: account.industry?.trim() || null,
                attributes: enhancementAttributeDefinitions.map(
                  ({ key, type }) => ({
                    key,
                    type,
                    value: getAccountProperty(account, key).trim() || null,
                  }),
                ),
              })),
            },
          );
          for (const suggestion of results) {
            if (targetIds.has(String(suggestion.id))) {
              suggestions.set(String(suggestion.id), suggestion);
            }
          }
        } catch (error) {
          console.error("AI prospect enhancement failed", error);
          aiErrors.push(error);
          for (const { account } of batch) {
            failedAiIds.add(String(account.id));
          }
        }
      }

      const diffs: ProspectEnhancementDiff[] = [];
      for (const { account } of targets) {
        const id = String(account.id);
        const suggestion = suggestions.get(id);
        const currentIndustry = account.industry?.trim() ?? "";
        const knownCanonicalIndustry =
          normalizeProspectIndustry(currentIndustry);
        const currentIndustryIsCanonical = PROSPECT_INDUSTRIES.some(
          (industry) => industry === currentIndustry,
        );
        const suggestedDomain = normalizeProspectDomain(
          suggestion?.domain ?? "",
        );
        const suggestedDomainIsValid =
          /^[a-z0-9](?:[a-z0-9-]*\.)+[a-z]{2,}$/i.test(suggestedDomain);
        const suggestedIndustry = currentIndustryIsCanonical
          ? null
          : (knownCanonicalIndustry ??
            normalizeProspectIndustry(suggestion?.industry));
        const industryConfidence = knownCanonicalIndustry
          ? 1
          : (suggestion?.industry_confidence ?? 0);

        if (
          currentIndustry !== suggestedIndustry &&
          industryConfidence >= 0.5 &&
          suggestedIndustry
        ) {
          diffs.push({
            key: `${id}:industry`,
            accountId: id,
            accountName: account.name,
            field: "industry",
            currentValue: currentIndustry,
            suggestedValue: suggestedIndustry,
            confidence: industryConfidence,
            selected: false,
          });
        }
        if (
          !account.domain?.trim() &&
          (suggestion?.domain_confidence ?? 0) >= 0.85 &&
          suggestedDomainIsValid
        ) {
          diffs.push({
            key: `${id}:domain`,
            accountId: id,
            accountName: account.name,
            field: "domain",
            currentValue: account.domain?.trim() ?? "",
            suggestedValue: suggestedDomain,
            confidence: suggestion?.domain_confidence ?? 0,
            selected: false,
          });
        }

        const definitionsByKey = new Map(
          enhancementAttributeDefinitions.map((definition) => [
            definition.key.toLowerCase(),
            definition,
          ]),
        );
        const seenAttributeKeys = new Set<string>();
        for (const attribute of suggestion?.attributes ?? []) {
          const normalizedKey = attribute.key.trim().toLowerCase();
          const definition = definitionsByKey.get(normalizedKey);
          if (!definition || seenAttributeKeys.has(normalizedKey)) continue;
          seenAttributeKeys.add(normalizedKey);
          if (getAccountProperty(account, definition.key).trim()) continue;

          const confidence = Math.max(
            0,
            Math.min(1, Number(attribute.confidence) || 0),
          );
          const suggestedValue = normalizeEnhancementAttributeValue(
            attribute.value,
            definition.type,
          );
          if (confidence < 0.7 || !suggestedValue) continue;

          diffs.push({
            key: `${id}:attribute:${normalizedKey}`,
            accountId: id,
            accountName: account.name,
            field: "attribute",
            attributeKey: definition.key,
            attributeType: definition.type,
            currentValue: "",
            suggestedValue,
            confidence,
            selected: false,
          });
        }
      }

      if (diffs.length) {
        setEnhancementDiffs(diffs);
      } else if (!failedAiIds.size) {
        toast.info("No reliable updates were found for the blank fields");
      }
      if (failedAiIds.size) {
        toastError(
          `AI enhancement failed: ${prospectEnhancementErrorMessage(aiErrors[0])}`,
        );
      }
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        for (const id of targetIds) next.delete(id);
        return next;
      });
      setIsEnhancing(false);
    }
  };

  const applyEnhancementDiffs = async () => {
    if (isApplyingEnhancements) return;
    const selectedDiffs = enhancementDiffs.filter((diff) => diff.selected);
    if (!selectedDiffs.length) return;

    const selectedIds = new Set(selectedDiffs.map((diff) => diff.accountId));
    const diffsByAccount = new Map<string, ProspectEnhancementDiff[]>();
    for (const diff of selectedDiffs) {
      const accountDiffs = diffsByAccount.get(diff.accountId) ?? [];
      accountDiffs.push(diff);
      diffsByAccount.set(diff.accountId, accountDiffs);
    }

    setIsApplyingEnhancements(true);
    setBusyIds((current) => new Set([...current, ...selectedIds]));
    let updatedAccounts = 0;
    let appliedDiffs = 0;
    const failedAccountIds = new Set<string>();
    try {
      for (const summary of prospects) {
        const account = summary.account;
        const accountDiffs = diffsByAccount.get(String(account.id));
        if (!accountDiffs?.length) continue;

        const industryDiff = accountDiffs.find(
          (diff) => diff.field === "industry",
        );
        const domainDiff = accountDiffs.find((diff) => diff.field === "domain");
        const attributeDiffs = accountDiffs.filter(
          (diff) => diff.field === "attribute" && diff.attributeKey,
        );
        const industry =
          industryDiff?.suggestedValue || account.industry?.trim() || "";
        const domain =
          domainDiff?.suggestedValue ||
          normalizeProspectDomain(account.domain ?? "");
        const attributeUpdates = Object.fromEntries(
          attributeDiffs.map((diff) => [
            diff.attributeKey as string,
            diff.suggestedValue,
          ]),
        );
        let customProperties = setAccountProperties(account, {
          ...attributeUpdates,
          [PROSPECT_PROPERTY_KEYS.lastResearched]: new Date().toISOString(),
          [PROSPECT_PROPERTY_KEYS.status]:
            getStatus(account) === "New" ? "Researching" : getStatus(account),
        });
        for (const diff of attributeDiffs) {
          customProperties = setAccountPropertyType(
            { custom_properties: customProperties },
            diff.attributeKey as string,
            diff.attributeType,
          );
        }
        const hasBlankEnhancementAttribute =
          enhancementAttributeDefinitions.some(
            ({ key }) =>
              !getAccountProperty(
                { custom_properties: customProperties },
                key,
              ).trim(),
          );
        const score = Math.min(
          100,
          35 +
            (domain ? 20 : 0) +
            (industry ? 20 : 0) +
            (getAccountProperty(account, PROSPECT_PROPERTY_KEYS.source)
              ? 10
              : 0) +
            (prospectCustomAttributeKeys([
              { ...account, custom_properties: customProperties },
            ]).length
              ? 15
              : 0),
        );
        customProperties = setAccountProperties(
          { custom_properties: customProperties },
          {
            [PROSPECT_PROPERTY_KEYS.score]: String(score),
            [PROSPECT_PROPERTY_KEYS.enrichment]:
              domain && industry && !hasBlankEnhancementAttribute
                ? "Complete"
                : "In progress",
          },
        );

        try {
          await updateAccount(
            account,
            {
              domain: domain || null,
              industry: industry || null,
              customProperties,
            },
            { refresh: false },
          );
          updatedAccounts += 1;
          appliedDiffs += accountDiffs.length;
        } catch (error) {
          console.error("Prospect enhancement save failed", error);
          failedAccountIds.add(String(account.id));
        }
      }

      if (updatedAccounts) {
        await refreshAccounts();
        setEnhancementDiffs(
          failedAccountIds.size
            ? selectedDiffs.filter((diff) =>
                failedAccountIds.has(diff.accountId),
              )
            : [],
        );
        toast.success(
          `Applied ${appliedDiffs} AI suggestion${appliedDiffs === 1 ? "" : "s"} across ${updatedAccounts} prospect${updatedAccounts === 1 ? "" : "s"}`,
        );
      }
      if (failedAccountIds.size) {
        toastError(
          `Could not update ${failedAccountIds.size} prospect${failedAccountIds.size === 1 ? "" : "s"}. The unapplied suggestions are still selected.`,
        );
      } else if (!updatedAccounts) {
        toastError("Could not apply the selected AI suggestions");
      }
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        for (const id of selectedIds) next.delete(id);
        return next;
      });
      setIsApplyingEnhancements(false);
    }
  };

  const openQualifyReview = (ids: readonly string[]) => {
    const requested = new Set(ids);
    setQualifyIds(prospects.filter(({ account }) =>
      requested.has(String(account.id)) && !isQualifiedAccount(account),
    ).map(({ account }) => String(account.id)));
    setShowQualifyModal(true);
    setOpenMenuId(null);
  };

  const addCustomAttribute = async () => {
    const key = attributeName.trim();
    if (!key) return;
    if (
      Array.from(PROSPECT_SYSTEM_PROPERTY_KEYS).some(
        (systemKey) => systemKey.toLowerCase() === key.toLowerCase(),
      )
    ) {
      toastError("That name is reserved for prospect lifecycle data");
      return;
    }
    if (
      customAttributeKeys.some(
        (existing) => existing.toLowerCase() === key.toLowerCase(),
      )
    ) {
      toastError("That attribute already exists");
      return;
    }
    try {
      for (const summary of prospects) {
        const customPropertiesWithAttribute = setAccountProperties(
          summary.account,
          { [key]: "" },
        );
        await updateAccount(
          summary.account,
          {
            customProperties: setAccountPropertyType(
              { custom_properties: customPropertiesWithAttribute },
              key,
              attributeType === "auto" ? null : attributeType,
            ),
          },
          { refresh: false },
        );
      }
      await refreshAccounts();
      setAttributeName("");
      setAttributeType("text");
      window.requestAnimationFrame(() => {
        attributeNameInputRef.current?.focus({ preventScroll: true });
      });
      toast.success(`${key} added to the prospect table`);
    } catch (error) {
      console.error("Failed to add prospect attribute", error);
      toastError("Could not add attribute");
    }
  };

  const updateCustomAttributeType = async (
    key: string,
    type: ProspectAttributeDisplayType | "auto",
  ) => {
    if (updatingAttributeTypeKey) return;
    setUpdatingAttributeTypeKey(key);
    try {
      for (const summary of prospects) {
        await updateAccount(
          summary.account,
          {
            customProperties: setAccountPropertyType(
              summary.account,
              key,
              type === "auto" ? null : type,
            ),
          },
          { refresh: false },
        );
      }
      await refreshAccounts();
      toast.success(
        type === "auto"
          ? `${key} now detects its type automatically`
          : `${key} set to ${PROSPECT_ATTRIBUTE_TYPE_LABELS[type]}`,
      );
    } catch (error) {
      console.error("Failed to update prospect attribute type", error);
      toastError(`Could not update ${key}`);
    } finally {
      setUpdatingAttributeTypeKey(null);
    }
  };

  const removeCustomAttribute = async (key: string) => {
    if (removingAttributeKey) return;
    const fillCount = customAttributeFillCounts.get(key) ?? 0;
    const confirmed = await askDialog(
      fillCount
        ? `Remove “${key}” from Prospects? This permanently deletes ${fillCount} saved ${fillCount === 1 ? "value" : "values"} across the current prospect records.`
        : `Remove “${key}” from Prospects? This removes the column from the current prospect records.`,
      {
        title: "Remove prospect attribute?",
        kind: "warning",
        okLabel: "Remove attribute",
        cancelLabel: "Cancel",
      },
    );
    if (!confirmed) return;

    setRemovingAttributeKey(key);
    const normalizedKey = key.trim().toLowerCase();
    const updates = prospects
      .filter((summary) =>
        parseAccountCustomProperties(summary.account.custom_properties).some(
          (property) => property.key.trim().toLowerCase() === normalizedKey,
        ),
      )
      .map((summary) => ({
        accountId: String(summary.account.id),
        customProperties: setAccountProperties(summary.account, {
          [key]: null,
        }),
      }));

    pendingAttributeRemovalKeysRef.current.add(normalizedKey);
    setHiddenAttributeKeys((current) => new Set(current).add(normalizedKey));
    try {
      await invoke<string>("remove_prospect_attribute_background", {
        attributeKey: key,
        updates,
      });
    } catch (error) {
      pendingAttributeRemovalKeysRef.current.delete(normalizedKey);
      setHiddenAttributeKeys((current) => {
        const next = new Set(current);
        next.delete(normalizedKey);
        return next;
      });
      console.error("Failed to queue prospect attribute removal", error);
      toastError(`Could not remove ${key}`);
    } finally {
      setRemovingAttributeKey(null);
    }
  };

  const openHunterContactSearch = (account: Account) => {
    setOpenMenuId(null);
    setHunterAccount(account);
  };

  const toggleSort = (
    field: SortField,
    customField: string | null = null,
    customFieldType: ProspectAttributeDisplayType | null = null,
  ) => {
    const isSameField =
      sortField === field &&
      (field !== "custom" ||
        normalizeProspectPropertyKey(sortCustomField ?? "") ===
          normalizeProspectPropertyKey(customField ?? ""));
    if (isSameField) {
      if (field === "custom") {
        setSortCustomField(customField);
        setSortCustomFieldType(customFieldType);
      }
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortCustomField(field === "custom" ? customField : null);
      setSortCustomFieldType(field === "custom" ? customFieldType : null);
      setSortDirection(
        field === "name" ||
          (field === "custom" &&
            (customFieldType === "text" ||
              customFieldType === "list" ||
              customFieldType === "url"))
          ? "asc"
          : "desc",
      );
    }
  };

  const SortHeader = ({
    field,
    customField = null,
    customFieldType = null,
    children,
  }: {
    field: SortField;
    customField?: string | null;
    customFieldType?: ProspectAttributeDisplayType | null;
    children: React.ReactNode;
  }) => {
    const isActive =
      sortField === field &&
      (field !== "custom" ||
        normalizeProspectPropertyKey(sortCustomField ?? "") ===
          normalizeProspectPropertyKey(customField ?? ""));
    return (
      <button
        className="prospects-sort-header"
        type="button"
        onClick={() => toggleSort(field, customField, customFieldType)}
      >
        {children}
        {isActive ? (
          sortDirection === "asc" ? (
            <FiArrowUp />
          ) : (
            <FiArrowDown />
          )
        ) : null}
      </button>
    );
  };

  const reorderProspectTableColumn = useCallback(
    (
      sourceId: string,
      targetId: string,
      placement: ProspectColumnDropPlacement,
    ) => {
      const currentOrder = orderedProspectColumns.map((column) => column.id);
      const nextOrder = moveProspectColumn(
        currentOrder,
        sourceId,
        targetId,
        placement,
      );
      if (
        nextOrder.every((columnId, index) => columnId === currentOrder[index])
      ) {
        return;
      }

      setColumnOrder(nextOrder);
      if (activeWorkspaceVaultId) {
        try {
          window.localStorage.setItem(
            prospectColumnOrderStorageKey(activeWorkspaceVaultId),
            JSON.stringify(nextOrder),
          );
        } catch {
          // Reordering remains available when browser storage is unavailable.
        }
      }

      const movedColumn = orderedProspectColumns.find(
        (column) => column.id === sourceId,
      );
      const nextPosition = nextOrder.indexOf(sourceId) + 1;
      setColumnOrderAnnouncement(
        `${movedColumn?.label ?? "Column"} moved to position ${nextPosition}.`,
      );
    },
    [activeWorkspaceVaultId, orderedProspectColumns],
  );

  const moveProspectTableColumnByOffset = useCallback(
    (columnId: string, offset: -1 | 1) => {
      const currentIndex = orderedProspectColumns.findIndex(
        (column) => column.id === columnId,
      );
      const targetColumn = orderedProspectColumns[currentIndex + offset];
      if (currentIndex < 0 || !targetColumn) return;
      reorderProspectTableColumn(
        columnId,
        targetColumn.id,
        offset < 0 ? "before" : "after",
      );
    },
    [orderedProspectColumns, reorderProspectTableColumn],
  );

  const toggleFilterValue = (
    key: keyof Pick<
      ProspectFilters,
      "statuses" | "sources" | "industries" | "enrichment"
    >,
    value: string,
  ) => {
    setFilters((current) => ({
      ...current,
      [key]: current[key].includes(value)
        ? current[key].filter((item) => item !== value)
        : [...current[key], value],
    }));
  };

  const exportCsv = async () => {
    if (isExporting) return;
    setIsExporting(true);
    const loadingToastId = toast.loading("Preparing prospects CSV...");
    let exportProspects = visibleProspects;
    try {
      if (visibleProspects.length < totalProspectCount) {
        exportProspects = [];
        let offset = 0;
        let hasMore = true;
        while (hasMore) {
          const page = await invoke<ProspectPageResult>("get_prospects_page", {
            limit: 500,
            offset,
            searchQuery: deferredSearch.trim() || null,
            statuses: filters.statuses,
            sources: filters.sources,
            industries: filters.industries,
            enrichment: filters.enrichment,
            minimumScore: filters.minimumScore,
            onlyMissingDomain: filters.onlyMissingDomain,
            sortField,
            sortCustomField,
            sortCustomFieldType,
            sortDirection,
          });
          exportProspects.push(...page.prospects);
          offset += page.prospects.length;
          hasMore = page.has_more && page.prospects.length > 0;
        }
      }

      const csv = serializeProspectsCsv(
        exportProspects.map(({ account }) => account),
      );
      const filename = `prospects-${new Date().toISOString().slice(0, 10)}.csv`;

      if (isDesktop()) {
        const filePath = await saveDialog({
          defaultPath: filename,
          filters: [{ name: "CSV", extensions: ["csv"] }],
        });
        if (!filePath) {
          toast.dismiss(loadingToastId);
          return;
        }
        await invoke("export_markdown_to_file", {
          path: filePath,
          content: `\uFEFF${csv}`,
        });
      } else {
        const url = URL.createObjectURL(
          new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }),
        );
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      }

      toast.dismiss(loadingToastId);
      toast.success(
        `Exported ${exportProspects.length} prospect${exportProspects.length === 1 ? "" : "s"} to CSV`,
      );
    } catch (error) {
      console.error("Failed to export prospects", error);
      toast.dismiss(loadingToastId);
      toastError("Could not export prospects");
    } finally {
      setIsExporting(false);
    }
  };

  const applyTrackingAction = async (ids: string[], action: "qualify" | "stop") => {
    if (isUpdatingTracking || !ids.length) return;
    setOpenMenuId(null);
    setIsUpdatingTracking(true);
    const succeeded = new Set<string>();
    try {
      for (const id of ids) {
        try {
          await updateProspectTracking(id, action);
          succeeded.add(id);
        } catch (error) {
          console.error(`Could not ${action} prospect ${id}`, error);
        }
      }
      await refreshAccounts();
      setSelectedIds((current) => new Set([...current, ...ids].filter(id => !succeeded.has(id))));
      if (action === "qualify") {
        setShowQualifyModal(false);
        setQualifyIds([]);
      }
      if (succeeded.size) {
        toast.success(action === "qualify"
          ? `Qualified ${succeeded.size} for the pipeline`
          : `Stopped tracking ${succeeded.size} prospect${succeeded.size === 1 ? "" : "s"}`);
      }
      const failed = ids.length - succeeded.size;
      if (failed) toastError(`Could not update ${failed} prospect${failed === 1 ? "" : "s"}. Select the action again to retry.`);
    } finally {
      setIsUpdatingTracking(false);
    }
  };

  const selectedVisibleCount = visibleProspects.reduce(
    (count, summary) =>
      count + (selectedIds.has(String(summary.account.id)) ? 1 : 0),
    0,
  );
  const selectedAiEnhancementCount = prospects.reduce(
    (count, { account }) =>
      count +
      (selectedIds.has(String(account.id)) && needsAiEnhancement(account)
        ? 1
        : 0),
    0,
  );
  const allVisibleSelected =
    visibleProspects.length > 0 &&
    selectedVisibleCount === visibleProspects.length;
  const selectedEnhancementDiffCount = enhancementDiffs.reduce(
    (count, diff) => count + (diff.selected ? 1 : 0),
    0,
  );
  const allEnhancementDiffsSelected =
    enhancementDiffs.length > 0 &&
    selectedEnhancementDiffCount === enhancementDiffs.length;
  const selectedDiscoveryCount = discoveryCandidates.reduce(
    (count, candidate) => count + (candidate.selected ? 1 : 0),
    0,
  );
  const allDiscoveryCandidatesSelected =
    discoveryCandidates.length > 0 &&
    selectedDiscoveryCount === discoveryCandidates.length;

  const filterCategories: Array<{
    key: ProspectFilterCategory;
    label: string;
    count: number;
    icon: React.ReactNode;
  }> = [
    {
      key: "status",
      label: "Status",
      count: filters.statuses.length,
      icon: <FiFlag />,
    },
    {
      key: "source",
      label: "Lead source",
      count: filters.sources.length,
      icon: <FiInbox />,
    },
    {
      key: "industry",
      label: "Industry",
      count: filters.industries.length,
      icon: <PiBuildings />,
    },
    {
      key: "enrichment",
      label: "Enrichment",
      count: filters.enrichment.length,
      icon: <FiDatabase />,
    },
    {
      key: "score",
      label: "ICP score",
      count: filters.minimumScore > 0 ? 1 : 0,
      icon: <FiBarChart2 />,
    },
    {
      key: "domain",
      label: "Domain",
      count: filters.onlyMissingDomain ? 1 : 0,
      icon: <FiGlobe />,
    },
  ];

  const filteredSubmenuValues = (values: readonly string[]) => {
    const query = filterValueSearch.trim().toLowerCase();
    return query
      ? values.filter((value) => value.toLowerCase().includes(query))
      : values;
  };

  const renderFilterSubmenuOptions = (category: ProspectFilterCategory) => {
    if (category === "status") {
      return PROSPECT_STATUSES.map((status) => (
        <ProspectFilterOption
          key={status}
          label={status}
          selected={filters.statuses.includes(status)}
          onClick={() => toggleFilterValue("statuses", status)}
          icon={
            <span
              className="prospects-filter-option__status-icon"
              style={stageBadgeStyle(status, PROSPECT_STATUS_CONFIGS)}
            >
              <StageIcon
                stage={status}
                configs={PROSPECT_STATUS_CONFIGS}
                size={12}
              />
            </span>
          }
        />
      ));
    }

    if (category === "source") {
      const options = filteredSubmenuValues(sources);
      return options.length ? (
        options.map((source) => (
          <ProspectFilterOption
            key={source}
            label={source}
            selected={filters.sources.includes(source)}
            onClick={() => toggleFilterValue("sources", source)}
            icon={<FiTag />}
            tone="purple"
          />
        ))
      ) : (
        <div className="prospects-filter-empty">No matching sources</div>
      );
    }

    if (category === "industry") {
      const options = filteredSubmenuValues(industries);
      return options.length ? (
        options.map((industry) => (
          <ProspectFilterOption
            key={industry}
            label={industry}
            selected={filters.industries.includes(industry)}
            onClick={() => toggleFilterValue("industries", industry)}
            icon={<PiBuildings />}
            tone="orange"
          />
        ))
      ) : (
        <div className="prospects-filter-empty">
          {industries.length ? "No matching industries" : "No industries yet"}
        </div>
      );
    }

    if (category === "enrichment") {
      return PROSPECT_ENRICHMENT_STATUSES.map((status) => {
        const visual =
          status === "Complete"
            ? { icon: <FiCheck />, tone: "green" as const }
            : status === "In progress"
              ? { icon: <FiClock />, tone: "blue" as const }
              : status === "Needs review"
                ? { icon: <FiAlertCircle />, tone: "orange" as const }
                : { icon: <FiCircle />, tone: "gray" as const };
        return (
          <ProspectFilterOption
            key={status}
            label={status}
            selected={filters.enrichment.includes(status)}
            onClick={() => toggleFilterValue("enrichment", status)}
            icon={visual.icon}
            tone={visual.tone}
          />
        );
      });
    }

    if (category === "score") {
      return (
        <>
          {[0, 25, 50, 75].map((score) => (
            <ProspectFilterOption
              key={score}
              label={score === 0 ? "Any score" : `${score} and above`}
              selected={filters.minimumScore === score}
              onClick={() =>
                setFilters((current) => ({
                  ...current,
                  minimumScore: score,
                }))
              }
              icon={<FiBarChart2 />}
              tone={score >= 75 ? "green" : score >= 50 ? "blue" : "gray"}
            />
          ))}
          <label className="prospects-filter-score-custom">
            <span>Custom minimum</span>
            <span>
              <input
                aria-label="Custom minimum ICP score"
                type="number"
                min="0"
                max="100"
                value={filters.minimumScore}
                onChange={(event) =>
                  setFilters((current) => ({
                    ...current,
                    minimumScore: Math.max(
                      0,
                      Math.min(100, Number(event.target.value)),
                    ),
                  }))
                }
              />
              +
            </span>
          </label>
        </>
      );
    }

    return (
      <ProspectFilterOption
        label="Missing domain"
        selected={filters.onlyMissingDomain}
        onClick={() =>
          setFilters((current) => ({
            ...current,
            onlyMissingDomain: !current.onlyMissingDomain,
          }))
        }
        icon={<FiGlobe />}
        tone="orange"
      />
    );
  };

  return (
    <div className="prospects-view account-cards-view">
      <header
        className="accounts-breadcrumb-bar prospects-breadcrumb-bar"
        ref={prospectsHeaderRef}
      >
        <div className="accounts-breadcrumb">
          <span className="accounts-breadcrumb__label">Prospects</span>
          <span className="breadcrumb-pill accounts-breadcrumb__pill">
            {totalProspectCount === unfilteredProspectCount
              ? `${totalProspectCount} prospects`
              : `${totalProspectCount} of ${unfilteredProspectCount} prospects`}
          </span>
        </div>
        <HeaderActionRow className="accounts-breadcrumb__actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            hidden
            onChange={handleCsvImport}
          />
          <HeaderActionButton
            label="Copy prospects link"
            tooltip={linkCopied ? "Link copied" : "Copy prospects link"}
            appearance="ghost"
            size="compact"
            iconOnly
            tone={linkCopied ? "success" : "default"}
            icon={linkCopied ? <FiCheck /> : <LuLink2 />}
            onClick={copyViewLink}
          />
          {prospects.length ? (
            <HeaderSearch
              value={search}
              onValueChange={setSearch}
              label="Search prospects"
            />
          ) : null}
          <FilterMenu
            open={showFilters}
            onOpenChange={setShowFilters}
            categories={filterCategories}
            renderSubmenu={(category) => (
              <>
                {(category === "source" && sources.length > 6) ||
                (category === "industry" && industries.length > 6) ? (
                  <label className="filter-menu__submenu-search">
                    <SearchIcon width={12} height={12} />
                    <input
                      value={filterValueSearch}
                      onChange={(event) =>
                        setFilterValueSearch(event.target.value)
                      }
                      placeholder={`Search ${
                        filterCategories
                          .find((item) => item.key === category)
                          ?.label.toLowerCase() ?? "values"
                      }`}
                    />
                  </label>
                ) : null}
                {renderFilterSubmenuOptions(category)}
              </>
            )}
            label="Filter"
            ariaLabel="Filter prospects"
            icon={<LuListFilter />}
            iconOnly={!showProspectsHeaderActionLabels}
            selected={Boolean(activeFilterCount)}
            badge={activeFilterCount || undefined}
            dropdownAlign="end"
            onCategoryChange={() => setFilterValueSearch("")}
          />
          <HeaderActionButton
            label="Attributes"
            aria-label="Manage prospect attributes"
            tooltip="Manage prospect attributes"
            icon={<LuSlidersHorizontal />}
            iconOnly={!showProspectsHeaderActionLabels}
            selected={showAttributesDrawer}
            data-prospects-attributes-trigger
            aria-controls="prospects-attributes-drawer"
            aria-expanded={showAttributesDrawer}
            onClick={() => setShowAttributesDrawer((current) => !current)}
          />
          <HeaderActionButton
            label={isExporting ? "Exporting" : "Export"}
            aria-label={
              isExporting ? "Exporting prospects" : "Export prospects"
            }
            tooltip={isExporting ? "Exporting prospects" : "Export prospects"}
            icon={<LuArrowDownToLine />}
            iconOnly={!showProspectsHeaderActionLabels}
            onClick={() => void exportCsv()}
            disabled={!visibleProspects.length || isExporting}
          />
          <HeaderActionButton
            label={isImporting ? "Importing" : "Import"}
            aria-label={
              isImporting ? "Importing prospects" : "Import prospects"
            }
            tooltip={isImporting ? "Importing prospects" : "Import prospects"}
            icon={<LuArrowUpFromLine />}
            iconOnly={!showProspectsHeaderActionLabels}
            onClick={() => fileInputRef.current?.click()}
            disabled={isImporting}
          />
          <HeaderActionButton
            label="Find"
            aria-label="Find prospects"
            tooltip="Find prospects"
            icon={<LuRadar />}
            iconOnly={!showProspectsHeaderActionLabels}
            onClick={() => setShowDiscoveryModal(true)}
          />
          <HeaderActionButton
            label="Add prospect"
            icon={<LuPlus />}
            iconOnly={false}
            tone="primary"
            onClick={() => setShowSourceModal(true)}
          />
        </HeaderActionRow>
      </header>

      {activeFilterCount ? (
        <ProspectFilterPills filters={filters} onChange={setFilters} />
      ) : null}

      <div
        ref={tableScrollRef}
        className="account-cards-view__content account-cards-view__content--list prospects-table-shell foundation-table-shell"
      >
        {isLoadingProspects ? (
          <div className="account-cards-view__loading">
            <div className="account-cards-view__spinner" />
            <span>Loading prospects…</span>
          </div>
        ) : null}
        <span
          className="prospects-visually-hidden"
          aria-live="polite"
          aria-atomic="true"
        >
          {columnOrderAnnouncement}
        </span>
        <table
          className="prospects-table foundation-table"
          style={{ minWidth: prospectsTableMinWidth }}
        >
          <colgroup>
            <col style={{ width: 24 }} />
            {orderedProspectColumns.map((column) => (
              <col key={column.id} style={{ width: column.width }} />
            ))}
            <col style={{ width: 44 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="prospects-select-column">
                <input
                  type="checkbox"
                  aria-label="Select all visible prospects"
                  checked={allVisibleSelected}
                  ref={(element) => {
                    if (!element) return;
                    element.indeterminate =
                      selectedVisibleCount > 0 && !allVisibleSelected;
                  }}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() =>
                    setSelectedIds(
                      allVisibleSelected
                        ? new Set()
                        : new Set(
                            visibleProspects.map((summary) =>
                              String(summary.account.id),
                            ),
                          ),
                    )
                  }
                />
              </th>
              {orderedProspectColumns.map((column) => {
                const customDisplayType = column.customDisplayType ?? "text";
                const isDropTarget = columnDropHint?.columnId === column.id;
                const columnClassName = [
                  "prospects-column-header",
                  column.kind === "company" ? "prospects-company-column" : "",
                  column.kind === "custom"
                    ? `prospects-custom-attribute-column prospects-custom-attribute-column--${customDisplayType}`
                    : "",
                  draggedColumnId === column.id ? "is-dragging" : "",
                  isDropTarget ? `is-drop-${columnDropHint.placement}` : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <th
                    key={column.id}
                    className={columnClassName}
                    title={
                      column.kind === "custom"
                        ? `${column.label} · Detected as ${customDisplayType}`
                        : undefined
                    }
                    onDragOver={(event) => {
                      if (!draggedColumnId || draggedColumnId === column.id)
                        return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      const bounds =
                        event.currentTarget.getBoundingClientRect();
                      const placement: ProspectColumnDropPlacement =
                        event.clientX < bounds.left + bounds.width / 2
                          ? "before"
                          : "after";
                      const nextDropHint = {
                        columnId: column.id,
                        placement,
                      };
                      setColumnDropHint((current) => {
                        if (
                          current?.columnId === nextDropHint.columnId &&
                          current.placement === nextDropHint.placement
                        ) {
                          return current;
                        }
                        return nextDropHint;
                      });
                    }}
                    onDragLeave={(event) => {
                      const nextTarget = event.relatedTarget;
                      if (
                        nextTarget instanceof Node &&
                        event.currentTarget.contains(nextTarget)
                      ) {
                        return;
                      }
                      if (columnDropHint?.columnId === column.id) {
                        setColumnDropHint(null);
                      }
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const sourceId =
                        draggedColumnId ||
                        event.dataTransfer.getData("text/plain");
                      const bounds =
                        event.currentTarget.getBoundingClientRect();
                      const placement: ProspectColumnDropPlacement =
                        event.clientX < bounds.left + bounds.width / 2
                          ? "before"
                          : "after";
                      if (sourceId) {
                        reorderProspectTableColumn(
                          sourceId,
                          column.id,
                          placement,
                        );
                      }
                      setDraggedColumnId(null);
                      setColumnDropHint(null);
                    }}
                  >
                    <div className="prospects-column-header__content">
                      <SortHeader
                        field={column.sortField}
                        customField={column.customKey ?? null}
                        customFieldType={column.customDisplayType ?? null}
                      >
                        <span>{column.label}</span>
                      </SortHeader>
                      <button
                        className="prospects-column-drag-handle"
                        type="button"
                        draggable
                        aria-label={`Reorder ${column.label} column. Use left and right arrow keys, or drag.`}
                        title={`Drag to reorder ${column.label}`}
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => {
                          if (event.key === "ArrowLeft") {
                            event.preventDefault();
                            moveProspectTableColumnByOffset(column.id, -1);
                          } else if (event.key === "ArrowRight") {
                            event.preventDefault();
                            moveProspectTableColumnByOffset(column.id, 1);
                          }
                        }}
                        onDragStart={(event) => {
                          setDraggedColumnId(column.id);
                          setColumnDropHint(null);
                          event.dataTransfer.effectAllowed = "move";
                          event.dataTransfer.setData("text/plain", column.id);
                        }}
                        onDragEnd={() => {
                          setDraggedColumnId(null);
                          setColumnDropHint(null);
                        }}
                      >
                        <LuGripVertical size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </th>
                );
              })}
              <th className="prospects-actions-column" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {prospectRowsPaddingTop > 0 ? (
              <tr className="prospects-virtual-spacer" aria-hidden="true">
                <td
                  colSpan={prospectTableColumnCount}
                  style={{ height: prospectRowsPaddingTop }}
                />
              </tr>
            ) : null}
            {virtualProspectRows.map((virtualRow) => {
              if (virtualRow.index >= visibleProspects.length) {
                return (
                  <tr
                    key="prospects-page-loader"
                    ref={prospectRowVirtualizer.measureElement}
                    data-index={virtualRow.index}
                    className="prospects-page-loader"
                    aria-hidden="true"
                  >
                    <td colSpan={prospectTableColumnCount}>
                      <span className="account-cards-view__spinner" />
                      <span>
                        {isFetchingNextProspectsPage
                          ? "Loading more prospects…"
                          : "More prospects available"}
                      </span>
                    </td>
                  </tr>
                );
              }
              const summary = visibleProspects[virtualRow.index];
              if (!summary) return null;
              const account = summary.account;
              const id = String(account.id);
              const indexed = prospectViewIndex.get(id);
              const status = indexed?.status ?? "New";
              const score = indexed?.score ?? 0;
              const completeness = indexed?.completeness ?? 0;
              const source = indexed?.source ?? "";
              const isBusy = busyIds.has(id);
              return (
                <tr
                  key={id}
                  ref={prospectRowVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  data-prospect-index={virtualRow.index}
                  className={`prospects-row navigable-row ${selectedIds.has(id) ? "prospects-row--selected" : ""} ${isBusy ? "is-busy" : ""}`}
                  onClick={(event) => {
                    if (isProspectRowInteractiveTarget(event.target)) return;
                    onViewAccount?.(account.id);
                  }}
                  role="link"
                  tabIndex={0}
                  aria-label={`Open ${account.name}`}
                >
                  <td className="prospects-select-column">
                    <input
                      type="checkbox"
                      aria-label={`Select ${account.name}`}
                      checked={selectedIds.has(id)}
                      onClick={(event) => event.stopPropagation()}
                      onChange={() =>
                        setSelectedIds((current) => {
                          const next = new Set(current);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        })
                      }
                    />
                  </td>
                  {orderedProspectColumns.map((column) => {
                    switch (column.kind) {
                      case "company":
                        return (
                          <td
                            key={column.id}
                            className="prospects-company-cell"
                          >
                            <ProspectNameCell
                              account={account}
                              disabled={isBusy}
                              onCommit={(name) =>
                                updateAccount(account, { name })
                              }
                            />
                          </td>
                        );
                      case "status":
                        return (
                          <td key={column.id}>
                            <ProspectStatusCell
                              status={status}
                              disabled={isBusy}
                              onChange={(nextStatus) =>
                                updateProperty(
                                  account,
                                  PROSPECT_PROPERTY_KEYS.status,
                                  nextStatus,
                                )
                              }
                            />
                          </td>
                        );
                      case "score":
                        return (
                          <td key={column.id}>
                            <span className="prospects-score">{score}</span>
                          </td>
                        );
                      case "industry":
                        return (
                          <td key={column.id}>
                            <div className="prospects-industry-picker prospects-industry-picker--cell">
                              <AccountDropdownPicker
                                options={industryDropdownOptions(
                                  account.industry,
                                )}
                                value={account.industry ?? null}
                                onChange={(nextIndustry) => {
                                  void updateAccount(account, {
                                    industry:
                                      nextIndustry === null
                                        ? null
                                        : String(nextIndustry),
                                  });
                                }}
                                placeholder="Add industry"
                                noneLabel="No industry"
                                searchPlaceholder="Search industries..."
                                emptyLabel="No industries found"
                                showAccountVisuals={false}
                                disabled={isBusy}
                              />
                            </div>
                          </td>
                        );
                      case "source":
                        return (
                          <td key={column.id}>
                            <select
                              className="prospects-cell-select"
                              value={source || "Manual"}
                              onChange={(event) =>
                                void updateProperty(
                                  account,
                                  PROSPECT_PROPERTY_KEYS.source,
                                  event.target.value,
                                )
                              }
                              disabled={isBusy}
                            >
                              {sources.map((value) => (
                                <option key={value}>{value}</option>
                              ))}
                            </select>
                          </td>
                        );
                      case "completeness":
                        return (
                          <td key={column.id}>
                            <div className="prospects-health">
                              <span>
                                <i style={{ width: `${completeness}%` }} />
                              </span>
                              <small>{completeness}%</small>
                            </div>
                          </td>
                        );
                      case "custom": {
                        const key = column.customKey ?? column.label;
                        const displayType = column.customDisplayType ?? "text";
                        return (
                          <td
                            key={column.id}
                            className={`prospects-custom-attribute-column prospects-custom-attribute-column--${displayType}`}
                          >
                            <ProspectAttributeCell
                              attributeKey={key}
                              displayType={displayType}
                              value={indexedProperty(account, key)}
                              disabled={isBusy}
                              onCommit={(value) =>
                                updateProperty(account, key, value)
                              }
                            />
                          </td>
                        );
                      }
                      case "updated":
                        return (
                          <td key={column.id} className="prospects-updated">
                            {formatRelativeDate(account.updated_at)}
                          </td>
                        );
                    }
                  })}
                  <td className="prospects-row-actions">
                    <ActionIconButton
                      size="compact"
                      tooltip={null}
                      label={`Actions for ${account.name}`}
                      aria-haspopup="menu"
                      aria-expanded={openMenuId === id}
                      onClick={(event) => {
                        if (openMenuId === id) {
                          setOpenMenuId(null);
                          setRowMenuPosition(null);
                          return;
                        }
                        const trigger = event.currentTarget;
                        const rect = trigger.getBoundingClientRect();
                        const menuWidth = 184;
                        const estimatedMenuHeight = estimateMenuHeight(4, 1);
                        const left = Math.max(
                          8,
                          Math.min(
                            rect.right - menuWidth,
                            window.innerWidth - menuWidth - 8,
                          ),
                        );
                        const top =
                          rect.bottom + 4 + estimatedMenuHeight <=
                          window.innerHeight
                            ? rect.bottom + 4
                            : Math.max(8, rect.top - estimatedMenuHeight - 4);
                        rowMenuTriggerRef.current = trigger;
                        setRowMenuPosition({ left, top });
                        setOpenMenuId(id);
                      }}
                    >
                      <FiMoreHorizontal />
                    </ActionIconButton>
                    {openMenuId === id && rowMenuPosition
                      ? createPortal(
                          <div
                            ref={rowMenuRef}
                            className="accounts-dropdown__menu accounts-dropdown__menu--portal prospects-row-menu"
                            style={rowMenuPosition}
                            role="menu"
                            aria-label={`Actions for ${account.name}`}
                          >
                            <button
                              className="accounts-dropdown__item"
                              type="button"
                              role="menuitem"

                              onClick={() => {
                                setOpenMenuId(null);
                                void enhanceAccountsWithAi([id]);
                              }}
                              disabled={isEnhancing}
                            >
                              <FiCpu />
                              {needsAiEnhancement(account)
                                ? "Enhance with AI"
                                : "AI details complete"}
                            </button>
                            <button
                              className="accounts-dropdown__item"
                              type="button"
                              role="menuitem"
                              onClick={() => openHunterContactSearch(account)}
                              disabled={!account.domain}
                            >
                              <FiUserPlus /> Find people
                            </button>
                            <button
                              className="accounts-dropdown__item"
                              type="button"
                              role="menuitem"
                              disabled={isUpdatingTracking || isQualifiedAccount(account)}
                              onClick={() => openQualifyReview([id])}
                            >
                              <PiBuildings /> Qualify for pipeline
                            </button>
                            <button className="accounts-dropdown__item" type="button" role="menuitem"
                              disabled={isUpdatingTracking} onClick={() => void applyTrackingAction([id], "stop")}>
                              <FiX /> Stop tracking
                            </button>
                            <div className="accounts-dropdown__divider" />
                            <button
                              className="accounts-dropdown__item accounts-dropdown__item--danger"
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuId(null);
                                void updateAccount(account, {
                                  customProperties: setAccountProperties(
                                    account,
                                    {
                                      [PROSPECT_PROPERTY_KEYS.status]:
                                        "Disqualified",
                                      [PROSPECT_PROPERTY_KEYS.disqualifiedAt]:
                                        new Date().toISOString(),
                                    },
                                  ),
                                });
                              }}
                            >
                              <FiX /> Disqualify
                            </button>
                          </div>,
                          document.body,
                        )
                      : null}
                  </td>
                </tr>
              );
            })}
            {prospectRowsPaddingBottom > 0 ? (
              <tr className="prospects-virtual-spacer" aria-hidden="true">
                <td
                  colSpan={prospectTableColumnCount}
                  style={{ height: prospectRowsPaddingBottom }}
                />
              </tr>
            ) : null}
          </tbody>
        </table>
        {!isLoadingProspects && !visibleProspects.length ? (
          <div className="account-cards-view__empty prospects-empty">
            <PiTarget size={34} />
            <h3>
              {isProspectsQueryError
                ? "Couldn’t load prospects"
                : unfilteredProspectCount
                  ? "No prospects match this view"
                  : "Find your first prospects"}
            </h3>
            <p>
              {isProspectsQueryError
                ? String(
                    prospectsQueryError ?? "The prospect list failed to load.",
                  )
                : unfilteredProspectCount
                  ? "Clear a filter or broaden your search."
                  : "Describe your ideal customer and Ida will research a short list of verified companies for you to review."}
            </p>
            {isProspectsQueryError ? (
              <button
                className="account-cards-view__empty-btn"
                type="button"
                onClick={() => void refetchProspects()}
              >
                Retry
              </button>
            ) : unfilteredProspectCount ? (
              <button
                className="account-cards-view__empty-btn"
                type="button"
                onClick={() => {
                  setSearch("");
                  setFilters(EMPTY_FILTERS);
                }}
              >
                Clear filters
              </button>
            ) : (
              <button
                className="account-cards-view__empty-btn"
                type="button"
                onClick={() => setShowDiscoveryModal(true)}
              >
                <LuRadar /> Find prospects
              </button>
            )}
          </div>
        ) : null}
      </div>

      {selectedIds.size ? (
        <div
          className="prospects-floating-toolbar"
          role="group"
          aria-label="Bulk prospect actions"
        >
          <span className="prospects-floating-toolbar__count">
            {selectedIds.size} selected
          </span>
          <button
            className="btn-action"
            type="button"
            title={
              selectedAiEnhancementCount
                ? `Enhance ${selectedAiEnhancementCount} selected prospect${selectedAiEnhancementCount === 1 ? "" : "s"}`
                : "Selected prospects have no blank fields AI can enhance"
            }
            onClick={() => void enhanceAccountsWithAi(Array.from(selectedIds))}
            disabled={isEnhancing || isUpdatingTracking}
          >
            <FiCpu />
            {isEnhancing
              ? "Enhancing…"
              : selectedAiEnhancementCount
                ? "Enhance with AI"
                : "AI details complete"}
          </button>
          <button
            className="btn-action"
            type="button"
            onClick={() => openQualifyReview(Array.from(selectedIds))}
            disabled={isEnhancing || isUpdatingTracking || !prospects.some(({ account }) => selectedIds.has(String(account.id)) && !isQualifiedAccount(account))}
          >
            <PiBuildings />
            Qualify for pipeline
          </button>
          <button
            className="btn-action"
            type="button"
            onClick={() => void applyTrackingAction(Array.from(selectedIds), "stop")}
            disabled={isEnhancing || isUpdatingTracking}
          >
            <FiX /> Stop tracking
          </button>
          <button
            className="btn-action"
            type="button"
            onClick={() => setSelectedIds(new Set())}
            title="Clear selection"
            disabled={isEnhancing || isUpdatingTracking}
          >
            <FiX />
            Clear
          </button>
        </div>
      ) : null}

      {showDiscoveryModal ? (
        <Modal
          title="Find prospects"
          subtitle="Describe your ideal companies. Ida finds and verifies matches."
          onClose={() => {
            if (isDiscovering || isAddingDiscovered) return;
            setShowDiscoveryModal(false);
            setDiscoveryCandidates([]);
          }}
          wide={discoveryCandidates.length > 0}
        >
          {discoveryCandidates.length ? (
            <>
              <div className="prospects-discovery-summary">
                <div>
                  <span>Research prompt</span>
                  <p>{discoveryPrompt}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setDiscoveryCandidates([])}
                  disabled={isAddingDiscovered}
                >
                  Refine search
                </button>
              </div>
              <div className="prospects-discovery-review">
                <div className="prospects-discovery-review__header">
                  <label>
                    <input
                      type="checkbox"
                      checked={allDiscoveryCandidatesSelected}
                      ref={(element) => {
                        if (!element) return;
                        element.indeterminate =
                          selectedDiscoveryCount > 0 &&
                          !allDiscoveryCandidatesSelected;
                      }}
                      onChange={() =>
                        setDiscoveryCandidates((current) =>
                          current.map((candidate) => ({
                            ...candidate,
                            selected: !allDiscoveryCandidatesSelected,
                          })),
                        )
                      }
                    />
                    {discoveryCandidates.length} verified match
                    {discoveryCandidates.length === 1 ? "" : "es"}
                  </label>
                  <span>Quality over quantity</span>
                </div>
                <div className="prospects-discovery-list">
                  {discoveryCandidates.map((candidate) => (
                    <article
                      key={candidate.domain}
                      className={candidate.selected ? "is-selected" : ""}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select ${candidate.name}`}
                        checked={candidate.selected}
                        onChange={() =>
                          setDiscoveryCandidates((current) =>
                            current.map((item) =>
                              item.domain === candidate.domain
                                ? { ...item, selected: !item.selected }
                                : item,
                            ),
                          )
                        }
                        disabled={isAddingDiscovered}
                      />
                      <span className="prospects-discovery-logo">
                        <AccountFaviconImage
                          domain={candidate.domain}
                          requestSize={32}
                          alt=""
                          fallback={candidate.name.charAt(0).toUpperCase()}
                        />
                      </span>
                      <div className="prospects-discovery-candidate">
                        <div className="prospects-discovery-candidate__title">
                          <strong>{candidate.name}</strong>
                          <span>{candidate.domain}</span>
                          {candidate.industry ? (
                            <small>{candidate.industry}</small>
                          ) : null}
                        </div>
                        <p>{candidate.reason}</p>
                        <div className="prospects-discovery-sources">
                          {candidate.sources.map((source) => (
                            <a
                              key={source.url}
                              href={source.url}
                              target="_blank"
                              rel="noreferrer"
                              title={source.url}
                            >
                              {source.title}
                              <FiExternalLink />
                            </a>
                          ))}
                        </div>
                      </div>
                      <span className="prospects-discovery-fit">
                        <strong>{candidate.fit_score}</strong>
                        <small>fit</small>
                      </span>
                    </article>
                  ))}
                </div>
              </div>
              <div className="prospects-enhancement-review__footer">
                <span>
                  {selectedDiscoveryCount
                    ? `${selectedDiscoveryCount} selected`
                    : "Choose the companies worth pursuing"}
                </span>
                <div className="prospects-modal-actions">
                  <button
                    className="ui-btn-compact ui-btn-sm"
                    type="button"
                    onClick={() => {
                      setShowDiscoveryModal(false);
                      setDiscoveryCandidates([]);
                    }}
                    disabled={isAddingDiscovered}
                  >
                    Cancel
                  </button>
                  <button
                    className="ui-btn-compact ui-btn-sm is-primary"
                    type="button"
                    onClick={() => void addDiscoveredProspects()}
                    disabled={!selectedDiscoveryCount || isAddingDiscovered}
                  >
                    {isAddingDiscovered
                      ? "Adding…"
                      : `Add ${selectedDiscoveryCount} prospect${selectedDiscoveryCount === 1 ? "" : "s"}`}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="prospects-discovery-prompt">
              <label htmlFor="prospect-discovery-prompt">
                Who should we find?
              </label>
              <textarea
                id="prospect-discovery-prompt"
                autoFocus
                value={discoveryPrompt}
                onChange={(event) => setDiscoveryPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    (event.metaKey || event.ctrlKey) &&
                    event.key === "Enter"
                  ) {
                    void discoverProspects();
                  }
                }}
                placeholder="Series A–C healthcare software companies in the US with 50–500 employees that sell to hospital operations teams"
                rows={5}
                maxLength={1200}
                disabled={isDiscovering}
              />
              <div className="prospects-discovery-prompt__hint">
                <span>
                  Include industry, geography, size, stage, or buying signal.
                </span>
                <span>{discoveryPrompt.length}/1,200</span>
              </div>
              {isDiscovering ? (
                <ProspectResearchActivity
                  prompt={discoveryPrompt.trim()}
                  events={discoveryProgress}
                />
              ) : null}
              <div className="prospects-modal-actions">
                <button
                  className="ui-btn-compact ui-btn-sm"
                  type="button"
                  onClick={() => setShowDiscoveryModal(false)}
                  disabled={isDiscovering}
                >
                  Cancel
                </button>
                <button
                  className="ui-btn-compact ui-btn-sm is-primary"
                  type="button"
                  onClick={() => void discoverProspects()}
                  disabled={!discoveryPrompt.trim() || isDiscovering}
                >
                  <LuRadar />
                  {isDiscovering ? "Researching…" : "Find prospects"}
                </button>
              </div>
            </div>
          )}
        </Modal>
      ) : null}

      {enhancementDiffs.length ? (
        <Modal
          title="Review AI enhancements"
          subtitle="Nothing has been changed yet. Check each suggestion you want to apply."
          onClose={() => {
            if (!isApplyingEnhancements) setEnhancementDiffs([]);
          }}
          wide
        >
          <div className="prospects-enhancement-review">
            <table className="prospects-enhancement-diff-table">
              <colgroup>
                <col style={{ width: 34 }} />
                <col style={{ width: 170 }} />
                <col style={{ width: 140 }} />
                <col />
                <col />
                <col style={{ width: 90 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Select all AI suggestions"
                      checked={allEnhancementDiffsSelected}
                      ref={(element) => {
                        if (!element) return;
                        element.indeterminate =
                          selectedEnhancementDiffCount > 0 &&
                          !allEnhancementDiffsSelected;
                      }}
                      onChange={() =>
                        setEnhancementDiffs((current) =>
                          current.map((diff) => ({
                            ...diff,
                            selected: !allEnhancementDiffsSelected,
                          })),
                        )
                      }
                      disabled={isApplyingEnhancements}
                    />
                  </th>
                  <th>Prospect</th>
                  <th>Field</th>
                  <th>Current</th>
                  <th>AI suggestion</th>
                  <th>Confidence</th>
                </tr>
              </thead>
              <tbody>
                {enhancementDiffs.map((diff) => (
                  <tr
                    key={diff.key}
                    className={diff.selected ? "is-selected" : ""}
                  >
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Apply ${diff.attributeKey ?? diff.field} suggestion for ${diff.accountName}`}
                        checked={diff.selected}
                        onChange={() =>
                          setEnhancementDiffs((current) =>
                            current.map((candidate) =>
                              candidate.key === diff.key
                                ? {
                                    ...candidate,
                                    selected: !candidate.selected,
                                  }
                                : candidate,
                            ),
                          )
                        }
                        disabled={isApplyingEnhancements}
                      />
                    </td>
                    <td>
                      <strong>{diff.accountName}</strong>
                    </td>
                    <td className="prospects-enhancement-diff-table__field">
                      {diff.field === "attribute"
                        ? diff.attributeKey
                        : diff.field === "industry"
                          ? "Industry"
                          : "Domain"}
                    </td>
                    <td className="prospects-enhancement-diff-table__empty">
                      {diff.currentValue || "Empty"}
                    </td>
                    <td className="prospects-enhancement-diff-table__suggestion">
                      {diff.suggestedValue}
                    </td>
                    <td>
                      <span className="prospects-enhancement-confidence">
                        {Math.round(diff.confidence * 100)}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="prospects-enhancement-review__footer">
            <span>
              {selectedEnhancementDiffCount
                ? `${selectedEnhancementDiffCount} of ${enhancementDiffs.length} selected`
                : "Select the suggestions you trust"}
            </span>
            <div className="prospects-modal-actions">
              <button
                className="ui-btn-compact ui-btn-sm"
                type="button"
                onClick={() => setEnhancementDiffs([])}
                disabled={isApplyingEnhancements}
              >
                Cancel
              </button>
              <button
                className="ui-btn-compact ui-btn-sm is-primary"
                type="button"
                onClick={() => void applyEnhancementDiffs()}
                disabled={
                  !selectedEnhancementDiffCount || isApplyingEnhancements
                }
              >
                {isApplyingEnhancements
                  ? "Applying…"
                  : selectedEnhancementDiffCount
                    ? `Apply ${selectedEnhancementDiffCount} update${selectedEnhancementDiffCount === 1 ? "" : "s"}`
                    : "Apply updates"}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}

      {hunterAccount ? (
        <FindPeopleModal
          accountId={String(hunterAccount.id)}
          accountName={hunterAccount.name}
          domain={hunterAccount.domain}
          vaultId={hunterAccount.vault_id ?? activeWorkspaceVaultId}
          onClose={() => setHunterAccount(null)}
        />
      ) : null}

      {showSourceModal
        ? createPortal(
            <div
              className="account-modal-overlay"
              onClick={() => {
                if (!isImporting) setShowSourceModal(false);
              }}
            >
              <section
                className="account-modal prospects-add-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="prospects-add-modal-title"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="account-modal-header">
                  <div className="account-modal-title">
                    <PiTarget aria-hidden="true" size={18} />
                    <h3 id="prospects-add-modal-title">Add Prospect</h3>
                  </div>
                  <button
                    className="account-modal-close"
                    type="button"
                    aria-label="Close"
                    onClick={() => setShowSourceModal(false)}
                    disabled={isImporting}
                  >
                    <CloseIcon width={16} height={16} />
                  </button>
                </div>

                <form
                  className="account-modal-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleCreate();
                  }}
                >
                  <p className="prospects-add-modal__description">
                    Add a company to track, or paste a list of new companies.
                  </p>

                  <div className="account-form-row">
                    <div className="account-form-group">
                      <label htmlFor="prospect-company-name">
                        Company Name
                      </label>
                      <input
                        id="prospect-company-name"
                        autoFocus
                        value={draft.name}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            name: event.target.value,
                          }))
                        }
                        placeholder="e.g., Acme Corporation"
                        disabled={isImporting}
                      />
                    </div>
                    <div className="account-form-group">
                      <label htmlFor="prospect-domain">Domain</label>
                      <input
                        id="prospect-domain"
                        value={draft.domain}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            domain: event.target.value,
                          }))
                        }
                        placeholder="e.g., acme.com"
                        disabled={isImporting}
                      />
                    </div>
                  </div>

                  {match && (
                    <div className="prospects-add-modal__match" role="status">
                      <strong>{match.name}</strong> is already in {alreadyTracked ? "Prospects" : "Accounts"}.
                      {!alreadyTracked && onViewAccount && (
                        <button type="button" className="account-modal-btn account-modal-btn-secondary"
                          disabled={isImporting} onClick={() => onViewAccount(match.id)}>Open account</button>
                      )}
                    </div>
                  )}
                  {accountsQuery.isError && <p role="alert">Could not check existing accounts. <button type="button" onClick={() => void accountsQuery.refetch()}>Retry</button></p>}

                  <div className="account-form-row">
                    <div className="account-form-group account-form-group--parent">
                      <label>Industry</label>
                      <div className="prospects-industry-picker">
                        <AccountDropdownPicker
                          options={INDUSTRY_DROPDOWN_OPTIONS}
                          value={(match ? match.industry : draft.industry) || null}
                          onChange={(nextIndustry) =>
                            setDraft((current) => ({
                              ...current,
                              industry:
                                nextIndustry === null
                                  ? ""
                                  : String(nextIndustry),
                            }))
                          }
                          placeholder="Select industry"
                          noneLabel="No industry"
                          searchPlaceholder="Search industries..."
                          emptyLabel="No industries found"
                          showAccountVisuals={false}
                          disabled={isImporting || Boolean(match)}
                        />
                      </div>
                    </div>
                    <div className="account-form-group">
                      <label htmlFor="prospect-lead-source">Lead Source</label>
                      <select
                        id="prospect-lead-source"
                        value={matchedSource || draft.source}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            source: event.target.value,
                          }))
                        }
                        disabled={isImporting || alreadyTracked || Boolean(matchedSource)}
                      >
                        {sourceOptions.map((value) => (
                          <option key={value}>{value}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="prospects-form-divider">
                    <span>or paste a list</span>
                  </div>

                  <div className="account-form-group prospects-add-modal__bulk">
                    <label htmlFor="prospect-bulk-list">
                      One Company Per Line
                    </label>
                    <textarea
                      id="prospect-bulk-list"
                      value={draft.bulk}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          bulk: event.target.value,
                        }))
                      }
                      placeholder={
                        "Linear, linear.app\nnotion.so\nFigma, figma.com"
                      }
                      rows={5}
                      disabled={isImporting}
                    />
                    <span className="account-form-hint">
                      Enter a name and domain, or just a domain.
                    </span>
                  </div>

                  <div className="account-modal-actions">
                    <button
                      className="account-modal-btn account-modal-btn-secondary"
                      type="button"
                      onClick={() => setShowSourceModal(false)}
                      disabled={isImporting}
                    >
                      Cancel
                    </button>
                    <button
                      className="account-modal-btn account-modal-btn-primary"
                      type="submit"
                      disabled={
                        isImporting || !accountsQuery.isSuccess ||
                        (!draft.name.trim() &&
                          !draft.domain.trim() &&
                          !draft.bulk.trim())
                      }
                    >
                      {isImporting
                        ? "Adding…"
                        : match ? (alreadyTracked ? "View prospect" : "Track in Prospects")
                        : draft.bulk.trim()
                          ? `Add ${draft.bulk.split(/\r?\n/).filter(Boolean).length} prospects`
                          : "Add Prospect"}
                    </button>
                  </div>
                </form>
              </section>
            </div>,
            document.body,
          )
        : null}

      {showAttributesDrawer ? (
        <aside
          ref={attributeDrawerRef}
          id="prospects-attributes-drawer"
          className="prospects-attributes-drawer"
          role="dialog"
          aria-label="Prospect attributes"
        >
          <header className="prospects-attributes-drawer__header">
            <strong>Attributes</strong>
            <button
              type="button"
              aria-label="Close attributes"
              onClick={() => setShowAttributesDrawer(false)}
            >
              <FiX />
            </button>
          </header>

          <div className="prospects-attributes-drawer__body">
            <section className="prospects-attributes-drawer__create">
              <div className="prospects-attributes-drawer__section-heading">
                <strong>New attribute</strong>
                <span>Adds a column to every prospect record</span>
              </div>
              <div className="prospects-attributes-drawer__create-row">
                <input
                  ref={attributeNameInputRef}
                  value={attributeName}
                  onChange={(event) => setAttributeName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void addCustomAttribute();
                  }}
                  placeholder="e.g. Territory or Buying signal"
                />
                <select
                  value={attributeType}
                  onChange={(event) =>
                    setAttributeType(
                      event.target.value as
                        ProspectAttributeDisplayType | "auto",
                    )
                  }
                  aria-label="New attribute type"
                >
                  <option value="auto">Auto</option>
                  {PROSPECT_ATTRIBUTE_DISPLAY_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {PROSPECT_ATTRIBUTE_TYPE_LABELS[type]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void addCustomAttribute()}
                  disabled={!attributeName.trim()}
                >
                  <FiPlus /> Add
                </button>
              </div>
            </section>

            <section className="prospects-attributes-drawer__section">
              <div className="prospects-attributes-drawer__section-heading prospects-attributes-drawer__section-heading--row">
                <strong>Custom attributes</strong>
                <span>{customAttributeKeys.length}</span>
              </div>
              <div className="prospects-attributes-drawer__list">
                {customAttributeKeys.length ? (
                  customAttributeKeys.map((key) => {
                    const displayType =
                      customAttributeDisplayTypes.get(key) ?? "text";
                    const explicitType = customAttributeExplicitTypes.get(key);
                    const fillCount = customAttributeFillCounts.get(key) ?? 0;
                    return (
                      <div
                        key={key}
                        className="prospects-attributes-drawer__attribute"
                      >
                        <span className="prospects-attributes-drawer__attribute-icon">
                          <FiSliders />
                        </span>
                        <div>
                          <strong>{key}</strong>
                          <small>
                            {fillCount} of {prospects.length} filled
                          </small>
                        </div>
                        <div className="prospects-attributes-drawer__attribute-actions">
                          <select
                            className="prospects-attributes-drawer__type"
                            value={explicitType ?? "auto"}
                            onChange={(event) =>
                              void updateCustomAttributeType(
                                key,
                                event.target.value as
                                  ProspectAttributeDisplayType | "auto",
                              )
                            }
                            aria-label={`Type for ${key}`}
                            title={`Type for ${key}`}
                            disabled={updatingAttributeTypeKey !== null}
                          >
                            <option value="auto">
                              Auto (
                              {PROSPECT_ATTRIBUTE_TYPE_LABELS[displayType]})
                            </option>
                            {PROSPECT_ATTRIBUTE_DISPLAY_TYPES.map((type) => (
                              <option key={type} value={type}>
                                {PROSPECT_ATTRIBUTE_TYPE_LABELS[type]}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            aria-label={`Remove ${key}`}
                            title={`Remove ${key}`}
                            onClick={() => void removeCustomAttribute(key)}
                            disabled={removingAttributeKey !== null}
                          >
                            {removingAttributeKey === key ? "…" : <FiTrash2 />}
                          </button>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="prospects-attributes-drawer__empty">
                    No custom attributes yet. Create one above or import columns
                    from a CSV.
                  </div>
                )}
              </div>
            </section>

            <section className="prospects-attributes-drawer__section">
              <div className="prospects-attributes-drawer__section-heading prospects-attributes-drawer__section-heading--row">
                <strong>Core attributes</strong>
                <span>{PROSPECT_STANDARD_ATTRIBUTES.length}</span>
              </div>
              <div className="prospects-attributes-drawer__list">
                {PROSPECT_STANDARD_ATTRIBUTES.map(([name, type]) => (
                  <div
                    key={name}
                    className="prospects-attributes-drawer__attribute prospects-attributes-drawer__attribute--core"
                  >
                    <span className="prospects-attributes-drawer__attribute-icon">
                      <FiCheck />
                    </span>
                    <div>
                      <strong>{name}</strong>
                      <small>Built into the prospect workflow</small>
                    </div>
                    <div className="prospects-attributes-drawer__attribute-actions">
                      <span className="prospects-attributes-drawer__type">
                        {type}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </aside>
      ) : null}

      {showQualifyModal ? (
        <Modal
          title={`Qualify ${qualifyIds.length} prospect${qualifyIds.length === 1 ? "" : "s"} for the pipeline?`}
          subtitle="These companies will appear in the Accounts pipeline and stay on your prospect list."
          onClose={() => setShowQualifyModal(false)}
          compact
        >
          <div className="prospects-convert-list">
            {prospects
              .filter((summary) =>
                qualifyIds.includes(String(summary.account.id)),
              )
              .map((summary) => (
                <div key={String(summary.account.id)}>
                  <span>{summary.account.name}</span>
                  <small>
                    {summary.account.domain ||
                      "Domain missing · review recommended"}
                  </small>
                </div>
              ))}
          </div>
          <div className="prospects-modal-actions">
            <button
              className="ui-btn-compact ui-btn-sm"
              type="button"
              onClick={() => setShowQualifyModal(false)}
            >
              Cancel
            </button>
            <button
              className="ui-btn-compact ui-btn-sm is-primary"
              type="button"
              disabled={isUpdatingTracking}
              onClick={() => void applyTrackingAction(qualifyIds, "qualify")}
            >
              Qualify for pipeline
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function ProspectFilterPills({
  filters,
  onChange,
}: {
  filters: ProspectFilters;
  onChange: React.Dispatch<React.SetStateAction<ProspectFilters>>;
}) {
  const groups: Array<{
    key: keyof Pick<
      ProspectFilters,
      "statuses" | "sources" | "industries" | "enrichment"
    >;
    label: string;
    values: string[];
  }> = [
    { key: "statuses", label: "Status", values: filters.statuses },
    { key: "sources", label: "Source", values: filters.sources },
    { key: "industries", label: "Industry", values: filters.industries },
    { key: "enrichment", label: "Enrichment", values: filters.enrichment },
  ];

  return (
    <div
      className="accounts-filter-bar prospects-active-filters"
      aria-label="Active prospect filters"
    >
      {groups
        .filter((group) => group.values.length)
        .map((group) => (
          <button
            key={group.key}
            className="accounts-filter-pill prospects-filter-pill"
            type="button"
            onClick={() =>
              onChange((current) => ({ ...current, [group.key]: [] }))
            }
            title={`Remove ${group.label.toLowerCase()} filter`}
          >
            <span className="accounts-filter-pill__category">
              {group.label}
            </span>
            <span className="accounts-filter-pill__operator">is</span>
            <span className="prospects-filter-pill__value">
              {group.values.join(", ")}
            </span>
            <FiX size={12} />
          </button>
        ))}
      {filters.minimumScore > 0 ? (
        <button
          className="accounts-filter-pill prospects-filter-pill"
          type="button"
          onClick={() =>
            onChange((current) => ({ ...current, minimumScore: 0 }))
          }
          title="Remove score filter"
        >
          <span className="accounts-filter-pill__category">ICP score</span>
          <span className="accounts-filter-pill__operator">at least</span>
          <span className="prospects-filter-pill__value">
            {filters.minimumScore}
          </span>
          <FiX size={12} />
        </button>
      ) : null}
      {filters.onlyMissingDomain ? (
        <button
          className="accounts-filter-pill prospects-filter-pill"
          type="button"
          onClick={() =>
            onChange((current) => ({ ...current, onlyMissingDomain: false }))
          }
          title="Remove domain filter"
        >
          <span className="accounts-filter-pill__category">Domain</span>
          <span className="accounts-filter-pill__operator">is missing</span>
          <FiX size={12} />
        </button>
      ) : null}
      <span className="accounts-filter-bar__spacer" />
      <button
        className="prospects-clear-filters"
        type="button"
        onClick={() => onChange(EMPTY_FILTERS)}
      >
        Clear filters
      </button>
    </div>
  );
}

function ProspectFilterOption({
  icon,
  label,
  selected,
  onClick,
  tone = "blue",
}: {
  icon: React.ReactNode;
  label: string;
  selected: boolean;
  onClick: () => void;
  tone?: "blue" | "gray" | "green" | "orange" | "purple";
}) {
  return (
    <button
      className={`filter-menu__item prospects-filter-option prospects-filter-option--${tone} ${selected ? "filter-menu__item--active" : ""}`}
      type="button"
      role="menuitemcheckbox"
      aria-checked={selected}
      onClick={onClick}
    >
      <span className="prospects-filter-option__icon" aria-hidden="true">
        {selected ? <FiCheck /> : icon}
      </span>
      <span className="filter-menu__item-label">{label}</span>
    </button>
  );
}

function Modal({
  title,
  subtitle,
  onClose,
  compact,
  wide,
  children,
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  compact?: boolean;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className="prospects-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className={`prospects-modal ${compact ? "prospects-modal--compact" : ""} ${wide ? "prospects-modal--wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>
          <div>
            <h2>{title}</h2>
            <p>{subtitle}</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose}>
            <FiX />
          </button>
        </header>
        <div className="prospects-modal-body">{children}</div>
      </section>
    </div>
  );
}
