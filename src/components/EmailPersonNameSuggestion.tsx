import { LuMail } from "react-icons/lu";
import type { EmailPersonNameSuggestion as NameSuggestion } from "../utils/emailPeople";
import "./EmailPersonNameSuggestion.css";

export function EmailPersonNameSuggestion({
  suggestion,
  pending = false,
  disabled = false,
  onApply,
}: {
  suggestion: NameSuggestion;
  pending?: boolean;
  disabled?: boolean;
  onApply: () => void;
}) {
  return (
    <button
      type="button"
      className="email-person-name-suggestion"
      disabled={pending || disabled}
      onClick={onApply}
      aria-label={`Update name to ${suggestion.suggestedName} from email`}
      title={`An email from ${suggestion.email} uses this name. Update this person’s name in People.`}
    >
      <LuMail size={11} aria-hidden="true" />
      <span>
        {pending ? "Updating name…" : `Use ${suggestion.suggestedName}`}
      </span>
    </button>
  );
}
