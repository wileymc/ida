import type { JSX, ReactNode } from "react";
import { SettingsGroup, SettingsRow } from "./SettingsPrimitives";

interface AppBuildInfo {
  version: string;
  commit: string;
  build_date: string;
}

export interface ApplicationSectionProps {
  updateStatus: "idle" | "checking" | "available" | "downloading" | "installed" | "error";
  updateInfo: {
    version: string;
    notes: string;
    date: string | null;
  } | null;
  currentVersion: string;
  appBuildInfo: AppBuildInfo | null;
  onCheckForUpdates?: () => Promise<void>;
  desktop?: boolean;
  updateCard?: ReactNode;
  applicationName?: string;
}

export function ApplicationSection({
  updateStatus,
  currentVersion,
  appBuildInfo,
  onCheckForUpdates,
  desktop = false,
  updateCard,
  applicationName = "Ida",
}: ApplicationSectionProps): JSX.Element {
  const canCheckForUpdates =
    Boolean(onCheckForUpdates) &&
    updateStatus !== "checking" &&
    updateStatus !== "downloading";

  const updateButtonLabel =
    updateStatus === "checking"
      ? "Checking..."
      : updateStatus === "downloading"
        ? "Installing..."
        : "Check for Updates";

  const metadataRows: Array<{
    title: string;
    description: string;
    value: string;
    monospace?: boolean;
  }> = [
    {
      title: "Version",
      description: `Installed ${applicationName} version.`,
      value: currentVersion || appBuildInfo?.version || "unknown",
      monospace: true,
    },
    {
      title: "Commit",
      description: "Source revision for this build.",
      value: appBuildInfo?.commit || "unknown",
      monospace: true,
    },
    {
      title: "Build date",
      description: "Timestamp embedded at build time.",
      value: appBuildInfo?.build_date || "unknown",
    },
    {
      title: "Platform",
      description: "Runtime platform reported by the app.",
      value: navigator.platform || "unknown",
    },
  ];

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Application</h1>
        <p>Client updates and build metadata for this installation.</p>
      </div>

      <div className="settings-card">
        {desktop ? (
          <SettingsGroup heading="Updates">
            <SettingsRow
              title="Check for updates"
              description={`Manually check for new ${applicationName} releases.`}
              controlsClassName="settings-application-update-control"
            >
              <button
                type="button"
                className="settings-menu-button"
                onClick={() => {
                  if (!onCheckForUpdates) return;
                  void onCheckForUpdates();
                }}
                disabled={!canCheckForUpdates}
              >
                {updateButtonLabel}
              </button>
              {updateStatus === "available" ||
              updateStatus === "downloading" ||
              updateStatus === "installed" ? (
                updateCard
              ) : null}
            </SettingsRow>
          </SettingsGroup>
        ) : null}

        <SettingsGroup heading="Build metadata">
          {metadataRows.map((row) => (
            <SettingsRow
              key={row.title}
              title={row.title}
              description={row.description}
              controlsClassName="settings-application-value-control"
            >
              <span
                className={[
                  "settings-application-value",
                  row.monospace ? "settings-application-value--mono" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={row.value}
              >
                {row.value}
              </span>
            </SettingsRow>
          ))}
        </SettingsGroup>
      </div>
    </div>
  );
}
