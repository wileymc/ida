import { invoke } from "../lib/platform";
import type { OrgUser } from "../types";

const normalizeMemberSortKey = (member: OrgUser): string => {
  const preferredName = member.name?.trim();
  const display = preferredName && !preferredName.includes("@") ? preferredName : member.email;
  return display.toLowerCase();
};

export const fetchWorkspaceUsers = async (vaultId: string): Promise<OrgUser[]> => {
  if (!vaultId) return [];

  const users = await invoke<OrgUser[]>("get_vault_users", { vaultId });
  return [...users].sort((a, b) => normalizeMemberSortKey(a).localeCompare(normalizeMemberSortKey(b)));
};
