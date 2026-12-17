import { invoke } from "../lib/platform";

export interface OrganizationInfo {
  id: string;
  name: string;
  permission: string;
}

interface CacheEntry {
  data: OrganizationInfo[];
  timestamp: number;
}

// Cache duration: 5 minutes
const CACHE_DURATION_MS = 5 * 60 * 1000;

let cache: CacheEntry | null = null;
let pendingRequest: Promise<OrganizationInfo[]> | null = null;

/**
 * Get organizations with caching to avoid repeated server requests.
 * The cache is shared across all components and expires after 5 minutes.
 */
export async function getCachedOrganizations(): Promise<OrganizationInfo[]> {
  // Return cached data if still valid
  if (cache && Date.now() - cache.timestamp < CACHE_DURATION_MS) {
    return cache.data;
  }

  // If a request is already in flight, wait for it
  if (pendingRequest) {
    return pendingRequest;
  }

  // Make the request and cache the result
  pendingRequest = invoke<OrganizationInfo[]>("get_sync_organizations")
    .then((orgs) => {
      cache = {
        data: orgs,
        timestamp: Date.now(),
      };
      return orgs;
    })
    .finally(() => {
      pendingRequest = null;
    });

  return pendingRequest;
}

/**
 * Invalidate the organization cache.
 * Call this when the user logs in/out or organization data changes.
 */
export function invalidateOrganizationCache(): void {
  cache = null;
}
