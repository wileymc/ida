import { useState, useEffect, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { invoke, askDialog } from "../lib/platform";
import { toast } from "sonner";
import { toastError } from "../utils/toastUtils";
import { getPrimaryAccountDomain } from "../utils/accountDomains";
import { isAccountCold } from "../utils/accountActivity";
import { AccountIcon, PencilIcon, TrashIcon, SearchIcon, EyeIcon } from "./icons";
import { AccountModal } from "./AccountModal";
import { AccountDropdownLogo } from "./AccountDropdownPicker";
import type { Account, AccountSummary, EntityId, NullableEntityId } from "../types";
import "./AccountSelector.css";

// Format relative time for last meeting
function formatLastMeeting(timestamp: number | null): string | null {
  if (!timestamp) return null;

  const now = Date.now();
  const date = new Date(timestamp * 1000);
  const diffMs = now - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
  return `${Math.floor(diffDays / 30)}mo ago`;
}

function isSessionDbNotReadyError(error: unknown): boolean {
  return String(error ?? "").includes("Session DB not initialized");
}

interface AccountSelectorProps {
  currentAccountId: NullableEntityId;
  onAccountSelect: (accountId: NullableEntityId) => void;
  onViewAccount?: (accountId: EntityId) => void;
}

export function AccountSelector({
  currentAccountId,
  onAccountSelect,
  onViewAccount,
}: AccountSelectorProps) {
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [menuAccountId, setMenuAccountId] = useState<NullableEntityId>(null);
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadAccounts();
  }, []);

  // Refresh accounts when dropdown opens to prevent stale data
  useEffect(() => {
    if (isOpen) {
      loadAccounts();
    }
  }, [isOpen]);

  // Listen for account updates to refresh the list
  useEffect(() => {
    const handleAccountUpdated = () => {
      loadAccounts();
    };

    window.addEventListener("account-updated", handleAccountUpdated);
    return () => window.removeEventListener("account-updated", handleAccountUpdated);
  }, []);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      const element = target instanceof Element ? target : target.parentElement;
      const inPortalMenu = element?.closest(".account-menu-popup-portal");
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node) &&
        !inPortalMenu
      ) {
        setIsOpen(false);
        setMenuAccountId(null);
      }
    };

    if (isOpen) {
      document.addEventListener("mousedown", handleClick);
    }
    return () => document.removeEventListener("mousedown", handleClick);
  }, [isOpen]);

  const loadAccounts = async () => {
    try {
      const all = await invoke<AccountSummary[]>("get_all_accounts_with_stats");
      setAccounts(all);
    } catch (error) {
      if (isSessionDbNotReadyError(error)) {
        return;
      }
      console.error("Failed to load accounts:", error);
    }
  };

  const handleAccountClick = (accountId: NullableEntityId) => {
    onAccountSelect(accountId);
    setIsOpen(false);
    setMenuAccountId(null);
  };

  const handleCreateAccount = () => {
    setEditingAccount(null);
    setShowModal(true);
    setIsOpen(false);
  };

  const handleEditAccount = (account: Account, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingAccount(account);
    setShowModal(true);
    setMenuAccountId(null);
  };

  const handleDeleteAccount = async (accountId: EntityId, e: React.MouseEvent) => {
    e.stopPropagation();

    const account = accounts.find((a) => a.account.id === accountId);
    const accountName = account?.account.name || "this account";

    const confirmed = await askDialog(
      `Are you sure you want to delete "${accountName}"? This will remove all associated meetings and data.`,
      {
        title: "Delete Account",
        kind: "warning",
        okLabel: "Delete",
        cancelLabel: "Cancel",
      }
    );

    if (!confirmed) {
      setMenuAccountId(null);
      return;
    }

    const previousAccounts = accounts;
    setAccounts((prev) => prev.filter((a) => a.account.id !== accountId));
    if (currentAccountId === accountId) {
      onAccountSelect(null);
    }

    try {
      await invoke("delete_account", { accountId });
      await loadAccounts();

      toast.success("Account deleted");
    } catch (error) {
      setAccounts(previousAccounts);
      console.error("Failed to delete account:", error);
      toastError("Failed to delete account");
    }
    setMenuAccountId(null);
  };

  const handleModalSave = async (data: {
    name: string;
    domain?: string;
    industry?: string;
    stage?: string;
    estimated_deal_size: number | null;
  }) => {
    try {
      let updatedAccountId: NullableEntityId = null;

      if (editingAccount) {
        updatedAccountId = editingAccount.id;
        void invoke("update_account", {
          accountId: editingAccount.id,
          name: data.name,
          domain: data.domain || null,
          industry: data.industry || null,
          stage: data.stage || null,
          estimatedDealSize: data.estimated_deal_size ?? undefined,
          clearEstimatedDealSize: data.estimated_deal_size === null,
        }).catch((error) => {
          console.error("Failed to update account:", error);
          toastError("Failed to update account");
        });
        toast.success("Account updated");
      } else {
        const newId = await invoke<number | string>("create_account", {
          name: data.name,
          domain: data.domain || null,
          industry: data.industry || null,
          stage: data.stage || null,
          estimatedDealSize: data.estimated_deal_size ?? null,
        });
        onAccountSelect(newId);
        toast.success("Account created");
      }
      setShowModal(false);

      // Reload asynchronously so modal close does not depend on list refresh timing.
      void loadAccounts();

      if (updatedAccountId !== null) {
        window.dispatchEvent(
          new CustomEvent("account-updated", {
            detail: { accountId: updatedAccountId },
          })
        );
      }
    } catch (error) {
      console.error("Failed to save account:", error);
      toastError("Failed to save account");
    }
  };

  const formatDuration = (seconds: number) => {
    if (!seconds) return "0m";
    const mins = Math.floor(seconds / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remainingMins = mins % 60;
    return `${hours}h ${remainingMins}m`;
  };

  // Filter accounts based on search query
  const filteredAccounts = useMemo(() => {
    const safe = accounts.filter((s) => s?.account);
    if (!searchQuery.trim()) return safe;
    const query = searchQuery.toLowerCase();
    return safe.filter(
      (summary) =>
        summary.account.name?.toLowerCase().includes(query) ||
        summary.account.domain?.toLowerCase().includes(query) ||
        summary.account.industry?.toLowerCase().includes(query)
    );
  }, [accounts, searchQuery]);

  const currentAccount = accounts.find((a) => a.account.id === currentAccountId);
  const currentTitle = currentAccount?.account.name || "All Accounts";

  return (
    <>
      <div className="account-selector" ref={dropdownRef}>
        <button
          className={`account-selector-trigger ${isOpen ? "active" : ""}`}
          onClick={() => setIsOpen(!isOpen)}
          title="Switch accounts"
        >
          <AccountIcon className="account-icon" width={14} height={14} />
          <span className="account-current-title">{currentTitle}</span>
          <svg
            className={`account-chevron ${isOpen ? "open" : ""}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            width="14"
            height="14"
          >
            <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {isOpen && (
          <div className="account-dropdown-menu">
            <div className="account-dropdown-header">
              <span className="account-dropdown-title">Accounts</span>
              <button
                className="new-account-btn"
                onClick={handleCreateAccount}
                title="New Account"
              >
                +
              </button>
            </div>

            {accounts.length >= 5 && (
              <div className="account-search-container">
                <SearchIcon width={14} height={14} className="account-search-icon" />
                <input
                  ref={searchInputRef}
                  type="text"
                  className="account-search-input"
                  placeholder="Search accounts..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                />
              </div>
            )}

            <div className="account-dropdown-list">
              {/* All Accounts option */}
              <div
                className={`account-item ${currentAccountId === null ? "active" : ""}`}
                onClick={() => handleAccountClick(null)}
              >
                <div className="account-info">
                  <div className="account-name">All Accounts</div>
                  <div className="account-meta">
                    <span>{accounts.length} accounts</span>
                  </div>
                </div>
              </div>

              {filteredAccounts.length === 0 ? (
                <div className="account-dropdown-empty">
                  {searchQuery ? "No accounts match your search" : "No accounts yet. Create one to organize your meetings."}
                </div>
              ) : (
                filteredAccounts.map((summary) => {
                  const primaryDomain = getPrimaryAccountDomain(summary.account.domain);
                  return (
                  <div
                    key={summary.account.id}
                    className={`account-item ${
                      currentAccountId === summary.account.id ? "active" : ""
                    } ${isAccountCold(summary.last_session_at, summary.next_session_at) ? "account-item--cold" : ""}`}
                    onClick={() => handleAccountClick(summary.account.id)}
                  >
                    {isAccountCold(summary.last_session_at, summary.next_session_at) && (
                      <div className="account-cold-indicator" title="Going cold - no recent meetings" />
                    )}
                    <div className="account-info">
                      <div className="account-name-row">
                        <AccountDropdownLogo
                          name={summary.account.name}
                          domain={summary.account.domain}
                          size={16}
                        />
                        <div className="account-name">{summary.account.name}</div>
                        {isAccountCold(summary.last_session_at, summary.next_session_at) && (
                          <span className="account-cold-badge">Cold</span>
                        )}
                      </div>
                      <div className="account-meta">
                        {primaryDomain && (
                          <>
                            <span className="account-domain">{primaryDomain}</span>
                            <span className="account-separator">•</span>
                          </>
                        )}
                        <span>{summary.session_count} meetings</span>
                        {summary.total_duration > 0 && (
                          <>
                            <span className="account-separator">•</span>
                            <span>{formatDuration(summary.total_duration)}</span>
                          </>
                        )}
                        {summary.last_session_at && (
                          <>
                            <span className="account-separator">•</span>
                            <span className={isAccountCold(summary.last_session_at, summary.next_session_at) ? "account-last-meeting--cold" : ""}>
                              {formatLastMeeting(summary.last_session_at)}
                            </span>
                          </>
                        )}
                      </div>
                      {summary.account.stage && (
                        <div className="account-stage-badge">
                          {summary.account.stage}
                        </div>
                      )}
                    </div>

                    <div className="account-menu-container">
                      <button
                        className="account-menu-toggle"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (menuAccountId === summary.account.id) {
                            setMenuAccountId(null);
                            setMenuPosition(null);
                          } else {
                            const rect = e.currentTarget.getBoundingClientRect();
                            setMenuPosition({
                              top: rect.bottom + 4,
                              left: rect.right - 100,
                            });
                            setMenuAccountId(summary.account.id);
                          }
                        }}
                        title="Options"
                      >
                        ⋮
                      </button>
                    </div>
                  </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {menuAccountId !== null &&
          menuPosition &&
          createPortal(
            <div
              className="account-menu-popup-portal"
              style={{
                position: "fixed",
                top: menuPosition.top,
                left: menuPosition.left,
                zIndex: 99999,
              }}
            >
              <div className="account-menu-popup">
                {onViewAccount && (
                  <button
                    className="menu-item"
                    onClick={(e) => {
                      e.stopPropagation();
                      onViewAccount(menuAccountId);
                      setMenuAccountId(null);
                      setIsOpen(false);
                    }}
                  >
                    <EyeIcon width={14} height={14} />
                    View Details
                  </button>
                )}
                <button
                  className="menu-item"
                  onClick={(e) => {
                    const account = accounts.find((a) => a.account.id === menuAccountId);
                    if (account) handleEditAccount(account.account, e);
                  }}
                >
                  <PencilIcon width={14} height={14} />
                  Edit
                </button>
                <button
                  className="menu-item menu-item-danger"
                  onClick={(e) => handleDeleteAccount(menuAccountId, e)}
                >
                  <TrashIcon width={14} height={14} />
                  Delete
                </button>
              </div>
            </div>,
            document.body
          )
        }
      </div>

      {showModal && (
        <AccountModal
          account={editingAccount}
          onMerged={(id) => { onAccountSelect(id); void loadAccounts(); }}
          onSave={handleModalSave}
          onClose={() => setShowModal(false)}
        />
      )}
    </>
  );
}
