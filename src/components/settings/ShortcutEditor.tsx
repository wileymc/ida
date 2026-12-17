import { useState, useRef, useEffect } from "react";
import {
  ShortcutDefinition,
  ShortcutBinding,
  formatShortcutDisplay,
  parseKeyboardEvent,
} from "../../hooks/useCustomShortcuts";
import { EditIcon, ResetIcon, CloseIcon } from "../icons";
import "./ShortcutEditor.css";

interface ShortcutEditorProps {
  shortcuts: ShortcutDefinition[];
  onUpdateShortcut: (id: string, binding: ShortcutBinding) => void;
  onResetShortcut: (id: string) => void;
  onResetAll: () => void;
  isCustomized: (id: string) => boolean;
  findConflict: (id: string, binding: ShortcutBinding) => ShortcutDefinition | null;
}

interface CategoryConfig {
  icon: React.ReactNode;
  description: string;
}

// Import icons inline since we need them
import {
  RecordIcon,
  LibraryIcon,
  SendIcon,
  DocumentIcon,
  ChunksIcon,
  SettingsIcon,
} from "../icons";

const categoryConfig: Record<string, CategoryConfig> = {
  Recording: { icon: <RecordIcon width={14} height={14} />, description: "Start and stop audio capture" },
  Navigation: { icon: <LibraryIcon width={14} height={14} />, description: "Move between views" },
  Actions: { icon: <SendIcon width={14} height={14} />, description: "Quick actions and commands" },
  Documentation: { icon: <DocumentIcon width={14} height={14} />, description: "Manage your knowledge base" },
  UI: { icon: <ChunksIcon width={14} height={14} />, description: "Interface controls" },
  General: { icon: <SettingsIcon width={14} height={14} />, description: "Common shortcuts" },
};

const categories = [
  "Recording",
  "Navigation",
  "Actions",
  "Documentation",
  "UI",
  "General",
];

export function ShortcutEditor({
  shortcuts,
  onUpdateShortcut,
  onResetShortcut,
  onResetAll,
  isCustomized,
  findConflict,
}: ShortcutEditorProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingBinding, setPendingBinding] = useState<ShortcutBinding | null>(null);
  const [conflict, setConflict] = useState<ShortcutDefinition | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Group shortcuts by category
  const groupedShortcuts = shortcuts.reduce((acc, shortcut) => {
    if (!acc[shortcut.category]) {
      acc[shortcut.category] = [];
    }
    acc[shortcut.category].push(shortcut);
    return acc;
  }, {} as Record<string, ShortcutDefinition[]>);

  // Focus input when editing starts
  useEffect(() => {
    if (editingId && inputRef.current) {
      inputRef.current.focus();
    }
  }, [editingId]);

  const handleStartEditing = (id: string) => {
    setEditingId(id);
    setPendingBinding(null);
    setConflict(null);
  };

  const handleCancelEditing = () => {
    setEditingId(null);
    setPendingBinding(null);
    setConflict(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    event.stopPropagation();

    // Ignore standalone modifier keys
    if (["Control", "Meta", "Shift", "Alt"].includes(event.key)) {
      return;
    }

    // Escape cancels editing
    if (event.key === "Escape" && !event.metaKey && !event.ctrlKey) {
      handleCancelEditing();
      return;
    }

    const binding = parseKeyboardEvent(event.nativeEvent);

    // Check for conflicts
    const conflictingShortcut = findConflict(editingId!, binding);
    setConflict(conflictingShortcut);
    setPendingBinding(binding);
  };

  const handleSaveBinding = () => {
    if (editingId && pendingBinding) {
      onUpdateShortcut(editingId, pendingBinding);
      handleCancelEditing();
    }
  };

  const handleResetShortcut = (id: string) => {
    onResetShortcut(id);
    if (editingId === id) {
      handleCancelEditing();
    }
  };

  const hasCustomizations = shortcuts.some((s) => isCustomized(s.id));

  return (
    <div className="shortcut-editor">
      <div className="shortcut-editor-header">
        <p className="shortcut-editor-intro">
          Click the edit button to customize any shortcut. Press the new key combination, then confirm.
        </p>
        {hasCustomizations && (
          <button className="reset-all-btn" onClick={onResetAll}>
            <ResetIcon width={14} height={14} />
            Reset All to Defaults
          </button>
        )}
      </div>

      <div className="shortcuts-categories">
        {categories.map((category) => {
          const categoryShortcuts = groupedShortcuts[category];
          if (!categoryShortcuts || categoryShortcuts.length === 0) return null;

          const config = categoryConfig[category];

          return (
            <div key={category} className="shortcut-category">
              <div className="category-title">
                <span className="category-icon">{config?.icon}</span>
                <span>{category}</span>
              </div>
              <div className="shortcuts-grid">
                {categoryShortcuts.map((shortcut) => {
                  const isEditing = editingId === shortcut.id;
                  const customized = isCustomized(shortcut.id);

                  return (
                    <div
                      key={shortcut.id}
                      className={`shortcut-item ${isEditing ? "editing" : ""} ${customized ? "customized" : ""}`}
                    >
                      <span className="shortcut-description">
                        {shortcut.description}
                        {customized && <span className="customized-badge">Modified</span>}
                      </span>

                      {isEditing ? (
                        <div className="shortcut-edit-controls">
                          <input
                            ref={inputRef}
                            type="text"
                            data-shortcut-recorder
                            className={`shortcut-input ${conflict ? "has-conflict" : ""}`}
                            value={pendingBinding ? formatShortcutDisplay(pendingBinding) : "Press keys..."}
                            onKeyDown={handleKeyDown}
                            readOnly
                          />
                          {conflict && (
                            <span className="conflict-warning">
                              Conflicts with "{conflict.description}"
                            </span>
                          )}
                          <div className="shortcut-edit-buttons">
                            <button
                              className="shortcut-save-btn"
                              onClick={handleSaveBinding}
                              disabled={!pendingBinding}
                              title="Save"
                            >
                              ✓
                            </button>
                            <button
                              className="shortcut-cancel-btn"
                              onClick={handleCancelEditing}
                              title="Cancel"
                            >
                              <CloseIcon width={12} height={12} />
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="shortcut-display-controls">
                          <kbd className="shortcut-key">
                            {formatShortcutDisplay(shortcut)}
                          </kbd>
                          <div className="shortcut-actions">
                            <button
                              className="shortcut-edit-btn"
                              onClick={() => handleStartEditing(shortcut.id)}
                              title="Edit shortcut"
                            >
                              <EditIcon width={12} height={12} />
                            </button>
                            {customized && (
                              <button
                                className="shortcut-reset-btn"
                                onClick={() => handleResetShortcut(shortcut.id)}
                                title="Reset to default"
                              >
                                <ResetIcon width={12} height={12} />
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
