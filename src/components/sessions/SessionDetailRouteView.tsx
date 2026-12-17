import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { readAdminWorkspaceAccessSession } from "../../lib/adminWorkspaceAccess";
import { askDialog, invoke, isDesktop, saveDialog } from "../../lib/platform";
import { queryKeys } from "../../lib/queryClient";
import type { UserInfo } from "../../types";
import {
  getSessionAccountFromCache,
  getSessionFromCache,
  getSessionTitleFromCache,
} from "../../hooks/sessionCacheHelpers";
import { useAccountQuery } from "../../hooks/queries/useAccountsQuery";
import { UNTITLED_SESSION_LABEL } from "../../utils/sessionTitles";
import { toastError } from "../../utils/toastUtils";
import {
  StopIcon,
  RecordIcon,
  TranscriptIcon,
  PencilIcon,
  SessionIcon,
  LinkIcon,
  IdaFullIcon,
  CalendarIcon,
} from "../icons";
import { SessionAccountLogo } from "../SessionAccountLogo";
import { PresenceAvatars } from "../PresenceAvatars";
import { PinnedResourcesDropdown } from "../PinnedResourcesDropdown";
import {
  SessionInternalBadge,
  useActiveWorkspaceBadgeIdentity,
} from "../SessionInternalBadge";
import { ShortcutChip } from "../ShortcutChip";
import { Tooltip } from "../Tooltip";
import { NotesEditor } from "../NotesEditor";
import { TranscriptionPanel } from "../panels";
import { RecommendationsPanel } from "../RecommendationsPanel";
import { TestModal } from "../modals";
import { SessionDetailNavigationControls } from "./SessionDetailNavigationControls";
import { SessionNotesAiActions } from "./SessionNotesAiActions";

