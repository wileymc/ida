import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { invoke } from "../lib/platform";
import { purgeVaultScopedQueries, queryClient, queryKeys } from "../lib/queryClient";
import {
  buildPlaceholderSessionMetadata,
  buildPlaceholderSessionNoteContent,
  PLACEHOLDER_SESSION_TITLE,
} from "../utils/sessionPlaceholder";
import {
  clearManualSplashMode,
  clearSplashScreenMessage,
  enableManualSplashMode,
  hideSplashScreen,
  showSplashScreen,
} from "../utils/splashScreen";
import { toastError } from "../utils/toastUtils";
import "./CreateWorkspaceSplash.css";

const WORKSPACE_SLUG_MIN_LENGTH = 3;
const WORKSPACE_SLUG_MAX_LENGTH = 48;
const WORKSPACE_SLUG_LOOKUP_DEBOUNCE_MS = 350;
const WORKSPACE_JOIN_TIMEOUT_MS = 20_000;
const WORKSPACE_CLOUD_LOAD_TIMEOUT_MS = 8_000;
const RESERVED_WORKSPACE_SLUGS = new Set(["setup"]);

type WorkspaceSlugCheckStatus =
  | "idle"
  | "collision"
  | "error";

interface WorkspaceVault {
  id: string;
  name: string;
  slug?: string | null;
  org_id?: string | null;
}

interface WorkspaceConfig {
  active_vaults: Array<{ vault_id: string }>;
}

interface ExistingSessionRecord {
  id: number | string;
}

interface CloudVaultInfo {
  vault_id: string;
  name: string;
  slug?: string | null;
  owner_email: string;
  org_id: string | null;
  permission: string;
  chunk_count: number;
  last_modified: number;
}

interface SyncOrganizationInfo {
  id: string;
  name: string;
  permission: string;
}

interface ResolveCloudVaultBySlugResponse {
  status: "accessible" | "not_found" | "forbidden" | "error";
}

interface CreateWorkspaceSplashProps {
  isOpen: boolean;
  onClose: () => void;
  isRequired?: boolean;
  closeAfterSuccess?: boolean;
  allowJoin?: boolean;
  showWorkspaceUrlField?: boolean;
  defaultShowCreateForm?: boolean;
  onSwitchToCreate?: () => void;
  onSwitchToJoin?: () => void;
  onWorkspaceCreated?: (workspace: {
    vaultSlug: string;
    vaultId?: string;
    source: "created" | "joined";
  }) => void;
  showAccountControl?: boolean;
  signedInName?: string | null;
  signedInEmail?: string | null;
}

function isValidWorkspaceSlug(slug: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

function getWorkspaceSlugValidationError(normalizedSlug: string): string | null {
  if (!normalizedSlug) {
    return "URL is required";
  }

  if (normalizedSlug.length < WORKSPACE_SLUG_MIN_LENGTH) {
    return `URL must be at least ${WORKSPACE_SLUG_MIN_LENGTH} characters`;
  }

  if (normalizedSlug.length > WORKSPACE_SLUG_MAX_LENGTH) {
    return `URL must be ${WORKSPACE_SLUG_MAX_LENGTH} characters or fewer`;
  }

  if (!isValidWorkspaceSlug(normalizedSlug)) {
    return "Use lowercase letters, numbers, and single hyphens only";
  }

  if (RESERVED_WORKSPACE_SLUGS.has(normalizedSlug)) {
    return "That URL is reserved";
  }

  return null;
}

function deriveWorkspaceSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, WORKSPACE_SLUG_MAX_LENGTH);
}

function normalizeWorkspaceRouteSlug(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized || null;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeoutId: number | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
    }
  }
}

