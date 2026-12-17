import { describe, expect, it } from "bun:test";
import {
  createAccountPreferenceStorage,
  type AccountPreferenceStorage,
} from "../src/components/accounts/accountPreferences";

function memoryStorage(): AccountPreferenceStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
  };
}

const preferences = {
  "accounts-assignee-filters": '["alice@example.com","__unassigned__"]',
  "accounts-stage-filters": '["Custom workspace stage"]',
  "accounts-status-filters": '["active"]',
  "accounts-priority-filters": '["High"]',
  "accounts-deal-value-filters": '["$100k+"]',
  "accounts-property-filters": '["has-domain"]',
  "accounts-scope": "all",
  "accounts-sort-option": "name:desc",
  "accounts-view-mode": "pipeline",
  "kanban-hidden-columns": '["Custom workspace stage"]',
};

describe("workspace account preferences", () => {
  it("starts a second workspace clean and restores the first workspace on return", () => {
    const storage = memoryStorage();
    const first = createAccountPreferenceStorage(storage, "workspace-a");
    const second = createAccountPreferenceStorage(storage, "workspace-b");

    for (const [key, value] of Object.entries(preferences)) {
      first.setItem(key, value);
      expect(second.getItem(key)).toBeNull();
    }
    second.setItem("accounts-assignee-filters", '["bob@example.com"]');
    second.setItem("accounts-scope", "mine");

    const restored = createAccountPreferenceStorage(storage, "workspace-a");
    for (const [key, value] of Object.entries(preferences)) {
      expect(restored.getItem(key)).toBe(value);
    }
    expect(createAccountPreferenceStorage(storage, "workspace-b")
      .getItem("accounts-assignee-filters")).toBe('["bob@example.com"]');
  });

  it("does not import legacy global filters with an unknown workspace owner", () => {
    const storage = memoryStorage();
    for (const [key, value] of Object.entries(preferences)) storage.setItem(key, value);
    for (const workspaceId of ["workspace-a", "workspace-b"]) {
      const scoped = createAccountPreferenceStorage(storage, workspaceId);
      for (const key of Object.keys(preferences)) expect(scoped.getItem(key)).toBeNull();
    }
  });

  it("neither hydrates nor persists preferences before a workspace is resolved", () => {
    const storage = memoryStorage();
    const active = createAccountPreferenceStorage(storage, "workspace-a");
    const unresolved = createAccountPreferenceStorage(storage, null);
    active.setItem("accounts-assignee-filters", '["alice@example.com"]');
    unresolved.setItem("accounts-assignee-filters", '["bob@example.com"]');

    expect(unresolved.getItem("accounts-assignee-filters")).toBeNull();
    expect(storage.getItem("accounts-assignee-filters")).toBeNull();
    expect(active.getItem("accounts-assignee-filters")).toBe('["alice@example.com"]');
    expect(createAccountPreferenceStorage(storage, "workspace-b")
      .getItem("accounts-assignee-filters")).toBeNull();
  });

  it("keeps late writes from the old workspace out of the new workspace", () => {
    const storage = memoryStorage();
    const oldWorkspace = createAccountPreferenceStorage(storage, "workspace-a");
    const newWorkspace = createAccountPreferenceStorage(storage, "workspace-b");
    newWorkspace.setItem("accounts-assignee-filters", '["bob@example.com"]');
    oldWorkspace.setItem("accounts-assignee-filters", '["alice@example.com"]');
    expect(newWorkspace.getItem("accounts-assignee-filters")).toBe('["bob@example.com"]');
  });
});

const accountCardsViewSrc = await Bun.file("src/components/AccountCardsView.tsx").text();

describe("account workspace state boundary", () => {
  it("remounts filters and saved-view snapshots when the resolved workspace changes", () => {
    const boundary = accountCardsViewSrc.slice(
      accountCardsViewSrc.indexOf("export function AccountCardsView("),
      accountCardsViewSrc.indexOf("function WorkspaceAccountCardsView("),
    );
    expect(boundary).toContain('queryKey: queryKeys.workspaceConfig.all');
    expect(boundary).toContain('workspaceConfig?.active_vaults?.[0]?.vault_id ?? null');
    expect(boundary).toContain('<WorkspaceAccountCardsView');
    expect(boundary).toContain('key={workspaceId ?? "unresolved"}');
  });

  it("uses workspace storage for every current-list preference read and write", () => {
    const workspaceView = accountCardsViewSrc.slice(
      accountCardsViewSrc.indexOf("function WorkspaceAccountCardsView("),
    );
    expect(workspaceView).toContain("createAccountPreferenceStorage(localStorage, activeWorkspaceVaultId)");
    expect(workspaceView).not.toContain("localStorage.getItem(");
    expect(workspaceView).not.toContain("localStorage.setItem(");
    expect(workspaceView).toContain("readStoredAssigneeFilterSet(accountPreferences,");
    expect(workspaceView).toContain("readStoredFilterSet(accountPreferences,");
  });
});