export function SessionDetailRouteView(props: Record<string, any>) {
  const {
    isSessionSwitching,
    navigateToSessionRoute,
    viewingSessionId,
    currentSessionId,
    editingSessionTitle,
    editingSessionTitleText,
    setEditingSessionTitleText,
    setEditingSessionTitle,
    handleSaveSessionTitle,
    navigateToAccountRoute,
    navigateSessionByOffset = () => {},
    canSelectPreviousSession = false,
    canSelectNextSession = false,
    sessionCalendarMenuRef,
    currentSessionCalendarEventId,
    showSessionCalendarMenu,
    setShowSessionCalendarMenu,
    handleOpenLinkUpcomingCalendarModal,
    isLinkingUpcomingCalendarEvent,
    currentSessionCalendarEventSummary,
    linkedMeetingTimeLabel,
    handleSessionCalendarAction,
    handleUnlinkSessionCalendarEvent,
    handleCopySessionLink,
    pinnedResources,
    unpinResource,
    renamePinnedResource,
    pinResource,
    showPinnedDropdown,
    setShowPinnedDropdown,
    setShowNotes,
    showMainPanel,
    setSidebarWidth,
    showNotes,
    setShowTranscription,
    showTranscription,
    setShowMainPanel,
    toggleCapture,
    isCapturing,
    isSessionNoteLoading,
    currentSessionNote,
    testMode,
    workspaceRef,
    sidebarWidth,
    isEnhancingSessionNotes,
    isEnhanceNotesLanding,
    transcriptTurns,
    navSection,
    hasTranscriptForEnhancement = false,
    canShowEnhanceAction,
    hasLocalPreservedNotesForSession,
    handleEnhanceSessionNotes,
    handleSuggestSessionTasks = () => {},
    handleRestorePreservedNotes,
    partialTranscript,
    partialWords,
    partialSpeaker,
    currentSessionTitle,
    setTranscriptTurns,
    setPartialTranscript,
    setPartialWords,
    handleDividerMouseDown,
    recommendations,
    isPinned,
    setRecommendations,
    showTestModal,
    testInput,
    setTestInput,
    handleTestSubmit,
    setShowTestModal,
  } = props;
  const detailSessionId = viewingSessionId ?? currentSessionId;
  const detailSessionRecord = getSessionFromCache(detailSessionId);
  const activeWorkspaceBadgeIdentity = useActiveWorkspaceBadgeIdentity(
    detailSessionRecord?.vault_id ?? null,
  );
  const { accountId: badgeAccountId } = getSessionAccountFromCache(detailSessionId);
  const { data: badgeAccount } = useAccountQuery(badgeAccountId);
  const { data: viewer } = useQuery({
    queryKey: queryKeys.user.info(),
    queryFn: () => invoke<UserInfo | null>("get_user_info"),
    enabled: showTranscription,
  });

  return (
    <div
      className={`session-workspace ${isSessionSwitching ? "session-workspace--switching" : ""}`}
    >
      <header className="app-header">
        <div className="menu-bar">
          <div className="menu-left">
            <div className="sessions-breadcrumb-bar-inline">
              <div className="sessions-breadcrumb">
                <button
                  className="sessions-breadcrumb__label"
                  onClick={() => {
                    void navigateToSessionRoute(null);
                  }}
                >
                  Meetings
                </button>
                <span className="sessions-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
                <div className="sessions-breadcrumb__input-wrapper">
                  <span className="sessions-breadcrumb__pill-session-icon">
                    <SessionIcon width={12} height={12} />
                  </span>
                  {(() => {
                    const breadcrumbSessionId = viewingSessionId ?? currentSessionId;
                    const breadcrumbTitle = getSessionTitleFromCache(breadcrumbSessionId);
                    const breadcrumbText =
                      editingSessionTitle
                        ? editingSessionTitleText
                        : breadcrumbTitle ||
                          (breadcrumbSessionId
                            ? UNTITLED_SESSION_LABEL
                            : "No Session");

                    return (
                      <>
                  <span className="sessions-breadcrumb__input-sizer">
                    {breadcrumbText}
                  </span>
                  <input
                    type="text"
                    size={1}
                    className="sessions-breadcrumb__pill-input"
                    value={breadcrumbText}
                    onChange={(e) =>
                      setEditingSessionTitleText(e.target.value)
                    }
                    onFocus={(e) => {
                      setEditingSessionTitle(true);
                      setEditingSessionTitleText(
                        breadcrumbTitle ||
                          (breadcrumbSessionId
                            ? UNTITLED_SESSION_LABEL
                            : ""),
                      );
                      e.target.select();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        handleSaveSessionTitle();
                        e.currentTarget.blur();
                      }
                      if (e.key === "Escape") {
                        setEditingSessionTitle(false);
                        e.currentTarget.blur();
                      }
                    }}
                    onBlur={handleSaveSessionTitle}
                  />
                      </>
                    );
                  })()}
                </div>
                {(() => {
                  const badgeSessionId = viewingSessionId ?? currentSessionId;
                  const badgeSession = getSessionFromCache(badgeSessionId);
                  const { accountId: badgeAccountId, accountName: badgeAccountName } =
                    getSessionAccountFromCache(badgeSessionId);
                  if (!badgeSessionId) return null;
                  if (badgeAccountId && badgeAccountName) {
                    return (
                    <Tooltip content="View account details" position="bottom">
                    <button
                      className="session-account-badge"
                      onClick={() => {
                        void navigateToAccountRoute(badgeAccountId);
                      }}

                    >
                      <SessionAccountLogo
                        name={badgeAccountName ?? ""}
                        domain={badgeAccount?.domain ?? null}
                      />
                      <span className="session-account-badge-text">
                        {badgeAccountName}
                      </span>
                    </button>
                    </Tooltip>
                    );
                  }
                  if (badgeSession?.meeting_class === "internal") {
                    return (
                      <SessionInternalBadge
                        workspace={activeWorkspaceBadgeIdentity}
                        variant="header"
                      />
                    );
                  }
                  return null;
                })()}
                {!isCapturing &&
                  navSection === "sessions" &&
                  viewingSessionId !== null &&
                  (hasTranscriptForEnhancement || hasLocalPreservedNotesForSession) &&
                  currentSessionId !== null && (
                    <SessionNotesAiActions
                      key={viewingSessionId}
                      canEnhanceNotes={canShowEnhanceAction}
                      canSuggestTasks={hasTranscriptForEnhancement}
                      hasRestorableNotes={hasLocalPreservedNotesForSession}
                      isEnhancingNotes={isEnhancingSessionNotes}
                      onEnhanceNotes={handleEnhanceSessionNotes}
                      onSuggestTasks={handleSuggestSessionTasks}
                      onRestoreNotes={handleRestorePreservedNotes}
                    />
                  )}
              </div>
            </div>
          </div>

          <div className="menu-center"></div>
          <div className="menu-right">
            <div className="session-actions-bar">
              <PresenceAvatars maxVisible={3} className="session-presence" />
              <div
                className="session-calendar-menu"
                ref={sessionCalendarMenuRef}
              >
                <Tooltip
                  content={
                    currentSessionCalendarEventId
                      ? "Calendar actions"
                      : "Link upcoming event"
                  }
                  position="bottom"
                  disabled={showSessionCalendarMenu}
                >
                  <button
                    onClick={() => {
                      if (currentSessionCalendarEventId) {
                        setShowSessionCalendarMenu((prev: boolean) => !prev);
                        return;
                      }
                      void handleOpenLinkUpcomingCalendarModal();
                    }}
                    className="pinned-btn session-calendar-btn"
                    aria-label={
                      currentSessionCalendarEventId
                        ? "Calendar actions"
                        : "Link upcoming event"
                    }
                    disabled={!currentSessionId || isLinkingUpcomingCalendarEvent}
                  >
                    <CalendarIcon className="icon" />
                  </button>
                </Tooltip>

                {showSessionCalendarMenu && currentSessionCalendarEventId && (
                  <div className="session-calendar-menu__popover" role="menu">
                    {currentSessionCalendarEventId ? (
                      <>
                        {(currentSessionCalendarEventSummary || linkedMeetingTimeLabel) && (
                          <div className="session-calendar-menu__meta">
                            {currentSessionCalendarEventSummary && (
                              <div className="session-calendar-menu__meta-title">
                                {currentSessionCalendarEventSummary}
                              </div>
                            )}
                            {linkedMeetingTimeLabel && (
                              <div className="session-calendar-menu__meta-time">
                                {linkedMeetingTimeLabel}
                              </div>
                            )}
                          </div>
                        )}
                        <button
                          className="session-calendar-menu__item"
                          onClick={() => {
                            void handleSessionCalendarAction();
                          }}
                          role="menuitem"
                        >
                          Open calendar event
                        </button>
                        <button
                          className="session-calendar-menu__item session-calendar-menu__item--danger"
                          onClick={() => {
                            void handleUnlinkSessionCalendarEvent();
                          }}
                          role="menuitem"
                        >
                          Unlink event
                        </button>
                      </>
                    ) : (
                      <button
                        className="session-calendar-menu__item"
                        onClick={() => {
                          void handleOpenLinkUpcomingCalendarModal();
                        }}
                        role="menuitem"
                      >
                        Link upcoming event
                      </button>
                    )}
                  </div>
                )}
              </div>
              <Tooltip content="Copy session link" position="bottom">
                <button
                  onClick={handleCopySessionLink}
                  className="pinned-btn "
                  aria-label="Copy session link"
                >
                  <LinkIcon className="icon" />
                </button>
              </Tooltip>


              <PinnedResourcesDropdown
                pinnedResources={pinnedResources}
                onUnpin={unpinResource}
                onRename={renamePinnedResource}
                onAddLink={(url: string, title: string) => {
                  pinResource({
                    type: "source",
                    title,
                    content: "",
                    url,
                    timestamp: new Date().toISOString(),
                  });
                }}
                isOpen={showPinnedDropdown}
                onOpenChange={setShowPinnedDropdown}
              />
              <SessionDetailNavigationControls
                canSelectPreviousSession={canSelectPreviousSession}
                canSelectNextSession={canSelectNextSession}
                onPreviousSession={() => {
                  void navigateSessionByOffset(-1);
                }}
                onNextSession={() => {
                  void navigateSessionByOffset(1);
                }}
              />
              <div className="side-panel-toggle-group">
                <ShortcutChip label="Notes" shortcut="⌘1" position="bottom">
                  <button
                    onClick={() => {
                      setShowNotes((prev: boolean) => {
                        if (!prev && showMainPanel) setSidebarWidth(50);
                        return !prev;
                      });
                    }}
                    className={`side-panel-toggle-btn ${
                      showNotes ? "active" : ""
                    }`}
                  >
                    <PencilIcon className="icon" />
                  </button>
                </ShortcutChip>
                <ShortcutChip
                  label="Transcription"
                  shortcut="⌘2"
                  position="bottom"
                >
                  <button
                    onClick={() => {
                      setShowTranscription((prev: boolean) => {
                        if (!prev && showMainPanel) setSidebarWidth(50);
                        return !prev;
                      });
                    }}
                    className={`side-panel-toggle-btn ${
                      showTranscription ? "active" : ""
                    }`}
                  >
                    <TranscriptIcon className="icon" />
                  </button>
                </ShortcutChip>
                <ShortcutChip
                  label="Recommendations"
                  shortcut="⌘3"
                  position="bottom"
                >
                  <button
                    onClick={() => {
                      setShowMainPanel((prev: boolean) => {
                        if (!prev) setSidebarWidth(50);
                        return !prev;
                      });
                    }}
                    className={`side-panel-toggle-btn ${
                      showMainPanel ? "active" : ""
                    }`}
                  >
                    <IdaFullIcon width={12} height={12} className="icon recommendations-toggle-icon" />
                  </button>
                </ShortcutChip>
              </div>
              {isDesktop() && (
                <button
                  onClick={toggleCapture}
                  className={`menu-btn session-record-btn ${isCapturing ? "recording" : ""}`}
                  disabled={testMode && !isCapturing}
                  title={isCapturing ? "Stop Recording" : "Start Recording"}
                >
                  {isCapturing ? (
                    <>
                      <StopIcon className="icon" />
                      <span className="btn-text">Stop</span>
                    </>
                  ) : (
                    <>
                      <RecordIcon className="icon" />
                      <span className="btn-text">Record</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </header>
      <div className="main-layout">
        <div
          ref={workspaceRef}
          className={`workspace ${
            !showNotes && !showTranscription ? "no-sidebar" : ""
          } ${!showMainPanel ? "no-main-panel" : ""} ${
            showNotes && showTranscription ? "sidebar-split" : ""
          }`}
        >
          {(showNotes || showTranscription) && (
            <div
              className="sidebar-panels"
              style={
                showMainPanel ? { flex: `0 0 ${sidebarWidth}%` } : undefined
              }
            >
              {showNotes && (
                <section
                  className={`panel notes-panel ${
                    showTranscription ? "in-sidebar" : ""
                  } ${isEnhancingSessionNotes ? "notes-panel--enhancing" : ""} ${
                    isEnhanceNotesLanding ? "notes-panel--landing" : ""
                  }`}
                >
                  {(() => {
                    const notesSessionId = viewingSessionId ?? currentSessionId;
                    const notesSessionName = getSessionTitleFromCache(notesSessionId) ?? undefined;
                    const matchingInitialSessionNote =
                      currentSessionNote &&
                      notesSessionId != null &&
                      String(currentSessionNote.sessionId) === String(notesSessionId)
                        ? currentSessionNote
                        : null;
                    const isNotesSessionPending =
                      Boolean(notesSessionId) &&
                      (isSessionNoteLoading ||
                        (viewingSessionId !== null &&
                          String(viewingSessionId) !== String(currentSessionId)));
                    return (
                      <>
                  <div className="panel-header">
                    <h2>Notes</h2>
                  </div>
                  <NotesEditor
                    key={notesSessionId ?? "no-session"}
                    sessionId={notesSessionId ?? undefined}
                    initialSessionNote={matchingInitialSessionNote}
                    sessionName={notesSessionName}
                    hasTranscript={transcriptTurns.length > 0}
                    suppressEmptyPlaceholder={isNotesSessionPending}
                  />
                      </>
                    );
                  })()}
                  {isEnhancingSessionNotes && (
                    <div className="notes-enhance-overlay notes-enhance-overlay--skeleton" aria-live="polite" aria-hidden="true">
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--title" />
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--long" />
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--med" />
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--short" />
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--long" />
                      <div className="notes-enhance-overlay__line notes-enhance-overlay__line--med" />
                    </div>
                  )}
                </section>
              )}

              {showTranscription && (
                <TranscriptionPanel
                  transcriptTurns={transcriptTurns}
                  partialTranscript={partialTranscript}
                  partialWords={partialWords}
                  partialSpeaker={partialSpeaker}
                  speakerScope={
                    !isSessionSwitching && detailSessionId != null &&
                    String(detailSessionId) === String(currentSessionId) &&
                    detailSessionRecord?.vault_id && viewer?.email
                      ? {
                          sessionId: detailSessionId,
                          vaultId: detailSessionRecord.vault_id,
                          viewerEmail: viewer.email,
                          accountId: detailSessionRecord.account_id,
                          accountName: detailSessionRecord.account_name,
                        }
                      : null
                  }
                  allowSpeakerEditing={!readAdminWorkspaceAccessSession()}
                  onExport={async (lines) => {
                    if (lines.length === 0) {
                      toastError("Nothing to export");
                      return;
                    }

                    const baseName = (currentSessionTitle || "session")
                      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
                      .trim();

                    try {
                      const filePath = await saveDialog({
                        defaultPath: `${baseName || "session"}-transcription.md`,
                        filters: [{ name: "Markdown", extensions: ["md"] }],
                      });

                      if (!filePath) {
                        return;
                      }

                      const now = new Date();
                      const sessionTitle = (currentSessionTitle || "Session").trim() || "Session";
                      const markdownContent = [
                        `# ${sessionTitle} Transcription`,
                        "",
                        "## Metadata",
                        `- Exported at: ${now.toISOString()}`,
                        `- Exported at (local): ${now.toLocaleString()}`,
                        "",
                        "## Transcript",
                        "",
                        lines.join("\n"),
                        "",
                      ].join("\n");

                      await invoke("export_markdown_to_file", {
                        path: filePath,
                        content: markdownContent,
                      });
                      toast.success("Transcription exported as markdown");
                    } catch (error) {
                      console.error("Failed to export transcription:", error);
                      toastError("Failed to export transcription");
                    }
                  }}
                  onClear={async () => {
                    const confirmed = await askDialog(
                      "Clear all transcription text? This will permanently delete the transcription history from the database.",
                      { title: "Clear Transcription", kind: "warning" },
                    );
                    if (confirmed && currentSessionId !== null) {
                      try {
                        await invoke("clear_session_transcriptions", {
                          sessionId: currentSessionId,
                        });
                        setTranscriptTurns([]);
                        setPartialTranscript("");
                        setPartialWords([]);
                        toast.success("Transcription cleared");
                      } catch (error) {
                        console.error(
                          "Failed to clear transcriptions:",
                          error,
                        );
                        toastError("Failed to clear transcription");
                      }
                    }
                  }}
                  isVisible={true}
                  inSidebar={showNotes}
                />
              )}
            </div>
          )}

          {(showNotes || showTranscription) && showMainPanel && (
            <div
              className="panel-resize-divider"
              onMouseDown={handleDividerMouseDown}
              onDoubleClick={() => setSidebarWidth(50)}
            />
          )}

          {showMainPanel && (
            <section className="panel main-panel">
              <div className="panel-header">
                <h2>Recommendations</h2>
                <button
                  onClick={() => {
                    setRecommendations([]);
                    toast.success("Recommendations cleared");
                  }}
                  className="clear-btn"
                  disabled={recommendations.length === 0}
                >
                  Clear
                </button>
              </div>
              <RecommendationsPanel
                recommendations={recommendations}
                isPinned={isPinned}
                pinnedResources={pinnedResources}
                pinResource={pinResource}
                unpinResource={unpinResource}
              />
            </section>
          )}
        </div>

        {showTestModal && (
          <TestModal
            testInput={testInput}
            setTestInput={setTestInput}
            onSubmit={handleTestSubmit}
            onClose={() => setShowTestModal(false)}
          />
        )}
      </div>{" "}
    </div>
  );
}
