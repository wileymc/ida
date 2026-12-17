import { WorkspaceNameField, WorkspaceDescriptionField } from "../../../../packages/ui/src/WorkspaceProfileFields";
import { useEffect, useState, type JSX, type RefObject } from "react";
import { CopyButton, type CopyButtonRef } from "../../CopyButton";
import { EditIcon, LibraryIcon, ResetIcon, TrashIcon } from "../../icons";
import type { Vault } from "../../../types";
import { useWorkspaceLogoUrl } from "../../../hooks/useWorkspaceLogoUrl";
import { SettingsGroup, SettingsRow } from "../SettingsPrimitives";
import { WorkspaceNavigationSettings } from "../WorkspaceNavigationSettings";
import { WorkspaceCommentEmailSettings } from "../WorkspaceCommentEmailSettings";
import { AccountFaviconImage } from "../../AccountFaviconImage";

function WorkspaceLogoPreviewContent({
  customLogoUrl,
  domain,
  logoVersion,
  name,
}: {
  customLogoUrl: string | null;
  domain: string | null;
  logoVersion?: string | number | null;
  name: string;
}) {
  const cacheBustedCustomLogoUrl = useWorkspaceLogoUrl(customLogoUrl, logoVersion);
  const [customLogoFailed, setCustomLogoFailed] = useState(false);

  useEffect(() => {
    setCustomLogoFailed(false);
  }, [cacheBustedCustomLogoUrl]);

  if (cacheBustedCustomLogoUrl && !customLogoFailed) {
    return (
      <img
        src={cacheBustedCustomLogoUrl}
        alt={name}
        onError={() => setCustomLogoFailed(true)}
      />
    );
  }

  return (
    <AccountFaviconImage
      domain={domain}
      requestSize={64}
      alt={name}
      fallback={<span>{name.charAt(0).toUpperCase()}</span>}
    />
  );
}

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

interface DeletedVaultInfo {
  vault_id: string;
  name: string;
  org_id?: string | null;
  permission: string;
  deleted_at: number;
  purge_after: number;
  deleted_by?: string | null;
}

