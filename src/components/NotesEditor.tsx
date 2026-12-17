import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  EditorState,
  COMMAND_PRIORITY_HIGH,
  KEY_BACKSPACE_COMMAND,
  KEY_TAB_COMMAND,
  INDENT_CONTENT_COMMAND,
  OUTDENT_CONTENT_COMMAND,
  $createParagraphNode,
  $createTextNode,
  LexicalNode,
} from "lexical";
import {
  $isListItemNode,
  $isListNode,
} from "@lexical/list";
import { $generateNodesFromDOM } from "@lexical/html";
import { useEffect, useRef, useCallback, type ReactNode } from "react";
import { invoke, listen } from "../lib/platform";
import { useLocalSaveTracker } from "../hooks/useLocalSaveTracker";
import { createSyncLogger } from "../utils/syncLogger";
import type { EntityId } from "../types";
import {
  editorNodes,
  hasMeaningfulEditorContent,
  markdownToHtml,
  notesEditorTheme,
  onEditorError,
} from "./notes/lexicalConfig";
import { SharedLexicalMarkdownEditor } from "./notes/SharedLexicalMarkdownEditor";
// Re-export shared plugins for backward compatibility
export { CheckListRegisterPlugin, CheckListShortcutPlugin, MarkdownPastePlugin } from "./EditorPlugins";
export { LinkClickPlugin } from "./notes/LinkClickPlugin";
import "./NotesEditor.css";

const LIVE_NOTE_SYNC_DEBOUNCE_MS = 300;
const SYNC_REFRESH_IDLE_MS = 700;
const ACTIVE_EDIT_GRACE_MS = 1200;

type SessionNoteSnapshot = {
  id: string;
  content: string;
};

function unwrapNestedLexicalContent(content: string): string {
  try {
    const parsed = JSON.parse(content) as {
      root?: {
        children?: Array<{
          type?: string;
          children?: Array<{ type?: string; text?: string }>;
        }>;
      };
    };

    const children = parsed?.root?.children;
    if (!Array.isArray(children) || children.length !== 1) {
      return content;
    }

    const onlyChild = children[0];
    if (onlyChild?.type !== "paragraph" || !Array.isArray(onlyChild.children) || onlyChild.children.length !== 1) {
      return content;
    }

    const textNode = onlyChild.children[0];
    const maybeInner = typeof textNode?.text === "string" ? textNode.text.trim() : "";
    if (!maybeInner.startsWith("{") || !maybeInner.includes('"root"')) {
      return content;
    }

    const innerParsed = JSON.parse(maybeInner) as { root?: unknown };
    if (innerParsed && typeof innerParsed === "object" && "root" in innerParsed) {
      return JSON.stringify(innerParsed);
    }

    return content;
  } catch {
    return content;
  }
}

// Find the closest ListItemNode ancestor from any node
function $getNearestListItemNode(node: LexicalNode | null): LexicalNode | null {
  let current: LexicalNode | null = node;
  while (current) {
    if ($isListItemNode(current)) {
      return current;
    }
    current = current.getParent();
  }
  return null;
}

// Tab key handler plugin: Tab indents, Shift+Tab outdents in lists
export function TabIndentPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      KEY_TAB_COMMAND,
      (event: KeyboardEvent) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) {
          return false;
        }

        const anchorNode = selection.anchor.getNode();
        const listItemNode = $getNearestListItemNode(anchorNode);

        event.preventDefault();
        event.stopPropagation();

        if (listItemNode) {
          if (event.shiftKey) {
            editor.dispatchCommand(OUTDENT_CONTENT_COMMAND, undefined);
          } else {
            editor.dispatchCommand(INDENT_CONTENT_COMMAND, undefined);
          }
          return true;
        }

        // Outside of lists, insert a tab character
        editor.update(() => {
          const currentSelection = $getSelection();
          if ($isRangeSelection(currentSelection)) {
            currentSelection.insertText("\t");
          }
        });

        return true;
      },
      COMMAND_PRIORITY_HIGH
    );
  }, [editor]);

  return null;
}

