export const ADMIN_WORKSPACE_ACCESS_STORAGE_KEY =
  "ida:super-admin-workspace-access";
export const ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT =
  "ida:super-admin-workspace-access-changed";

export type AdminWorkspaceDescriptor = {
  vault_id: string;
  name: string;
  slug?: string | null;
  logo_url?: string | null;
  fiscal_year_config?: unknown | null;
  account_stages?: unknown | null;
  calendar_domain_rules?: unknown | null;
  owner_email: string;
  org_id?: string | null;
  permission: string;
  chunk_count: number;
  last_modified: number;
};

export type AdminWorkspaceAccessSession = {
  workspace: AdminWorkspaceDescriptor;
  actor_email: string;
  previous_vault_id: string | null;
  return_path: string;
  started_at: number;
};

function isWorkspaceDescriptor(
  value: unknown,
): value is AdminWorkspaceDescriptor {
  if (!value || typeof value !== "object") return false;
  const workspace = value as Partial<AdminWorkspaceDescriptor>;
  return (
    typeof workspace.vault_id === "string" &&
    workspace.vault_id.trim().length > 0 &&
    typeof workspace.name === "string" &&
    workspace.name.trim().length > 0 &&
    typeof workspace.owner_email === "string" &&
    workspace.owner_email.includes("@")
  );
}

export function parseAdminWorkspaceAccessSession(
  raw: string | null,
): AdminWorkspaceAccessSession | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AdminWorkspaceAccessSession>;
    if (!isWorkspaceDescriptor(parsed.workspace)) return null;
    if (
      typeof parsed.actor_email !== "string" ||
      !parsed.actor_email.includes("@")
    ) {
      return null;
    }
    return {
      workspace: parsed.workspace,
      actor_email: parsed.actor_email.trim().toLowerCase(),
      previous_vault_id:
        typeof parsed.previous_vault_id === "string" &&
        parsed.previous_vault_id.trim()
          ? parsed.previous_vault_id
          : null,
      return_path:
        typeof parsed.return_path === "string" &&
        parsed.return_path.startsWith("/") &&
        !parsed.return_path.startsWith("//")
          ? parsed.return_path
          : "/",
      started_at:
        typeof parsed.started_at === "number" &&
        Number.isFinite(parsed.started_at)
          ? parsed.started_at
          : Date.now(),
    };
  } catch {
    return null;
  }
}

export function readAdminWorkspaceAccessSession(): AdminWorkspaceAccessSession | null {
  if (typeof window === "undefined") return null;
  return parseAdminWorkspaceAccessSession(
    window.localStorage.getItem(ADMIN_WORKSPACE_ACCESS_STORAGE_KEY),
  );
}

export function writeAdminWorkspaceAccessSession(
  session: AdminWorkspaceAccessSession,
): void {
  window.localStorage.setItem(
    ADMIN_WORKSPACE_ACCESS_STORAGE_KEY,
    JSON.stringify(session),
  );
  window.dispatchEvent(
    new CustomEvent(ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT),
  );
}

export function clearAdminWorkspaceAccessSession(): void {
  window.localStorage.removeItem(ADMIN_WORKSPACE_ACCESS_STORAGE_KEY);
  window.dispatchEvent(
    new CustomEvent(ADMIN_WORKSPACE_ACCESS_CHANGED_EVENT),
  );
}

export function shouldRepairAdminWorkspaceAccess(
  session: AdminWorkspaceAccessSession | null,
  activeVaultId: string | null,
): boolean {
  return Boolean(session && activeVaultId !== session.workspace.vault_id);
}

export function includeAdminWorkspace<T extends { vault_id: string }>(
  vaults: T[],
): Array<T | AdminWorkspaceDescriptor> {
  const session = readAdminWorkspaceAccessSession();
  if (!session) return vaults;
  return [
    session.workspace,
    ...vaults.filter(
      (vault) => vault.vault_id !== session.workspace.vault_id,
    ),
  ];
}

const ADMIN_WORKSPACE_WRITE_COMMAND =
  /^(?:accept|add|archive|assign|auto|complete|create|delete|dismiss|end|grant|import|index|ingest|link|merge|move|process|push|refresh|register|remove|rename|reorder|restore|revoke|save|send|set|share|start|stop|sync|toggle|unassign|unlink|update|upload|upsert)_/;
const ADMIN_WORKSPACE_DATA_RESOURCE =
  /(?:account|audio|calendar|capture|chat|comment|document|note|people|person|pinned|recording|session|source|talk_track|task|transcript|user_data|vault|workspace)/;

/**
 * Client-side fail-closed guard for a super-admin workspace opened without
 * ordinary membership. The server independently enforces the same read-only
 * boundary; this guard prevents local-first clients from even staging writes.
 */
export function isAdminWorkspaceWriteCommand(command: string): boolean {
  const normalized = command.trim().toLowerCase();
  if (
    normalized === "set_active_vaults" ||
    normalized === "hydrate_admin_workspace" ||
    normalized === "close_admin_workspace"
  ) {
    return false;
  }
  return (
    ADMIN_WORKSPACE_WRITE_COMMAND.test(normalized) &&
    ADMIN_WORKSPACE_DATA_RESOURCE.test(normalized)
  );
}
