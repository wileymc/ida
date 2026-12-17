export const WORKSPACE_NAV_TAB_IDS = [
  "home",
  "sessions",
  "prospects",
  "accounts",
  "tasks",
  "sources",
  "chat",
  "talk-tracks",
  "analytics",
  "placeholder",
] as const;

export type WorkspaceNavTabId = (typeof WORKSPACE_NAV_TAB_IDS)[number];

export interface WorkspaceNavigationConfig {
  schema_version: 1;
  enabled_tabs: WorkspaceNavTabId[];
}

export interface WorkspaceNavTabDefinition {
  id: WorkspaceNavTabId;
  label: string;
  description: string;
  isPlaceholder?: boolean;
}

export const WORKSPACE_NAV_TAB_DEFINITIONS: readonly WorkspaceNavTabDefinition[] = [
  { id: "home", label: "Home", description: "Workspace overview and upcoming activity" },
  { id: "sessions", label: "Meetings", description: "Meeting list, recordings, notes, and transcripts" },
  { id: "prospects", label: "Prospects", description: "Capture, source, enrich, qualify, and convert potential customers" },
  { id: "accounts", label: "Accounts", description: "Accounts, contacts, notes, and account activity" },
  { id: "tasks", label: "Tasks", description: "Workspace-wide task management" },
  { id: "sources", label: "Sources", description: "Indexed documentation and knowledge sources" },
  { id: "chat", label: "Research", description: "AI research threads over workspace sources" },
  { id: "talk-tracks", label: "Talk Tracks", description: "Reusable talk tracks and guidance" },
  { id: "analytics", label: "Analytics", description: "Workspace performance and activity analytics" },
  { id: "placeholder", label: "Snake", description: "Playable test module for workspace-specific navigation", isPlaceholder: true },
] as const;

export const DEFAULT_WORKSPACE_NAV_TAB_IDS: readonly WorkspaceNavTabId[] =
  WORKSPACE_NAV_TAB_IDS.filter(
    (id) => id !== "prospects" && id !== "placeholder",
  );

export const DEFAULT_WORKSPACE_NAVIGATION_CONFIG: WorkspaceNavigationConfig = {
  schema_version: 1,
  enabled_tabs: [...DEFAULT_WORKSPACE_NAV_TAB_IDS],
};

const WORKSPACE_NAV_TAB_ID_SET = new Set<string>(WORKSPACE_NAV_TAB_IDS);
const WORKSPACE_NAV_CACHE_PREFIX = "ida:workspace-navigation:v1:";

export function isWorkspaceNavTabId(value: unknown): value is WorkspaceNavTabId {
  return typeof value === "string" && WORKSPACE_NAV_TAB_ID_SET.has(value);
}

export function normalizeWorkspaceNavigationConfig(
  value: unknown,
): WorkspaceNavigationConfig {
  if (!value || typeof value !== "object") {
    return {
      schema_version: 1,
      enabled_tabs: [...DEFAULT_WORKSPACE_NAV_TAB_IDS],
    };
  }

  const enabledTabs = (value as { enabled_tabs?: unknown }).enabled_tabs;
  if (!Array.isArray(enabledTabs)) {
    return {
      schema_version: 1,
      enabled_tabs: [...DEFAULT_WORKSPACE_NAV_TAB_IDS],
    };
  }

  const uniqueTabs = Array.from(
    new Set(enabledTabs.filter(isWorkspaceNavTabId)),
  );

  return {
    schema_version: 1,
    enabled_tabs:
      uniqueTabs.length > 0
        ? uniqueTabs
        : [...DEFAULT_WORKSPACE_NAV_TAB_IDS],
  };
}

export function readCachedWorkspaceNavigationConfig(
  workspaceId: string | null | undefined,
): WorkspaceNavigationConfig {
  if (!workspaceId || typeof window === "undefined") {
    return normalizeWorkspaceNavigationConfig(null);
  }

  try {
    return normalizeWorkspaceNavigationConfig(
      JSON.parse(
        window.localStorage.getItem(`${WORKSPACE_NAV_CACHE_PREFIX}${workspaceId}`) ??
          "null",
      ),
    );
  } catch {
    return normalizeWorkspaceNavigationConfig(null);
  }
}

export function cacheWorkspaceNavigationConfig(
  workspaceId: string,
  config: WorkspaceNavigationConfig,
): void {
  if (!workspaceId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${WORKSPACE_NAV_CACHE_PREFIX}${workspaceId}`,
      JSON.stringify(normalizeWorkspaceNavigationConfig(config)),
    );
  } catch {
    // Navigation still works from the in-memory configuration when storage is unavailable.
  }
}

export function isWorkspaceTabEnabled(
  config: WorkspaceNavigationConfig,
  tabId: WorkspaceNavTabId,
): boolean {
  return config.enabled_tabs.includes(tabId);
}
