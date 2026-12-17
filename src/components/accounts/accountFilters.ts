import type { AccountPriority, AccountStage } from "../../types";
import { ACCOUNT_PRIORITIES } from "../../types";

export type AccountScope = "mine" | "all";
export type AccountViewMode = "grid" | "list" | "pipeline";
export type FilterCategory =
  | "scope"
  | "status"
  | "stage"
  | "priority"
  | "deal-value"
  | "has-property"
  | "assignee";
export type StatusFilter = "active" | "cold";
export type HasPropertyFilter =
  | "has-domain"
  | "has-industry"
  | "has-next-meeting-booked";
export type StageFilter = AccountStage | typeof NO_STAGE;
export type DealValueRange = (typeof ALL_DEAL_RANGES)[number];
export type PriorityFilter = AccountPriority | typeof NO_PRIORITY;

export interface AccountFiltersSnapshot {
  status: StatusFilter[];
  stage: StageFilter[];
  priority: PriorityFilter[];
  dealValue: DealValueRange[];
  property: HasPropertyFilter[];
  assignee: string[];
}

export type PropertyFilterOption = {
  value: HasPropertyFilter;
  label: string;
  shortLabel: string;
};

export const ACCOUNT_VIEW_MODE_OPTIONS: AccountViewMode[] = ["grid", "list", "pipeline"];
export const STATUS_FILTER_OPTIONS: StatusFilter[] = ["active", "cold"];
export const NO_STAGE = "No Stage";
export const ALL_DEAL_RANGES = [
  "No Value",
  "$0-$10k",
  "$10k-$50k",
  "$50k-$100k",
  "$100k+",
] as const;
export const NO_PRIORITY = "No Priority";
export const PRIORITY_FILTER_OPTIONS: PriorityFilter[] = [NO_PRIORITY, ...ACCOUNT_PRIORITIES];
export const PROPERTY_FILTER_OPTIONS: PropertyFilterOption[] = [
  { value: "has-domain", label: "Has Domain", shortLabel: "Domain" },
  { value: "has-industry", label: "Has Industry", shortLabel: "Industry" },
  {
    value: "has-next-meeting-booked",
    label: "Has Next Meeting Booked",
    shortLabel: "Next Meeting Booked",
  },
];

export const isAccountViewMode = (value: unknown): value is AccountViewMode =>
  typeof value === "string" && ACCOUNT_VIEW_MODE_OPTIONS.includes(value as AccountViewMode);

export const isAccountScope = (value: unknown): value is AccountScope =>
  value === "mine" || value === "all";

export const isStatusFilter = (value: unknown): value is StatusFilter =>
  typeof value === "string" && STATUS_FILTER_OPTIONS.includes(value as StatusFilter);

export const isPriorityFilter = (value: unknown): value is PriorityFilter =>
  typeof value === "string" && PRIORITY_FILTER_OPTIONS.includes(value as PriorityFilter);

export const isDealValueRange = (value: unknown): value is DealValueRange =>
  typeof value === "string" && ALL_DEAL_RANGES.includes(value as DealValueRange);

export const isHasPropertyFilter = (value: unknown): value is HasPropertyFilter =>
  typeof value === "string" &&
  PROPERTY_FILTER_OPTIONS.some((option) => option.value === value);

export const isStageFilter = (value: unknown): value is StageFilter =>
  typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120;
