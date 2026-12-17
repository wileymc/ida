import { AccountMenuContents } from "../../../packages/ui/src/AccountMenuContents";
import { NavigationItem } from "../../../packages/ui/src/NavigationItem";
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useMemo,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { invoke, isDesktop, listen, normalizeId } from "../../lib/platform";
import {
  LuBuilding2,
  LuCalendarDays,
  LuChartNoAxesCombined,
  LuCheck,
  LuChevronRight,
  LuCrown,
  LuGamepad2,
  LuHouse,
  LuLibrary,
  LuListTodo,
  LuMessagesSquare,
  LuPencil,
  LuPlus,
  LuRadar,
  LuSearch,
  LuSettings,
  LuSquarePen,
  LuTelescope,
  LuTrash2,
  LuUserPlus,
} from "react-icons/lu";
import type { SettingsSection } from "../settings/SettingsView";
import { UserAvatar } from "../UserAvatar";
import { HeaderActionButton } from "../HeaderActionButton";
import { ShortcutChip } from "../ShortcutChip";
import { AppUpdateCard } from "../AppUpdateCard";
import { Tooltip } from "../Tooltip";
import { AccountFaviconImage } from "../AccountFaviconImage";
import { useWorkspaceLogoUrl } from "../../hooks/useWorkspaceLogoUrl";
import { AccountIcon } from "../icons";
import type {
  DocChatThread,
  ProfileAccount,
  SessionPageResult,
  TalkTrack,
} from "../../types";
import { queryClient, queryKeys } from "../../lib/queryClient";
import {
  buildSessionsPagedQueryKey,
  readSessionListQueryPreferences,
} from "../../lib/sessionQueryDefaults";
import { toastError, toastSuccess } from "../../utils/toastUtils";
import {
  DEFAULT_WORKSPACE_NAV_TAB_IDS,
  type WorkspaceNavTabId,
} from "../../lib/workspaceNavigation";
import {
  enableManualSplashMode,
  showSplashScreen,
  clearManualSplashMode,
  hideSplashScreen,
} from "../../utils/splashScreen";
import "./LeftNav.css";

interface WorkspaceVault {
  id: string;
  name: string;
  slug?: string | null;
  org_id?: string | null;
  creator_domain?: string | null;
  logo_url?: string | null;
  updated_at?: number;
}

interface OrgUser {
  email: string;
  can_admin: boolean;
}

interface CloudVaultInfo {
  vault_id: string;
  name?: string;
  slug?: string;
  owner_email: string;
  org_id?: string | null;
  permission: string;
}

const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "mail.com",
  "zoho.com",
]);
const LAST_WORKSPACE_NAME_STORAGE_KEY = "ida:last-workspace-name";
const WORKSPACE_IMPORT_TIMEOUT_MS = 20_000;
const NAV_DROPDOWN_VISIBLE_ITEMS = 5;
const WORKSPACE_SWITCH_INITIAL_SESSION_COUNT = 40;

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

function extractDomainFromEmail(email?: string | null): string | null {
  if (!email) return null;
  const domain = email.split("@")[1]?.trim().toLowerCase();
  return domain || null;
}

function isPersonalEmailDomain(domain?: string | null): boolean {
  if (!domain) return true;
  return PERSONAL_EMAIL_DOMAINS.has(domain.toLowerCase());
}

function readRouteWorkspaceSlug(): string | null {
  if (typeof window === "undefined") return null;
  const firstSegment =
    window.location.pathname.split("/").filter(Boolean)[0] ?? "";
  const normalized = firstSegment.trim().toLowerCase();
  if (!normalized || normalized === "login" || normalized === "setup") {
    return null;
  }
  return normalized;
}

function toWorkspaceNameSlug(name?: string | null): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function pickWorkspaceCreatorDomain(users: OrgUser[]): string | null {
  if (!users.length) return null;

  const adminUsers = users.filter((user) => user.can_admin);
  const prioritizedUsers = adminUsers.length > 0 ? adminUsers : users;

  const frequency = new Map<string, number>();
  for (const user of prioritizedUsers) {
    const domain = extractDomainFromEmail(user.email);
    if (!domain) continue;
    frequency.set(domain, (frequency.get(domain) ?? 0) + 1);
  }

  if (frequency.size === 0) return null;

  const sortedDomains = Array.from(frequency.entries()).sort(
    (a, b) => b[1] - a[1],
  );
  const nonPersonal = sortedDomains.find(
    ([domain]) => !isPersonalEmailDomain(domain),
  );
  if (nonPersonal) return nonPersonal[0];

  return sortedDomains[0][0];
}

interface ActiveVault {
  vault_id: string;
  enabled_for_chat: boolean;
  enabled_for_recommendations: boolean;
  priority: number;
}

interface WorkspaceConfig {
  active_vaults: ActiveVault[];
}

type WorkspaceSwitchTransitionDetail = {
  phase: "start" | "end";
  vaultId: string;
  vaultName?: string | null;
  previousVaultId?: string | null;
};

function emitWorkspaceSwitchTransition(
  detail: WorkspaceSwitchTransitionDetail,
) {
  window.dispatchEvent(
    new CustomEvent<WorkspaceSwitchTransitionDetail>(
      "workspace-switch-transition",
      { detail },
    ),
  );
}

// Uploaded logos and favicons can contain their own transparent left margin.
// Measure once per image load, in the same contain/left layout as the nav logo.
function alignWorkspaceLogo(image: HTMLImageElement) {
  image.style.removeProperty("--logo-ink-offset");
  const size = 96;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx || !image.naturalWidth || !image.naturalHeight) return;
  const scale = size / Math.max(image.naturalWidth, image.naturalHeight);
  ctx.drawImage(image, 0, 0, image.naturalWidth * scale, image.naturalHeight * scale);
  let pixels: Uint8ClampedArray;
  try {
    pixels = ctx.getImageData(0, 0, size, size).data;
  } catch {
    // Some external logos disallow reading pixels. Keep their normal image bounds.
    return;
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      if (pixels[(y * size + x) * 4 + 3] >= 16) {
        image.style.setProperty("--logo-ink-offset", `${(-100 * x) / size}%`);
        return;
      }
    }
  }
}

function OrganizationLogo({
  name,
  domain,
  logoUrl: customLogoUrl,
  logoVersion,
}: {
  name: string;
  domain: string | null;
  logoUrl?: string | null;
  logoVersion?: string | number | null;
}) {
  const cacheBustedCustomLogoUrl = useWorkspaceLogoUrl(customLogoUrl, logoVersion);
  const [customLogoFailed, setCustomLogoFailed] = useState(false);

  useEffect(() => {
    setCustomLogoFailed(false);
  }, [cacheBustedCustomLogoUrl]);

  if (cacheBustedCustomLogoUrl && !customLogoFailed) {
    return (
      <div className="leftnav-org-logo">
        <img
          src={cacheBustedCustomLogoUrl}
          alt={name}
          className="leftnav-org-logo__image"
          onError={() => setCustomLogoFailed(true)}
        />
      </div>
    );
  }

  return (
    <div className="leftnav-org-logo leftnav-org-logo--fallback">
      <AccountFaviconImage
        domain={domain}
        requestSize={32}
        alt={name}
        className="leftnav-org-logo__image leftnav-org-logo__image--domain"
        fallback={
          <span className="leftnav-org-logo__initials">
            {name.charAt(0).toUpperCase()}
          </span>
        }
      />
    </div>
  );
}

export type NavSection =
  | "home"
  | "sessions"
  | "prospects"
  | "accounts"
  | "tasks"
  | "sources"
  | "chat"
  | "talk-tracks"
  | "settings"
  | "analytics"
  | "placeholder"
  | "admin";

interface NavItem {
  id: NavSection;
  label: string;
  icon: React.ReactNode;
  badge?: number;
  expandable?: boolean;
}

