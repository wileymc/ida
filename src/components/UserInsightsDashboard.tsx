import { invoke } from "../lib/platform";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { queryKeys } from "../lib/queryClient";
import type { Account, AccountSummary, Session, WorkspaceConfig } from "../types";
import { isAccountActive, isClosedWonAccount, isPipelineAccount } from "../utils/accountStatus";
import { findStageConfig, getStageHex, normalizeStageConfigs, stageNames } from "../utils/accountStages";
import { getPrimaryAccountDomain } from "../utils/accountDomains";
import { formatLastTouch } from "../utils/activityTime";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import { useEntitySubscription } from "../hooks/useEntitySubscription";
import { CheckIcon, InfoCircleIcon } from "./icons";
import { Tooltip } from "./Tooltip";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { LuCalendarRange } from "react-icons/lu";
import "./UserInsightsDashboard.css";

type DailySeriesPoint = {
  label: string;
  count: number;
};

type TimeBucket = "day" | "week" | "month" | "quarter";

type TimeBucketPoint = {
  label: string;
  totalMinutes: number;
};

type StagePoint = {
  label: string;
  count: number;
};

type ScatterPlotPoint = DailySeriesPoint & {
  x: number;
  y: number;
};

type PresetId =
  | "today"
  | "tomorrow"
  | "yesterday"
  | "this_week"
  | "this_month"
  | "this_quarter"
  | "this_year"
  | "fiscal_year"
  | "last_2_days"
  | "last_7_days"
  | "last_14_days"
  | "last_30_days"
  | "last_90_days"
  | "q1"
  | "q2"
  | "q3"
  | "q4";

type TimeframeSelection =
  | { mode: "preset"; presetId: PresetId }
  | { mode: "last_n"; days: number }
  | { mode: "custom"; start: string; end: string };

type TimeframeOption = {
  id: PresetId;
  label: string;
};

const DEFAULT_TIMEFRAME: TimeframeSelection = { mode: "preset", presetId: "last_14_days" };

const QUICK_OPTIONS: TimeframeOption[] = [
  { id: "today", label: "Today" },
  { id: "tomorrow", label: "Tomorrow" },
  { id: "yesterday", label: "Yesterday" },
];

const ROLLING_OPTIONS: TimeframeOption[] = [
  { id: "last_2_days", label: "Last 2 days" },
  { id: "last_7_days", label: "Last 7 days" },
  { id: "last_14_days", label: "Last 14 days" },
  { id: "last_30_days", label: "Last 30 days" },
  { id: "last_90_days", label: "Last 90 days" },
];

const TO_DATE_OPTIONS_BASE: TimeframeOption[] = [
  { id: "this_week", label: "This week" },
  { id: "this_month", label: "This month" },
  { id: "this_quarter", label: "This quarter" },
  { id: "this_year", label: "This year" },
];

const QUARTER_OPTIONS: TimeframeOption[] = [
  { id: "q1", label: "Q1" },
  { id: "q2", label: "Q2" },
  { id: "q3", label: "Q3" },
  { id: "q4", label: "Q4" },
];

const MS_PER_DAY = 86_400_000;
const RECENT_TIMEFRAME_STORAGE_KEY = "ida.userAnalytics.recentTimeframes.v1";
const SCATTER_WIDTH = 320;
const SCATTER_HEIGHT = 140;
const SCATTER_PADDING_X = 10;
const SCATTER_PADDING_Y = 8;
const ACCOUNT_ANALYTICS_SUBSCRIPTION_DOMAINS = ["accounts", "sessions", "full-sync"];
const EMPTY_SESSIONS: Session[] = [];
const EMPTY_ACCOUNT_SUMMARIES: AccountSummary[] = [];

type FiscalYearConfig = {
  enabled: boolean;
  startMonth: number;
  startDay: number;
};

function formatDuration(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "0m";
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remaining = mins % 60;
  return remaining > 0 ? `${hours}h ${remaining}m` : `${hours}h`;
}

type CalendarMeetingClass = "internal" | "partner" | "external";

const normalizeSessionMeetingClass = (meetingClass: unknown): CalendarMeetingClass => {
  return meetingClass === "internal" || meetingClass === "partner" || meetingClass === "external"
    ? meetingClass
    : "internal";
};

function formatCurrency(value: number): string {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}K`;
  return `$${value.toLocaleString()}`;
}

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

const ANIMATION_DURATION_MS = 600;

function useAnimatedNumber(target: number, animate: boolean): number {
  const [display, setDisplay] = useState(target);
  const fromRef = useRef(target);
  const rafRef = useRef(0);

  useEffect(() => {
    if (!animate) {
      cancelAnimationFrame(rafRef.current);
      setDisplay(target);
      fromRef.current = target;
      return;
    }

    const from = fromRef.current;
    if (from === target) return;
    const delta = target - from;
    const start = performance.now();

    const tick = (now: number) => {
      const elapsed = now - start;
      const progress = Math.min(elapsed / ANIMATION_DURATION_MS, 1);
      const eased = easeOutCubic(progress);
      const current = from + delta * eased;
      const rounded = Math.round(current);
      setDisplay(rounded);
      if (progress < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        fromRef.current = target;
      }
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafRef.current);
      // If interrupted mid-animation, snap fromRef to target so the next
      // animation starts from the correct value.
      fromRef.current = target;
    };
  }, [animate, target]);

  return display;
}

function AnimatedMetric({
  value,
  formatter,
  fallback,
  enableAnimation,
}: {
  value: number;
  formatter?: (n: number) => string;
  fallback?: string;
  enableAnimation: boolean;
}) {
  const animated = useAnimatedNumber(value, enableAnimation);
  const prevValueRef = useRef(value);
  const [flash, setFlash] = useState(false);
  const flashTimeoutRef = useRef(0);

  useEffect(() => {
    if (!enableAnimation) {
      prevValueRef.current = value;
      setFlash(false);
      clearTimeout(flashTimeoutRef.current);
      return;
    }

    if (prevValueRef.current !== value) {
      setFlash(true);
      clearTimeout(flashTimeoutRef.current);
      flashTimeoutRef.current = window.setTimeout(() => setFlash(false), 700);
    }
    prevValueRef.current = value;
    return () => clearTimeout(flashTimeoutRef.current);
  }, [enableAnimation, value]);

  const text = fallback !== undefined && value === 0
    ? fallback
    : formatter
      ? formatter(animated)
      : String(animated);

  return <span className={flash ? "metric-value-flash" : ""}>{text}</span>;
}

function useAnimateOnUpdate(signature: string) {
  const [shouldAnimate, setShouldAnimate] = useState(false);
  const hasMountedRef = useRef(false);
  const prevSignatureRef = useRef(signature);
  const timeoutRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      prevSignatureRef.current = signature;
      return;
    }

    if (prevSignatureRef.current === signature) return;
    prevSignatureRef.current = signature;

    setShouldAnimate(true);

    if (timeoutRef.current) {
      window.clearTimeout(timeoutRef.current);
    }
    timeoutRef.current = window.setTimeout(() => {
      setShouldAnimate(false);
      timeoutRef.current = null;
    }, 700);

    return () => {
      if (timeoutRef.current) {
        window.clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [signature]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        window.clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  return { shouldAnimate };
}

type ActiveAccountRow = {
  account: Account;
  sessionCount: number;
  meetingCount: number;
  lastSessionAt: number | null;
  stageColor: string;
};

type RecentWinRow = {
  account: Account;
  sessionCount: number;
  meetingCount: number;
  closedAt: number;
  stageColor: string;
};

type UserInsightsDashboardProps = {
  onSelectAccount?: (accountId: number | string) => void;
};

function AccountCardLogo({ name, domain, size = 36 }: { name: string; domain: string | null; size?: number }) {
  const {
    logoUrl,
    hasError: logoError,
    isLoading,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, size * 2);

  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("");
  const hue = name.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0) % 360;
  const backgroundColor = `hsl(${hue}, 45%, 55%)`;

  const sizeStyle = { width: size, height: size, minWidth: size, borderRadius: size * 0.22 };

  if (!logoUrl || logoError) {
    return (
      <div className="acct-card-logo acct-card-logo--fallback" style={{ ...sizeStyle, backgroundColor }}>
        <span className="acct-card-logo__initials" style={{ fontSize: size * 0.38 }}>{initials}</span>
      </div>
    );
  }

  return (
    <div className={`acct-card-logo ${isLoading ? "acct-card-logo--loading" : ""}`} style={sizeStyle}>
      <img
        src={logoUrl}
        alt={`${name} logo`}
        className="acct-card-logo__image"
        decoding="async"
        onError={handleError}
        onLoad={handleLoad}
      />
      {isLoading && (
        <div className="acct-card-logo__placeholder" style={{ backgroundColor }}>
          <span className="acct-card-logo__initials" style={{ fontSize: size * 0.38 }}>{initials}</span>
        </div>
      )}
    </div>
  );
}

function formatRelativeDay(timestamp: number): string {
  const now = Date.now() / 1000;
  const diffDays = Math.floor((now - timestamp) / 86400);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo ago`;
  return `${Math.floor(diffDays / 365)}y ago`;
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfWeek(date: Date): Date {
  const day = date.getDay();
  const diff = (day + 6) % 7;
  const start = new Date(date);
  start.setDate(date.getDate() - diff);
  return startOfDay(start);
}

