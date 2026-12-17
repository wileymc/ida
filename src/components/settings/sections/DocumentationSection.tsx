import type { JSX } from "react";
import type { KeywordTrigger, TriggerSuggestion } from "../../../types";
import { RecommendationsIcon, TrashIcon } from "../../icons";

interface DocumentationSectionProps {
  docsBaseUrlInput: string;
  docsBaseUrl: string;
  setDocsBaseUrlInput: (value: string) => void;
  handleSaveDocsBaseUrl: () => void;
  savingDocsBaseUrl: boolean;
  instantRecsEnabled: boolean | null;
  handleToggleInstantRecommendations: (enabled: boolean) => void;
  savingRecommendationSettings: boolean;
  recommendationSettingsLoading: boolean;
  newTriggerKeywords: string;
  setNewTriggerKeywords: (value: string) => void;
  newTriggerFtsQuery: string;
  setNewTriggerFtsQuery: (value: string) => void;
  handleCreateTrigger: () => void;
  savingTrigger: boolean;
  triggersLoading: boolean;
  keywordTriggers: KeywordTrigger[];
  triggerSuggestions: TriggerSuggestion[];
  suggestionsLoading: boolean;
  handleLoadSuggestions: () => void;
  editingTrigger: KeywordTrigger | null;
  setEditingTrigger: (trigger: KeywordTrigger | null) => void;
  handleUpdateTrigger: (trigger: KeywordTrigger) => void;
  handleToggleTrigger: (trigger: KeywordTrigger) => void;
  handleDeleteTrigger: (id: string) => void;
  handleAddSuggestion: (suggestion: TriggerSuggestion) => void;
  handleClearTriggers: () => void;
}

