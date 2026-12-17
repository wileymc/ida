import React, { useState, useEffect } from "react";
import { invoke } from "../lib/platform";
import { FolderIcon } from "./icons";
import "./FolderSelector.css";

interface FolderSelectorProps {
  selectedFolder: string | null;
  onFolderChange: (folder: string | null) => void;
  label?: string;
  placeholder?: string;
  allowCreate?: boolean;
}

export const FolderSelector: React.FC<FolderSelectorProps> = ({
  selectedFolder,
  onFolderChange,
  label = "Folder",
  placeholder: _placeholder = "Select or create a folder...",
  allowCreate = true,
}) => {
  const [folders, setFolders] = useState<string[]>([]);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [showDropdown, setShowDropdown] = useState(false);

  useEffect(() => {
    loadFolders();
  }, []);

  const loadFolders = async () => {
    try {
      const result = await invoke<string[]>("get_all_folders");
      setFolders(result);
    } catch (error) {
      console.error("Failed to load folders:", error);
    }
  };

  const handleCreateFolder = () => {
    if (newFolderName.trim()) {
      onFolderChange(newFolderName.trim());
      setFolders([...folders, newFolderName.trim()].sort());
      setNewFolderName("");
      setIsCreatingNew(false);
      setShowDropdown(false);
    }
  };

  const handleSelectFolder = (folder: string | null) => {
    onFolderChange(folder);
    setShowDropdown(false);
  };

  return (
    <div className="folder-selector">
      <label htmlFor="folder-select">{label}</label>
      <div className="folder-select-wrapper">
        <button
          type="button"
          className="folder-select-button"
          onClick={() => setShowDropdown(!showDropdown)}
        >
          <FolderIcon width={16} height={16} />
          <span>{selectedFolder || "No folder"}</span>
          <span className="dropdown-arrow">{showDropdown ? "▲" : "▼"}</span>
        </button>

        {showDropdown && (
          <div className="folder-dropdown">
            <div className="folder-dropdown-list">
              <button
                type="button"
                className={`folder-option ${!selectedFolder ? "selected" : ""}`}
                onClick={() => handleSelectFolder(null)}
              >
                <span className="folder-option-name">No folder</span>
              </button>
              {folders.map((folder) => (
                <button
                  key={folder}
                  type="button"
                  className={`folder-option ${
                    selectedFolder === folder ? "selected" : ""
                  }`}
                  onClick={() => handleSelectFolder(folder)}
                >
                  <FolderIcon width={14} height={14} />
                  <span className="folder-option-name">{folder}</span>
                </button>
              ))}
            </div>

            {allowCreate && (
              <div className="folder-create-section">
                {!isCreatingNew ? (
                  <button
                    type="button"
                    className="create-folder-btn"
                    onClick={() => setIsCreatingNew(true)}
                  >
                    + Create new folder
                  </button>
                ) : (
                  <div className="folder-create-form">
                    <input
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="Folder name..."
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleCreateFolder();
                        } else if (e.key === "Escape") {
                          setIsCreatingNew(false);
                          setNewFolderName("");
                        }
                      }}
                    />
                    <div className="folder-create-actions">
                      <button
                        type="button"
                        className="folder-cancel-btn"
                        onClick={() => {
                          setIsCreatingNew(false);
                          setNewFolderName("");
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="folder-confirm-btn"
                        onClick={handleCreateFolder}
                        disabled={!newFolderName.trim()}
                      >
                        Create
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <p className="help-text">
        Organize sources into folders for better management
      </p>
    </div>
  );
};