function endOfWeek(date: Date): Date {
  return addDays(startOfWeek(date), 6);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(date.getDate() + days);
  return next;
}

function parseLocalDateInput(value: string): Date | null {
  const match = /^\d{4}-\d{2}-\d{2}$/.exec(value);
  if (!match) return null;
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  return startOfDay(date);
}

function formatDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}


type RecentTimeframeEntry = {
  id: string;
  label: string;
  value: TimeframeSelection;
};

function serializeTimeframe(value: TimeframeSelection): string {
  if (value.mode === "preset") return `preset:${value.presetId}`;
  if (value.mode === "last_n") return `last_n:${value.days}`;
  return `custom:${value.start}|${value.end}`;
}

function safeParseRecentTimeframes(): RecentTimeframeEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_TIMEFRAME_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<{ id: string; label: string; value: TimeframeSelection }>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry) => entry && typeof entry.id === "string" && typeof entry.label === "string" && entry.value)
      // Only keep preset selections so we can float recently used quick ranges to the top.
      .filter((entry) => entry.value.mode === "preset")
      .slice(0, 8);
  } catch {
    return [];
  }
}

function safeWriteRecentTimeframes(entries: RecentTimeframeEntry[]): void {
  try {
    localStorage.setItem(RECENT_TIMEFRAME_STORAGE_KEY, JSON.stringify(entries.slice(0, 8)));
  } catch {
    // ignore
  }
}

function formatMonthLabel(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
}

function quarterForMonth(monthIndex: number): 1 | 2 | 3 | 4 {
  if (monthIndex < 3) return 1;
  if (monthIndex < 6) return 2;
  if (monthIndex < 9) return 3;
  return 4;
}

function startOfQuarter(date: Date): Date {
  const q = quarterForMonth(date.getMonth());
  const monthStart = (q - 1) * 3;
  return new Date(date.getFullYear(), monthStart, 1);
}

function addMonths(date: Date, months: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + months, date.getDate());
}

function normalizeFiscalYearConfig(input: unknown): FiscalYearConfig {
  if (!input || typeof input !== "object") {
    return { enabled: false, startMonth: 2, startDay: 1 };
  }

  const obj = input as Partial<FiscalYearConfig> & {
    start_month?: number;
    start_day?: number;
  };
  const enabled = Boolean(obj.enabled);
  const rawStartMonth = obj.startMonth ?? obj.start_month;
  const rawStartDay = obj.startDay ?? obj.start_day;
  const startMonth = Number.isFinite(rawStartMonth) ? Math.min(12, Math.max(1, Math.trunc(rawStartMonth as number))) : 2;
  const startDay = Number.isFinite(rawStartDay) ? Math.min(28, Math.max(1, Math.trunc(rawStartDay as number))) : 1;
  return { enabled, startMonth, startDay };
}

function getFiscalYearStartForDate(today: Date, fiscalConfig: FiscalYearConfig): Date {
  const fiscalStartThisYear = new Date(today.getFullYear(), fiscalConfig.startMonth - 1, fiscalConfig.startDay);
  if (today.getTime() >= fiscalStartThisYear.getTime()) {
    return fiscalStartThisYear;
  }
  return new Date(today.getFullYear() - 1, fiscalConfig.startMonth - 1, fiscalConfig.startDay);
}

function getFiscalQuarterBounds(now: Date, quarterIndex: 1 | 2 | 3 | 4, fiscalConfig: FiscalYearConfig): { startDay: Date; endDay: Date } {
  const fyStart = getFiscalYearStartForDate(now, fiscalConfig);
  const startDay = addMonths(fyStart, (quarterIndex - 1) * 3);
  const endDay = addDays(addMonths(startDay, 3), -1);
  return { startDay: startOfDay(startDay), endDay: startOfDay(endDay) };
}

function getCurrentFiscalQuarterRange(now: Date, fiscalConfig: FiscalYearConfig): { startDay: Date; endDay: Date } {
  const today = startOfDay(now);
  const fyStart = getFiscalYearStartForDate(today, fiscalConfig);

  for (let index = 0; index < 4; index += 1) {
    const quarterStart = addMonths(fyStart, index * 3);
    const nextQuarterStart = addMonths(quarterStart, 3);
    if (today.getTime() >= quarterStart.getTime() && today.getTime() < nextQuarterStart.getTime()) {
      return {
        startDay: startOfDay(quarterStart),
        endDay: today,
      };
    }
  }

  return {
    startDay: startOfDay(fyStart),
    endDay: today,
  };
}

function presetRange(now: Date, presetId: PresetId, fiscalConfig: FiscalYearConfig): { startDay: Date; endDay: Date } {
  const today = startOfDay(now);
  const year = today.getFullYear();

  switch (presetId) {
    case "today":
      return { startDay: today, endDay: today };
    case "tomorrow": {
      const tomorrow = addDays(today, 1);
      return { startDay: tomorrow, endDay: tomorrow };
    }
    case "yesterday": {
      const y = addDays(today, -1);
      return { startDay: y, endDay: y };
    }
    case "this_week":
      return { startDay: startOfWeek(today), endDay: endOfWeek(today) };
    case "this_month":
      return { startDay: new Date(today.getFullYear(), today.getMonth(), 1), endDay: today };
    case "this_quarter":
      if (fiscalConfig.enabled) {
        return getCurrentFiscalQuarterRange(today, fiscalConfig);
      }
      return { startDay: startOfQuarter(today), endDay: today };
    case "this_year":
      return { startDay: new Date(year, 0, 1), endDay: today };
    case "fiscal_year": {
      const fyStart = getFiscalYearStartForDate(today, fiscalConfig);
      return { startDay: startOfDay(fyStart), endDay: today };
    }
    case "last_2_days":
      return { startDay: addDays(today, -1), endDay: today };
    case "last_7_days":
      return { startDay: addDays(today, -6), endDay: today };
    case "last_14_days":
      return { startDay: addDays(today, -13), endDay: today };
    case "last_30_days":
      return { startDay: addDays(today, -29), endDay: today };
    case "last_90_days":
      return { startDay: addDays(today, -89), endDay: today };
    case "q1":
      return fiscalConfig.enabled
        ? getFiscalQuarterBounds(today, 1, fiscalConfig)
        : { startDay: new Date(year, 0, 1), endDay: addDays(new Date(year, 3, 1), -1) };
    case "q2":
      return fiscalConfig.enabled
        ? getFiscalQuarterBounds(today, 2, fiscalConfig)
        : { startDay: new Date(year, 3, 1), endDay: addDays(new Date(year, 6, 1), -1) };
    case "q3":
      return fiscalConfig.enabled
        ? getFiscalQuarterBounds(today, 3, fiscalConfig)
        : { startDay: new Date(year, 6, 1), endDay: addDays(new Date(year, 9, 1), -1) };
    case "q4":
      return fiscalConfig.enabled
        ? getFiscalQuarterBounds(today, 4, fiscalConfig)
        : { startDay: new Date(year, 9, 1), endDay: addDays(new Date(year + 1, 0, 1), -1) };
  }
}

function clampInt(value: number, min: number, max: number): number {
  const normalized = Math.trunc(value);
  if (!Number.isFinite(normalized)) return min;
  return Math.min(max, Math.max(min, normalized));
}

function chooseBucket(rangeDays: number): TimeBucket {
  if (rangeDays <= 21) return "day";
  if (rangeDays <= 120) return "week";
  if (rangeDays <= 730) return "month";
  return "quarter";
}

function bucketLabel(bucket: TimeBucket, start: Date): string {
  if (bucket === "day") return formatDayLabel(start);
  if (bucket === "week") return formatWeekLabel(start);
  if (bucket === "month") return formatMonthLabel(start);
  const q = quarterForMonth(start.getMonth());
  return `Q${q} ${start.getFullYear()}`;
}

