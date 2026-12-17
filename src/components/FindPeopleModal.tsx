import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LuExternalLink, LuSearch, LuUserPlus } from "react-icons/lu";
import { toast } from "sonner";
import {
  HUNTER_DEPARTMENTS,
  HUNTER_SENIORITIES,
  normalizeHunterContacts,
  type HunterContact,
} from "../lib/hunter";
import { invoke, openUrl } from "../lib/platform";
import { normalizeProspectDomain } from "../lib/prospects";
import { queryKeys } from "../lib/queryClient";
import type { AccountPersonRecord } from "../types";
import { toastError } from "../utils/toastUtils";
import { ActionIconButton } from "./ActionIconButton";
import { CloseIcon } from "./icons";
import { SiteHeaderAnimatedLogo } from "./SiteHeaderAnimatedLogo";
import "./FindPeopleModal.css";

interface FindPeopleModalProps {
  accountId: string;
  accountName: string;
  domain: string | null | undefined;
  vaultId: string | null | undefined;
  onClose: () => void;
}

const contactSearchErrorMessage = (error: unknown): string => {
  const message = String(
    error instanceof Error ? error.message : (error ?? ""),
  ).trim();
  return message || "Contact search failed";
};

export function FindPeopleModal({
  accountId,
  accountName,
  domain,
  vaultId,
  onClose,
}: FindPeopleModalProps) {
  const queryClient = useQueryClient();
  const [contacts, setContacts] = useState<HunterContact[]>([]);
  const [selectedEmails, setSelectedEmails] = useState<Set<string>>(new Set());
  const [department, setDepartment] = useState("");
  const [seniority, setSeniority] = useState("");
  const [decisionMakersOnly, setDecisionMakersOnly] = useState(true);
  const [isSearching, setIsSearching] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const normalizedDomain = normalizeProspectDomain(domain ?? "");

  const searchContacts = async () => {
    if (!normalizedDomain) {
      toastError("Add a company domain before searching");
      return;
    }
    setIsSearching(true);
    try {
      const payload = await invoke<unknown>("find_hunter_contacts", {
        domain: normalizedDomain,
        limit: 10,
        department: department || null,
        seniority: seniority || null,
        decisionMaker: decisionMakersOnly,
      });
      const nextContacts = normalizeHunterContacts(payload).sort(
        (a, b) => b.confidence - a.confidence,
      );
      setContacts(nextContacts);
      setSelectedEmails(
        new Set(
          nextContacts
            .filter((contact) => contact.type !== "generic")
            .map((contact) => contact.email),
        ),
      );
      if (!nextContacts.length) {
        toast.info("No people matched these filters. Try a broader search.");
      }
    } catch (error) {
      console.error("Hunter contact search failed", error);
      setContacts([]);
      setSelectedEmails(new Set());
      toastError(contactSearchErrorMessage(error));
    } finally {
      setIsSearching(false);
    }
  };

  const saveContacts = async () => {
    if (!vaultId) {
      toastError("No active workspace is available for this prospect");
      return;
    }
    const selectedContacts = contacts.filter((contact) =>
      selectedEmails.has(contact.email),
    );
    if (!selectedContacts.length) return;

    setIsSaving(true);
    try {
      const existing = await invoke<AccountPersonRecord[]>(
        "get_account_people",
        { vaultId, accountId },
      );
      const linkedEmails = new Set(
        existing.map((record) => record.canonical_email.toLowerCase()),
      );
      let linkedCount = 0;

      for (const contact of selectedContacts) {
        const personId = await invoke<string>("upsert_person", {
          id: null,
          vaultId,
          canonicalEmail: contact.email,
          name: contact.name === contact.email ? null : contact.name,
          title: contact.position || null,
          isInternal: false,
          internalUserEmail: null,
        });
        if (linkedEmails.has(contact.email)) continue;
        await invoke<string>("upsert_account_person", {
          id: null,
          vaultId,
          accountId,
          personId,
          overrideRole: contact.position || null,
        });
        linkedEmails.add(contact.email);
        linkedCount += 1;
      }

      await queryClient.invalidateQueries({ queryKey: queryKeys.people.all });
      onClose();
      toast.success(
        linkedCount
          ? `Added ${linkedCount} ${linkedCount === 1 ? "person" : "people"} to ${accountName}`
          : "Those people are already linked to this prospect",
      );
    } catch (error) {
      console.error("Failed to add Hunter contacts", error);
      toastError(contactSearchErrorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  const close = () => {
    if (!isSaving) onClose();
  };

  return (
    <div
      className="modal-overlay find-people-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        className="modal-content find-people-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="find-people-modal-title"
      >
        <header className="modal-header find-people-modal__header">
          <div>
            <h2 id="find-people-modal-title">Find people</h2>
            <p>{accountName} · {normalizedDomain || "Company domain"}</p>
          </div>
          <ActionIconButton
            className="find-people-modal__close"
            label="Close find people dialog"
            tooltip={null}
            onClick={close}
            disabled={isSaving}
          >
            <CloseIcon width={16} height={16} />
          </ActionIconButton>
        </header>
        <div className="modal-body find-people-modal__body">
          <div className="find-people-filters">
            <label>
              <span>Department</span>
              <select
                value={department}
                onChange={(event) => setDepartment(event.target.value)}
                disabled={isSearching || isSaving}
              >
                {HUNTER_DEPARTMENTS.map(([value, label]) => (
                  <option key={value || "any"} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label>
              <span>Seniority</span>
              <select
                value={seniority}
                onChange={(event) => setSeniority(event.target.value)}
                disabled={isSearching || isSaving}
              >
                {HUNTER_SENIORITIES.map(([value, label]) => (
                  <option key={value || "any"} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label className="find-people-decision-makers">
              <input
                type="checkbox"
                checked={decisionMakersOnly}
                onChange={(event) => setDecisionMakersOnly(event.target.checked)}
                disabled={isSearching || isSaving}
              />
              Decision makers
            </label>
            <button
              className="btn-primary find-people-search-button"
              type="button"
              onClick={() => void searchContacts()}
              disabled={isSearching || isSaving}
            >
              <LuSearch aria-hidden="true" />
              {isSearching ? "Searching…" : "Find people"}
            </button>
          </div>

          {isSearching ? (
            <div className="find-people-state" aria-live="polite">
              <div className="find-people-loader" aria-hidden="true">
                <SiteHeaderAnimatedLogo
                  className="find-people-loader__logo"
                  size={46}
                />
              </div>
              <div className="find-people-state__copy">
                <strong>Finding people</strong>
                <span>Scanning public contact data for {normalizedDomain}</span>
              </div>
            </div>
          ) : null}

          {contacts.length > 0 && !isSearching ? (
            <div className="find-people-results">
              <div className="find-people-results__heading">
                <span>{contacts.length} {contacts.length === 1 ? "person" : "people"}</span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedEmails(
                      selectedEmails.size === contacts.length
                        ? new Set()
                        : new Set(contacts.map((contact) => contact.email)),
                    )
                  }
                >
                  {selectedEmails.size === contacts.length ? "Clear" : "Select all"}
                </button>
              </div>
              {contacts.map((contact) => {
                const evidenceUrl = contact.linkedinUrl || contact.sources[0]?.uri || "";
                return (
                  <div className="find-people-contact" key={contact.email}>
                    <input
                      type="checkbox"
                      checked={selectedEmails.has(contact.email)}
                      onChange={() =>
                        setSelectedEmails((current) => {
                          const next = new Set(current);
                          if (next.has(contact.email)) next.delete(contact.email);
                          else next.add(contact.email);
                          return next;
                        })
                      }
                      aria-label={`Add ${contact.name}`}
                    />
                    <div className="find-people-contact__body">
                      <div className="find-people-contact__topline">
                        <strong>{contact.name}</strong>
                        {contact.confidence ? <span>{Math.round(contact.confidence)}% confidence</span> : null}
                      </div>
                      <div className="find-people-contact__position">
                        {contact.position || [contact.department, contact.seniority].filter(Boolean).join(" · ") || "Role unavailable"}
                      </div>
                      <div className="find-people-contact__email">{contact.email}</div>
                    </div>
                    {evidenceUrl ? (
                      <ActionIconButton
                        className="find-people-contact__source"
                        label={`Open source for ${contact.name}`}
                        tooltip="Open source"
                        onClick={() => void openUrl(evidenceUrl)}
                      >
                        <LuExternalLink />
                      </ActionIconButton>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

        </div>
        {contacts.length > 0 && !isSearching ? (
          <footer className="modal-footer find-people-actions">
            <button
              className="btn-secondary btn-cancel"
              type="button"
              onClick={close}
              disabled={isSaving}
            >
              Cancel
            </button>
            <button
              className="btn-primary"
              type="button"
              onClick={() => void saveContacts()}
              disabled={!selectedEmails.size || isSaving}
            >
              <LuUserPlus aria-hidden="true" />
              {isSaving
                ? "Adding…"
                : selectedEmails.size
                  ? `Add selected (${selectedEmails.size})`
                  : "Add selected"}
            </button>
          </footer>
        ) : null}
      </section>
    </div>
  );
}