// Backspace at start of a top-level bullet item removes the bullet for that line
export function BulletBackspacePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event: KeyboardEvent) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          return false;
        }

        if (selection.anchor.offset !== 0) {
          return false;
        }

        const anchorNode = selection.anchor.getNode();
        const listItemNode = $getNearestListItemNode(anchorNode);
        if (!$isListItemNode(listItemNode)) {
          return false;
        }

        const listNode = listItemNode.getParent();
        if (!$isListNode(listNode) || listNode.getListType() !== "bullet") {
          return false;
        }

        if ($isListItemNode(listNode.getParent())) {
          return false;
        }

        let current: LexicalNode | null = anchorNode;
        while (current && current.getParent() !== listItemNode) {
          if (current.getPreviousSibling() !== null) {
            return false;
          }
          current = current.getParent();
        }

        if (current && current.getPreviousSibling() !== null) {
          return false;
        }

        event.preventDefault();
        event.stopPropagation();
        editor.dispatchCommand(OUTDENT_CONTENT_COMMAND, undefined);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

/**
 * ListExitPlugin — delegates to Lexical's built-in $handleListInsertParagraph
 * which already provides correct Google-Docs-style behaviour:
 *   • Empty top-level list item → exits list, creates paragraph
 *   • Empty nested list item   → outdents one level
 *   • Non-empty list item      → splits into new list item
 *
 * We keep this plugin as a no-op export so existing imports don't break.
 * The actual work is done by ListPlugin's INSERT_PARAGRAPH_COMMAND handler.
 */
export function ListExitPlugin() {
  // Intentionally empty — Lexical's ListPlugin handles all Enter-in-list cases.
  return null;
}


// Plugin to handle inserting generated notes
function InsertGeneratedNotesPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const insertMarkdownIntoEditor = (notes: string, mode: "append" | "replace") => {
      // Convert markdown to HTML
      const html = markdownToHtml(notes);

      editor.update(() => {
        const root = $getRoot();
        const existingContent = root.getTextContent().trim();

        if (mode === "replace") {
          root.clear();
        } else if (existingContent) {
          const dividerParagraph = $createParagraphNode();
          dividerParagraph.append($createTextNode("───────────────────────"));
          root.append(dividerParagraph);
          root.append($createParagraphNode());
        }

        // Parse HTML to DOM and generate nodes
        const parser = new DOMParser();
        const dom = parser.parseFromString(html, "text/html");
        const nodes = $generateNodesFromDOM(editor, dom);

        if (nodes.length > 0) {
          nodes.forEach((node) => root.append(node));
        } else {
          const paragraph = $createParagraphNode();
          paragraph.append($createTextNode(notes));
          root.append(paragraph);
        }

        root.append($createParagraphNode());

        const lastChild = root.getLastChild();
        if (lastChild) {
          lastChild.selectEnd();
        }
      });
    };

    const handleInsert = (event: Event) => {
      const customEvent = event as CustomEvent;
      const notes = customEvent.detail?.notes;

      if (!notes) return;

      insertMarkdownIntoEditor(notes, "append");
    };

    const handleReplace = (event: Event) => {
      const customEvent = event as CustomEvent;
      const notes = customEvent.detail?.notes;

      if (!notes) return;

      insertMarkdownIntoEditor(notes, "replace");
    };

    window.addEventListener("insert-generated-notes", handleInsert);
    window.addEventListener("replace-generated-notes", handleReplace);
    return () => {
      window.removeEventListener("insert-generated-notes", handleInsert);
      window.removeEventListener("replace-generated-notes", handleReplace);
    };
  }, [editor]);

  return null;
}



