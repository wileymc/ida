/**
 * useEntityListQuery — generic hook for querying entity lists from SQLite
 * with automatic sync-event subscription for cache invalidation.
 *
 * Usage:
 *   const { data: tasks } = useEntityListQuery(
 *     STORE_ACCOUNT_TASKS,
 *     ["account_tasks"],
 *     "by_account_id",
 *     accountId,
 *   );
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { StoreName, StoreTypes } from "../lib/sqlitedb";
import { useEntitySubscription } from "./useEntitySubscription";

/**
 * Query all records from a SQLite store, optionally filtered by index.
 *
 * Automatically subscribes to `ida:sync-data-changed` for the given domains,
 * so the query re-fetches when sync events arrive.
 *
 * @param storeName  SQLite store to query
 * @param domains    Sync domain names that should trigger re-fetch
 * @param indexName  Optional index name (e.g. "by_account_id")
 * @param indexValue Optional index value to filter by
 */
export function useEntityListQuery<S extends StoreName>(
  storeName: S,
  domains: string[],
  indexName?: string,
  indexValue?: string | number,
): UseQueryResult<StoreTypes[S][]> {
  const queryKey = indexName && indexValue != null
    ? [storeName, indexName, indexValue]
    : [storeName, "all"];

  useEntitySubscription(domains, queryKey);

  return useQuery({
    queryKey,
    queryFn: async () => {
      const db = await import("../lib/sqlitedb");
      if (indexName && indexValue != null) {
        return db.getAllByIndex(storeName, indexName, indexValue);
      }
      return db.getAll(storeName);
    },
  });
}
