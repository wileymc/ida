import { BeakerIcon, CloseIcon } from "../icons";

interface TestModalProps {
  testInput: string;
  setTestInput: (value: string) => void;
  onSubmit: (e: React.FormEvent) => Promise<void>;
  onClose: () => void;
}

export function TestModal({
  testInput,
  setTestInput,
  onSubmit,
  onClose,
}: TestModalProps) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content test-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <BeakerIcon width={18} height={18} /> Inject Test Transcription
          </h3>
          <button onClick={onClose} className="modal-close" aria-label="Close">
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form onSubmit={onSubmit} className="paste-form">
          <p className="form-help">
            Type or paste text to inject as transcription. This will be added to
            the live transcription panel as if it was captured from audio.
          </p>
          <div className="form-group">
            <textarea
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              placeholder="Type or paste text to inject as transcription..."
              className="paste-textarea"
              autoFocus
              rows={8}
            />
          </div>
          <div className="modal-footer">
            <button
              type="button"
              className="btn-secondary btn-cancel"
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={!testInput.trim()}
            >
              Inject
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
