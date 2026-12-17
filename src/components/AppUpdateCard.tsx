import { useEffect, useId, useState, type JSX } from "react";
import { LuInfo } from "react-icons/lu";
import { AnimatedSplashLogo } from "./AnimatedSplashLogo";
import { formatReleaseNotesForDisplay } from "../utils/releaseNotes";
import "./layout/LeftNav.css";

export type AppUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "installed"
  | "error";

interface AppUpdateCardProps {
  status: AppUpdateStatus;
  updateInfo?: { version: string; notes: string } | null;
  progress?: { downloaded: number; total: number | null } | null;
  isPreview?: boolean;
  onInstallUpdate?: () => void;
  className?: string;
}

export function AppUpdateCard({
  status,
  updateInfo,
  progress,
  isPreview = false,
  onInstallUpdate,
  className,
}: AppUpdateCardProps): JSX.Element | null {
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const updatePercentage =
    progress?.total && progress.total > 0
      ? Math.min(
          100,
          Math.round((progress.downloaded / progress.total) * 100),
        )
      : null;

  useEffect(() => {
    setShowDetails(false);
  }, [status, updateInfo?.version]);

  if (
    status !== "available" &&
    status !== "checking" &&
    status !== "downloading" &&
    status !== "installed"
  ) {
    return null;
  }

  return (
    <div
      className={["left-nav-update", `left-nav-update--${status}`, className]
        .filter(Boolean)
        .join(" ")}
      aria-live="polite"
    >
      <div
        className={`left-nav-update-card left-nav-update-card--${status} ${showDetails ? "is-expanded" : ""}`}
      >
        {status === "available" && updateInfo ? (
          <>
            <div className="left-nav-update-actions">
              <button
                type="button"
                className="nav-item left-nav-update-btn"
                onClick={onInstallUpdate}
                disabled={!onInstallUpdate}
                title={
                  isPreview
                    ? "Simulate installing this development update"
                    : `Install Ida v${updateInfo.version}`
                }
              >
                <span className="nav-item-label">Update Available</span>
              </button>
              <button
                type="button"
                className="left-nav-update-info-btn"
                onClick={() => setShowDetails((current) => !current)}
                aria-label={showDetails ? "Hide update details" : "Show update details"}
                aria-expanded={showDetails}
                aria-controls={detailsId}
                title={showDetails ? "Hide update details" : "Show update details"}
              >
                <LuInfo size={19} aria-hidden="true" />
              </button>
            </div>
            <div
              id={detailsId}
              className={`left-nav-update-details ${showDetails ? "is-open" : ""}`}
              aria-hidden={!showDetails}
            >
              <div className="left-nav-update-details-inner">
                <div className="left-nav-update-details-panel">
                  <div className="left-nav-update-details-heading">
                    <span>What’s changing</span>
                    <span>v{updateInfo.version}</span>
                  </div>
                  <p>{formatReleaseNotesForDisplay(updateInfo.notes)}</p>
                </div>
              </div>
            </div>
          </>
        ) : null}

        {status === "checking" || status === "downloading" ? (
          <div className="left-nav-update-progress" role="status">
            <div
              className={`left-nav-update-progress-copy ${status === "checking" ? "is-checking" : ""}`}
            >
              {status === "checking" ? (
                <AnimatedSplashLogo size={18} durationMs={1500} />
              ) : null}
              <span className="left-nav-update-progress-label">
                {status === "checking"
                  ? "Checking for updates…"
                  : updatePercentage === 100
                    ? "Finishing installation…"
                    : "Downloading update…"}
              </span>
              {status === "downloading" && updatePercentage === null ? (
                <span className="left-nav-update-spinner" aria-hidden="true" />
              ) : status === "downloading" ? (
                <span className="left-nav-update-progress-value">
                  {updatePercentage}%
                </span>
              ) : null}
            </div>
            {status === "downloading" ? (
              <div
                className={`left-nav-update-progress-track ${updatePercentage === null ? "is-indeterminate" : ""}`}
                role="progressbar"
                aria-label="Update download progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={updatePercentage ?? undefined}
              >
                <span
                  style={
                    updatePercentage === null
                      ? undefined
                      : { width: `${updatePercentage}%` }
                  }
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {status === "installed" ? (
          <div className="left-nav-update-progress" role="status">
            <div className="left-nav-update-progress-copy">
              <span className="left-nav-update-progress-label">
                Restarting Ida…
              </span>
              <AnimatedSplashLogo size={18} durationMs={1500} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
