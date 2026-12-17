import { useEffect, useState, type JSX } from "react";
import { toast } from "sonner";
import { CloseIcon, GongIcon, HubspotIcon, SalesforceIcon } from "../../icons";
import {
  askDialog,
  invoke,
  openUrl,
  type GongIntegrationStatus,
  type GongOAuthStart,
} from "../../../lib/platform";
import { toastError } from "../../../utils/toastUtils";
import type { McpServerConfig } from "../../../utils/mcpServers";

interface McpServerTestResult {
  server_name: string;
  url: string;
  ok: boolean;
  tool_count: number;
  error: string | null;
}

interface McpDiscoveredTool {
  name: string;
  description: string | null;
  input_schema: unknown;
}

interface McpServerToolsResult {
  server_name: string;
  url: string;
  ok: boolean;
  tools: McpDiscoveredTool[];
  error: string | null;
}

interface IntegrationsSectionProps {
  activeWorkspaceVaultId: string;
  activeWorkspaceName: string;
  canManageWorkspaceIntegrations: boolean;
  mcpFormServerName: string;
  setMcpFormServerName: (value: string) => void;
  mcpFormUrl: string;
  setMcpFormUrl: (value: string) => void;
  mcpFormBearerToken: string;
  setMcpFormBearerToken: (value: string) => void;
  handleUseNoAuthExample: () => void;
  handleApplyMcpServer: () => void;
  savingMcpConfig: boolean;
  editingMcpServerName: string | null;
  resetMcpForm: () => void;
  sortedMcpServers: Array<[string, McpServerConfig]>;
  handleEditMcpServer: (name: string, config: McpServerConfig) => void;
  handleRemoveMcpServer: (name: string) => void;
  mcpConfigError: string | null;
  mcpServerStatus: Record<string, McpServerTestResult>;
  mcpServerTools: Record<string, McpServerToolsResult>;
  mcpServerTesting: Record<string, boolean>;
  mcpServerDiscovering: Record<string, boolean>;
  handleTestMcpServer: (name: string) => void;
  handleDiscoverMcpServerTools: (name: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function GongConnectionCard({
  vaultId,
  workspaceName,
  canManage,
}: {
  vaultId: string;
  workspaceName: string;
  canManage: boolean;
}): JSX.Element {
  const [status, setStatus] = useState<GongIntegrationStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [manualSetupOpen, setManualSetupOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [accessKey, setAccessKey] = useState("");
  const [accessKeySecret, setAccessKeySecret] = useState("");
  const [apiBaseUrl, setApiBaseUrl] = useState("https://api.gong.io");
  const [gongWorkspaceId, setGongWorkspaceId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [oauthExpiresAt, setOauthExpiresAt] = useState<string | null>(null);

  const loadStatus = async () => {
    if (!vaultId) {
      setStatus(null);
      return;
    }
    setIsLoading(true);
    setLoadError(null);
    try {
      const next = await invoke<GongIntegrationStatus>("get_gong_integration", {
        vaultId,
      });
      setStatus(next);
      setApiBaseUrl(next.apiBaseUrl || "https://api.gong.io");
      setGongWorkspaceId(next.gongWorkspaceId || "");
      setEnabled(next.configured ? next.enabled : true);
    } catch (error) {
      setStatus(null);
      setLoadError(errorMessage(error));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    setAccessKey("");
    setAccessKeySecret("");
    setManualSetupOpen(false);
    setIsAuthorizing(false);
    setOauthExpiresAt(null);
    void loadStatus();
    // loadStatus intentionally follows only the active workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultId]);

  useEffect(() => {
    if (!isModalOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !isSaving &&
        !isTesting &&
        !isDisconnecting
      ) {
        setIsModalOpen(false);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [isDisconnecting, isModalOpen, isSaving, isTesting]);

  useEffect(() => {
    if (!isAuthorizing || !oauthExpiresAt || !vaultId) return;
    let cancelled = false;
    const poll = async () => {
      if (Date.now() >= new Date(oauthExpiresAt).getTime()) {
        if (!cancelled) {
          setIsAuthorizing(false);
          setOauthExpiresAt(null);
          toast.error("Gong authorization expired. Please try again.");
        }
        return;
      }
      try {
        const next = await invoke<GongIntegrationStatus>(
          "get_gong_integration",
          { vaultId },
        );
        if (cancelled) return;
        setStatus(next);
        if (next.configured && next.authType === "oauth") {
          setIsAuthorizing(false);
          setOauthExpiresAt(null);
          setManualSetupOpen(false);
          setEnabled(next.enabled);
          toast.success("Gong connected and ready");
        }
      } catch {
        // The normal load/error state remains authoritative. Poll again while
        // the short-lived authorization window is still open.
      }
    };
    void poll();
    const interval = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [isAuthorizing, oauthExpiresAt, vaultId]);

  const openModal = () => {
    setAccessKey("");
    setAccessKeySecret("");
    setApiBaseUrl(status?.apiBaseUrl || "https://api.gong.io");
    setGongWorkspaceId(status?.gongWorkspaceId || "");
    setEnabled(status?.configured ? status.enabled : true);
    setAdvancedOpen(Boolean(status?.gongWorkspaceId));
    setManualSetupOpen(
      status?.configured
        ? status.authType === "manual"
        : status?.oauthAvailable === false,
    );
    setIsModalOpen(true);
  };

  const connectWithOAuth = async () => {
    if (!vaultId || !canManage) return;
    setIsAuthorizing(true);
    try {
      const result = await invoke<GongOAuthStart>("start_gong_oauth", {
        vaultId,
      });
      setOauthExpiresAt(result.expiresAt);
      await openUrl(result.authorizationUrl);
      toast.info("Finish authorizing in Gong, then return to Ida");
    } catch (error) {
      setIsAuthorizing(false);
      setOauthExpiresAt(null);
      toastError(errorMessage(error));
    }
  };

  const save = async () => {
    if (!vaultId || !canManage) return;
    const savingManual =
      manualSetupOpen ||
      status?.authType === "manual" ||
      !status?.oauthAvailable;
    const canReuseManualCredentials =
      status?.configured && status.authType === "manual";
    if (
      savingManual &&
      !canReuseManualCredentials &&
      (!accessKey.trim() || !accessKeySecret.trim())
    ) {
      toast.warning("Enter both Gong access key fields");
      return;
    }
    setIsSaving(true);
    try {
      const next = await invoke<GongIntegrationStatus>(
        "save_gong_integration",
        {
          vaultId,
          accessKey: accessKey.trim() || null,
          accessKeySecret: accessKeySecret.trim() || null,
          apiBaseUrl: apiBaseUrl.trim(),
          gongWorkspaceId: gongWorkspaceId.trim() || null,
          enabled,
          testConnection: enabled,
        },
      );
      setStatus(next);
      setAccessKey("");
      setAccessKeySecret("");
      setManualSetupOpen(next.authType === "manual");
      setIsModalOpen(false);
      toast.success(
        enabled ? "Gong connected and ready" : "Gong connection disabled",
      );
    } catch (error) {
      toastError(errorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  const test = async () => {
    if (!vaultId || !canManage || !status?.configured) return;
    setIsTesting(true);
    try {
      await invoke("test_gong_integration", { vaultId });
      await loadStatus();
      toast.success("Gong connection succeeded");
    } catch (error) {
      await loadStatus();
      toastError(errorMessage(error));
    } finally {
      setIsTesting(false);
    }
  };

  const disconnect = async () => {
    if (!vaultId || !canManage || !status?.configured) return;
    const confirmed = await askDialog(
      "Disconnect Gong from this workspace? Imported transcripts will remain in Ida.",
      { title: "Disconnect Gong", kind: "warning" },
    );
    if (!confirmed) return;
    setIsDisconnecting(true);
    try {
      await invoke("disconnect_gong_integration", { vaultId });
      setStatus(null);
      setAccessKey("");
      setAccessKeySecret("");
      setApiBaseUrl("https://api.gong.io");
      setGongWorkspaceId("");
      setEnabled(true);
      setManualSetupOpen(false);
      setIsAuthorizing(false);
      setOauthExpiresAt(null);
      setIsModalOpen(false);
      await loadStatus();
      toast.success("Gong disconnected");
    } catch (error) {
      toastError(errorMessage(error));
    } finally {
      setIsDisconnecting(false);
    }
  };

  const busy = isLoading || isSaving || isTesting || isDisconnecting;
  const connected = status?.configured === true;
  const showingManual =
    manualSetupOpen || (!connected && status?.oauthAvailable === false);
  const connectionLabel = isLoading
    ? "Loading"
    : loadError
      ? "Unavailable"
      : connected
        ? status.enabled
          ? "Connected"
          : "Disabled"
        : "Not connected";

  return (
    <>
      <div className="settings-item gong-integration-card">
        <div className="gong-integration-card__header">
          <div>
            <div className="settings-item-title settings-item-title--icon">
              <span className="settings-item-title__icon">
                <GongIcon width={18} height={18} />
              </span>
              <span>Gong</span>
            </div>
            <p className="settings-item-description">
              Import call transcripts on demand into calendar-linked meetings.
            </p>
            {loadError && (
              <p className="gong-integration-note is-error">
                Ida’s API is unavailable.{" "}
                <button
                  type="button"
                  className="mcp-link-btn"
                  onClick={() => void loadStatus()}
                >
                  Retry
                </button>
              </p>
            )}
            {!canManage && connected && (
              <p className="gong-integration-note">
                Managed by workspace admins.
              </p>
            )}
          </div>
          <div className="gong-integration-card__actions">
            <span
              className={`settings-pill ${
                connected && status.enabled ? "settings-pill--success" : ""
              }`}
            >
              {connectionLabel}
            </span>
            {vaultId && !loadError && (canManage || connected) && (
              <button
                type="button"
                className="btn-primary"
                onClick={openModal}
                disabled={busy}
              >
                {connected ? "Manage" : "Connect Gong"}
              </button>
            )}
            {!vaultId && (
              <span className="gong-integration-note">Select a workspace</span>
            )}
          </div>
        </div>
      </div>
      {isModalOpen && (
        <div
          className="modal-overlay gong-integration-modal-overlay"
          onClick={() => {
            if (!busy) setIsModalOpen(false);
          }}
        >
          <div
            className="modal-content gong-integration-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="gong-integration-modal-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="gong-integration-modal-title">
                <GongIcon width={18} height={18} />
                {connected ? "Manage Gong" : "Connect Gong"}
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setIsModalOpen(false)}
                disabled={busy}
                aria-label="Close Gong setup"
              >
                <CloseIcon width={18} height={18} />
              </button>
            </div>

            <div className="modal-body gong-integration-modal__body">
              <div className="gong-integration-workspace">
                <span>Ida workspace</span>
                <strong>{workspaceName || "Current workspace"}</strong>
              </div>

              <p className="gong-integration-modal__intro">
                This connection belongs only to this Ida workspace. Ida stores
                encrypted credentials server-side and imports transcripts only
                when someone requests one from a meeting.
              </p>

              {!showingManual && status?.oauthAvailable && (
                <div className="gong-integration-oauth">
                  <div className="gong-integration-oauth__heading">
                    <div>
                      <strong>
                        {connected && status.authType === "oauth"
                          ? "Connected with Gong OAuth"
                          : "Connect securely with Gong"}
                      </strong>
                      <span>
                        A Gong tech admin approves read-only call and transcript
                        access for your company.
                      </span>
                    </div>
                    <span className="gong-integration-recommended">
                      {connected && status.authType === "oauth"
                        ? "Connected"
                        : "Recommended"}
                    </span>
                  </div>
                  {canManage && (
                    <button
                      type="button"
                      className="btn-primary gong-integration-oauth__button"
                      onClick={() => void connectWithOAuth()}
                      disabled={busy || isAuthorizing}
                    >
                      {isAuthorizing
                        ? "Waiting for Gong…"
                        : connected && status.authType === "oauth"
                          ? "Reconnect with Gong"
                          : "Connect with Gong"}
                    </button>
                  )}
                  {isAuthorizing && (
                    <p className="gong-integration-note">
                      Complete approval in the browser window. Ida will detect
                      the connection automatically.
                    </p>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      className="mcp-link-btn gong-integration-manual-link"
                      onClick={() => setManualSetupOpen(true)}
                      disabled={busy || isAuthorizing}
                    >
                      Use API access key instead
                    </button>
                  )}
                </div>
              )}

              {!showingManual && status?.oauthAvailable === false && (
                <div className="gong-integration-oauth is-unavailable">
                  <strong>Gong OAuth is not enabled on this Ida server</strong>
                  <span>
                    You can still connect this workspace with a Gong API access
                    key.
                  </span>
                </div>
              )}

              {showingManual && (
                <>
                  <div className="gong-integration-manual-heading">
                    <div>
                      <strong>Connect with API access key</strong>
                      <span>
                        Keep this option for private apps, development, or
                        customer-managed credentials.
                      </span>
                    </div>
                    {status?.oauthAvailable && canManage && (
                      <button
                        type="button"
                        className="mcp-link-btn"
                        onClick={() => setManualSetupOpen(false)}
                        disabled={busy}
                      >
                        Use Gong OAuth
                      </button>
                    )}
                  </div>

                  <div className="settings-integrations-mcp-form-fields">
                    <div className="settings-integrations-mcp-field">
                      <label htmlFor="gong-access-key">
                        Access key
                        {connected &&
                        status?.authType === "manual" &&
                        status.accessKeyLastFour
                          ? ` · saved ending ${status.accessKeyLastFour}`
                          : ""}
                      </label>
                      <input
                        id="gong-access-key"
                        className="docs-domain-input"
                        type="password"
                        value={accessKey}
                        onChange={(event) => setAccessKey(event.target.value)}
                        placeholder={
                          connected && status?.authType === "manual"
                            ? "Leave blank to keep current key"
                            : "Gong access key"
                        }
                        autoComplete="new-password"
                        disabled={!canManage || busy}
                        autoFocus={!connected}
                      />
                    </div>
                    <div className="settings-integrations-mcp-field">
                      <label htmlFor="gong-access-key-secret">
                        Access key secret
                      </label>
                      <input
                        id="gong-access-key-secret"
                        className="docs-domain-input"
                        type="password"
                        value={accessKeySecret}
                        onChange={(event) =>
                          setAccessKeySecret(event.target.value)
                        }
                        placeholder={
                          connected && status?.authType === "manual"
                            ? "Leave blank to keep current secret"
                            : "Gong access key secret"
                        }
                        autoComplete="new-password"
                        disabled={!canManage || busy}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    className="gong-integration-advanced-toggle"
                    onClick={() => setAdvancedOpen((value) => !value)}
                    aria-expanded={advancedOpen}
                  >
                    <span>{advancedOpen ? "▾" : "▸"}</span>
                    Advanced settings
                  </button>

                  {advancedOpen && (
                    <div className="settings-integrations-mcp-form-fields gong-integration-advanced">
                      <div className="settings-integrations-mcp-field">
                        <label htmlFor="gong-api-base-url">API base URL</label>
                        <input
                          id="gong-api-base-url"
                          className="docs-domain-input"
                          value={apiBaseUrl}
                          onChange={(event) =>
                            setApiBaseUrl(event.target.value)
                          }
                          placeholder="https://api.gong.io"
                          autoComplete="off"
                          disabled={!canManage || busy}
                        />
                        <span className="gong-integration-field-help">
                          Use the API URL shown in Gong’s API settings.
                        </span>
                      </div>
                      <div className="settings-integrations-mcp-field">
                        <label htmlFor="gong-workspace-id">
                          Gong workspace ID{" "}
                          <span className="mcp-field-optional">(optional)</span>
                        </label>
                        <input
                          id="gong-workspace-id"
                          className="docs-domain-input"
                          value={gongWorkspaceId}
                          onChange={(event) =>
                            setGongWorkspaceId(event.target.value)
                          }
                          placeholder="Restrict imports to one Gong workspace"
                          autoComplete="off"
                          disabled={!canManage || busy}
                        />
                      </div>
                    </div>
                  )}
                </>
              )}

              {connected && status?.authType === "oauth" && !showingManual && (
                <div className="gong-integration-oauth-details">
                  <span>Authentication</span>
                  <strong>OAuth · tokens refresh automatically</strong>
                  <span>Gong API region</span>
                  <strong>{status.apiBaseUrl}</strong>
                </div>
              )}

              {connected && (
                <label className="gong-integration-enabled">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(event) => setEnabled(event.target.checked)}
                    disabled={!canManage || busy}
                  />
                  Allow on-demand Gong imports in this workspace
                </label>
              )}

              {status?.lastTestedAt && (
                <div
                  className={`gong-integration-test-status ${
                    status.lastTestSucceeded === false
                      ? "is-error"
                      : "is-success"
                  }`}
                >
                  <span>
                    {status.lastTestSucceeded
                      ? "Connection tested successfully"
                      : status.lastTestError ||
                        "The last connection test failed"}
                  </span>
                  <span>{new Date(status.lastTestedAt).toLocaleString()}</span>
                </div>
              )}

              {!canManage && (
                <p className="gong-integration-note">
                  Workspace admin access is required to change this connection.
                </p>
              )}
            </div>

            <div className="modal-footer gong-integration-modal__footer">
              <div>
                {connected && canManage && (
                  <button
                    type="button"
                    className="mcp-action-btn mcp-action-btn--danger"
                    onClick={() => void disconnect()}
                    disabled={busy}
                  >
                    {isDisconnecting ? "Disconnecting…" : "Disconnect"}
                  </button>
                )}
              </div>
              <div className="gong-integration-modal__primary-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setIsModalOpen(false)}
                  disabled={busy}
                >
                  Cancel
                </button>
                {connected && canManage && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void test()}
                    disabled={busy}
                  >
                    {isTesting ? "Testing…" : "Test connection"}
                  </button>
                )}
                {canManage &&
                  (showingManual ||
                    (connected && status?.authType === "oauth")) && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={() => void save()}
                      disabled={busy || isAuthorizing || !apiBaseUrl.trim()}
                    >
                      {isSaving
                        ? enabled
                          ? "Testing and saving…"
                          : "Saving…"
                        : showingManual &&
                            connected &&
                            status?.authType === "oauth"
                          ? "Connect with API key"
                          : connected
                            ? enabled
                              ? "Save and test"
                              : "Save changes"
                            : "Connect and test"}
                    </button>
                  )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function StatusIndicator({ status }: { status: McpServerTestResult | null }) {
  if (!status) {
    return (
      <span
        className="mcp-status-dot mcp-status-dot--untested"
        title="Not tested yet"
      />
    );
  }
  if (status.ok) {
    return (
      <span
        className="mcp-status-dot mcp-status-dot--connected"
        title={`Connected — ${status.tool_count} tool${status.tool_count === 1 ? "" : "s"}`}
      />
    );
  }
  return (
    <span
      className="mcp-status-dot mcp-status-dot--error"
      title={status.error || "Connection failed"}
    />
  );
}

function StatusLabel({ status }: { status: McpServerTestResult | null }) {
  if (!status) {
    return (
      <span className="mcp-status-label mcp-status-label--untested">
        Not tested
      </span>
    );
  }
  if (status.ok) {
    return (
      <span className="mcp-status-label mcp-status-label--connected">
        Connected · {status.tool_count} tool{status.tool_count === 1 ? "" : "s"}
      </span>
    );
  }
  return (
    <span className="mcp-status-label mcp-status-label--error">
      {status.error || "Connection failed"}
    </span>
  );
}

function McpServerCard({
  name,
  config,
  status,
  toolsResult,
  isTesting,
  isDiscovering,
  isEditing,
  onEdit,
  onRemove,
  onTestConnection,
  onDiscoverTools,
  disabled,
}: {
  name: string;
  config: McpServerConfig;
  status: McpServerTestResult | null;
  toolsResult: McpServerToolsResult | null;
  isTesting: boolean;
  isDiscovering: boolean;
  isEditing: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onTestConnection: () => void;
  onDiscoverTools: () => void;
  disabled: boolean;
}): JSX.Element {
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const isLoading = isTesting || isDiscovering;
  const isConnected = status?.ok === true;

  const tools = toolsResult?.ok ? toolsResult.tools : [];

  return (
    <div
      className={`mcp-server-card ${isEditing ? "is-editing" : ""} ${isConnected ? "is-connected" : ""} ${status && !status.ok ? "is-error" : ""}`}
    >
      <div className="mcp-server-card__header">
        <div className="mcp-server-card__identity">
          <StatusIndicator status={status} />
          <div className="mcp-server-card__name">{name}</div>
        </div>
        <div className="mcp-server-card__actions">
          <button
            type="button"
            className="mcp-action-btn"
            onClick={onTestConnection}
            disabled={disabled || isLoading}
            title="Test connection and auth"
          >
            {isTesting ? "Testing…" : "Test"}
          </button>
          <button
            type="button"
            className="mcp-action-btn"
            onClick={onDiscoverTools}
            disabled={disabled || isLoading}
            title="Discover available tools"
          >
            {isDiscovering ? "Discovering…" : "Discover Tools"}
          </button>
          <button
            type="button"
            className="mcp-action-btn"
            onClick={onEdit}
            disabled={disabled || isLoading}
          >
            Edit
          </button>
          <button
            type="button"
            className="mcp-action-btn mcp-action-btn--danger"
            onClick={onRemove}
            disabled={disabled || isLoading}
          >
            Remove
          </button>
        </div>
      </div>

      <div className="mcp-server-card__details">
        <div className="mcp-server-card__url">{config.url}</div>
        <div className="mcp-server-card__meta">
          <span className="mcp-server-card__auth-badge">
            {config.bearer_token ? "🔑 Token" : "OAuth"}
          </span>
          <StatusLabel status={status} />
        </div>
      </div>

      {tools.length > 0 && (
        <div className="mcp-server-card__tools">
          <button
            type="button"
            className="mcp-tools-toggle"
            onClick={() => setToolsExpanded((prev) => !prev)}
          >
            <span
              className={`mcp-tools-toggle__chevron ${toolsExpanded ? "is-open" : ""}`}
            >
              ▶
            </span>
            {tools.length} tool{tools.length === 1 ? "" : "s"} available
          </button>
          {toolsExpanded && (
            <div className="mcp-tools-list">
              {tools.map((tool) => {
                const required =
                  typeof tool.input_schema === "object" &&
                  tool.input_schema !== null &&
                  !Array.isArray(tool.input_schema) &&
                  "required" in (tool.input_schema as Record<string, unknown>)
                    ? (tool.input_schema as { required?: unknown }).required
                    : null;

                const requiredFields = Array.isArray(required)
                  ? required.filter(
                      (entry): entry is string => typeof entry === "string",
                    )
                  : [];

                return (
                  <div key={tool.name} className="mcp-tool-item">
                    <div className="mcp-tool-item__name">{tool.name}</div>
                    {tool.description && (
                      <div className="mcp-tool-item__desc">
                        {tool.description}
                      </div>
                    )}
                    {requiredFields.length > 0 && (
                      <div className="mcp-tool-item__required">
                        Required: {requiredFields.join(", ")}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {toolsResult && !toolsResult.ok && (
        <div className="mcp-server-card__error">
          {toolsResult.error || "Tool discovery failed"}
        </div>
      )}
    </div>
  );
}

export function IntegrationsSection({
  activeWorkspaceVaultId,
  activeWorkspaceName,
  canManageWorkspaceIntegrations,
  mcpFormServerName,
  setMcpFormServerName,
  mcpFormUrl,
  setMcpFormUrl,
  mcpFormBearerToken,
  setMcpFormBearerToken,
  handleUseNoAuthExample,
  handleApplyMcpServer,
  savingMcpConfig,
  editingMcpServerName,
  resetMcpForm,
  sortedMcpServers,
  handleEditMcpServer,
  handleRemoveMcpServer,
  mcpConfigError,
  mcpServerStatus,
  mcpServerTools,
  mcpServerTesting,
  mcpServerDiscovering,
  handleTestMcpServer,
  handleDiscoverMcpServerTools,
}: IntegrationsSectionProps): JSX.Element {
  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Integrations</h1>
        <p>Connect external tools and context providers to Ida.</p>
      </div>

      <div className="settings-card">
        <div className="settings-item settings-item--stack settings-integrations-mcp">
          <div>
            <div className="settings-item-title">MCP Servers</div>
            <p className="settings-item-description">
              Connect MCP servers to give Ida's agent access to external tools
              and context. If no bearer token is provided, Ida will use your app
              OAuth session.
            </p>
          </div>

          <div className="settings-integrations-mcp-form">
            <div className="settings-integrations-mcp-form-fields">
              <div className="settings-integrations-mcp-field">
                <label htmlFor="mcp-server-name">Server Name</label>
                <input
                  id="mcp-server-name"
                  className="docs-domain-input"
                  value={mcpFormServerName}
                  onChange={(event) => setMcpFormServerName(event.target.value)}
                  placeholder="Hot New MCP Server"
                  autoComplete="off"
                />
              </div>

              <div className="settings-integrations-mcp-field">
                <label htmlFor="mcp-endpoint-url">Endpoint URL</label>
                <input
                  id="mcp-endpoint-url"
                  className="docs-domain-input"
                  value={mcpFormUrl}
                  onChange={(event) => setMcpFormUrl(event.target.value)}
                  placeholder="https://api.example.com/mcp"
                  autoComplete="off"
                />
              </div>

              <div className="settings-integrations-mcp-field">
                <label htmlFor="mcp-bearer-token">
                  Bearer Token{" "}
                  <span className="mcp-field-optional">(optional)</span>
                </label>
                <input
                  id="mcp-bearer-token"
                  className="docs-domain-input"
                  type="password"
                  value={mcpFormBearerToken}
                  onChange={(event) =>
                    setMcpFormBearerToken(event.target.value)
                  }
                  placeholder="Bearer ..."
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="settings-integrations-mcp-form-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={handleApplyMcpServer}
                disabled={savingMcpConfig || !mcpFormUrl.trim()}
              >
                {savingMcpConfig
                  ? "Saving..."
                  : editingMcpServerName
                    ? "Update Server"
                    : "Add Server"}
              </button>
              {editingMcpServerName && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={resetMcpForm}
                >
                  Cancel
                </button>
              )}
              {sortedMcpServers.length === 0 && !editingMcpServerName && (
                <button
                  type="button"
                  className="mcp-link-btn"
                  onClick={handleUseNoAuthExample}
                >
                  Try open example
                </button>
              )}
            </div>

            {mcpConfigError && (
              <p className="settings-integrations-mcp-error">
                {mcpConfigError}
              </p>
            )}
          </div>

          {sortedMcpServers.length > 0 && (
            <div className="settings-integrations-mcp-server-list">
              {sortedMcpServers.map(([name, config]) => (
                <McpServerCard
                  key={name}
                  name={name}
                  config={config}
                  status={mcpServerStatus[name] ?? null}
                  toolsResult={mcpServerTools[name] ?? null}
                  isTesting={mcpServerTesting[name] ?? false}
                  isDiscovering={mcpServerDiscovering[name] ?? false}
                  isEditing={editingMcpServerName === name}
                  onEdit={() => handleEditMcpServer(name, config)}
                  onRemove={() => handleRemoveMcpServer(name)}
                  onTestConnection={() => handleTestMcpServer(name)}
                  onDiscoverTools={() => handleDiscoverMcpServerTools(name)}
                  disabled={savingMcpConfig}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="settings-card">
        <GongConnectionCard
          vaultId={activeWorkspaceVaultId}
          workspaceName={activeWorkspaceName}
          canManage={canManageWorkspaceIntegrations}
        />
      </div>

      <div className="settings-card">
        {[
          {
            id: "salesforce",
            label: "Salesforce",
            icon: <SalesforceIcon width={18} height={18} />,
            description:
              "Link accounts, opportunities, and contacts to sessions.",
          },
          {
            id: "hubspot",
            label: "HubSpot",
            icon: <HubspotIcon width={18} height={18} />,
            description:
              "Attach companies, deals, and contacts for fast context.",
          },
        ].map((integration) => (
          <div key={integration.id} className="settings-item">
            <div>
              <div className="settings-item-title settings-item-title--icon">
                <span className="settings-item-title__icon">
                  {integration.icon}
                </span>
                <span>{integration.label}</span>
              </div>
              <p className="settings-item-description">
                {integration.description}
              </p>
            </div>
            <span className="settings-pill">Coming soon</span>
          </div>
        ))}
      </div>
    </div>
  );
}
