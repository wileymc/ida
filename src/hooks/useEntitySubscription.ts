/**
 * useEntitySubscription — auto-invalidate React Query cache when sync
 * events arrive for specified domains.
 *
 * Usage:
 *   useEntitySubscription(["account_tasks"], queryKeys.accounts.tasks(accountId));
 *
 * When a `ida:sync-data-changed` event fires with a matching domain,
 * the given query key is invalidated (and optionally refetched).
 */

import { useEffect } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";

/**
 * Listen for `ida:sync-data-changed` browser events matching any of the
 * given `domains` and invalidate the provided `queryKey` when they fire.
 *
 * @param domains  Sync domain names to listen for (e.g. ["account_tasks", "accounts"])
 * @param queryKey The React Query key to invalidate on match
 * @param options  Optional: `refetch` (default true) — also trigger an immediate refetch
 */
export function useEntitySubscription(
  domains: string[],
  queryKey: QueryKey,
  options?: { refetch?: boolean },
): void {
  const queryClient = useQueryClient();
  const refetch = options?.refetch ?? true;

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { domains?: string[] }
        | undefined;
      const eventDomains = detail?.domains ?? [];
      const matches = domains.some((d) => eventDomains.includes(d));
      if (!matches) return;

      if (refetch) {
        queryClient.invalidateQueries({ queryKey, refetchType: "all" });
      } else {
        queryClient.invalidateQueries({ queryKey });
      }
    };

    window.addEventListener("ida:sync-data-changed", handler);
    window.addEventListener("ida:data-saved", handler);
    return () => {
      window.removeEventListener("ida:sync-data-changed", handler);
      window.removeEventListener("ida:data-saved", handler);
    };
  }, [queryClient, queryKey, domains, refetch]);
}
