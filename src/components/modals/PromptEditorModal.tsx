import { SystemPromptIcon, CloseIcon } from "../icons";

interface PromptEditorModalProps {
  editedPrompt: string;
  setEditedPrompt: (value: string) => void;
  onSave: () => Promise<void>;
  onReset: () => Promise<void>;
  onClose: () => void;
}

export function PromptEditorModal({
  editedPrompt,
  setEditedPrompt,
  onSave,
  onReset,
  onClose,
}: PromptEditorModalProps) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content prompt-editor-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <SystemPromptIcon width={18} height={18} /> Edit System Prompt
          </h3>
          <button onClick={onClose} className="modal-close" aria-label="Close">
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form
          className="paste-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSave();
          }}
        >
          <p className="form-help">
            Customize how Ida behaves and responds. This prompt defines its
            role, capabilities, and response style.
          </p>
          <div className="form-group">
            <textarea
              value={editedPrompt}
              onChange={(e) => setEditedPrompt(e.target.value)}
              className="paste-textarea"
              placeholder="Enter system prompt..."
              rows={16}
            />
          </div>
          <div className="modal-footer">
            <button type="button" onClick={onReset} className="btn-secondary">
              Reset to Default
            </button>
            <div className="button-group">
              <button
                type="button"
                onClick={onClose}
                className="btn-secondary btn-cancel"
              >
                Cancel
              </button>
              <button type="submit" className="btn-primary">
                Save Changes
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
