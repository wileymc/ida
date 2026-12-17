import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke, listen } from "../lib/platform";
import { handleCalendarChanged } from "../lib/calendarSyncCoordinator";
import { queryKeys } from "../lib/queryClient";
import { invalidateOrganizationCache } from "../utils/organizationCache";
import { toastInfo } from "../utils/toastUtils";
import type { UserInfo } from "../types";

function queryKeyMatchesAnySegment(queryKey: unknown, segment: string): boolean {
  if (Array.isArray(queryKey)) {
    return queryKey.some((value) => queryKeyMatchesAnySegment(value, segment));
  }
  return typeof queryKey === "string" && queryKey === segment;
}

type SyncDomain =
  | "accounts"
  | "sessions"
  | "account_notes"
  | "session_notes"
  | "account_comments"
  | "account_tasks"
  | "account_stage_transitions"
  | "pinned_resources"
  | "people"
  | "talk_tracks"
  | "vaults"
  | "sources"
  | "calendar"
  | "workspace";

type SyncDataChangedPayload = {
  reason: string;
  domains: SyncDomain[];
};

type CalendarUpdatedPayload = {
  source?: string;
};

const SYNC_INVALIDATION_BATCH_MS = 200;

/**
 * Component that syncs Tauri backend events with React Query cache.
 * This handles automatic cache invalidation when the backend emits events.
 *
 * Mount this once near the root of your app (inside QueryClientProvider).
 */
