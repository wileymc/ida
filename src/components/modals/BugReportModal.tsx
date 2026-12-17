import { useEffect, useMemo, useState } from "react";
import { invoke } from "../../lib/platform";
import { toast } from "sonner";
import { toastError } from "../../utils/toastUtils";
import { BugIcon, CloseIcon } from "../icons";
import "./BugReportModal.css";

interface BugReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  userEmail?: string;
  appVersion?: string | null;
}

const severityOptions = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "critical", label: "Critical" },
];

export function BugReportModal({
  isOpen,
  onClose,
  userEmail,
  appVersion,
}: BugReportModalProps) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [severity, setSeverity] = useState("medium");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setTitle("");
      setDescription("");
      setSeverity("medium");
      setSubmitting(false);
    }
  }, [isOpen]);

  const context = useMemo(() => {
    const payload = {
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
      platform: typeof navigator !== "undefined" ? navigator.platform : "",
      appVersion,
    };
    return JSON.stringify(payload);
  }, [appVersion]);

  if (!isOpen) return null;

  const handleSubmit = async () => {
    if (!title.trim() || !description.trim()) {
      toast.warning("Please provide a title and description");
      return;
    }

    try {
      setSubmitting(true);
      await invoke("submit_bug_report", {
        title: title.trim(),
        description: description.trim(),
        severity,
        appVersion,
        context,
      });
      toast.success("Thanks! We recorded your bug.");
      onClose();
    } catch (error) {
      console.error("Failed to submit bug report", error);
      toastError("Failed to submit bug report");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content bug-report-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <BugIcon width={18} height={18} /> Report a Bug
          </h3>
          <button className="modal-close" onClick={onClose}>
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="bug-report-field">
            <label>Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="What went wrong?"
              maxLength={160}
            />
          </div>

          <div className="bug-report-field">
            <label>Description</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Steps to reproduce, what you expected, and what happened."
              rows={6}
            />
          </div>

          <div className="bug-report-row">
            <div className="bug-report-field">
              <label>Severity</label>
              <div className="bug-severity-pills">
                {severityOptions.map((option) => (
                  <button
                    key={option.value}
                    className={`bug-severity-pill ${
                      severity === option.value ? "active" : ""
                    }`}
                    onClick={() => setSeverity(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="bug-report-meta">
              <span className="bug-meta-label">Reporter</span>
              <span className="bug-meta-value">{userEmail || "Unknown"}</span>
              {appVersion && (
                <span className="bug-meta-version">v{appVersion}</span>
              )}
            </div>
          </div>

          <div className="bug-report-actions">
            <button className="bug-btn-secondary" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button
              className="bug-btn-primary"
              onClick={handleSubmit}
              disabled={submitting || !title.trim() || !description.trim()}
            >
              {submitting ? "Sending..." : "Send"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
