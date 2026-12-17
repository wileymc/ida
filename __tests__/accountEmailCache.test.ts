import { describe, expect, it } from "bun:test";
import { InfiniteQueryObserver, QueryClient } from "@tanstack/query-core";
import { ACCOUNT_EMAIL_CACHE_POLICY } from "../src/utils/accountEmailThreads";
import { queryKeys, purgeVaultScopedQueries } from "../src/lib/queryClient";
import type { AccountEmailPage } from "../src/types";

const key = queryKeys.accounts.emails("vault", "account", "rep@ida.test");
const page: AccountEmailPage = {
  messages: [],
  next_page_token: "older",
  failed_thread_ids: [],
};
const olderPage: AccountEmailPage = { ...page, next_page_token: null };
const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
const options = {
  ...ACCOUNT_EMAIL_CACHE_POLICY,
  queryKey: key,
  initialPageParam: null as string | null,
  getNextPageParam: (page: AccountEmailPage) =>
    page.next_page_token || undefined,
  retry: false,
};

describe("account email navigation cache", () => {
  it("retains all loaded pages after unmount and does not refetch on a fresh revisit", async () => {
    const client = new QueryClient();
    const calls: Array<string | null> = [];
    const queryOptions = {
      ...options,
      queryFn: async ({ pageParam }: { pageParam: string | null }) => {
        calls.push(pageParam);
        return pageParam ? olderPage : page;
      },
    };
    try {
      await client.fetchInfiniteQuery(queryOptions);
      const firstVisit = new InfiniteQueryObserver(client, queryOptions);
      const leave = firstVisit.subscribe(() => {});
      await firstVisit.fetchNextPage();
      expect(calls).toEqual([null, "older"]);
      leave();
      // Regression: gcTime: 0 discarded the entire infinite query here.
      await pause();
      const revisit = new InfiniteQueryObserver(client, queryOptions);
      const leaveAgain = revisit.subscribe(() => {});
      expect(revisit.getCurrentResult().data?.pages).toEqual([page, olderPage]);
      expect(revisit.getCurrentResult().isPending).toBe(false);
      expect(revisit.getCurrentResult().isFetching).toBe(false);
      await pause();
      expect(calls).toEqual([null, "older"]);
      // The explicit refresh action still fetches every loaded page.
      await revisit.refetch();
      expect(calls).toEqual([null, "older", null, "older"]);
      leaveAgain();
    } finally {
      client.clear();
    }
  });

  it("does not let broad account invalidations refresh Gmail", async () => {
    const client = new QueryClient();
    let calls = 0;
    const cached = { pages: [page], pageParams: [null] };
    client.setQueryData(key, cached);
    const observer = new InfiniteQueryObserver(client, {
      ...options,
      queryFn: async () => {
        calls++;
        return olderPage;
      },
    });
    const leave = observer.subscribe(() => {});
    try {
      expect(observer.getCurrentResult().data).toEqual(cached);
      expect(observer.getCurrentResult().isPending).toBe(false);
      expect(observer.getCurrentResult().isFetching).toBe(false);
      expect(calls).toBe(0);
      await client.invalidateQueries({ queryKey: queryKeys.accounts.all });
      await pause();
      expect(observer.getCurrentResult().isFetching).toBe(false);
      expect(calls).toBe(0);
    } finally {
      leave();
      client.clear();
    }
  });

  it("keeps cached pages readable if a manual refresh fails", async () => {
    const client = new QueryClient();
    const cached = { pages: [page], pageParams: [null] };
    client.setQueryData(key, cached);
    const observer = new InfiniteQueryObserver(client, {
      ...options,
      queryFn: async (): Promise<AccountEmailPage> => {
        throw new Error("Temporary outage");
      },
    });
    const leave = observer.subscribe(() => {});
    try {
      await observer.refetch();
      expect(observer.getCurrentResult().isRefetchError).toBe(true);
      expect(observer.getCurrentResult().data).toEqual(cached);
      expect(observer.getCurrentResult().isPending).toBe(false);
    } finally {
      leave();
      client.clear();
    }
  });

  it("isolates the cache by account, profile and workspace and purges removed workspace data", async () => {
    const client = new QueryClient();
    try {
      client.setQueryData(key, { pages: [page], pageParams: [null] });
      expect(
        client.getQueryData(
          queryKeys.accounts.emails("vault", "other", "rep@ida.test"),
        ),
      ).toBeUndefined();
      expect(
        client.getQueryData(
          queryKeys.accounts.emails("vault", "account", "other@ida.test"),
        ),
      ).toBeUndefined();
      expect(
        client.getQueryData(
          queryKeys.accounts.emails("other", "account", "rep@ida.test"),
        ),
      ).toBeUndefined();
      await purgeVaultScopedQueries(client, ["vault"]);
      expect(client.getQueryData(key)).toBeUndefined();
      expect(ACCOUNT_EMAIL_CACHE_POLICY.gcTime).toBe(60 * 60 * 1000);
      expect(ACCOUNT_EMAIL_CACHE_POLICY.meta.persist).toBe(false);
    } finally {
      client.clear();
    }
  });
});
