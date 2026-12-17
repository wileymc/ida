import React, { useState, useEffect } from "react";
import { Vault, VaultUpdate } from "../../types";
import { useVaults } from "../../hooks/useVaults";
import { CloudIcon, TrashIcon, CloseIcon, SettingsIcon } from "../icons";
import { toast } from "sonner";
import { toastError } from "../../utils/toastUtils";
import { askDialog } from "../../lib/platform";
import "./VaultSettingsModal.css";

interface VaultSettingsModalProps {
  vault: Vault;
  isOpen: boolean;
  onClose: () => void;
  organizations?: { id: string; name: string; permission: string }[];
}

export const VaultSettingsModal: React.FC<VaultSettingsModalProps> = ({
  vault,
  isOpen,
  onClose,
  organizations = [],
}) => {
  const {
    updateVault,
    deleteVault,
    isVaultActiveForChat,
    isVaultActiveForRecommendations,
    toggleVaultForChat,
    toggleVaultForRecommendations,
  } = useVaults();

  const [name, setName] = useState(vault.name);
  const [description, setDescription] = useState(vault.description || "");
  const [syncEnabled, setSyncEnabled] = useState(vault.sync_enabled);
  const [enabledForChat, setEnabledForChat] = useState(
    isVaultActiveForChat(vault.id)
  );
  const [enabledForRecommendations, setEnabledForRecommendations] = useState(
    isVaultActiveForRecommendations(vault.id)
  );

  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // Update local state when vault changes
  // Note: Only depend on vault properties, not on function references which change every render
  useEffect(() => {
    setName(vault.name);
    setDescription(vault.description || "");
    setSyncEnabled(vault.sync_enabled);
    // These are set on modal open via useState initializers,
    // only need to reset if vault.id changes
  }, [vault.name, vault.description, vault.sync_enabled]);

  // Separate effect for vault ID changes to reset chat/recommendations state
  useEffect(() => {
    setEnabledForChat(isVaultActiveForChat(vault.id));
    setEnabledForRecommendations(isVaultActiveForRecommendations(vault.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.id]);

  const handleSave = async () => {
    try {
      setIsSaving(true);

      // Update vault metadata
      const updates: VaultUpdate = {};
      if (name !== vault.name) {
        updates.name = name;
      }
      if (description !== (vault.description || "")) {
        updates.description = description;
      }
      if (syncEnabled !== vault.sync_enabled) {
        updates.sync_enabled = syncEnabled;
      }

      if (Object.keys(updates).length > 0) {
        await updateVault(vault.id, updates);
      }

      // Auto-assign to user's organization when sync is enabled
      if (syncEnabled && organizations.length > 0 && !vault.org_id) {
        await updateVault(vault.id, { org_id: organizations[0].id });
      }

      // Handle workspace settings
      if (enabledForChat !== isVaultActiveForChat(vault.id)) {
        await toggleVaultForChat(vault.id, enabledForChat);
      }
      if (
        enabledForRecommendations !== isVaultActiveForRecommendations(vault.id)
      ) {
        await toggleVaultForRecommendations(
          vault.id,
          enabledForRecommendations
        );
      }

      toast.success("Vault settings saved");
      onClose();
    } catch (error) {
      console.error("Failed to save vault settings:", error);
      toastError("Failed to save vault settings");
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    const confirmed = await askDialog(
      `Are you sure you want to delete "${vault.name}"? This will permanently delete all ${vault.stats.chunk_count} chunks and ${vault.stats.source_count} sources.`,
      { title: "Delete Vault", kind: "warning" }
    );

    if (!confirmed) return;

    try {
      setIsDeleting(true);
      await deleteVault(vault.id);
      toast.success(`Deleted vault "${vault.name}"`);
      onClose();
    } catch (error) {
      console.error("Failed to delete vault:", error);
      toastError("Failed to delete vault");
    } finally {
      setIsDeleting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content vault-settings-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <SettingsIcon width={18} height={18} /> Vault Settings
          </h2>
          <button className="modal-close-btn" onClick={onClose}>
            <CloseIcon width={18} height={18} />
          </button>
        </div>

        <div className="vault-settings-body">
          {/* Stats - at top */}
          <section className="vault-settings-section vault-settings-section--stats">
            <div className="vault-settings-stats">
              <div className="vault-settings-stat">
                <span className="vault-settings-stat__value">
                  {vault.stats.source_count}
                </span>
                <span className="vault-settings-stat__label">sources</span>
              </div>
              <div className="vault-settings-stat">
                <span className="vault-settings-stat__value">
                  {vault.stats.chunk_count}
                </span>
                <span className="vault-settings-stat__label">chunks</span>
              </div>
              <div className="vault-settings-stat">
                <span className="vault-settings-stat__value">
                  {(vault.stats.total_size_bytes / (1024 * 1024)).toFixed(1)}
                </span>
                <span className="vault-settings-stat__label">MB</span>
              </div>
            </div>
          </section>

          {/* Basic Info */}
          <section className="vault-settings-section">
            <div className="vault-settings-field">
              <label htmlFor="vault-name">Name</label>
              <input
                id="vault-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Vault name"
              />
            </div>
            <div className="vault-settings-field">
              <label htmlFor="vault-description">Description</label>
              <textarea
                id="vault-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional description"
                rows={1}
              />
            </div>
          </section>

          {/* Search Settings - inline checkboxes */}
          <section className="vault-settings-section">
            <h3>Include in</h3>
            <div className="vault-settings-checkboxes">
              <div className="vault-settings-field vault-settings-field--checkbox">
                <label>
                  <input
                    type="checkbox"
                    checked={enabledForChat}
                    onChange={(e) => setEnabledForChat(e.target.checked)}
                  />
                  Chat
                </label>
              </div>
              <div className="vault-settings-field vault-settings-field--checkbox">
                <label>
                  <input
                    type="checkbox"
                    checked={enabledForRecommendations}
                    onChange={(e) =>
                      setEnabledForRecommendations(e.target.checked)
                    }
                  />
                  Recommendations
                </label>
              </div>
            </div>
          </section>

          {/* Cloud Sync - Optional org association */}
          <section className="vault-settings-section">
            <h3>
              <CloudIcon />
              Cloud Sync
            </h3>
            <div className="vault-settings-field vault-settings-field--checkbox">
              <label>
                <input
                  type="checkbox"
                  checked={syncEnabled}
                  onChange={(e) => setSyncEnabled(e.target.checked)}
                />
                Enable cloud sync
              </label>
              <p className="vault-settings-field__hint">
                Sync this vault to the cloud for team and cross-device access
              </p>
            </div>
            {syncEnabled && organizations.length > 0 && (
              <p className="vault-settings-field__hint" style={{ marginTop: 8 }}>
                This vault will be shared with <strong>{organizations[0].name}</strong>
              </p>
            )}
          </section>

          {/* Danger Zone */}
          <section className="vault-settings-section vault-settings-section--danger">
            <button
              className="vault-settings-delete-btn"
              onClick={handleDelete}
              disabled={isDeleting}
            >
              <TrashIcon />
              {isDeleting ? "Deleting..." : "Delete"}
            </button>
            <p className="vault-settings-field__hint">
              Permanently delete vault and all contents
            </p>
          </section>
        </div>

        <div className="modal-footer">
          <button
            className="btn-secondary btn-cancel"
            onClick={onClose}
            disabled={isSaving}
          >
            Cancel
          </button>
          <button
            className="btn-primary"
            onClick={handleSave}
            disabled={isSaving || !name.trim()}
          >
            {isSaving ? "Saving..." : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
};
