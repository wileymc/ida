import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { NewSpeakerPerson } from "../../hooks/useTranscriptSpeakers";
import { getErrorMessage } from "../../utils/toastUtils";
import "../modals/Modal.css";

interface AddSpeakerPersonModalProps {
  search: string;
  accountName?: string | null;
  onSave: (person: NewSpeakerPerson) => Promise<void>;
  onClose: () => void;
}

export function AddSpeakerPersonModal({ search, accountName, onSave, onClose }: AddSpeakerPersonModalProps) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [personId] = useState(() => crypto.randomUUID());
  const [name, setName] = useState(search.includes("@") ? "" : search);
  const [email, setEmail] = useState(search.includes("@") ? search : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return createPortal(
    <dialog
      ref={dialog}
      className="modal-content transcription-speaker-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
    >
      <header className="modal-header">
        <h2 id={`${id}-title`}>{accountName ? `Add person to ${accountName}` : "Add account person"}</h2>
      </header>
      <form className="paste-form" onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim() || saving) return;
        setSaving(true);
        setError("");
        try {
          await onSave({ id: personId, name: name.trim(), email: email.trim() || null });
          onClose();
        } catch (cause) {
          setError(getErrorMessage(cause));
          setSaving(false);
        }
      }}>
        <div className="form-group">
          <label htmlFor={`${id}-name`}>Name</label>
          <input id={`${id}-name`} className="paste-input" value={name} maxLength={200}
            onChange={(event) => setName(event.target.value)} autoFocus required disabled={saving} />
        </div>
        <div className="form-group">
          <label htmlFor={`${id}-email`}>Email (optional)</label>
          <input id={`${id}-email`} className="paste-input" value={email} type="email" maxLength={254}
            onChange={(event) => setEmail(event.target.value)} disabled={saving} />
        </div>
        {error && <p role="alert">{error}</p>}
        <footer className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={saving || !name.trim()}>
            {saving ? "Adding…" : "Add and assign"}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
