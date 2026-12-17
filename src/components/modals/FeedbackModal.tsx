import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "../../lib/platform";
import { toast } from "sonner";
import { toastError } from "../../utils/toastUtils";
import { CloseIcon, ThumbDownIcon, CheckIcon } from "../icons";
import "./FeedbackModal.css";

interface FeedbackModalProps {
  isOpen: boolean;
  onClose: () => void;
  query: string;
  originalResponse: string;
}

const feedbackTypes = [
  { value: "incorrect", label: "Incorrect", description: "The answer was wrong or contained errors" },
  { value: "incomplete", label: "Incomplete", description: "Missing important information" },
  { value: "outdated", label: "Outdated", description: "Information is no longer accurate" },
  { value: "other", label: "Other", description: "Other issue with the response" },
];

interface Correction {
  id: number;
  query: string;
  original_response: string;
  corrected_response: string;
  feedback_type: string;
  context: string | null;
  created_at: number;
  times_used: number;
}

export function FeedbackModal({
  isOpen,
  onClose,
  query,
  originalResponse,
}: FeedbackModalProps) {
  const [correctedResponse, setCorrectedResponse] = useState("");
  const [feedbackType, setFeedbackType] = useState("incorrect");
  const [context, setContext] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [existingCorrection, setExistingCorrection] = useState<Correction | null>(null);

  useEffect(() => {
    if (isOpen) {
      // Check for existing correction first
      invoke<Correction | null>("get_correction_by_query", {
        query,
        originalResponse,
      }).then((existing) => {
        if (existing) {
          setExistingCorrection(existing);
          setCorrectedResponse(existing.corrected_response);
          setFeedbackType(existing.feedback_type);
          setContext(existing.context || "");
        } else {
          setExistingCorrection(null);
          setCorrectedResponse(originalResponse);
          setFeedbackType("incorrect");
          setContext("");
        }
        setSubmitting(false);
      }).catch(() => {
        // Fall back to original response on error
        setExistingCorrection(null);
        setCorrectedResponse(originalResponse);
        setFeedbackType("incorrect");
        setContext("");
        setSubmitting(false);
      });
    }
  }, [isOpen, query, originalResponse]);

  if (!isOpen) return null;

  const handleSubmit = async () => {
    if (!correctedResponse.trim()) {
      toast.warning("Please provide the corrected response");
      return;
    }

    // Don't submit if the response wasn't actually changed from original
    if (!existingCorrection && correctedResponse.trim() === originalResponse.trim()) {
      toast.warning("Please modify the response to provide a correction");
      return;
    }

    try {
      setSubmitting(true);

      if (existingCorrection) {
        // Update existing correction
        await invoke("update_correction", {
          correctionId: existingCorrection.id,
          correctedResponse: correctedResponse.trim(),
          context: context.trim() || null,
        });
        toast.success("Your correction has been updated.");
      } else {
        // Create new correction
        await invoke("add_correction", {
          query,
          originalResponse,
          correctedResponse: correctedResponse.trim(),
          feedbackType,
          context: context.trim() || null,
        });
        toast.success("Thanks! Your correction has been saved and will improve future responses.");
      }
      onClose();
    } catch (error) {
      console.error("Failed to submit correction", error);
      toastError("Failed to submit correction");
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content feedback-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <ThumbDownIcon width={18} height={18} /> {existingCorrection ? "Edit Correction" : "Correct This Response"}
          </h3>
          <button className="modal-close" onClick={onClose}>
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        <div className="modal-body">
          <p className="feedback-description">
            {existingCorrection
              ? "You previously submitted a correction for this response. You can update it below."
              : "Help Ida learn by providing the correct answer. Your correction will be used to improve future responses to similar questions."}
          </p>

          <div className="feedback-field">
            <label>Your Question</label>
            <div className="feedback-readonly">{query}</div>
          </div>

          <div className="feedback-field">
            <label>What was wrong?</label>
            <div className="feedback-type-pills">
              {feedbackTypes.map((option) => (
                <button
                  key={option.value}
                  className={`feedback-type-pill ${
                    feedbackType === option.value ? "active" : ""
                  }`}
                  onClick={() => setFeedbackType(option.value)}
                  title={option.description}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="feedback-field">
            <label>Corrected Response</label>
            <textarea
              value={correctedResponse}
              onChange={(e) => setCorrectedResponse(e.target.value)}
              placeholder="Edit the response to provide the correct answer..."
              rows={8}
              className="feedback-textarea"
            />
            <span className="feedback-hint">
              Edit the response above to provide the correct information
            </span>
          </div>

          <div className="feedback-field">
            <label>Additional Context (Optional)</label>
            <textarea
              value={context}
              onChange={(e) => setContext(e.target.value)}
              placeholder="Any additional notes about this correction (e.g., 'This changed in version 2.0')"
              rows={2}
              className="feedback-textarea feedback-textarea-small"
            />
          </div>

          <div className="feedback-actions">
            <button className="feedback-btn-secondary" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button
              className="feedback-btn-primary"
              onClick={handleSubmit}
              disabled={submitting || !correctedResponse.trim() || (!existingCorrection && correctedResponse.trim() === originalResponse.trim())}
            >
              {submitting ? (
                "Saving..."
              ) : (
                <>
                  <CheckIcon width={14} height={14} /> {existingCorrection ? "Update Correction" : "Save Correction"}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
