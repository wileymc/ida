import { useEffect, useMemo, useState } from "react";
import { invoke } from "../../lib/platform";
import { toast } from "sonner";
import { toastError } from "../../utils/toastUtils";
import { BugIcon, CloseIcon, CheckIcon, AlertIcon } from "../icons";
import "./BugReportsAdminModal.css";

interface BugReport {
  id: number;
  title: string;
  description: string;
  severity: string;
  status: string;
  app_version?: string | null;
  context?: string | null;
  created_by: string;
  created_at: number;
}

interface BugReportsAdminModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const statusLabels: Record<string, string> = {
  open: "Open",
  in_progress: "In Progress",
  resolved: "Resolved",
};

export function BugReportsAdminModal({ isOpen, onClose }: BugReportsAdminModalProps) {
  const [bugs, setBugs] = useState<BugReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [filterStatus, setFilterStatus] = useState<"all" | keyof typeof statusLabels>("open");
  const [updatingId, setUpdatingId] = useState<number | null>(null);

  const filteredBugs = useMemo(() => {
    if (filterStatus === "all") return bugs;
    return bugs.filter((bug) => bug.status === filterStatus);
  }, [bugs, filterStatus]);

  useEffect(() => {
    if (isOpen) {
      void loadBugs();
    }
  }, [isOpen, filterStatus]);

  const loadBugs = async () => {
    try {
      setLoading(true);
      const result = await invoke<BugReport[]>("list_bug_reports", {
        status: filterStatus === "all" ? null : filterStatus,
      });
      setBugs(result || []);
    } catch (error) {
      console.error("Failed to load bug reports", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      toastError(`Failed to load bug reports: ${errorMessage}`);
    } finally {
      setLoading(false);
    }
  };

  const handleStatusUpdate = async (bugId: number, status: string) => {
    try {
      setUpdatingId(bugId);
      const message = await invoke<string>("update_bug_status", {
        bugId,
        status,
      });
      toast.success(message || "Status updated");
      await loadBugs();
    } catch (error) {
      console.error("Failed to update bug status", error);
      toastError("Failed to update bug status");
    } finally {
      setUpdatingId(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content bug-admin-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <BugIcon width={18} height={18} /> Bug Reports
          </h3>
          <button className="modal-close" onClick={onClose}>
            <CloseIcon width={16} height={16} />
          </button>
        </div>

        <div className="bug-admin-controls">
          <div className="bug-admin-filter">
            <label>Status</label>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value as any)}
            >
              <option value="all">All</option>
              <option value="open">Open</option>
              <option value="in_progress">In Progress</option>
              <option value="resolved">Resolved</option>
            </select>
          </div>
          <button className="bug-admin-refresh" onClick={loadBugs} disabled={loading}>
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        <div className="bug-admin-body">
          {loading ? (
            <div className="bug-admin-empty">Loading...</div>
          ) : filteredBugs.length === 0 ? (
            <div className="bug-admin-empty">
              <AlertIcon width={16} height={16} /> No reports found
            </div>
          ) : (
            <div className="bug-admin-list">
              {filteredBugs.map((bug) => (
                <div key={bug.id} className="bug-admin-card">
                  <div className="bug-card-header">
                    <div className="bug-card-title-row">
                      <span className={`bug-severity ${bug.severity}`}>
                        {bug.severity.toUpperCase()}
                      </span>
                      <span className={`bug-status ${bug.status}`}>
                        {statusLabels[bug.status] || bug.status}
                      </span>
                      {bug.app_version && (
                        <span className="bug-version">v{bug.app_version}</span>
                      )}
                    </div>
                    <div className="bug-card-meta">
                      <span>#{bug.id}</span>
                      <span>•</span>
                      <span>{new Date(bug.created_at * 1000).toLocaleString()}</span>
                      <span>•</span>
                      <span>{bug.created_by}</span>
                    </div>
                  </div>

                  <div className="bug-card-body">
                    <div className="bug-card-title">{bug.title}</div>
                    <div className="bug-card-description">{bug.description}</div>
                    {bug.context && (
                      <pre className="bug-card-context">{bug.context}</pre>
                    )}
                  </div>

                  <div className="bug-card-actions">
                    {bug.status !== "resolved" && (
                      <button
                        className="bug-action resolved"
                        onClick={() => handleStatusUpdate(bug.id, "resolved")}
                        disabled={updatingId === bug.id}
                      >
                        <CheckIcon width={14} height={14} /> Resolve
                      </button>
                    )}
                    {bug.status !== "in_progress" && (
                      <button
                        className="bug-action in-progress"
                        onClick={() => handleStatusUpdate(bug.id, "in_progress")}
                        disabled={updatingId === bug.id}
                      >
                        Mark In Progress
                      </button>
                    )}
                    {bug.status !== "open" && (
                      <button
                        className="bug-action open"
                        onClick={() => handleStatusUpdate(bug.id, "open")}
                        disabled={updatingId === bug.id}
                      >
                        Reopen
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
