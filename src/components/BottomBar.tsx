import type { SubscriptionStatus } from "./SubscriptionModal";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { invoke, listen, isDesktop } from "../lib/platform";
import type { ChatModel } from "../types";
import {
  GROQ_FAST_MODEL_ID,
  GROQ_QUALITY_MODEL_ID,
} from "../lib/aiModels";
import {
  CloudIcon,
  AlertIcon,
  TimerIcon,
  BeakerIcon,
  BugIcon,
  DevToolsIcon,
} from "./icons";
import { Tooltip } from "./Tooltip";
import SyncDiagnosticsPanel from "./SyncDiagnosticsPanel";
import "./BottomBar.css";

// Realtime connection status
type ConnectionStatus = "disconnected" | "connecting" | "connected" | "authenticated" | "reconnecting" | "error";

interface RealtimeStatus {
  status: ConnectionStatus;
  connection_id: string | null;
  user_email: string | null;
  org_ids: string[];
  last_error: string | null;
  last_message_at: number;
  enabled: boolean;
  reconnect_attempts: number;
}

interface SyncManagerStatus {
  is_syncing: boolean;
  is_content_syncing?: boolean;
  last_synced_at: number;
  last_error: string | null;
  background_sync_enabled: boolean;
  syncable_vault_count: number;
  pending_source_count: number;
  active_vault_chunk_syncs?: number;
  // User data sync stats (optional for backwards compat)
  user_data_synced?: boolean;
}

interface ChatModelOption {
  value: ChatModel;
  label: string;
  description: string;
  modelIdDisplay: string;
}

const CHAT_MODEL_OPTIONS: ChatModelOption[] = [
  {
    value: "Speed",
    label: "Fast · recommended",
    description: "GPT-OSS 20B · best value for everyday work",
    modelIdDisplay: GROQ_FAST_MODEL_ID,
  },
  {
    value: "Quality",
    label: "Quality",
    description: "GPT-OSS 120B · stronger reasoning when needed",
    modelIdDisplay: GROQ_QUALITY_MODEL_ID,
  },
];

interface BottomBarProps {
  inputDeviceName: string;
  isCapturing: boolean;
  audioLevel: number;
  inputDeviceLevel: number;
  showInputDeviceDropdown: boolean;
  onToggleDropdown: () => void;
  dropdownRef: React.RefObject<HTMLDivElement>;
  isAuthenticated?: boolean;
  subscriptionStatus: SubscriptionStatus | null;
  isSuperAdmin?: boolean;
  onOpenSubscription?: () => void;
  onOpenBugReport?: () => void;
  onOpenCloudSyncSettings?: () => void;
  showReadOnlyWorkspaceBadge?: boolean;
  syncDiagnosticsEnabled?: boolean;
}