interface LeftNavProps {
  id?: string;
  activeSection: NavSection;
  onNavigate: (section: NavSection) => void;
  sessionCount?: number;
  accountCount?: number;
  hidden?: boolean;
  onNewSession?: () => void;
  onNewAccount?: () => void;
  onNewTask?: () => void;
  onOpenSettings?: (
    section?: SettingsSection,
    options?: { rememberSection?: boolean },
  ) => void;
  onOpenSearch?: () => void;
  updateStatus?:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "installed"
    | "error";
  updateInfo?: { version: string; notes: string } | null;
  updateProgress?: { downloaded: number; total: number | null } | null;
  isUpdatePreview?: boolean;
  onInstallUpdate?: () => void;
  isCapturing?: boolean;
  audioLevel?: number;
  // User info
  userEmail?: string;
  isAuthenticated?: boolean;
  userName?: string;
  userPicture?: string;
  isSuperAdmin?: boolean;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  // Doc Chat threads
  chatThreads?: DocChatThread[];
  activeChatThreadId?: number | null;
  onSelectChatThread?: (threadId: number | null) => void;
  onNewChatThread?: () => void;
  onDeleteChatThread?: (threadId: number) => void;
  onExpandChat?: () => void;
  // Talk Tracks
  talkTracks?: TalkTrack[];
  activeTalkTrackId?: number | string | null;
  onSelectTalkTrack?: (trackId: number | string | null) => void;
  onNewTalkTrack?: () => void | Promise<void>;
  onRenameTalkTrack?: (trackId: number | string, newTitle: string) => void;
  onDeleteTalkTrack?: (trackId: number | string) => void;
  onReorderTalkTracks?: (ids: (number | string)[]) => void;
  onOpenCreateWorkspace?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  showReadOnlyWorkspaceBadge?: boolean;
  isAdminWorkspaceAccess?: boolean;
  onAdminWorkspaceSwitch?: (payload: {
    vaultId: string;
    vaultSlug: string | null;
    vaultName: string | null;
  }) => Promise<void>;
  onWorkspaceSwitch?: (payload: {
    vaultId: string;
    vaultSlug: string | null;
    vaultName: string | null;
  }) => void;
  enabledTabs?: WorkspaceNavTabId[];
}

