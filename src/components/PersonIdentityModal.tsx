import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { invoke } from "../lib/platform";
import { queryKeys } from "../lib/queryClient";
import type { IdentityDetail } from "../lib/peopleIdentity";
import type { AccountPersonRecord } from "../types";
import { hasPersonEmail, personHasEmail, readPersonIdentity } from "../utils/personIdentity";
import { ActionIconButton } from "./ActionIconButton";
import {
  LuArrowLeft,
  LuChevronRight,
  LuMail,
  LuMerge,
  LuPlus,
  LuX,
} from "react-icons/lu";
import { PersonAvatar } from "./PersonAvatar";
import { personAvatarSeed } from "../utils/personIdentity";
import "./modals/Modal.css";
import "./PersonIdentityModal.css";

export function PersonIdentityModal({
  vaultId,
  people,
  initialPersonId,
  senderEmail,
  onClose,
}: {
  vaultId: string;
  people: AccountPersonRecord[];
  initialPersonId?: string;
  senderEmail?: string;
  onClose: () => void;
}) {
  const titleId = useId();
  const emailId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [addingEmail, setAddingEmail] = useState(Boolean(senderEmail));
  const [editingEmail, setEditingEmail] = useState<string | null>(null);
  const [profileDraft, setProfileDraft] = useState<{
    name: string;
    title: string;
  } | null>(null);
  const draftRevision = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const [personId, setPersonId] = useState(initialPersonId || "");
  const [email, setEmail] = useState(senderEmail || "");
  const [merging, setMerging] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const candidates = useMemo(
    () => [
      ...new Map(
        people
          .filter((person) => person.vault_id === vaultId)
          .map((person) => [person.person_id, person]),
      ).values(),
    ],
    [people, vaultId],
  );
  const query = useQuery({
    queryKey: ["person-identity", vaultId, personId, sourceId],
    queryFn: () =>
      invoke<IdentityDetail>("people_identity", {
        write: false,
        request: {
          vault_id: vaultId,
          person_id: personId,
          source_person_id: sourceId || undefined,
        },
      }),
    enabled: Boolean(personId),
    retry: false,
    staleTime: 0,
    gcTime: 5 * 60 * 1000,
    meta: { persist: false },
    refetchOnWindowFocus: false,
  });
  const detail = query.data;
  const otherOwner = candidates.find(
    (person) => person.person_id !== personId && personHasEmail(person, email),
  );
  const disabled = busy || query.isFetching || !detail;
  const editing = addingEmail || editingEmail !== null || profileDraft !== null;
  const addressAlreadyLinked =
    detail &&
    readPersonIdentity(detail.person).emails.some(
      (item) => item.email === email.trim().toLowerCase(),
    );
  const cancelEdit = () => {
    setAddingEmail(false);
    setEditingEmail(null);
    setProfileDraft(null);
    setEmail("");
    setError("");
    draftRevision.current = null;
  };
  const close = () => {
    if (!busy) onClose();
  };
  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      previousFocus?.focus();
    };
  }, []);
  const selectedPerson = candidates.find(
    (person) => person.person_id === personId,
  );
  // Account rows already contain everything needed to paint the read view.
  // Keep the server detail separate: only it supplies a revision for writes.
  const person = detail?.person ||
    (selectedPerson && {
      ...selectedPerson,
      name: selectedPerson.person_name,
      title: selectedPerson.person_title,
    });
  const name = person?.name || (person && hasPersonEmail(person) ? person.canonical_email : "Manage person");
  const resetMerge = () => {
    setMerging(false);
    setSourceId("");
    setChoices({});
    setError("");
  };
  const reviewMerge = (id = "") => {
    cancelEdit();
    setSourceId(id);
    setChoices({});
    setError("");
    setMerging(true);
  };
  const save = async (action: string, address?: string) => {
    if (!detail || disabled) return;
    setBusy(true);
    setError("");
    try {
      await invoke("people_identity", {
        write: true,
        request: {
          vault_id: vaultId,
          person_id: personId,
          source_person_id: sourceId || undefined,
          action,
          email: address,
          expected_revision: draftRevision.current || detail.revision,
          previous_email: action === "edit_email" ? editingEmail : undefined,
          name: action === "update_profile" ? profileDraft?.name : undefined,
          title: action === "update_profile" ? profileDraft?.title : undefined,
          resolutions: choices,
        },
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.people.all }),
        queryClient.invalidateQueries({
          queryKey: ["person-identity", vaultId],
          refetchType: "none",
        }),
      ]);
      toast.success(
        action === "merge"
          ? "People merged. History and addresses are linked."
          : action === "update_profile"
            ? "Person details updated"
            : "Email addresses updated",
      );
      if (action === "merge" || (action === "add_email" && senderEmail))
        onClose();
      else {
        cancelEdit();
        await query.refetch();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <dialog
      ref={dialogRef}
      className="modal-content person-identity-modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy && editing) cancelEdit();
        else close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="person-identity-modal__content">
        <header className="modal-header person-identity-modal__header">
          {merging ? (
            <ActionIconButton
              label="Back to person details"
              tooltip={null}
              disabled={busy}
              onClick={resetMerge}
            >
              <LuArrowLeft aria-hidden="true" />
            </ActionIconButton>
          ) : selectedPerson ? (
            <PersonAvatar
              email={personAvatarSeed(selectedPerson)}
              name={name}
              size={28}
            />
          ) : (
            <LuMail
              className="person-identity-modal__header-icon"
              aria-hidden="true"
            />
          )}
          <div className="person-identity-modal__heading">
            <h2 id={titleId}>
              {merging ? "Merge people" : senderEmail ? "Link email" : name}
            </h2>
            <span>
              {merging
                ? `Keep ${name}`
                : senderEmail
                  ? "Email addresses"
                  : "Person details"}
            </span>
          </div>
          <ActionIconButton
            label="Close manage person"
            tooltip={null}
            disabled={busy}
            onClick={close}
          >
            <LuX aria-hidden="true" />
          </ActionIconButton>
        </header>

        <div className="modal-body person-identity-modal__body">
          {(!initialPersonId || senderEmail) && !merging && (
            <label className="person-identity-modal__field">
              Person
              <select
                value={personId}
                disabled={busy}
                autoFocus
                onChange={(event) => {
                  if (!senderEmail) cancelEdit();
                  draftRevision.current = null;
                  setPersonId(event.target.value);
                  resetMerge();
                }}
              >
                <option value="">Select a person…</option>
                {candidates.map((person) => (
                  <option key={person.person_id} value={person.person_id}>
                    {person.person_name || (hasPersonEmail(person) ? person.canonical_email : "Unnamed person")}
                    {person.person_name && hasPersonEmail(person) ? ` · ${person.canonical_email}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!candidates.length && (
            <p>Add a person to this account to link an email.</p>
          )}
          {personId && !person && query.isPending && (
            <p role="status">Loading person details…</p>
          )}
          {query.isError && (
            <div role="alert" className="person-identity-modal__error">
              <span>{String(query.error)}</span>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void query.refetch()}
              >
                Retry
              </button>
            </div>
          )}

          {person && !merging && (
            <>
              {!senderEmail && (
                <section
                  className="person-identity-modal__profile"
                  aria-label="Person details"
                >
                  {profileDraft ? (
                    <form
                      className="person-identity-modal__add-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void save("update_profile");
                      }}
                    >
                      <label className="person-identity-modal__field">
                        Name
                        <input
                          value={profileDraft.name}
                          maxLength={500}
                          disabled={busy}
                          autoFocus
                          onChange={(event) =>
                            setProfileDraft({
                              ...profileDraft,
                              name: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label className="person-identity-modal__field">
                        Job title
                        <input
                          value={profileDraft.title}
                          maxLength={500}
                          disabled={busy}
                          onChange={(event) =>
                            setProfileDraft({
                              ...profileDraft,
                              title: event.target.value,
                            })
                          }
                        />
                      </label>
                      <div className="person-identity-modal__form-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={busy}
                          onClick={cancelEdit}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="btn-primary"
                          disabled={
                            disabled ||
                            (profileDraft.name.trim() ===
                              (person.name || "") &&
                              profileDraft.title.trim() ===
                                (person.title || ""))
                          }
                        >
                          {busy ? "Saving…" : "Save details"}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="person-identity-modal__section-header">
                        <h3 className="person-identity-modal__section-title">
                          Profile
                        </h3>
                        <button
                          type="button"
                          className="person-identity-modal__text-action"
                          disabled={disabled || editing}
                          onClick={() => {
                            draftRevision.current = detail?.revision || null;
                            setError("");
                            setProfileDraft({
                              name: person.name || "",
                              title: person.title || "",
                            });
                          }}
                        >
                          Edit details
                        </button>
                      </div>
                      <dl className="person-identity-modal__details">
                        <div>
                          <dt>Name</dt>
                          <dd>{person.name || "Not set"}</dd>
                        </div>
                        <div>
                          <dt>Job title</dt>
                          <dd>{person.title || "Not set"}</dd>
                        </div>
                      </dl>
                    </>
                  )}
                </section>
              )}
              <h3 className="person-identity-modal__section-title">
                Email addresses
              </h3>
              <ul
                className="person-identity-modal__emails"
                aria-label="Linked email addresses"
              >
                {readPersonIdentity(person).emails.map((item) => (
                  <li key={item.email}>
                    <div className="person-identity-modal__address">
                      <span>{item.email}</span>
                      {item.email === person.canonical_email ? (
                        <small>Primary</small>
                      ) : item.retired ? (
                        <small title="Retained for historical emails and meetings">
                          Retired
                        </small>
                      ) : null}
                    </div>
                    <div className="person-identity-modal__email-actions">
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={disabled || editing}
                        aria-label={`Edit ${item.email}`}
                        onClick={() => {
                          draftRevision.current = detail?.revision || null;
                          setEditingEmail(item.email);
                          setEmail(item.email);
                          setError("");
                        }}
                      >
                        Edit
                      </button>
                      {item.email !== person.canonical_email &&
                        !item.retired && (
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={disabled || editing}
                            onClick={() => void save("set_primary", item.email)}
                          >
                            Make primary
                          </button>
                        )}
                      {item.email !== person.canonical_email && (
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={disabled || editing}
                          onClick={() =>
                            void save(
                              item.retired ? "add_email" : "retire_email",
                              item.email,
                            )
                          }
                        >
                          {item.retired ? "Restore" : "Retire"}
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>

              {addingEmail || editingEmail !== null ? (
                <form
                  className="person-identity-modal__add-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!otherOwner && !(editingEmail && addressAlreadyLinked))
                      void save(
                        editingEmail ? "edit_email" : "add_email",
                        email,
                      );
                  }}
                >
                  <div className="person-identity-modal__field">
                    <label htmlFor={emailId}>
                      {editingEmail
                        ? "Edit email address"
                        : "Add email address"}
                    </label>
                    <div className="person-identity-modal__input-row">
                      <input
                        id={emailId}
                        type="email"
                        value={email}
                        disabled={busy}
                        required
                        maxLength={254}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        autoFocus
                        placeholder="name@company.com"
                        onChange={(event) => {
                          setEmail(event.target.value);
                          setError("");
                        }}
                      />
                      {!otherOwner && (
                        <button
                          type="submit"
                          className="btn-primary"
                          disabled={
                            disabled ||
                            !email.trim() ||
                            Boolean(editingEmail && addressAlreadyLinked)
                          }
                        >
                          {busy
                            ? "Saving…"
                            : editingEmail
                              ? "Save email"
                              : "Add"}
                        </button>
                      )}
                    </div>
                  </div>
                  {editingEmail && (
                    <p>
                      The previous address will be retired and kept for
                      historical emails and meetings.
                      {editingEmail === person.canonical_email &&
                        " The new address will be primary."}
                    </p>
                  )}
                  {editingEmail &&
                    addressAlreadyLinked &&
                    email.trim().toLowerCase() !== editingEmail && (
                      <p role="status">
                        This address is already linked. Cancel to make it
                        primary or restore it.
                      </p>
                    )}
                  {otherOwner && (
                    <div className="person-identity-modal__owner">
                      <p>
                        This email belongs to{" "}
                        {otherOwner.person_name || otherOwner.canonical_email}.
                      </p>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={disabled}
                        onClick={() => reviewMerge(otherOwner.person_id)}
                      >
                        Review merge
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="person-identity-modal__text-action"
                    disabled={busy}
                    onClick={cancelEdit}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="person-identity-modal__text-action"
                  disabled={disabled || editing}
                  onClick={() => {
                    draftRevision.current = detail?.revision || null;
                    setError("");
                    setAddingEmail(true);
                  }}
                >
                  <LuPlus aria-hidden="true" /> Add email address
                </button>
              )}

              {candidates.length > 1 && (
                <details className="person-identity-modal__more">
                  <summary>
                    <LuChevronRight aria-hidden="true" /> More options
                  </summary>
                  <button
                    type="button"
                    className="person-identity-modal__text-action"
                    disabled={disabled || editing}
                    onClick={() => reviewMerge()}
                  >
                    <LuMerge aria-hidden="true" /> Merge duplicate person…
                  </button>
                </details>
              )}
            </>
          )}

          {personId && merging && (
            <>
              <label className="person-identity-modal__field">
                Duplicate person
                <select
                  value={sourceId}
                  disabled={busy}
                  autoFocus
                  onChange={(event) => {
                    setSourceId(event.target.value);
                    setChoices({});
                    setError("");
                  }}
                >
                  <option value="">Select a duplicate…</option>
                  {candidates
                    .filter((person) => person.person_id !== personId)
                    .map((person) => (
                      <option key={person.person_id} value={person.person_id}>
                        {person.person_name || (hasPersonEmail(person) ? person.canonical_email : "Unnamed person")}
                        {person.person_name && hasPersonEmail(person)
                          ? ` · ${person.canonical_email}`
                          : ""}
                      </option>
                    ))}
                </select>
              </label>
              {detail?.source && (
                <>
                  <p className="person-identity-modal__merge-note">
                    Move this person’s emails and history to{" "}
                    <strong>{name}</strong>. The duplicate will be removed.{" "}
                    {name}’s primary email and avatar stay the same.
                  </p>
                  {detail.conflicts.map((item) => (
                    <fieldset key={item.key}>
                      <legend>{item.label} · keep one</legend>
                      {(["target", "source"] as const).map((side) => (
                        <label key={side}>
                          <input
                            type="radio"
                            name={item.key}
                            checked={choices[item.key] === side}
                            disabled={busy}
                            onChange={() =>
                              setChoices((previous) => ({
                                ...previous,
                                [item.key]: side,
                              }))
                            }
                          />
                          {item[side]}
                        </label>
                      ))}
                    </fieldset>
                  ))}
                </>
              )}
            </>
          )}
          {error && (
            <div role="alert" className="person-identity-modal__error">
              <span>{error}</span>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => {
                  setChoices({});
                  cancelEdit();
                  void query.refetch();
                }}
              >
                Refresh details
              </button>
            </div>
          )}
          {busy && !merging && !editing && <p role="status">Saving…</p>}
        </div>

        {merging && (
          <footer className="modal-footer person-identity-modal__footer">
            <button
              type="button"
              className="btn-secondary btn-cancel"
              disabled={busy}
              onClick={resetMerge}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={
                disabled ||
                !detail?.source ||
                detail.conflicts.some((item) => !choices[item.key])
              }
              onClick={() => void save("merge")}
            >
              {busy ? "Merging…" : "Merge people"}
            </button>
          </footer>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