export const BottomBar: React.FC<BottomBarProps> = ({
  inputDeviceName,
  isCapturing,
  audioLevel,
  inputDeviceLevel,
  showInputDeviceDropdown,
  onToggleDropdown,
  dropdownRef,
  isAuthenticated,
  subscriptionStatus,
  isSuperAdmin,
  onOpenSubscription,
  onOpenBugReport,
  onOpenCloudSyncSettings,
  showReadOnlyWorkspaceBadge = false,
  syncDiagnosticsEnabled = false,
}) => {
  // Chat model state
  const [chatModel, setChatModel] = useState<ChatModel>("Speed");
  const [showChatModelDropdown, setShowChatModelDropdown] = useState(false);
  const chatModelDropdownRef = React.useRef<HTMLDivElement>(null);
  const activeChatModel =
    CHAT_MODEL_OPTIONS.find((option) => option.value === chatModel) ||
    CHAT_MODEL_OPTIONS[0];

  // Sync state - simplified for local-first UX
  const [syncStatus, setSyncStatus] = useState<SyncManagerStatus | null>(null);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus | null>(null);
  const [showSyncError, setShowSyncError] = useState(false);
  const [showSyncInfo, setShowSyncInfo] = useState(false);
  const [recentlySynced, setRecentlySynced] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const syncErrorRef = useRef<HTMLDivElement>(null);
  const syncInfoRef = useRef<HTMLDivElement>(null);

  // Subscription/trial state
  const hasBetaAccess = subscriptionStatus?.is_beta || isSuperAdmin;

  // Format relative time
  const formatLastSync = useCallback((timestamp: number) => {
    if (timestamp === 0) return "Never";
    const now = Math.floor(Date.now() / 1000);
    const diff = now - timestamp;
    if (diff < 60) return "Just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return new Date(timestamp * 1000).toLocaleDateString();
  }, []);

  // Load sync status
  const loadSyncStatus = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const status = await invoke<SyncManagerStatus>("get_sync_manager_status");
      setSyncStatus(status);
    } catch (error) {
      console.error("Failed to get sync status:", error);
    }
  }, [isAuthenticated]);

  // Load realtime status
  const loadRealtimeStatus = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const status = await invoke<RealtimeStatus>("get_realtime_status");
      setRealtimeStatus(status);
    } catch (error) {
      console.error("Failed to get realtime status:", error);
    }
  }, [isAuthenticated]);

  // Trigger manual sync
  const triggerSync = useCallback(async () => {
    // Immediately show syncing state
    setSyncStatus((prev) => (prev ? { ...prev, is_syncing: true } : prev));
    try {
      await invoke("trigger_sync");
      // Reload status after sync completes
      loadSyncStatus();
      loadRealtimeStatus();
    } catch (error) {
      console.error("Sync failed:", error);
      // Reload status to get error state
      loadSyncStatus();
    }
  }, [loadSyncStatus, loadRealtimeStatus]);

  useEffect(() => {
    loadChatModel();
  }, []);

  // Sync status listener
  useEffect(() => {
    if (!isAuthenticated) return;

    loadSyncStatus();
    loadRealtimeStatus();

    // Listen for sync completion to update status
    const unlistenStatus = listen("sync-completed", () => {
      loadSyncStatus();
    });

    // Listen for individual data saves (notes, etc.) via realtime
    const unlistenDataSaved = listen("data-saved", () => {
      setRecentlySynced(true);
      setTimeout(() => setRecentlySynced(false), 2500);
    });

    // Listen for canonical data changes that affect sync/vault status.
    const unlistenSyncDataChanged = listen<{
      reason?: string;
      domains?: Array<
        | "accounts"
        | "sessions"
        | "account_notes"
        | "session_notes"
        | "account_comments"
        | "pinned_resources"
        | "talk_tracks"
        | "vaults"
        | "sources"
        | "calendar"
        | "workspace"
      >;
    }>("sync-data-changed", (event) => {
      const domains = event.payload?.domains ?? [];
      const reason = String(event.payload?.reason ?? "").toLowerCase();
      if (domains.includes("vaults") || domains.includes("workspace") || domains.includes("sources")) {
        loadSyncStatus();
      }
      if (domains.includes("calendar")) {
        const isCalendarFailure = reason.includes("error") || reason.includes("failed");
        const isCalendarDisable = reason.includes("disabled");
        if (!isCalendarFailure && !isCalendarDisable) {
          setRecentlySynced(true);
          setTimeout(() => setRecentlySynced(false), 2500);
        }
      }
    });

    // Listen for realtime status changes
    const unlistenRealtime = listen("realtime-status-changed", () => {
      loadRealtimeStatus();
    });

    // Listen for active workspace vault changes
    const unlistenWorkspaceChanged = listen("workspace-vault-changed", () => {
      loadSyncStatus();
    });

    return () => {
      unlistenStatus.then((unlisten) => unlisten()).catch(() => {});
      unlistenDataSaved.then((unlisten) => unlisten()).catch(() => {});
      unlistenSyncDataChanged.then((unlisten) => unlisten()).catch(() => {});
      unlistenRealtime.then((unlisten) => unlisten()).catch(() => {});
      unlistenWorkspaceChanged.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [isAuthenticated, loadSyncStatus, loadRealtimeStatus]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        syncErrorRef.current &&
        !syncErrorRef.current.contains(event.target as Node)
      ) {
        setShowSyncError(false);
      }
      if (
        syncInfoRef.current &&
        !syncInfoRef.current.contains(event.target as Node)
      ) {
        setShowSyncInfo(false);
      }
      if (
        chatModelDropdownRef.current &&
        !chatModelDropdownRef.current.contains(event.target as Node)
      ) {
        setShowChatModelDropdown(false);
      }
    };

    if (
      showSyncError ||
      showSyncInfo ||
      showChatModelDropdown
    ) {
      document.addEventListener("mousedown", handleClickOutside);
    }

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showSyncError, showSyncInfo, showChatModelDropdown]);

  // Determine if there's a sync issue that needs attention
  const hasSyncIssue = Boolean(
    syncStatus?.last_error ||
    (realtimeStatus?.status === "error" && realtimeStatus?.last_error)
  );

  const hasPendingSourceUploads = (syncStatus?.pending_source_count ?? 0) > 0;
  const hasActiveChunkSyncs = (syncStatus?.active_vault_chunk_syncs ?? 0) > 0;
  const hasMeaningfulSyncWork =
    hasPendingSourceUploads ||
    hasActiveChunkSyncs ||
    Boolean(syncStatus?.is_content_syncing);

  // Some sync manager states can report metadata syncing even when no vault
  // content is pending (e.g. brand-new empty vault). Treat that as idle.
  const isMetadataOnlyIdleSync = Boolean(syncStatus?.is_syncing) && !hasMeaningfulSyncWork;

  const isAnySyncing = Boolean(
    syncStatus?.is_content_syncing ||
      (syncStatus?.is_syncing && !isMetadataOnlyIdleSync)
  );

  const syncBadgeLabel = syncStatus?.is_content_syncing
      ? "Syncing active vault content..."
      : syncStatus?.is_syncing && !isMetadataOnlyIdleSync
        ? "Syncing metadata..."
      : "Syncing...";

  const syncInfoStatus = (() => {
    if (syncStatus?.is_content_syncing) return "Syncing active vault content";
    if (syncStatus?.is_syncing && !isMetadataOnlyIdleSync) return "Syncing metadata";
    if (hasSyncIssue) return "Issue";
    if (realtimeStatus?.status === "authenticated") return "Connected";
    if (realtimeStatus?.status === "connecting") return "Connecting";
    if (realtimeStatus?.status === "reconnecting") return "Reconnecting";
    return "Offline";
  })();

  const handleSyncInfoToggle = () => {
    setShowSyncInfo((prev) => !prev);
    setShowSyncError(false);
  };

  // Keyboard shortcut: Ctrl+Shift+D toggles sync diagnostics panel
  // (only active when Sync Diagnostics is enabled in Settings > Developer)
  useEffect(() => {
    if (!syncDiagnosticsEnabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === "D") {
        e.preventDefault();
        setShowDiagnostics((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [syncDiagnosticsEnabled]);

  // Close diagnostics panel if the feature is disabled while it's open
  useEffect(() => {
    if (!syncDiagnosticsEnabled && showDiagnostics) {
      setShowDiagnostics(false);
    }
  }, [syncDiagnosticsEnabled, showDiagnostics]);

  const loadChatModel = async () => {
    try {
      const model = await invoke<ChatModel>("get_chat_model");
      setChatModel(model);
    } catch (error) {
      console.error("Failed to get chat model:", error);
    }
  };

  const handleChatModelChange = async (model: ChatModel) => {
    try {
      await invoke("set_chat_model", { model });
      setChatModel(model);
      setShowChatModelDropdown(false);
    } catch (error) {
      console.error("Failed to set chat model:", error);
    }
  };

  return (
    <div className="bottom-bar" role="contentinfo" aria-label="Audio Status Bar">
      <div className="bottom-bar-inner">
        <div className="bb-section bb-left">
          {isDesktop() && (
            <>
              <span className="bb-label">Input</span>
              <div className="bb-dropdown-trigger" ref={dropdownRef}>
                <Tooltip content={"Select audio input"} disabled={showInputDeviceDropdown}>
                  <span
                    className={`bb-value bb-device-name ${
                      showInputDeviceDropdown ? "active" : ""
                    }`}
                    onClick={onToggleDropdown}
                  >
                    <span className="bb-device-text">{inputDeviceName}</span>
                    <svg
                      className={`bb-chevron ${
                        showInputDeviceDropdown ? "open" : ""
                      }`}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path
                        d="M6 9l6 6 6-6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                </Tooltip>

                {showInputDeviceDropdown && (
                  <div className="bb-dropdown">
                    <div className="bb-dropdown-item">
                      <span className="bb-dropdown-label">Live Input Level</span>
                      <div className="bb-dropdown-meter">
                        <div className="bb-level-bar">
                          <div
                            className="bb-level-fill"
                            style={{ width: `${Math.min(inputDeviceLevel, 100)}%` }}
                          />
                        </div>
                        <span className="bb-level-value">
                          {Math.round(inputDeviceLevel)}%
                        </span>
                      </div>
                    </div>
                    <div className="bb-dropdown-divider" />
                    <button
                      className="bb-dropdown-button"
                      onClick={async (e) => {
                        e.stopPropagation();
                        try {
                          await invoke("open_sound_settings");
                        } catch (error) {
                          console.error("Failed to open sound settings:", error);
                        }
                      }}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path
                          d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M19 10v2a7 7 0 0 1-14 0v-2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M12 19v4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M8 23h8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <circle
                          cx="18.5"
                          cy="18.5"
                          r="4.5"
                          fill="rgba(20, 20, 22, 1)"
                          strokeWidth="1.5"
                        />
                        <path
                          d="M18.5 16v5m-2.5-2.5h5"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        />
                      </svg>
                      Open sound settings...
                    </button>
                  </div>
                )}
              </div>

              <span className="bb-sep">•</span>
              <span className="bb-label">Status</span>
              <span
                className={`bb-value bb-status ${
                  isCapturing ? "recording" : "idle"
                }`}
              >
                {isCapturing ? "Recording" : "Idle"}
              </span>

              <span className="bb-sep">•</span>
              <span className="bb-label">Level</span>
              <div className="bb-level-bar" style={{ width: "52px" }}>
                <div
                  className="bb-level-fill"
                  style={{ width: `${Math.min(audioLevel, 100)}%` }}
                />
              </div>
              <span className="bb-level-compact">{Math.round(audioLevel)}%</span>

              <span className="bb-sep">•</span>
            </>
          )}
          <span className="bb-label">Inference</span>
          <div className="bb-dropdown-trigger" ref={chatModelDropdownRef}>
            <Tooltip content={"Select inference model"} disabled={showChatModelDropdown}>
              <span
                className={`bb-value bb-device-name ${
                  showChatModelDropdown ? "active" : ""
                }`}
                onClick={() => setShowChatModelDropdown(!showChatModelDropdown)}
              >
                <span className="bb-device-text">
                  {activeChatModel.modelIdDisplay}
                </span>
                <svg
                  className={`bb-chevron ${showChatModelDropdown ? "open" : ""}`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path
                    d="M6 9l6 6 6-6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
            </Tooltip>

            {showChatModelDropdown && (
              <div className="bb-dropdown bb-dropdown-provider">
                {CHAT_MODEL_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    className={`bb-dropdown-provider-option ${
                      chatModel === option.value ? "active" : ""
                    }`}
                    onClick={() => handleChatModelChange(option.value)}
                  >
                    <div className="bb-provider-info">
                      <span className="bb-provider-name">{option.label}</span>
                      <span className="bb-provider-desc">
                        {option.description}
                      </span>
                    </div>
                    {chatModel === option.value && (
                      <svg
                        className="bb-provider-check"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                      >
                        <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z" />
                      </svg>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <span className="bb-sep">•</span>
          <Tooltip content="Report a bug">
            <button
              className="bb-icon-button"
              onClick={onOpenBugReport}
              disabled={!isAuthenticated || !onOpenBugReport}
              aria-label="Report a bug"
            >
              <BugIcon width={12} height={12} />
            </button>
          </Tooltip>

          {/* Beta access badge */}
          {hasBetaAccess && (
            <>
              <span className="bb-sep">•</span>
              <span className="bb-beta-badge">
                <BeakerIcon width={10} height={10} />
                Beta
              </span>
            </>
          )}
          {/* Stripe trial indicator - hidden for beta testers. */}
          {!hasBetaAccess &&
            subscriptionStatus?.status === "trialing" &&
            subscriptionStatus.trial_end && (
              <>
                <span className="bb-sep">•</span>
                <Tooltip content="View subscription details">
                  <button
                    className="bb-trial-indicator"
                    onClick={onOpenSubscription}
                  >
                    <TimerIcon width={10} height={10} className="bb-trial-icon" />
                    <span className="bb-trial-text">
                      {Math.max(
                        0,
                        Math.ceil(
                          ((subscriptionStatus.trial_end ?? 0) *
                            1000 -
                            Date.now()) /
                            (1000 * 60 * 60 * 24)
                        )
                      )}
                      d trial
                    </span>
                  </button>
                </Tooltip>
              </>
            )}
          {!hasBetaAccess &&
            (subscriptionStatus?.status === "free_tier" ||
              subscriptionStatus?.status === "expired" ||
              subscriptionStatus?.status === "canceled" ||
              subscriptionStatus?.status === "past_due" ||
              subscriptionStatus?.status === "inactive") && (
              <>
                <span className="bb-sep">•</span>
                <Tooltip content="Upgrade to enable AI features">
                  <button
                    className="bb-trial-indicator expired"
                    onClick={onOpenSubscription}
                  >
                    <TimerIcon width={10} height={10} className="bb-trial-icon" />
                    <span className="bb-trial-text">
                      {subscriptionStatus?.status === "past_due"
                        ? "Payment failed"
                        : "Free tier — upgrade"}
                    </span>
                  </button>
                </Tooltip>
              </>
            )}

        </div>

        <div className="bb-section bb-center"></div>

        <div className="bb-section bb-right">
          {/* Sync diagnostics button (gated behind Settings > Developer > Sync Diagnostics) */}
          {syncDiagnosticsEnabled && (
            <Tooltip content="Sync diagnostics">
              <button
                className="bb-sync-diagnostics-btn"
                onClick={() => setShowDiagnostics((prev) => !prev)}
                aria-label="Sync diagnostics"
              >
                <DevToolsIcon width={12} height={12} />
              </button>
            </Tooltip>
          )}

          {/* Transient "Saved" indicator - always shown on local save, regardless of auth */}
          {recentlySynced && !hasSyncIssue && (
            <Tooltip content="Saved">
              <div className="bb-sync-saved">
                <CloudIcon width={14} height={14} className="bb-sync-saved-cloud" />
                <svg
                  className="bb-sync-saved-check"
                  width="9"
                  height="9"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.6"
                  aria-hidden="true"
                >
                  <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
            </Tooltip>
          )}

          {/* Local-first sync indicator - invisible when working, only shows issues or transient feedback */}
          {isAuthenticated && (
            <>

              {/* Syncing indicator - reuse cloud state icon for consistency */}
              {isAnySyncing && !hasSyncIssue && (
                <div className="bb-sync-info" ref={syncInfoRef}>
                  <Tooltip content={syncBadgeLabel} disabled={showSyncInfo}>
                    <button
                      className="bb-sync-connecting"
                      onClick={handleSyncInfoToggle}
                    >
                      <CloudIcon width={12} height={12} />
                    </button>
                  </Tooltip>
                  {showSyncInfo && (
                    <div className="bb-sync-dropdown">
                      <div className="bb-sync-header">
                        <CloudIcon width={16} height={16} />
                        <span>Cloud Sync</span>
                        <span className="bb-sync-badge">{syncBadgeLabel}</span>
                      </div>

                      {showReadOnlyWorkspaceBadge && (
                        <Tooltip
                          content="Read-only workspace. Cloud updates are disabled, so your edits stay local on this device."
                          maxWidth={320}
                        >
                          <div className="bb-sync-readonly-banner">
                            Read-only: changes stay local
                          </div>
                        </Tooltip>
                      )}

                      <div className="bb-sync-info">
                        <span>Status</span>
                        <span>{syncInfoStatus}</span>
                      </div>

                      <div className="bb-sync-info">
                        <span>Last synced</span>
                        <span>{formatLastSync(syncStatus?.last_synced_at || 0)}</span>
                      </div>

                      {syncStatus && syncStatus.pending_source_count > 0 && (
                        <div className="bb-sync-pending">
                          <span>{syncStatus.pending_source_count} source{syncStatus.pending_source_count !== 1 ? 's' : ''} pending upload</span>
                        </div>
                      )}

                      {onOpenCloudSyncSettings && (
                        <>
                          <div className="bb-sync-divider" />
                          <button
                            className="bb-sync-settings-link"
                            onClick={() => {
                              setShowSyncInfo(false);
                              onOpenCloudSyncSettings();
                            }}
                          >
                            Cloud Sync Settings →
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Error indicator - only visible when there's an issue */}
              {hasSyncIssue && (
                <div className="bb-sync-issue" ref={syncErrorRef}>
                  <Tooltip content="Sync issue - click for details" disabled={showSyncError}>
                    <button
                      className="bb-sync-issue-btn"
                      onClick={() => setShowSyncError(!showSyncError)}
                    >
                      <AlertIcon width={12} height={12} />
                      <span>Sync issue</span>
                    </button>
                  </Tooltip>

                  {showSyncError && (
                    <div className="bb-sync-issue-dropdown">
                      <div className="bb-sync-issue-content">
                        <p>{syncStatus?.last_error || realtimeStatus?.last_error}</p>
                      </div>
                      <div className="bb-sync-issue-actions">
                        <button onClick={triggerSync} disabled={isAnySyncing}>
                          Try again
                        </button>
                        {syncDiagnosticsEnabled && (
                          <button
                            onClick={() => {
                              setShowSyncError(false);
                              setShowDiagnostics(true);
                            }}
                          >
                            Diagnostics
                          </button>
                        )}
                        {onOpenCloudSyncSettings && (
                          <button onClick={() => {
                            setShowSyncError(false);
                            onOpenCloudSyncSettings();
                          }}>
                            Settings
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Offline indicator - subtle, non-intrusive */}
              {!hasSyncIssue && !isAnySyncing && !recentlySynced &&
               realtimeStatus?.status !== "authenticated" &&
               realtimeStatus?.status !== "connecting" &&
               realtimeStatus?.status !== "reconnecting" && (
                <div className="bb-sync-info" ref={syncInfoRef}>
                  <Tooltip content={`Offline • Last synced ${formatLastSync(syncStatus?.last_synced_at || 0)}`} disabled={showSyncInfo}>
                    <button
                      className="bb-sync-offline"
                      onClick={handleSyncInfoToggle}
                    >
                      <CloudIcon width={12} height={12} />
                    </button>
                  </Tooltip>
                  {showSyncInfo && (
                    <div className="bb-sync-dropdown">
                      <div className="bb-sync-header">
                        <CloudIcon width={16} height={16} />
                        <span>Cloud Sync</span>
                        {isAnySyncing && (
                          <span className="bb-sync-badge">{syncBadgeLabel}</span>
                        )}
                      </div>

                      {showReadOnlyWorkspaceBadge && (
                        <Tooltip
                          content="Read-only workspace. Cloud updates are disabled, so your edits stay local on this device."
                          maxWidth={320}
                        >
                          <div className="bb-sync-readonly-banner">
                            Read-only: changes stay local
                          </div>
                        </Tooltip>
                      )}

                      <div className="bb-sync-info">
                        <span>Status</span>
                        <span>{syncInfoStatus}</span>
                      </div>

                      <div className="bb-sync-info">
                        <span>Last synced</span>
                        <span>{formatLastSync(syncStatus?.last_synced_at || 0)}</span>
                      </div>

                      {syncStatus && syncStatus.pending_source_count > 0 && (
                        <div className="bb-sync-pending">
                          <span>{syncStatus.pending_source_count} source{syncStatus.pending_source_count !== 1 ? 's' : ''} pending upload</span>
                        </div>
                      )}

                      {onOpenCloudSyncSettings && (
                        <>
                          <div className="bb-sync-divider" />
                          <button
                            className="bb-sync-settings-link"
                            onClick={() => {
                              setShowSyncInfo(false);
                              onOpenCloudSyncSettings();
                            }}
                          >
                            Cloud Sync Settings →
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Connected indicator - shows when websocket is authenticated */}
              {!hasSyncIssue && !isAnySyncing && !recentlySynced &&
               realtimeStatus?.status === "authenticated" && (
                <div className="bb-sync-info" ref={syncInfoRef}>
                  {showSyncInfo ? (
                    <button
                      className="bb-sync-connected"
                      onClick={handleSyncInfoToggle}
                    >
                      <CloudIcon width={12} height={12} />
                    </button>
                  ) : (
                    <Tooltip content="Open cloud sync details">
                      <button
                        className="bb-sync-connected"
                        onClick={handleSyncInfoToggle}
                      >
                        <CloudIcon width={12} height={12} />
                      </button>
                    </Tooltip>
                  )}
                  {showSyncInfo && (
                    <div className="bb-sync-dropdown">
                      <div className="bb-sync-header">
                        <CloudIcon width={16} height={16} />
                        <span>Cloud Sync</span>
                        {isAnySyncing && (
                          <span className="bb-sync-badge">{syncBadgeLabel}</span>
                        )}
                      </div>

                      {showReadOnlyWorkspaceBadge && (
                        <Tooltip
                          content="Read-only workspace. Cloud updates are disabled, so your edits stay local on this device."
                          maxWidth={320}
                        >
                          <div className="bb-sync-readonly-banner">
                            Read-only: changes stay local
                          </div>
                        </Tooltip>
                      )}

                      <div className="bb-sync-info">
                        <span>Status</span>
                        <span>{syncInfoStatus}</span>
                      </div>

                      <div className="bb-sync-info">
                        <span>Last synced</span>
                        <span>{formatLastSync(syncStatus?.last_synced_at || 0)}</span>
                      </div>

                      {syncStatus && syncStatus.pending_source_count > 0 && (
                        <div className="bb-sync-pending">
                          <span>{syncStatus.pending_source_count} source{syncStatus.pending_source_count !== 1 ? 's' : ''} pending upload</span>
                        </div>
                      )}

                      {onOpenCloudSyncSettings && (
                        <>
                          <div className="bb-sync-divider" />
                          <button
                            className="bb-sync-settings-link"
                            onClick={() => {
                              setShowSyncInfo(false);
                              onOpenCloudSyncSettings();
                            }}
                          >
                            Cloud Sync Settings →
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Connecting indicator - shows when websocket is connecting/reconnecting */}
              {!hasSyncIssue && !isAnySyncing && !recentlySynced &&
               (realtimeStatus?.status === "connecting" || realtimeStatus?.status === "reconnecting") && (
                <div className="bb-sync-info" ref={syncInfoRef}>
                    <Tooltip content={realtimeStatus?.status === "reconnecting" ? "Reconnecting..." : "Connecting..."} disabled={showSyncInfo}>
                    <button
                      className="bb-sync-connecting"
                      onClick={handleSyncInfoToggle}
                    >
                      <CloudIcon width={14} height={14} />
                    </button>
                  </Tooltip>
                  {showSyncInfo && (
                    <div className="bb-sync-dropdown">
                      <div className="bb-sync-header">
                        <CloudIcon width={16} height={16} />
                        <span>Cloud Sync</span>
                        {isAnySyncing && (
                          <span className="bb-sync-badge">{syncBadgeLabel}</span>
                        )}
                      </div>

                      {showReadOnlyWorkspaceBadge && (
                        <Tooltip
                          content="Read-only workspace. Cloud updates are disabled, so your edits stay local on this device."
                          maxWidth={320}
                        >
                          <div className="bb-sync-readonly-banner">
                            Read-only: changes stay local
                          </div>
                        </Tooltip>
                      )}

                      <div className="bb-sync-info">
                        <span>Status</span>
                        <span>{syncInfoStatus}</span>
                      </div>

                      <div className="bb-sync-info">
                        <span>Last synced</span>
                        <span>{formatLastSync(syncStatus?.last_synced_at || 0)}</span>
                      </div>

                      {syncStatus && syncStatus.pending_source_count > 0 && (
                        <div className="bb-sync-pending">
                          <span>{syncStatus.pending_source_count} source{syncStatus.pending_source_count !== 1 ? 's' : ''} pending upload</span>
                        </div>
                      )}

                      {onOpenCloudSyncSettings && (
                        <>
                          <div className="bb-sync-divider" />
                          <button
                            className="bb-sync-settings-link"
                            onClick={() => {
                              setShowSyncInfo(false);
                              onOpenCloudSyncSettings();
                            }}
                          >
                            Cloud Sync Settings →
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {/* Sync diagnostics panel (webapp) */}
          {showDiagnostics && (
            <SyncDiagnosticsPanel onClose={() => setShowDiagnostics(false)} />
          )}
        </div>
      </div>
    </div>
  );
};

export default BottomBar;