// Persist user edits, including intentional clears, across navigation and sync.
function OnChangePluginWrapper({
  sessionId,
  initialSessionNote,
}: {
  sessionId?: EntityId;
  initialSessionNote?: SessionNoteSnapshot | null;
}) {
  const [editor] = useLexicalComposerContext();
  const logger = useRef(createSyncLogger("session-notes-editor")).current;
  const localSaveTracker = useLocalSaveTracker(2000, "session-note-save");
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncRefreshRetryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteIdRef = useRef<string | null>(initialSessionNote?.id ?? null);
  const currentSessionRef = useRef<EntityId | undefined>(sessionId);
  const isLoadingRef = useRef(false);
  const syncRefreshInFlightRef = useRef(false);
  const syncRefreshQueuedRef = useRef(false);
  const syncRefreshTokenRef = useRef(0);
  const latestEditorStateRef = useRef<EditorState | null>(null);
  const lastInteractionAtRef = useRef<number>(0);
  const preserveEditorScrollPosition = useCallback(() => {
    const rootElement = editor.getRootElement();
    if (!rootElement) {
      return () => {};
    }

    const scrollContainer = rootElement as HTMLElement;
    const previousScrollTop = scrollContainer.scrollTop;
    const previousScrollLeft = scrollContainer.scrollLeft;

    return () => {
      requestAnimationFrame(() => {
        scrollContainer.scrollTop = previousScrollTop;
        scrollContainer.scrollLeft = previousScrollLeft;
      });
    };
  }, [editor]);
  // Track if user has actually made edits vs just loaded content
  // This prevents saving empty/stale content that would overwrite synced data
  const hasUserEditedRef = useRef(false);
  const lastLoadedContentRef = useRef<string | null>(
    initialSessionNote?.content ?? null,
  );

  const normalizeNoteContent = useCallback((content: string): string => {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(parsed);
      }
    } catch {
      // Keep non-JSON content as-is.
    }
    return content;
  }, []);

  useEffect(() => {
    currentSessionRef.current = sessionId;

    if (!sessionId) {
      noteIdRef.current = null;
      lastLoadedContentRef.current = null;
      return;
    }

    if (!initialSessionNote?.content) {
      if (!hasUserEditedRef.current) {
        noteIdRef.current = initialSessionNote?.id ?? null;
        lastLoadedContentRef.current = null;
      }
      return;
    }

    const normalizedIncoming = normalizeNoteContent(
      unwrapNestedLexicalContent(initialSessionNote.content),
    );
    const currentRawContent = JSON.stringify(editor.getEditorState().toJSON());
    const normalizedCurrentContent = normalizeNoteContent(currentRawContent);

    noteIdRef.current = initialSessionNote.id;
    if (
      lastLoadedContentRef.current === normalizedIncoming ||
      normalizedCurrentContent === normalizedIncoming
    ) {
      lastLoadedContentRef.current = normalizedIncoming;
      return;
    }

    if (hasUserEditedRef.current) {
      return;
    }

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    isLoadingRef.current = true;
    hasUserEditedRef.current = false;
    const restoreScrollPosition = preserveEditorScrollPosition();
    editor.setEditorState(editor.parseEditorState(normalizedIncoming));
    restoreScrollPosition();
    lastLoadedContentRef.current = normalizedIncoming;
    setTimeout(() => {
      isLoadingRef.current = false;
    }, 50);
  }, [
    editor,
    initialSessionNote?.content,
    initialSessionNote?.id,
    normalizeNoteContent,
    preserveEditorScrollPosition,
    sessionId,
  ]);

  const saveSessionNote = useCallback(
    async (
      targetSessionId: EntityId,
      content: string,
      noteId: string | null,
    ): Promise<string> => {
      return localSaveTracker.runTrackedSave(() =>
        invoke<string>("save_session_note", {
          sessionId: targetSessionId,
          title: null,
          content,
          noteId,
        }),
      );
    },
    [localSaveTracker],
  );

  // Stable refs for unmount cleanup — avoids unstable deps in effects
  const saveSessionNoteRef = useRef(saveSessionNote);
  saveSessionNoteRef.current = saveSessionNote;
  const normalizeNoteContentRef = useRef(normalizeNoteContent);
  normalizeNoteContentRef.current = normalizeNoteContent;

  const forceSave = useCallback(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    // Navigation/session-switch force-save should only flush actual user edits.
    // Otherwise we can overwrite recovered cloud notes with bootstrap/empty state.
    if (!hasUserEditedRef.current) {
      return;
    }

    // Flush the captured edit; Lexical may already be detached during navigation.
    const currentSessionId = currentSessionRef.current;
    const latestState = latestEditorStateRef.current;
    if (!currentSessionId || !latestState) {
      return;
    }

    const json = JSON.stringify(latestState.toJSON());
    const normalizedJson = normalizeNoteContent(json);

    if (normalizedJson === lastLoadedContentRef.current) {
      return;
    }

    const isEmpty = latestState.read(() => {
      return !hasMeaningfulEditorContent();
    });
    if (isEmpty && !noteIdRef.current) {
      return;
    }

    // Don't show saving indicator for force saves (used during session switches)

    saveSessionNote(currentSessionId, json, noteIdRef.current)
      .then((savedNoteId) => {
        if (currentSessionRef.current !== currentSessionId) return;
        if (!noteIdRef.current) {
          noteIdRef.current = savedNoteId;
        }
        lastLoadedContentRef.current = normalizedJson;
        // A completed save must not discard edits made while it was in flight.
        if (latestEditorStateRef.current === latestState) {
          hasUserEditedRef.current = false;
        }
      })
      .catch((error) => {
        logger.error("force save failed", error);
      });
  }, [saveSessionNote, logger, normalizeNoteContent]);

  const shouldDeferSyncRefresh = useCallback(
    (now = Date.now()) => {
      const rootElement = editor.getRootElement();
      const activeElement = typeof document !== "undefined" ? document.activeElement : null;
      const editorHasFocus =
        !!rootElement && !!activeElement && rootElement.contains(activeElement);
      const recentlyInteracted =
        now - lastInteractionAtRef.current < ACTIVE_EDIT_GRACE_MS;

      return (
        !!saveTimeoutRef.current ||
        localSaveTracker.isLikelyLocalEcho(now) ||
        (editorHasFocus && recentlyInteracted)
      );
    },
    [editor, localSaveTracker],
  );

  const onChange = useCallback(
    (editorState: EditorState) => {
      const now = Date.now();
      // Skip saving if we're loading content
      if (isLoadingRef.current) {
        return;
      }

      const rootElement = editor.getRootElement();
      const activeElement = typeof document !== "undefined" ? document.activeElement : null;
      const editorHasFocus =
        !!rootElement && !!activeElement && rootElement.contains(activeElement);
      const recentlyInteracted =
        now - lastInteractionAtRef.current < ACTIVE_EDIT_GRACE_MS;
      const userInitiatedChange = editorHasFocus || recentlyInteracted;

      // Ignore non-user editor transitions during mount/bootstrap/sync.
      if (!userInitiatedChange) {
        logger.debug("ignoring non-user editor change", {
          hasFocus: editorHasFocus,
          recentlyInteracted,
          isLoading: isLoadingRef.current,
        });
        return;
      }

      lastInteractionAtRef.current = now;

      // CRITICAL: Capture the session ID at the time of the change, not when timeout fires
      // This prevents saving to the wrong session when sessions change during debounce
      const sessionIdAtChange = currentSessionRef.current;
      const noteIdAtChange = noteIdRef.current;

      // Skip if no session
      if (!sessionIdAtChange) {
        return;
      }

      // Mark that user has made edits
      hasUserEditedRef.current = true;

      // Clear existing timeout
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }

      latestEditorStateRef.current = editorState;

      // Debounce saves while retaining the latest user edit for navigation.
      const timeoutId = setTimeout(() => {
        saveTimeoutRef.current = null;
        // Check if session has changed since the edit was made
        // If so, the session switch handler will have saved the content already
        if (currentSessionRef.current !== sessionIdAtChange) {
          logger.debug("session changed since edit, skipping debounced save", {
            currentSessionId: currentSessionRef.current,
            sessionIdAtChange,
          });
          return;
        }

        const latestState = latestEditorStateRef.current;
        if (!latestState) {
          return;
        }

        // Don't save if user hasn't actually edited
        if (!hasUserEditedRef.current) {
          return;
        }

        const json = JSON.stringify(latestState.toJSON());
        const normalizedJson = normalizeNoteContent(json);
        if (lastLoadedContentRef.current === normalizedJson) {
          logger.debug("skipping save because content matches last synced state");
          return;
        }

        // Don't save empty content for new notes - this prevents overwriting
        // synced content that hasn't loaded yet
        if (!noteIdAtChange) {
          const isEmpty = latestState.read(() => {
            return !hasMeaningfulEditorContent();
          });
          if (isEmpty) {
            logger.debug("skipping save of empty new note");
            return;
          }
        }

        // Use the captured session ID, not the prop which may have changed
        saveSessionNote(sessionIdAtChange, json, noteIdAtChange)
          .then((savedNoteId) => {
            // Only update noteIdRef if we're still on the same session
            if (currentSessionRef.current === sessionIdAtChange && !noteIdRef.current) {
              noteIdRef.current = savedNoteId;
            }
            if (currentSessionRef.current === sessionIdAtChange) {
              lastLoadedContentRef.current = normalizedJson;
            }
          })
          .catch((error) => {
            logger.error("failed to save note", error);
          });
      }, LIVE_NOTE_SYNC_DEBOUNCE_MS);

      saveTimeoutRef.current = timeoutId;
    },
    [editor, saveSessionNote, logger, normalizeNoteContent]
  );

  useEffect(() => {
    const markInteraction = () => {
      lastInteractionAtRef.current = Date.now();
    };

    const markExplicitUserEdit = () => {
      lastInteractionAtRef.current = Date.now();
      logger.debug("received explicit user-edit signal from toolbar");
    };

    window.addEventListener("notes-editor-explicit-user-edit", markExplicitUserEdit);

    const unregisterRoot = editor.registerRootListener((rootElement, prevRootElement) => {
      if (prevRootElement) {
        prevRootElement.removeEventListener("scroll", markInteraction);
        prevRootElement.removeEventListener("mousedown", markInteraction, true);
        prevRootElement.removeEventListener("keydown", markInteraction, true);
        prevRootElement.removeEventListener("wheel", markInteraction);
        prevRootElement.removeEventListener("touchmove", markInteraction);
        prevRootElement.removeEventListener("focusin", markInteraction, true);
      }

      if (rootElement) {
        rootElement.addEventListener("scroll", markInteraction, { passive: true });
        rootElement.addEventListener("mousedown", markInteraction, true);
        rootElement.addEventListener("keydown", markInteraction, true);
        rootElement.addEventListener("wheel", markInteraction, { passive: true });
        rootElement.addEventListener("touchmove", markInteraction, { passive: true });
        rootElement.addEventListener("focusin", markInteraction, true);
      }
    });

    return () => {
      unregisterRoot();
      window.removeEventListener("notes-editor-explicit-user-edit", markExplicitUserEdit);
    };
  }, [editor]);

  const refreshSessionNoteFromSync = useCallback(async () => {
    if (!sessionId) {
      return;
    }

    // Coalesce bursty sync events: keep at most one in-flight fetch and one queued retry.
    if (syncRefreshInFlightRef.current) {
      syncRefreshQueuedRef.current = true;
      return;
    }

    const refreshToken = ++syncRefreshTokenRef.current;
    const requestedSessionId = sessionId;

    if (shouldDeferSyncRefresh()) {
      logger.debug("deferring session note sync refresh during active local edits", {
        sessionId,
      });
      syncRefreshQueuedRef.current = true;
      if (!syncRefreshRetryTimeoutRef.current) {
        syncRefreshRetryTimeoutRef.current = setTimeout(() => {
          syncRefreshRetryTimeoutRef.current = null;
          if (shouldDeferSyncRefresh()) {
            void refreshSessionNoteFromSync();
            return;
          }
          syncRefreshQueuedRef.current = false;
          void refreshSessionNoteFromSync();
        }, SYNC_REFRESH_IDLE_MS);
      }
      return;
    }

    syncRefreshInFlightRef.current = true;

    logger.debug("sync-data-changed note event received", {
      sessionId,
      currentRef: currentSessionRef.current,
      noteIdRef: noteIdRef.current,
    });

    try {
      const note = await invoke<{ id: string; content: string } | null>(
        "get_session_note",
        {
          sessionId,
        },
      );

      logger.debug("get_session_note returned", {
        noteId: note?.id,
        contentLen: note?.content?.length,
        hasContent: !!note?.content,
      });

      if (
        syncRefreshTokenRef.current !== refreshToken ||
        currentSessionRef.current !== requestedSessionId
      ) {
        logger.debug("ignoring stale sync refresh result", {
          requestedSessionId,
          currentSessionId: currentSessionRef.current,
        });
        return;
      }

      if (note && note.content) {
        const normalizedIncoming = normalizeNoteContent(unwrapNestedLexicalContent(note.content));
        const currentRawContent = JSON.stringify(editor.getEditorState().toJSON());
        if (normalizedIncoming === currentRawContent) {
          lastLoadedContentRef.current = normalizedIncoming;
          return;
        }

        // User may have resumed typing while the fetch was in-flight.
        if (shouldDeferSyncRefresh()) {
          logger.debug("skipping session note sync apply due to resumed local edits", {
            sessionId,
          });
          return;
        }

        const newState = editor.parseEditorState(normalizedIncoming);
        const currentContent = currentRawContent;
        const newContent = JSON.stringify(newState.toJSON());

        if (currentContent !== newContent) {
          if (saveTimeoutRef.current) {
            clearTimeout(saveTimeoutRef.current);
            saveTimeoutRef.current = null;
          }

          logger.debug("content changed, updating editor", {
            currentLen: currentContent.length,
            newLen: newContent.length,
          });

          isLoadingRef.current = true;
          hasUserEditedRef.current = false;
          const restoreScrollPosition = preserveEditorScrollPosition();
          editor.setEditorState(newState);
          restoreScrollPosition();
          noteIdRef.current = note.id;
          lastLoadedContentRef.current = normalizedIncoming;
          setTimeout(() => {
            isLoadingRef.current = false;
          }, 50);
        } else {
          lastLoadedContentRef.current = normalizedIncoming;
          logger.debug("content unchanged, skipping update");
        }
      } else if (note && !noteIdRef.current) {
        noteIdRef.current = note.id;
        if (note.content) {
          lastLoadedContentRef.current = normalizeNoteContent(note.content);
        }
        logger.debug("acquired note id from sync", { noteId: note.id });
      } else {
        lastLoadedContentRef.current = null;
        logger.debug("no note content received from sync");
      }
    } catch (error) {
      logger.error("failed to reload note from realtime sync", error);
    } finally {
      syncRefreshInFlightRef.current = false;

      if (syncRefreshQueuedRef.current) {
        syncRefreshQueuedRef.current = false;
        if (!shouldDeferSyncRefresh()) {
          void refreshSessionNoteFromSync();
        } else if (!syncRefreshRetryTimeoutRef.current) {
          syncRefreshRetryTimeoutRef.current = setTimeout(() => {
            syncRefreshRetryTimeoutRef.current = null;
            if (shouldDeferSyncRefresh()) {
              void refreshSessionNoteFromSync();
              return;
            }
            void refreshSessionNoteFromSync();
          }, SYNC_REFRESH_IDLE_MS);
        }
      }
    }
  }, [
    sessionId,
    editor,
    preserveEditorScrollPosition,
    logger,
    normalizeNoteContent,
    shouldDeferSyncRefresh,
  ]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    // Always hydrate from the latest local DB state when the viewed session
    // changes so direct route loads do not depend on upstream prefetch timing.
    void refreshSessionNoteFromSync();
  }, [sessionId, refreshSessionNoteFromSync]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    let disposed = false;
    let cleanup: (() => void) | null = null;

    const registerListener = async () => {
      const unlisten = await listen<{
        reason?: string;
        domains?: string[];
      }>("sync-data-changed", (event) => {
        const payloadDomains = event.payload?.domains ?? [];
        const matchesDomain =
          payloadDomains.length === 0 ||
          payloadDomains.includes("session_notes") ||
          payloadDomains.includes("sessions");

        if (!matchesDomain) {
          return;
        }

        if (isLoadingRef.current) {
          return;
        }

        if (shouldDeferSyncRefresh()) {
          logger.debug("deferring sync-triggered session note refresh", {
            payloadDomains,
            reason: event.payload?.reason,
            sessionId,
          });

          if (!syncRefreshRetryTimeoutRef.current) {
            syncRefreshRetryTimeoutRef.current = setTimeout(() => {
              syncRefreshRetryTimeoutRef.current = null;
              if (shouldDeferSyncRefresh()) {
                void refreshSessionNoteFromSync();
                return;
              }
              void refreshSessionNoteFromSync();
            }, SYNC_REFRESH_IDLE_MS);
          }
          return;
        }

        logger.debug("processing session note sync refresh", {
          payloadDomains,
          reason: event.payload?.reason,
          sessionId,
        });

        void refreshSessionNoteFromSync();
      });

      if (disposed) {
        unlisten();
        return;
      }

      cleanup = unlisten;
    };

    void registerListener();

    return () => {
      disposed = true;
      if (cleanup) {
        cleanup();
      }
      if (syncRefreshRetryTimeoutRef.current) {
        clearTimeout(syncRefreshRetryTimeoutRef.current);
        syncRefreshRetryTimeoutRef.current = null;
      }
    };
  }, [sessionId, refreshSessionNoteFromSync, logger, shouldDeferSyncRefresh]);

  // Listen for force-save events
  useEffect(() => {
    const handleForceSave = () => {
      forceSave();
    };

    window.addEventListener("force-save-notes", handleForceSave);
    return () => {
      window.removeEventListener("force-save-notes", handleForceSave);
    };
  }, [forceSave]);

  // Save note on unmount - only if user has actually edited.
  // Uses refs so the effect never re-registers (no unstable deps).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
      if (!currentSessionRef.current || !hasUserEditedRef.current) {
        return;
      }
      const latestState = latestEditorStateRef.current;
      if (!latestState) return;
      const currentContent = JSON.stringify(latestState.toJSON());
      const normalizedCurrentContent = normalizeNoteContentRef.current(currentContent);

      const isEmpty = latestState.read(() => {
        return !hasMeaningfulEditorContent();
      });

      if ((!isEmpty || noteIdRef.current) && normalizedCurrentContent !== lastLoadedContentRef.current) {
        saveSessionNoteRef.current(currentSessionRef.current, currentContent, noteIdRef.current).catch((error) => {
          logger.error("failed to save on unmount", error);
        });
      }
    };
  }, []);

  return <OnChangePlugin onChange={onChange} ignoreSelectionChange={true} />;
}

