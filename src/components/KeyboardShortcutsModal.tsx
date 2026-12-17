import {
  KeyboardShortcut,
  formatShortcut,
} from "../hooks/useKeyboardShortcuts";
import { KeyboardIcon, CloseIcon } from "./icons";
import "./KeyboardShortcutsModal.css";

interface KeyboardShortcutsModalProps {
  shortcuts: KeyboardShortcut[];
  onClose: () => void;
}

export function KeyboardShortcutsModal({
  shortcuts,
  onClose,
}: KeyboardShortcutsModalProps) {
  // Group shortcuts by category
  const groupedShortcuts = shortcuts.reduce((acc, shortcut) => {
    if (!acc[shortcut.category]) {
      acc[shortcut.category] = [];
    }
    acc[shortcut.category].push(shortcut);
    return acc;
  }, {} as Record<string, KeyboardShortcut[]>);

  const categories = [
    "Calendar",
    "Recording",
    "Navigation",
    "Actions",
    "Chat",
    "Documentation",
    "UI",
    "General",
  ];

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content shortcuts-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <KeyboardIcon width={18} height={18} /> Keyboard Shortcuts
          </h3>
          <button onClick={onClose} className="modal-close" aria-label="Close">
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <div className="modal-body shortcuts-body">
          <p className="shortcuts-intro">
            Power user shortcuts to navigate and control Ida efficiently.
          </p>

          {categories.map((category) => {
            const categoryShortcuts = groupedShortcuts[category];
            if (!categoryShortcuts || categoryShortcuts.length === 0)
              return null;

            return (
              <div key={category} className="shortcut-category">
                <h4 className="category-title">{category}</h4>
                <div className="shortcuts-grid">
                  {categoryShortcuts.map((shortcut, index) => (
                    <div key={index} className="shortcut-item">
                      <span className="shortcut-description">
                        {shortcut.description}
                      </span>
                      <kbd className="shortcut-key">
                        {formatShortcut(shortcut)}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <div className="modal-footer shortcuts-footer">
          <button onClick={onClose} className="btn-primary">
            Got it!
          </button>
        </div>
      </div>
    </div>
  );
}
