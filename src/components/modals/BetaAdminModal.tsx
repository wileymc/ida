import { useState, useEffect } from "react";
import { invoke } from "../../lib/platform";
import { toast } from "sonner";
import { toastError } from "../../utils/toastUtils";
import { CloseIcon, KingIcon } from "../icons";
import "./BetaAdminModal.css";

interface BetaUser {
  id: string;
  email: string;
  access_status: "inactive" | "trialing" | "active" | "expired" | "canceled";
  access_source: "none" | "trial" | "beta" | "paid";
  access_expires_at: number | null;
  beta_invite_sent_at: number | null;
  blocked: boolean;
  created_at: number;
  last_login_at: number | null;
}

interface BetaAdminModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function BetaAdminModal({ isOpen, onClose }: BetaAdminModalProps) {
  const [users, setUsers] = useState<BetaUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [newEmail, setNewEmail] = useState("");
  const [expiresInDays, setExpiresInDays] = useState<number | "">("");
  const [isGranting, setIsGranting] = useState(false);
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      loadBetaUsers();
    }
  }, [isOpen]);

  const loadBetaUsers = async (showLoading = true) => {
    try {
      if (showLoading) setLoading(true);
      const users = await invoke<BetaUser[]>("list_beta_users");
      setUsers(users ?? []);
    } catch (error) {
      console.error("Failed to load beta users:", error);
      toastError("Failed to load beta users");
    } finally {
      setLoading(false);
    }
  };

  const handleGrantAccess = async () => {
    if (!newEmail.trim()) {
      toast.warning("Please enter an email address");
      return;
    }

    try {
      setIsGranting(true);
      const expiresAt =
        expiresInDays !== ""
          ? Math.floor(Date.now() / 1000) + expiresInDays * 24 * 60 * 60
          : null;

      await invoke("grant_beta_access", {
        email: newEmail.trim(),
        expiresAt,
      });

      toast.success(`Granted beta access to ${newEmail}`);
      setNewEmail("");
      setExpiresInDays("");
      await loadBetaUsers(false);
    } catch (error) {
      console.error("Failed to grant beta access:", error);
      toastError("Failed to grant beta access");
    } finally {
      setIsGranting(false);
    }
  };

  const handleRevokeAccess = async (email: string) => {
    try {
      setActionInProgress(email);
      await invoke("revoke_beta_access", { email });
      toast.success(`Revoked beta access from ${email}`);
      await loadBetaUsers(false);
    } catch (error) {
      console.error("Failed to revoke beta access:", error);
      toastError("Failed to revoke beta access");
    } finally {
      setActionInProgress(null);
    }
  };

  const handleBlockUser = async (email: string) => {
    try {
      setActionInProgress(email);
      await invoke("block_user", { email });
      toast.success(`Blocked ${email}`);
      await loadBetaUsers(false);
    } catch (error) {
      console.error("Failed to block user:", error);
      toastError("Failed to block user");
    } finally {
      setActionInProgress(null);
    }
  };

  const handleUnblockUser = async (email: string) => {
    try {
      setActionInProgress(email);
      await invoke("unblock_user", { email });
      toast.success(`Unblocked ${email}`);
      await loadBetaUsers(false);
    } catch (error) {
      console.error("Failed to unblock user:", error);
      toastError("Failed to unblock user");
    } finally {
      setActionInProgress(null);
    }
  };

  const formatExpiration = (expiresAt: number | null) => {
    if (!expiresAt) return "Never";
    const now = Date.now() / 1000;
    if (expiresAt < now) return "Expired";
    const daysLeft = Math.ceil((expiresAt - now) / (24 * 60 * 60));
    return `${daysLeft}d`;
  };

  const formatInviteSent = (sentAt: number | null) => {
    if (!sentAt) return null;
    const date = new Date(sentAt * 1000);
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content beta-admin-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <KingIcon width={20} height={20} />
            Beta User Management
          </h2>
          <button className="modal-close" onClick={onClose}>
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* Add new user section */}
          <div className="beta-admin-add-section">
            <div className="beta-admin-add-form">
              <input
                type="email"
                placeholder="user@example.com"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleGrantAccess()}
                disabled={isGranting}
              />
              <input
                type="number"
                placeholder="Days"
                value={expiresInDays}
                onChange={(e) =>
                  setExpiresInDays(
                    e.target.value ? parseInt(e.target.value) : ""
                  )
                }
                min={1}
                disabled={isGranting}
                className="beta-admin-days-input"
              />
              <button
                onClick={handleGrantAccess}
                disabled={isGranting || !newEmail.trim()}
                className="beta-admin-grant-btn"
              >
                {isGranting ? "..." : "Grant"}
              </button>
            </div>
          </div>

          {/* Users list */}
          <div className="beta-admin-users-section">
            <h3>Users ({users.length})</h3>
            {loading ? (
              <div className="beta-admin-loading">Loading...</div>
            ) : users.length === 0 ? (
              <div className="beta-admin-empty">No beta users yet</div>
            ) : (
              <div className="beta-admin-users-list">
                {users.map((user) => (
                  <div
                    key={user.id}
                    className={`beta-admin-user-row ${
                      user.blocked ? "blocked" : ""
                    }`}
                  >
                    <div className="beta-admin-user-info">
                      <div className="beta-admin-user-email">
                        {user.email}
                        {user.beta_invite_sent_at ? (
                          <span className="beta-admin-badge invited" title={`Invited ${formatInviteSent(user.beta_invite_sent_at)}`}>
                            ✉️ {formatInviteSent(user.beta_invite_sent_at)}
                          </span>
                        ) : (
                          <span className="beta-admin-badge manual" title="Manually granted">
                            Manual
                          </span>
                        )}
                        {user.blocked && (
                          <span className="beta-admin-badge blocked">
                            Blocked
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="beta-admin-user-meta">
                      <span
                        className={
                          user.access_expires_at &&
                          user.access_expires_at < Date.now() / 1000
                            ? "expired"
                            : ""
                        }
                      >
                        {formatExpiration(user.access_expires_at)}
                      </span>
                    </div>
                    <div className="beta-admin-user-actions">
                      {user.blocked ? (
                        <button
                          onClick={() => handleUnblockUser(user.email)}
                          disabled={actionInProgress === user.email}
                          className="beta-admin-action-btn unblock"
                        >
                          Unblock
                        </button>
                      ) : (
                        <>
                          <button
                            onClick={() => handleRevokeAccess(user.email)}
                            disabled={actionInProgress === user.email}
                            className="beta-admin-action-btn revoke"
                          >
                            Revoke
                          </button>
                          <button
                            onClick={() => handleBlockUser(user.email)}
                            disabled={actionInProgress === user.email}
                            className="beta-admin-action-btn block"
                          >
                            Block
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
