import { SettingsRow } from "./SettingsPrimitives";

export function WorkspaceNameField({ value, onChange, disabled = false }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return <SettingsRow title="Workspace name"><input id="workspace-name-input" aria-label="Workspace name" className="settings-profile-input" value={value} onChange={event => onChange(event.target.value)} disabled={disabled} placeholder="Workspace name" /></SettingsRow>;
}
export function WorkspaceDescriptionField({ value, onChange, disabled = false }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return <SettingsRow title="Description" description="Optional context for teammates using this workspace."><input id="workspace-description-input" aria-label="Workspace description" className="settings-profile-input" value={value} onChange={event => onChange(event.target.value)} disabled={disabled} placeholder="Optional workspace description" /></SettingsRow>;
}
