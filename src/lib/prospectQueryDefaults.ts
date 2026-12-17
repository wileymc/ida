import { queryKeys } from "./queryClient";

export const DEFAULT_PROSPECTS_PAGE_SIZE = 100;

export function buildProspectsPagedQueryKey({
  activeVaultId,
  searchQuery,
  statuses,
  sources,
  industries,
  enrichment,
  minimumScore,
  onlyMissingDomain,
  sortField,
  sortCustomField,
  sortCustomFieldType,
  sortDirection,
}: {
  activeVaultId: string;
  searchQuery: string;
  statuses: readonly string[];
  sources: readonly string[];
  industries: readonly string[];
  enrichment: readonly string[];
  minimumScore: number;
  onlyMissingDomain: boolean;
  sortField: string;
  sortCustomField: string | null;
  sortCustomFieldType: string | null;
  sortDirection: string;
}) {
  return [
    ...queryKeys.accounts.prospectsPaged(),
    activeVaultId,
    searchQuery.trim().toLowerCase(),
    [...statuses].sort(),
    [...sources].sort(),
    [...industries].sort(),
    [...enrichment].sort(),
    minimumScore,
    onlyMissingDomain,
    sortField,
    sortCustomField,
    sortCustomFieldType,
    sortDirection,
  ] as const;
}
