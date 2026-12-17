import { useWorkspaceConfigQuery } from "../../hooks/queries/useVaultsQuery";
import { getSessionFromCache } from "../../hooks/sessionCacheHelpers";
import { SidebarToggle } from "../../../packages/ui/src/SidebarToggle";
import { useSidebarVisibility } from "../../../packages/ui/src/useSidebarVisibility";
import { WorkspaceFrame } from "../../../packages/ui/src/WorkspaceFrame";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { PiSidebar } from "react-icons/pi";
import { LeftNav, NavSection } from "./LeftNav";
import { DesktopTabStrip } from "./DesktopTabStrip";
import { desktopTabIcons } from "./desktopTabIcons";
import type { SettingsSection } from "../settings/SettingsView";
import { NavArrowLeftIcon, NavArrowRightIcon, IdaPlusIcon, IdaFullIcon } from "../icons";
import { isDesktop } from "../../lib/platform";
import {
  AgentChatPanel,
  type AgentTaskSuggestionRequest,
} from "../panels/AgentChatPanel";
import { useViewContext } from "../../hooks/useViewContext";
import type { DocChatThread, TalkTrack } from "../../types";
import type { PinnedResource } from "../../types";
import { UNTITLED_SESSION_LABEL } from "../../utils/sessionTitles";
import type { WorkspaceNavTabId } from "../../lib/workspaceNavigation";
import "./NewLayout.css";

interface NewLayoutProps {
  // Navigation
  activeSection: NavSection;
  onNavigate: (section: NavSection) => void;

  // Content
  children: ReactNode;
  belowContent?: ReactNode;
  bottomBar: ReactNode;
  topBanner?: ReactNode;

  // Counts for badges
  sessionCount?: number;
  accountCount?: number;

  // Actions
  onNewSession?: () => void;
  onNewAccount?: () => void;
  onNewTask?: () => void;
  onOpenSettings?: (section?: SettingsSection) => void;
  onOpenSearch?: () => void;
  onOpenCreateWorkspace?: () => void;

  // Recording state for animated logo
  isCapturing?: boolean;
  audioLevel?: number;

  // User info for organization display
  userEmail?: string;
  isAuthenticated?: boolean;
  userName?: string;
  userPicture?: string;
  isSuperAdmin?: boolean;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";

  // Workspace tabs and navigation history
  workspaceTabs?: Omit<ComponentProps<typeof DesktopTabStrip>, "tabs"> & {
    tabs: readonly { id: string; title: string; section: NavSection }[];
  };
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;

  // Update status
  updateStatus?: "idle" | "checking" | "available" | "downloading" | "installed" | "error";
  updateInfo?: { version: string; notes: string } | null;
  updateProgress?: { downloaded: number; total: number | null } | null;
  onInstallUpdate?: () => void;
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

  // Agent Chat Panel
  agentChatOpen?: boolean;
  onToggleAgentChat?: () => void;

  // View context for agent chat
  viewingAccountId?: number | string | null;
  viewingSessionId?: number | string | null;
  viewingAccountNotesId?: number | string | null;
  activeTalkTrackIdForContext?: number | string | null;
  activeTalkTrackTitleForContext?: string | null;
  currentSessionId?: number | string | null;
  currentSessionTitle?: string | null;
  currentSessionAccountName?: string | null;
  currentSessionCalendarEventSummary?: string | null;
  talkTrackCount?: number;
  onTalkTrackCreated?: () => void;
  onDataChanged?: () => void;
  onReturnToActiveSession?: () => void;

  // Pinning support for Agent Chat sources (session/account contexts)
  pinnedResources?: PinnedResource[];
  isPinned?: (
    conversationId: number,
    type: "recommendation" | "source",
    sourceUrl?: string,
  ) => boolean;
  pinResource?: (resource: Omit<PinnedResource, "id">) => void | Promise<void>;
  unpinResource?: (id: string) => void | Promise<void>;
  taskSuggestionRequest?: AgentTaskSuggestionRequest | null;
  onTaskSuggestionDismissed?: () => void;
}

