import { useEffect, useState } from "react";
import type { EntityId } from "../types";
import { AccountIcon, ArrowLeftIcon, CloseIcon, DownloadIcon } from "./icons";
import { AccountNoteEditor, exportAccountNoteAsMarkdown } from "./AccountNoteEditor";
import { useAccountQuery } from "../hooks/queries/useAccountsQuery";

// Helper to create safe filenames
const sanitizeFilename = (name: string, suffix: string = "notes") => {
  const sanitized = name
    .replace(/[^a-zA-Z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .toLowerCase()
    .substring(0, 50);
  return `${sanitized}-${suffix}.md`;
};
import "./AccountOverview.css";
import "./AccountCardsView.css";
import "./NotesEditor.css";
import "./AccountNotesPage.css";

interface AccountNotesPageProps {
  accountId: EntityId;
  collectionLabel?: "Accounts" | "Prospects";
  onClose: () => void;
  onBackToAccount: () => void;
}

export function AccountNotesPage({
  accountId,
  collectionLabel = "Accounts",
  onClose,
  onBackToAccount,
}: AccountNotesPageProps) {
  const [notesPagerHost, setNotesPagerHost] =
    useState<HTMLDivElement | null>(null);
  const {
    data: account,
    isLoading,
    error,
  } = useAccountQuery(accountId);
  const loadError = error
    ? (String(error).includes("no rows") || String(error).includes("not found")
        ? "Account not found. It may have been deleted."
        : "Failed to load account")
    : null;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onBackToAccount();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onBackToAccount]);

  if (isLoading) {
    return (
      <div className="account-panel account-notes-page">
        <div className="account-panel__empty-state">
          <button
            className="account-panel__back"
            onClick={onBackToAccount}
            aria-label="Back to account"
          >
            <ArrowLeftIcon width={16} height={16} />
            <span>Back to Account</span>
          </button>
          <div className="account-panel__loading">Loading notes...</div>
        </div>
      </div>
    );
  }

  if (!account) {
    return (
      <div className="account-panel account-notes-page">
        <div className="account-panel__empty-state">
          <button
            className="account-panel__back"
            onClick={onBackToAccount}
            aria-label="Back to account"
          >
            <ArrowLeftIcon width={16} height={16} />
            <span>Back to Account</span>
          </button>
          <div className="account-panel__loading">
            {loadError || "Account not found"}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="account-panel account-notes-page">
      <div className="accounts-breadcrumb-bar">
        <div className="accounts-breadcrumb">
          <button className="accounts-breadcrumb__label" onClick={onClose}>
            {collectionLabel}
          </button>
          <span className="accounts-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          <button
            className="breadcrumb-pill accounts-breadcrumb__pill"
            onClick={onBackToAccount}
            title={`Back to ${account.name}`}
          >
            <AccountIcon width={12} height={12} />
            <span className="accounts-breadcrumb__pill-text">{account.name}</span>
          </button>
          <span className="accounts-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          <span className="accounts-breadcrumb__label">Notes</span>
        </div>
        <div className="accounts-breadcrumb-bar__actions">
          <div
            ref={setNotesPagerHost}
            className="account-notes-page__pager-host"
          />
          <button
            className="btn-action btn-action--icon btn-action--sm"
            onClick={() => exportAccountNoteAsMarkdown(
              sanitizeFilename(account.name, "notes"),
              `account-notes-page:${String(accountId)}`,
            )}
            title="Export as Markdown"
          >
            <DownloadIcon width={14} height={14} />
          </button>
          <button
            className="btn-action btn-action--icon btn-action--sm"
            onClick={onBackToAccount}
            title="Minimize notes"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      </div>

      <div className="account-panel__content account-notes-page__content">
        <div className="account-notes-page__editor">
          <AccountNoteEditor
            accountId={accountId}
            includeSessionNotes
            accountOptionLabel="Overview"
            exportTargetId={`account-notes-page:${String(accountId)}`}
            navigationHosts={{
              pager: notesPagerHost,
            }}
          />
        </div>
      </div>
    </div>
  );
}
