import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { invoke } from "../lib/platform";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryClient";
import { normalizeStageConfigs, stageNames } from "../utils/accountStages";
import { CloseIcon, AccountIcon } from "./icons";
import type { Account, AccountSummary, NullableEntityId, WorkspaceConfig } from "../types";
import { toastError, toastSuccess } from "../utils/toastUtils";
import { AccountMergeReview, type MergeMatch } from "./AccountMergeReview";
import { LuMerge } from "react-icons/lu";
import { AccountDropdownPicker } from "./AccountDropdownPicker";
import { SharedPill } from "./shared/SharedPill";
import excludedDomainList from "../../shared/src/non_company_domains.txt?raw";
import { normalizeDomainForComparison, parseAccountDomains } from "../utils/accountDomains";
import "./AccountModal.css";

const SAVE_TIMEOUT_MS = 15000;

const excludedDomains = new Set(excludedDomainList.trim().split(/\s+/));
const hostPattern = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function companyDomains(values: string[]) {
  return values.map((v) => normalizeDomainForComparison(v).replace(/\.$/, ""))
    .filter((v) => v.length <= 253 && hostPattern.test(v) && !excludedDomains.has(v));
}

function mergeAccountDomains(existingDomains: string[], input: string): string[] {
  const nextDomains = [...existingDomains];
  input
    .split(/[,\n;]/)
    .map(normalizeDomainForComparison)
    .filter((domain): domain is string => Boolean(domain))
    .forEach((domain) => {
      if (!nextDomains.some((existing) => existing.toLowerCase() === domain.toLowerCase())) {
        nextDomains.push(domain);
      }
    });
  return nextDomains;
}

interface AccountModalProps {
  account: Account | null;
  onSave: (data: {
    name: string;
    domain?: string;
    industry?: string;
    stage?: string;
    estimated_deal_size: number | null;
    parent_account_id?: NullableEntityId;
  }) => Promise<void>;
  onMerged?: (id: string) => void;
  onClose: () => void;
  isLoading?: boolean;
}

