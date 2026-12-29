import { getCurrentVaultSlugFromPathname, getDefaultWebappBaseUrl } from "../utils/shareLinks";
import {
  PROSPECT_ATTRIBUTE_DISPLAY_TYPES,
  PROSPECT_ENRICHMENT_STATUSES,
  PROSPECT_STATUSES,
  type ProspectPageOptions,
} from "./prospects";

export interface ProspectFilters {
  statuses: string[];
  sources: string[];
  industries: string[];
  enrichment: string[];
  minimumScore: number;
  onlyMissingDomain: boolean;
}

export type ProspectSortField = NonNullable<ProspectPageOptions["sortField"]>;

interface ProspectViewState {
  search: string;
  filters: ProspectFilters;
  sortField: ProspectSortField;
  sortDirection: "asc" | "desc";
  sortCustomField: string | null;
  sortCustomFieldType: NonNullable<ProspectPageOptions["sortCustomFieldType"]> | null;
}

const sortFields = [
  "name", "status", "score", "source", "industry", "completeness", "updated", "custom",
] as const;

export function buildProspectViewLink(
  view: ProspectViewState,
  pathname = window.location.pathname,
): string {
  const vault = getCurrentVaultSlugFromPathname(pathname);
  const url = new URL(`${getDefaultWebappBaseUrl()}/${vault}/prospects`);
  const params = new URLSearchParams();
  if (view.search) params.set("q", view.search);
  const { filters } = view;
  for (const key of ["statuses", "sources", "industries", "enrichment"] as const) {
    for (const value of filters[key]) params.append(key, value);
  }
  if (filters.minimumScore) params.set("minScore", String(filters.minimumScore));
  if (filters.onlyMissingDomain) params.set("missingDomain", "1");
  if (view.sortField !== "score") params.set("sort", view.sortField);
  if (view.sortDirection === "asc") params.set("dir", "asc");
  if (view.sortField === "custom" && view.sortCustomField) {
    params.set("field", view.sortCustomField);
    if (view.sortCustomFieldType) params.set("type", view.sortCustomFieldType);
  }
  url.hash = params.toString();
  return url.href;
}

export function parseProspectViewHash(hash: string): ProspectViewState {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const values = (key: string, allowed?: readonly string[]) =>
    [...new Set(params.getAll(key).filter(value => value && (!allowed || allowed.includes(value))))];
  const score = Number(params.get("minScore"));
  const field = params.get("field");
  const sort = sortFields.find(value => value === params.get("sort"));
  const custom = sort === "custom" && !!field?.trim();
  return {
    search: params.get("q") ?? "",
    filters: {
      statuses: values("statuses", PROSPECT_STATUSES),
      sources: values("sources"),
      industries: values("industries"),
      enrichment: values("enrichment", PROSPECT_ENRICHMENT_STATUSES),
      minimumScore: score >= 0 && score <= 100 ? score : 0,
      onlyMissingDomain: params.get("missingDomain") === "1",
    },
    sortField: sort === "custom" && !custom ? "score" : sort ?? "score",
    sortDirection: params.get("dir") === "asc" ? "asc" : "desc",
    sortCustomField: custom ? field : null,
    sortCustomFieldType: custom
      ? PROSPECT_ATTRIBUTE_DISPLAY_TYPES.find(type => type === params.get("type")) ?? null
      : null,
  };
}
