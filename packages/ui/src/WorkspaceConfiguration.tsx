import { useEffect, useState } from "react";
import { LuPencil, LuTrash2 } from "react-icons/lu";
import { SettingsGroup, SettingsRow } from "./SettingsPrimitives";
import { WorkspaceNameField, WorkspaceDescriptionField } from "./WorkspaceProfileFields";

export type WorkspaceRole = "viewer" | "editor" | "admin";
export interface WorkspaceMember { email: string; name: string; role: WorkspaceRole }
export interface WorkspaceConfigurationData { id: string; name: string; description: string; members: WorkspaceMember[]; can_admin: boolean }
interface Props {
  workspace: WorkspaceConfigurationData;
  currentEmail: string;
  busy: boolean;
  onSave: (name: string, description: string) => Promise<boolean>;
  onAddMember: (member: WorkspaceMember) => Promise<boolean>;
  onUpdateMember: (member: WorkspaceMember) => Promise<boolean>;
  onRemoveMember: (member: WorkspaceMember) => Promise<boolean>;
}
const roles = <><option value="viewer">Viewer</option><option value="editor">Editor</option><option value="admin">Admin</option></>;
function MemberRow({ member, self, disabled, onUpdate, onRemove }: { member: WorkspaceMember; self: boolean; disabled: boolean; onUpdate: Props["onUpdateMember"]; onRemove: Props["onRemoveMember"] }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(member.name);
  const [role, setRole] = useState(member.role);
  return <tr className={self ? "is-self" : undefined}>
    <td><div className="settings-member-name-cell"><div className="settings-member-name-control">{editing ? <input aria-label={`Name for ${member.email}`} className="settings-member-name-input" value={name} onChange={e => setName(e.target.value)} maxLength={120} disabled={disabled} /> : <button type="button" className="settings-member-name settings-member-name-btn" title="Edit member name" disabled={disabled} onClick={() => { setName(member.name); setRole(member.role); setEditing(true); }}>{member.name || member.email.split("@")[0]}</button>}</div><div className="settings-member-name-meta">{self && <span className="settings-member-self-pill">You</span>}</div></div></td>
    <td><div className="settings-member-email" title={member.email}>{member.email}</div></td>
    <td>{editing ? <select aria-label={`Role for ${member.email}`} className="settings-profile-input" value={role} onChange={e => setRole(e.target.value as WorkspaceRole)} disabled={disabled}>{roles}</select> : <span className={`settings-member-role settings-member-role--${member.role}`}>{member.role === "admin" ? "Admin" : member.role === "editor" ? "Editor" : "Viewer"}</span>}</td>
    <td className="settings-members-table__actions-cell">{editing ? <><button type="button" className="settings-member-action-btn" disabled={disabled} onClick={async () => { if (await onUpdate({ ...member, name, role })) setEditing(false); }}>Save</button><button type="button" className="settings-member-action-btn" disabled={disabled} onClick={() => setEditing(false)}>Cancel</button></> : <><button type="button" className="settings-member-remove-btn" aria-label={`Edit ${member.email}`} title="Edit member" disabled={disabled} onClick={() => { setName(member.name); setRole(member.role); setEditing(true); }}><LuPencil size={14}/></button>{!self && <button type="button" className="settings-member-remove-btn" aria-label={`Remove ${member.email}`} title="Remove member" disabled={disabled} onClick={() => void onRemove(member)}><LuTrash2 size={14}/></button>}</>}</td>
  </tr>;
}
/** IDA workspace profile fields and member-management patterns, with host-owned persistence. */
export function WorkspaceConfiguration({ workspace, currentEmail, busy, onSave, onAddMember, onUpdateMember, onRemoveMember }: Props) {
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("editor");
  useEffect(() => { setName(workspace.name); setDescription(workspace.description); }, [workspace.id, workspace.name, workspace.description]);
  const disabled = busy || !workspace.can_admin;
  const dirty = name.trim() !== workspace.name || description.trim() !== workspace.description;
  return <div className="settings-page">
    <div className="settings-page-header"><h1>Workspace</h1><p className="settings-members-helper">Manage workspace profile and settings in <span className="settings-workspace-chip">{workspace.name}</span></p></div>
    {!workspace.can_admin && <p className="settings-help">Only workspace admins can change settings and manage members.</p>}
    <form className="settings-card" onSubmit={event => { event.preventDefault(); void onSave(name.trim(), description.trim()); }}>
      <SettingsGroup heading="Workspace profile"><WorkspaceNameField value={name} onChange={setName} disabled={disabled}/><WorkspaceDescriptionField value={description} onChange={setDescription} disabled={disabled}/>
        <SettingsRow title="Workspace ID"><code>{workspace.id}</code></SettingsRow>
        {workspace.can_admin && <SettingsRow><button className="settings-menu-button" disabled={disabled || !dirty || !name.trim() || name.trim().length > 120 || description.trim().length > 2000}>Save workspace</button></SettingsRow>}
      </SettingsGroup>
    </form>
    <div className="settings-card foundation-workspace-members"><SettingsGroup heading="Members" description="Add teammates and manage workspace access.">
      {workspace.can_admin && <SettingsRow title="Add member" description="Add their Google sign-in email, then share this app’s link." className="settings-standard-row--full" controlsClassName="settings-standard-row-controls--full">
        <form className="foundation-workspace-member-form" onSubmit={async event => { event.preventDefault(); if (await onAddMember({email:email.trim(), name:"", role})) { setEmail(""); setRole("editor"); } }}>
          <div className="docs-domain-input-row">
            <input className="settings-profile-input settings-invite-member-input" type="email" aria-label="Member email" placeholder="teammate@company.com" value={email} onChange={e => setEmail(e.target.value)} maxLength={254} required disabled={disabled}/>
            <button className="btn-primary" disabled={disabled || !email.trim()}>Add member</button>
          </div>
          <div className="settings-invite-permissions-row">
            <label className="settings-permission-checkbox"><input type="checkbox" checked={role !== "viewer"} onChange={event => setRole(event.target.checked ? "editor" : "viewer")} disabled={disabled}/><span>Grant write access</span></label>
            <label className="settings-permission-checkbox"><input type="checkbox" checked={role === "admin"} onChange={event => setRole(event.target.checked ? "admin" : "editor")} disabled={disabled}/><span>Grant admin access</span></label>
          </div>
        </form>
      </SettingsRow>}
      <SettingsRow title="Current members" description={`${workspace.name} members and roles.`} className="settings-standard-row--full" controlsClassName="settings-standard-row-controls--full">
        <div className="settings-members-inline-header"><span className="settings-pill">{workspace.members.length} {workspace.members.length === 1 ? "member" : "members"}</span></div>
        <div className="settings-members-table-wrap"><table className="settings-members-table"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th className="settings-members-table__actions-heading">Actions</th></tr></thead><tbody>{workspace.members.map(member => <MemberRow key={member.email} member={member} self={member.email.toLowerCase() === currentEmail.toLowerCase()} disabled={disabled} onUpdate={onUpdateMember} onRemove={onRemoveMember}/>)}</tbody></table></div>
      </SettingsRow>
    </SettingsGroup></div>
  </div>;
}
