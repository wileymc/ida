import { parseAccountDomains } from "../utils/accountDomains";
import type { Account, AccountSummary, EntityId, StageConfig } from "../types";

export type ProspectStatus =
  "New" | "Researching" | "Ready" | "Contacted" | "Disqualified";

export type ProspectEnrichmentStatus =
  "Not started" | "In progress" | "Complete" | "Needs review";

export interface AccountCustomProperty {
  id: string;
  key: string;
  value: string;
  type?: ProspectAttributeDisplayType;
}

export type ProspectAttributeDisplayType =
  | "boolean"
  | "currency"
  | "date"
  | "list"
  | "number"
  | "percentage"
  | "text"
  | "url";

export const PROSPECT_ATTRIBUTE_DISPLAY_TYPES = [
  "text",
  "number",
  "currency",
  "percentage",
  "date",
  "boolean",
  "url",
  "list",
] as const satisfies readonly ProspectAttributeDisplayType[];

function isProspectAttributeDisplayType(
  value: unknown,
): value is ProspectAttributeDisplayType {
  return PROSPECT_ATTRIBUTE_DISPLAY_TYPES.includes(
    value as ProspectAttributeDisplayType,
  );
}

export const PROSPECT_PROPERTY_KEYS = {
  lifecycle: "Lifecycle",
  tracking: "Prospect tracking",
  status: "Prospect status",
  source: "Lead source",
  score: "ICP score",
  enrichment: "Enrichment status",
  lastResearched: "Last researched",
  discoveryReason: "Research rationale",
  researchSources: "Research sources",
  researchPrompt: "Research prompt",
  convertedAt: "Converted at",
  disqualifiedAt: "Disqualified at",
} as const;

export const PROSPECT_SYSTEM_PROPERTY_KEYS = new Set<string>(
  Object.values(PROSPECT_PROPERTY_KEYS),
);

export const PROSPECT_STATUSES: readonly ProspectStatus[] = [
  "New",
  "Researching",
  "Ready",
  "Contacted",
  "Disqualified",
];

export const PROSPECT_STATUS_CONFIGS: StageConfig[] = [
  { name: "New", color: "gray", icon: "plusCircle" },
  { name: "Researching", color: "blue", icon: "search" },
  { name: "Ready", color: "green", icon: "checkCircle" },
  { name: "Contacted", color: "purple", icon: "messageCircle" },
  { name: "Disqualified", color: "deep-orange", icon: "disqualified" },
];

export const PROSPECT_ENRICHMENT_STATUSES: readonly ProspectEnrichmentStatus[] =
  ["Not started", "In progress", "Complete", "Needs review"];

/**
 * Canonical prospect industries. Keep this intentionally broad: it is more
 * useful for filtering and reporting than a long list of near-duplicates.
 */
export const PROSPECT_INDUSTRIES = [
  "Advertising & Marketing",
  "Agriculture",
  "Automotive",
  "Biotechnology & Pharmaceuticals",
  "Business Services",
  "Construction",
  "Consumer Goods",
  "Education",
  "Energy & Utilities",
  "Entertainment",
  "Financial Services",
  "Food & Beverage",
  "Government",
  "Healthcare",
  "Hospitality & Travel",
  "Insurance",
  "Legal",
  "Manufacturing",
  "Media & Publishing",
  "Nonprofit",
  "Professional Services",
  "Real Estate",
  "Retail & E-commerce",
  "Software",
  "Telecommunications",
  "Transportation & Logistics",
] as const;

export type ProspectIndustry = (typeof PROSPECT_INDUSTRIES)[number];

const normalizeIndustryKey = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const PROSPECT_INDUSTRY_BY_KEY = new Map<string, ProspectIndustry>(
  PROSPECT_INDUSTRIES.map((industry) => [
    normalizeIndustryKey(industry),
    industry,
  ]),
);