export function CreateWorkspaceSplash({
  isOpen,
  onClose,
  isRequired = false,
  closeAfterSuccess = true,
  allowJoin,
  showWorkspaceUrlField = false,
  defaultShowCreateForm = false,
  onSwitchToCreate,
  onSwitchToJoin,
  onWorkspaceCreated,
  showAccountControl = false,
  signedInName,
  signedInEmail,
}: CreateWorkspaceSplashProps) {
  const [name, setName] = useState("");
  const [workspaceSlug, setWorkspaceSlug] = useState("");
  const [hasEditedWorkspaceSlug, setHasEditedWorkspaceSlug] = useState(false);
  const [hasAttemptedCreateSubmit, setHasAttemptedCreateSubmit] = useState(false);
  const [workspaceSlugCheckStatus, setWorkspaceSlugCheckStatus] =
    useState<WorkspaceSlugCheckStatus>("idle");
  const [workspaceSlugCheckMessage, setWorkspaceSlugCheckMessage] = useState("");
  const workspaceSlugLookupRequestIdRef = useRef(0);
  const workspaceSlugPendingValueRef = useRef("");
  const workspaceSlugResolvedValueRef = useRef("");
  const workspaceSlugResolvedStatusRef = useRef<"idle" | "available" | "collision">("idle");
  const workspaceSlugLookupPromiseRef = useRef<Promise<boolean> | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [joinableVaults, setJoinableVaults] = useState<CloudVaultInfo[]>([]);
  const [isLoadingJoinable, setIsLoadingJoinable] = useState(false);
  const [joiningVaultId, setJoiningVaultId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(true);
  const [hasResolvedJoinableVaults, setHasResolvedJoinableVaults] = useState(false);
  const [orgInfoById, setOrgInfoById] = useState<Record<string, SyncOrganizationInfo>>({});

  const resolveWorkspaceRouteSlug = async (
    vaultId: string,
    localWorkspaceSlug?: string | null,
  ): Promise<string> => {
    const normalizedLocalSlug = normalizeWorkspaceRouteSlug(localWorkspaceSlug);
    if (normalizedLocalSlug) {
      return normalizedLocalSlug;
    }

    try {
      const cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");
      const matchingVault = cloudVaults.find((vault) => vault.vault_id === vaultId) ?? null;
      return normalizeWorkspaceRouteSlug(matchingVault?.slug) || vaultId;
    } catch {
      return vaultId;
    }
  };

  const joinEnabled = allowJoin ?? isRequired;
  const shouldDeferWorkspaceChoice = joinEnabled && !hasResolvedJoinableVaults;
  const showingJoinStep = joinEnabled && !showCreateForm;
  const isJoinMode =
    !shouldDeferWorkspaceChoice &&
    joinEnabled &&
    !showCreateForm &&
    (isLoadingJoinable || joinableVaults.length > 0);
  const setupTitle = shouldDeferWorkspaceChoice
    ? "Checking your access"
    : showingJoinStep
      ? "Join a workspace"
      : "Create a workspace";
  const setupMessage =
    "Workspaces are shared environments where teams can work collaboratively on deals, meetings, and sales processes.";

  const workspaceSlugPrefix = useMemo(() => {
    if (typeof window !== "undefined" && window.location.host.trim()) {
      return `${window.location.host.trim()}/`;
    }
    return "rootdomain/";
  }, []);

  const normalizedWorkspaceSlug = useMemo(
    () => workspaceSlug.trim().toLowerCase(),
    [workspaceSlug]
  );

  const workspaceSlugValidationError = useMemo(() => {
    if (!showWorkspaceUrlField || !showCreateForm) {
      return null;
    }

    return getWorkspaceSlugValidationError(normalizedWorkspaceSlug);
  }, [normalizedWorkspaceSlug, showCreateForm, showWorkspaceUrlField]);

  const workspaceSlugFeedback = useMemo(() => {
    if (!showWorkspaceUrlField || !showCreateForm) {
      return { message: "", tone: "idle" as const };
    }

    if (workspaceSlugValidationError) {
      if (
        (workspaceSlugValidationError === "URL is required" ||
          workspaceSlugValidationError.startsWith("URL must be at least ")) &&
        !hasAttemptedCreateSubmit
      ) {
        return { message: "", tone: "idle" as const };
      }

      return { message: workspaceSlugValidationError, tone: "error" as const };
    }

    if (workspaceSlugCheckMessage.trim()) {
      return { message: workspaceSlugCheckMessage, tone: workspaceSlugCheckStatus };
    }

    return { message: "", tone: "idle" as const };
  }, [
    showCreateForm,
    showWorkspaceUrlField,
    workspaceSlugCheckMessage,
    workspaceSlugCheckStatus,
    workspaceSlugCheckStatus,
    workspaceSlugValidationError,
  ]);

  const resetWorkspaceSlugCheck = () => {
    workspaceSlugPendingValueRef.current = "";
    workspaceSlugResolvedValueRef.current = "";
    workspaceSlugResolvedStatusRef.current = "idle";
    workspaceSlugLookupPromiseRef.current = null;
    setWorkspaceSlugCheckStatus("idle");
    setWorkspaceSlugCheckMessage("");
  };

  useEffect(() => {
    let isCurrent = true;

    if (!isOpen) {
      setName("");
      setWorkspaceSlug("");
      setHasEditedWorkspaceSlug(false);
      setHasAttemptedCreateSubmit(false);
      resetWorkspaceSlugCheck();
      setIsCreating(false);
      setJoinableVaults([]);
      setIsLoadingJoinable(false);
      setJoiningVaultId(null);
      setShowCreateForm(defaultShowCreateForm || !joinEnabled);
      setHasResolvedJoinableVaults(false);
      return () => {
        isCurrent = false;
      };
    }

    if (!joinEnabled) {
      setJoinableVaults([]);
      setIsLoadingJoinable(false);
      setJoiningVaultId(null);
      setShowCreateForm(true);
      setHasResolvedJoinableVaults(true);
      setOrgInfoById({});
      return () => {
        isCurrent = false;
      };
    }

    setHasResolvedJoinableVaults(false);
    setShowCreateForm(defaultShowCreateForm);
    setIsLoadingJoinable(true);
    Promise.all([
      withTimeout(
        invoke<CloudVaultInfo[]>("list_cloud_vaults"),
        WORKSPACE_CLOUD_LOAD_TIMEOUT_MS,
        "Workspace cloud vault lookup",
      ),
      withTimeout(
        invoke<SyncOrganizationInfo[]>("get_sync_organizations").catch(() => []),
        WORKSPACE_CLOUD_LOAD_TIMEOUT_MS,
        "Workspace organization lookup",
      ),
    ])
      .then(([vaults, orgs]) => {
        if (!isCurrent) return;

        setOrgInfoById(
          orgs.reduce<Record<string, SyncOrganizationInfo>>((acc, org) => {
            acc[org.id] = org;
            return acc;
          }, {})
        );

        setJoinableVaults(vaults);
        setShowCreateForm(defaultShowCreateForm || vaults.length === 0);
      })
      .catch((error) => {
        if (!isCurrent) return;

        console.warn("Failed to load joinable workspaces:", error);
        setJoinableVaults([]);
        setShowCreateForm(true);
      })
      .finally(() => {
        if (!isCurrent) return;

        setIsLoadingJoinable(false);
        setHasResolvedJoinableVaults(true);
      });

    return () => {
      isCurrent = false;
    };
  }, [defaultShowCreateForm, isOpen, joinEnabled]);

  useEffect(() => {
    if (!isOpen || !showWorkspaceUrlField || !showCreateForm || hasEditedWorkspaceSlug) {
      return;
    }

    setWorkspaceSlug(deriveWorkspaceSlug(name));
    resetWorkspaceSlugCheck();
  }, [hasEditedWorkspaceSlug, isOpen, name, showCreateForm, showWorkspaceUrlField]);

  const verifyWorkspaceSlugAvailability = async (candidate: string): Promise<boolean> => {
    if (!candidate) {
      resetWorkspaceSlugCheck();
      return false;
    }

    if (workspaceSlugResolvedValueRef.current === candidate) {
      return workspaceSlugResolvedStatusRef.current === "available";
    }

    if (
      workspaceSlugPendingValueRef.current === candidate &&
      workspaceSlugLookupPromiseRef.current
    ) {
      return workspaceSlugLookupPromiseRef.current;
    }

    const requestId = workspaceSlugLookupRequestIdRef.current + 1;
    workspaceSlugLookupRequestIdRef.current = requestId;
    workspaceSlugPendingValueRef.current = candidate;

    const verificationPromise = (async () => {
      try {
      const result = await invoke<ResolveCloudVaultBySlugResponse>(
        "resolve_cloud_vault_by_slug",
        { slug: candidate }
      );

      if (workspaceSlugLookupRequestIdRef.current !== requestId) {
        return false;
      }

      workspaceSlugPendingValueRef.current = "";
      workspaceSlugLookupPromiseRef.current = null;
      workspaceSlugResolvedValueRef.current = candidate;

      if (result.status === "not_found") {
        workspaceSlugResolvedStatusRef.current = "available";
        return true;
      }

      if (result.status === "accessible") {
        workspaceSlugResolvedStatusRef.current = "collision";
        setWorkspaceSlugCheckStatus("collision");
        setWorkspaceSlugCheckMessage("That URL is already in use by another workspace.");
        return false;
      }

      if (result.status === "forbidden") {
        workspaceSlugResolvedStatusRef.current = "collision";
        setWorkspaceSlugCheckStatus("collision");
        setWorkspaceSlugCheckMessage("That URL is already taken by another workspace.");
        return false;
      }

      workspaceSlugResolvedStatusRef.current = "idle";
      workspaceSlugResolvedValueRef.current = "";
      resetWorkspaceSlugCheck();
      toastError("Unable to verify URL right now. Try again.");
      return false;
      } catch (error) {
      if (workspaceSlugLookupRequestIdRef.current !== requestId) {
        return false;
      }

      workspaceSlugPendingValueRef.current = "";
      workspaceSlugLookupPromiseRef.current = null;
      console.error("Failed to verify workspace slug:", error);
      resetWorkspaceSlugCheck();
      toastError("Failed to verify URL availability.");
      return false;
      }
    })();

    workspaceSlugLookupPromiseRef.current = verificationPromise;
    return verificationPromise;
  };

  useEffect(() => {
    if (!isOpen || !showWorkspaceUrlField || !showCreateForm) {
      return;
    }

    if (!normalizedWorkspaceSlug) {
      resetWorkspaceSlugCheck();
      return;
    }

    if (workspaceSlugValidationError) {
      resetWorkspaceSlugCheck();
      return;
    }

    if (
      workspaceSlugResolvedValueRef.current === normalizedWorkspaceSlug ||
      workspaceSlugPendingValueRef.current === normalizedWorkspaceSlug
    ) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void verifyWorkspaceSlugAvailability(normalizedWorkspaceSlug);
    }, WORKSPACE_SLUG_LOOKUP_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    isOpen,
    normalizedWorkspaceSlug,
    showCreateForm,
    showWorkspaceUrlField,
    workspaceSlugValidationError,
  ]);

  const handleJoin = async (vaultId: string) => {
    if (!vaultId || joiningVaultId) return;

    try {
      setJoiningVaultId(vaultId);
      enableManualSplashMode();
      showSplashScreen({ message: "Setting up your workspace" });

      const previousWorkspaceConfig = await invoke<WorkspaceConfig>("get_workspace_config");
      const previousActiveVaultId = previousWorkspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

      const importedVault = await withTimeout(
        invoke<WorkspaceVault>("import_cloud_vault", {
          vaultId,
        }),
        WORKSPACE_JOIN_TIMEOUT_MS,
        "Workspace join",
      );

      await purgeVaultScopedQueries(queryClient, [previousActiveVaultId, importedVault.id]);

      await withTimeout(
        invoke("set_active_vaults", {
          activeVaults: [
            {
              vault_id: importedVault.id,
              enabled_for_chat: true,
              enabled_for_recommendations: true,
              priority: 1,
            },
          ],
        }),
        WORKSPACE_JOIN_TIMEOUT_MS,
        "Workspace activation",
      );

      // Keep workspace-config query in sync so SessionCardsView resolves the
      // correct active vault immediately (without waiting for staleTime expiry).
      queryClient.setQueryData<WorkspaceConfig>(queryKeys.workspaceConfig.all, {
        active_vaults: [
          {
            vault_id: importedVault.id,
          },
        ],
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });

      await purgeVaultScopedQueries(queryClient, [importedVault.id]);

      const joinedCloudVault = joinableVaults.find((vault) => vault.vault_id === vaultId);
      const workspaceRouteSlug = await resolveWorkspaceRouteSlug(
        importedVault.id,
        joinedCloudVault?.slug,
      );

      toast.success(`Joined workspace "${importedVault.name}"`);
      onWorkspaceCreated?.({
        vaultSlug: workspaceRouteSlug,
        vaultId: importedVault.id,
        source: "joined",
      });
      if (closeAfterSuccess) {
        onClose();
      }
    } catch (error) {
      console.error("Failed to join workspace:", error);
      const message = String(error ?? "").toLowerCase();
      if (message.includes("timed out")) {
        toastError("Joining workspace is taking too long. Please try again.");
      } else {
        toastError("Failed to join workspace");
      }
    } finally {
      clearManualSplashMode();
      hideSplashScreen();
      window.setTimeout(() => {
        clearSplashScreenMessage();
      }, 700);
      setJoiningVaultId(null);
    }
  };

  const handleCreate = async () => {
    const workspaceName = name.trim();
    const requestedWorkspaceSlug = normalizedWorkspaceSlug;

    if (!workspaceName || isCreating) {
      return;
    }

    if (showWorkspaceUrlField) {
      setHasAttemptedCreateSubmit(true);

      if (workspaceSlugValidationError) {
        resetWorkspaceSlugCheck();
        return;
      }

      const alreadyVerified =
        workspaceSlugResolvedValueRef.current === requestedWorkspaceSlug &&
        workspaceSlugResolvedStatusRef.current === "available";

      const isVerified = alreadyVerified
        ? true
        : await verifyWorkspaceSlugAvailability(requestedWorkspaceSlug);

      if (!isVerified) {
        return;
      }
    }

    try {
      setIsCreating(true);

      const previousWorkspaceConfig = await invoke<WorkspaceConfig>("get_workspace_config");
      const previousActiveVaultId = previousWorkspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

      const createdVault = await invoke<WorkspaceVault>("create_vault", {
        name: workspaceName,
        description: null,
        slug: showWorkspaceUrlField ? requestedWorkspaceSlug : null,
      });

      await purgeVaultScopedQueries(queryClient, [previousActiveVaultId, createdVault.id]);

      await invoke("set_active_vaults", {
        activeVaults: [
          {
            vault_id: createdVault.id,
            enabled_for_chat: true,
            enabled_for_recommendations: true,
            priority: 1,
          },
        ],
      });

      // Keep workspace-config query in sync so SessionCardsView resolves the
      // correct active vault immediately (without waiting for staleTime expiry).
      queryClient.setQueryData<WorkspaceConfig>(queryKeys.workspaceConfig.all, {
        active_vaults: [
          {
            vault_id: createdVault.id,
          },
        ],
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });

      await purgeVaultScopedQueries(queryClient, [createdVault.id]);

      // Seed a single starter session only during explicit workspace creation.
      // This keeps first-run UX non-empty without recreating placeholders elsewhere.
      try {
        const existingSessions = await invoke<ExistingSessionRecord[]>("get_all_sessions", {
          includeShared: false,
        });

        if (existingSessions.length === 0) {
          const placeholderSessionId = await invoke<number | string>("create_session", {
            title: PLACEHOLDER_SESSION_TITLE,
            metadata: buildPlaceholderSessionMetadata(new Date().toISOString()),
          });

          await invoke<string>("save_session_note", {
            sessionId: placeholderSessionId,
            title: null,
            content: buildPlaceholderSessionNoteContent(),
            noteId: null,
          });
        }
      } catch (seedError) {
        console.warn("[workspace-create] Failed to seed starter placeholder session:", seedError);
      }

      const optimisticCreatedSlug =
        normalizeWorkspaceRouteSlug(
          showWorkspaceUrlField ? requestedWorkspaceSlug : null,
        ) ||
        normalizeWorkspaceRouteSlug(createdVault.slug) ||
        normalizeWorkspaceRouteSlug(deriveWorkspaceSlug(createdVault.name));

      const workspaceRouteSlug = await resolveWorkspaceRouteSlug(
        createdVault.id,
        optimisticCreatedSlug,
      );

      // Kick off sync bootstrap in the background. Do not block workspace
      // creation UX on network-dependent sync paths.
      void invoke("trigger_sync").catch((error) => {
        console.warn("[workspace-create] trigger_sync bootstrap failed:", error);
      });

      onWorkspaceCreated?.({
        vaultSlug: workspaceRouteSlug,
        vaultId: createdVault.id,
        source: "created",
      });
      if (closeAfterSuccess) {
        onClose();
      }
    } catch (error) {
      console.error("Failed to create workspace:", error);
      toastError("Failed to create workspace");
    } finally {
      setIsCreating(false);
    }
  };

  const accountDisplayName =
    signedInName?.trim() || signedInEmail?.trim() || "Signed in";

  const handleSignOut = async () => {
    try {
      await invoke("sign_out");
    } catch (error) {
      console.error("Failed to sign out:", error);
      toastError("Failed to sign out");
    }
  };

  if (!isOpen) return null;

  return (
    <div className="create-workspace-splash-route create-workspace-splash-route--enter error-state-view error-state-view--fullscreen">
      <div className="create-workspace-splash-drag-region" data-tauri-drag-region />
      {showAccountControl && (
        <div className="create-workspace-splash-account" role="status" aria-live="polite">
          <div className="create-workspace-splash-account-copy">
            <span className="create-workspace-splash-account-label">Signed in as</span>
            <span className="create-workspace-splash-account-name" title={accountDisplayName}>
              {accountDisplayName}
            </span>
          </div>
          <button
            type="button"
            className="create-workspace-splash-account-logout"
            onClick={() => void handleSignOut()}
          >
            Log out
          </button>
        </div>
      )}
      <div className="create-workspace-splash-shell">
        <div
          className={`create-workspace-splash ${isJoinMode ? "create-workspace-splash--join-mode" : ""}`}
        >
          <div className="create-workspace-splash-header">
            <h2 className="error-state-title">{setupTitle}</h2>
            <p>{setupMessage}</p>
          </div>

          {shouldDeferWorkspaceChoice && (
            <p className="create-workspace-splash-status">Checking for team workspaces...</p>
          )}

          {!shouldDeferWorkspaceChoice &&
            joinEnabled &&
            (isLoadingJoinable || joinableVaults.length > 0) &&
            !showCreateForm && (
              <div className="create-workspace-splash-panel create-workspace-splash-panel--join">
                {isLoadingJoinable ? (
                  <p className="create-workspace-splash-status">
                    Checking for team workspaces...
                  </p>
                ) : (
                  <div className="create-workspace-splash-join-list">
                    {joinableVaults.map((vault) => (
                      <div key={vault.vault_id} className="create-workspace-splash-join-card">
                        <div className="create-workspace-splash-join-copy">
                          <div className="create-workspace-splash-join-name">{vault.name}</div>
                          <div className="create-workspace-splash-join-meta">
                            {vault.org_id
                              ? (() => {
                                  const orgInfo = orgInfoById[vault.org_id];
                                  const orgLabel = orgInfo?.name ?? vault.org_id;
                                  const orgPermission = orgInfo?.permission ?? "member";
                                  return `${orgLabel} • ${orgPermission}`;
                                })()
                              : vault.permission}
                          </div>
                        </div>
                        <button
                          className="create-workspace-splash-btn primary create-workspace-splash-join-action"
                          onClick={() => void handleJoin(vault.vault_id)}
                          disabled={Boolean(joiningVaultId) || isCreating}
                        >
                          {joiningVaultId === vault.vault_id ? "Joining..." : "Join"}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="create-workspace-splash-panel-actions">
                  {!isRequired && (
                    <button
                      className="create-workspace-splash-btn create-workspace-splash-btn--cancel"
                      onClick={onClose}
                      disabled={isCreating || Boolean(joiningVaultId)}
                    >
                      Cancel
                    </button>
                  )}
                  {joinableVaults.length > 0 && (
                    <button
                      className="create-workspace-splash-btn create-workspace-splash-btn--secondary"
                      onClick={() => {
                        if (onSwitchToCreate) {
                          onSwitchToCreate();
                          return;
                        }
                        setShowCreateForm(true);
                      }}
                      disabled={isCreating || Boolean(joiningVaultId)}
                    >
                      Create new
                    </button>
                  )}
                </div>
              </div>
            )}

          {!shouldDeferWorkspaceChoice && showCreateForm && (
            <div className="create-workspace-splash-panel create-workspace-splash-panel--form">              <div className="create-workspace-splash-form">
                <div className="create-workspace-splash-field">
                  <label htmlFor="workspace-name">Workspace name</label>
                  <input
                    id="workspace-name"
                    value={name}
                    onChange={(event) => {
                      const nextName = event.target.value;
                      setName(nextName);

                      if (showWorkspaceUrlField && !hasEditedWorkspaceSlug) {
                        setWorkspaceSlug(deriveWorkspaceSlug(nextName));
                        resetWorkspaceSlugCheck();
                      }
                    }}
                    autoFocus
                    disabled={Boolean(joiningVaultId)}
                  />
                </div>

                {showWorkspaceUrlField && (
                  <div className="create-workspace-splash-field">
                    <label htmlFor="workspace-url">Workspace URL</label>
                    <div className="create-workspace-splash-url-shell">
                      <span className="create-workspace-splash-url-prefix">
                        {workspaceSlugPrefix}
                      </span>
                      <input
                        id="workspace-url"
                        value={workspaceSlug}
                        onChange={(event) => {
                          setHasEditedWorkspaceSlug(true);
                          setWorkspaceSlug(event.target.value.toLowerCase());
                          if (event.target.value.trim()) {
                            setHasAttemptedCreateSubmit(false);
                          }
                          resetWorkspaceSlugCheck();
                        }}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoCorrect="off"
                        disabled={Boolean(joiningVaultId) || isCreating}
                      />
                    </div>
                    {workspaceSlugFeedback.message ? (
                      <p
                        role="status"
                        aria-live="polite"
                        className={[
                          "create-workspace-splash-field-feedback",
                          workspaceSlugFeedback.tone !== "idle"
                            ? `is-${workspaceSlugFeedback.tone}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        {workspaceSlugFeedback.message}
                      </p>
                    ) : null}
                  </div>
                )}

                <div className="create-workspace-splash-panel-actions">
                  {joinEnabled && joinableVaults.length > 0 && (
                    <button
                      className="create-workspace-splash-btn ghost"
                      onClick={() => {
                        if (onSwitchToJoin) {
                          onSwitchToJoin();
                          return;
                        }
                        setShowCreateForm(false);
                      }}
                      disabled={isCreating || Boolean(joiningVaultId)}
                    >
                      Join instead
                    </button>
                  )}
                  <button
                    className="create-workspace-splash-btn primary"
                    onClick={() => void handleCreate()}
                    disabled={
                      shouldDeferWorkspaceChoice ||
                      !name.trim() ||
                      (showWorkspaceUrlField &&
                        ((workspaceSlugValidationError !== null &&
                          workspaceSlugValidationError !== "URL is required" &&
                          !workspaceSlugValidationError.startsWith("URL must be at least ")) ||
                          workspaceSlugCheckStatus === "collision")) ||
                      isCreating ||
                      Boolean(joiningVaultId)
                    }
                  >
                    {isCreating ? "Creating..." : "Create workspace"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
