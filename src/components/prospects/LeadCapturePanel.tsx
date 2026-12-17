import { AdminTable } from "../AdminTable";
import { useMemo, useState } from "react";
import {
  LuCopy,
  LuInbox,
  LuSearch,
  LuShieldCheck,
  LuTrash2,
  LuUserPlus,
} from "react-icons/lu";
import { toast } from "sonner";
import { askDialog, writeClipboardText } from "../../lib/platform";
import { toastError } from "../../utils/toastUtils";
import { ActionIconButton } from "../ActionIconButton";
import { HeaderActionButton } from "../HeaderActionButton";
import { HeaderActionRow } from "../HeaderActionRow";
import "./LeadCapturePanel.css";

export type CapturedLead = {
  id: string;
  email: string;
  name?: string;
  company?: string;
  context?: string;
  source: string;
  capturedAt: number;
  isFiltered?: boolean;
};

type LeadCapturePanelProps = {
  leads: CapturedLead[];
  isLoading: boolean;
  error: Error | null;
  onInvite?: (email: string) => void;
  onGrantAccess?: (email: string) => void;
  onConvertToProspect?: (lead: CapturedLead) => void;
  onDismiss?: (leadId: string) => Promise<void>;
  grantInProgress?: boolean;
  filteredCount?: number;
  showFiltered?: boolean;
  onShowFilteredChange?: (showFiltered: boolean) => void;
};

const titleCase = (value: string) =>
  value
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());

const deriveName = (email: string) => titleCase(email.split("@")[0] || "Unknown lead");

const deriveCompany = (email: string) => {
  const domain = email.split("@")[1]?.split(".")[0];
  if (!domain || ["gmail", "outlook", "hotmail", "icloud", "yahoo"].includes(domain.toLowerCase())) {
    return "—";
  }
  return titleCase(domain);
};

function LeadAvatar({ name }: { email: string; name: string }) {
  return (
    <span className="lead-capture-avatar" aria-hidden="true">
      <span>{name.charAt(0).toUpperCase()}</span>
    </span>
  );
}

const formatCapturedAt = (timestamp: number) =>
  new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));

