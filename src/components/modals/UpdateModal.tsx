import { useUpdater } from "../../hooks/useUpdater";
import { RocketIcon, CloseIcon } from "../icons";
import "./UpdateModal.css";

interface UpdateInfo {
  version: string;
  notes: string;
  date: string | null;
}

interface UpdateModalProps {
  onClose: () => void;
  updateInfo?: UpdateInfo | null;
  currentVersion?: string;
}

export function UpdateModal({ onClose, updateInfo: propUpdateInfo, currentVersion: propCurrentVersion }: UpdateModalProps) {
  const {
    status,
    updateInfo: hookUpdateInfo,
    progress,
    error,
    currentVersion: hookCurrentVersion,
    installUpdate,
    restartApp,
    dismiss,
  } = useUpdater();

  // Use props if provided, otherwise fall back to hook values
  const updateInfo = propUpdateInfo ?? hookUpdateInfo;
  const currentVersion = propCurrentVersion ?? hookCurrentVersion;

  const handleClose = () => {
    dismiss();
    onClose();
  };

  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const progressPercent =
    progress && progress.total
      ? Math.round((progress.downloaded / progress.total) * 100)
      : 0;

  return (
    <div className="modal-overlay" onClick={handleClose}>
      <div
        className="modal-content update-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <button className="modal-close" onClick={handleClose}>
          <CloseIcon width={18} height={18} />
        </button>

        <div className="update-header">
          <div className="update-icon">
            <RocketIcon width={32} height={32} />
          </div>
          <h2>{status === "installed" ? "Update Ready" : "Update Available"}</h2>
        </div>

        {(status === "available" || status === "idle") && updateInfo && (
          <div className="update-info">
            <div className="version-info">
              <span className="current-version">v{currentVersion}</span>
              <span className="version-arrow">→</span>
              <span className="new-version">v{updateInfo.version}</span>
            </div>

            {updateInfo.notes && (
              <div className="release-notes">
                <h3>What's New</h3>
                <div className="notes-content">{updateInfo.notes}</div>
              </div>
            )}

            <div className="update-actions">
              <button className="update-button primary" onClick={installUpdate}>
                Download & Install
              </button>
              <button className="update-button secondary" onClick={handleClose}>
                Later
              </button>
            </div>
          </div>
        )}

        {status === "downloading" && (
          <div className="update-progress">
            <p>Downloading update...</p>
            <div className="progress-bar">
              <div
                className="progress-fill"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <div className="progress-text">
              {progress && (
                <>
                  {formatBytes(progress.downloaded)}
                  {progress.total && ` / ${formatBytes(progress.total)}`}
                  {progress.total && ` (${progressPercent}%)`}
                </>
              )}
            </div>
            <p className="restart-notice">
              The app will need to restart when the download is complete.
            </p>
          </div>
        )}

        {status === "installed" && (
          <div className="update-installed">
            <p className="installed-message">
              Update v{updateInfo?.version} has been downloaded and is ready to install.
            </p>
            <p className="restart-notice">
              The app needs to restart to apply the update.
            </p>
            <div className="update-actions">
              <button className="update-button primary" onClick={restartApp}>
                Restart Now
              </button>
              <button className="update-button secondary" onClick={handleClose}>
                Later
              </button>
            </div>
          </div>
        )}

        {status === "error" && (
          <div className="update-error">
            <p className="error-message">{error}</p>
            <button className="update-button secondary" onClick={handleClose}>
              Close
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
