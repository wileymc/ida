import { FolderSelector } from "../FolderSelector";
import { ClipboardIcon, CloseIcon } from "../icons";

interface TextPasteModalProps {
  pasteTitle: string;
  setPasteTitle: (value: string) => void;
  pasteText: string;
  setPasteText: (value: string) => void;
  folder?: string | null;
  setFolder?: (value: string | null) => void;
  isIndexing: boolean;
  onSubmit: (e: React.FormEvent) => Promise<void>;
  onClose: () => void;
}

export function TextPasteModal({
  pasteTitle,
  setPasteTitle,
  pasteText,
  setPasteText,
  folder,
  setFolder,
  isIndexing,
  onSubmit,
  onClose,
}: TextPasteModalProps) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content modal-content--allow-overflow"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <ClipboardIcon width={18} height={18} /> Index Pasted Text
          </h2>
          <button
            onClick={onClose}
            className="modal-close-btn"
            aria-label="Close"
          >
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form onSubmit={onSubmit} className="paste-form">
          <div className="form-group">
            <label htmlFor="paste-title">Title</label>
            <input
              id="paste-title"
              type="text"
              value={pasteTitle}
              onChange={(e) => setPasteTitle(e.target.value)}
              placeholder="Enter a descriptive title..."
              className="paste-input"
              autoFocus
            />
          </div>
          <div className="form-group">
            <label htmlFor="paste-text">Content</label>
            <textarea
              id="paste-text"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder="Paste your text content here..."
              className="paste-textarea"
              rows={12}
            />
          </div>

          {folder !== undefined && setFolder && (
            <FolderSelector
              selectedFolder={folder}
              onFolderChange={setFolder}
            />
          )}

          <div className="modal-footer">
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary btn-cancel"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={!pasteTitle.trim() || !pasteText.trim() || isIndexing}
            >
              {isIndexing ? "Indexing..." : "Index Text"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