// Keep internal reference for backward compatibility
const theme = notesEditorTheme;

export function NotesEditor({
  sessionId,
  initialSessionNote,
  suppressEmptyPlaceholder = false,
  additionalPlugins,
}: {
  sessionId?: EntityId;
  initialSessionNote?: SessionNoteSnapshot | null;
  sessionName?: string;
  hasTranscript?: boolean;
  suppressEmptyPlaceholder?: boolean;
  additionalPlugins?: ReactNode;
}) {

  const initialConfig = {
    namespace: "NotesEditor",
    theme,
    onError: onEditorError,
    nodes: editorNodes,
    editorState: initialSessionNote?.content
      ? unwrapNestedLexicalContent(initialSessionNote.content)
      : undefined,
  };

  return (
    <SharedLexicalMarkdownEditor
      initialConfig={initialConfig}
      collaborationDocumentId={sessionId ? `session-note:${String(sessionId)}` : null}
      placeholder={
        suppressEmptyPlaceholder && sessionId ? (
          <div className="notes-placeholder notes-placeholder--loading" aria-hidden="true" />
        ) : (
          <div className="notes-placeholder">Start taking notes...</div>
        )
      }
      beforeSharedPlugins={
        <>
          <TabIndentPlugin />
          <BulletBackspacePlugin />
          <ListExitPlugin />
          <InsertGeneratedNotesPlugin />
        </>
      }
      afterSharedPlugins={
        <>
          <OnChangePluginWrapper
            sessionId={sessionId}
            initialSessionNote={initialSessionNote}
          />
          {additionalPlugins}
        </>
      }
    />
  );
}