export function LeadCapturePanel({
  leads,
  isLoading,
  error,
  onInvite,
  onGrantAccess,
  onConvertToProspect,
  onDismiss,
  grantInProgress = false,
  filteredCount = 0,
  showFiltered = false,
  onShowFilteredChange,
}: LeadCapturePanelProps) {
  const [search, setSearch] = useState("");
  const [dismissingLeadId, setDismissingLeadId] = useState<string | null>(null);

  const filteredLeads = useMemo(() => {
    const query = search.trim().toLowerCase();
    const visibleLeads = showFiltered
      ? leads
      : leads.filter((lead) => !lead.isFiltered);
    if (!query) return visibleLeads;
    return visibleLeads.filter((lead) =>
      [lead.email, lead.name, lead.company, lead.context, lead.source].some((value) =>
        value?.toLowerCase().includes(query),
      ),
    );
  }, [leads, search, showFiltered]);

  const capturedCount = Math.max(0, leads.length - filteredCount);

  const copyLead = async (lead: CapturedLead) => {
    try {
      await writeClipboardText(
        [
          `Email: ${lead.email}`,
          `Source: ${lead.source}`,
          `Context: ${lead.context?.trim() || "Not provided"}`,
          `Captured: ${new Date(lead.capturedAt).toISOString()}`,
        ].join("\n"),
      );
      toast.success("Lead copied");
    } catch (copyError) {
      console.error("Failed to copy lead", copyError);
      toastError("Could not copy lead");
    }
  };

  const dismissLead = async (lead: CapturedLead) => {
    if (!onDismiss || dismissingLeadId) return;
    const confirmed = await askDialog(`Dismiss ${lead.email}?`, {
      title: "Dismiss lead",
      kind: "warning",
    });
    if (!confirmed) return;

    setDismissingLeadId(lead.id);
    try {
      await onDismiss(lead.id);
    } catch (dismissError) {
      console.error("Failed to dismiss lead", dismissError);
      toastError("Could not dismiss lead");
    } finally {
      setDismissingLeadId(null);
    }
  };

  return (
    <section className="lead-capture-panel" aria-labelledby="lead-capture-title">
      <header className="lead-capture-header">
        <div>
          <span className="lead-capture-eyebrow">Prospecting</span>
          <h2 id="lead-capture-title">Lead capture</h2>
          <p>Inbound people ready to qualify and move into your prospecting workflow.</p>
        </div>
        <span className="lead-capture-count">{capturedCount} captured</span>
      </header>

      <div className="lead-capture-toolbar">
        <label className="lead-capture-search">
          <LuSearch aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search leads"
            aria-label="Search captured leads"
          />
        </label>
        <div className="lead-capture-toolbar-summary">
          <span>{filteredLeads.length} shown</span>
          <button
            type="button"
            className="lead-capture-filter-toggle"
            aria-pressed={showFiltered}
            disabled={!filteredCount}
            onClick={() => onShowFilteredChange?.(!showFiltered)}
          >
            {showFiltered ? "Hide" : "Show"} dismissed ({filteredCount})
          </button>
        </div>
      </div>

      <details className="lead-capture-criteria">
        <summary>Why submission events and captured leads differ</summary>
        <p>
          A captured lead needs a valid email and a message of 2,000 characters or fewer
          containing at least three letters. Honeypot submissions are discarded, and more
          than five attempts from the same email or IP within 15 minutes are rate-limited.
          Repeat submissions update the existing email instead of adding another lead.
        </p>
        <p>
          The toggle reveals leads dismissed on this device while deletion is still syncing.
          Rejected attempts are counted separately, but their submitted email and message
          are not retained or exposed.
        </p>
      </details>

      {error ? (
        <div className="lead-capture-state lead-capture-state--error">
          <strong>Website leads couldn’t be loaded</strong>
          <span>{error.message || "Try again in a moment."}</span>
        </div>
      ) : isLoading ? (
        <div className="lead-capture-state">
          <span className="lead-capture-spinner" aria-hidden="true" />
          <strong>Loading captured leads…</strong>
        </div>
      ) : (
        <AdminTable
          label="Captured leads"
          className="admin-table-fill admin-leads"
          headings={["Name", "Email", "Company", "Source", "Context", "Captured", "Actions"]}
          columns={
            <colgroup>
              <col style={{ width: 190 }} />
              <col style={{ width: 220 }} />
              <col style={{ width: 150 }} />
              <col style={{ width: 112 }} />
              <col />
              <col style={{ width: 154 }} />
              <col style={{ width: onConvertToProspect ? 250 : 124 }} />
            </colgroup>
          }
          emptyState={!filteredLeads.length && <>
            <LuInbox aria-hidden="true" />
            <strong>{search ? "No matching leads" : "No leads captured yet"}</strong>
            <span>
              {search
                ? "Try a different name, email, company, or source."
                : "New submissions from connected lead sources will appear here."}
            </span>
          </>}
        >
          {filteredLeads.map((lead) => {
            const name = lead.name?.trim() || deriveName(lead.email);
            const company = lead.company?.trim() || deriveCompany(lead.email);
            const isDismissing = dismissingLeadId === lead.id;
            return (
              <tr
                key={lead.id}
                className={lead.isFiltered ? "lead-capture-row--filtered" : undefined}
              >
                <td>
                  <div className="lead-capture-person">
                    <LeadAvatar email={lead.email} name={name} />
                    <strong title={name}>{name}</strong>
                  </div>
                </td>
                <td>
                  <span className="lead-capture-email" title={lead.email}>
                    {lead.email}
                  </span>
                </td>
                <td>
                  <span className="lead-capture-company" title={company}>
                    {company}
                  </span>
                </td>
                <td>
                  <span className="lead-capture-source" title={lead.source}>
                    {lead.source}
                  </span>
                  {lead.isFiltered ? (
                    <span className="lead-capture-filtered-badge">Dismissed</span>
                  ) : null}
                </td>
                <td>
                  <span className="lead-capture-context" title={lead.context || undefined}>
                    {lead.context?.trim() || "No context provided"}
                  </span>
                </td>
                <td className="lead-capture-date">{formatCapturedAt(lead.capturedAt)}</td>
                <td className="lead-capture-actions-cell">
                  <HeaderActionRow className="lead-capture-actions">
                    {onConvertToProspect ? (
                      <HeaderActionButton
                        label="Add to prospects"
                        icon={<LuUserPlus />}
                        iconOnly={false}
                        size="compact"
                        tone="accent"
                        onClick={() => onConvertToProspect(lead)}
                      />
                    ) : null}
                    {onInvite ? (
                      <ActionIconButton
                        label="Send beta invite"
                        size="compact"
                        onClick={() => onInvite(lead.email)}
                      >
                        <LuUserPlus />
                      </ActionIconButton>
                    ) : null}
                    {onGrantAccess ? (
                      <ActionIconButton
                        label="Grant beta access"
                        size="compact"
                        disabled={grantInProgress}
                        onClick={() => onGrantAccess(lead.email)}
                      >
                        <LuShieldCheck />
                      </ActionIconButton>
                    ) : null}
                    <ActionIconButton
                      label="Copy lead"
                      size="compact"
                      onClick={() => void copyLead(lead)}
                    >
                      <LuCopy />
                    </ActionIconButton>
                    {onDismiss ? (
                      <ActionIconButton
                        label="Dismiss lead"
                        size="compact"
                        tone="danger"
                        disabled={isDismissing}
                        onClick={() => void dismissLead(lead)}
                      >
                        <LuTrash2 />
                      </ActionIconButton>
                    ) : null}
                  </HeaderActionRow>
                </td>
              </tr>
            );
          })}
        </AdminTable>
      )}
    </section>
  );
}
