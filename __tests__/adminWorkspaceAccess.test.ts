import { describe, expect, it } from "bun:test";
import {
  isAdminWorkspaceWriteCommand,
  parseAdminWorkspaceAccessSession,
  shouldRepairAdminWorkspaceAccess,
} from "../src/lib/adminWorkspaceAccess";

const validSession = {
  workspace: {
    vault_id: "vault-123",
    name: "Customer Workspace",
    slug: "customer-workspace",
    owner_email: "owner@example.com",
    org_id: "org-123",
    permission: "admin",
    chunk_count: 4,
    last_modified: 100,
  },
  actor_email: "ADMIN@EXAMPLE.COM",
  previous_vault_id: "admin-vault",
  return_path: "/admin-vault/admin",
  started_at: 1234,
};

describe("super-admin workspace access session", () => {
  it("parses a scoped session and normalizes the actor identity", () => {
    const parsed = parseAdminWorkspaceAccessSession(
      JSON.stringify(validSession),
    );

    expect(parsed?.actor_email).toBe("admin@example.com");
    expect(parsed?.workspace.vault_id).toBe("vault-123");
    expect(parsed?.return_path).toBe("/admin-vault/admin");
  });

  it("rejects persisted access without an actor identity", () => {
    const { actor_email: _actorEmail, ...withoutActor } = validSession;
    expect(
      parseAdminWorkspaceAccessSession(JSON.stringify(withoutActor)),
    ).toBeNull();
  });

  it("rejects malformed workspace metadata and unsafe return paths", () => {
    expect(
      parseAdminWorkspaceAccessSession(
        JSON.stringify({
          ...validSession,
          workspace: { ...validSession.workspace, owner_email: "invalid" },
        }),
      ),
    ).toBeNull();

    const parsed = parseAdminWorkspaceAccessSession(
      JSON.stringify({ ...validSession, return_path: "https://example.com" }),
    );
    expect(parsed?.return_path).toBe("/");

    const protocolRelative = parseAdminWorkspaceAccessSession(
      JSON.stringify({ ...validSession, return_path: "//example.com" }),
    );
    expect(protocolRelative?.return_path).toBe("/");
  });

  it("fails closed for calendar and workspace-data mutations", () => {
    expect(isAdminWorkspaceWriteCommand("sync_calendar_event_times")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("create_account")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("register_vault")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("push_user_data")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("share_session_with_team")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("end_session")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("link_session_to_calendar_event")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("reorder_talk_tracks")).toBe(true);
    expect(isAdminWorkspaceWriteCommand("get_accounts")).toBe(false);
    expect(isAdminWorkspaceWriteCommand("set_active_vaults")).toBe(false);
    expect(isAdminWorkspaceWriteCommand("hydrate_admin_workspace")).toBe(false);
    expect(isAdminWorkspaceWriteCommand("close_admin_workspace")).toBe(false);
  });

  it("repairs persisted admin access when the active vault already changed", () => {
    const session = parseAdminWorkspaceAccessSession(
      JSON.stringify(validSession),
    );

    expect(shouldRepairAdminWorkspaceAccess(session, "vault-123")).toBe(false);
    expect(shouldRepairAdminWorkspaceAccess(session, "admin-vault")).toBe(true);
    expect(shouldRepairAdminWorkspaceAccess(session, null)).toBe(true);
    expect(shouldRepairAdminWorkspaceAccess(null, "admin-vault")).toBe(false);
  });
});