interface WorkspaceSectionProps {
  userInfoEmail?: string;
  activeWorkspaceVault: Vault | null;
  currentWorkspaceDisplayName: string;
  canAccessWorkspaceSection: boolean;
  membersVaultId: string;
  isWorkspaceIdCopied: boolean;
  triggerWorkspaceIdCopy: () => void;
  workspaceIdCopyButtonRef: RefObject<CopyButtonRef>;
  handleWorkspaceIdCopied: () => void;
  canEditWorkspaceSettings: boolean;
  canAdministerWorkspace: boolean;
  isUploadingWorkspaceLogo: boolean;
  isWorkspaceLogoDragActive: boolean;
  workspaceLogoInputRef: RefObject<HTMLInputElement>;
  handleWorkspaceLogoDragOver: (event: React.DragEvent<HTMLDivElement>) => void;
  handleWorkspaceLogoDragLeave: (
    event: React.DragEvent<HTMLDivElement>,
  ) => void;
  handleWorkspaceLogoDrop: (event: React.DragEvent<HTMLDivElement>) => void;
  activeWorkspaceDomain: string | null;
  handleResetWorkspaceLogo: () => void;
  handleWorkspaceLogoFileChange: (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => void;
  workspaceNameInput: string;
  setWorkspaceNameInput: (value: string) => void;
  workspaceSlugPrefix: string;
  workspaceSlugInput: string;
  workspaceSlugValidationError: string | null;
  onOpenWorkspaceSlugModal: () => void;
  workspaceDescriptionInput: string;
  setWorkspaceDescriptionInput: (value: string) => void;
  canViewWorkspaceMemberSections: boolean;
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
  resolveMemberDisplayName: (
    name: string | null | undefined,
    email: string,
  ) => string;
  handleStartEditingMemberName: (member: OrgUser) => void;
  handleSaveMemberName: (member: OrgUser) => void;
  handleCancelEditingMemberName: () => void;
  handleRetryMemberNameUpdate: (email: string) => void;
  handleRemoveMember: (email: string) => void;
  isDeletedCloudVaultsLoading: boolean;
  deletedCloudVaults: DeletedVaultInfo[];
  restoringWorkspaceId: string | null;
  handleRestoreDeletedWorkspace: (vault: DeletedVaultInfo) => void;
  canDeleteWorkspace: boolean;
  isDeletingWorkspace: boolean;
  handleDeleteWorkspace: () => void;
}

export function WorkspaceSection({
  userInfoEmail,
  activeWorkspaceVault,
  currentWorkspaceDisplayName,
  canAccessWorkspaceSection,
  membersVaultId,
  isWorkspaceIdCopied,
  triggerWorkspaceIdCopy,
  workspaceIdCopyButtonRef,
  handleWorkspaceIdCopied,
  canEditWorkspaceSettings,
  canAdministerWorkspace,
  isUploadingWorkspaceLogo,
  isWorkspaceLogoDragActive,
  workspaceLogoInputRef,
  handleWorkspaceLogoDragOver,
  handleWorkspaceLogoDragLeave,
  handleWorkspaceLogoDrop,
  activeWorkspaceDomain,
  handleResetWorkspaceLogo,
  handleWorkspaceLogoFileChange,
  workspaceNameInput,
  setWorkspaceNameInput,
  workspaceSlugPrefix,
  workspaceSlugInput,
  workspaceSlugValidationError,
  onOpenWorkspaceSlugModal,
  workspaceDescriptionInput,
  setWorkspaceDescriptionInput,
  canViewWorkspaceMemberSections,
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
  canDeleteWorkspace,
  isDeletingWorkspace,
  handleDeleteWorkspace,
}: WorkspaceSectionProps): JSX.Element {
  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Workspace</h1>
        <p className="settings-members-helper">
          Manage workspace profile and settings in{" "}
          <span className="settings-workspace-chip">
            <LibraryIcon width={12} height={12} />
            <span>
              {activeWorkspaceVault?.name || currentWorkspaceDisplayName}
            </span>
          </span>
        </p>
      </div>

      {!userInfoEmail ? (
        <div className="settings-card">
          <div className="settings-empty">
            <p>Sign in to manage workspace members.</p>
          </div>
        </div>
      ) : !activeWorkspaceVault ? (
        <div className="settings-card">
          <div className="settings-empty">
            <p>No active workspace selected.</p>
          </div>
        </div>
      ) : (
        <>
          <div className="settings-card">
            <SettingsGroup
              heading="Workspace profile"
              description="Update name, description, and branding for this workspace."
            >
              {canAccessWorkspaceSection ? (
                <SettingsRow title="Workspace ID">
                  <div
                    className="settings-workspace-id-row"
                    id="workspace-id-value"
                  >
                    <div
                      className={`settings-workspace-id-value ${isWorkspaceIdCopied ? "copied" : ""}`.trim()}
                      role={membersVaultId ? "button" : undefined}
                      tabIndex={membersVaultId ? 0 : -1}
                      onClick={(event) => {
                        if (
                          (event.target as HTMLElement).closest(
                            ".settings-workspace-id-copy-btn",
                          )
                        ) {
                          return;
                        }
                        triggerWorkspaceIdCopy();
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          triggerWorkspaceIdCopy();
                        }
                      }}
                      aria-label={
                        membersVaultId ? "Copy workspace ID" : "Workspace ID"
                      }
                      title={
                        membersVaultId
                          ? "Click to copy workspace ID"
                          : undefined
                      }
                    >
                      <span className="settings-workspace-id-text">
                        {membersVaultId || "-"}
                      </span>
                      {membersVaultId ? (
                        <CopyButton
                          ref={workspaceIdCopyButtonRef}
                          text={membersVaultId}
                          className="settings-workspace-id-copy-btn"
                          title="Copy workspace ID"
                          successMessage="Workspace ID copied"
                          onCopy={handleWorkspaceIdCopied}
                        />
                      ) : null}
                    </div>
                  </div>
                </SettingsRow>
              ) : (
                <SettingsRow
                  title="Access"
                  description="You have limited access in this workspace. Member management, workspace ID, and delete controls are hidden."
                >
                  <span className="settings-pill">Read-only</span>
                </SettingsRow>
              )}

              <SettingsRow
                title="Workspace logo"
                description="Upload an image or drop it directly on the logo preview."
                controlsClassName="settings-workspace-logo-controls"
              >
                <div className="settings-workspace-profile-row">
                  <div
                    className={`settings-workspace-logo-preview ${canEditWorkspaceSettings && !isUploadingWorkspaceLogo ? "is-interactive" : "is-disabled"} ${isWorkspaceLogoDragActive ? "is-drag-active" : ""}`.trim()}
                    role={canEditWorkspaceSettings ? "button" : undefined}
                    tabIndex={canEditWorkspaceSettings ? 0 : -1}
                    aria-label={
                      canEditWorkspaceSettings
                        ? "Upload workspace logo"
                        : "Workspace logo"
                    }
                    onClick={() => {
                      if (!canEditWorkspaceSettings || isUploadingWorkspaceLogo)
                        return;
                      workspaceLogoInputRef.current?.click();
                    }}
                    onKeyDown={(event) => {
                      if (!canEditWorkspaceSettings || isUploadingWorkspaceLogo)
                        return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        workspaceLogoInputRef.current?.click();
                      }
                    }}
                    onDragOver={handleWorkspaceLogoDragOver}
                    onDragLeave={handleWorkspaceLogoDragLeave}
                    onDrop={handleWorkspaceLogoDrop}
                  >
                    <WorkspaceLogoPreviewContent
                      customLogoUrl={activeWorkspaceVault.logo_url ?? null}
                      domain={activeWorkspaceDomain}
                      logoVersion={activeWorkspaceVault.updated_at}
                      name={activeWorkspaceVault.name}
                    />
                  </div>
                  <div className="settings-workspace-logo-actions">
                    <input
                      ref={workspaceLogoInputRef}
                      type="file"
                      accept=".png,.jpg,.jpeg,.webp,.gif,.avif,image/png,image/jpeg,image/webp,image/gif,image/avif"
                      className="settings-file-input-hidden"
                      onChange={handleWorkspaceLogoFileChange}
                    />
                    {!!activeWorkspaceVault.logo_url && (
                      <button
                        type="button"
                        className="settings-menu-button settings-workspace-logo-reset-button"
                        onClick={(event) => {
                          event.stopPropagation();
                          handleResetWorkspaceLogo();
                        }}
                        disabled={
                          !canEditWorkspaceSettings || isUploadingWorkspaceLogo
                        }
                      >
                        <ResetIcon width={13} height={13} />
                        <span>Use domain favicon</span>
                      </button>
                    )}
                  </div>
                </div>
              </SettingsRow>

              <WorkspaceNameField value={workspaceNameInput} onChange={setWorkspaceNameInput} disabled={!canEditWorkspaceSettings} />

              <SettingsRow title="URL">
                <div className="settings-profile-control-stack">
                  <div
                    id="workspace-slug-input"
                    className={`settings-profile-input settings-workspace-slug-trigger ${
                      canEditWorkspaceSettings ? "" : "is-disabled"
                    }`.trim()}
                    role={canEditWorkspaceSettings ? "button" : undefined}
                    tabIndex={canEditWorkspaceSettings ? 0 : -1}
                    onClick={() => {
                      if (!canEditWorkspaceSettings) return;
                      onOpenWorkspaceSlugModal();
                    }}
                    onKeyDown={(event) => {
                      if (!canEditWorkspaceSettings) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onOpenWorkspaceSlugModal();
                      }
                    }}
                    aria-label={
                      canEditWorkspaceSettings
                        ? "Edit workspace URL slug"
                        : "Workspace URL slug"
                    }
                  >
                    <span className="settings-workspace-slug-prefix muted">
                      {workspaceSlugPrefix}
                    </span>
                    <span
                      className={`settings-workspace-slug-trigger-value ${
                        workspaceSlugInput ? "" : "is-placeholder"
                      }`.trim()}
                    >
                      {workspaceSlugInput || "workspace-slug"}
                    </span>
                    <span
                      className="settings-workspace-slug-trigger-edit-overlay"
                      aria-hidden="true"
                    >
                      <EditIcon
                        width={14}
                        height={14}
                        className="settings-workspace-slug-trigger-edit-icon"
                      />
                    </span>
                  </div>
                  {workspaceSlugValidationError ? (
                    <p className="settings-profile-field-error">
                      {workspaceSlugValidationError}
                    </p>
                  ) : null}
                </div>
              </SettingsRow>

