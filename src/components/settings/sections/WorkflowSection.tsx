import type { JSX } from "react";
import { IconPicker } from "../../IconPicker";
import type { StageConfig, Vault } from "../../../types";
import { LibraryIcon, TrashIcon } from "../../icons";
import { STAGE_COLORS } from "../../../utils/accountStages";

interface FiscalYearConfig {
  enabled: boolean;
  startMonth: number;
  startDay: number;
}

const MIN_HOME_COMING_UP_LIMIT = 1;
const MAX_HOME_COMING_UP_LIMIT = 20;

interface AccountHandoffConfig {
  includeAiSummary: boolean;
  maxRecentSessions: number;
  maxSessionNotes: number;
  maxPinnedResources: number;
  maxComments: number;
  summaryPromptAddendum: string;
  markdownTemplate: string;
}

interface WorkflowSectionProps {
  userInfoEmail?: string;
  activeWorkspaceVault: Vault | null;
  currentWorkspaceDisplayName: string;
  canAccessWorkspaceSection: boolean;
  canEditWorkspaceSettings: boolean;
  canEditAccountStages: boolean;
  fiscalYearConfig: FiscalYearConfig;
  setFiscalYearConfig: (updater: (prev: FiscalYearConfig) => FiscalYearConfig) => void;
  homeComingUpLimit: number;
  setHomeComingUpLimit: (value: number) => void;
  accountStagesDraft: StageConfig[];
  draggedAccountStageIndex: number | null;
  hoveredAccountStageIndex: number | null;
  recentlyReorderedStageIndexes: Set<number>;
  accountStageDropHint: { index: number; placement: "before" | "after" } | null;
  savingAccountStages: boolean;
  hasUnsavedAccountStageChanges: boolean;
  accountStagesError: string | null;
  accountHandoffConfig: AccountHandoffConfig;
  savingAccountHandoffConfig: boolean;
  hasUnsavedAccountHandoffConfigChanges: boolean;
  onAccountStageDragOver: (event: React.DragEvent, index: number) => void;
  onAccountStageDrop: (event: React.DragEvent, index: number) => void;
  onAccountStageRowPointerEnter: (index: number) => void;
  onAccountStageRowPointerLeave: (index: number) => void;
  onAccountStageChange: (index: number, field: keyof StageConfig, value: string) => void;
  onRemoveAccountStage: (index: number) => void;
  onAccountStageDragStart: (event: React.DragEvent, index: number) => void;
  onResetAccountStageDragState: () => void;
  onAddAccountStage: () => void;
  onResetAccountStages: () => void;
  onSaveAccountStages: () => void;
  onAccountHandoffConfigChange: <K extends keyof AccountHandoffConfig>(
    field: K,
    value: AccountHandoffConfig[K]
  ) => void;
  onResetAccountHandoffConfig: () => void;
  onSaveAccountHandoffConfig: () => void;
}

