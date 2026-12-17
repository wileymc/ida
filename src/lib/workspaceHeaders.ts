export function getActiveVaultIdsFromWorkspaceConfig(): string[] {
  const storedConfig = localStorage.getItem("ida_workspace_config");
  if (!storedConfig) return [];

  try {
    const parsed = JSON.parse(storedConfig) as {
      active_vaults?: Array<{ vault_id?: string | null }>;
    };
    return (parsed?.active_vaults ?? [])
      .map((v) => (typeof v?.vault_id === "string" ? v.vault_id.trim() : ""))
      .filter((v) => v.length > 0);
  } catch {
    return [];
  }
}

export function workspaceHeaders(
  workspaceId: string | null = getActiveVaultIdsFromWorkspaceConfig()[0] ?? null,
): Record<string, string> {
  return workspaceId ? { "x-ida-workspace-id": workspaceId } : {};
}
