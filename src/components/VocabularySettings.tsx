import { useState, useEffect } from "react";
import { invoke } from "../lib/platform";
import { CloseIcon, CloudIcon } from "./icons";
import { toastError, toastSuccess } from "../utils/toastUtils";
import "./VocabularySettings.css";

interface CustomVocabulary {
  terms: string[];
}

const EMPTY_VOCABULARY: CustomVocabulary = {
  terms: [],
};

const normalizeVocabulary = (value: unknown): CustomVocabulary => {
  if (!value || typeof value !== "object") {
    return EMPTY_VOCABULARY;
  }

  const terms = (value as { terms?: unknown }).terms;
  if (!Array.isArray(terms)) {
    return EMPTY_VOCABULARY;
  }

  return {
    terms: terms.filter((term): term is string => typeof term === "string"),
  };
};

export function VocabularySettings() {
  const [vocabulary, setVocabulary] = useState<CustomVocabulary>(
    EMPTY_VOCABULARY
  );

  const [newTerm, setNewTerm] = useState("");
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    loadVocabulary();
  }, []);

  const loadVocabulary = async () => {
    try {
      setIsLoading(true);
      const vocab = await invoke<CustomVocabulary>("get_custom_vocabulary");
      setVocabulary(normalizeVocabulary(vocab));
    } catch (error) {
      console.error("Failed to load vocabulary:", error);
    } finally {
      setIsLoading(false);
    }
  };

  const saveVocabulary = async (updatedVocab: CustomVocabulary) => {
    try {
      await invoke("set_custom_vocabulary", { vocab: updatedVocab });
      toastSuccess("Vocabulary saved");
    } catch (error) {
      console.error("Failed to save vocabulary:", error);
      toastError("Failed to save vocabulary");
    }
  };

  const addTerm = () => {
    if (!newTerm.trim()) {
      return;
    }

    const updatedVocab = {
      terms: [...vocabulary.terms, newTerm.trim()],
    };

    setVocabulary(updatedVocab);
    saveVocabulary(updatedVocab);
    setNewTerm("");
  };

  const removeTerm = (index: number) => {
    const updatedVocab = {
      terms: vocabulary.terms.filter((_, i) => i !== index),
    };

    setVocabulary(updatedVocab);
    saveVocabulary(updatedVocab);
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      addTerm();
    }
  };

  if (isLoading) {
    return (
      <div className="vocabulary-settings loading">Loading vocabulary...</div>
    );
  }

  return (
    <div className="vocabulary-settings">
      <p className="vocabulary-description">
        Add terms to improve transcription accuracy. These terms are sent to
        AssemblyAI to help recognize company names, product names, technical
        jargon, and frequently mentioned names.
      </p>

      <div className="vocabulary-sync-notice">
        <CloudIcon width={14} height={14} />
        <span>
          Vocabulary terms are shared with everyone in your workspace.
        </span>
      </div>

      <div className="vocabulary-input-section">
        <div className="vocabulary-input-row">
          <input
            type="text"
            className="vocabulary-input"
            placeholder="Add a term (e.g., PostgreSQL, Kubernetes, OAuth)"
            value={newTerm}
            onChange={(e) => setNewTerm(e.target.value)}
            onKeyPress={handleKeyPress}
          />
          <button
            className="add-vocabulary-btn"
            onClick={addTerm}
            disabled={!newTerm.trim()}
          >
            Add
          </button>
        </div>

      </div>

      <div className="vocabulary-list">
        {vocabulary.terms.length === 0 ? (
          <div className="empty-state">
            <p>No vocabulary terms added yet.</p>
            <p className="empty-hint">
              Add terms above to improve transcription accuracy.
            </p>
          </div>
        ) : (
          <div className="vocabulary-items">
            {vocabulary.terms.map((term, index) => (
              <div key={index} className="vocabulary-item">
                <span className="vocabulary-term">{term}</span>
                <button
                  className="remove-vocabulary-btn"
                  onClick={() => removeTerm(index)}
                  aria-label={`Remove ${term}`}
                >
                  <CloseIcon width={12} height={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="vocabulary-footer">
        <p className="usage-info">
          <strong>Total terms:</strong> {vocabulary.terms.length}
        </p>
      </div>
    </div>
  );
}
