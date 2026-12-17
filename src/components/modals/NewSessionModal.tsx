import { useState, useEffect } from "react";
import { invoke } from "../../lib/platform";
import { SessionIcon, CloseIcon } from "../icons";
import type { Account, NullableEntityId } from "../../types";
import { AccountDropdownPicker } from "../AccountDropdownPicker";
import "./NewSessionModal.css";

interface NewSessionModalProps {
  onSubmit: (name: string, accountId: NullableEntityId) => void;
  onClose: () => void;
  initialAccountId?: NullableEntityId;
}

function isSessionDbNotReadyError(error: unknown): boolean {
  return String(error ?? "").includes("Session DB not initialized");
}

export function NewSessionModal({ onSubmit, onClose, initialAccountId }: NewSessionModalProps) {
  const [sessionName, setSessionName] = useState("");
  const [selectedAccountId, setSelectedAccountId] = useState<NullableEntityId>(initialAccountId ?? null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    loadAccounts();
  }, []);

  const loadAccounts = async () => {
    try {
      const result = await invoke<Account[]>("get_all_accounts");
      setAccounts(result);
    } catch (error) {
      if (isSessionDbNotReadyError(error)) {
        return;
      }
      console.error("Failed to load accounts:", error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit(sessionName.trim(), selectedAccountId);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      onClose();
    }
  };

  return (
    <div className="modal-overlay new-session-overlay" onClick={onClose} onKeyDown={handleKeyDown}>
      <div
        className="modal-content modal-content--allow-overflow new-session-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <SessionIcon width={18} height={18} /> New Meeting
          </h2>
          <button
            onClick={onClose}
            className="modal-close-btn"
            aria-label="Close"
          >
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="new-session-form">
          <div className="new-session-fields">
            <div className="form-group">
              <label htmlFor="session-name">Meeting Name</label>
              <input
                id="session-name"
                type="text"
                value={sessionName}
                onChange={(e) => setSessionName(e.target.value)}
                placeholder="Enter meeting name (optional)"
                className="new-session-input"
                autoFocus
              />
            </div>
            <div className="form-group">
              <label htmlFor="session-account">Account</label>
              <AccountDropdownPicker
                options={accounts.map((account) => ({
                  id: account.id,
                  name: account.name,
                  domain: account.domain,
                }))}
                value={selectedAccountId}
                onChange={setSelectedAccountId}
                disabled={isLoading}
                includeNoneOption
                noneLabel="No account"
                placeholder="No account"
              />
            </div>
          </div>
          <div className="modal-footer">
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary btn-cancel"
            >
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Create Session
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
