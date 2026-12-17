export type AccountPreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** Current-list preferences belong to the workspace that created them. */
export function createAccountPreferenceStorage(
  storage: AccountPreferenceStorage,
  workspaceId: string | null,
): AccountPreferenceStorage {
  const prefix = workspaceId
    ? `ida:account-preferences:v1:${encodeURIComponent(workspaceId)}:`
    : null;

  return {
    getItem(key) {
      // Legacy global preferences have no workspace owner, so never import them.
      return prefix ? storage.getItem(`${prefix}${key}`) : null;
    },
    setItem(key, value) {
      // An unresolved workspace must not read or overwrite another one's state.
      if (prefix) storage.setItem(`${prefix}${key}`, value);
    },
  };
}