              <WorkspaceDescriptionField value={workspaceDescriptionInput} onChange={setWorkspaceDescriptionInput} disabled={!canEditWorkspaceSettings} />
            </SettingsGroup>
          </div>

          {canAdministerWorkspace && membersVaultId && (
            <WorkspaceCommentEmailSettings key={membersVaultId} workspaceId={membersVaultId} />
          )}

          {canAdministerWorkspace && membersVaultId ? (
            <div className="settings-card">
              <SettingsGroup
                heading="Workspace tabs"
                description="Choose which tabs appear for workspace members and drag them into order."
              >
                <div className="settings-workspace-tabs-editor">
                  <WorkspaceNavigationSettings workspaceId={membersVaultId} />
                </div>
              </SettingsGroup>
            </div>
          ) : null}

          {!canAccessWorkspaceSection ? null : !membersVaultId ? (
            <div className="settings-card">
              <p className="settings-help">No active workspace selected.</p>
            </div>
          ) : (
            <>
              {canViewWorkspaceMemberSections && (
                <div className="settings-card">
                  <SettingsGroup
                    heading="Members"
                    description="Invite teammates and manage workspace access."
                  >
                    <SettingsRow
                      title="Invite member"
                      description="Add teammates to your workspace with configurable permissions."
                      className="settings-standard-row--full"
                      controlsClassName="settings-standard-row-controls--full"
                    >
                      <div className="docs-domain-input-row">
                        <input
                          className="settings-profile-input settings-invite-member-input"
                          type="email"
                          value={inviteEmail}
                          onChange={(event) =>
                            setInviteEmail(event.target.value)
                          }
                          placeholder="teammate@company.com"
                        />
                        <button
                          className="btn-primary"
                          onClick={handleSendWorkspaceInvite}
                          disabled={
                            !canManageCurrentWorkspaceMembers ||
                            isSendingInvite ||
                            !inviteEmail.trim()
                          }
                        >
                          {isSendingInvite
                            ? sendWorkspaceInviteEmail
                              ? "Sending..."
                              : "Adding..."
                            : sendWorkspaceInviteEmail
                              ? "Send Invite"
                              : "Add Member"}
                        </button>
                      </div>
                      <div className="settings-invite-permissions-row">
                        <label className="settings-permission-checkbox">
                          <input
                            type="checkbox"
                            checked={sendWorkspaceInviteEmail}
                            onChange={(event) =>
                              setSendWorkspaceInviteEmail(event.target.checked)
                            }
                            disabled={!canManageCurrentWorkspaceMembers}
                          />
                          <span>Send invite email</span>
                        </label>
                        <label className="settings-permission-checkbox">
                          <input
                            type="checkbox"
                            checked={inviteCanWrite}
                            onChange={(event) =>
                              setInviteCanWrite(event.target.checked)
                            }
                            disabled={!canManageCurrentWorkspaceMembers}
                          />
                          <span>Grant write access</span>
                        </label>
                        <label className="settings-permission-checkbox">
                          <input
                            type="checkbox"
                            checked={inviteCanAdmin}
                            onChange={(event) =>
                              setInviteCanAdmin(event.target.checked)
                            }
                            disabled={!canManageCurrentWorkspaceMembers}
                          />
                          <span>Grant admin access</span>
                        </label>
                      </div>
                    </SettingsRow>

                    <SettingsRow
                      title="Current members"
                      description={`${currentWorkspaceDisplayName} members and roles.`}
                      className="settings-standard-row--full"
                      controlsClassName="settings-standard-row-controls--full"
                    >
                      <div className="settings-members-inline-header">
                        <span className="settings-pill">
                          {workspaceMembersCount} members
                        </span>
                      </div>
                      {isWorkspaceMembersLoading ? (
                        <p className="settings-help">Loading members...</p>
                      ) : displayedWorkspaceMembers.length === 0 ? (
                        <p className="settings-help">
                          No members found for this workspace.
                        </p>
                      ) : (
                        <div className="settings-members-table-wrap">
                          <table className="settings-members-table">
                            <thead>
                              <tr>
                                <th>Name</th>
                                <th>Email</th>
                                <th>Role</th>
                                <th className="settings-members-table__actions-heading">
                                  Actions
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {displayedWorkspaceMembers.map((member) => {
                                const normalizedEmail =
                                  member.email.toLowerCase();
                                const isSelf =
                                  userInfoEmail?.toLowerCase() ===
                                  normalizedEmail;
                                const isRemoving =
                                  removingMemberEmail === normalizedEmail;
                                const isEditingName =
                                  editingMemberEmail === normalizedEmail;
                                const isSavingName =
                                  updatingMemberNameEmail === normalizedEmail;
                                const nameMutationStatus =
                                  memberNameMutationByEmail.get(
                                    normalizedEmail,
                                  );
                                const memberRoleLabel =
                                  getMemberRoleLabel(member);
                                const memberRoleClass =
                                  memberRoleLabel.toLowerCase();
                                const memberDisplayName =
                                  resolveMemberDisplayName(
                                    member.name,
                                    member.email,
                                  );

                                return (
                                  <tr
                                    key={normalizedEmail}
                                    className={isSelf ? "is-self" : undefined}
                                  >
                                    <td>
                                      <div className="settings-member-name-cell">
                                        <div className="settings-member-name-control">
                                          {isEditingName ? (
                                            <input
                                              className="settings-member-name-input"
                                              value={editingMemberName}
                                              onChange={(event) =>
                                                setEditingMemberName(
                                                  event.target.value,
                                                )
                                              }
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
                                              onClick={() =>
                                                handleStartEditingMemberName(
                                                  member,
                                                )
                                              }
                                              disabled={
                                                !canManageCurrentWorkspaceMembers
                                              }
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
                                                nameMutationStatus.status ===
                                                "failed"
                                                  ? nameMutationStatus.last_error ||
                                                    "Failed to sync"
                                                  : "Waiting to sync"
                                              }
                                            >
                                              {nameMutationStatus.status ===
                                              "failed"
                                                ? "Sync failed"
                                                : "Queued"}
                                            </span>
                                          )}
                                          {isSelf && (
                                            <span className="settings-member-self-pill">
                                              You
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    </td>
                                    <td>
                                      <div className="settings-member-email">
                                        {member.email}
                                      </div>
                                    </td>
                                    <td>
                                      <span
                                        className={`settings-member-role settings-member-role--${memberRoleClass}`}
                                      >
                                        {memberRoleLabel}
                                      </span>
                                    </td>
                                    <td className="settings-members-table__actions-cell">
                                      {isEditingName ? (
                                        <>
                                          <button
                                            className="settings-member-action-btn"
                                            onClick={() =>
                                              handleSaveMemberName(member)
                                            }
                                            disabled={isSavingName}
                                          >
                                            {isSavingName
                                              ? "Saving..."
                                              : "Save"}
                                          </button>
                                          <button
                                            className="settings-member-action-btn"
                                            onClick={
                                              handleCancelEditingMemberName
                                            }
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
                                              onClick={() =>
                                                handleStartEditingMemberName(
                                                  member,
                                                )
                                              }
                                              aria-label={`Rename ${member.email}`}
                                              title="Rename member"
                                            >
                                              <EditIcon
                                                width={14}
                                                height={14}
                                              />
                                            </button>
                                          )}
                                          {nameMutationStatus?.status ===
                                            "failed" &&
                                            canManageCurrentWorkspaceMembers && (
                                              <button
                                                className="settings-member-action-btn"
                                                onClick={() =>
                                                  handleRetryMemberNameUpdate(
                                                    member.email,
                                                  )
                                                }
                                              >
                                                Retry
                                              </button>
                                            )}
                                          {!isSelf && (
                                            <button
                                              className={`settings-member-remove-btn ${isRemoving ? "is-busy" : ""}`}
                                              onClick={() =>
                                                handleRemoveMember(member.email)
                                              }
                                              disabled={
                                                !canManageCurrentWorkspaceMembers ||
                                                isRemoving
                                              }
                                              aria-label={
                                                isRemoving
                                                  ? `Removing ${member.email}`
                                                  : `Remove ${member.email}`
                                              }
                                              title={
                                                isRemoving
                                                  ? "Removing..."
                                                  : "Remove member"
                                              }
                                            >
                                              <TrashIcon
                                                width={14}
                                                height={14}
                                              />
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
                    </SettingsRow>
                  </SettingsGroup>
                </div>
              )}

              <div className="settings-card">
                <SettingsGroup heading="Danger zone">
                  <SettingsRow
                    title="Delete workspace"
                    description={
                      activeWorkspaceVault
                        ? activeWorkspaceVault.org_id
                          ? "Shared workspaces require workspace admin access"
                          : "Schedule deletion of this workspace"
                        : "No active workspace selected."
                    }
                    className="settings-danger-zone-row"
                    controlsClassName="settings-danger-zone-controls"
                  >
                    <button
                      className="settings-menu-button settings-menu-button--danger"
                      onClick={handleDeleteWorkspace}
                      disabled={
                        !activeWorkspaceVault ||
                        !canDeleteWorkspace ||
                        isDeletingWorkspace
                      }
                    >
                      {isDeletingWorkspace ? "Deleting..." : "Delete Workspace"}
                    </button>
                  </SettingsRow>
                </SettingsGroup>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