export function LeftNav({
  id,
  activeSection,
  onNavigate,
  sessionCount = 0,
  accountCount = 0,
  hidden = false,
  onNewSession,
  onNewAccount,
  onNewTask,
  onOpenSettings,
  onOpenSearch,
  updateStatus,
  updateInfo,
  updateProgress,
  isUpdatePreview = false,
  onInstallUpdate,
  userEmail,
  isAuthenticated = false,
  userName,
  userPicture,
  isSuperAdmin = false,
  assigneeAvatarStyle,
  chatThreads = [],
  activeChatThreadId,
  onSelectChatThread,
  onNewChatThread,
  onDeleteChatThread,
  onExpandChat,
  talkTracks = [],
  activeTalkTrackId,
  onSelectTalkTrack,
  onNewTalkTrack,
  onRenameTalkTrack,
  onDeleteTalkTrack,
  onReorderTalkTracks,
  onOpenCreateWorkspace,
  showReadOnlyWorkspaceBadge = false,
  isAdminWorkspaceAccess = false,
  onAdminWorkspaceSwitch,
  onWorkspaceSwitch,
  enabledTabs,
}: LeftNavProps) {
  const [showAccountMenu, setShowAccountMenu] = useState(false);
  const [showNewEntityMenu, setShowNewEntityMenu] = useState(false);
  const [isAccountMenuReady, setIsAccountMenuReady] = useState(false);
  const [accountMenuPosition, setAccountMenuPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [profileAccounts, setProfileAccounts] = useState<ProfileAccount[]>([]);

  const [isLoadingProfiles, setIsLoadingProfiles] = useState(false);
  const [showWorkspaceMenu, setShowWorkspaceMenu] = useState(false);
  const [isWorkspaceMenuReady, setIsWorkspaceMenuReady] = useState(false);
  const [workspaceMenuPosition, setWorkspaceMenuPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [workspaceVaults, setWorkspaceVaults] = useState<WorkspaceVault[]>([]);
  const [hasLoadedWorkspaceState, setHasLoadedWorkspaceState] = useState(false);
  const [lastKnownWorkspaceName, setLastKnownWorkspaceName] = useState<
    string | null
  >(() => {
    try {
      const stored = localStorage.getItem(LAST_WORKSPACE_NAME_STORAGE_KEY);
      const trimmed = String(stored ?? "").trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  });
  const [availableCloudVaults, setAvailableCloudVaults] = useState<
    CloudVaultInfo[]
  >([]);
  const [workspacePermissionsByVaultId, setWorkspacePermissionsByVaultId] =
    useState<Record<string, string>>({});
  const [workspacePermissionsByName, setWorkspacePermissionsByName] = useState<
    Record<string, string>
  >({});
  const [activeWorkspaceVaultId, setActiveWorkspaceVaultId] = useState<
    string | null
  >(null);
  const [isSwitchingWorkspace, setIsSwitchingWorkspace] = useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  // Background refreshes can briefly supply empty or partial track lists.
  // Keep Talk Tracks expansion and Show more controlled by user actions.
  const [talkTracksExpanded, setTalkTracksExpanded] = useState(false);
  const [showAllChatThreads, setShowAllChatThreads] = useState(false);
  const [showAllTalkTracks, setShowAllTalkTracks] = useState(false);
  const [editingTrackId, setEditingTrackId] = useState<number | string | null>(
    null,
  );
  const [editingTrackTitle, setEditingTrackTitle] = useState("");
  const [draggedTrackId, setDraggedTrackId] = useState<number | string | null>(
    null,
  );
  const [dragOverTrackId, setDragOverTrackId] = useState<
    number | string | null
  >(null);
  const [dragPosition, setDragPosition] = useState<"above" | "below" | null>(
    null,
  );
  const editInputRef = useRef<HTMLInputElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountMenuDropdownRef = useRef<HTMLDivElement>(null);
  const newEntityMenuRef = useRef<HTMLDivElement>(null);
  const newEntityButtonRef = useRef<HTMLButtonElement>(null);
  const workspaceFieldRef = useRef<HTMLDivElement>(null);
  const workspaceDropdownRef = useRef<HTMLDivElement>(null);
  const selectedWorkspaceOptionRef = useRef<HTMLButtonElement | null>(null);
  const workspaces = workspaceVaults;

  const currentWorkspace =
    workspaces.find((vault) => vault.id === activeWorkspaceVaultId) ??
    workspaces[0];
  const workspaceDisplayName =
    currentWorkspace?.name ??
    (!hasLoadedWorkspaceState
      ? (lastKnownWorkspaceName ?? "Workspace")
      : "No workspace");
  const currentWorkspaceDomain = currentWorkspace?.creator_domain ?? null;

  useEffect(() => {
    const nextName = String(currentWorkspace?.name ?? "").trim();
    if (!nextName) return;
    setLastKnownWorkspaceName(nextName);
    try {
      localStorage.setItem(LAST_WORKSPACE_NAME_STORAGE_KEY, nextName);
    } catch {
      // ignore
    }
  }, [currentWorkspace?.name]);

  const hasWorkspaceSettingsPermission = useCallback(
    (permission?: string | null) => {
      if (!permission) return false;
      const normalizedPermission = permission.trim().toLowerCase();
      return (
        normalizedPermission === "owner" ||
        normalizedPermission === "admin" ||
        normalizedPermission === "write"
      );
    },
    [],
  );

  const canAccessWorkspaceSettings = useMemo(() => {
    if (isSuperAdmin) return true;
    if (!currentWorkspace) return false;

    const permission = workspacePermissionsByVaultId[currentWorkspace.id];
    if (permission) return hasWorkspaceSettingsPermission(permission);

    const namePermission =
      workspacePermissionsByName[currentWorkspace.name.trim().toLowerCase()];
    if (namePermission) return hasWorkspaceSettingsPermission(namePermission);

    return false;
  }, [
    currentWorkspace,
    hasWorkspaceSettingsPermission,
    isSuperAdmin,
    workspacePermissionsByName,
    workspacePermissionsByVaultId,
  ]);
  // Track thread titles for animation when they change from placeholder
  const [animatingThreadIds, setAnimatingThreadIds] = useState<Set<number>>(
    new Set(),
  );
  const prevThreadTitlesRef = useRef<Map<number, string>>(new Map());

  // Detect title changes for animation
  useEffect(() => {
    const newAnimating = new Set<number>();
    chatThreads.forEach((thread) => {
      const prevTitle = prevThreadTitlesRef.current.get(thread.id);
      // Animate if title changed from "New conversation" to something else
      if (
        prevTitle === "New conversation" &&
        thread.title !== "New conversation"
      ) {
        newAnimating.add(thread.id);
        // Remove animation class after animation completes
        setTimeout(() => {
          setAnimatingThreadIds((prev) => {
            const next = new Set(prev);
            next.delete(thread.id);
            return next;
          });
        }, 600);
      }
      prevThreadTitlesRef.current.set(thread.id, thread.title);
    });
    if (newAnimating.size > 0) {
      setAnimatingThreadIds((prev) => new Set([...prev, ...newAnimating]));
    }
  }, [chatThreads]);

  // Focus edit input when editing a track
  useEffect(() => {
    if (editingTrackId !== null && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingTrackId]);

  useEffect(() => {
    if (chatThreads.length === 0) {
      setChatExpanded(false);
    }
    if (chatThreads.length <= NAV_DROPDOWN_VISIBLE_ITEMS) {
      setShowAllChatThreads(false);
    }
  }, [chatThreads.length]);

  // Close menu on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const targetNode = e.target as Node;
      const clickedInsideAccountMenu =
        accountMenuRef.current?.contains(targetNode) ?? false;
      const clickedInsideAccountDropdown =
        accountMenuDropdownRef.current?.contains(targetNode) ?? false;
      const clickedInsideWorkspaceTrigger =
        workspaceFieldRef.current?.contains(targetNode) ?? false;
      const clickedInsideWorkspaceMenu =
        workspaceDropdownRef.current?.contains(targetNode) ?? false;

      if (
        !clickedInsideAccountMenu &&
        !clickedInsideAccountDropdown &&
        !clickedInsideWorkspaceTrigger &&
        !clickedInsideWorkspaceMenu
      ) {
        setShowAccountMenu(false);
        setIsAccountMenuReady(false);
        setAccountMenuPosition(null);
        setShowWorkspaceMenu(false);
      }
    };
    if (showAccountMenu || showWorkspaceMenu) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showAccountMenu, showWorkspaceMenu]);

  useEffect(() => {
    if (!showNewEntityMenu) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!newEntityMenuRef.current?.contains(event.target as Node)) {
        setShowNewEntityMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setShowNewEntityMenu(false);
      newEntityButtonRef.current?.focus();
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showNewEntityMenu]);

  const updateAccountMenuPosition = useCallback(() => {
    const trigger = accountMenuRef.current?.querySelector(
      ".leftnav-avatar-btn",
    ) as HTMLElement | null;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const dropdown = accountMenuDropdownRef.current;
    const dropdownWidth = dropdown?.offsetWidth ?? 224;
    const dropdownHeight = dropdown?.offsetHeight ?? 320;
    const viewportPadding = 8;
    const gap = 8;

    const desiredLeft = rect.right - dropdownWidth;
    let left = Math.min(
      Math.max(viewportPadding, desiredLeft),
      window.innerWidth - dropdownWidth - viewportPadding,
    );
    left = Math.max(viewportPadding, left);

    const preferredTop = rect.top - dropdownHeight - gap;
    const fallbackTop = rect.bottom + gap;
    let top =
      preferredTop >= viewportPadding
        ? preferredTop
        : Math.min(
            fallbackTop,
            window.innerHeight - dropdownHeight - viewportPadding,
          );
    top = Math.max(viewportPadding, top);

    setAccountMenuPosition({ top, left });
  }, []);

  const openAccountMenu = useCallback(() => {
    setIsAccountMenuReady(false);
    updateAccountMenuPosition();
    setShowWorkspaceMenu(false);
    setShowAccountMenu(true);
  }, [updateAccountMenuPosition]);

  const closeAccountMenu = useCallback(() => {
    setShowAccountMenu(false);
    setIsAccountMenuReady(false);
    setAccountMenuPosition(null);
  }, []);

  useEffect(() => {
    if (!showAccountMenu) {
      setIsAccountMenuReady(false);
      setAccountMenuPosition(null);
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      updateAccountMenuPosition();
      setIsAccountMenuReady(true);
    });
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => updateAccountMenuPosition())
        : null;
    if (resizeObserver && accountMenuDropdownRef.current) {
      resizeObserver.observe(accountMenuDropdownRef.current);
    }

    const handleViewportChange = () => updateAccountMenuPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);

    return () => {
      window.cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [showAccountMenu, updateAccountMenuPosition]);

  const updateWorkspaceMenuPosition = useCallback(() => {
    const field = workspaceFieldRef.current;
    if (!field) return;

    const rect = field.getBoundingClientRect();
    const dropdown = workspaceDropdownRef.current;
    const dropdownWidth = dropdown?.offsetWidth ?? 228;
    const dropdownHeight = dropdown?.offsetHeight;
    const viewportPadding = 8;

    let left = rect.left;
    if (left + dropdownWidth > window.innerWidth - viewportPadding) {
      left = window.innerWidth - dropdownWidth - viewportPadding;
    }
    left = Math.max(viewportPadding, left);

    let top = rect.bottom + 4;
    if (
      dropdownHeight &&
      top + dropdownHeight > window.innerHeight - viewportPadding
    ) {
      top = rect.top - dropdownHeight - 4;
    }
    top = Math.max(viewportPadding, top);

    setWorkspaceMenuPosition({
      top,
      left,
    });
  }, []);

  const openWorkspaceMenu = useCallback(() => {
    setIsWorkspaceMenuReady(false);
    updateWorkspaceMenuPosition();
    setShowWorkspaceMenu(true);
  }, [updateWorkspaceMenuPosition]);

  const closeWorkspaceMenu = useCallback(() => {
    setShowWorkspaceMenu(false);
    setIsWorkspaceMenuReady(false);
  }, []);

  useEffect(() => {
    if (!hidden) return;
    closeAccountMenu();
    closeWorkspaceMenu();
    setShowNewEntityMenu(false);
  }, [hidden, closeAccountMenu, closeWorkspaceMenu]);

  useEffect(() => {
    if (isAdminWorkspaceAccess) {
      closeWorkspaceMenu();
    }
  }, [closeWorkspaceMenu, isAdminWorkspaceAccess]);

  useEffect(() => {
    if (!showWorkspaceMenu) {
      setIsWorkspaceMenuReady(false);
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      updateWorkspaceMenuPosition();
      setIsWorkspaceMenuReady(true);
    });

    const handleViewportChange = () => updateWorkspaceMenuPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [showWorkspaceMenu, updateWorkspaceMenuPosition]);

  const loadWorkspaceState = useCallback(async () => {
    if (!isAuthenticated) {
      setWorkspaceVaults([]);
      setAvailableCloudVaults([]);
      setWorkspacePermissionsByVaultId({});
      setWorkspacePermissionsByName({});
      setActiveWorkspaceVaultId(null);
      // Auth/profile hydration can briefly report unauthenticated on warm-start.
      // Keep the selector in loading mode so it doesn't flash "No workspace".
      setHasLoadedWorkspaceState(false);
      return;
    }

    setHasLoadedWorkspaceState(false);

    try {
      const [vaults, workspaceConfig] = await Promise.all([
        invoke<WorkspaceVault[]>("list_vaults"),
        invoke<WorkspaceConfig>("get_workspace_config"),
      ]);

      const desiredActiveVaultId =
        workspaceConfig.active_vaults[0]?.vault_id ?? null;

      const uniqueById = new Map<string, WorkspaceVault>();
      vaults.forEach((vault) => {
        uniqueById.set(vault.id, vault);
      });

      let uniqueVaults = Array.from(uniqueById.values());

      let cloudOwnerDomainByVaultId = new Map<string, string>();
      let permissionsByVaultId: Record<string, string> = {};
      let permissionsByName: Record<string, string> = {};
      let allowedCloudVaultIds: Set<string> | null = null;
      try {
        const cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");

        // If the authenticated user has no cloud vaults, do NOT fall back to machine-local vaults.
        // Show no workspaces so the app can prompt for setup.
        // Exception: if a local vault is already set as the desired active vault (e.g. just created,
        // not yet propagated to the cloud API), keep showing it to avoid a "No workspace" flash.
        if (Array.isArray(cloudVaults) && cloudVaults.length === 0) {
          const desiredLocalVault = desiredActiveVaultId
            ? uniqueById.get(desiredActiveVaultId)
            : undefined;
          const routeWorkspaceSlug = readRouteWorkspaceSlug();
          const routedLocalVault = routeWorkspaceSlug
            ? uniqueVaults.find((vault) => {
                if (vault.id === routeWorkspaceSlug) return true;
                const vaultSlug = (vault.slug ?? "").trim().toLowerCase();
                if (vaultSlug && vaultSlug === routeWorkspaceSlug) return true;
                return toWorkspaceNameSlug(vault.name) === routeWorkspaceSlug;
              })
            : undefined;
          const fallbackLocalVault = desiredLocalVault ?? routedLocalVault;

          if (fallbackLocalVault) {
            setWorkspacePermissionsByVaultId({});
            setWorkspacePermissionsByName({});
            setAvailableCloudVaults([]);
            setWorkspaceVaults([fallbackLocalVault]);
            setActiveWorkspaceVaultId(fallbackLocalVault.id);
          } else if (desiredActiveVaultId) {
            const desiredVault = await invoke<WorkspaceVault>("get_vault", {
              vaultId: desiredActiveVaultId,
            }).catch(() => null);

            if (desiredVault) {
              setWorkspacePermissionsByVaultId({});
              setWorkspacePermissionsByName({});
              setAvailableCloudVaults([]);
              setWorkspaceVaults([desiredVault]);
              setActiveWorkspaceVaultId(desiredVault.id);
              return;
            }

            setWorkspacePermissionsByVaultId({});
            setWorkspacePermissionsByName({});
            setWorkspaceVaults([]);
            setAvailableCloudVaults([]);
            setActiveWorkspaceVaultId(null);
          } else {
            setWorkspacePermissionsByVaultId({});
            setWorkspacePermissionsByName({});
            setWorkspaceVaults([]);
            setAvailableCloudVaults([]);
            setActiveWorkspaceVaultId(null);
          }
          return;
        }

        // IMPORTANT: `list_vaults` is machine-local and may contain vaults imported
        // by other profiles. Filter by cloud visibility to prevent cross-account bleed.
        // If cloud vault list is empty, fall back to showing local vaults.
        if (Array.isArray(cloudVaults) && cloudVaults.length > 0) {
          allowedCloudVaultIds = new Set(cloudVaults.map((v) => v.vault_id));
          uniqueVaults = uniqueVaults.filter((vault) =>
            allowedCloudVaultIds!.has(vault.id),
          );

          // Surface cloud-accessible workspaces that aren't imported locally yet.
          const localIds = new Set(uniqueVaults.map((v) => v.id));
          setAvailableCloudVaults(
            cloudVaults.filter((v) => !localIds.has(v.vault_id)),
          );

          // If the backend has switched to a newly created vault, it may not show up in the
          // cloud vault list immediately (eventual consistency / register latency). Keep the
          // desired active vault visible so we don't revert the selection.
          if (
            desiredActiveVaultId &&
            !allowedCloudVaultIds.has(desiredActiveVaultId)
          ) {
            let desiredLocalVault = uniqueById.get(desiredActiveVaultId);
            if (!desiredLocalVault) {
              // list_vaults may lag too; fetch the vault record directly so we
              // never show "No workspace" for a vault the user just created.
              const fetchedVault = await invoke<WorkspaceVault>("get_vault", {
                vaultId: desiredActiveVaultId,
              }).catch(() => null);
              if (fetchedVault) {
                desiredLocalVault = fetchedVault;
                uniqueById.set(fetchedVault.id, fetchedVault);
              }
            }
            if (desiredLocalVault) {
              uniqueVaults = [
                desiredLocalVault,
                ...uniqueVaults.filter((v) => v.id !== desiredActiveVaultId),
              ];
            }
          }
        }

        permissionsByVaultId = cloudVaults.reduce<Record<string, string>>(
          (acc, vault) => {
            acc[vault.vault_id] = vault.permission;
            return acc;
          },
          {},
        );
        permissionsByName = cloudVaults.reduce<Record<string, string>>(
          (acc, vault) => {
            const normalizedName = (vault.name ?? "").trim().toLowerCase();
            if (!normalizedName) return acc;
            const existing = acc[normalizedName];
            if (!existing || hasWorkspaceSettingsPermission(vault.permission)) {
              acc[normalizedName] = vault.permission;
            }
            return acc;
          },
          {},
        );
        cloudOwnerDomainByVaultId = new Map(
          cloudVaults
            .map(
              (vault) =>
                [
                  vault.vault_id,
                  extractDomainFromEmail(vault.owner_email),
                ] as const,
            )
            .filter((entry): entry is [string, string] => Boolean(entry[1])),
        );
      } catch (cloudVaultError) {
        console.warn(
          "Failed to load cloud vault owners for creator-domain backfill:",
          cloudVaultError,
        );
        setAvailableCloudVaults([]);
      }

      setWorkspacePermissionsByVaultId(permissionsByVaultId);
      setWorkspacePermissionsByName(permissionsByName);

      const creatorDomainNeedsRefreshVaults = uniqueVaults.filter((vault) => {
        if (!vault.org_id) return false;
        const current = (vault.creator_domain || "").toLowerCase();
        const cloudOwnerDomain = cloudOwnerDomainByVaultId
          .get(vault.id)
          ?.toLowerCase();
        if (cloudOwnerDomain && current !== cloudOwnerDomain) {
          return true;
        }
        return (
          !vault.creator_domain || isPersonalEmailDomain(vault.creator_domain)
        );
      });

      if (creatorDomainNeedsRefreshVaults.length > 0) {
        let didBackfillCreatorDomain = false;

        for (const vault of creatorDomainNeedsRefreshVaults) {
          try {
            const orgId = vault.org_id;
            if (!orgId) continue;

            let preferredDomain =
              cloudOwnerDomainByVaultId.get(vault.id) ?? null;
            if (!preferredDomain) {
              const users = await invoke<OrgUser[]>("get_org_users", { orgId });
              preferredDomain = pickWorkspaceCreatorDomain(users);
            }
            if (!preferredDomain) continue;
            if (
              (vault.creator_domain || "").toLowerCase() ===
              preferredDomain.toLowerCase()
            ) {
              continue;
            }

            await invoke("update_vault", {
              vaultId: vault.id,
              updates: {
                creator_domain: preferredDomain,
              },
            });

            didBackfillCreatorDomain = true;
          } catch (backfillError) {
            console.warn(
              "Failed to backfill workspace creator domain:",
              backfillError,
            );
          }
        }

        if (didBackfillCreatorDomain) {
          const refreshedVaults = await invoke<WorkspaceVault[]>("list_vaults");
          const refreshedUniqueById = new Map<string, WorkspaceVault>();
          refreshedVaults.forEach((vault) => {
            refreshedUniqueById.set(vault.id, vault);
          });
          uniqueVaults = Array.from(refreshedUniqueById.values());
        }
      }

      setWorkspaceVaults(uniqueVaults);

      const desiredIsAllowed = desiredActiveVaultId
        ? uniqueVaults.some((vault) => vault.id === desiredActiveVaultId)
        : false;

      const nextActiveVaultId =
        (desiredIsAllowed ? desiredActiveVaultId : null) ??
        uniqueVaults[0]?.id ??
        null;

      setActiveWorkspaceVaultId(nextActiveVaultId);

      // If the stored active vault isn't accessible for this account, fix it immediately.
      if (
        desiredActiveVaultId &&
        nextActiveVaultId &&
        desiredActiveVaultId !== nextActiveVaultId
      ) {
        try {
          await invoke("set_active_vaults", {
            activeVaults: [
              {
                vault_id: nextActiveVaultId,
                enabled_for_chat: true,
                enabled_for_recommendations: true,
                priority: 1,
              },
            ],
          });
        } catch (setActiveError) {
          console.warn(
            "Failed to correct active vault after account switch:",
            setActiveError,
          );
        }
      }
    } catch (error) {
      console.error("Failed to load workspace state:", error);
    } finally {
      setHasLoadedWorkspaceState(true);
    }
  }, [hasWorkspaceSettingsPermission, isAuthenticated]);

  const handleAddCloudWorkspace = useCallback(
    async (vaultId: string) => {
      if (!vaultId || isSwitchingWorkspace) return;
      try {
        setIsSwitchingWorkspace(true);
        await withTimeout(
          invoke<WorkspaceVault>("import_cloud_vault", { vaultId }),
          WORKSPACE_IMPORT_TIMEOUT_MS,
          "Workspace import",
        );
        toastSuccess("Workspace added to this device");
        closeWorkspaceMenu();
        void loadWorkspaceState();
      } catch (error) {
        console.error("Failed to import cloud workspace:", error);
        const message = String(error ?? "").toLowerCase();
        if (message.includes("timed out")) {
          toastError("Adding workspace is taking too long. Please try again.");
        } else {
          toastError("Failed to add workspace");
        }
      } finally {
        setIsSwitchingWorkspace(false);
      }
    },
    [closeWorkspaceMenu, isSwitchingWorkspace, loadWorkspaceState],
  );

  useEffect(() => {
    if (!showAccountMenu || !isAuthenticated) return;
    if (!currentWorkspace) return;
    const hasVaultPermission = Boolean(
      workspacePermissionsByVaultId[currentWorkspace.id],
    );
    const hasNamePermission = Boolean(
      workspacePermissionsByName[currentWorkspace.name.trim().toLowerCase()],
    );
    if (hasVaultPermission || hasNamePermission) return;

    invoke<CloudVaultInfo[]>("list_cloud_vaults")
      .then((cloudVaults) => {
        const permissionsByVaultId = cloudVaults.reduce<Record<string, string>>(
          (acc, vault) => {
            acc[vault.vault_id] = vault.permission;
            return acc;
          },
          {},
        );
        const permissionsByName = cloudVaults.reduce<Record<string, string>>(
          (acc, vault) => {
            const normalizedName = (vault.name ?? "").trim().toLowerCase();
            if (!normalizedName) return acc;
            const existing = acc[normalizedName];
            if (!existing || hasWorkspaceSettingsPermission(vault.permission)) {
              acc[normalizedName] = vault.permission;
            }
            return acc;
          },
          {},
        );
        setWorkspacePermissionsByVaultId((prev) => ({
          ...prev,
          ...permissionsByVaultId,
        }));
        setWorkspacePermissionsByName((prev) => ({
          ...prev,
          ...permissionsByName,
        }));
      })
      .catch((error) => {
        console.warn("Failed to refresh workspace permissions:", error);
      });
  }, [
    showAccountMenu,
    hasWorkspaceSettingsPermission,
    isAuthenticated,
    currentWorkspace,
    workspacePermissionsByName,
    workspacePermissionsByVaultId,
  ]);

  const loadProfileAccounts = useCallback(async () => {
    if (!isAuthenticated) {
      setProfileAccounts([]);
      return;
    }

    setIsLoadingProfiles(true);
    try {
      const accounts = await invoke<ProfileAccount[]>("list_profiles");
      setProfileAccounts(accounts);
    } catch (err) {
      console.error("Failed to load profile accounts:", err);
      setProfileAccounts([]);
    } finally {
      setIsLoadingProfiles(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!showAccountMenu) return;
    void loadProfileAccounts();
  }, [loadProfileAccounts, showAccountMenu]);

  useEffect(() => {
    const unsubscribers: Promise<() => void>[] = [];

    // Keep the switcher list fresh when auth state changes.
    unsubscribers.push(
      listen("oauth-success", () => {
        if (showAccountMenu) void loadProfileAccounts();
      }),
    );
    unsubscribers.push(
      listen("profile-switched", () => {
        if (showAccountMenu) void loadProfileAccounts();
      }),
    );
    unsubscribers.push(
      listen("oauth-signed-out", () => {
        if (showAccountMenu) void loadProfileAccounts();
      }),
    );

    return () => {
      unsubscribers.forEach((unsub) => {
        unsub.then((fn) => fn()).catch(() => {});
      });
    };
  }, [loadProfileAccounts, showAccountMenu]);

  // Load workspace vaults and active vault - refresh when user changes
  useEffect(() => {
    void loadWorkspaceState();
  }, [loadWorkspaceState, userEmail]);

  // Keep left-nav selector in sync if another part of the app switches workspace vaults
  useEffect(() => {
    if (!isAuthenticated) return;

    const unlistenWorkspaceChangedPromise = listen<{
      active_vault_id?: string | null;
    }>("workspace-vault-changed", (event) => {
      if (typeof event.payload?.active_vault_id !== "undefined") {
        setActiveWorkspaceVaultId(event.payload.active_vault_id ?? null);
      }
      void loadWorkspaceState();
    });

    const unlistenSyncDataChangedPromise = listen<{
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
      if (domains.includes("vaults") || domains.includes("workspace")) {
        void loadWorkspaceState();
      }
    });

    return () => {
      unlistenWorkspaceChangedPromise
        .then((unlisten) => unlisten())
        .catch(() => {});
      unlistenSyncDataChangedPromise
        .then((unlisten) => unlisten())
        .catch(() => {});
    };
  }, [isAuthenticated, loadWorkspaceState]);

  const handleWorkspaceSwitch = async (value: string) => {
    if (!value || isSwitchingWorkspace) return;

    try {
      setIsSwitchingWorkspace(true);
      closeWorkspaceMenu();
      setShowAccountMenu(false);

      const vaultId = value;
      if (vaultId === activeWorkspaceVaultId) return;
      const targetWorkspace = workspaces.find(
        (workspace) => workspace.id === vaultId,
      );
      const targetCloudVault = availableCloudVaults.find(
        (vault) => vault.vault_id === vaultId,
      );
      const targetSlug =
        targetWorkspace?.slug ??
        targetCloudVault?.slug ??
        (targetWorkspace?.name
          ? targetWorkspace.name.toLowerCase().trim().replace(/\s+/g, "-")
          : null);

      if (isAdminWorkspaceAccess && onAdminWorkspaceSwitch) {
        await onAdminWorkspaceSwitch({
          vaultId,
          vaultSlug: targetSlug,
          vaultName: targetWorkspace?.name ?? null,
        });
        return;
      }

      emitWorkspaceSwitchTransition({
        phase: "start",
        vaultId,
        vaultName: targetWorkspace?.name ?? null,
        previousVaultId: activeWorkspaceVaultId,
      });

      // Prime a small first page directly from local SQLite before revealing
      // the destination. The exact query key lets the meetings view paint real
      // rows on its first frame while later pages and cloud reconciliation stay
      // incremental and non-blocking.
      const sessionPreferences = readSessionListQueryPreferences();
      try {
        const initialSessionsPage = await invoke<SessionPageResult>(
          "get_sessions_page",
          {
            vaultId,
            includeShared: sessionPreferences.includeShared,
            limit: WORKSPACE_SWITCH_INITIAL_SESSION_COUNT,
            offset: 0,
            searchQuery: sessionPreferences.searchQuery || null,
            accountId: null,
            filterOption: sessionPreferences.filterOption,
            timeFilter: sessionPreferences.timeFilter,
            sortOption: sessionPreferences.sortOption,
          },
        );
        queryClient.setQueryData(
          buildSessionsPagedQueryKey({
            activeVaultId: vaultId,
            accountId: null,
            ...sessionPreferences,
          }),
          {
            pages: [initialSessionsPage],
            pageParams: [0],
          },
        );
      } catch (error) {
        // A transient local read should not roll back a successfully committed
        // workspace switch. The mounted query will retry the same SQLite read.
        console.debug(
          "[workspace-switch] Initial meetings preload deferred:",
          error,
        );
      }

      await invoke("set_active_vaults", {
        activeVaults: [
          {
            vault_id: vaultId,
            enabled_for_chat: true,
            enabled_for_recommendations: true,
            priority: 1,
          },
        ],
      });
      queryClient.setQueryData<WorkspaceConfig>(queryKeys.workspaceConfig.all, {
        active_vaults: [
          {
            vault_id: vaultId,
            enabled_for_chat: true,
            enabled_for_recommendations: true,
            priority: 1,
          },
        ],
      });
      setActiveWorkspaceVaultId(vaultId);

      // Publish the destination only after the local vault switch commits.
      // This keeps a newly-mounted route from querying through the previous
      // workspace's still-active backend context.
      onWorkspaceSwitch?.({
        vaultId,
        vaultSlug: targetSlug,
        vaultName: targetWorkspace?.name ?? null,
      });

      await loadWorkspaceState();
    } catch (error) {
      console.error("Failed to switch workspace:", error);
      emitWorkspaceSwitchTransition({
        phase: "end",
        vaultId: value,
      });
    } finally {
      setIsSwitchingWorkspace(false);
    }
  };

  const handleOpenWorkspaceSettings = () => {
    setShowWorkspaceMenu(false);
    setShowAccountMenu(false);
    if (onOpenSettings) {
      onOpenSettings("workspace", { rememberSection: false });
      return;
    }
    onNavigate("settings");
  };

  const handleOpenWorkspaceMembers = () => {
    if (!canAccessWorkspaceSettings) {
      setShowWorkspaceMenu(false);
      setShowAccountMenu(false);
      return;
    }
    setShowWorkspaceMenu(false);
    setShowAccountMenu(false);
    if (onOpenSettings) {
      onOpenSettings("workspace", { rememberSection: false });
      return;
    }
    onNavigate("settings");
  };

  const handleOpenCreateWorkspace = () => {
    setShowWorkspaceMenu(false);
    setShowAccountMenu(false);
    onOpenCreateWorkspace?.();
  };

  const handleSignOut = async () => {
    try {
      await invoke("sign_out");
      setShowAccountMenu(false);
    } catch (err) {
      console.error("Failed to sign out:", err);
    }
  };

  const handleAddGoogleAccount = async () => {
    setShowAccountMenu(false);
    try {
      await invoke("authenticate_add_account");
    } catch (err) {
      console.error("Failed to start add-account auth:", err);
    }
  };

  const handleSwitchGoogleAccount = async (email: string) => {
    if (!email) return;
    if (userEmail && email.toLowerCase() === userEmail.toLowerCase()) {
      setShowAccountMenu(false);
      return;
    }

    setShowAccountMenu(false);
    try {
      enableManualSplashMode();
      showSplashScreen();
      queryClient.clear();
      await invoke("switch_active_profile", { email });
      window.location.assign("/");
    } catch (err) {
      console.error("Failed to switch active profile:", err);
      clearManualSplashMode();
      hideSplashScreen();
    }
  };

  const activeEmailLower = (userEmail ?? "").toLowerCase();
  const otherAccounts = useMemo(
    () =>
      profileAccounts.filter((account) => {
        const emailLower = (account.email ?? "").toLowerCase();
        const isActive =
          account.is_active ||
          (activeEmailLower && emailLower === activeEmailLower);
        return !isActive;
      }),
    [activeEmailLower, profileAccounts],
  );

  const availableNavItems: NavItem[] = [
    {
      id: "home",
      label: "Home",
      icon: <LuHouse size={16} />,
    },
    {
      id: "sessions",
      label: "Meetings",
      icon: <LuCalendarDays size={16} />,
      badge: sessionCount > 0 ? sessionCount : undefined,
    },
    {
      id: "prospects",
      label: "Prospects",
      icon: <LuRadar size={16} />,
    },
    {
      id: "accounts",
      label: "Accounts",
      icon: <AccountIcon width={16} height={16} />,
      badge: accountCount > 0 ? accountCount : undefined,
    },
    {
      id: "tasks",
      label: "Tasks",
      icon: <LuListTodo size={16} />,
    },
    {
      id: "sources",
      label: "Sources",
      icon: <LuLibrary size={16} />,
    },
    {
      id: "chat",
      label: "Research",
      icon: <LuTelescope size={16} />,
      expandable: true,
    },
    {
      id: "talk-tracks",
      label: "Talk Tracks",
      icon: <LuMessagesSquare size={16} />,
      expandable: true,
    },
    {
      id: "analytics",
      label: "Analytics",
      icon: <LuChartNoAxesCombined size={16} />,
    },
    {
      id: "placeholder",
      label: "Snake",
      icon: <LuGamepad2 size={16} />,
    },
  ];

  const availableNavItemsById = new Map(
    availableNavItems.map((item) => [item.id, item]),
  );
  const navItems: NavItem[] = (
    enabledTabs ?? [...DEFAULT_WORKSPACE_NAV_TAB_IDS]
  )
    .map((id) => availableNavItemsById.get(id))
    .filter((item): item is NavItem => Boolean(item));

  // Admin-only Analytics dashboard
  if (isSuperAdmin) {
    navItems.push({
      id: "admin",
      label: "Admin",
      icon: <LuCrown size={16} />,
    });
  }

  const hasHiddenChatThreads = chatThreads.length > NAV_DROPDOWN_VISIBLE_ITEMS;
  const hasChatDropdownItems = chatThreads.length > 0;
  const visibleChatThreads = showAllChatThreads
    ? chatThreads
    : chatThreads.slice(0, NAV_DROPDOWN_VISIBLE_ITEMS);
  const chatDropdownRowCount =
    visibleChatThreads.length + (hasHiddenChatThreads ? 1 : 0);
  const chatDropdownStyle = {
    "--nav-dropdown-open-height": `${chatDropdownRowCount > 0 ? chatDropdownRowCount * 30 + 6 : 0}px`,
  } as CSSProperties;

  const hasHiddenTalkTracks = talkTracks.length > NAV_DROPDOWN_VISIBLE_ITEMS;
  const hasTalkTrackDropdownItems = talkTracks.length > 0;
  const visibleTalkTracks = showAllTalkTracks
    ? talkTracks
    : talkTracks.slice(0, NAV_DROPDOWN_VISIBLE_ITEMS);
  const talkTracksDropdownRowCount =
    Math.max(1, visibleTalkTracks.length) + (hasHiddenTalkTracks ? 1 : 0);
  const talkTracksDropdownStyle = {
    "--nav-dropdown-open-height": `${talkTracksDropdownRowCount > 0 ? talkTracksDropdownRowCount * 30 + 6 : 0}px`,
  } as CSSProperties;

  return (
    <>
      <nav
        id={id}
        className="left-nav"
        aria-label="Main navigation"
        aria-hidden={hidden}
        {...(hidden ? { inert: "" } : {})}
      >
        {/* Header Actions */}
        <div className="left-nav-header">
          <div className="left-nav-header-main">
            <div
              className={`leftnav-menu-workspace-field leftnav-menu-workspace-field--nav ${showWorkspaceMenu ? "is-open" : ""}`}
              ref={workspaceFieldRef}
            >
              <button
                id="left-nav-workspace-select"
                className="leftnav-menu-workspace-trigger leftnav-menu-workspace-trigger--nav"
                onClick={() => {
                  if (showWorkspaceMenu) {
                    closeWorkspaceMenu();
                  } else {
                    openWorkspaceMenu();
                  }
                }}
                disabled={
                  isSwitchingWorkspace ||
                  (isAdminWorkspaceAccess && !onAdminWorkspaceSwitch)
                }
                aria-label="Select workspace"
              >
                <span
                  className="leftnav-menu-workspace-icon"
                  aria-hidden="true"
                >
                  {currentWorkspace ? (
                    <span
                      className="leftnav-menu-workspace-logo"
                      onLoadCapture={(event) => {
                        if (isDesktop() && event.target instanceof HTMLImageElement) {
                          alignWorkspaceLogo(event.target);
                        }
                      }}
                    >
                      <OrganizationLogo
                        name={currentWorkspace.name}
                        domain={currentWorkspaceDomain}
                        logoUrl={currentWorkspace.logo_url}
                        logoVersion={`${currentWorkspace.updated_at ?? ""}-${currentWorkspace.logo_url ?? ""}`}
                      />
                    </span>
                  ) : (
                    <LuBuilding2 size={14} />
                  )}
                </span>
                <span className="leftnav-menu-workspace-trigger-name">
                  {workspaceDisplayName}
                </span>
                <span
                  className="leftnav-menu-workspace-chevron"
                  aria-hidden="true"
                >
                  <LuChevronRight size={12} />
                </span>
              </button>
            </div>
            <div className="nav-header-actions">
              <ShortcutChip label="Search" shortcut="⌘K" position="bottom">
                <HeaderActionButton
                  className="nav-search-btn"
                  label="Search"
                  icon={<LuSearch />}
                  appearance="ghost"
                  onClick={onOpenSearch}
                  tooltip={null}
                />
              </ShortcutChip>
              <div className="nav-new-entity" ref={newEntityMenuRef}>
                <HeaderActionButton
                  ref={newEntityButtonRef}
                  className="nav-new-entity-btn"
                  label="Create new"
                  icon={<LuPlus />}
                  selected={showNewEntityMenu}
                  aria-haspopup="menu"
                  aria-expanded={showNewEntityMenu}
                  onClick={() => setShowNewEntityMenu((isOpen) => !isOpen)}
                />
                {showNewEntityMenu && (
                  <div className="nav-new-entity-menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowNewEntityMenu(false);
                        onNewSession?.();
                      }}
                    >
                      <LuCalendarDays aria-hidden="true" />
                      <span>New Meeting</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowNewEntityMenu(false);
                        onNewAccount?.();
                      }}
                    >
                      <AccountIcon />
                      <span>New Account</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowNewEntityMenu(false);
                        onNewTask?.();
                      }}
                    >
                      <LuListTodo aria-hidden="true" />
                      <span>New Task</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Navigation Items */}
        <div className="left-nav-items">
          {navItems.map((item) => (
            <div key={item.id} className="nav-item-group">
              {item.expandable && item.id === "chat" ? (
                // Expandable Doc Chat section
                <>
                  <div
                    className={`nav-item nav-item-expandable ${activeSection === item.id ? "active" : ""} ${!hasChatDropdownItems ? "is-empty" : ""}`}
                    data-nav-id={item.id}
                  >
                    <button
                      type="button"
                      className="nav-item-expandable-trigger"
                      onClick={() => {
                        onNavigate(item.id);
                        if (!hasChatDropdownItems) {
                          setChatExpanded(false);
                          return;
                        }
                        const willExpand = !chatExpanded;
                        setChatExpanded(willExpand);
                        if (willExpand) {
                          onExpandChat?.();
                        }
                      }}
                      aria-expanded={chatExpanded && hasChatDropdownItems}
                    >
                      <span className="nav-item-icon">{item.icon}</span>
                      <span className="nav-item-label">{item.label}</span>
                      {hasChatDropdownItems && (
                        <span
                          className={`nav-item-expand-icon ${chatExpanded ? "expanded" : ""}`}
                          aria-hidden="true"
                        >
                          <LuChevronRight size={12} />
                        </span>
                      )}
                    </button>
                    <Tooltip content="New chat" position="right">
                      <button
                        type="button"
                        className="nav-item-new-action"
                        onClick={(e) => {
                          e.stopPropagation();
                          onNewChatThread?.();
                        }}
                        aria-label="New chat"
                      >
                        <LuSquarePen size={13} />
                      </button>
                    </Tooltip>
                  </div>
                  {/* Expanded thread list */}
                  <div
                    className={`nav-chat-threads ${chatExpanded && hasChatDropdownItems ? "is-expanded" : ""}`}
                    style={chatDropdownStyle}
                    aria-hidden={!chatExpanded || !hasChatDropdownItems}
                  >
                    {visibleChatThreads.map((thread) => (
                      <div
                        key={thread.id}
                        className={`nav-chat-thread ${activeChatThreadId === thread.id ? "active" : ""}`}
                      >
                        <button
                          className="nav-chat-thread-btn"
                          onClick={() => {
                            onSelectChatThread?.(thread.id);
                          }}
                          title={thread.title}
                        >
                          <span
                            className={`nav-chat-thread-title ${animatingThreadIds.has(thread.id) ? "title-updated" : ""}`}
                          >
                            {thread.title}
                          </span>
                        </button>
                        <button
                          className="nav-chat-thread-delete"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteChatThread?.(thread.id);
                          }}
                          aria-label="Delete thread"
                        >
                          <Tooltip content="Delete thread" position="right">
                            <span className="nav-item-icon" aria-hidden="true">
                              <LuTrash2 size={12} />
                            </span>
                          </Tooltip>
                        </button>
                      </div>
                    ))}
                    {hasHiddenChatThreads && (
                      <button
                        type="button"
                        className="nav-chat-show-more"
                        onClick={() =>
                          setShowAllChatThreads((current) => !current)
                        }
                      >
                        {showAllChatThreads ? "Show less" : "Show more"}
                      </button>
                    )}
                  </div>
                </>
              ) : item.expandable && item.id === "talk-tracks" ? (
                // Expandable Talk Tracks section
                <>
                  <div
                    className={`nav-item nav-item-expandable ${activeSection === item.id ? "active" : ""} ${!hasTalkTrackDropdownItems ? "is-empty" : ""}`}
                    data-nav-id={item.id}
                  >
                    <button
                      type="button"
                      className="nav-item-expandable-trigger"
                      onClick={() => {
                        if (!hasTalkTrackDropdownItems && !talkTracksExpanded) {
                          setTalkTracksExpanded(false);
                          onNavigate(item.id);
                          return;
                        }
                        setTalkTracksExpanded((expanded) => !expanded);
                      }}
                      aria-expanded={talkTracksExpanded}
                    >
                      <span className="nav-item-icon">{item.icon}</span>
                      <span className="nav-item-label">{item.label}</span>
                      {(hasTalkTrackDropdownItems || talkTracksExpanded) && (
                        <span
                          className={`nav-item-expand-icon ${talkTracksExpanded ? "expanded" : ""}`}
                          aria-hidden="true"
                        >
                          <LuChevronRight size={12} />
                        </span>
                      )}
                    </button>
                    <Tooltip content="New talk track" position="right">
                      <button
                        type="button"
                        className="nav-item-new-action"
                        onClick={async (e) => {
                          e.stopPropagation();
                          await onNewTalkTrack?.();
                        }}
                        aria-label="New talk track"
                      >
                        <LuSquarePen size={13} />
                      </button>
                    </Tooltip>
                  </div>
                  {/* Expanded talk tracks list */}
                  <div
                    className={`nav-chat-threads ${talkTracksExpanded ? "is-expanded" : ""}`}
                    style={talkTracksDropdownStyle}
                    aria-hidden={!talkTracksExpanded}
                  >
                    {!hasTalkTrackDropdownItems && (
                      <span className="nav-chat-thread">No talk tracks</span>
                    )}
                    {visibleTalkTracks.map((track, index) => (
                      <div
                        key={track.id}
                        className={`nav-chat-thread ${normalizeId(activeTalkTrackId) === normalizeId(track.id) ? "active" : ""} ${draggedTrackId === track.id ? "dragging" : ""} ${dragOverTrackId === track.id ? (dragPosition === "above" ? "drag-over-above" : "drag-over-below") : ""}`}
                        draggable={editingTrackId !== track.id}
                        onDragStart={(e) => {
                          setDraggedTrackId(track.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData(
                            "text/plain",
                            String(track.id),
                          );
                        }}
                        onDragEnd={() => {
                          setDraggedTrackId(null);
                          setDragOverTrackId(null);
                          setDragPosition(null);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          if (
                            draggedTrackId !== null &&
                            draggedTrackId !== track.id
                          ) {
                            const rect =
                              e.currentTarget.getBoundingClientRect();
                            const midY = rect.top + rect.height / 2;
                            const position =
                              e.clientY < midY ? "above" : "below";
                            setDragOverTrackId(track.id);
                            setDragPosition(position);
                          }
                        }}
                        onDragLeave={() => {
                          setDragOverTrackId(null);
                          setDragPosition(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (
                            draggedTrackId !== null &&
                            draggedTrackId !== track.id
                          ) {
                            // Reorder: move dragged item to this position
                            const newOrder = [...talkTracks];
                            const draggedIndex = newOrder.findIndex(
                              (t) => t.id === draggedTrackId,
                            );
                            let targetIndex = index;
                            // Adjust target index based on drop position
                            if (dragPosition === "below") {
                              targetIndex =
                                draggedIndex < index ? index : index + 1;
                            } else {
                              targetIndex =
                                draggedIndex < index ? index - 1 : index;
                            }
                            if (
                              draggedIndex !== -1 &&
                              targetIndex !== draggedIndex
                            ) {
                              const [removed] = newOrder.splice(
                                draggedIndex,
                                1,
                              );
                              newOrder.splice(targetIndex, 0, removed);
                              onReorderTalkTracks?.(newOrder.map((t) => t.id));
                            }
                          }
                          setDraggedTrackId(null);
                          setDragOverTrackId(null);
                          setDragPosition(null);
                        }}
                      >
                        {editingTrackId === track.id ? (
                          <input
                            ref={editInputRef}
                            type="text"
                            className="nav-chat-thread-edit-input"
                            value={editingTrackTitle}
                            onChange={(e) =>
                              setEditingTrackTitle(e.target.value)
                            }
                            onBlur={() => {
                              if (
                                editingTrackTitle.trim() &&
                                editingTrackTitle !== track.title
                              ) {
                                onRenameTalkTrack?.(
                                  track.id,
                                  editingTrackTitle.trim(),
                                );
                              }
                              setEditingTrackId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                if (
                                  editingTrackTitle.trim() &&
                                  editingTrackTitle !== track.title
                                ) {
                                  onRenameTalkTrack?.(
                                    track.id,
                                    editingTrackTitle.trim(),
                                  );
                                }
                                setEditingTrackId(null);
                              } else if (e.key === "Escape") {
                                setEditingTrackId(null);
                              }
                            }}
                          />
                        ) : (
                          <>
                            <button
                              className="nav-chat-thread-btn"
                              onClick={() => {
                                onSelectTalkTrack?.(track.id);
                              }}
                              title={track.title}
                            >
                              <span className="nav-chat-thread-title">
                                {track.title}
                              </span>
                            </button>
                            <button
                              className="nav-chat-thread-rename"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingTrackId(track.id);
                                setEditingTrackTitle(track.title);
                              }}
                              aria-label="Rename talk track"
                            >
                              <Tooltip content="Rename" position="right">
                                <span
                                  className="nav-item-icon"
                                  aria-hidden="true"
                                >
                                  <LuPencil size={12} />
                                </span>
                              </Tooltip>
                            </button>
                            <button
                              className="nav-chat-thread-delete"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteTalkTrack?.(track.id);
                              }}
                              aria-label="Delete talk track"
                            >
                              <Tooltip content="Delete" position="right">
                                <span
                                  className="nav-item-icon"
                                  aria-hidden="true"
                                >
                                  <LuTrash2 size={12} />
                                </span>
                              </Tooltip>
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                    {hasHiddenTalkTracks && (
                      <button
                        type="button"
                        className="nav-chat-show-more"
                        onClick={() =>
                          setShowAllTalkTracks((current) => !current)
                        }
                      >
                        {showAllTalkTracks ? "Show less" : "Show more"}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                // Regular nav item
                <NavigationItem id={item.id} label={item.label} icon={item.icon} badge={item.badge} active={activeSection === item.id} onClick={() => onNavigate(item.id)} />
              )}
            </div>
          ))}
        </div>

        {/* Bottom Section */}
        <div className="left-nav-footer">
          {isDesktop() && updateStatus ? (
            <AppUpdateCard
              status={updateStatus}
              updateInfo={updateInfo}
              progress={updateProgress}
              isPreview={isUpdatePreview}
              onInstallUpdate={onInstallUpdate}
            />
          ) : null}

          <div className="left-nav-footer-row">
            <ShortcutChip label="Open settings" shortcut="⌘," position="top">
              <button
                className={`nav-item nav-settings-btn ${activeSection === "settings" ? "active" : ""}`}
                onClick={() =>
                  onOpenSettings ? onOpenSettings() : onNavigate("settings")
                }
                data-nav-id="settings"
              >
                <span className="nav-item-icon">
                  <LuSettings size={16} />
                </span>
                <span className="nav-item-label">Settings</span>
              </button>
            </ShortcutChip>

            {/* User Avatar */}
            {isAuthenticated && userName && (
              <div className="leftnav-user-section" ref={accountMenuRef}>
                <button
                  className="leftnav-avatar-btn"
                  onClick={() => {
                    if (showAccountMenu) {
                      closeAccountMenu();
                    } else {
                      openAccountMenu();
                    }
                  }}
                  aria-label="Open account menu"
                  aria-haspopup="menu"
                  aria-expanded={showAccountMenu}
                >
                  <Tooltip
                    content={"Open user menu"}
                    position="top"
                    disabled={showAccountMenu}
                  >
                    <span className="nav-item-icon" aria-hidden="true">
                      <UserAvatar
                        style={assigneeAvatarStyle}
                        seed={userEmail || userName || "user"}
                        size={28}
                        googlePhotoUrl={userPicture}
                        googlePhotoAlt={userName || ""}
                        className="leftnav-avatar leftnav-avatar-svg"
                      />
                    </span>
                  </Tooltip>
                </button>
              </div>
            )}
          </div>
        </div>

        {!hidden && showAccountMenu &&
          userName &&
          accountMenuPosition &&
          createPortal(
            <div
              className="leftnav-account-menu"
              role="menu"
              aria-label="Account menu"
              ref={accountMenuDropdownRef}
              style={{
                top: accountMenuPosition.top,
                left: accountMenuPosition.left,
                visibility: isAccountMenuReady ? "visible" : "hidden",
                pointerEvents: isAccountMenuReady ? "auto" : "none",
              }}
            >
              <AccountMenuContents userName={userName} userEmail={userEmail || ""} userPicture={userPicture} isSuperAdmin={isSuperAdmin} otherAccounts={otherAccounts} isLoadingProfiles={isLoadingProfiles} handleSwitchGoogleAccount={handleSwitchGoogleAccount} handleAddGoogleAccount={handleAddGoogleAccount} handleSignOut={handleSignOut} renderAvatar={(account,size)=><UserAvatar style={assigneeAvatarStyle} seed={account.email || account.name || "user"} size={size} googlePhotoUrl={account.picture} googlePhotoAlt={account.name} className={size===36 ? "leftnav-menu-avatar leftnav-menu-avatar-svg" : "leftnav-menu-switch-avatar leftnav-menu-avatar-svg"}/>}/>
            </div>,
            document.body,
          )}

        {!hidden && showWorkspaceMenu &&
          workspaceMenuPosition &&
          createPortal(
            <div
              className="leftnav-menu-workspace-dropdown"
              ref={workspaceDropdownRef}
              style={{
                position: "fixed",
                top: workspaceMenuPosition.top,
                left: workspaceMenuPosition.left,
                visibility: isWorkspaceMenuReady ? "visible" : "hidden",
                pointerEvents: isWorkspaceMenuReady ? "auto" : "none",
              }}
            >
              <div className="leftnav-menu-workspace-info">
                <span
                  className="leftnav-menu-workspace-info-logo"
                  aria-hidden="true"
                >
                  {currentWorkspace ? (
                    <OrganizationLogo
                      name={currentWorkspace.name}
                      domain={currentWorkspaceDomain}
                      logoUrl={currentWorkspace.logo_url}
                      logoVersion={`${currentWorkspace.updated_at ?? ""}-${currentWorkspace.logo_url ?? ""}`}
                    />
                  ) : (
                    <LuBuilding2 size={14} />
                  )}
                </span>
                <div className="leftnav-menu-workspace-info-text">
                  <span className="leftnav-menu-workspace-info-name">
                    {workspaceDisplayName}
                  </span>
                  {currentWorkspaceDomain && (
                    <span className="leftnav-menu-workspace-info-domain">
                      {currentWorkspaceDomain}
                    </span>
                  )}
                </div>
              </div>

              {showReadOnlyWorkspaceBadge && (
                <>
                  <div
                    className="leftnav-menu-readonly-badge"
                    title="Read-only workspace. Cloud updates are disabled, so your edits stay local on this device."
                  >
                    Read-only: changes stay local
                  </div>
                </>
              )}

              {(workspaces.length > 1 || availableCloudVaults.length > 0) && (
                <div className="leftnav-menu-workspace-options">
                  {workspaces.map((vault) => (
                    <button
                      key={vault.id}
                      ref={(node) => {
                        if (vault.id === activeWorkspaceVaultId) {
                          selectedWorkspaceOptionRef.current = node;
                        }
                      }}
                      className={`leftnav-menu-workspace-option ${vault.id === activeWorkspaceVaultId ? "active" : ""}`}
                      onClick={() => void handleWorkspaceSwitch(vault.id)}
                    >
                      <span
                        className="leftnav-menu-workspace-option-logo"
                        aria-hidden="true"
                      >
                        <OrganizationLogo
                          name={vault.name}
                          domain={vault.creator_domain ?? null}
                          logoUrl={vault.logo_url}
                          logoVersion={`${vault.updated_at ?? ""}-${vault.logo_url ?? ""}`}
                        />
                      </span>
                      <span className="leftnav-menu-workspace-option-label">
                        {vault.name}
                      </span>
                      <span
                        className="leftnav-menu-workspace-option-right"
                        aria-hidden="true"
                      >
                        {vault.id === activeWorkspaceVaultId && (
                          <LuCheck size={12} />
                        )}
                      </span>
                    </button>
                  ))}

                  {availableCloudVaults.map((vault) => (
                    <button
                      key={vault.vault_id}
                      className="leftnav-menu-workspace-option leftnav-menu-workspace-option--available"
                      onClick={() =>
                        void handleAddCloudWorkspace(vault.vault_id)
                      }
                      disabled={isSwitchingWorkspace}
                      title="New workspace (add to this device)"
                    >
                      <span
                        className="leftnav-menu-workspace-option-logo"
                        aria-hidden="true"
                      >
                        <OrganizationLogo
                          name={vault.name ?? "Workspace"}
                          domain={extractDomainFromEmail(vault.owner_email)}
                          logoUrl={null}
                        />
                      </span>
                      <span className="leftnav-menu-workspace-option-label">
                        {vault.name ?? vault.vault_id}
                      </span>
                      <span
                        className="leftnav-menu-workspace-option-right"
                        aria-hidden="true"
                      >
                        <span className="leftnav-menu-workspace-option-badge">
                          New
                        </span>
                        <LuPlus size={12} />
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <div
                className={`leftnav-menu-workspace-actions ${
                  workspaces.length > 1 || availableCloudVaults.length > 0
                    ? ""
                    : "leftnav-menu-workspace-actions--no-divider"
                }`.trim()}
              >
                {onOpenCreateWorkspace && (
                  <button
                    className="leftnav-menu-workspace-action"
                    onClick={handleOpenCreateWorkspace}
                  >
                    <LuPlus size={12} />
                    <span>Create a new workspace</span>
                  </button>
                )}
                <button
                  className="leftnav-menu-workspace-action"
                  onClick={handleOpenWorkspaceSettings}
                >
                  <LuPencil size={12} />
                  <span>Workspace settings</span>
                </button>
                {canAccessWorkspaceSettings && (
                  <button
                    className="leftnav-menu-workspace-action"
                    onClick={handleOpenWorkspaceMembers}
                  >
                    <LuUserPlus size={12} />
                    <span>Add members</span>
                  </button>
                )}
              </div>
            </div>,
            document.body,
          )}
      </nav>
    </>
  );
}