export function DocumentationSection({
  docsBaseUrlInput,
  docsBaseUrl,
  setDocsBaseUrlInput,
  handleSaveDocsBaseUrl,
  savingDocsBaseUrl,
  instantRecsEnabled,
  handleToggleInstantRecommendations,
  savingRecommendationSettings,
  recommendationSettingsLoading,
  newTriggerKeywords,
  setNewTriggerKeywords,
  newTriggerFtsQuery,
  setNewTriggerFtsQuery,
  handleCreateTrigger,
  savingTrigger,
  triggersLoading,
  keywordTriggers,
  triggerSuggestions,
  suggestionsLoading,
  handleLoadSuggestions,
  editingTrigger,
  setEditingTrigger,
  handleUpdateTrigger,
  handleToggleTrigger,
  handleDeleteTrigger,
  handleAddSuggestion,
  handleClearTriggers,
}: DocumentationSectionProps): JSX.Element {
  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Documentation</h1>
        <p>Indexing status and local knowledge base stats.</p>
      </div>

      <div className="docs-domain-card">
        <h2 className="settings-item-title">Documentation Url</h2>
        <p className="settings-item-description">
          Set the Docs Base URL to your published docs root:
        </p>

        <div className="docs-domain-input-row docs-domain-input-row--offset-top">
          <input
            id="docs-base-url"
            type="text"
            value={docsBaseUrlInput}
            onChange={(e) => setDocsBaseUrlInput(e.target.value)}
            placeholder="https://docs.example.com"
            className="docs-domain-input"
          />
          <button
            type="button"
            className="btn-primary"
            onClick={handleSaveDocsBaseUrl}
            disabled={savingDocsBaseUrl || docsBaseUrlInput === docsBaseUrl}
          >
            {savingDocsBaseUrl ? "Saving..." : "Save"}
          </button>
          {docsBaseUrlInput && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setDocsBaseUrlInput("")}
              disabled={savingDocsBaseUrl}
              title="Clear"
            >
              x
            </button>
          )}
        </div>

        <div className="docs-domain-example">
          <code>docs/guides/setup.md</code>
          <span className="docs-domain-arrow">-&gt;</span>
          <code>https://example.com/docs/guides/setup</code>
        </div>
        <p className="docs-domain-note">
          Leave blank to show file paths only - search still works, but sources will not include clickable URLs.
        </p>
      </div>

      <div className="settings-card">
        <div className="settings-item">
          <div>
            <div className="settings-item-title">Instant keyword recommendations</div>
            <p className="settings-item-description">
              Use local FTS to surface relevant docs immediately when key terms are detected, without LLM calls.
            </p>
          </div>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={instantRecsEnabled ?? true}
              onChange={(e) => handleToggleInstantRecommendations(e.target.checked)}
              disabled={savingRecommendationSettings || recommendationSettingsLoading}
            />
            <span className="settings-toggle-slider" />
          </label>
        </div>
        {recommendationSettingsLoading && (
          <p className="settings-help">Loading recommendation settings...</p>
        )}
      </div>

      {instantRecsEnabled && (
        <div className="settings-card">
          <div className="settings-item-title settings-item-title--tight">Keyword Triggers</div>
          <p className="settings-item-description settings-item-description--spaced">
            When these keywords are detected, docs matching the search query are shown instantly.
          </p>

          <div className="keyword-trigger-add-row docs-domain-input-row keyword-trigger-add-row--framed">
            <input
              type="text"
              className="docs-domain-input"
              placeholder="Keywords (comma-separated)"
              value={newTriggerKeywords}
              onChange={(e) => setNewTriggerKeywords(e.target.value)}
            />
            <span className="settings-arrow-text">-&gt;</span>
            <input
              type="text"
              className="docs-domain-input"
              placeholder="Search query"
              value={newTriggerFtsQuery}
              onChange={(e) => setNewTriggerFtsQuery(e.target.value)}
            />
            <button
              className="btn-primary"
              onClick={handleCreateTrigger}
              disabled={savingTrigger || !newTriggerKeywords.trim() || !newTriggerFtsQuery.trim()}
            >
              Add
            </button>
          </div>

          {triggersLoading ? (
            <p className="settings-help">Loading...</p>
          ) : keywordTriggers.length === 0 && triggerSuggestions.length === 0 && !suggestionsLoading ? (
            <div className="settings-empty-state-card">
              <p className="settings-empty-state-title">
                No triggers defined yet
              </p>
              <p className="settings-empty-state-description">
                Add one above, or get AI suggestions based on your indexed docs.
              </p>
              <button
                className="btn-primary settings-button-with-icon"
                onClick={handleLoadSuggestions}
                disabled={suggestionsLoading}
              >
                <span className="settings-icon-accent"><RecommendationsIcon width={14} height={14} /></span> Generate Suggestions
              </button>
            </div>
          ) : keywordTriggers.length > 0 ? (
            <div className="keyword-triggers-list">
              {keywordTriggers.map((trigger) => (
                <div
                  key={trigger.id}
                  className={`keyword-trigger-item ${trigger.enabled ? "" : "keyword-trigger-item--disabled"}`.trim()}
                >
                  {editingTrigger?.id === trigger.id ? (
                    <div className="docs-domain-input-row keyword-trigger-edit-row">
                      <input
                        type="text"
                        className="docs-domain-input"
                        placeholder="Keywords"
                        value={editingTrigger.keywords.join(", ")}
                        onChange={(e) => setEditingTrigger({
                          ...editingTrigger,
                          keywords: e.target.value.split(",").map((k) => k.trim()).filter((k) => k),
                        })}
                      />
                      <span className="settings-arrow-text">-&gt;</span>
                      <input
                        type="text"
                        className="docs-domain-input"
                        placeholder="Search query"
                        value={editingTrigger.fts_query}
                        onChange={(e) => setEditingTrigger({ ...editingTrigger, fts_query: e.target.value })}
                      />
                      <button
                        className="btn-ghost settings-btn-compact"
                        onClick={() => setEditingTrigger(null)}
                      >
                        Cancel
                      </button>
                      <button
                        className="btn-primary settings-btn-compact"
                        onClick={() => handleUpdateTrigger(editingTrigger)}
                        disabled={savingTrigger}
                      >
                        Save
                      </button>
                    </div>
                  ) : (
                    <>
                      <label className="settings-toggle settings-toggle--compact">
                        <input
                          type="checkbox"
                          checked={trigger.enabled}
                          onChange={() => handleToggleTrigger(trigger)}
                        />
                        <span className="settings-toggle-slider" />
                      </label>
                      <span className="keyword-trigger-keywords">
                        {trigger.keywords.join(", ")}
                      </span>
                      <span className="settings-arrow-text settings-arrow-text--small">-&gt;</span>
                      <code className="settings-inline-code keyword-trigger-query">
                        {trigger.fts_query}
                      </code>
                      <button
                        className="btn-ghost settings-trigger-icon-btn"
                        onClick={() => setEditingTrigger(trigger)}
                        title="Edit"
                      >
                        ✎
                      </button>
                      <button
                        className="btn-ghost settings-trigger-icon-btn"
                        onClick={() => handleDeleteTrigger(trigger.id)}
                        title="Delete"
                      >
                        <TrashIcon width={12} height={12} />
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {suggestionsLoading && (
            <div className="settings-empty-state-card">
              <p className="settings-empty-state-loading">
                <span className="settings-icon-accent"><RecommendationsIcon width={14} height={14} /></span> Generating suggestions...
              </p>
            </div>
          )}

          {triggerSuggestions.length > 0 && (
            <div className={`keyword-trigger-suggestions-card ${keywordTriggers.length > 0 ? "keyword-trigger-suggestions-card--spaced" : ""}`.trim()}>
              <div className="keyword-trigger-suggestions-header">
                <span className="settings-icon-accent"><RecommendationsIcon width={12} height={12} /></span> Suggested
              </div>
              <div className="keyword-trigger-suggestions-list">
                {triggerSuggestions.map((suggestion, idx) => (
                  <div
                    key={idx}
                    className="keyword-trigger-suggestion-item"
                  >
                    <span className="keyword-trigger-keywords">
                      {suggestion.keywords.join(", ")}
                    </span>
                    <span className="settings-arrow-text settings-arrow-text--small">-&gt;</span>
                    <code className="settings-inline-code">
                      {suggestion.fts_query}
                    </code>
                    <button
                      className="btn-primary settings-btn-compact settings-btn-compact--tiny"
                      onClick={() => handleAddSuggestion(suggestion)}
                      disabled={savingTrigger}
                    >
                      Add
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {keywordTriggers.length > 0 && (
            <div className="keyword-trigger-footer-actions">
              <button
                className="settings-button settings-button-with-icon settings-button--compact"
                onClick={handleLoadSuggestions}
                disabled={suggestionsLoading}
              >
                <span className="settings-icon-accent"><RecommendationsIcon width={12} height={12} /></span>
                {suggestionsLoading ? "Generating..." : "Get Suggestions"}
              </button>
              <button
                className="btn-ghost settings-btn-ghost-muted"
                onClick={handleClearTriggers}
                disabled={triggersLoading}
              >
                Clear All
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