function formatDayLabel(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatWeekLabel(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default function UserInsightsDashboard({ onSelectAccount }: UserInsightsDashboardProps = {}) {
  const [hoveredScatterPoint, setHoveredScatterPoint] = useState<ScatterPlotPoint | null>(null);
  const [timeframe, setTimeframe] = useState<TimeframeSelection>(DEFAULT_TIMEFRAME);
  const [isTimeframeMenuOpen, setIsTimeframeMenuOpen] = useState(false);
  const timeframeWrapRef = useRef<HTMLDivElement>(null);
  const timeframeButtonRef = useRef<HTMLButtonElement>(null);
  const timeframeOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [absoluteFromInput, setAbsoluteFromInput] = useState(() => {
    const today = startOfDay(new Date());
    return formatDateInputValue(addDays(today, -13));
  });
  const [absoluteToInput, setAbsoluteToInput] = useState(() => {
    const today = startOfDay(new Date());
    return formatDateInputValue(today);
  });
  const [quickRangeSearch, setQuickRangeSearch] = useState("");
  const [recentTimeframes, setRecentTimeframes] = useState<RecentTimeframeEntry[]>(() => safeParseRecentTimeframes());
  const { data: workspaceConfig, isPending: isWorkspaceConfigPending } = useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const fiscalYearConfig = useMemo(
    () => normalizeFiscalYearConfig(workspaceConfig?.fiscal_year_config ?? null),
    [workspaceConfig?.fiscal_year_config]
  );

  const stageOrder = useMemo<string[]>(() => {
    const configured = stageNames(
      normalizeStageConfigs(workspaceConfig?.account_stages ?? null)
    );
    return [...configured, "Unassigned"];
  }, [workspaceConfig?.account_stages]);

  const activeVaultIds = useMemo(
    () => workspaceConfig?.active_vaults?.map((vault) => vault.vault_id).filter(Boolean) ?? [],
    [workspaceConfig?.active_vaults]
  );
  const activeVaultSignature = useMemo(
    () => activeVaultIds.join("|"),
    [activeVaultIds]
  );
  const analyticsAccountsQueryKey = useMemo(
    () => [...queryKeys.accounts.analyticsList(), activeVaultSignature] as const,
    [activeVaultSignature]
  );
  useEntitySubscription(ACCOUNT_ANALYTICS_SUBSCRIPTION_DOMAINS, analyticsAccountsQueryKey);

  const absoluteFromDate = useMemo(() => parseLocalDateInput(absoluteFromInput), [absoluteFromInput]);
  const absoluteToDate = useMemo(() => parseLocalDateInput(absoluteToInput), [absoluteToInput]);
  const isAbsoluteRangeValid = useMemo(() => {
    if (!absoluteFromDate || !absoluteToDate) return false;
    return absoluteToDate.getTime() >= absoluteFromDate.getTime();
  }, [absoluteFromDate, absoluteToDate]);

  const toDateOptions = useMemo<TimeframeOption[]>(() => {
    if (!fiscalYearConfig.enabled) {
      return TO_DATE_OPTIONS_BASE;
    }

    return [...TO_DATE_OPTIONS_BASE, { id: "fiscal_year", label: "Fiscal year" }];
  }, [fiscalYearConfig.enabled]);

  const optionOrder = useMemo(() => {
    return [...QUICK_OPTIONS, ...ROLLING_OPTIONS, ...toDateOptions, ...QUARTER_OPTIONS];
  }, [toDateOptions]);

  const orderedQuickRanges = useMemo(() => {
    const search = quickRangeSearch.trim().toLowerCase();
    const matchesSearch = (label: string) => (search.length === 0 ? true : label.toLowerCase().includes(search));

    const recentPresetIds: PresetId[] = [];
    recentTimeframes.forEach((entry) => {
      if (entry.value.mode !== "preset") return;
      if (!recentPresetIds.includes(entry.value.presetId)) {
        recentPresetIds.push(entry.value.presetId);
      }
    });

    const optionById = new Map(optionOrder.map((option) => [option.id, option] as const));
    const recentlyUsed = recentPresetIds
      .map((id) => optionById.get(id))
      .filter((option): option is TimeframeOption => Boolean(option))
      .filter((option) => matchesSearch(option.label));

    const remaining = optionOrder
      .filter((option) => matchesSearch(option.label))
      .filter((option) => !recentPresetIds.includes(option.id));

    return [...recentlyUsed, ...remaining];
  }, [optionOrder, quickRangeSearch, recentTimeframes]);

  const selectedPresetIndex = useMemo(() => {
    if (timeframe.mode !== "preset") return -1;
    return optionOrder.findIndex((option) => option.id === timeframe.presetId);
  }, [optionOrder, timeframe]);

  const selectedTimeframeLabel = useMemo(() => {
    if (timeframe.mode === "preset") {
      if (timeframe.presetId === "q1" || timeframe.presetId === "q2" || timeframe.presetId === "q3" || timeframe.presetId === "q4") {
        if (fiscalYearConfig.enabled) {
          const fyStart = getFiscalYearStartForDate(new Date(), fiscalYearConfig);
          const fyYear = fyStart.getFullYear() + 1;
          const option = optionOrder.find((o) => o.id === timeframe.presetId);
          return `${option?.label ?? "Q"} FY${fyYear}`;
        }

        const year = new Date().getFullYear();
        const option = optionOrder.find((o) => o.id === timeframe.presetId);
        return `${option?.label ?? "Q"} ${year}`;
      }

      if (timeframe.presetId === "fiscal_year") {
        const fyStart = getFiscalYearStartForDate(new Date(), fiscalYearConfig);
        const fyYear = fyStart.getFullYear() + 1;
        return `Fiscal year (FY${fyYear})`;
      }

      return optionOrder.find((option) => option.id === timeframe.presetId)?.label ?? "Time frame";
    }

    if (timeframe.mode === "last_n") return `Last ${timeframe.days} days`;

    if (timeframe.mode !== "custom") return "Custom range";

    const start = parseLocalDateInput(timeframe.start);
    const end = parseLocalDateInput(timeframe.end);
    if (start && end) {
      return `${formatDayLabel(start)}–${formatDayLabel(end)}`;
    }

    return "Custom range";
  }, [fiscalYearConfig, optionOrder, timeframe]);

  useEffect(() => {
    if (!isTimeframeMenuOpen) return;

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (timeframeWrapRef.current && !timeframeWrapRef.current.contains(target)) {
        setIsTimeframeMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [isTimeframeMenuOpen]);

  useEffect(() => {
    if (!isTimeframeMenuOpen) return;

    if (timeframe.mode === "preset") {
      const now = new Date();
      const preset = presetRange(now, timeframe.presetId, fiscalYearConfig);

      setAbsoluteFromInput(formatDateInputValue(preset.startDay));
      setAbsoluteToInput(formatDateInputValue(preset.endDay));
    } else if (timeframe.mode === "last_n") {
      const today = startOfDay(new Date());
      const days = clampInt(timeframe.days, 1, 3650);
      const start = addDays(today, -(days - 1));
      setAbsoluteFromInput(formatDateInputValue(start));
      setAbsoluteToInput(formatDateInputValue(today));
    } else if (timeframe.mode === "custom") {
      setAbsoluteFromInput(timeframe.start);
      setAbsoluteToInput(timeframe.end);
    }

    setQuickRangeSearch("");

    const selectedButton = selectedPresetIndex >= 0 ? timeframeOptionRefs.current[selectedPresetIndex] : null;
    (selectedButton ?? timeframeOptionRefs.current[0])?.focus();
  }, [fiscalYearConfig, isTimeframeMenuOpen, selectedPresetIndex, timeframe]);

  const { data: sessions = EMPTY_SESSIONS, isFetched: sessionsFetched } = useQuery({
    queryKey: queryKeys.sessions.list(),
    queryFn: () => invoke<Session[]>("get_all_sessions"),
  });

  const { data: accountSummaries = EMPTY_ACCOUNT_SUMMARIES, isFetchedAfterMount: accountsFetchedAfterMount } = useQuery({
    queryKey: analyticsAccountsQueryKey,
    queryFn: () => invoke<AccountSummary[]>("get_all_accounts_with_stats"),
    enabled: !isWorkspaceConfigPending && activeVaultIds.length > 0,
    staleTime: 0,
    refetchOnMount: "always",
  });
  const accounts = useMemo(() => accountSummaries.map((summary) => summary.account), [accountSummaries]);
  // Require a fresh read on entry (including a different active-vault key),
  // then keep the graph mounted during sync refetches. Using isFetching here
  // repeatedly replaced the graph with a loader and shifted the scroll layout.
  const accountsFresh =
    (!isWorkspaceConfigPending && activeVaultIds.length === 0) ||
    accountsFetchedAfterMount;

  const [metricAnimationsEnabled, setMetricAnimationsEnabled] = useState(false);
  const metricAnimationsEnabledRef = useRef(false);

  const { rangeStartSeconds, rangeEndExclusiveSeconds, rangeStartDay, rangeEndDay, rangeDays } = useMemo(() => {
    const now = new Date();

    let startDay: Date;
    let endDay: Date;

    if (timeframe.mode === "preset") {
      const preset = presetRange(now, timeframe.presetId, fiscalYearConfig);
      startDay = startOfDay(preset.startDay);
      endDay = startOfDay(preset.endDay);
    } else if (timeframe.mode === "last_n") {
      const today = startOfDay(now);
      const days = clampInt(timeframe.days, 1, 3650);
      startDay = addDays(today, -(days - 1));
      endDay = today;
    } else if (timeframe.mode === "custom") {
      const parsedStart = parseLocalDateInput(timeframe.start);
      const parsedEnd = parseLocalDateInput(timeframe.end);
      const today = startOfDay(now);
      startDay = parsedStart ?? addDays(today, -13);
      endDay = parsedEnd ?? today;
      if (endDay.getTime() < startDay.getTime()) {
        const tmp = startDay;
        startDay = endDay;
        endDay = tmp;
      }
    } else {
      // Unreachable, but keeps exhaustive check if the union changes.
      startDay = startOfDay(now);
      endDay = startOfDay(now);
    }
    const days = Math.max(1, Math.round((endDay.getTime() - startDay.getTime()) / MS_PER_DAY) + 1);

    const startSeconds = Math.floor(startDay.getTime() / 1000);
    const endExclusiveSeconds = Math.floor(addDays(endDay, 1).getTime() / 1000);

    return {
      rangeStartSeconds: startSeconds,
      rangeEndExclusiveSeconds: endExclusiveSeconds,
      rangeStartDay: startDay,
      rangeEndDay: endDay,
      rangeDays: days,
    };
  }, [fiscalYearConfig, timeframe]);

  const sessionsInRange = useMemo(() => {
    return sessions.filter(
      (session) => session.created_at >= rangeStartSeconds && session.created_at < rangeEndExclusiveSeconds
    );
  }, [sessions, rangeEndExclusiveSeconds, rangeStartSeconds]);

  const accountsInRange = useMemo(() => {
    return accounts.filter(
      (account) =>
        (account.updated_at >= rangeStartSeconds && account.updated_at < rangeEndExclusiveSeconds) ||
        (account.created_at >= rangeStartSeconds && account.created_at < rangeEndExclusiveSeconds)
    );
  }, [accounts, rangeEndExclusiveSeconds, rangeStartSeconds]);

  const dailySeries = useMemo<DailySeriesPoint[]>(() => {
    const days: DailySeriesPoint[] = [];
    for (let i = 0; i < rangeDays; i += 1) {
      const date = addDays(rangeStartDay, i);
      days.push({ label: formatDayLabel(date), count: 0 });
    }
    const dayIndex = new Map<string, number>();
    days.forEach((day, index) => dayIndex.set(day.label, index));
    sessionsInRange.forEach((session) => {
      const date = new Date(session.created_at * 1000);
      const label = formatDayLabel(startOfDay(date));
      const index = dayIndex.get(label);
      if (index !== undefined) {
        days[index].count += 1;
      }
    });
    return days;
  }, [rangeDays, rangeStartDay, sessionsInRange]);

  const timeBucket = useMemo(() => chooseBucket(rangeDays), [rangeDays]);

  const sessionTimeSeries = useMemo<TimeBucketPoint[]>(() => {
    const buckets: Array<{ key: number; start: Date; endExclusive: Date; label: string; totalMinutes: number }> = [];

    const addBucket = (start: Date, endExclusive: Date) => {
      const startKey = start.getTime();
      buckets.push({
        key: startKey,
        start,
        endExclusive,
        label: bucketLabel(timeBucket, start),
        totalMinutes: 0,
      });
    };

    if (timeBucket === "day") {
      for (let i = 0; i < rangeDays; i += 1) {
        const start = addDays(rangeStartDay, i);
        addBucket(start, addDays(start, 1));
      }
    } else if (timeBucket === "week") {
      let cursor = startOfWeek(rangeStartDay);
      const endExclusive = addDays(rangeEndDay, 1);
      while (cursor.getTime() < endExclusive.getTime()) {
        const next = addDays(cursor, 7);
        addBucket(cursor, next);
        cursor = next;
      }
    } else if (timeBucket === "month") {
      let cursor = new Date(rangeStartDay.getFullYear(), rangeStartDay.getMonth(), 1);
      const endExclusive = addDays(rangeEndDay, 1);
      while (cursor.getTime() < endExclusive.getTime()) {
        const next = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
        addBucket(cursor, next);
        cursor = next;
      }
    } else {
      let cursor = startOfQuarter(rangeStartDay);
      const endExclusive = addDays(rangeEndDay, 1);
      while (cursor.getTime() < endExclusive.getTime()) {
        const next = new Date(cursor.getFullYear(), cursor.getMonth() + 3, 1);
        addBucket(cursor, next);
        cursor = next;
      }
    }

    const bucketIndex = new Map<number, number>();
    buckets.forEach((bucket, index) => bucketIndex.set(bucket.key, index));

    sessionsInRange.forEach((session) => {
      const created = new Date(session.created_at * 1000);
      const durationMinutes = session.total_duration ? Math.round(session.total_duration / 60) : 0;

      let start: Date;
      if (timeBucket === "day") {
        start = startOfDay(created);
      } else if (timeBucket === "week") {
        start = startOfWeek(created);
      } else if (timeBucket === "month") {
        start = new Date(created.getFullYear(), created.getMonth(), 1);
      } else {
        start = startOfQuarter(created);
      }

      const idx = bucketIndex.get(start.getTime());
      if (idx !== undefined) {
        buckets[idx].totalMinutes += durationMinutes;
      }
    });

    return buckets
      .filter((bucket) => bucket.endExclusive.getTime() > rangeStartDay.getTime() && bucket.start.getTime() <= rangeEndDay.getTime())
      .map((bucket) => ({ label: bucket.label, totalMinutes: bucket.totalMinutes }));
  }, [rangeDays, rangeEndDay, rangeStartDay, sessionsInRange, timeBucket]);

  const stageSeries = useMemo<StagePoint[]>(() => {
    const stageCounts = new Map<string, number>();
    stageOrder.forEach((stage) => stageCounts.set(stage, 0));
    accountsInRange.forEach((account) => {
      const stage = account.stage || "Unassigned";
      if (!stageCounts.has(stage)) {
        stageCounts.set(stage, 0);
      }
      stageCounts.set(stage, (stageCounts.get(stage) || 0) + 1);
    });
    return stageOrder.map((stage) => ({
      label: stage,
      count: stageCounts.get(stage) || 0,
    })).filter((stage) => stage.count > 0 || stage.label === "Unassigned");
  }, [accountsInRange, stageOrder]);

  const totalSessions = sessionsInRange.length;

  useEffect(() => {
    if (metricAnimationsEnabledRef.current) return;
    if (!sessionsFetched || !accountsFresh) return;

    const timer = window.setTimeout(() => {
      metricAnimationsEnabledRef.current = true;
      setMetricAnimationsEnabled(true);
    }, 0);

    return () => window.clearTimeout(timer);
  }, [accountsFresh, sessionsFetched]);

  const meetingEventsInRange = useMemo(() => {
    return sessionsInRange
      .map((session) => {
        const eventId = session.calendar_event_id?.trim();
        if (!eventId || !session.calendar_event_start) {
          return null;
        }

        const status = session.calendar_event_status?.trim().toLowerCase();
        if (
          status === "cancelled" ||
          status === "canceled" ||
          status === "deleted"
        ) {
          return null;
        }

        const startMs = new Date(session.calendar_event_start).getTime();
        const endMs = session.calendar_event_end
          ? new Date(session.calendar_event_end).getTime()
          : NaN;
        const startSeconds = Math.floor(startMs / 1000);
        if (!Number.isFinite(startSeconds)) {
          return null;
        }

        return {
          eventId,
          startSeconds,
          durationSeconds: Number.isFinite(endMs)
            ? Math.max(0, Math.floor((endMs - startMs) / 1000))
            : 0,
          meetingClass: normalizeSessionMeetingClass(session.meeting_class),
        };
      })
      .filter(
        (
          event,
        ): event is {
          eventId: string;
          startSeconds: number;
          durationSeconds: number;
          meetingClass: CalendarMeetingClass;
        } => Boolean(event),
      );
  }, [sessionsInRange]);

  const totalSessionsWithCalendarEvent = meetingEventsInRange.length;
  const totalSessionsWithInternalCalendarEvent = meetingEventsInRange.filter((meetingEvent) => meetingEvent.meetingClass === "internal").length;
  const totalSessionsWithPartnerCalendarEvent = meetingEventsInRange.filter((meetingEvent) => meetingEvent.meetingClass === "partner").length;
  const totalSessionsWithExternalCalendarEvent = meetingEventsInRange.filter((meetingEvent) => meetingEvent.meetingClass === "external").length;
  const totalCalendarEventDuration = meetingEventsInRange.reduce((sum, meetingEvent) => sum + (meetingEvent.durationSeconds || 0), 0);

  const weekdayMeetingSeries = useMemo(() => {
    const points = [
      { label: "Mon", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Tue", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Wed", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Thu", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Fri", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Sat", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
      { label: "Sun", internalCount: 0, partnerCount: 0, externalCount: 0, totalCount: 0 },
    ];

    meetingEventsInRange.forEach((meetingEvent) => {
      const created = new Date(meetingEvent.startSeconds * 1000);
      const mondayFirstIndex = (created.getDay() + 6) % 7;
      const point = points[mondayFirstIndex];

      if (meetingEvent.meetingClass === "external") {
        point.externalCount += 1;
      } else if (meetingEvent.meetingClass === "partner") {
        point.partnerCount += 1;
      } else {
        point.internalCount += 1;
      }
      point.totalCount += 1;
    });

    return points;
  }, [meetingEventsInRange]);

  const timeOfDayMeetingSeries = useMemo(() => {
    const formatHour = (hour: number): string => {
      const ampm = hour >= 12 ? "p" : "a";
      const hour12 = hour % 12 === 0 ? 12 : hour % 12;
      return `${hour12}${ampm}`;
    };

    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      label: formatHour(hour),
      displayLabel: hour % 3 === 0 ? formatHour(hour) : "",
      internalMinutes: 0,
      partnerMinutes: 0,
      externalMinutes: 0,
      totalMinutes: 0,
    }));

    const rangeStartMs = rangeStartSeconds * 1000;
    const rangeEndExclusiveMs = rangeEndExclusiveSeconds * 1000;

    meetingEventsInRange.forEach((meetingEvent) => {
      const durationSeconds = meetingEvent.durationSeconds || 0;
      if (durationSeconds <= 0) return;

      const eventStartMs = meetingEvent.startSeconds * 1000;
      const eventEndMs = eventStartMs + durationSeconds * 1000;
      let cursorMs = Math.max(eventStartMs, rangeStartMs);
      const endMs = Math.min(eventEndMs, rangeEndExclusiveMs);
      if (cursorMs >= endMs) return;

      while (cursorMs < endMs) {
        const cursorDate = new Date(cursorMs);
        const hourStartMs = new Date(
          cursorDate.getFullYear(),
          cursorDate.getMonth(),
          cursorDate.getDate(),
          cursorDate.getHours(),
          0,
          0,
          0,
        ).getTime();
        const nextHourMs = hourStartMs + 60 * 60 * 1000;
        const sliceEndMs = Math.min(endMs, nextHourMs);
        const sliceMinutes = (sliceEndMs - cursorMs) / 60000;
        const hour = cursorDate.getHours();
        const bucket = buckets[hour];

        if (meetingEvent.meetingClass === "external") {
          bucket.externalMinutes += sliceMinutes;
        } else if (meetingEvent.meetingClass === "partner") {
          bucket.partnerMinutes += sliceMinutes;
        } else {
          bucket.internalMinutes += sliceMinutes;
        }
        bucket.totalMinutes += sliceMinutes;

        cursorMs = sliceEndMs;
      }
    });

    return buckets;
  }, [meetingEventsInRange, rangeEndExclusiveSeconds, rangeStartSeconds]);

  const totalDuration = sessionsInRange.reduce((sum, session) => sum + (session.total_duration || 0), 0);
  const avgDuration = totalSessions > 0 ? Math.round(totalDuration / totalSessions) : 0;
  const accountById = useMemo(() => {
    const map = new Map<string, Account>();
    accounts.forEach((account) => map.set(String(account.id), account));
    return map;
  }, [accounts]);
  const accountSummaryById = useMemo(() => {
    const map = new Map<string, AccountSummary>();
    accountSummaries.forEach((summary) => map.set(String(summary.account.id), summary));
    return map;
  }, [accountSummaries]);

  const activeAccountCount = useMemo(() => {
    const activeIds = new Set<number | string>();

    sessionsInRange.forEach((session) => {
      if (!session.account_id) return;
      const account = accountById.get(String(session.account_id));
      if (!account) return;
      if (!isAccountActive(account)) return;
      activeIds.add(String(session.account_id));
    });

    return activeIds.size;
  }, [accountById, sessionsInRange]);

  const accountsManagedCount = accountsInRange.length;

  const closedWonRevenue = useMemo(() => {
    return accountsInRange
      .filter(isClosedWonAccount)
      .reduce((sum, account) => sum + (account.estimated_deal_size || 0), 0);
  }, [accountsInRange]);

  const totalPipelineValue = useMemo(() => {
    return accountsInRange
      .filter(isPipelineAccount)
      .reduce((sum, account) => sum + (account.estimated_deal_size || 0), 0);
  }, [accountsInRange]);

  const stageConfigs = useMemo(
    () => normalizeStageConfigs(workspaceConfig?.account_stages ?? null),
    [workspaceConfig?.account_stages]
  );

  const topActiveAccounts = useMemo<ActiveAccountRow[]>(() => {
    const accountStats = new Map<string, { sessionCount: number; meetingCount: number }>();

    sessionsInRange.forEach((session) => {
      if (!session.account_id) return;
      const accountId = String(session.account_id);
      const existing = accountStats.get(accountId);
      const meetingIncrement = session.calendar_event_id ? 1 : 0;
      if (existing) {
        existing.sessionCount += 1;
        existing.meetingCount += meetingIncrement;
      } else {
        accountStats.set(accountId, {
          sessionCount: 1,
          meetingCount: meetingIncrement,
        });
      }
    });

    const rows: ActiveAccountRow[] = [];
    accountStats.forEach((stats, accountId) => {
      const summary = accountSummaryById.get(accountId);
      const account = summary?.account ?? accountById.get(accountId);
      if (!account) return;
      if (!isAccountActive(account)) return;
      if (isClosedWonAccount(account)) return;
      const config = findStageConfig(stageConfigs, account.stage);
      rows.push({
        account,
        sessionCount: stats.sessionCount,
        meetingCount: stats.meetingCount,
        lastSessionAt: summary?.last_session_at ?? null,
        stageColor: config ? getStageHex(config) : "var(--text-tertiary)",
      });
    });

    rows.sort((a, b) => b.sessionCount - a.sessionCount || b.meetingCount - a.meetingCount);
    return rows.slice(0, 3);
  }, [accountById, accountSummaryById, sessionsInRange, stageConfigs]);

  const recentWins = useMemo<RecentWinRow[]>(() => {
    const wonAccounts = accountsInRange.filter(isClosedWonAccount);

    const accountSessionStats = new Map<number | string, { sessionCount: number; meetingCount: number }>();
    sessionsInRange.forEach((session) => {
      if (!session.account_id) return;
      const existing = accountSessionStats.get(session.account_id);
      const meetingIncrement = session.calendar_event_id ? 1 : 0;
      if (existing) {
        existing.sessionCount += 1;
        existing.meetingCount += meetingIncrement;
      } else {
        accountSessionStats.set(session.account_id, { sessionCount: 1, meetingCount: meetingIncrement });
      }
    });

    const rows: RecentWinRow[] = wonAccounts.map((account) => {
      const stats = accountSessionStats.get(account.id);
      const config = findStageConfig(stageConfigs, account.stage);
      return {
        account,
        sessionCount: stats?.sessionCount ?? 0,
        meetingCount: stats?.meetingCount ?? 0,
        closedAt: account.stage_entered_at ?? account.updated_at,
        stageColor: config ? getStageHex(config) : "#22c55e",
      };
    });

    rows.sort((a, b) => b.closedAt - a.closedAt);
    return rows.slice(0, 3);
  }, [accountsInRange, sessionsInRange, stageConfigs]);

  const dailyCounts = dailySeries.map((point) => point.count);
  const sessionTimeTotals = sessionTimeSeries.map((point) => point.totalMinutes);
  const totalMeetingMinutesInRange = timeOfDayMeetingSeries.reduce((sum, point) => sum + point.totalMinutes, 0);
  const totalMeetingEventsInRange = meetingEventsInRange.length;
  const hasValuableWeekdayChart = rangeDays >= 7 && totalMeetingEventsInRange >= 5;
  const hasValuableHourlyChart = totalMeetingEventsInRange >= 3 && totalMeetingMinutesInRange >= 90;
  const peakDaily = dailySeries.reduce((max, point) => (point.count > max.count ? point : max), dailySeries[0]);
  const peakWeekday = weekdayMeetingSeries.reduce(
    (max, point) => (point.totalCount > max.totalCount ? point : max),
    weekdayMeetingSeries[0]
  );
  const peakTimeOfDay = timeOfDayMeetingSeries.reduce(
    (max, point) => (point.totalMinutes > max.totalMinutes ? point : max),
    timeOfDayMeetingSeries[0]
  );
  const peakSessionTime = sessionTimeSeries.reduce(
    (max, point) => (point.totalMinutes > max.totalMinutes ? point : max),
    sessionTimeSeries[0]
  );
  const maxDailySessions = Math.max(...dailyCounts, 1);
  const maxWeekdayMeetings = Math.max(...weekdayMeetingSeries.map((point) => point.totalCount), 1);
  const scatterPlotPoints = useMemo<ScatterPlotPoint[]>(
    () =>
      dailySeries.map((point, index) => {
        const x =
          SCATTER_PADDING_X +
          (index / Math.max(dailySeries.length - 1, 1)) * (SCATTER_WIDTH - SCATTER_PADDING_X * 2);
        const y =
          SCATTER_HEIGHT -
          SCATTER_PADDING_Y -
          (point.count / maxDailySessions) * (SCATTER_HEIGHT - SCATTER_PADDING_Y * 2);
        return {
          ...point,
          x,
          y,
        };
      }),
    [dailySeries, maxDailySessions]
  );

  const scatterTrendPath = useMemo(() => {
    if (dailySeries.length < 2) return "";
    const n = dailySeries.length;
    const sumX = dailySeries.reduce((sum, _, index) => sum + index, 0);
    const sumY = dailySeries.reduce((sum, point) => sum + point.count, 0);
    const sumXY = dailySeries.reduce((sum, point, index) => sum + index * point.count, 0);
    const sumX2 = dailySeries.reduce((sum, _, index) => sum + index * index, 0);
    const denominator = n * sumX2 - sumX * sumX;
    const slope = denominator === 0 ? 0 : (n * sumXY - sumX * sumY) / denominator;
    const intercept = (sumY - slope * sumX) / n;

    const yStartCount = intercept;
    const yEndCount = slope * (n - 1) + intercept;

    const yStart =
      SCATTER_HEIGHT -
      SCATTER_PADDING_Y -
      (Math.max(yStartCount, 0) / maxDailySessions) * (SCATTER_HEIGHT - SCATTER_PADDING_Y * 2);
    const yEnd =
      SCATTER_HEIGHT -
      SCATTER_PADDING_Y -
      (Math.max(yEndCount, 0) / maxDailySessions) * (SCATTER_HEIGHT - SCATTER_PADDING_Y * 2);

    const xStart = SCATTER_PADDING_X;
    const xEnd = SCATTER_WIDTH - SCATTER_PADDING_X;

    return `M ${xStart.toFixed(2)} ${yStart.toFixed(2)} L ${xEnd.toFixed(2)} ${yEnd.toFixed(2)}`;
  }, [dailySeries, maxDailySessions]);

  const sessionFrequencyAnimationKey = useMemo(
    () => `${rangeDays > 7 ? "line" : "scatter"}:${dailySeries.map((point) => point.count).join(",")}`,
    [dailySeries, rangeDays]
  );

  const sessionFrequencyAnimation = useAnimateOnUpdate(sessionFrequencyAnimationKey);

  const sessionFrequencyLinePath = useMemo(() => {
    if (scatterPlotPoints.length < 2) return "";
    return scatterPlotPoints
      .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
      .join(" ");
  }, [scatterPlotPoints]);

  const sessionFrequencyUsesLineGraph = rangeDays > 7;

  useEffect(() => {
    if (sessionFrequencyUsesLineGraph) {
      setHoveredScatterPoint(null);
    }
  }, [sessionFrequencyUsesLineGraph]);

  const scatterTooltipStyle = useMemo(() => {
    if (!hoveredScatterPoint) return undefined;
    const xPercent = (hoveredScatterPoint.x / SCATTER_WIDTH) * 100;
    const yPercent = (hoveredScatterPoint.y / SCATTER_HEIGHT) * 100;
    return {
      left: `clamp(8px, calc(${xPercent}% - 53px), calc(100% - 114px))`,
      top: `clamp(8px, calc(${yPercent}% - 44px), calc(100% - 48px))`,
    };
  }, [hoveredScatterPoint]);

  const maxSessionTimeMinutes = Math.max(...sessionTimeTotals, 1);
  const maxStageCount = Math.max(...stageSeries.map((stage) => stage.count), 1);
  const maxTimeOfDayMinutes = Math.max(...timeOfDayMeetingSeries.map((point) => point.totalMinutes), 1);
  const accountCountLabel = accountsFresh
    ? `${accountsInRange.length} ${accountsInRange.length === 1 ? "account" : "accounts"}`
    : "Loading accounts";

  const axisLabels = useMemo(() => {
    if (dailySeries.length === 0) return [] as string[];
    const mid = Math.floor((dailySeries.length - 1) / 2);
    const indices = Array.from(new Set([0, mid, dailySeries.length - 1])).sort((a, b) => a - b);
    return indices.map((index) => dailySeries[index]?.label).filter((label): label is string => Boolean(label));
  }, [dailySeries]);

  const sessionTimeSubtitle = useMemo(() => {
    if (timeBucket === "day") return "Daily meeting minutes";
    if (timeBucket === "week") return "Weekly meeting minutes";
    if (timeBucket === "month") return "Monthly meeting minutes";
    return "Quarterly meeting minutes";
  }, [timeBucket]);

  return (
    <div className="user-analytics-dashboard">
      <div className="user-analytics-breadcrumb-bar">
        <div className="user-analytics-breadcrumb">
          <span className="user-analytics-breadcrumb__label">Analytics</span>
          <span className="user-analytics-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          <span className="breadcrumb-pill user-analytics-breadcrumb__pill">
            {totalSessions} {totalSessions === 1 ? "meeting" : "meetings"}
            <span className="user-analytics-breadcrumb__pill-sep" aria-hidden="true">•</span>
            {totalSessionsWithCalendarEvent} linked to calendar
            <span className="user-analytics-breadcrumb__pill-sep" aria-hidden="true">•</span>
            <span title="Accounts changed: accounts created or updated in the selected time range.">
              {accountCountLabel}
            </span>
          </span>
        </div>
        <HeaderActionRow className="user-analytics-breadcrumb__actions">
          <div className="user-analytics-range-wrap" ref={timeframeWrapRef}>
          <HeaderActionButton
            ref={timeframeButtonRef}
            label={selectedTimeframeLabel}
            icon={<LuCalendarRange />}
            iconOnly={false}
            selected={isTimeframeMenuOpen}
            onClick={() => setIsTimeframeMenuOpen((open) => !open)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setIsTimeframeMenuOpen((open) => !open);
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setIsTimeframeMenuOpen(true);
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setIsTimeframeMenuOpen(false);
              }
            }}
            aria-label="Analytics time frame"
            aria-haspopup="menu"
            aria-expanded={isTimeframeMenuOpen}
          />

          {isTimeframeMenuOpen && (
            <div
              className="user-analytics-timepicker-menu"
              role="dialog"
              aria-label="Time range"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setIsTimeframeMenuOpen(false);
                  timeframeButtonRef.current?.focus();
                  return;
                }
              }}
            >
              <div className="user-analytics-timepicker__grid user-analytics-timepicker__grid--unified" role="presentation">
                <div className="user-analytics-timepicker__col user-analytics-timepicker__col--left" role="presentation">
                  <div className="user-analytics-timepicker__title">Absolute time range</div>

                  <label className="user-analytics-timepicker__field">
                    <span className="user-analytics-timepicker__label">From</span>
                    <input
                      className="user-analytics-timepicker__input"
                      type="date"
                      value={absoluteFromInput}
                      onChange={(event) => setAbsoluteFromInput(event.target.value)}
                      max={absoluteToDate ? formatDateInputValue(absoluteToDate) : undefined}
                    />
                  </label>

                  <label className="user-analytics-timepicker__field">
                    <span className="user-analytics-timepicker__label">To</span>
                    <input
                      className="user-analytics-timepicker__input"
                      type="date"
                      value={absoluteToInput}
                      onChange={(event) => setAbsoluteToInput(event.target.value)}
                      min={absoluteFromDate ? formatDateInputValue(absoluteFromDate) : undefined}
                    />
                  </label>

                  <div className="user-analytics-timepicker__resolved" aria-live="polite">
                    Resolved: {formatDayLabel(rangeStartDay)}–{formatDayLabel(rangeEndDay)}
                  </div>

                  {!isAbsoluteRangeValid && absoluteFromDate && absoluteToDate && (
                    <div className="user-analytics-timepicker__error" role="alert">
                      End date must be on or after start date.
                    </div>
                  )}

                  <button
                    type="button"
                    className="user-analytics-timepicker__apply"
                    onClick={() => {
                      const start = parseLocalDateInput(absoluteFromInput);
                      const end = parseLocalDateInput(absoluteToInput);
                      if (!start || !end) return;

                      const startDay = startOfDay(start);
                      const endDay = startOfDay(end);
                      if (endDay.getTime() < startDay.getTime()) return;

                      const next: TimeframeSelection = {
                        mode: "custom",
                        start: formatDateInputValue(startDay),
                        end: formatDateInputValue(endDay),
                      };
                      setTimeframe(next);
                      setIsTimeframeMenuOpen(false);
                    }}
                    disabled={!isAbsoluteRangeValid}
                  >
                    Apply time range
                  </button>
                </div>

                <div className="user-analytics-timepicker__col user-analytics-timepicker__col--right" role="presentation">
                  <div className="user-analytics-timepicker__ranges-header">
                    <div className="user-analytics-timepicker__title">Quick ranges</div>
                    <input
                      className="user-analytics-timepicker__search"
                      type="text"
                      value={quickRangeSearch}
                      onChange={(event) => setQuickRangeSearch(event.target.value)}
                      placeholder="Search quick ranges"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onMouseDown={(event) => event.stopPropagation()}
                    />
                  </div>

                  <div className="user-analytics-timepicker__ranges" role="presentation">
                    {orderedQuickRanges.map((option) => {
                        const selected = timeframe.mode === "preset" && timeframe.presetId === option.id;
                        const year = new Date().getFullYear();
                        const fiscalStart = getFiscalYearStartForDate(new Date(), fiscalYearConfig);
                        const fiscalYear = fiscalStart.getFullYear() + 1;
                        const label =
                          option.id === "fiscal_year"
                            ? `Fiscal year (FY${fiscalYear})`
                            : option.id.startsWith("q")
                              ? fiscalYearConfig.enabled
                                ? `${option.label} FY${fiscalYear}`
                                : `${option.label} ${year}`
                              : option.label;

                        return (
                          <button
                            key={option.id}
                            type="button"
                            className={`user-analytics-range-option ${selected ? "is-selected" : ""}`}
                            onClick={() => {
                              const next: TimeframeSelection = { mode: "preset", presetId: option.id };
                              setTimeframe(next);
                              setIsTimeframeMenuOpen(false);

                              const signature = serializeTimeframe(next);
                              const entry: RecentTimeframeEntry = { id: `${Date.now()}::${signature}`, label, value: next };
                              const nextRecents = [entry, ...recentTimeframes.filter((e) => serializeTimeframe(e.value) !== signature)].slice(0, 6);
                              setRecentTimeframes(nextRecents);
                              safeWriteRecentTimeframes(nextRecents);
                            }}
                          >
                            <span className="user-analytics-range-option__label">{label}</span>
                            {selected && <CheckIcon width={16} height={16} className="user-analytics-range-option__check" />}
                          </button>
                        );
                      })}
                  </div>
                </div>
              </div>
            </div>
          )}
          </div>
        </HeaderActionRow>
      </div>

      <div className="user-analytics-content">
      <div className="user-analytics-metrics">
        <div className="user-analytics-metric">
          <div className="metric-label">Total Meetings</div>
          <div className="metric-value"><AnimatedMetric value={totalSessions} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">
            Linked to Calendar
            <Tooltip content="Meetings from the total that are linked to a calendar event. Cancelled or deleted calendar events are excluded." position="bottom">
              <span className="metric-info-dot" aria-label="Linked to calendar definition"><InfoCircleIcon width={12} height={12} /></span>
            </Tooltip>
          </div>
          <div className="metric-value"><AnimatedMetric value={totalSessionsWithCalendarEvent} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Internal Meetings</div>
          <div className="metric-value"><AnimatedMetric value={totalSessionsWithInternalCalendarEvent} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Partner Meetings</div>
          <div className="metric-value"><AnimatedMetric value={totalSessionsWithPartnerCalendarEvent} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">External Meetings</div>
          <div className="metric-value"><AnimatedMetric value={totalSessionsWithExternalCalendarEvent} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Total Recording Time</div>
          <div className="metric-value"><AnimatedMetric value={totalDuration} formatter={formatDuration} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Total Meeting Time</div>
          <div className="metric-value"><AnimatedMetric value={totalCalendarEventDuration} formatter={formatDuration} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Avg Meeting</div>
          <div className="metric-value"><AnimatedMetric value={avgDuration} formatter={formatDuration} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">
            Active Accounts
            <Tooltip content="Unique meeting-linked accounts in the selected time range, excluding Closed Lost and disqualified accounts." position="bottom">
              <span className="metric-info-dot" aria-label="Active accounts definition"><InfoCircleIcon width={12} height={12} /></span>
            </Tooltip>
          </div>
          <div className="metric-value"><AnimatedMetric value={activeAccountCount} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">
            Accounts Managed
            <Tooltip content="Total accounts created or updated in the selected time range." position="bottom">
              <span className="metric-info-dot" aria-label="Accounts managed definition"><InfoCircleIcon width={12} height={12} /></span>
            </Tooltip>
          </div>
          <div className="metric-value"><AnimatedMetric value={accountsManagedCount} enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">
            Closed Won Revenue
            <Tooltip content="Sum of estimated deal sizes for Closed Won accounts in the selected time range." position="bottom">
              <span className="metric-info-dot" aria-label="Closed Won revenue definition"><InfoCircleIcon width={12} height={12} /></span>
            </Tooltip>
          </div>
          <div className="metric-value"><AnimatedMetric value={closedWonRevenue} formatter={formatCurrency} fallback="—" enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">
            Pipeline Value
            <Tooltip content="Sum of estimated deal sizes for accounts in Discovery, Demo, POC, Negotiation, or Stalled stages in the selected time range." position="bottom">
              <span className="metric-info-dot" aria-label="Pipeline value definition"><InfoCircleIcon width={12} height={12} /></span>
            </Tooltip>
          </div>
          <div className="metric-value"><AnimatedMetric value={totalPipelineValue} formatter={formatCurrency} fallback="—" enableAnimation={metricAnimationsEnabled} /></div>
        </div>
        <div className="user-analytics-metric">
          <div className="metric-label">Most active day</div>
          <div className="metric-value">{peakDaily?.label ?? "-"}</div>
          <div className="metric-detail"><AnimatedMetric value={peakDaily?.count ?? 0} enableAnimation={metricAnimationsEnabled} /> meetings</div>
        </div>
      </div>

      <div className="user-analytics-section">
        <div className="user-analytics-section-header">
          <div className="user-analytics-section-title">Over time</div>
        </div>

        <div className="user-analytics-grid">
        <section className="chart-card">
          <div className="chart-header">
            <div>
              <div className="chart-title">Meeting frequency</div>
              <div className="chart-subtitle">
                Daily meetings ({rangeDays}-day {sessionFrequencyUsesLineGraph ? "line" : "scatter"})
              </div>
            </div>
            <div className="chart-highlight">Peak {peakDaily?.label ?? "-"}</div>
          </div>
          <div className="chart-body chart-body--scatter">
            <div
              className={`scatter-chart-wrap ${sessionFrequencyAnimation.shouldAnimate ? "chart-animate chart-animate--scatter" : ""}`.trim()}
            >
              <svg
                viewBox={`0 0 ${SCATTER_WIDTH} ${SCATTER_HEIGHT}`}
                className="scatter-chart"
                role="img"
                aria-label={
                  sessionFrequencyUsesLineGraph
                    ? "Daily meeting frequency line chart"
                    : "Daily meeting frequency scatter plot"
                }
                onMouseLeave={() => setHoveredScatterPoint(null)}
              >
                <line
                  x1={SCATTER_PADDING_X}
                  y1={SCATTER_HEIGHT - SCATTER_PADDING_Y}
                  x2={SCATTER_WIDTH - SCATTER_PADDING_X}
                  y2={SCATTER_HEIGHT - SCATTER_PADDING_Y}
                  className="scatter-chart__baseline"
                />
                {sessionFrequencyUsesLineGraph
                  ? sessionFrequencyLinePath && <path d={sessionFrequencyLinePath} className="scatter-chart__series" />
                  : scatterTrendPath && <path d={scatterTrendPath} className="scatter-chart__trend" />}
                {!sessionFrequencyUsesLineGraph &&
                  scatterPlotPoints.map((point) => (
                    <g key={point.label} onMouseEnter={() => setHoveredScatterPoint(point)}>
                      <circle cx={point.x} cy={point.y} r={10} className="scatter-chart__hit" />
                      <circle
                        cx={point.x}
                        cy={point.y}
                        r={4}
                        className={`scatter-chart__dot ${hoveredScatterPoint?.label === point.label ? "is-hovered" : ""}`}
                      >
                        <title>{`${point.label}: ${point.count} meeting${point.count === 1 ? "" : "s"}`}</title>
                      </circle>
                    </g>
                  ))}
              </svg>
              {!sessionFrequencyUsesLineGraph && hoveredScatterPoint && (
                <div className="scatter-tooltip" aria-live="polite" style={scatterTooltipStyle}>
                  <div className="scatter-tooltip__label">{hoveredScatterPoint.label}</div>
                  <div className="scatter-tooltip__value">
                    {hoveredScatterPoint.count} session{hoveredScatterPoint.count === 1 ? "" : "s"}
                  </div>
                </div>
              )}
            </div>
            <div className="chart-axis">
              {axisLabels.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
          </div>
        </section>

        <section className="chart-card">
          <div className="chart-header">
            <div>
              <div className="chart-title">Meeting time</div>
              <div className="chart-subtitle">{sessionTimeSubtitle}</div>
            </div>
            <div className="chart-highlight">Peak {peakSessionTime?.label ?? "-"}</div>
          </div>
          <div className="chart-body chart-body--bars">
            <div
              className="bar-chart"
              style={{ gridTemplateColumns: `repeat(${sessionTimeSeries.length}, minmax(0, 1fr))` }}
            >
              {sessionTimeSeries.map((point) => (
                <div key={point.label} className="bar-chart__column">
                  <div className="bar-chart__plot">
                    <div
                      className="bar-chart__bar"
                      style={{ height: `${(point.totalMinutes / maxSessionTimeMinutes) * 100}%` }}
                      title={`${point.totalMinutes} minutes`}
                    />
                  </div>
                  <span className="bar-chart__label">{point.label}</span>
                </div>
              ))}
            </div>
          </div>
        </section>

        </div>
      </div>

      <div className="user-analytics-section">
        <div className="user-analytics-section-header">
          <div className="user-analytics-section-title">Breakdowns</div>
        </div>

        <div className="user-analytics-grid">

        <section className="chart-card">
          <div className="chart-header">
            <div>
              <div className="chart-title">Meetings by weekday</div>
              <div className="chart-subtitle">Unique meetings by weekday in selected range</div>
            </div>
            <div className="chart-highlight">{hasValuableWeekdayChart ? `Peak ${peakWeekday?.label ?? "—"}` : "Not enough data"}</div>
          </div>
          <div className="chart-body chart-body--bars">
            {hasValuableWeekdayChart ? (
              <>
                <div className="bar-segment-legend" aria-hidden="true">
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--internal" />
                    Internal
                  </span>
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--partner" />
                    Partner
                  </span>
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--external" />
                    External
                  </span>
                </div>
                <div
                  className="bar-chart"
                  role="img"
                  aria-label="Meetings by weekday segmented bar chart"
                  style={{ gridTemplateColumns: "repeat(5, minmax(0, 1fr)) repeat(2, minmax(0, 0.5fr))" }}
                >
                  {weekdayMeetingSeries.map((point) => (
                    <div key={point.label} className="bar-chart__column">
                      <div className="bar-chart__plot">
                        <div
                          className="bar-chart__bar bar-chart__bar--segmented"
                          style={{ height: `${(point.totalCount / maxWeekdayMeetings) * 100}%` }}
                          title={`${point.label}: ${point.totalCount} meetings (${point.internalCount} internal, ${point.partnerCount} partner, ${point.externalCount} external)`}
                        >
                          <div
                            className="bar-chart__segment bar-chart__segment--internal"
                            style={{ height: `${point.totalCount > 0 ? (point.internalCount / point.totalCount) * 100 : 0}%` }}
                          />
                          <div
                            className="bar-chart__segment bar-chart__segment--partner"
                            style={{ height: `${point.totalCount > 0 ? (point.partnerCount / point.totalCount) * 100 : 0}%` }}
                          />
                          <div
                            className="bar-chart__segment bar-chart__segment--external"
                            style={{ height: `${point.totalCount > 0 ? (point.externalCount / point.totalCount) * 100 : 0}%` }}
                          />
                        </div>
                      </div>
                      <span className="bar-chart__label">{point.label}</span>
                      <span className="bar-chart__value">{point.totalCount}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="chart-empty-state" role="note">
                Need at least 7 days and 5 meetings in this window.
              </div>
            )}
          </div>
        </section>

        <section className="chart-card">
          <div className="chart-header">
            <div>
              <div className="chart-title">Meeting minutes by hour</div>
              <div className="chart-subtitle">Meeting minutes in local time (60-min bins)</div>
            </div>
            <div className="chart-highlight">{hasValuableHourlyChart ? `Peak ${peakTimeOfDay?.label ?? "—"}` : "Not enough data"}</div>
          </div>
          <div className="chart-body chart-body--bars">
            {hasValuableHourlyChart ? (
              <>
                <div className="bar-segment-legend" aria-hidden="true">
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--internal" />
                    Internal mins
                  </span>
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--partner" />
                    Partner mins
                  </span>
                  <span className="bar-segment-legend__item">
                    <span className="bar-segment-legend__swatch bar-segment-legend__swatch--external" />
                    External mins
                  </span>
                </div>
                <div
                  className="bar-chart bar-chart--hourly"
                  style={{ gridTemplateColumns: `repeat(${timeOfDayMeetingSeries.length}, minmax(0, 1fr))` }}
                >
                  {timeOfDayMeetingSeries.map((point) => (
                    <div key={`hour-${point.hour}`} className="bar-chart__column">
                      <div className="bar-chart__plot">
                        <div
                          className="bar-chart__bar bar-chart__bar--segmented"
                          style={{ height: `${(point.totalMinutes / maxTimeOfDayMinutes) * 100}%` }}
                          title={`${point.label}: ${Math.round(point.totalMinutes)} minutes (${Math.round(point.internalMinutes)} internal, ${Math.round(point.partnerMinutes)} partner, ${Math.round(point.externalMinutes)} external)`}
                        >
                          <div
                            className="bar-chart__segment bar-chart__segment--internal"
                            style={{ height: `${point.totalMinutes > 0 ? (point.internalMinutes / point.totalMinutes) * 100 : 0}%` }}
                          />
                          <div
                            className="bar-chart__segment bar-chart__segment--partner"
                            style={{ height: `${point.totalMinutes > 0 ? (point.partnerMinutes / point.totalMinutes) * 100 : 0}%` }}
                          />
                          <div
                            className="bar-chart__segment bar-chart__segment--external"
                            style={{ height: `${point.totalMinutes > 0 ? (point.externalMinutes / point.totalMinutes) * 100 : 0}%` }}
                          />
                        </div>
                      </div>
                      <span className="bar-chart__label">{point.displayLabel}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="chart-empty-state" role="note">
                Need at least 3 meetings and 90 minutes in this window.
              </div>
            )}
          </div>
        </section>

        <section className="chart-card">
          <div className="chart-header">
            <div>
              <div className="chart-title">Account stages</div>
              <div className="chart-subtitle">Pipeline mix for accounts changed in selected range</div>
            </div>
            <div
              className="chart-highlight"
              title="Accounts changed: accounts created or updated in the selected time range."
            >
              {accountCountLabel}
            </div>
          </div>
          <div className="chart-body chart-body--stack">
            {accountsFresh ? (
              <div
                className="stack-chart"
              >
                {stageSeries.map((stage) => (
                  <div key={stage.label} className="stack-chart__row">
                    <div className="stack-chart__label">{stage.label}</div>
                    <div className="stack-chart__track">
                      <div
                        className="stack-chart__fill"
                        style={{ width: `${(stage.count / maxStageCount) * 100}%` }}
                      />
                    </div>
                    <div className="stack-chart__value">{stage.count}</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="chart-empty-state" role="status">
                Loading account stages...
              </div>
            )}
          </div>
        </section>

        </div>
      </div>

      {topActiveAccounts.length > 0 && (
      <div className="user-analytics-section">
        <div className="user-analytics-section-header">
          <div className="user-analytics-section-title">Top Active Accounts</div>
        </div>
        <div className="acct-cards-row user-analytics-account-cards-row">
          {topActiveAccounts.map((row) => (
            <div
              key={row.account.id}
              className={onSelectAccount ? "acct-card acct-card--clickable" : "acct-card"}
              onClick={onSelectAccount ? () => onSelectAccount(row.account.id) : undefined}
              role={onSelectAccount ? "button" : undefined}
              tabIndex={onSelectAccount ? 0 : undefined}
              onKeyDown={onSelectAccount
                ? (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectAccount(row.account.id);
                    }
                  }
                : undefined}
            >
              <div className="acct-card__header">
                <AccountCardLogo name={row.account.name} domain={row.account.domain} size={36} />
                <div className="acct-card__identity">
                  <div className="acct-card__name">{row.account.name}</div>
                  {row.account.domain && (
                    <div className="acct-card__domain">{getPrimaryAccountDomain(row.account.domain)}</div>
                  )}
                </div>
              </div>
              <div className="acct-card__stage-row">
                <span className="acct-card__stage-dot" style={{ background: row.stageColor }} />
                <span className="acct-card__stage-label">{row.account.stage || "Unassigned"}</span>
                {row.account.estimated_deal_size != null && row.account.estimated_deal_size > 0 && (
                  <span className="acct-card__deal">{formatCurrency(row.account.estimated_deal_size)}</span>
                )}
              </div>
              <div className="acct-card__stats">
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{row.sessionCount}</span>
                  <span className="acct-card__stat-label">{row.sessionCount === 1 ? "meeting" : "meetings"}</span>
                </div>
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{row.meetingCount}</span>
                  <span className="acct-card__stat-label">{row.meetingCount === 1 ? "meeting" : "meetings"}</span>
                </div>
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{formatLastTouch(row.lastSessionAt)}</span>
                  <span className="acct-card__stat-label">last touch</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      )}

      {recentWins.length > 0 && (
      <div className="user-analytics-section">
        <div className="user-analytics-section-header">
          <div className="user-analytics-section-title">Recent Wins</div>
        </div>
        <div className="acct-cards-row user-analytics-account-cards-row">
          {recentWins.map((row) => (
            <div
              key={row.account.id}
              className={onSelectAccount ? "acct-card acct-card--won acct-card--clickable" : "acct-card acct-card--won"}
              onClick={onSelectAccount ? () => onSelectAccount(row.account.id) : undefined}
              role={onSelectAccount ? "button" : undefined}
              tabIndex={onSelectAccount ? 0 : undefined}
              onKeyDown={onSelectAccount
                ? (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectAccount(row.account.id);
                    }
                  }
                : undefined}
            >
              <div className="acct-card__header">
                <AccountCardLogo name={row.account.name} domain={row.account.domain} size={36} />
                <div className="acct-card__identity">
                  <div className="acct-card__name">{row.account.name}</div>
                  {row.account.domain && (
                    <div className="acct-card__domain">{getPrimaryAccountDomain(row.account.domain)}</div>
                  )}
                </div>
              </div>
              <div className="acct-card__stage-row">
                <span className="acct-card__stage-dot" style={{ background: row.stageColor }} />
                <span className="acct-card__stage-label">Closed Won</span>
                {row.account.estimated_deal_size != null && row.account.estimated_deal_size > 0 && (
                  <span className="acct-card__deal">{formatCurrency(row.account.estimated_deal_size)}</span>
                )}
              </div>
              <div className="acct-card__stats">
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{row.sessionCount}</span>
                  <span className="acct-card__stat-label">{row.sessionCount === 1 ? "meeting" : "meetings"}</span>
                </div>
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{row.meetingCount}</span>
                  <span className="acct-card__stat-label">{row.meetingCount === 1 ? "meeting" : "meetings"}</span>
                </div>
                <div className="acct-card__stat">
                  <span className="acct-card__stat-value">{formatRelativeDay(row.closedAt)}</span>
                  <span className="acct-card__stat-label">closed</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      )}

      </div>
    </div>
  );
}
