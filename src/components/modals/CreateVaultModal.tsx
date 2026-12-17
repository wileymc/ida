import React, { useState, useEffect } from "react";
import { invoke } from "../../lib/platform";
import { useVaults } from "../../hooks/useVaults";
import { toast } from "sonner";
import { getCachedOrganizations } from "../../utils/organizationCache";
import { toastError } from "../../utils/toastUtils";
import { CloseIcon, AddIcon } from "../icons";

interface CreateVaultModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreated?: (vaultId: string) => void;
}

interface OrganizationInfo {
  id: string;
  name: string;
  permission: string;
}

interface Vault {
  id: string;
  name: string;
  org_id?: string;
  stats: { chunk_count: number };
}

interface CloudVaultInfo {
  vault_id: string;
  name: string;
  owner_email: string;
  org_id: string | null;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

interface OrgWithVaultStatus extends OrganizationInfo {
  hasLocalVault: boolean;
  localVault?: Vault;
  cloudVault?: CloudVaultInfo;
  isImporting: boolean;
}

type TabType = "create" | "import";

export const CreateVaultModal: React.FC<CreateVaultModalProps> = ({
  isOpen,
  onClose,
  onCreated,
}) => {
  const { createVault } = useVaults();

  const [activeTab, setActiveTab] = useState<TabType>("create");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [orgsWithStatus, setOrgsWithStatus] = useState<OrgWithVaultStatus[]>([]);
  const [isLoadingOrgs, setIsLoadingOrgs] = useState(false);

  // Load organizations when import tab is opened
  useEffect(() => {
    if (isOpen && activeTab === "import") {
      loadOrganizations();
    }
  }, [isOpen, activeTab]);

  const loadOrganizations = async () => {
    try {
      setIsLoadingOrgs(true);
      const orgs = await getCachedOrganizations();

      // Get cloud vaults to show what's available
      let cloudVaults: CloudVaultInfo[] = [];
      try {
        cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");
      } catch (error) {
        console.error("Failed to load cloud vaults:", error);
      }

      // Check which orgs already have local vaults and match with cloud vaults
      const orgsWithVaultStatus: OrgWithVaultStatus[] = await Promise.all(
        orgs.map(async (org) => {
          try {
            const vault = await invoke<Vault | null>("get_vault_for_org", {
              orgId: org.id,
            });

            // Find cloud vault for this org
            const cloudVault = cloudVaults.find(cv => cv.org_id === org.id);

            return {
              ...org,
              hasLocalVault: vault !== null,
              localVault: vault ?? undefined,
              cloudVault: cloudVault,
              isImporting: false,
            };
          } catch {
            const cloudVault = cloudVaults.find(cv => cv.org_id === org.id);
            return {
              ...org,
              hasLocalVault: false,
              cloudVault: cloudVault,
              isImporting: false,
            };
          }
        })
      );

      setOrgsWithStatus(orgsWithVaultStatus);
    } catch (error) {
      console.error("Failed to load organizations:", error);
      toastError("Failed to load organizations. Please check your connection.");
    } finally {
      setIsLoadingOrgs(false);
    }
  };

  const handleImportVault = async (org: OrgWithVaultStatus) => {
    setOrgsWithStatus((prev) =>
      prev.map((o) => (o.id === org.id ? { ...o, isImporting: true } : o))
    );

    try {
      const vault = await invoke<Vault>("import_org_vault", {
        orgId: org.id,
        orgName: org.name,
      });

      toast.success(`Set up "${vault.name}" - syncing from cloud`);

      setOrgsWithStatus((prev) =>
        prev.map((o) =>
          o.id === org.id
            ? { ...o, hasLocalVault: true, localVault: vault, isImporting: false }
            : o
        )
      );

      onCreated?.(vault.id);
    } catch (error) {
      console.error("Failed to import org vault:", error);
      toastError(`Failed to import: ${error}`);

      setOrgsWithStatus((prev) =>
        prev.map((o) => (o.id === org.id ? { ...o, isImporting: false } : o))
      );
    }
  };

  const handleCreate = async () => {
    if (!name.trim()) {
      toastError("Please enter a vault name");
      return;
    }

    try {
      setIsCreating(true);
      const vault = await createVault(
        name.trim(),
        description.trim() || undefined
      );
      onCreated?.(vault.id);
      handleClose();
    } catch (error) {
      console.error("Failed to create vault:", error);
      toastError("Failed to create vault");
    } finally {
      setIsCreating(false);
    }
  };

  const handleClose = () => {
    setName("");
    setDescription("");
    setActiveTab("create");
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && name.trim()) {
      e.preventDefault();
      handleCreate();
    }
    if (e.key === "Escape") {
      handleClose();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={handleClose}>
      <div
        className="modal-content"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        style={{ maxWidth: "500px" }}
      >
        <div className="modal-header">
          <h2>
            <AddIcon width={18} height={18} /> Add Vault
          </h2>
          <button className="modal-close-btn" onClick={handleClose}>
            <CloseIcon width={18} height={18} />
          </button>
        </div>

        {/* Tabs */}
        <div style={{ display: "flex", gap: "8px", padding: "0 24px", borderBottom: "1px solid var(--border-color)" }}>
          <button
            onClick={() => setActiveTab("create")}
            style={{
              padding: "8px 16px",
              background: "none",
              border: "none",
              borderBottom: activeTab === "create" ? "2px solid var(--primary-color)" : "2px solid transparent",
              color: activeTab === "create" ? "var(--text-primary)" : "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "14px",
              fontWeight: 500,
            }}
          >
            Create New
          </button>
          <button
            onClick={() => setActiveTab("import")}
            style={{
              padding: "8px 16px",
              background: "none",
              border: "none",
              borderBottom: activeTab === "import" ? "2px solid var(--primary-color)" : "2px solid transparent",
              color: activeTab === "import" ? "var(--text-primary)" : "var(--text-secondary)",
              cursor: "pointer",
              fontSize: "14px",
              fontWeight: 500,
            }}
          >
            Import from Organization
          </button>
        </div>

        <div className="paste-form">
          {activeTab === "create" ? (
            <>
              <p
                className="help-text"
                style={{ marginTop: 0, marginBottom: "1rem" }}
              >
                Vaults are separate knowledge bases that can be synced independently
                and enabled/disabled for different use cases.
              </p>

              <div className="form-group">
                <label htmlFor="vault-name">Name</label>
                <input
                  id="vault-name"
                  type="text"
                  className="paste-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Work Documentation, Personal Notes"
                  autoFocus
                />
              </div>

              <div className="form-group">
                <label htmlFor="vault-description">
                  Description{" "}
                  <span style={{ fontWeight: 400, color: "var(--text-tertiary)" }}>
                    (optional)
                  </span>
                </label>
                <textarea
                  id="vault-description"
                  className="paste-textarea"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What kind of knowledge will this vault contain?"
                  rows={3}
                  style={{ minHeight: "80px" }}
                />
              </div>

              <div className="modal-footer">
                <button
                  className="btn-secondary btn-cancel"
                  onClick={handleClose}
                  disabled={isCreating}
                >
                  Cancel
                </button>
                <button
                  className="btn-primary"
                  onClick={handleCreate}
                  disabled={isCreating || !name.trim()}
                >
                  {isCreating ? "Creating..." : "Create Vault"}
                </button>
              </div>
            </>
          ) : (
            <>
              <p
                className="help-text"
                style={{ marginTop: 0, marginBottom: "1rem" }}
              >
                Download organization knowledge bases from the cloud to access shared documentation.
              </p>

              {isLoadingOrgs ? (
                <div style={{ padding: "2rem", textAlign: "center", color: "var(--text-secondary)" }}>
                  Loading organizations...
                </div>
              ) : orgsWithStatus.length === 0 ? (
                <div style={{ padding: "2rem", textAlign: "center", color: "var(--text-secondary)" }}>
                  You're not a member of any organizations yet.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "1rem" }}>
                  {orgsWithStatus.map((org) => (
                    <div
                      key={org.id}
                      style={{
                        padding: "12px",
                        border: "1px solid var(--border-color)",
                        borderRadius: "6px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 500, marginBottom: "4px" }}>{org.name}</div>
                        <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
                          {org.hasLocalVault
                            ? `Synced • ${org.localVault?.stats.chunk_count || 0} chunks locally`
                            : org.cloudVault
                            ? `${org.cloudVault.chunk_count} chunks in cloud • ${org.permission === "write" ? "Can edit" : "Read only"}`
                            : org.permission === "write"
                            ? "Can edit • No content yet"
                            : "Read only • No content yet"}
                        </div>
                      </div>
                      {org.hasLocalVault ? (
                        <span style={{ color: "var(--success-color)", fontSize: "14px" }}>
                          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                            <path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.75.75 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z" />
                          </svg>
                        </span>
                      ) : (
                        <button
                          className="btn-primary"
                          style={{ padding: "6px 12px", fontSize: "13px" }}
                          onClick={() => handleImportVault(org)}
                          disabled={org.isImporting}
                        >
                          {org.isImporting ? "Importing..." : "Import"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="modal-footer">
                <button
                  className="btn-secondary btn-cancel"
                  onClick={handleClose}
                >
                  Close
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
