import { useEffect, useState, useRef, useCallback } from "react";
import { invoke, listen, normalizeId } from "../lib/platform";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  KEY_ARROW_UP_COMMAND,
  EditorState,
  type LexicalEditor,
} from "lexical";
import { PlusIcon } from "./icons";
import { IconPicker } from "./IconPicker";
import { PresenceAvatars } from "./PresenceAvatars";
import { SharedLexicalMarkdownEditor } from "./notes/SharedLexicalMarkdownEditor";
import {
  editorNodes,
  notesEditorTheme,
  onEditorError,
} from "./notes/lexicalConfig";
import { useLocalSaveTracker } from "../hooks/useLocalSaveTracker";
import { useDebouncedSaveQueue } from "../hooks/useDebouncedSaveQueue";
import { createSyncLogger } from "../utils/syncLogger";
import "./NotesEditor.css";
import "./TalkTracksPage.css";

interface TalkTrackTitleSavePayload {
  trackId: number | string;
  title: string;
}

interface TalkTrackContentSavePayload {
  trackId: number | string;
  content: string;
  saveVersion: number;
}

interface TalkTrack {
  id: number | string;
  title: string;
  content: string;
  icon: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface TalkTracksPageProps {
  activeTalkTrackId: number | string | null;
  talkTracks: TalkTrack[];
  onBackToIndex?: () => void;
  onNewTalkTrack?: () => void | Promise<void>;
  onRenameTalkTrack?: (trackId: number | string, newTitle: string) => void;
  onUpdateTalkTrackIcon?: (trackId: number | string, icon: string | null) => void;
  onRefreshTalkTracks?: () => void;
}

// Plugin that listens for ArrowUp at the top of the editor and focuses the title input
function FocusTitleOnArrowUpPlugin({
  titleRef,
}: {
  titleRef: React.RefObject<HTMLInputElement | null>;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return false;

        const anchor = selection.anchor;
        const root = $getRoot();
        const firstChild = root.getFirstChild();
        if (!firstChild) return false;

        // Only intercept if cursor is at the very start of the first node
        const isAtStart =
          anchor.key === firstChild.getKey() && anchor.offset === 0;

        if (isAtStart) {
          event?.preventDefault();
          titleRef.current?.focus();
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
  }, [editor, titleRef]);

  return null;
}

const TALK_TRACK_HYDRATION_TAG = "talk-track-hydration";

// Plugin to emit editor content changes
function ContentChangePlugin({
  trackId,
  initialContent,
  onContentChange,
}: {
  trackId: number | string | null;
  initialContent: string;
  onContentChange: (trackId: number | string, content: string) => void;
}) {
  const [editor] = useLexicalComposerContext();
  const lastEmittedContentRef = useRef<string>(initialContent);
  const trackIdRef = useRef<number | string | null>(trackId);

  useEffect(() => {
    trackIdRef.current = trackId;
    // The loader runs before this effect. Compare against Lexical's normalized
    // state, including defaults missing from older serialized documents.
    lastEmittedContentRef.current = JSON.stringify(editor.getEditorState().toJSON());
  }, [trackId, initialContent, editor]);

  const onChange = useCallback(
    (editorState: EditorState, editor: LexicalEditor, tags: Set<string>) => {
      if (trackIdRef.current === null || !editor.getRootElement()) return;
      // Loading is asynchronous in Lexical. A timer both misses delayed loads
      // and discards real input immediately after opening a document.
      if (tags.has(TALK_TRACK_HYDRATION_TAG)) {
        lastEmittedContentRef.current = JSON.stringify(editorState.toJSON());
        return;
      }

      const content = JSON.stringify(editorState.toJSON());

      // Skip if content hasn't changed
      if (content === lastEmittedContentRef.current) {
        return;
      }

      lastEmittedContentRef.current = content;
      onContentChange(trackIdRef.current, content);
    },
    [onContentChange]
  );

  return <OnChangePlugin onChange={onChange} ignoreSelectionChange={true} />;
}

// Plugin to load content when track changes
function LoadContentPlugin({
  content,
  trackId,
  getLatestContent,
}: {
  content: string;
  trackId: number | string | null;
  getLatestContent: (trackId: number | string) => string;
}) {
  const [editor] = useLexicalComposerContext();
  const loadedTrackRef = useRef<number | string | null>(null);
  const loadedContentRef = useRef<string>("");

  useEffect(() => {
    if (trackId === null) return;

    // `content` signals a backend refresh; on an editor remount, restore the
    // latest draft instead of the pre-edit snapshot (often empty for new notes).
    const latestContent = getLatestContent(trackId);
    if (trackId === loadedTrackRef.current && latestContent === loadedContentRef.current) return;

    if (latestContent) {
      try {
        const editorState = editor.parseEditorState(latestContent);
        editor.setEditorState(editorState, { tag: TALK_TRACK_HYDRATION_TAG });
      } catch (e) {
        createSyncLogger("talk-tracks-editor").error("failed to parse talk track content", e);
        // Keep the last readable state; a failed load must never become an
        // empty autosave. Do not mark this snapshot as successfully loaded.
        return;
      }
    } else {
      editor.update(() => {
        // Keep a paragraph so Lexical does not classify the first real paste
        // as initialization and suppress its OnChange callback.
        $getRoot().clear().append($createParagraphNode());
      }, { tag: TALK_TRACK_HYDRATION_TAG, discrete: true });
    }
    loadedTrackRef.current = trackId;
    loadedContentRef.current = latestContent;
  }, [content, trackId, editor, getLatestContent]);

  return null;
}

export function TalkTracksPage({ activeTalkTrackId, talkTracks, onBackToIndex, onNewTalkTrack, onRenameTalkTrack, onUpdateTalkTrackIcon }: TalkTracksPageProps) {
  // loadedContent is the last content we fetched from the backend for the active track.
  // It triggers remote hydration; remounts read the current draft from its ref.
  const [loadedContent, setLoadedContent] = useState<string>("");
  const [editingTitleText, setEditingTitleText] = useState("");
  const localSaveTracker = useLocalSaveTracker(2000, "talk-tracks-save");
  const logger = useRef(createSyncLogger("talk-tracks-page")).current;
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  // Refs that must be readable in async callbacks and cleanup functions
  const activeTrackIdRef = useRef<number | string | null>(activeTalkTrackId);
  const contentDraftTrackIdRef = useRef<number | string | null>(
    activeTalkTrackId,
  );
  const editingContentRef = useRef<string>("");
  const contentSaveVersionRef = useRef(0);
  // Once this document has been edited locally, never replace it with a
  // whole-document sync snapshot during the same editing session. Realtime
  // delivery can be delayed/replayed, and there is no character-level merge.
  const hasLocalContentEditsRef = useRef(false);
  const editingTitleRef = useRef<string>("");
  const renameCallbackRef = useRef<typeof onRenameTalkTrack>(onRenameTalkTrack);
  // Track ID for which we have scheduled/pending title saves, to avoid cross-track writes.
  const titleSaveTrackIdRef = useRef<number | string | null>(null);
  const lastSyncedTitleRef = useRef<string>("");
  const isTitleInputFocusedRef = useRef(false);

  // A list refresh is not navigation. Keep the current document mounted when
  // an intermediate snapshot omits it, so Lexical retains focus, selection,
  // undo history and the draft. Only retain metadata for this active route;
  // navigating away (including explicit deletion) discards the fallback.
  const lastSelectedTrackRef = useRef<TalkTrack | null>(null);
  const listedTrack = activeTalkTrackId !== null
    ? talkTracks.find(t => normalizeId(t.id) === normalizeId(activeTalkTrackId)) || null
    : null;
  const selectedTrack = listedTrack ?? (
    activeTalkTrackId !== null &&
    normalizeId(lastSelectedTrackRef.current?.id) === normalizeId(activeTalkTrackId)
      ? lastSelectedTrackRef.current
      : null
  );

  useEffect(() => {
    lastSelectedTrackRef.current = selectedTrack;
  }, [activeTalkTrackId, selectedTrack]);

  // Stable ref for talkTracks so async callbacks and effects that should NOT
  // re-run on every array change can read the latest list without a dep.
  const talkTracksRef = useRef(talkTracks);
  talkTracksRef.current = talkTracks;

  // Keep refs current during render (no effect needed for pure ref sync)
  activeTrackIdRef.current = activeTalkTrackId;
  editingTitleRef.current = editingTitleText;
  renameCallbackRef.current = onRenameTalkTrack;

  const getLatestContent = useCallback((trackId: number | string) => {
    if (normalizeId(contentDraftTrackIdRef.current) === normalizeId(trackId)) {
      return editingContentRef.current;
    }
    return talkTracksRef.current.find(
      (track) => normalizeId(track.id) === normalizeId(trackId),
    )?.content ?? "";
  }, []);

  // --- Content save queue ---

  const runContentSave = useCallback(
    async (payload: TalkTrackContentSavePayload) => {
      logger.debug("talk-track-content-save-start", {
        trackId: payload.trackId,
        contentLen: payload.content.length,
        preview: payload.content.slice(0, 80),
      });
      await localSaveTracker.runTrackedSave(() =>
        invoke("update_talk_track_content", {
          id: payload.trackId,
          content: payload.content,
        }),
      );
      logger.debug("talk-track-content-save-done", {
        trackId: payload.trackId,
        contentLen: payload.content.length,
      });
    },
    [localSaveTracker, logger],
  );

  const createContentSavePayload = useCallback(
    (trackId: number | string, content: string): TalkTrackContentSavePayload => ({
      trackId,
      content,
      saveVersion: ++contentSaveVersionRef.current,
    }),
    [],
  );

  const getContentPayloadKey = useCallback(
    (payload: TalkTrackContentSavePayload) =>
      `${payload.trackId}|${payload.saveVersion}|${payload.content}`,
    [],
  );

  const contentSaveQueue = useDebouncedSaveQueue<TalkTrackContentSavePayload>({
    debounceMs: 900,
    save: runContentSave,
    getPayloadKey: getContentPayloadKey,
    loggerScope: "talk-tracks-content-queue",
  });

  // Stable ref so the unmount cleanup always calls the latest flush fn.
  const contentSaveQueueRef = useRef(contentSaveQueue);
  contentSaveQueueRef.current = contentSaveQueue;

  const handleContentChange = useCallback((trackId: number | string, content: string) => {
    // An old editor may finish a commit during route reconciliation. Its body
    // must never be attributed to the newly active document.
    if (normalizeId(trackId) !== normalizeId(activeTrackIdRef.current)) return;
    editingContentRef.current = content;
    hasLocalContentEditsRef.current = true;
    contentSaveQueueRef.current.schedule(
      createContentSavePayload(trackId, content),
    );
  }, [createContentSavePayload]);

  // Reconcile content when activeTalkTrackId changes, flushing any pending save
  // for the previous track first so edits are never dropped.
  // IMPORTANT: depends only on activeTalkTrackId — NOT on talkTracks — so that
  // save-echo array updates don't trigger setLoadedContent and destroy focus.
  useEffect(() => {
    const prevId = contentDraftTrackIdRef.current;
    const didSwitchTracks =
      normalizeId(prevId) !== normalizeId(activeTalkTrackId);

    if (activeTalkTrackId !== null) {
      // Flush pending content for the previous track before loading the new one.
      if (prevId !== null && didSwitchTracks && hasLocalContentEditsRef.current) {
        void contentSaveQueueRef.current.flushLatest(
          createContentSavePayload(prevId, editingContentRef.current),
        );
      }
      contentSaveQueue.reset({ clearLastKey: true });
      contentDraftTrackIdRef.current = activeTalkTrackId;
      hasLocalContentEditsRef.current = false;
      const nextTrack = talkTracksRef.current.find(
        (track) => normalizeId(track.id) === normalizeId(activeTalkTrackId),
      );

      if (nextTrack) {
        // Talk tracks list already carries canonical content.
        editingContentRef.current = nextTrack.content ?? "";
        setLoadedContent(nextTrack.content ?? "");
      } else {
        // Active id not present locally yet; keep local-first state without forcing reload.
        editingContentRef.current = "";
        setLoadedContent("");
      }
    } else {
      // Navigated away entirely — flush the current track's pending edits.
      if (prevId !== null && hasLocalContentEditsRef.current) {
        void contentSaveQueueRef.current.flushLatest(
          createContentSavePayload(prevId, editingContentRef.current),
        );
      }
      contentSaveQueue.reset({ clearLastKey: true });
      contentDraftTrackIdRef.current = null;
      hasLocalContentEditsRef.current = false;
      editingContentRef.current = "";
      setLoadedContent("");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTalkTrackId]);

  // The route can render before the async talk-track list arrives. Hydrate the
  // selected document when it does, but only if the user has not started a
  // local draft in the meantime.
  useEffect(() => {
    if (
      !selectedTrack ||
      normalizeId(selectedTrack.id) !== normalizeId(activeTrackIdRef.current)
    ) {
      return;
    }

    const incomingContent = selectedTrack.content ?? "";
    if (hasLocalContentEditsRef.current) {
      if (incomingContent !== editingContentRef.current) {
        logger.warn("track-list-refresh: rejected conflicting remote content", {
          trackId: selectedTrack.id,
          incomingLen: incomingContent.length,
          editingLen: editingContentRef.current.length,
        });
        contentSaveQueueRef.current.schedule(
          createContentSavePayload(selectedTrack.id, editingContentRef.current),
        );
      }
      return;
    }

    if (incomingContent !== editingContentRef.current) {
      editingContentRef.current = incomingContent;
      setLoadedContent(incomingContent);
    }
  }, [createContentSavePayload, logger, selectedTrack?.id, selectedTrack?.content]);

  // Schedule a debounced content save whenever the editor emits a change.
  // ContentChangePlugin calls handleContentChange → editingContentRef is always current.
  // We use a separate effect triggered by a dedicated counter so we don't re-run on
  // every render — instead we let the plugin drive saves directly.
  // (The queue itself deduplicates via getPayloadKey.)

  // --- Title save queue ---

  const runTitleSave = useCallback(
    async (payload: TalkTrackTitleSavePayload) => {
      const rename = renameCallbackRef.current;
      if (!rename) return;
      await localSaveTracker.runTrackedSave(() =>
        Promise.resolve(rename(payload.trackId, payload.title)),
      );
    },
    [localSaveTracker],
  );

  const getTitlePayloadKey = useCallback(
    (payload: TalkTrackTitleSavePayload) => `${payload.trackId}|${payload.title}`,
    [],
  );

  const titleSaveQueue = useDebouncedSaveQueue<TalkTrackTitleSavePayload>({
    debounceMs: 900,
    save: runTitleSave,
    getPayloadKey: getTitlePayloadKey,
    loggerScope: "talk-tracks-title-queue",
  });

  const titleSaveQueueRef = useRef(titleSaveQueue);
  titleSaveQueueRef.current = titleSaveQueue;

  // Sync title draft on selection/title changes while preserving in-progress typing.
  useEffect(() => {
    const prevTitleTrackId = titleSaveTrackIdRef.current;
    const didSwitchTracks =
      normalizeId(prevTitleTrackId) !== normalizeId(selectedTrack?.id);

    if (selectedTrack && prevTitleTrackId !== null && didSwitchTracks) {
      const draftTitle = editingTitleRef.current.trim();
      const prevTrack = talkTracksRef.current.find(
        (track) => normalizeId(track.id) === normalizeId(prevTitleTrackId),
      );

      if (draftTitle && draftTitle !== prevTrack?.title) {
        void titleSaveQueueRef.current.flushLatest({
          trackId: prevTitleTrackId,
          title: draftTitle,
        });
      }
      titleSaveQueue.reset({ clearLastKey: true });
    }

    if (selectedTrack) {
      titleSaveTrackIdRef.current = selectedTrack.id;
      const incomingTitle = selectedTrack.title;
      const currentDraft = editingTitleRef.current;
      const lastSyncedTitle = lastSyncedTitleRef.current;
      const hasUnsavedDraft = currentDraft.trim() !== lastSyncedTitle.trim();

      if (
        didSwitchTracks ||
        !isTitleInputFocusedRef.current ||
        !hasUnsavedDraft
      ) {
        editingTitleRef.current = incomingTitle;
        setEditingTitleText(incomingTitle);
      }

      lastSyncedTitleRef.current = incomingTitle;
    } else {
      // Flush any pending title save for the track we just left.
      const prevTitleTrackId = titleSaveTrackIdRef.current;
      const draftTitle = editingTitleRef.current.trim();
      const prevTrack = prevTitleTrackId !== null
        ? talkTracksRef.current.find(
            (track) => normalizeId(track.id) === normalizeId(prevTitleTrackId),
          )
        : null;
      if (prevTitleTrackId && draftTitle && draftTitle !== prevTrack?.title) {
        void titleSaveQueueRef.current.flushLatest({ trackId: prevTitleTrackId, title: draftTitle });
      }
      titleSaveTrackIdRef.current = null;
      titleSaveQueue.reset({ clearLastKey: true });
      lastSyncedTitleRef.current = "";
      editingTitleRef.current = "";
      setEditingTitleText("");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTrack?.id, selectedTrack?.title]);

  // Schedule title save when the input changes.
  useEffect(() => {
    if (!activeTalkTrackId || !selectedTrack) return;
    if (
      normalizeId(titleSaveTrackIdRef.current) !==
      normalizeId(activeTalkTrackId)
    ) {
      return;
    }
    if (editingTitleRef.current !== editingTitleText) {
      return;
    }
    const trimmedTitle = editingTitleText.trim();
    if (!trimmedTitle || trimmedTitle === selectedTrack.title) return;
    titleSaveQueue.schedule({ trackId: activeTalkTrackId, title: trimmedTitle });
  }, [activeTalkTrackId, editingTitleText, selectedTrack, titleSaveQueue]);

  // Flush both queues on unmount.
  useEffect(() => {
    return () => {
      const trackId = activeTrackIdRef.current;
      if (trackId !== null && hasLocalContentEditsRef.current) {
        void contentSaveQueueRef.current.flushLatest(
          createContentSavePayload(trackId, editingContentRef.current),
        );
      }
      const titleTrackId = titleSaveTrackIdRef.current;
      const draftTitle = editingTitleRef.current.trim();
      if (titleTrackId && draftTitle) {
        void titleSaveQueueRef.current.flushLatest({ trackId: titleTrackId, title: draftTitle });
      }
    };
  }, []);

  // --- Sync-driven refresh ---

  const shouldIgnoreSyncRefresh = useCallback(() => {
    return localSaveTracker.isLikelyLocalEcho();
  }, [localSaveTracker]);

  const refreshTalkTrackFromSync = useCallback(() => {
    if (activeTrackIdRef.current !== null) {
      const activeTrack = talkTracksRef.current.find(
        (track) => normalizeId(track.id) === normalizeId(activeTrackIdRef.current),
      );

      if (activeTrack) {
        const incomingContent = activeTrack.content ?? "";
        // Compare against the user's current editing content (not stale
        // loadedContent) so save-echoes that match what the user already
        // has never trigger an editor state reset.
        if (incomingContent !== editingContentRef.current) {
          if (hasLocalContentEditsRef.current) {
            // A full-document remote snapshot must not destroy local edits.
            // Reassert the local draft so a stale snapshot cannot remain the
            // persisted value after the editor is closed or refreshed.
            logger.warn("sync-refresh: rejected conflicting remote content", {
              trackId: activeTrackIdRef.current,
              incomingLen: incomingContent.length,
              editingLen: editingContentRef.current.length,
            });
            contentSaveQueueRef.current.schedule(
              createContentSavePayload(
                activeTrackIdRef.current,
                editingContentRef.current,
              ),
            );
            return;
          }

          logger.debug("sync-refresh: applying remote content", {
            trackId: activeTrackIdRef.current,
            incomingLen: incomingContent.length,
            editingLen: editingContentRef.current.length,
          });
          editingContentRef.current = incomingContent;
          setLoadedContent(incomingContent);
        }
      }
    }
  // Uses only refs — no reactive deps needed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createContentSavePayload, logger]);

  useEffect(() => {
    if (activeTalkTrackId === null) {
      return;
    }

    let disposed = false;
    let cleanup: (() => void) | null = null;

    const registerListener = async () => {
      const unlisten = await listen<{ reason?: string; domains?: string[] }>(
        "sync-data-changed",
        (event) => {
          const payloadDomains = event.payload?.domains ?? [];
          if (payloadDomains.length > 0 && !payloadDomains.includes("talk_tracks")) {
            return;
          }

          if (shouldIgnoreSyncRefresh()) {
            return;
          }

          refreshTalkTrackFromSync();
        },
      );

      if (disposed) {
        unlisten();
        return;
      }

      cleanup = unlisten;
    };

    void registerListener();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [activeTalkTrackId, refreshTalkTrackFromSync, shouldIgnoreSyncRefresh]);

  // Focus editor content programmatically
  const focusEditor = useCallback(() => {
    const editable = editorRef.current?.querySelector<HTMLElement>(
      ".notes-content-editable",
    );
    editable?.focus();
  }, []);

  const initialConfig = {
    namespace: "TalkTracksEditor",
    theme: notesEditorTheme,
    onError: onEditorError,
    nodes: editorNodes,
  };

  return (
    <div className="talk-tracks-page">
      {/* Header breadcrumb bar */}
      <div className="talk-tracks-header-bar">
        <div className="talk-tracks-header__breadcrumb">
          <button
            className="sessions-breadcrumb__label"
            onClick={onBackToIndex}
          >
            Talk Tracks
          </button>
          <span className="sessions-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          {selectedTrack ? (
            <span className="breadcrumb-pill talk-tracks-breadcrumb__pill">{editingTitleText || selectedTrack.title}</span>
          ) : (
            <span className="breadcrumb-pill talk-tracks-breadcrumb__pill">{talkTracks.length} talk tracks</span>
          )}
        </div>
        <div className="talk-tracks-header__actions">
          <PresenceAvatars />
        </div>
      </div>

      {/* Editor content */}
      <div className="talk-tracks-page__content">
        {selectedTrack ? (
          <div className="talk-tracks-page__editor" ref={editorRef}>
            <div className="talk-tracks-page__title-area">
              <div className="talk-tracks-page__icon-row">
                <IconPicker
                  selectedIcon={selectedTrack.icon}
                  onSelectIcon={(icon) =>
                    onUpdateTalkTrackIcon?.(selectedTrack.id, icon)
                  }
                  size={24}
                />
              </div>
              <input
                ref={titleInputRef}
                type="text"
                className="talk-tracks-page__title-input"
                value={editingTitleText}
                onChange={(e) => {
                  editingTitleRef.current = e.target.value;
                  setEditingTitleText(e.target.value);
                }}
                onFocus={() => {
                  isTitleInputFocusedRef.current = true;
                }}
                onBlur={() => {
                  isTitleInputFocusedRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "Enter") {
                    e.preventDefault();
                    focusEditor();
                  }
                }}
                placeholder="Untitled Track"
                aria-label="Talk track title"
              />
            </div>
            <SharedLexicalMarkdownEditor
              initialConfig={initialConfig}
              editorKey={activeTalkTrackId}
              collaborationDocumentId={
                activeTalkTrackId !== null
                  ? `talk-track:${String(activeTalkTrackId)}`
                  : null
              }
              placeholder={<div className="notes-placeholder">Start writing your talk track...</div>}
              afterSharedPlugins={
                <>
                  <LoadContentPlugin
                    content={loadedContent}
                    trackId={activeTalkTrackId}
                    getLatestContent={getLatestContent}
                  />
                  <ContentChangePlugin
                    trackId={activeTalkTrackId}
                    initialContent={loadedContent}
                    onContentChange={handleContentChange}
                  />
                  <FocusTitleOnArrowUpPlugin titleRef={titleInputRef} />
                </>
              }
            />
          </div>
        ) : (
          <div className="talk-tracks-page__empty">
            <p>No talk track selected.</p>
            <p className="talk-tracks-page__empty-hint">Select a talk track from the left sidebar, or create a new one.</p>
            {onNewTalkTrack && (
              <button className="btn-action" onClick={onNewTalkTrack}>
                <PlusIcon width={16} height={16} />
                <span>Create your first talk track</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