const PROSPECT_INDUSTRY_ALIASES: Record<string, ProspectIndustry> = {
  adtech: "Advertising & Marketing",
  advertising: "Advertising & Marketing",
  marketing: "Advertising & Marketing",
  biotech: "Biotechnology & Pharmaceuticals",
  pharmaceuticals: "Biotechnology & Pharmaceuticals",
  consulting: "Professional Services",
  ecommerce: "Retail & E-commerce",
  education: "Education",
  edtech: "Education",
  energy: "Energy & Utilities",
  fintech: "Financial Services",
  banking: "Financial Services",
  finance: "Financial Services",
  food: "Food & Beverage",
  government: "Government",
  healthtech: "Healthcare",
  hospitals: "Healthcare",
  hospitality: "Hospitality & Travel",
  hotels: "Hospitality & Travel",
  informationtechnology: "Software",
  it: "Software",
  logistics: "Transportation & Logistics",
  media: "Media & Publishing",
  mediaandnews: "Media & Publishing",
  news: "Media & Publishing",
  publishing: "Media & Publishing",
  nonprofit: "Nonprofit",
  proptech: "Real Estate",
  realestate: "Real Estate",
  retail: "Retail & E-commerce",
  saas: "Software",
  softwareandtechnology: "Software",
  technology: "Software",
  telecom: "Telecommunications",
  telecommunications: "Telecommunications",
  transportation: "Transportation & Logistics",
  travel: "Hospitality & Travel",
  utilities: "Energy & Utilities",
};

/** Returns a canonical industry, or null when the value is not recognized. */
export function normalizeProspectIndustry(
  value: string | null | undefined,
): ProspectIndustry | null {
  if (!value?.trim()) return null;
  const key = normalizeIndustryKey(value);
  const compactKey = key.replace(/\s+/g, "");
  return (
    PROSPECT_INDUSTRY_BY_KEY.get(key) ??
    PROSPECT_INDUSTRY_ALIASES[compactKey] ??
    null
  );
}

/** Whether the focused AI enhancement can improve this prospect. */
export function prospectNeedsAiEnhancement(
  account: Pick<Account, "domain" | "industry">,
): boolean {
  const industry = account.industry?.trim() ?? "";
  const canonicalIndustry = normalizeProspectIndustry(industry);
  return (
    !account.domain?.trim() ||
    !industry ||
    !canonicalIndustry ||
    industry !== canonicalIndustry
  );
}

const normalizeKey = (value: string): string => value.trim().toLowerCase();

const BOOLEAN_VALUES = new Map<string, boolean>([
  ["true", true],
  ["yes", true],
  ["y", true],
  ["1", true],
  ["false", false],
  ["no", false],
  ["n", false],
  ["0", false],
]);

const LIST_KEY_PATTERN =
  /(?:^|\b)(?:tags?|keywords?|categories|segments|technologies|tech stack|tools|products|locations|regions|channels|interests|competitors)(?:\b|$)/i;
const URL_KEY_PATTERN =
  /(?:^|\b)(?:url|uri|website|homepage|profile|link)(?:\b|$)/i;
const DATE_KEY_PATTERN =
  /(?:^|\b)(?:date|time|created|updated|founded|founded at|last|next)(?:\b|$)/i;
const CURRENCY_KEY_PATTERN =
  /(?:^|\b)(?:arr|mrr|revenue|amount|price|cost|funding|budget|valuation|deal value)(?:\b|$)/i;
const PERCENTAGE_KEY_PATTERN =
  /(?:^|\b)(?:percent|percentage|rate|ratio|conversion)(?:\b|$)/i;
const DATE_VALUE_PATTERN =
  /^(?:\d{4}-\d{1,2}-\d{1,2}(?:[T\s].*)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})$/;
