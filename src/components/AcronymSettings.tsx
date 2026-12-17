import { useState, useEffect } from "react";
import { invoke } from "../lib/platform";
import { CloseIcon, CloudIcon } from "./icons";
import { toastError, toastSuccess } from "../utils/toastUtils";
import "./AcronymSettings.css";

interface Acronyms {
  mappings: Record<string, string>;
}

const EMPTY_ACRONYMS: Acronyms = {
  mappings: {},
};

const normalizeAcronyms = (value: unknown): Acronyms => {
  if (!value || typeof value !== "object") {
    return EMPTY_ACRONYMS;
  }

  const mappings = (value as { mappings?: unknown }).mappings;
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) {
    return EMPTY_ACRONYMS;
  }

  return {
    mappings: Object.fromEntries(
      Object.entries(mappings).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    ),
  };
};

export function AcronymSettings() {
  const [acronyms, setAcronyms] = useState<Acronyms>(EMPTY_ACRONYMS);
  const [newAcronym, setNewAcronym] = useState("");
  const [newExpansion, setNewExpansion] = useState("");
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    loadAcronyms();
  }, []);

  const loadAcronyms = async () => {
    try {
      setIsLoading(true);
      const data = await invoke<Acronyms>("get_acronyms");
      setAcronyms(normalizeAcronyms(data));
    } catch (error) {
      console.error("Failed to load acronyms:", error);
    } finally {
      setIsLoading(false);
    }
  };

  const saveAcronyms = async (updatedAcronyms: Acronyms) => {
    try {
      await invoke("set_acronyms", { acronymsData: updatedAcronyms });
      toastSuccess("Acronyms saved");
    } catch (error) {
      console.error("Failed to save acronyms:", error);
      toastError("Failed to save acronyms");
    }
  };

  const addAcronym = () => {
    const trimmedAcronym = newAcronym.trim().toUpperCase();
    const trimmedExpansion = newExpansion.trim();

    if (!trimmedAcronym || !trimmedExpansion) {
      return;
    }

    const updatedAcronyms = {
      mappings: {
        ...acronyms.mappings,
        [trimmedAcronym]: trimmedExpansion,
      },
    };

    setAcronyms(updatedAcronyms);
    saveAcronyms(updatedAcronyms);
    setNewAcronym("");
    setNewExpansion("");
  };

  const removeAcronym = (acronym: string) => {
    const updatedMappings = { ...acronyms.mappings };
    delete updatedMappings[acronym];

    const updatedAcronyms = { mappings: updatedMappings };
    setAcronyms(updatedAcronyms);
    saveAcronyms(updatedAcronyms);
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      addAcronym();
    }
  };

  if (isLoading) {
    return <div className="acronym-settings loading">Loading acronyms...</div>;
  }

  const sortedAcronyms = Object.entries(acronyms.mappings).sort((a, b) =>
    a[0].localeCompare(b[0])
  );

  return (
    <div className="acronym-settings">
      <p className="acronym-description">
        Define acronyms that will be automatically expanded in chat messages.
        For example, "QRS" can be expanded to "Query Reporting Service".
      </p>

      <div className="acronym-sync-notice">
        <CloudIcon width={14} height={14} />
        <span>
          Acronyms are shared with everyone in your workspace.
        </span>
      </div>

      <div className="acronym-input-section">
        <div className="acronym-input-row">
          <input
            type="text"
            className="acronym-input"
            placeholder="Acronym (e.g., QRS)"
            value={newAcronym}
            onChange={(e) => setNewAcronym(e.target.value)}
            onKeyPress={handleKeyPress}
          />
          <input
            type="text"
            className="expansion-input"
            placeholder="Full expansion (e.g., Query Reporting Service)"
            value={newExpansion}
            onChange={(e) => setNewExpansion(e.target.value)}
            onKeyPress={handleKeyPress}
          />
          <button
            className="add-acronym-btn"
            onClick={addAcronym}
            disabled={!newAcronym.trim() || !newExpansion.trim()}
          >
            Add
          </button>
        </div>

      </div>

      <div className="acronyms-list">
        {sortedAcronyms.length === 0 ? (
          <div className="empty-state">
            <p>No acronyms defined yet.</p>
            <p className="empty-hint">
              Add your first acronym above to get started.
            </p>
          </div>
        ) : (
          <div className="acronym-items">
            {sortedAcronyms.map(([acronym, expansion]) => (
              <div key={acronym} className="acronym-item">
                <div className="acronym-content">
                  <span className="acronym-label">{acronym}</span>
                  <span className="acronym-arrow">→</span>
                  <span className="acronym-expansion">{expansion}</span>
                </div>
                <button
                  className="remove-acronym-btn"
                  onClick={() => removeAcronym(acronym)}
                  aria-label={`Remove ${acronym}`}
                >
                  <CloseIcon width={12} height={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="acronym-footer">
        <p className="usage-info">
          <strong>Total acronyms:</strong> {sortedAcronyms.length}
        </p>
      </div>
    </div>
  );
}
