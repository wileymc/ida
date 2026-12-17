import { LuArchive, LuArrowLeft, LuBuilding2, LuLink2, LuMerge } from "react-icons/lu";

interface MergePreview {
  people: number;
  notes: number;
  comments: number;
  tasks: number;
  meetings: number;
  excerpt_kind: "note" | "comment" | null;
  excerpt: string | null;
}

export interface MergeMatch {
  id: string;
  name: string;
  domains: string[];
  preview?: MergePreview | null;
}

interface AccountMergeReviewProps {
  name: string;
  domain?: string;
  sources: MergeMatch[];
  isEditing: boolean;
  isSaving: boolean;
  error: string;
  onBack: () => void;
  onSeparate: () => void;
  onMerge: () => void;
}

const recordLabels = [
  ["people", "person", "people"],
  ["notes", "note", "notes"],
  ["comments", "comment", "comments"],
  ["tasks", "task", "tasks"],
  ["meetings", "meeting", "meetings"],
] as const;

export function AccountMergeReview({
  name, domain, sources, isEditing, isSaving, error, onBack, onSeparate, onMerge,
}: AccountMergeReviewProps) {
  return (
    <div className="account-merge-review">
      <div className="account-merge-body">
        <section className="account-merge-target" aria-label="Account to keep">
          <span className="account-merge-target-icon"><LuBuilding2 aria-hidden="true" size={22} /></span>
          <div>
            <p className="account-merge-label">Merge into</p>
            <h4>{name}</h4>
            {domain && <p className="account-merge-domain">{domain}</p>}
          </div>
        </section>

        <section aria-labelledby="account-merge-archive-title">
          <h4 className="account-merge-label account-merge-archive-title" id="account-merge-archive-title">
            <LuArchive aria-hidden="true" size={14} /> Archive after merge
          </h4>
          <ul className="account-merge-sources">
            {sources.map(({ id, name: sourceName, domains, preview }) => (
              <li key={id}>
                <div className="account-merge-source-name">
                  <strong>{sourceName}</strong>
                  <span className="account-merge-domain">{domains.join(", ")}</span>
                </div>
                {preview && <>
                  <ul className="account-merge-counts" aria-label="Linked records">
                    {recordLabels.filter(([key]) => preview[key] > 0).map(([key, singular, plural]) => (
                      <li key={key}>{preview[key]} {preview[key] === 1 ? singular : plural}</li>
                    ))}
                  </ul>
                  {preview.excerpt && <p className="account-merge-excerpt">
                    <span>{preview.excerpt_kind === "note" ? "Note" : "Comment"}</span>
                    {preview.excerpt}
                  </p>}
                </>}
              </li>
            ))}
          </ul>
        </section>

        <p className="account-merge-hint"><LuLink2 aria-hidden="true" size={14} /> Linked records move. Old links redirect.</p>
        {error && <p className="account-merge-error" role="alert">{error}</p>}
      </div>
      <div className="account-merge-actions">
        <button type="button" autoFocus className="account-modal-btn account-merge-back" disabled={isSaving} onClick={onBack}>
          <LuArrowLeft aria-hidden="true" size={14} /> Back
        </button>
        {isEditing && <button type="button" className="account-modal-btn" disabled={isSaving} onClick={onSeparate}>Keep separate</button>}
        <button type="button" className="account-modal-btn account-merge-confirm" disabled={isSaving} onClick={onMerge}>
          <LuMerge aria-hidden="true" size={14} /> {isSaving ? "Saving…" : "Merge accounts"}
        </button>
      </div>
    </div>
  );
}
