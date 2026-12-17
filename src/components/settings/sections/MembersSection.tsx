import type { JSX } from "react";
import { EditIcon, LibraryIcon, TrashIcon } from "../../icons";
import { SettingsGroup, SettingsRow } from "../SettingsPrimitives";
import { WorkspaceDomainJoinSettings } from "../WorkspaceDomainJoinSettings";

interface OrgUser {
  email: string;
  name: string;
  picture: string | null;
  can_read: boolean;
  can_write: boolean;
  can_admin: boolean;
}

interface OrgUserNameMutationStatus {
  email: string;
  desired_name: string;
  status: "pending" | "failed";
  retry_count: number;
  last_error: string | null;
  updated_at: number;
}

interface MembersSectionProps {
  userInfoEmail?: string;
  currentWorkspaceDisplayName: string;
  canAccessWorkspaceSection: boolean;
  membersVaultId: string;
  canViewWorkspaceMemberSections: boolean;
  canManageDomainJoin: boolean;
  inviteEmail: string;
  setInviteEmail: (value: string) => void;
  inviteCanWrite: boolean;
  setInviteCanWrite: (value: boolean) => void;
  inviteCanAdmin: boolean;
  setInviteCanAdmin: (value: boolean) => void;
  sendWorkspaceInviteEmail: boolean;
  setSendWorkspaceInviteEmail: (value: boolean) => void;
  isSendingInvite: boolean;
  canManageCurrentWorkspaceMembers: boolean;
  handleSendWorkspaceInvite: () => void;
  workspaceMembersCount: number;
  isWorkspaceMembersLoading: boolean;
  displayedWorkspaceMembers: OrgUser[];
  removingMemberEmail: string | null;
  editingMemberEmail: string | null;
  editingMemberName: string;
  setEditingMemberName: (value: string) => void;
  updatingMemberNameEmail: string | null;
  memberNameMutationByEmail: Map<string, OrgUserNameMutationStatus>;
  getMemberRoleLabel: (member: OrgUser) => string;
  resolveMemberDisplayName: (name: string | null | undefined, email: string) => string;
  handleStartEditingMemberName: (member: OrgUser) => void;
  handleSaveMemberName: (member: OrgUser) => void;
  handleCancelEditingMemberName: () => void;
  handleRetryMemberNameUpdate: (email: string) => void;
  handleRemoveMember: (email: string) => void;
}