export function AccountModal({ account, onSave, onMerged, onClose, isLoading = false }: AccountModalProps) {
  const [name, setName] = useState(account?.name || "");
  const [domains, setDomains] = useState<string[]>(() => parseAccountDomains(account?.domain));
  const [domainInput, setDomainInput] = useState("");
  const [industry, setIndustry] = useState(account?.industry || "");
  const [stage, setStage] = useState(account?.stage || "");
  const [estimatedDealSize, setEstimatedDealSize] = useState<string>(
    account?.estimated_deal_size?.toString() || ""
  );
  const [isSaving, setIsSaving] = useState(false);

  const client = useQueryClient();
  const [newAccountId] = useState(() => crypto.randomUUID());
  const [review, setReview] = useState<MergeMatch[] | null>(null);
  const [mergeError, setMergeError] = useState("");
  const submitting = useRef(false);

  // Parent account picker state
  const [parentAccountId, setParentAccountId] = useState<NullableEntityId>(null);
  const parentSelectionInitializedRef = useRef(false);

  const handleParentAccountChange = (value: NullableEntityId) => {
    // Mark as user-driven so a late existingParent query result cannot clobber this selection.
    parentSelectionInitializedRef.current = true;
    setParentAccountId(value);
  };

  const { data: workspaceConfig } = useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
  });

  const availableStages = useMemo(
    () => stageNames(normalizeStageConfigs(workspaceConfig?.account_stages ?? null)),
    [workspaceConfig?.account_stages]
  );

  // All accounts for the parent account picker (excluding this account itself)
  const { data: allAccountSummaries } = useQuery({
    queryKey: queryKeys.accounts.list(),
    queryFn: () => invoke<AccountSummary[]>("get_all_accounts_with_stats"),
    staleTime: 30 * 1000,
  });
  const accountPickerOptions = useMemo(
    () =>
      (allAccountSummaries ?? [])
        .map((s) => s.account)
        .filter((a) => a.id !== account?.id)
        .map((a) => ({ id: a.id, name: a.name, domain: a.domain ?? undefined })),
    [allAccountSummaries, account?.id]
  );

  const vaultId = account?.vault_id ?? workspaceConfig?.active_vaults?.[0]?.vault_id;
  const submittedDomains = mergeAccountDomains(domains, domainInput);
  const matchKeys = new Set(companyDomains(submittedDomains));
  const findMatches = (summaries: AccountSummary[]): MergeMatch[] =>
    summaries.flatMap(({ account: candidate }) => {
      if (!vaultId || candidate.vault_id !== vaultId || String(candidate.id) === String(account?.id)) {
        return [];
      }
      const overlap = companyDomains(parseAccountDomains(candidate.domain)).filter((key) => matchKeys.has(key));
      return overlap.length ? [{ id: String(candidate.id), name: candidate.name, domains: overlap }] : [];
    });
  const matches = findMatches(allAccountSummaries ?? []);

  // Load the existing parent account when editing
  const { data: existingParent } = useQuery({
    queryKey: queryKeys.accounts.parentAccount(account?.id ?? 0),
    queryFn: () => invoke<Account | null>("get_account_parent", { memberAccountId: account!.id }),
    enabled: account !== null,
  });
  useEffect(() => {
    // Reset initialization guard when opening for a different account.
    parentSelectionInitializedRef.current = false;
  }, [account?.id]);

  // Sync existingParent into local state once loaded
  useEffect(() => {
    if (!parentSelectionInitializedRef.current && existingParent !== undefined) {
      setParentAccountId(existingParent?.id ?? null);
      parentSelectionInitializedRef.current = true;
    }
  }, [existingParent]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting.current) {
        if (review) setReview(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, review]);

  const save = async (action: "review" | "merge" | "separate") => {
    if (!name.trim() || submitting.current || isLoading) return;
    submitting.current = true;
    const trimmedDealSize = estimatedDealSize.trim();
    const parsedDealSize = trimmedDealSize ? Number.parseInt(trimmedDealSize, 10) : null;
    const dealSize = Number.isNaN(parsedDealSize) ? null : parsedDealSize;

    setIsSaving(true);
    try {
      setMergeError("");
      if (action === "review" && vaultId && matchKeys.size) {
        // A workspace can have a match that this device has not synced yet.
        const latest = await invoke<MergeMatch[]>("get_account_merge_matches", {
          vaultId, request: { target_id: String(account?.id ?? newAccountId), domain: submittedDomains.join(", ") },
        }).catch(async () => findMatches(await invoke<AccountSummary[]>("get_all_accounts_with_stats")));
        if (latest.length) {
          setReview(latest);
          return;
        }
      }
      if (action === "merge" && review && vaultId) {
        const targetId = String(account?.id ?? newAccountId);
        await invoke("merge_accounts", {
          vaultId,
          request: {
            target_id: targetId,
            expected_updated_at: account?.updated_at ?? null,
            source_ids: review.map((source) => source.id),
            name: name.trim(),
            domain: submittedDomains.join(", "),
            industry: industry.trim() || null,
            stage: stage || null,
            estimated_deal_size: dealSize,
          },
        });
        // Parent links live in the device database and move with the merge.
        // Apply a new picker selection only when the user changed it.
        if (parentAccountId !== (existingParent?.id ?? null) && !review.some((s) => s.id === String(parentAccountId))) {
          try {
            if (parentAccountId != null) await invoke("set_account_parent", { memberAccountId: targetId, parentAccountId });
            else await invoke("remove_account_parent", { memberAccountId: targetId });
          } catch {
            toastError("Accounts merged, but the parent selection could not be saved.");
          }
        }
        void client.invalidateQueries({ queryKey: queryKeys.accounts.all });
        window.dispatchEvent(new CustomEvent("account-updated", { detail: { accountId: targetId } }));
        toastSuccess(`Merged into ${name.trim()}`);
        onClose();
        onMerged?.(targetId);
        return;
      }
      let timeoutId: number | null = null;
      try {
        await Promise.race([
          onSave({
            name: name.trim(),
            domain: submittedDomains.join(", ") || undefined,
            industry: industry.trim() || undefined,
            stage: stage || undefined,
            estimated_deal_size: dealSize,
            parent_account_id: parentAccountId,
          }),
          new Promise<never>((_, reject) => {
            timeoutId = window.setTimeout(() => {
              reject(new Error("Save request timed out"));
            }, SAVE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
        }
      }
    } catch (error) {
      console.error("Account save did not complete:", error);
      const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Failed to save account";
      if (action === "merge") {
        setMergeError(message);
        return;
      }
      if (message === "Save request timed out") {
        toastError("Save timed out. Please try again.");
      } else {
        toastError(message);
      }
    } finally {
      submitting.current = false;
      setIsSaving(false);
    }
  };

  const addDomainInput = () => {
    setDomains((previous) => mergeAccountDomains(previous, domainInput));
    setDomainInput("");
  };

  const removeDomain = (domainToRemove: string) => {
    setDomains((previous) => previous.filter((domain) => domain !== domainToRemove));
  };

  const isEditing = account !== null;

  return createPortal(
    <div className="account-modal-overlay" onClick={() => { if (!submitting.current) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="account-editor-title" className={review ? "account-modal account-modal--merge" : "account-modal"} onClick={(e) => e.stopPropagation()}>
        <div className="account-modal-header">
          <div className="account-modal-title">
            {review ? <LuMerge aria-hidden="true" size={17} /> : <AccountIcon width={18} height={18} />}
            <h3 id="account-editor-title">{review ? "Review merge" : isEditing ? "Edit Account" : "New Account"}</h3>
          </div>
          <button aria-label="Close" disabled={isSaving} className="account-modal-close" onClick={onClose}>
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        {review ? <AccountMergeReview
          name={name.trim()}
          domain={submittedDomains[0]}
          sources={review}
          isEditing={isEditing}
          isSaving={isSaving}
          error={mergeError}
          onBack={() => setReview(null)}
          onSeparate={() => void save("separate")}
          onMerge={() => void save("merge")}
        /> : <form onSubmit={(e) => { e.preventDefault(); void save("review"); }} className="account-modal-form">
          <fieldset className="account-modal-fields" disabled={isSaving || isLoading}>
          <div className="account-form-group">
            <label htmlFor="account-name">Account Name *</label>
            <input
              id="account-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Acme Corporation"
              autoFocus
              required
            />
          </div>

          <div className="account-form-group">
            <label htmlFor="account-domain">Domains</label>
            <div className="account-domain-editor">
              {domains.length > 0 ? (
                <div className="account-domain-editor__pills">
                  {domains.map((domain) => (
                    <SharedPill
                      key={domain}
                      onRemove={() => removeDomain(domain)}
                      removeLabel={`Remove ${domain}`}
                      title={`Remove ${domain}`}
                    >
                      {domain}
                    </SharedPill>
                  ))}
                </div>
              ) : null}
              <input
                id="account-domain"
                type="text"
                value={domainInput}
                onChange={(e) => setDomainInput(e.target.value)}
                onBlur={addDomainInput}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === "," || e.key === ";") {
                    e.preventDefault();
                    addDomainInput();
                  }
                }}
                placeholder={domains.length > 0 ? "Add another domain" : "e.g., acme.com, acme.co.uk"}
              />
            </div>
            <span className="account-form-hint">
              {matches.length
                ? `Shared company domain with ${matches.map((match) => match.name).join(", ")}. Review the match when you save.`
                : "Separate domains with commas. The first is used for the logo."}
            </span>
          </div>

          <div className="account-form-group account-form-group--parent">
            <label>Parent Account</label>
            <AccountDropdownPicker
              options={accountPickerOptions}
              value={parentAccountId}
              onChange={handleParentAccountChange}
              placeholder="No parent account"
              includeNoneOption
              noneLabel="No parent account"
            />
            <span className="account-form-hint">
              Assign a parent account to group related accounts together.
            </span>
          </div>

          <div className="account-form-row">
            <div className="account-form-group">
              <label htmlFor="account-industry">Industry</label>
              <input
                id="account-industry"
                type="text"
                value={industry}
                onChange={(e) => setIndustry(e.target.value)}
                placeholder="e.g., Financial Services"
              />
            </div>

            <div className="account-form-group">
              <label htmlFor="account-stage">Stage</label>
              <select
                id="account-stage"
                value={stage}
                onChange={(e) => setStage(e.target.value)}
              >
                <option value="">Select stage...</option>
                {availableStages.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="account-form-group">
            <label htmlFor="account-deal-size">Estimated Deal Size</label>
            <div className="account-form-input-with-prefix">
              <span className="account-form-input-prefix">$</span>
              <input
                id="account-deal-size"
                type="text"
                inputMode="numeric"
                value={estimatedDealSize}
                onChange={(e) => {
                  // Only allow numeric input
                  const value = e.target.value.replace(/[^0-9]/g, "");
                  setEstimatedDealSize(value);
                }}
                placeholder="e.g., 50000"
              />
            </div>
            <span className="account-form-hint">
              Helps prioritize accounts by potential value
            </span>
          </div>

          <div className="account-modal-actions">
            <button
              type="button"
              className="account-modal-btn account-modal-btn-secondary"
              onClick={onClose}
              disabled={isSaving || isLoading}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="account-modal-btn account-modal-btn-primary"
              disabled={!name.trim() || isSaving || isLoading || (!vaultId && matchKeys.size > 0 && !workspaceConfig)}
            >
              {isSaving || isLoading ? "Saving..." : matches.length ? "Review merge" : isEditing ? "Save Changes" : "Create Account"}
            </button>
          </div>
          </fieldset>
        </form>}
      </div>
    </div>,
    document.body
  );
}