export function TauriQuerySync() {
  const queryClient = useQueryClient();
  const calendarReconcileInFlightRef = useRef(false);
  const calendarReconcilePendingRef = useRef(false);
  const currentUserEmailRef = useRef<string | null>(null);
  const recentVaultAccessKeysRef = useRef<Map<string, number>>(new Map());
  const pendingSyncDomainsRef = useRef<Set<SyncDomain>>(new Set());
  const pendingAllSyncDomainsRef = useRef(false);
  const syncInvalidationTimerRef = useRef<number | null>(null);

  const { data: currentUserInfo } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
  });

  useEffect(() => {
    currentUserEmailRef.current = currentUserInfo?.email?.toLowerCase() ?? null;
  }, [currentUserInfo?.email]);

  const runCalendarReconciliation = useCallback(async (): Promise<boolean> => {
    if (calendarReconcileInFlightRef.current) {
      calendarReconcilePendingRef.current = true;
      return true;
    }

    calendarReconcileInFlightRef.current = true;
    let succeeded = true;
    try {
      do {
        calendarReconcilePendingRef.current = false;
        try {
          await handleCalendarChanged();
        } catch {
          succeeded = false;
        }
      } while (calendarReconcilePendingRef.current);
      return succeeded;
    } finally {
      calendarReconcileInFlightRef.current = false;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.calendar.all, refetchType: "none" }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all, refetchType: "none" }),
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all, refetchType: "none" }),
        queryClient.invalidateQueries({ queryKey: ["home"], refetchType: "none" }),
      ]);

      await Promise.all([
        queryClient.refetchQueries({ queryKey: queryKeys.calendar.all, type: "active" }),
        queryClient.refetchQueries({ queryKey: queryKeys.sessions.all, type: "active" }),
        queryClient.refetchQueries({ queryKey: queryKeys.accounts.all, type: "active" }),
        queryClient.refetchQueries({ queryKey: ["home"], type: "active" }),
      ]);
    }
  }, [queryClient]);

  const flushSyncInvalidations = useCallback(() => {
    if (syncInvalidationTimerRef.current !== null) {
      window.clearTimeout(syncInvalidationTimerRef.current);
      syncInvalidationTimerRef.current = null;
    }

    const includeAll = pendingAllSyncDomainsRef.current;
    const domains = new Set(pendingSyncDomainsRef.current);
    pendingAllSyncDomainsRef.current = false;
    pendingSyncDomainsRef.current.clear();

    if (!includeAll && domains.size === 0) {
      return;
    }

    const hasAnyDomain = (...candidates: SyncDomain[]) =>
      includeAll || candidates.some((domain) => domains.has(domain));

    const accountDomainsChanged = hasAnyDomain(
      "accounts",
      "account_notes",
      "account_comments",
      "account_tasks",
      "account_stage_transitions",
      "pinned_resources",
      "people",
      "calendar",
      "workspace",
    );
    const sessionDomainsChanged = hasAnyDomain(
      "sessions",
      "session_notes",
      "pinned_resources",
      "people",
      "calendar",
      "workspace",
    );
    const workspaceDomainsChanged = hasAnyDomain("sources", "vaults", "workspace");

    if (accountDomainsChanged) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.all,
        refetchType: "active",
      });
    }

    if (sessionDomainsChanged) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessions.all,
        refetchType: "active",
      });
    }

    if (!accountDomainsChanged && hasAnyDomain("sessions", "session_notes")) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.sessionActivity(),
        refetchType: "active",
      });
    }

    if (workspaceDomainsChanged) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.vaults.all,
        refetchType: "active",
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceConfig.all,
        refetchType: "active",
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.vectorDb.stats(),
        refetchType: "active",
      });
    }

    if (
      hasAnyDomain(
        "calendar",
        "workspace",
        "sessions",
      )
    ) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.calendar.all,
        refetchType: "active",
      });
    }

    if (hasAnyDomain("accounts", "sessions", "calendar", "workspace", "vaults")) {
      void queryClient.invalidateQueries({
        queryKey: ["home"],
        refetchType: "active",
      });
    }

    if (
      hasAnyDomain(
        "account_notes",
        "account_comments",
        "account_tasks",
        "pinned_resources",
      )
    ) {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          Array.isArray(query.queryKey) &&
          query.queryKey[0] === "accounts" &&
          (query.queryKey[1] === "notes" ||
            query.queryKey[1] === "comments" ||
            query.queryKey[1] === "tasks" ||
            query.queryKey[1] === "pinnedResources"),
        refetchType: "active",
      });
    }

    if (hasAnyDomain("people")) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.people.all,
        refetchType: "active",
      });
    }

    if (hasAnyDomain("account_tasks")) {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          queryKeyMatchesAnySegment(query.queryKey, "tasks") ||
          queryKeyMatchesAnySegment(query.queryKey, "account_tasks"),
        refetchType: "active",
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.list(),
        refetchType: "active",
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.accounts.allTasks(),
        refetchType: "active",
      });
    }
  }, [queryClient]);

  const queueSyncInvalidations = useCallback(
    (domains: SyncDomain[]) => {
      if (domains.length === 0) {
        pendingAllSyncDomainsRef.current = true;
      } else {
        for (const domain of domains) {
          pendingSyncDomainsRef.current.add(domain);
        }
      }

      if (syncInvalidationTimerRef.current !== null) {
        return;
      }

      syncInvalidationTimerRef.current = window.setTimeout(() => {
        syncInvalidationTimerRef.current = null;
        flushSyncInvalidations();
      }, SYNC_INVALIDATION_BATCH_MS);
    },
    [flushSyncInvalidations],
  );

  useEffect(() => {
    let disposed = false;
    const cleanupFns: Array<() => void> = [];

    const registerListener = async <T = unknown>(
      event: string,
      handler: (event: { payload: T }) => void
    ) => {
      const unlisten = await listen<T>(event, handler as any);
      if (disposed) {
        unlisten();
        return;
      }
      cleanupFns.push(unlisten);
    };

    void (async () => {
      await registerListener<SyncDataChangedPayload>("sync-data-changed", (event) => {
        const domains = event.payload?.domains ?? [];
        queueSyncInvalidations(domains);
      });

      await registerListener<{
        action?: string;
        vault_id?: string;
        vault_name?: string | null;
        actor_email?: string | null;
      }>("vault-access-changed", (event) => {
        const action = (event.payload?.action ?? "").toLowerCase();
        const vaultName = event.payload?.vault_name ?? null;
        const vaultId = event.payload?.vault_id ?? "";
        const actorEmail = (event.payload?.actor_email ?? "").toLowerCase();
        const currentEmail = currentUserEmailRef.current;

        // The actor (admin performing the add) already saw a confirmation toast
        // from their own action — don't show them a duplicate "Added to workspace" toast.
        const isSelfActor = Boolean(currentEmail && actorEmail && actorEmail === currentEmail);

        // Dedupe in case the same broadcast arrives via multiple subscription scopes
        // (e.g. target-email scope + vault-members scope) within a short window.
        const dedupeKey = `${action}|${vaultId}|${actorEmail}`;
        const now = Date.now();
        const recent = recentVaultAccessKeysRef.current;
        const lastSeenAt = recent.get(dedupeKey);
        const isDuplicate = lastSeenAt !== undefined && now - lastSeenAt < 5000;
        recent.set(dedupeKey, now);
        if (recent.size > 32) {
          for (const [key, ts] of recent) {
            if (now - ts > 30000) recent.delete(key);
          }
        }

        if (!isSelfActor && !isDuplicate) {
          if (action === "added" && vaultName) {
            toastInfo(`Added to workspace "${vaultName}"`);
          } else if (action === "added") {
            toastInfo("Added to a new workspace");
          }
        }

        // Ensure any UI that depends on cloud visibility refreshes.
        queryClient.invalidateQueries({ queryKey: queryKeys.vaults.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUsers.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all, refetchType: "all" });
        queryClient.invalidateQueries({ queryKey: ["home"], refetchType: "all" });
        invalidateOrganizationCache();
      });

    // Compatibility listeners for local mutation emits.
    // `accounts-updated` now routes through canonical `sync-data-changed` and would otherwise duplicate refetches.
      await registerListener("sessions-updated", () => {
        queueSyncInvalidations(["sessions", "accounts", "calendar"]);
      });

      await registerListener("account-notes-updated", () => {
        queueSyncInvalidations(["account_notes", "accounts"]);
      });

      await registerListener("account-comments-updated", () => {
        queueSyncInvalidations(["account_comments", "accounts"]);
      });

      await registerListener("account-tasks-updated", () => {
        queueSyncInvalidations(["account_tasks", "accounts"]);
      });

      await registerListener("session-notes-updated", () => {
        queueSyncInvalidations(["session_notes", "sessions"]);
      });

      await registerListener("pinned-resources-updated", () => {
        queueSyncInvalidations(["pinned_resources", "sessions", "accounts"]);
      });

    // Keep explicit calendar push event until server-side emits canonical domain for it everywhere.
      await registerListener<CalendarUpdatedPayload>("calendar-updated", (event) => {
        const source = String(event.payload?.source ?? "");
        if (
          source === "websocket-calendar-reconciled" ||
          source === "websocket-calendar-reconcile-failed"
        ) {
          return;
        }
        void runCalendarReconciliation();
      });

    // User auth changed - invalidate user queries
      await registerListener("auth-changed", () => {
        invalidateOrganizationCache();
        queryClient.invalidateQueries({ queryKey: queryKeys.user.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.organizations.all });
        queryClient.removeQueries({ queryKey: queryKeys.workspaceUsers.all });
      });

    // Active profile switched - clear identity-sensitive caches to prevent cross-account bleed
      await registerListener("profile-switched", () => {
        invalidateOrganizationCache();

        queryClient.removeQueries({ queryKey: queryKeys.workspaceUsers.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.user.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.organizations.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.vaults.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.calendar.all });
      });

    // Sync completed - refresh vault data
      await registerListener("sync-completed", () => {
        queryClient.invalidateQueries({ queryKey: queryKeys.vaults.all });
      });

    // Organization users updated - refresh assignee/member lists
      await registerListener("org-users-updated", () => {
        invalidateOrganizationCache();
        queryClient.invalidateQueries({ queryKey: [...queryKeys.organizations.all, "users"] });
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUsers.all });
      });

    // Vault users changed (invites, removals, role updates)
      await registerListener("vault-users-updated", () => {
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUsers.all });
      });

    // Active workspace vault changed
      await registerListener("workspace-vault-changed", () => {
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.vaults.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.calendar.all });
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaceUsers.all });
      });
    })();

    // Cleanup listeners on unmount
    return () => {
      disposed = true;
      if (syncInvalidationTimerRef.current !== null) {
        window.clearTimeout(syncInvalidationTimerRef.current);
        syncInvalidationTimerRef.current = null;
      }
      pendingSyncDomainsRef.current.clear();
      pendingAllSyncDomainsRef.current = false;
      cleanupFns.forEach((fn) => fn());
    };
  }, [queryClient, queueSyncInvalidations, runCalendarReconciliation]);

  // This component doesn't render anything
  return null;
}