export function WorkflowSection({
  userInfoEmail,
  activeWorkspaceVault,
  currentWorkspaceDisplayName,
  canAccessWorkspaceSection,
  canEditWorkspaceSettings,
  canEditAccountStages,
  fiscalYearConfig,
  setFiscalYearConfig,
  homeComingUpLimit,
  setHomeComingUpLimit,
  accountStagesDraft,
  draggedAccountStageIndex,
  hoveredAccountStageIndex,
  recentlyReorderedStageIndexes,
  accountStageDropHint,
  savingAccountStages,
  hasUnsavedAccountStageChanges,
  accountStagesError,
  onAccountStageDragOver,
  onAccountStageDrop,
  onAccountStageRowPointerEnter,
  onAccountStageRowPointerLeave,
  onAccountStageChange,
  onRemoveAccountStage,
  onAccountStageDragStart,
  onResetAccountStageDragState,
  onAddAccountStage,
  onResetAccountStages,
  onSaveAccountStages,
  accountHandoffConfig,
  savingAccountHandoffConfig,
  hasUnsavedAccountHandoffConfigChanges,
  onAccountHandoffConfigChange,
  onResetAccountHandoffConfig,
  onSaveAccountHandoffConfig,
}: WorkflowSectionProps): JSX.Element {
  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Workflow</h1>
        <p className="settings-members-helper">
          Configure stages and planning cycle for{" "}
          <span className="settings-workspace-chip">
            <LibraryIcon width={12} height={12} />
            <span>{activeWorkspaceVault?.name || currentWorkspaceDisplayName}</span>
          </span>
        </p>
      </div>

      {!userInfoEmail ? (
        <div className="settings-card">
          <div className="settings-empty">
            <p>Sign in to configure workflow settings.</p>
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
          {!canAccessWorkspaceSection && (
            <div className="settings-card">
              <p className="settings-help">
                You have limited access in this workspace. Workflow settings are read-only.
              </p>
            </div>
          )}

          <div className="settings-card">
            <div className="settings-item settings-item--stack">
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Home page coming up</div>
                  <p className="settings-item-description">
                    Choose how many upcoming sessions appear on the home page.
                  </p>
                </div>
                <input
                  className="docs-domain-input"
                  type="number"
                  min={MIN_HOME_COMING_UP_LIMIT}
                  max={MAX_HOME_COMING_UP_LIMIT}
                  value={homeComingUpLimit}
                  disabled={!canEditWorkspaceSettings}
                  onChange={(event) => {
                    const rawValue = Number(event.target.value);
                    if (!Number.isFinite(rawValue)) {
                      return;
                    }
                    setHomeComingUpLimit(
                      Math.min(
                        MAX_HOME_COMING_UP_LIMIT,
                        Math.max(MIN_HOME_COMING_UP_LIMIT, Math.trunc(rawValue)),
                      ),
                    );
                  }}
                />
              </div>
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-item settings-item--stack">
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Custom Fiscal Year</div>
                  <p className="settings-item-description">
                    Use custom fiscal boundaries for Analytics quarter ranges (Q1-Q4, This quarter, Fiscal year).
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    type="checkbox"
                    checked={fiscalYearConfig.enabled}
                    disabled={!canEditWorkspaceSettings}
                    onChange={(event) => {
                      setFiscalYearConfig((prev) => ({
                        ...prev,
                        enabled: event.target.checked,
                      }));
                    }}
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>

              {fiscalYearConfig.enabled && (
                <div className="settings-fiscal-controls">
                  <label className="settings-fiscal-field">
                    <span className="settings-field-label">Start month</span>
                    <select
                      className="settings-fiscal-select"
                      value={fiscalYearConfig.startMonth}
                      disabled={!canEditWorkspaceSettings}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        setFiscalYearConfig((prev) => ({
                          ...prev,
                          startMonth: Number.isFinite(value) ? value : prev.startMonth,
                        }));
                      }}
                    >
                      {[
                        "January",
                        "February",
                        "March",
                        "April",
                        "May",
                        "June",
                        "July",
                        "August",
                        "September",
                        "October",
                        "November",
                        "December",
                      ].map((label, index) => (
                        <option key={label} value={index + 1}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="settings-fiscal-field">
                    <span className="settings-field-label">Start day</span>
                    <select
                      className="settings-fiscal-select"
                      value={fiscalYearConfig.startDay}
                      disabled={!canEditWorkspaceSettings}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        setFiscalYearConfig((prev) => ({
                          ...prev,
                          startDay: Number.isFinite(value) ? value : prev.startDay,
                        }));
                      }}
                    >
                      {Array.from({ length: 28 }, (_, idx) => idx + 1).map((day) => (
                        <option key={day} value={day}>
                          {day}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-item settings-item--stack">
              <div>
                <div className="settings-item-title">Account stages</div>
                <p className="settings-item-description">
                  Configure the stage options used in account filters, pipeline columns, and stage pickers.
                </p>
              </div>

              <div className={`settings-account-stages-list ${draggedAccountStageIndex !== null ? "settings-account-stages-list--dragging" : ""}`}>
                {accountStagesDraft.map((stage, index) => (
                  <div
                    key={`account-stage-${index}`}
                    className={`settings-account-stages-row ${draggedAccountStageIndex === index ? "settings-account-stages-row--dragging" : ""} ${hoveredAccountStageIndex === index ? "settings-account-stages-row--hovered" : ""} ${recentlyReorderedStageIndexes.has(index) ? "settings-account-stages-row--just-moved" : ""} ${accountStageDropHint?.index === index && accountStageDropHint?.placement === "before" ? "settings-account-stages-row--drop-before" : ""} ${accountStageDropHint?.index === index && accountStageDropHint?.placement === "after" ? "settings-account-stages-row--drop-after" : ""}`}
                    data-stage-row-index={index}
                    onDragOver={(event) => onAccountStageDragOver(event, index)}
                    onDrop={(event) => onAccountStageDrop(event, index)}
                    onMouseEnter={() => onAccountStageRowPointerEnter(index)}
                    onMouseLeave={() => onAccountStageRowPointerLeave(index)}
                  >
                    <div className="settings-account-stages-editor">
                      <IconPicker
                        selectedIcon={stage.icon}
                        onSelectIcon={(icon) => onAccountStageChange(index, "icon", icon ?? "circle")}
                        selectedColor={stage.color}
                        onSelectColor={(color) => onAccountStageChange(index, "color", color)}
                        colorOptions={STAGE_COLORS}
                        disabled={!canEditWorkspaceSettings || savingAccountStages}
                        size={14}
                      />
                      <input
                        className="docs-domain-input settings-account-stages-input"
                        value={stage.name}
                        onChange={(event) => onAccountStageChange(index, "name", event.target.value)}
                        disabled={!canEditAccountStages || savingAccountStages}
                        placeholder={`Stage ${index + 1}`}
                      />
                    </div>
                    <div className="settings-account-stages-row-actions">
                      <button
                        className="settings-account-stages-remove"
                        onClick={() => onRemoveAccountStage(index)}
                        disabled={!canEditAccountStages || savingAccountStages || accountStagesDraft.length <= 1}
                        title="Remove stage"
                        aria-label={`Remove stage ${index + 1}`}
                        type="button"
                      >
                        <TrashIcon width={14} height={14} />
                      </button>
                      <button
                        className="settings-account-stages-drag-handle"
                        draggable={canEditAccountStages && !savingAccountStages}
                        onDragStart={(event) => onAccountStageDragStart(event, index)}
                        onDragEnd={(event) => {
                          event.currentTarget.blur();
                          onResetAccountStageDragState();
                        }}
                        disabled={!canEditAccountStages || savingAccountStages}
                        title="Drag to reorder"
                        aria-label={`Reorder stage ${index + 1}`}
                        aria-grabbed={draggedAccountStageIndex === index}
                        type="button"
                      >
                        <span className="settings-account-stages-drag-handle__dots" aria-hidden="true">
                          <span className="settings-account-stages-drag-handle__dot" />
                          <span className="settings-account-stages-drag-handle__dot" />
                          <span className="settings-account-stages-drag-handle__dot" />
                          <span className="settings-account-stages-drag-handle__dot" />
                          <span className="settings-account-stages-drag-handle__dot" />
                          <span className="settings-account-stages-drag-handle__dot" />
                        </span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="settings-account-stages-actions">
                <button
                  className="btn-secondary"
                  onClick={onAddAccountStage}
                  disabled={!canEditAccountStages || savingAccountStages}
                >
                  Add stage
                </button>
                <button
                  className="btn-secondary"
                  onClick={onResetAccountStages}
                  disabled={!canEditAccountStages || savingAccountStages || !hasUnsavedAccountStageChanges}
                >
                  Reset
                </button>
                <button
                  className="btn-primary"
                  onClick={onSaveAccountStages}
                  disabled={!canEditAccountStages || savingAccountStages || !hasUnsavedAccountStageChanges}
                >
                  {savingAccountStages ? "Saving..." : "Save stages"}
                </button>
              </div>

              {accountStagesError && <p className="settings-help settings-account-stages-error">{accountStagesError}</p>}
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-item settings-item--stack">
              <div>
                <div className="settings-item-title">Account handoff export</div>
                <p className="settings-item-description">
                  Configure the full account handoff markdown export: AI summary behavior,
                  included item limits, and the final markdown template.
                </p>
              </div>

              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Include AI summary</div>
                  <p className="settings-item-description">
                    Generate AI executive summary and suggested next steps in the handoff export.
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    type="checkbox"
                    checked={accountHandoffConfig.includeAiSummary}
                    disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                    onChange={(event) =>
                      onAccountHandoffConfigChange("includeAiSummary", event.target.checked)
                    }
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>

              <div className="settings-fiscal-controls">
                <label className="settings-fiscal-field">
                  <span className="settings-field-label">Max recent meetings</span>
                  <input
                    className="docs-domain-input"
                    type="number"
                    min={1}
                    max={100}
                    value={accountHandoffConfig.maxRecentSessions}
                    disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                    onChange={(event) =>
                      onAccountHandoffConfigChange(
                        "maxRecentSessions",
                        Number.isFinite(Number(event.target.value))
                          ? Math.min(100, Math.max(1, Math.trunc(Number(event.target.value))))
                          : accountHandoffConfig.maxRecentSessions
                      )
                    }
                  />
                </label>

                <label className="settings-fiscal-field">
                  <span className="settings-field-label">Max meeting notes</span>
                  <input
                    className="docs-domain-input"
                    type="number"
                    min={1}
                    max={100}
                    value={accountHandoffConfig.maxSessionNotes}
                    disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                    onChange={(event) =>
                      onAccountHandoffConfigChange(
                        "maxSessionNotes",
                        Number.isFinite(Number(event.target.value))
                          ? Math.min(100, Math.max(1, Math.trunc(Number(event.target.value))))
                          : accountHandoffConfig.maxSessionNotes
                      )
                    }
                  />
                </label>

                <label className="settings-fiscal-field">
                  <span className="settings-field-label">Max pinned resources</span>
                  <input
                    className="docs-domain-input"
                    type="number"
                    min={1}
                    max={100}
                    value={accountHandoffConfig.maxPinnedResources}
                    disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                    onChange={(event) =>
                      onAccountHandoffConfigChange(
                        "maxPinnedResources",
                        Number.isFinite(Number(event.target.value))
                          ? Math.min(100, Math.max(1, Math.trunc(Number(event.target.value))))
                          : accountHandoffConfig.maxPinnedResources
                      )
                    }
                  />
                </label>

                <label className="settings-fiscal-field">
                  <span className="settings-field-label">Max comments</span>
                  <input
                    className="docs-domain-input"
                    type="number"
                    min={1}
                    max={100}
                    value={accountHandoffConfig.maxComments}
                    disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                    onChange={(event) =>
                      onAccountHandoffConfigChange(
                        "maxComments",
                        Number.isFinite(Number(event.target.value))
                          ? Math.min(100, Math.max(1, Math.trunc(Number(event.target.value))))
                          : accountHandoffConfig.maxComments
                      )
                    }
                  />
                </label>
              </div>

              <div className="form-group">
                <span className="settings-field-label">AI summary prompt addendum</span>
                <textarea
                  className="paste-textarea"
                  rows={4}
                  value={accountHandoffConfig.summaryPromptAddendum}
                  disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                  placeholder="Optional extra instructions for AI summary generation..."
                  onChange={(event) =>
                    onAccountHandoffConfigChange("summaryPromptAddendum", event.target.value)
                  }
                />
              </div>

              <div className="form-group">
                <span className="settings-field-label">Markdown template</span>
                <p className="settings-item-description">
                  Supported placeholders: {"{{account_name}}"}, {"{{generated_at}}"},
                  {" {{account_snapshot}}"}, {" {{ai_summary}}"}, {" {{suggested_next_steps}}"},
                  {" {{recent_sessions}}"}, {" {{account_notes}}"},
                  {" {{session_note_highlights}}"}, {" {{pinned_resources}}"}, {" {{team_comments}}"}
                </p>
                <textarea
                  className="paste-textarea"
                  rows={14}
                  value={accountHandoffConfig.markdownTemplate}
                  disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig}
                  onChange={(event) =>
                    onAccountHandoffConfigChange("markdownTemplate", event.target.value)
                  }
                />
              </div>

              <div className="settings-account-stages-actions">
                <button
                  className="btn-secondary"
                  onClick={onResetAccountHandoffConfig}
                  disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig || !hasUnsavedAccountHandoffConfigChanges}
                >
                  Reset
                </button>
                <button
                  className="btn-primary"
                  onClick={onSaveAccountHandoffConfig}
                  disabled={!canEditWorkspaceSettings || savingAccountHandoffConfig || !hasUnsavedAccountHandoffConfigChanges}
                >
                  {savingAccountHandoffConfig ? "Saving..." : "Save handoff settings"}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