const URL_VALUE_PATTERN = /^(?:https?:\/\/|www\.)[^\s]+$/i;
const NUMBER_VALUE_PATTERN =
  /^[+-]?(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/;
const CURRENCY_VALUE_PATTERN =
  /^(?:[$€£¥]\s*)?[+-]?(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)(?:\s*(?:usd|eur|gbp|jpy))?$/i;

export function parseProspectBoolean(value: string): boolean | null {
  return BOOLEAN_VALUES.get(value.trim().toLowerCase()) ?? null;
}

export function splitProspectListValue(value: string, key = ""): string[] {
  const separator = LIST_KEY_PATTERN.test(key) ? /[;,|\n]+/ : /[;|\n]+/;
  return value
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

function numericValue(value: string): number | null {
  const normalized = value
    .trim()
    .replace(/[$€£¥,%]/g, "")
    .replace(/\s*(?:usd|eur|gbp|jpy)$/i, "")
    .replace(/,/g, "")
    .trim();
  if (!normalized || !NUMBER_VALUE_PATTERN.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function inferProspectAttributeDisplayType(
  key: string,
  rawValues: readonly string[],
): ProspectAttributeDisplayType {
  const values = rawValues
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 50);
  if (!values.length) return "text";

  if (values.every((value) => parseProspectBoolean(value) !== null)) {
    return "boolean";
  }

  const valuesAreNumeric = values.every(
    (value) => numericValue(value) !== null,
  );
  if (
    values.every((value) => /%$/.test(value)) ||
    (PERCENTAGE_KEY_PATTERN.test(key) && valuesAreNumeric)
  ) {
    return "percentage";
  }

  if (
    values.every((value) => CURRENCY_VALUE_PATTERN.test(value)) &&
    (CURRENCY_KEY_PATTERN.test(key) ||
      values.some((value) => /^[$€£¥]/.test(value)))
  ) {
    return "currency";
  }

  if (valuesAreNumeric) return "number";

  if (
    values.every((value) => URL_VALUE_PATTERN.test(value)) ||
    (URL_KEY_PATTERN.test(key) &&
      values.every((value) =>
        /^(?:https?:\/\/|www\.)?[^\s.]+\.[^\s]+$/i.test(value),
      ))
  ) {
    return "url";
  }

  const valuesLookLikeDates = values.every(
    (value) =>
      DATE_VALUE_PATTERN.test(value) && !Number.isNaN(Date.parse(value)),
  );
  if (
    valuesLookLikeDates ||
    (DATE_KEY_PATTERN.test(key) && valuesLookLikeDates)
  ) {
    return "date";
  }

  const listItems = values.map((value) => splitProspectListValue(value, key));
  const hasDelimitedValue = listItems.some((items) => items.length > 1);
  const reasonableListItems = listItems.every(
    (items) => items.length <= 12 && items.every((item) => item.length <= 40),
  );
  const hasStrongDelimiter = values.some((value) => /[;|\n]/.test(value));
  if (
    hasDelimitedValue &&
    reasonableListItems &&
    (hasStrongDelimiter || LIST_KEY_PATTERN.test(key))
  ) {
    return "list";
  }

  return "text";
}

export function createProspectPropertyId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `prospect-property-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function parseAccountCustomProperties(
  value: string | null | undefined,
): AccountCustomProperty[] {
  if (!value?.trim()) return [];

  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((entry, index) => {
          const record =
            entry && typeof entry === "object"
              ? (entry as Record<string, unknown>)
              : {};
          return {
            id:
              typeof record.id === "string" && record.id.trim()
                ? record.id.trim()
                : `property-${index}`,
            key: typeof record.key === "string" ? record.key.trim() : "",
            value:
              record.value === null || record.value === undefined
                ? ""
                : String(record.value).trim(),
            ...(isProspectAttributeDisplayType(record.type)
              ? { type: record.type }
              : {}),
          };
        })
        .filter((property) => property.key || property.value);
    }

    if (parsed && typeof parsed === "object") {
      return Object.entries(parsed as Record<string, unknown>).map(
        ([key, rawValue], index) => ({
          id: `property-${index}`,
          key: key.trim(),
          value: rawValue == null ? "" : String(rawValue).trim(),
        }),
      );
    }
  } catch {
    return [];
  }

  return [];
}

export function serializeAccountCustomProperties(
  properties: readonly AccountCustomProperty[],
): string {
  const normalized = properties
    .map((property) => ({
      id: property.id || createProspectPropertyId(),
      key: property.key.trim(),
      value: property.value.trim(),
      ...(property.type ? { type: property.type } : {}),
    }))
    .filter((property) => property.key || property.value);
  return JSON.stringify(normalized);
}

export function restoreBlankPersistedPropertyNames(
  drafts: readonly AccountCustomProperty[],
  persisted: readonly AccountCustomProperty[],
): AccountCustomProperty[] {
  const persistedById = new Map(
    persisted.map((property) => [property.id, property]),
  );

  return drafts.map((property) => {
    if (property.key.trim()) return property;

    const persistedProperty = persistedById.get(property.id);
    return persistedProperty?.key
      ? { ...property, key: persistedProperty.key }
      : property;
  });
}

export function getAccountProperty(
  account: Pick<Account, "custom_properties">,
  key: string,
): string {
  const normalizedKey = normalizeKey(key);
  return (
    parseAccountCustomProperties(account.custom_properties).find(
      (property) => normalizeKey(property.key) === normalizedKey,
    )?.value ?? ""
  );
}

export function getAccountPropertyType(
  account: Pick<Account, "custom_properties">,
  key: string,
): ProspectAttributeDisplayType | undefined {
  const normalizedKey = normalizeKey(key);
  return parseAccountCustomProperties(account.custom_properties).find(
    (property) => normalizeKey(property.key) === normalizedKey,
  )?.type;
}

export function setAccountPropertyType(
  account: Pick<Account, "custom_properties">,
  key: string,
  type: ProspectAttributeDisplayType | null | undefined,
): string {
  const properties = parseAccountCustomProperties(account.custom_properties);
  const normalizedKey = normalizeKey(key);
  const existingIndex = properties.findIndex(
    (property) => normalizeKey(property.key) === normalizedKey,
  );

  if (existingIndex >= 0) {
    const existing = properties[existingIndex];
    properties[existingIndex] = {
      ...existing,
      key,
      ...(type ? { type } : { type: undefined }),
    };
  } else {
    properties.push({
      id: createProspectPropertyId(),
      key,
      value: "",
      ...(type ? { type } : {}),
    });
  }

  return serializeAccountCustomProperties(properties);
}

export function setAccountProperties(
  account: Pick<Account, "custom_properties">,
  updates: Readonly<Record<string, string | null | undefined>>,
): string {
  const properties = parseAccountCustomProperties(account.custom_properties);
  const indexByKey = new Map(
    properties.map((property, index) => [normalizeKey(property.key), index]),
  );

  for (const [key, rawValue] of Object.entries(updates)) {
    const normalizedKey = normalizeKey(key);
    const existingIndex = indexByKey.get(normalizedKey);

    if (rawValue === null || rawValue === undefined) {
      if (existingIndex !== undefined) {
        properties.splice(existingIndex, 1);
        indexByKey.clear();
        properties.forEach((property, index) =>
          indexByKey.set(normalizeKey(property.key), index),
        );
      }
      continue;
    }

    if (existingIndex !== undefined) {
      properties[existingIndex] = {
        ...properties[existingIndex],
        key,
        value: rawValue,
      };
    } else {
      properties.push({
        id: createProspectPropertyId(),
        key,
        value: rawValue,
      });
      indexByKey.set(normalizedKey, properties.length - 1);
    }
  }

  return serializeAccountCustomProperties(properties);
}

export function isProspectAccount(
  account: Pick<Account, "custom_properties">,
): boolean {
  const tracking = getAccountProperty(account, PROSPECT_PROPERTY_KEYS.tracking);
  if (tracking) return tracking.toLowerCase() === "true";
  // Records created before tracking was introduced only have a lifecycle.
  return getAccountProperty(account, PROSPECT_PROPERTY_KEYS.lifecycle).toLowerCase() === "prospect";
}

export function isQualifiedAccount(
  account: Pick<Account, "custom_properties" | "stage">,
): boolean {
  return Boolean(account.stage) ||
    getAccountProperty(account, PROSPECT_PROPERTY_KEYS.lifecycle).toLowerCase() !== "prospect";
}

export function prospectTrackingProperties(
  account: Pick<Account, "custom_properties">,
  tracking: boolean,
  source = "Manual",
): string {
  const keys = PROSPECT_PROPERTY_KEYS;
  const updates: Record<string, string> = { [keys.tracking]: String(tracking) };
  if (tracking) {
    if (!PROSPECT_STATUSES.includes(getAccountProperty(account, keys.status) as ProspectStatus))
      updates[keys.status] = "New";
    if (!getAccountProperty(account, keys.source)) updates[keys.source] = source;
    if (!getAccountProperty(account, keys.enrichment)) updates[keys.enrichment] = "Not started";
  }
  return setAccountProperties(account, updates);
}

export function normalizeProspectDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0]
    .replace(/\.$/, "");
}

export function inferProspectNameFromDomain(domain: string): string {
  const label = normalizeProspectDomain(domain).split(".")[0] ?? "";
  return label
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function calculateProspectCompleteness(account: Account): number {
  const fields = [
    account.name,
    account.domain,
    account.industry,
    getAccountProperty(account, PROSPECT_PROPERTY_KEYS.source),
    getAccountProperty(account, PROSPECT_PROPERTY_KEYS.score),
  ];
  const completed = fields.filter((value) => String(value ?? "").trim()).length;
  return Math.round((completed / fields.length) * 100);
}

export interface ProspectPageOptions {
  searchQuery?: string | null;
  statuses?: readonly string[];
  sources?: readonly string[];
  industries?: readonly string[];
  enrichment?: readonly string[];
  minimumScore?: number;
  onlyMissingDomain?: boolean;
  sortField?:
    | "name"
    | "status"
    | "score"
    | "source"
    | "industry"
    | "completeness"
    | "updated"
    | "custom";
  sortCustomField?: string | null;
  sortCustomFieldType?: ProspectAttributeDisplayType | null;
  sortDirection?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

function compareProspectCustomValues(
  leftValue: string,
  rightValue: string,
  displayType: ProspectAttributeDisplayType,
  direction: 1 | -1,
): number {
  const left = leftValue.trim();
  const right = rightValue.trim();

  // Missing and malformed structured values stay at the end in either
  // direction so the useful values remain grouped together.
  if (!left || !right) {
    if (!left && !right) return 0;
    return left ? -1 : 1;
  }

  let comparison: number;
  if (
    displayType === "number" ||
    displayType === "currency" ||
    displayType === "percentage"
  ) {
    const leftNumber = numericValue(left);
    const rightNumber = numericValue(right);
    if (leftNumber === null || rightNumber === null) {
      if (leftNumber === null && rightNumber === null) {
        comparison = left.localeCompare(right);
      } else {
        return leftNumber === null ? 1 : -1;
      }
    } else {
      comparison = leftNumber - rightNumber;
    }
  } else if (displayType === "date") {
    const leftDate = Date.parse(left);
    const rightDate = Date.parse(right);
    const leftIsValid = !Number.isNaN(leftDate);
    const rightIsValid = !Number.isNaN(rightDate);
    if (!leftIsValid || !rightIsValid) {
      if (!leftIsValid && !rightIsValid) {
        comparison = left.localeCompare(right);
      } else {
        return leftIsValid ? -1 : 1;
      }
    } else {
      comparison = leftDate - rightDate;
    }
  } else if (displayType === "boolean") {
    const leftBoolean = parseProspectBoolean(left);
    const rightBoolean = parseProspectBoolean(right);
    if (leftBoolean === null || rightBoolean === null) {
      if (leftBoolean === null && rightBoolean === null) {
        comparison = left.localeCompare(right);
      } else {
        return leftBoolean === null ? 1 : -1;
      }
    } else {
      comparison = Number(leftBoolean) - Number(rightBoolean);
    }
  } else {
    comparison =
      left.toLocaleLowerCase().localeCompare(right.toLocaleLowerCase()) ||
      left.localeCompare(right);
  }

  return comparison * direction;
}

export interface BuiltProspectPage {
  prospects: AccountSummary[];
  total_count: number;
  unfiltered_count: number;
  has_more: boolean;
}

export function buildProspectPage(
  summaries: readonly AccountSummary[],
  options: ProspectPageOptions = {},
): BuiltProspectPage {
  const allProspects = summaries.filter(({ account }) =>
    isProspectAccount(account),
  );
  const terms = String(options.searchQuery ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const statuses = new Set(options.statuses ?? []);
  const sources = new Set(options.sources ?? []);
  const industries = new Set(options.industries ?? []);
  const enrichmentStatuses = new Set(options.enrichment ?? []);
  const minimumScore = Number.isFinite(options.minimumScore)
    ? Math.max(0, Number(options.minimumScore))
    : 0;
  const statusFor = (account: Account): ProspectStatus => {
    const value = getAccountProperty(account, PROSPECT_PROPERTY_KEYS.status);
    return PROSPECT_STATUSES.includes(value as ProspectStatus)
      ? (value as ProspectStatus)
      : "New";
  };
  const scoreFor = (account: Account): number => {
    const value = Number(
      getAccountProperty(account, PROSPECT_PROPERTY_KEYS.score),
    );
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  };

  const filtered = allProspects.filter(({ account }) => {
    const status = statusFor(account);
    const source = getAccountProperty(account, PROSPECT_PROPERTY_KEYS.source);
    const enrichment =
      getAccountProperty(account, PROSPECT_PROPERTY_KEYS.enrichment) ||
      "Not started";
    const score = scoreFor(account);
    const searchable = [
      account.name,
      account.domain,
      account.industry,
      status,
      ...parseAccountCustomProperties(account.custom_properties).map(
        (property) => property.value,
      ),
    ]
      .join(" ")
      .toLowerCase();

    if (terms.some((term) => !searchable.includes(term))) return false;
    if (statuses.size && !statuses.has(status)) return false;
    if (sources.size && !sources.has(source)) return false;
    if (industries.size && !industries.has(account.industry ?? "")) {
      return false;
    }
    if (enrichmentStatuses.size && !enrichmentStatuses.has(enrichment)) {
      return false;
    }
    if (score < minimumScore) return false;
    if (options.onlyMissingDomain && account.domain?.trim()) return false;
    return true;
  });

  const direction = options.sortDirection === "asc" ? 1 : -1;
  const sortField = options.sortField ?? "score";
  filtered.sort((left, right) => {
    const a = left.account;
    const b = right.account;
    let comparison = 0;
    switch (sortField) {
      case "score":
        comparison = scoreFor(a) - scoreFor(b);
        break;
      case "status":
        comparison = statusFor(a).localeCompare(statusFor(b));
        break;
      case "source":
        comparison = getAccountProperty(
          a,
          PROSPECT_PROPERTY_KEYS.source,
        ).localeCompare(
          getAccountProperty(b, PROSPECT_PROPERTY_KEYS.source),
        );
        break;
      case "industry":
        comparison = (a.industry ?? "").localeCompare(b.industry ?? "");
        break;
      case "completeness":
        comparison =
          calculateProspectCompleteness(a) - calculateProspectCompleteness(b);
        break;
      case "updated":
        comparison = a.updated_at - b.updated_at;
        break;
      case "custom":
        comparison = compareProspectCustomValues(
          getAccountProperty(a, options.sortCustomField ?? ""),
          getAccountProperty(b, options.sortCustomField ?? ""),
          options.sortCustomFieldType ?? "text",
          direction,
        );
        // Custom comparisons apply direction internally so missing values can
        // remain last for both ascending and descending sorts.
        return (
          comparison ||
          a.name.localeCompare(b.name) ||
          String(a.id).localeCompare(String(b.id))
        );
      case "name":
      default:
        comparison = a.name.localeCompare(b.name);
    }
    return (
      comparison * direction ||
      a.name.localeCompare(b.name) ||
      String(a.id).localeCompare(String(b.id))
    );
  });

  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(500, Math.floor(Number(options.limit))))
    : 100;
  const offset = Number.isFinite(options.offset)
    ? Math.max(0, Math.floor(Number(options.offset)))
    : 0;
  const prospects = filtered.slice(offset, offset + limit);

  return {
    prospects,
    total_count: filtered.length,
    unfiltered_count: allProspects.length,
    has_more: offset + prospects.length < filtered.length,
  };
}

export function prospectCustomAttributeKeys(
  accounts: readonly Account[],
): string[] {
  const keys = new Map<string, string>();
  for (const account of accounts) {
    for (const property of parseAccountCustomProperties(
      account.custom_properties,
    )) {
      if (PROSPECT_SYSTEM_PROPERTY_KEYS.has(property.key)) continue;
      const normalized = normalizeKey(property.key);
      if (normalized && !keys.has(normalized))
        keys.set(normalized, property.key);
    }
  }
  return Array.from(keys.values()).sort((left, right) =>
    left.localeCompare(right),
  );
}

export function findDuplicateAccount(
  accounts: readonly AccountSummary[],
  input: { id?: EntityId | null; name?: string | null; domain?: string | null },
): AccountSummary | null {
  const domain = normalizeProspectDomain(input.domain ?? "");
  const name = String(input.name ?? "")
    .trim()
    .toLowerCase();
  const eligible = (summary: AccountSummary) =>
    input.id == null || String(summary.account.id) !== String(input.id);
  if (domain) {
    const exactDomain = accounts.find((summary) => eligible(summary) &&
      parseAccountDomains(summary.account.domain).some(
        (candidate) => normalizeProspectDomain(candidate) === domain,
      ));
    if (exactDomain) return exactDomain;
  }
  if (!name) return null;
  return accounts.find((summary) => eligible(summary) &&
    (!domain || !summary.account.domain?.trim()) &&
    summary.account.name.trim().toLowerCase() === name,
  ) ?? null;
}

export interface CsvProspectRow {
  name: string;
  domain: string;
  industry: string;
  source: string;
  score: string;
  status?: string;
  enrichment?: string;
  attributes: Record<string, string>;
}

function parseCsvRecords(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let value = "";
  let inQuotes = false;
  const input = csv.replace(/^\uFEFF/, "");
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === '"') {
      if (inQuotes && input[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      record.push(value.trim());
      value = "";
    } else if ((char === "\n" || char === "\r") && !inQuotes) {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      record.push(value.trim());
      if (record.some((field) => field)) records.push(record);
      record = [];
      value = "";
    } else {
      value += char;
    }
  }
  record.push(value.trim());
  if (record.some((field) => field)) records.push(record);
  return records;
}

function csvEscape(value: unknown): string {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function serializeProspectsCsv(
  accounts: readonly Account[],
  customAttributeKeys: readonly string[] = prospectCustomAttributeKeys(accounts),
): string {
  const headers = [
    "Company",
    "Domain",
    "Status",
    "ICP score",
    "Industry",
    "Lead source",
    "Enrichment status",
    ...customAttributeKeys,
  ];
  const rows = accounts.map((account) => {
    const rawScore = Number(
      getAccountProperty(account, PROSPECT_PROPERTY_KEYS.score),
    );
    const score = Number.isFinite(rawScore)
      ? String(Math.max(0, Math.min(100, rawScore)))
      : "0";
    const rawStatus = getAccountProperty(
      account,
      PROSPECT_PROPERTY_KEYS.status,
    );
    return [
      account.name,
      account.domain,
      PROSPECT_STATUSES.includes(rawStatus as ProspectStatus)
        ? rawStatus
        : "New",
      score,
      account.industry,
      getAccountProperty(account, PROSPECT_PROPERTY_KEYS.source),
      getAccountProperty(account, PROSPECT_PROPERTY_KEYS.enrichment),
      ...customAttributeKeys.map((key) => getAccountProperty(account, key)),
    ];
  });
  return [headers, ...rows]
    .map((row) => row.map(csvEscape).join(","))
    .join("\r\n");
}

export function parseProspectCsv(csv: string): CsvProspectRow[] {
  const records = parseCsvRecords(csv);
  if (records.length === 0) return [];

  const headers = records[0].map((header) => header.trim());
  const normalizedHeaders = headers.map(normalizeKey);
  const findHeader = (...names: string[]): number =>
    normalizedHeaders.findIndex((header) => names.includes(header));
  const nameIndex = findHeader("name", "company", "company name", "account");
  const domainIndex = findHeader("domain", "website", "company domain");
  const industryIndex = findHeader("industry", "vertical");
  const sourceIndex = findHeader("source", "lead source");
  const scoreIndex = findHeader("score", "icp score", "fit score");
  const statusIndex = findHeader("status", "prospect status");
  const enrichmentIndex = findHeader("enrichment", "enrichment status");
  const knownIndexes = new Set(
    [
      nameIndex,
      domainIndex,
      industryIndex,
      sourceIndex,
      scoreIndex,
      statusIndex,
      enrichmentIndex,
    ].filter((index) => index >= 0),
  );

  return records.slice(1).flatMap((values) => {
    const domain =
      domainIndex >= 0
        ? normalizeProspectDomain(values[domainIndex] ?? "")
        : "";
    const name =
      (nameIndex >= 0 ? values[nameIndex]?.trim() : "") ||
      inferProspectNameFromDomain(domain);
    if (!name && !domain) return [];

    const attributes: Record<string, string> = {};
    headers.forEach((header, index) => {
      if (!knownIndexes.has(index) && header.trim() && values[index]?.trim()) {
        attributes[header.trim()] = values[index].trim();
      }
    });

    return [
      {
        name,
        domain,
        industry:
          industryIndex >= 0 ? (values[industryIndex]?.trim() ?? "") : "",
        source:
          sourceIndex >= 0
            ? (values[sourceIndex]?.trim() ?? "CSV import")
            : "CSV import",
        score: scoreIndex >= 0 ? (values[scoreIndex]?.trim() ?? "") : "",
        status:
          statusIndex >= 0 ? (values[statusIndex]?.trim() ?? "") : undefined,
        enrichment:
          enrichmentIndex >= 0
            ? (values[enrichmentIndex]?.trim() ?? "")
            : undefined,
        attributes,
      },
    ];
  });
}

export function prospectCustomPropertiesFromCsvRow(
  row: CsvProspectRow,
  researchedAt: string,
): string {
  const domain = normalizeProspectDomain(row.domain);
  const score = String(Math.max(0, Math.min(100, Number(row.score) || 0)));
  const status = PROSPECT_STATUSES.includes(row.status as ProspectStatus)
    ? row.status
    : "New";
  const enrichment = PROSPECT_ENRICHMENT_STATUSES.some(
    (candidate) => candidate === row.enrichment,
  )
    ? row.enrichment
    : domain
      ? "In progress"
      : "Needs review";

  return setAccountProperties(
    { custom_properties: null },
    {
      ...row.attributes,
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.tracking]: "true",
      [PROSPECT_PROPERTY_KEYS.status]: status,
      [PROSPECT_PROPERTY_KEYS.source]: row.source.trim(),
      [PROSPECT_PROPERTY_KEYS.score]: score,
      [PROSPECT_PROPERTY_KEYS.enrichment]: enrichment,
      [PROSPECT_PROPERTY_KEYS.lastResearched]: researchedAt,
    },
  );
}