export interface NewLayoutHandle {
  toggleSidebar: () => void;
}

export const NewLayout = forwardRef<NewLayoutHandle, NewLayoutProps>(function NewLayout({
  activeSection,
  onNavigate,
  children,
  belowContent,
  bottomBar,
  topBanner,
  sessionCount = 0,
  accountCount = 0,
  onNewSession,
  onNewAccount,
  onNewTask,
  onOpenSettings,
  onOpenSearch,
  onOpenCreateWorkspace,
  isCapturing = false,
  audioLevel = 0,
  userEmail,
  isAuthenticated = false,
  userName,
  userPicture,
  isSuperAdmin = false,
  assigneeAvatarStyle,
  workspaceTabs,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  updateStatus,
  updateInfo,
  updateProgress,
  onInstallUpdate,
  showReadOnlyWorkspaceBadge = false,
  isAdminWorkspaceAccess = false,
  onAdminWorkspaceSwitch,
  onWorkspaceSwitch,
  enabledTabs,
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
  agentChatOpen = false,
  onToggleAgentChat,
  viewingAccountId = null,
  viewingSessionId = null,
  viewingAccountNotesId = null,
  activeTalkTrackIdForContext = null,
  activeTalkTrackTitleForContext = null,
  currentSessionId = null,
  currentSessionTitle = null,
  currentSessionAccountName = null,
  currentSessionCalendarEventSummary = null,
  talkTrackCount = 0,
  onTalkTrackCreated,
  onDataChanged,
  onReturnToActiveSession,
  pinnedResources,
  isPinned,
  pinResource,
  unpinResource,
  taskSuggestionRequest,
  onTaskSuggestionDismissed,
}, ref) {
  const { visible: showLeftNav, toggle: toggleSidebar } = useSidebarVisibility();
  useImperativeHandle(ref, () => ({ toggleSidebar }), [toggleSidebar]);
  const MOBILE_LAYOUT_BREAKPOINT = 900;
  const MIN_AGENT_WIDTH = 280;
  const isDevelopmentUpdatePreview =
    isDesktop() &&
    import.meta.env.DEV &&
    (updateStatus === undefined ||
      updateStatus === "idle" ||
      updateStatus === "error");
  const sidebarUpdateStatus = isDevelopmentUpdatePreview
    ? "available"
    : updateStatus;
  const sidebarUpdateInfo = isDevelopmentUpdatePreview
    ? { version: "0.2.74-dev", notes: "Development update preview" }
    : updateInfo;
  const [previewUpdateStatus, setPreviewUpdateStatus] = useState<
    "checking" | "available" | "downloading" | "installed"
  >("checking");
  const [previewUpdateProgress, setPreviewUpdateProgress] = useState({
    downloaded: 0,
    total: 100,
  });

  useEffect(() => {
    setPreviewUpdateStatus(
      isDevelopmentUpdatePreview ? "checking" : "available",
    );
    setPreviewUpdateProgress({ downloaded: 0, total: 100 });
  }, [isDevelopmentUpdatePreview]);

  useEffect(() => {
    if (!isDevelopmentUpdatePreview || previewUpdateStatus !== "downloading") {
      return;
    }

    const duration = 4800;
    const startedAt = performance.now();
    const progressTimer = window.setInterval(() => {
      const elapsed = performance.now() - startedAt;
      const ratio = Math.min(elapsed / duration, 1);
      const percentage = Math.min(
        99,
        Math.round((1 - Math.pow(1 - ratio, 1.65)) * 100),
      );
      setPreviewUpdateProgress({ downloaded: percentage, total: 100 });
    }, 100);
    const finishTimer = window.setTimeout(() => {
      window.clearInterval(progressTimer);
      setPreviewUpdateProgress({ downloaded: 100, total: 100 });
    }, duration);
    const installedTimer = window.setTimeout(() => {
      setPreviewUpdateStatus("installed");
    }, duration + 650);

    return () => {
      window.clearInterval(progressTimer);
      window.clearTimeout(finishTimer);
      window.clearTimeout(installedTimer);
    };
  }, [isDevelopmentUpdatePreview, previewUpdateStatus]);

  useEffect(() => {
    if (!isDevelopmentUpdatePreview || previewUpdateStatus !== "installed") {
      return;
    }

    const restartTimer = window.setTimeout(() => {
      setPreviewUpdateStatus("available");
      setPreviewUpdateProgress({ downloaded: 0, total: 100 });
    }, 900);

    return () => window.clearTimeout(restartTimer);
  }, [isDevelopmentUpdatePreview, previewUpdateStatus]);

  const handleSidebarInstallUpdate = useCallback(() => {
    if (!isDevelopmentUpdatePreview) {
      onInstallUpdate?.();
      return;
    }

    setPreviewUpdateProgress({ downloaded: 0, total: 100 });
    setPreviewUpdateStatus("downloading");
  }, [isDevelopmentUpdatePreview, onInstallUpdate]);

  const sidebarDisplayStatus = isDevelopmentUpdatePreview
    ? previewUpdateStatus
    : sidebarUpdateStatus;
  const sidebarUpdateProgress = isDevelopmentUpdatePreview
    ? previewUpdateProgress
    : updateProgress;
  const MAX_AGENT_WIDTH = 520;
  const DEFAULT_AGENT_WIDTH = 360;
  const [agentChatWidth, setAgentChatWidth] = useState(() => {
    const saved = localStorage.getItem("agentChatWidth");
    const parsed = saved ? Number(saved) : DEFAULT_AGENT_WIDTH;
    if (!Number.isFinite(parsed)) return DEFAULT_AGENT_WIDTH;
    return Math.min(MAX_AGENT_WIDTH, Math.max(MIN_AGENT_WIDTH, parsed));
  });
  const [isResizingAgent, setIsResizingAgent] = useState(false);
  const [isMobileLayout, setIsMobileLayout] = useState(() => {
    if (typeof window === "undefined") return false;
    return !isDesktop() && window.innerWidth <= MOBILE_LAYOUT_BREAKPOINT;
  });
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const navigationId = useId();
  const isSettingsView = activeSection === "settings";
  const isResizingRef = useRef(false);
  const contentWrapperRef = useRef<HTMLDivElement>(null);
  const { data: chatWorkspace } = useWorkspaceConfigQuery();
  const viewedSession = activeSection === "sessions" ? getSessionFromCache(viewingSessionId) : null;
  const viewingCurrentSession = viewingSessionId != null && String(viewingSessionId) === String(currentSessionId);
  // Build view context for agent chat
  const viewContext = useViewContext({
    navSection: activeSection,
    viewingAccountId,
    viewingSessionId,
    viewingAccountNotesId,
    activeTalkTrackId: activeTalkTrackIdForContext,
    activeTalkTrackTitle: activeTalkTrackTitleForContext,
    currentSessionId,
    currentSessionTitle: viewedSession?.title ?? (viewingCurrentSession ? currentSessionTitle : null),
    currentSessionAccountName: viewedSession?.account_name ?? (viewingCurrentSession ? currentSessionAccountName : null),
    currentSessionCalendarEventSummary: viewedSession?.calendar_event_summary ?? (viewingCurrentSession ? currentSessionCalendarEventSummary : null),
    currentUserName: userName ?? null,
    currentUserEmail: userEmail ?? null,
    sessionCount,
    accountCount,
    talkTrackCount,
  });

  useEffect(() => {
    localStorage.setItem("agentChatWidth", agentChatWidth.toString());
  }, [agentChatWidth]);

  const handleAgentResizeMouseDown = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    isResizingRef.current = true;
    setIsResizingAgent(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  const handleAgentResizeReset = useCallback(() => {
    setAgentChatWidth(DEFAULT_AGENT_WIDTH);
  }, []);

  useEffect(() => {
    const handleMouseMove = (event: MouseEvent) => {
      if (!isResizingRef.current || !contentWrapperRef.current) return;
      const rect = contentWrapperRef.current.getBoundingClientRect();
      const width = Math.round(rect.right - event.clientX);
      const clamped = Math.min(MAX_AGENT_WIDTH, Math.max(MIN_AGENT_WIDTH, width));
      setAgentChatWidth(clamped);
    };

    const handleMouseUp = () => {
      if (!isResizingRef.current) return;
      isResizingRef.current = false;
      setIsResizingAgent(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, []);

  useEffect(() => {
    if (!agentChatOpen && isResizingRef.current) {
      isResizingRef.current = false;
      setIsResizingAgent(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, [agentChatOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const updateMobileLayout = () => {
      const nextIsMobile = !isDesktop() && window.innerWidth <= MOBILE_LAYOUT_BREAKPOINT;
      setIsMobileLayout(nextIsMobile);
      if (!nextIsMobile) {
        setMobileDrawerOpen(false);
      }
    };

    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateMobileLayout();
      });
    };

    updateMobileLayout();
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      window.removeEventListener("resize", onResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [MOBILE_LAYOUT_BREAKPOINT]);

  useLayoutEffect(() => {
    if (isSettingsView) setMobileDrawerOpen(false);
  }, [isSettingsView]);

  useEffect(() => {
    if (!isMobileLayout || !mobileDrawerOpen) return;

    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileDrawerOpen(false);
      }
    };

    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [isMobileLayout, mobileDrawerOpen]);

  const showReturnToSession =
    isCapturing &&
    currentSessionId !== null &&
    (activeSection !== "sessions" || viewingSessionId !== currentSessionId);
  const activeSessionLabel =
    currentSessionTitle?.trim() ||
    (currentSessionId !== null ? UNTITLED_SESSION_LABEL : "Active Session");
  const isAgentChatVisible = agentChatOpen && !isSettingsView;
  const isMobileNavEnabled = isMobileLayout;
  const isDesktopNavVisible = showLeftNav && !isSettingsView;
  const isLeftNavVisible = isMobileLayout ? mobileDrawerOpen : isDesktopNavVisible;
  // The status bar is a desktop surface. Keeping it mounted on mobile leaves
  // a fixed element in the page even though its slot is visually hidden.
  const hasBottomBar = Boolean(bottomBar) && !isMobileLayout;
  const handleGoBackClick = useCallback(() => {
    onGoBack?.();
  }, [onGoBack]);
  const handleGoForwardClick = useCallback(() => {
    onGoForward?.();
  }, [onGoForward]);
  const handleNavSelect = useCallback((section: NavSection) => {
    onNavigate(section);
    if (isMobileNavEnabled) {
      setMobileDrawerOpen(false);
    }
  }, [isMobileNavEnabled, onNavigate]);
  const layoutClassName = [
    "new-layout",
    isSettingsView ? "new-layout--settings" : "",
    !isDesktopNavVisible && !isMobileLayout ? "left-nav-hidden" : "",
    isMobileLayout ? "mobile-layout" : "",
    isMobileLayout && mobileDrawerOpen ? "mobile-drawer-open" : "",
    !hasBottomBar ? "new-layout--without-bottom-bar" : "",
    topBanner ? "new-layout--with-top-banner" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const desktop = isDesktop();
  const visibleTabs = isSettingsView ? undefined : workspaceTabs;
  const workspaceToolbar = (
    <div className={desktop ? "title-bar-drag-region" : "web-workspace-toolbar"} data-tauri-drag-region={desktop || undefined}>
      <div className="title-bar-nav-arrows" data-tauri-drag-region={desktop || undefined}>
        <button
          type="button"
          className="title-bar-nav-btn"
          title="Go Back"
          onClick={handleGoBackClick}
          aria-disabled={!canGoBack || !onGoBack}
          data-disabled={!canGoBack || !onGoBack}
        >
          <NavArrowLeftIcon width={24} height={24} />
        </button>
        <button
          type="button"
          className="title-bar-nav-btn"
          title="Go Forward"
          onClick={handleGoForwardClick}
          aria-disabled={!canGoForward || !onGoForward}
          data-disabled={!canGoForward || !onGoForward}
        >
          <NavArrowRightIcon width={24} height={24} />
        </button>
        {!isMobileLayout && (
          <SidebarToggle
            expanded={isDesktopNavVisible}
            aria-controls={navigationId}
            onClick={toggleSidebar}
            disabled={isSettingsView}
          />
        )}
      </div>

      <div className="title-bar-workspace" data-tauri-drag-region={desktop || undefined}>
        <div className="title-bar-tabs-slot" data-tauri-drag-region={desktop || undefined}>
          {visibleTabs && (
            <DesktopTabStrip
              {...visibleTabs}
              tabs={visibleTabs.tabs.map(({ section, ...tab }) => {
                const Icon = desktopTabIcons[section];
                return { ...tab, icon: <Icon /> };
              })}
            />
          )}
        </div>

        {showReturnToSession && (
          <div className="title-bar-right-section">
            <button
              type="button"
              className="title-bar-session-btn"
              onClick={onReturnToActiveSession}
              title={`Return to ${activeSessionLabel}`}
            >
              <span className="title-bar-session-dot" aria-hidden="true" />
              <span className="title-bar-session-text">Return to {activeSessionLabel}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className={`${layoutClassName}${desktop ? "" : " webapp-mode"}`}>
      {topBanner ? (
        <div className="new-layout-top-banner">
          {topBanner}
        </div>
      ) : null}
      {desktop && workspaceToolbar}

      {/* Left Navigation */}
      <LeftNav
        id={navigationId}
        activeSection={activeSection}
        onNavigate={handleNavSelect}
        sessionCount={sessionCount}
        accountCount={accountCount}
        onNewSession={onNewSession}
        onNewAccount={onNewAccount}
        onNewTask={onNewTask}
        isCapturing={isCapturing}
        audioLevel={audioLevel}
        onOpenSettings={onOpenSettings}
        onOpenSearch={onOpenSearch}
        updateStatus={sidebarDisplayStatus}
        updateInfo={sidebarUpdateInfo}
        updateProgress={sidebarUpdateProgress}
        isUpdatePreview={isDevelopmentUpdatePreview}
        onInstallUpdate={handleSidebarInstallUpdate}
        onOpenCreateWorkspace={onOpenCreateWorkspace}
        userEmail={userEmail}
        isAuthenticated={isAuthenticated}
        userName={userName}
        userPicture={userPicture}
        isSuperAdmin={isSuperAdmin}
        assigneeAvatarStyle={assigneeAvatarStyle}
        chatThreads={chatThreads}
        activeChatThreadId={activeChatThreadId}
        onSelectChatThread={onSelectChatThread}
        onNewChatThread={onNewChatThread}
        onDeleteChatThread={onDeleteChatThread}
        onExpandChat={onExpandChat}
        talkTracks={talkTracks}
        activeTalkTrackId={activeTalkTrackId}
        onSelectTalkTrack={onSelectTalkTrack}
        onNewTalkTrack={onNewTalkTrack}
        onRenameTalkTrack={onRenameTalkTrack}
        onDeleteTalkTrack={onDeleteTalkTrack}
        onReorderTalkTracks={onReorderTalkTracks}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onGoBack={onGoBack}
        onGoForward={onGoForward}
        showReadOnlyWorkspaceBadge={showReadOnlyWorkspaceBadge}
        isAdminWorkspaceAccess={isAdminWorkspaceAccess}
        onAdminWorkspaceSwitch={onAdminWorkspaceSwitch}
        onWorkspaceSwitch={onWorkspaceSwitch}
        enabledTabs={enabledTabs}
        hidden={!isLeftNavVisible}
      />

      {isMobileNavEnabled && (
        <button
          className="mobile-nav-backdrop"
          type="button"
          aria-label="Close navigation"
          disabled={!mobileDrawerOpen}
          onClick={() => setMobileDrawerOpen(false)}
        />
      )}

      {/* Right Pane */}
      <div className="right-pane">
        {!desktop && visibleTabs && workspaceToolbar}
        {/* Main Workspace */}
        <WorkspaceFrame borderless={isSettingsView}>
          {/* Content + Agent Chat split */}
          <div
            ref={contentWrapperRef}
            className="workspace-content-wrapper"
          >
            {/* Main Content Area */}
            <main className="workspace-content">
              <div
                className="workspace-page-view"
                id={visibleTabs ? "desktop-tab-content" : undefined}
                role={visibleTabs ? "tabpanel" : undefined}
                aria-labelledby={visibleTabs ? `desktop-tab-${visibleTabs.activeTabId}` : undefined}
              >
                {children}
              </div>
              {/* Agent Chat Toggle - floating in bottom-right of content */}
              {((isMobileNavEnabled && !mobileDrawerOpen) ||
                (!isMobileNavEnabled && activeSection !== "chat" && activeSection !== "settings" && !agentChatOpen)) && (
                <button
                  className={`agent-chat-toggle-btn ${isMobileNavEnabled ? "agent-chat-toggle-btn--menu" : ""}`}
                  onClick={() => {
                    if (isMobileNavEnabled) {
                      setMobileDrawerOpen(true);
                      return;
                    }
                    onToggleAgentChat?.();
                  }}
                  title={isMobileNavEnabled ? "Open menu" : "Open Ida"}
                  aria-expanded={isMobileNavEnabled ? mobileDrawerOpen : undefined}
                  aria-controls={isMobileNavEnabled ? navigationId : undefined}
                >
                  {isMobileNavEnabled ? (
                    <PiSidebar size={18} className="agent-chat-icon-menu" />
                  ) : (
                    <>
                      <IdaPlusIcon width={18} height={18} className="agent-chat-icon-default" />
                      <IdaFullIcon width={18} height={18} className="agent-chat-icon-hover" />
                    </>
                  )}
                </button>
              )}
            </main>

            {isAgentChatVisible && !isMobileLayout && (
              <div
                className="panel-resize-divider agent-chat-resize-handle"
                onMouseDown={handleAgentResizeMouseDown}
                onDoubleClick={handleAgentResizeReset}
                role="separator"
                aria-orientation="vertical"
                title="Drag to resize"
              />
            )}

            {/* Agent Chat Panel - always rendered, animated via CSS */}
            <div
              className={`agent-chat-sidebar ${isAgentChatVisible ? "agent-chat-sidebar--open" : ""} ${isResizingAgent ? "agent-chat-sidebar--resizing" : ""}`}
              style={{ width: isMobileLayout ? undefined : (isAgentChatVisible ? agentChatWidth : 0) }}
            >
              <AgentChatPanel
                key={JSON.stringify([userEmail, chatWorkspace?.active_vaults?.[0]?.vault_id])}
                onClose={() => onToggleAgentChat?.()}
                isOpen={isAgentChatVisible}
                viewContext={viewContext}
                viewAccountId={activeSection === "accounts" ? viewingAccountId ?? viewingAccountNotesId :
                  activeSection === "sessions" ? viewedSession?.account_id : null}
                onTalkTrackCreated={onTalkTrackCreated}
                onDataChanged={onDataChanged}
                pinnedResources={pinnedResources}
                isPinned={isPinned}
                pinResource={pinResource}
                unpinResource={unpinResource}
                taskSuggestionRequest={taskSuggestionRequest}
                onTaskSuggestionDismissed={onTaskSuggestionDismissed}
              />
            </div>
          </div>

          {hasBottomBar && (
            <div className="workspace-bottom-bar">
              {bottomBar}
            </div>
          )}
        </WorkspaceFrame>

        {belowContent ? (
          <div className="below-workspace">
            {belowContent}
          </div>
        ) : null}
      </div>
    </div>
  );
});

export { LeftNav };
export type { NavSection };