export function MembersSection({
  userInfoEmail,
  currentWorkspaceDisplayName,
  canAccessWorkspaceSection,
  membersVaultId,
  canViewWorkspaceMemberSections,
  canManageDomainJoin,
  inviteEmail,
  setInviteEmail,
  inviteCanWrite,
  setInviteCanWrite,
  inviteCanAdmin,
  setInviteCanAdmin,
  sendWorkspaceInviteEmail,
  setSendWorkspaceInviteEmail,
  isSendingInvite,
  canManageCurrentWorkspaceMembers,
  handleSendWorkspaceInvite,
  workspaceMembersCount,
  isWorkspaceMembersLoading,
  displayedWorkspaceMembers,
  removingMemberEmail,
  editingMemberEmail,
  editingMemberName,
  setEditingMemberName,
  updatingMemberNameEmail,
  memberNameMutationByEmail,
  getMemberRoleLabel,
  resolveMemberDisplayName,
  handleStartEditingMemberName,
  handleSaveMemberName,
  handleCancelEditingMemberName,
  handleRetryMemberNameUpdate,
  handleRemoveMember,
}: MembersSectionProps): JSX.Element {
  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Members</h1>
        <p className="settings-members-helper">
          Invite teammates and manage workspace access in{" "}
          <span className="settings-workspace-chip">
            <LibraryIcon width={12} height={12} />
            <span>{currentWorkspaceDisplayName}</span>
          </span>
        </p>
      </div>

      {!userInfoEmail ? (
        <div className="settings-card">
          <div className="settings-empty">
            <p>Sign in to manage workspace members.</p>
          </div>
        </div>
      ) : !canAccessWorkspaceSection ? (
        <div className="settings-card">
          <p className="settings-help">
            You do not have access to manage members for this workspace.
          </p>
        </div>
      ) : !membersVaultId ? (
        <div className="settings-card">
          <p className="settings-help">No active workspace selected.</p>
        </div>
      ) : !canViewWorkspaceMemberSections ? (
        <div className="settings-card">
          <p className="settings-help">
            Workspace admin access is required to view and manage members.
          </p>
        </div>
      ) : (
        <div className="settings-card">
          {canManageDomainJoin && (
            <WorkspaceDomainJoinSettings key={membersVaultId} workspaceId={membersVaultId} />
          )}
          <SettingsGroup heading="Invite Members" description="Add teammates and configure their initial access.">
            <SettingsRow
              className="settings-standard-row--full"
              controlsClassName="settings-standard-row-controls--full"
            >
              <div className="docs-domain-input-row">
                <input
                  className="settings-profile-input settings-invite-member-input"
                  type="email"
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  placeholder="teammate@company.com"
                />
                <button
                  className="btn-primary"
                  onClick={handleSendWorkspaceInvite}
                  disabled={!canManageCurrentWorkspaceMembers || isSendingInvite || !inviteEmail.trim()}
                >
                  {isSendingInvite
                    ? (sendWorkspaceInviteEmail ? "Sending..." : "Adding...")
                    : (sendWorkspaceInviteEmail ? "Send Invite" : "Add Member")}
                </button>
              </div>
              <div className="settings-invite-permissions-row">
                <label className="settings-permission-checkbox">
                  <input
                    type="checkbox"
                    checked={sendWorkspaceInviteEmail}
                    onChange={(event) => setSendWorkspaceInviteEmail(event.target.checked)}
                    disabled={!canManageCurrentWorkspaceMembers}
                  />
                  <span>Send invite email</span>
                </label>
                <label className="settings-permission-checkbox">
                  <input
                    type="checkbox"
                    checked={inviteCanWrite}
                    onChange={(event) => setInviteCanWrite(event.target.checked)}
                    disabled={!canManageCurrentWorkspaceMembers}
                  />
                  <span>Grant write access</span>
                </label>
                <label className="settings-permission-checkbox">
                  <input
                    type="checkbox"
                    checked={inviteCanAdmin}
                    onChange={(event) => setInviteCanAdmin(event.target.checked)}
                    disabled={!canManageCurrentWorkspaceMembers}
                  />
                  <span>Grant admin access</span>
                </label>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            heading="Current Members"
            description="Review and manage existing workspace access."
            headerExtra={<span className="settings-pill">{workspaceMembersCount} members</span>}
            noContainer
          >
              {isWorkspaceMembersLoading ? (
                <p className="settings-help">Loading members...</p>
              ) : displayedWorkspaceMembers.length === 0 ? (
                <p className="settings-help">No members found for this workspace.</p>
              ) : (
                <div className="settings-members-table-wrap">
                  <table className="settings-members-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Email</th>
                        <th>Role</th>
                        <th className="settings-members-table__actions-heading">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedWorkspaceMembers.map((member) => {
                        const normalizedEmail = member.email.toLowerCase();
                        const isSelf = userInfoEmail?.toLowerCase() === normalizedEmail;
                        const isRemoving = removingMemberEmail === normalizedEmail;
                        const isEditingName = editingMemberEmail === normalizedEmail;
                        const isSavingName = updatingMemberNameEmail === normalizedEmail;
                        const nameMutationStatus = memberNameMutationByEmail.get(normalizedEmail);
                        const memberRoleLabel = getMemberRoleLabel(member);
                        const memberRoleClass = memberRoleLabel.toLowerCase();
                        const memberDisplayName = resolveMemberDisplayName(member.name, member.email);

                        return (
                          <tr key={normalizedEmail} className={isSelf ? "is-self" : undefined}>
                            <td>
                              <div className="settings-member-name-cell">
                                <div className="settings-member-name-control">
                                  {isEditingName ? (
                                    <input
                                      className="settings-member-name-input"
                                      value={editingMemberName}
                                      onChange={(event) => setEditingMemberName(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                          event.preventDefault();
                                          handleSaveMemberName(member);
                                        }
                                        if (event.key === "Escape") {
                                          event.preventDefault();
                                          handleCancelEditingMemberName();
                                        }
                                      }}
                                      disabled={isSavingName}
                                      aria-label={`Name for ${member.email}`}
                                    />
                                  ) : (
                                    <button
                                      className="settings-member-name settings-member-name-btn"
                                      onClick={() => handleStartEditingMemberName(member)}
                                      disabled={!canManageCurrentWorkspaceMembers}
                                      title={
                                        canManageCurrentWorkspaceMembers
                                          ? "Edit member name"
                                          : memberDisplayName
                                      }
                                    >
                                      {memberDisplayName}
                                    </button>
                                  )}
                                </div>
                                <div className="settings-member-name-meta">
                                  {nameMutationStatus && (
                                    <span
                                      className={`settings-member-sync-pill settings-member-sync-pill--${nameMutationStatus.status}`}
                                      title={
                                        nameMutationStatus.status === "failed"
                                          ? nameMutationStatus.last_error || "Failed to sync"
                                          : "Waiting to sync"
                                      }
                                    >
                                      {nameMutationStatus.status === "failed" ? "Sync failed" : "Queued"}
                                    </span>
                                  )}
                                  {isSelf && <span className="settings-member-self-pill">You</span>}
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="settings-member-email">{member.email}</div>
                            </td>
                            <td>
                              <span className={`settings-member-role settings-member-role--${memberRoleClass}`}>
                                {memberRoleLabel}
                              </span>
                            </td>
                            <td className="settings-members-table__actions-cell">
                              {isEditingName ? (
                                <>
                                  <button
                                    className="settings-member-action-btn"
                                    onClick={() => handleSaveMemberName(member)}
                                    disabled={isSavingName}
                                  >
                                    {isSavingName ? "Saving..." : "Save"}
                                  </button>
                                  <button
                                    className="settings-member-action-btn"
                                    onClick={handleCancelEditingMemberName}
                                    disabled={isSavingName}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  {canManageCurrentWorkspaceMembers && (
                                    <button
                                      className="settings-member-remove-btn"
                                      onClick={() => handleStartEditingMemberName(member)}
                                      aria-label={`Rename ${member.email}`}
                                      title="Rename member"
                                    >
                                      <EditIcon width={14} height={14} />
                                    </button>
                                  )}
                                  {nameMutationStatus?.status === "failed" && canManageCurrentWorkspaceMembers && (
                                    <button
                                      className="settings-member-action-btn"
                                      onClick={() => handleRetryMemberNameUpdate(member.email)}
                                    >
                                      Retry
                                    </button>
                                  )}
                                  {!isSelf && (
                                    <button
                                      className={`settings-member-remove-btn ${isRemoving ? "is-busy" : ""}`}
                                      onClick={() => handleRemoveMember(member.email)}
                                      disabled={!canManageCurrentWorkspaceMembers || isRemoving}
                                      aria-label={isRemoving ? `Removing ${member.email}` : `Remove ${member.email}`}
                                      title={isRemoving ? "Removing..." : "Remove member"}
                                    >
                                      <TrashIcon width={14} height={14} />
                                    </button>
                                  )}
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
          </SettingsGroup>
        </div>
      )}
    </div>
  );
}
