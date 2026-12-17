import { QueryClient } from "@tanstack/react-query";

// Create a single QueryClient instance for the app
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Keep data fresh for 30 seconds before refetching in background
      staleTime: 30 * 1000,
      // Cache data for 5 minutes
      gcTime: 5 * 60 * 1000,
      // Don't refetch on window focus for desktop app
      refetchOnWindowFocus: false,
      // Retry failed requests once
      retry: 1,
      // Don't refetch on reconnect (we handle this manually via events)
      refetchOnReconnect: false,
    },
    mutations: {
      // Retry mutations once on failure
      retry: 1,
    },
  },
});

// Query key factory for type-safe, consistent keys
export const queryKeys = {
  // Vaults
  vaults: {
    all: ["vaults"] as const,
    list: () => [...queryKeys.vaults.all, "list"] as const,
    detail: (id: string) => [...queryKeys.vaults.all, "detail", id] as const,
    sources: (vaultId: string) => [...queryKeys.vaults.all, "sources", vaultId] as const,
    chunks: (vaultId: string, sourceId: string) => [...queryKeys.vaults.all, "chunks", vaultId, sourceId] as const,
    fileTree: (vaultId: string, sourceId: string) => [...queryKeys.vaults.all, "fileTree", vaultId, sourceId] as const,
  },

  // Workspace config
  workspaceConfig: {
    all: ["workspaceConfig"] as const,
    navigation: (workspaceId: string) =>
      [...queryKeys.workspaceConfig.all, "navigation", workspaceId] as const,
  },

  // Workspace integrations
  integrations: {
    all: ["integrations"] as const,
    gong: (vaultId: string) =>
      [...queryKeys.integrations.all, "gong", vaultId] as const,
  },

  // Workspace users (vault member list)
  workspaceUsers: {
    all: ["workspaceUsers"] as const,
    byVault: (vaultId: string, profileKey: string = "unknown") =>
      [...queryKeys.workspaceUsers.all, "vault", vaultId, "profile", profileKey] as const,
  },

  // Accounts
  accounts: {
    all: ["accounts"] as const,
    emailAll: ["account-emails"] as const,
    list: () => [...queryKeys.accounts.all, "list"] as const,
    analyticsList: () => [...queryKeys.accounts.all, "analyticsList"] as const,
    detail: (id: number | string) => [...queryKeys.accounts.all, "detail", id] as const,
    sessions: (id: number | string) => [...queryKeys.accounts.all, "sessions", id] as const,
    notes: (id: number | string) => [...queryKeys.accounts.all, "notes", id] as const,
    tasks: (id: number | string) => [...queryKeys.accounts.all, "tasks", id] as const,
    allTasks: () => [...queryKeys.accounts.all, "tasks", "all"] as const,
    allTasksPaged: () => [...queryKeys.accounts.all, "tasks", "all", "paged"] as const,
    prospectsPaged: () => [...queryKeys.accounts.all, "prospects", "paged"] as const,
    comments: (id: number | string) => [...queryKeys.accounts.all, "comments", id] as const,
    emails: (vaultId: string, id: number | string, profileKey: string) =>
      [...queryKeys.accounts.emailAll, vaultId, id, profileKey] as const,
    pinnedResources: (id: number | string) => [...queryKeys.accounts.all, "pinnedResources", id] as const,
    stageTransitions: (accountId: number | string) => [...queryKeys.accounts.all, "stageTransitions", accountId] as const,
    updateHistory: (vaultId: string | null, accountId: number | string) => [...queryKeys.accounts.all, "updateHistory", vaultId, accountId] as const,
    sessionActivity: () => [...queryKeys.accounts.all, "sessionActivity"] as const,
    parentAccount: (id: number | string) => [...queryKeys.accounts.all, "parentAccount", id] as const,
    parentAccountMembers: (id: number | string) => [...queryKeys.accounts.all, "parentAccountMembers", id] as const,
  },

  // Sessions
  sessions: {
    all: ["sessions"] as const,
    list: () => [...queryKeys.sessions.all, "list"] as const,
    detail: (id: number | string) => [...queryKeys.sessions.all, "detail", id] as const,
    notes: (id: number | string) => [...queryKeys.sessions.all, "notes", id] as const,
    pinnedResources: (id: number | string) => [...queryKeys.sessions.all, "pinnedResources", id] as const,
    transcript: (id: number | string) => [...queryKeys.sessions.all, "transcript", id] as const,
  },

  // User
  user: {
    all: ["user"] as const,
    info: () => [...queryKeys.user.all, "info"] as const,
    subscription: () => [...queryKeys.user.all, "subscription"] as const,
  },

  // Vector DB stats
  vectorDb: {
    all: ["vectorDb"] as const,
    stats: () => [...queryKeys.vectorDb.all, "stats"] as const,
  },

  // Organizations (for cloud sync)
  organizations: {
    all: ["organizations"] as const,
    list: () => [...queryKeys.organizations.all, "list"] as const,
    users: (orgId: string) => [...queryKeys.organizations.all, "users", orgId] as const,
    syncStatus: () => [...queryKeys.organizations.all, "syncStatus"] as const,
  },

  // Chat suggestions
  chat: {
    all: ["chat"] as const,
    suggestions: () => [...queryKeys.chat.all, "suggestions"] as const,
  },

  // Acronyms
  acronyms: {
    all: ["acronyms"] as const,
  },

  // Calendar (for attendees/people from linked meetings)
  // Include calendarEventIds in keys for tight coupling with session data
  calendar: {
    all: ["calendar"] as const,
    eventTimes: (accountId: number | string, calendarEventIds: string[]) => [...queryKeys.calendar.all, "eventTimes", accountId, calendarEventIds] as const,
    people: (accountId: number | string, calendarEventIds: string[]) => [...queryKeys.calendar.all, "people", accountId, calendarEventIds] as const,
  },

  // First-class people model
  people: {
    all: ["people"] as const,
    byAccount: (vaultId: string, accountId: string) => [...queryKeys.people.all, "account", vaultId, accountId] as const,
    bySession: (vaultId: string, sessionId: string) => [...queryKeys.people.all, "session", vaultId, sessionId] as const,
  },

  // Admin analytics / telemetry dashboard
  adminAnalytics: {
    all: ["adminAnalytics"] as const,
    stats: () => [...queryKeys.adminAnalytics.all, "stats"] as const,
    daily: (days: number) => [...queryKeys.adminAnalytics.all, "daily", days] as const,
    recent: (limit: number) => [...queryKeys.adminAnalytics.all, "recent", limit] as const,
    users: () => [...queryKeys.adminAnalytics.all, "users"] as const,
    website: (days: number) =>
      [...queryKeys.adminAnalytics.all, "website", days] as const,
    paymentCampaign: () =>
      [...queryKeys.adminAnalytics.all, "paymentCampaign"] as const,
    workspaces: () => [...queryKeys.adminAnalytics.all, "workspaces"] as const,
    workspaceUsers: (workspaceId: string) => [...queryKeys.adminAnalytics.workspaces(), workspaceId, "users"] as const,
    workspaceNavigation: (workspaceId: string) =>
      [...queryKeys.adminAnalytics.workspaces(), workspaceId, "navigation"] as const,
    accessRequests: () => [...queryKeys.adminAnalytics.all, "accessRequests"] as const,
    errors: () => [...queryKeys.adminAnalytics.all, "errors"] as const,
    performance: () => [...queryKeys.adminAnalytics.all, "performance"] as const,
    health: () => [...queryKeys.adminAnalytics.all, "health"] as const,
  },
} as const;

export function queryKeyContainsValue(queryKey: unknown, value: string): boolean {
  if (Array.isArray(queryKey)) {
    return queryKey.some((segment) => queryKeyContainsValue(segment, value));
  }

  // Tolerate both string and number segments in query keys
  return String(queryKey) === value;
}

export async function purgeVaultScopedQueries(
  client: QueryClient,
  vaultIds: Array<string | null | undefined>
): Promise<void> {
  const uniqueVaultIds = Array.from(new Set(vaultIds.filter((vaultId): vaultId is string => Boolean(vaultId))));

  await Promise.all(
    uniqueVaultIds.map(async (vaultId) => {
      const predicate = (query: { queryKey: unknown }) =>
        queryKeyContainsValue(query.queryKey, vaultId);

      await client.cancelQueries({ predicate });
      await client.invalidateQueries({ predicate, refetchType: "none" });
      client.removeQueries({ predicate });
    })
  );
}
