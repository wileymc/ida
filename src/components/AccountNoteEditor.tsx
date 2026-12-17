import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiChevronDown } from "react-icons/fi";
import { invoke, listen, saveDialog } from "../lib/platform";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $createParagraphNode,
  $createTextNode,
  EditorState,
  type LexicalEditor,
} from "lexical";
import { toast } from "sonner";
import { toastError } from "../utils/toastUtils";
import {
  TabIndentPlugin,
  ListExitPlugin,
} from "./NotesEditor";
import { SharedLexicalMarkdownEditor } from "./notes/SharedLexicalMarkdownEditor";
import {
  convertFromMarkdown,
  convertToMarkdown,
  editorNodes,
  hasMeaningfulEditorContent,
  notesEditorTheme,
  onEditorError,
} from "./notes/lexicalConfig";
import {
  useAccountNotesQuery,
  useAccountSessionNotesQuery,
  useSaveAccountNoteMutation,
} from "../hooks/queries";
import { useLocalSaveTracker } from "../hooks/useLocalSaveTracker";
import { createSyncLogger } from "../utils/syncLogger";
import type { EntityId } from "../types";
import { NotesEditor } from "./NotesEditor";
import { NavArrowLeftIcon, NavArrowRightIcon } from "./icons";

const LIVE_NOTE_SYNC_DEBOUNCE_MS = 300;
const ACCOUNT_NOTE_HYDRATION_TAG = "account-note-hydration";

type PendingAccountNoteSave = { content: string; noteIdAtSave: string | null };

function normalizeNoteContent(content: string): string {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object") {
      return JSON.stringify(parsed);
    }
  } catch {
    // Keep non-JSON content as-is.
  }
  return content;
}

// Plugin to load and save account note
export function AccountNotePlugin({
  accountId,
  noteId,
  onNoteIdChange,
  noteData,
  isQueryLoading,
  refetchNotes,
}: {
  accountId: EntityId;
  noteId: string | null;
  onNoteIdChange: (id: string | null) => void;
  noteData: { id: string; content: string } | null;
  isQueryLoading: boolean;
  refetchNotes: () => Promise<unknown>;
}) {
  const [editor] = useLexicalComposerContext();
  const logger = useRef(createSyncLogger("account-note-editor")).current;
  const isLoadingRef = useRef(false);
  const hasInitialDataRef = useRef(false);
  const pendingSaveRef = useRef<PendingAccountNoteSave | null>(null);
  const lastLoadedContentRef = useRef<string | null>(null);
  const noteIdRef = useRef<string | null>(noteId);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localSaveTracker = useLocalSaveTracker(2000, "account-note-save");
  const { mutateAsync: saveAccountNoteMutation, isPending: isSavePending } = useSaveAccountNoteMutation();

  const persistAccountNote = useCallback(
    async (pending: PendingAccountNoteSave) => {
      const { content, noteIdAtSave } = pending;
      const savedId = await localSaveTracker.runTrackedSave(() =>
        saveAccountNoteMutation({
          accountId,
          content,
          noteId: noteIdAtSave,
        }),
      );

      lastLoadedContentRef.current = normalizeNoteContent(content);
      // A completed save must not discard edits made while it was in flight.
      if (pendingSaveRef.current === pending) {
        pendingSaveRef.current = null;
      }

      if (!noteIdAtSave) {
        noteIdRef.current = savedId;
        onNoteIdChange(savedId);
      }
    },
    [accountId, localSaveTracker, onNoteIdChange, saveAccountNoteMutation],
  );

  // Keep noteIdRef in sync
  useEffect(() => {
    noteIdRef.current = noteId;
  }, [noteId]);

  // Reset load state when account changes
  useEffect(() => {
    hasInitialDataRef.current = false;
    lastLoadedContentRef.current = null;
    pendingSaveRef.current = null;
    noteIdRef.current = null;
    onNoteIdChange(null);
  }, [accountId, onNoteIdChange]);

  // Track when initial data load completes
  useEffect(() => {
    if (!isQueryLoading) {
      hasInitialDataRef.current = true;
    }
  }, [accountId, isQueryLoading]);

  // Load note when data changes from React Query
  useEffect(() => {
    // Skip if we have a pending save (don't overwrite local edits)
    if (isQueryLoading || isSavePending || pendingSaveRef.current) {
      return;
    }

    if (noteData) {
      const normalizedIncoming = normalizeNoteContent(noteData.content);
      noteIdRef.current = noteData.id;

      // Skip if content hasn't changed
      if (lastLoadedContentRef.current === normalizedIncoming) {
        return;
      }

      // Skip if editor already has this content (prevents selection reset on refetch after save)
      let editorMatchesIncoming = false;
      try {
        const currentEditorContent = JSON.stringify(editor.getEditorState().toJSON());
        editorMatchesIncoming = normalizeNoteContent(currentEditorContent) === normalizedIncoming;
      } catch {
        editorMatchesIncoming = false;
      }

      if (editorMatchesIncoming) {
        lastLoadedContentRef.current = normalizedIncoming;
        onNoteIdChange(noteData.id);
        return;
      }

      lastLoadedContentRef.current = normalizedIncoming;
      onNoteIdChange(noteData.id);
      isLoadingRef.current = true;

      // Check if content looks like Lexical JSON
      let parsed: any = null;
      try {
        parsed = JSON.parse(noteData.content);
      } catch {
        // Not JSON, will handle as markdown/plaintext below
      }

      if (parsed?.root) {
        // It's Lexical JSON format
        try {
          const editorState = editor.parseEditorState(parsed);
          editor.setEditorState(editorState, { tag: ACCOUNT_NOTE_HYDRATION_TAG });
        } catch (e) {
          // Failed to parse as Lexical state - clear editor (don't show raw JSON)
          logger.error("failed to parse lexical state", e);
          editor.update(() => {
            const root = $getRoot();
            root.clear();
          }, { tag: ACCOUNT_NOTE_HYDRATION_TAG });
        }
      } else {
        // Try as markdown or plain text
        editor.update(() => {
          const root = $getRoot();
          root.clear();
          try {
            convertFromMarkdown(noteData.content);
          } catch {
            // Plain text fallback
            const paragraph = $createParagraphNode();
            paragraph.append($createTextNode(noteData.content));
            root.append(paragraph);
          }
        }, { tag: ACCOUNT_NOTE_HYDRATION_TAG });
      }

      isLoadingRef.current = false;
    } else {
      // No note exists - clear editor
      if (lastLoadedContentRef.current !== null) {
        lastLoadedContentRef.current = null;
        noteIdRef.current = null;
        onNoteIdChange(null);
        editor.update(() => {
          const root = $getRoot();
          root.clear();
        }, { tag: ACCOUNT_NOTE_HYDRATION_TAG });
      }
    }
  }, [noteData, editor, onNoteIdChange, isQueryLoading, isSavePending, logger]);

  useEffect(() => {
    if (accountId === null || accountId === undefined || String(accountId).trim().length === 0) {
      return;
    }

    let disposed = false;
    let cleanup: (() => void) | null = null;

    const registerListener = async () => {
      const unlisten = await listen<{ reason?: string; domains?: string[] }>(
        "sync-data-changed",
        (event) => {
          const payloadDomains = event.payload?.domains ?? [];
          if (payloadDomains.length > 0 && !payloadDomains.includes("account_notes")) {
            return;
          }

          if (isLoadingRef.current) {
            return;
          }

          void refetchNotes();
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
  }, [accountId, refetchNotes]);

  const onChange = useCallback(
    (editorState: EditorState, _editor: LexicalEditor, tags: Set<string>) => {
      // Lexical commits asynchronously, after the loading effect has returned.
      if (tags.has(ACCOUNT_NOTE_HYDRATION_TAG) || isLoadingRef.current) return;

      // Don't save while query is still loading initial data
      if (!hasInitialDataRef.current) return;

      const content = JSON.stringify(editorState.toJSON());
      const normalizedContent = normalizeNoteContent(content);
      const currentNoteId = noteIdRef.current;

      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (normalizedContent === lastLoadedContentRef.current) {
        pendingSaveRef.current = null;
        return;
      }

      const isEmpty = editorState.read(() => {
        return !hasMeaningfulEditorContent();
      });

      if (isEmpty && !currentNoteId) {
        pendingSaveRef.current = null;
        logger.warn("skipping empty account note autosave without existing note");
        return;
      }

      const pending = { content, noteIdAtSave: currentNoteId };
      pendingSaveRef.current = pending;

      saveTimeoutRef.current = setTimeout(() => {
        saveTimeoutRef.current = null;
        void persistAccountNote(pending).catch((error) => {
          logger.error("failed to save account note", error);
        });
      }, LIVE_NOTE_SYNC_DEBOUNCE_MS);
    },
    [persistAccountNote, logger],
  );

  // Flush pending save on unmount so edits are never lost.
  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      // Flush the captured edit, never whatever editor state happens to be
      // present during teardown (which can include programmatic resets).
      const pending = pendingSaveRef.current;
      if (pending) {
        void persistAccountNote(pending).catch((error) => {
          logger.error("failed to save account note on unmount", error);
        });
      }
    };
  }, [persistAccountNote, logger]);

  return <OnChangePlugin onChange={onChange} ignoreSelectionChange={true} />;
}

// Export function to convert editor content to markdown and save to file
export async function exportAccountNoteAsMarkdown(
  defaultFileName: string = "account-notes.md",
  exportTargetId: string = "account-note",
) {
  // Dispatch a custom event to trigger export from within the editor
  return new Promise<boolean>((resolve) => {
    const requestId = crypto.randomUUID();
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      if (detail.requestId !== requestId) return;
      window.removeEventListener("account-note-export-result", handler);
      resolve(Boolean(detail.success));
    };
    window.addEventListener("account-note-export-result", handler);
    window.dispatchEvent(new CustomEvent("trigger-account-note-export", {
      detail: { defaultFileName, exportTargetId, requestId },
    }));

    // Timeout fallback
    setTimeout(() => {
      window.removeEventListener("account-note-export-result", handler);
      resolve(false);
    }, 30000);
  });
}

// Plugin to handle export trigger events
function ExportTriggerPlugin({
  exportTargetId,
  active = true,
}: {
  exportTargetId: string;
  active?: boolean;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!active) return;

    const handleExportTrigger = async (e: Event) => {
      const {
        defaultFileName,
        exportTargetId: requestedTargetId,
        requestId,
      } = (e as CustomEvent).detail || {};
      if (requestedTargetId !== exportTargetId) return;

      const dispatchResult = (success: boolean) => {
        window.dispatchEvent(new CustomEvent("account-note-export-result", {
          detail: { success, requestId },
        }));
      };

      let markdown = "";
      editor.getEditorState().read(() => {
        markdown = convertToMarkdown();
      });

      if (!markdown.trim()) {
        toastError("Nothing to export");
        dispatchResult(false);
        return;
      }

      try {
        const filePath = await saveDialog({
          defaultPath: defaultFileName || "account-notes.md",
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });

        if (filePath) {
          await invoke("export_markdown_to_file", { path: filePath, content: markdown });
          toast.success("Notes exported successfully!");
          dispatchResult(true);
        } else {
          dispatchResult(false);
        }
      } catch (error) {
        createSyncLogger("account-note-export").error("failed to export notes", error);
        toastError(`Failed to export: ${error instanceof Error ? error.message : String(error)}`);
        dispatchResult(false);
      }
    };

    window.addEventListener("trigger-account-note-export", handleExportTrigger);
    return () => window.removeEventListener("trigger-account-note-export", handleExportTrigger);
  }, [active, editor, exportTargetId]);

  return null;
}

// Account Note Editor component - uses same plugins as NotesEditor
export function AccountNoteEditor({
  accountId,
  className,
  includeSessionNotes = false,
  navigationHosts,
  accountOptionLabel = "Account Notes",
  exportTargetId = `account-note:${String(accountId)}`,
}: {
  accountId: EntityId;
  className?: string;
  includeSessionNotes?: boolean;
  navigationHosts?: {
    pager: HTMLElement | null;
  };
  accountOptionLabel?: string;
  exportTargetId?: string;
}) {
  const [noteId, setNoteId] = useState<string | null>(null);
  const [selectedSessionNoteId, setSelectedSessionNoteId] = useState<
    string | null
  >(null);
  const { data: notes, isLoading, refetch: refetchNotes } = useAccountNotesQuery(accountId);
  const { data: sessionNotes = [] } =
    useAccountSessionNotesQuery(includeSessionNotes ? accountId : null);

  useEffect(() => {
    setSelectedSessionNoteId(null);
  }, [accountId]);

  // Get the first (most recent) note
  const noteData = notes && notes.length > 0 ? notes[0] : null;

  const selectedSessionIndex = selectedSessionNoteId
    ? sessionNotes.findIndex(
        (note) => String(note.note_id) === selectedSessionNoteId,
      )
    : -1;
  const selectedSessionNote = selectedSessionIndex >= 0
    ? sessionNotes[selectedSessionIndex]
    : null;

  const initialConfig = {
    namespace: "AccountNoteEditor",
    theme: notesEditorTheme,
    onError: onEditorError,
    nodes: editorNodes,
  };

  const wrapperClassName = className
    ? `account-note-editor-wrapper ${className}`
    : "account-note-editor-wrapper";

  const accountEditor = (
    <SharedLexicalMarkdownEditor
      initialConfig={initialConfig}
      editorKey={`account-note:${String(accountId)}`}
      collaborationDocumentId={`account-note:${String(accountId)}`}
      placeholder={<div className="notes-placeholder">Add notes about this account...</div>}
      containerClassName={wrapperClassName}
      wrapperClassName="notes-editor-wrapper account-note-editor-layout"
      innerClassName="notes-editor-inner account-note-editor-inner"
      beforeSharedPlugins={
        <>
            <TabIndentPlugin />
            <ListExitPlugin />
        </>
      }
      afterSharedPlugins={
        <>
            <ExportTriggerPlugin
              exportTargetId={exportTargetId}
              active={!selectedSessionNote}
            />
            <AccountNotePlugin
              accountId={accountId}
              noteId={noteId}
              onNoteIdChange={setNoteId}
              noteData={noteData}
              isQueryLoading={isLoading}
              refetchNotes={refetchNotes}
            />
        </>
      }
    />
  );

  if (!includeSessionNotes) {
    return accountEditor;
  }

  const selectPage = (value: string) => {
    setSelectedSessionNoteId(value === "account" ? null : value);
  };

  const selectAdjacentPage = (direction: -1 | 1) => {
    // Page zero is the account note; session notes follow newest to oldest.
    const currentPage = selectedSessionIndex + 1;
    const nextPage = Math.max(
      0,
      Math.min(sessionNotes.length, currentPage + direction),
    );
    setSelectedSessionNoteId(
      nextPage === 0 ? null : String(sessionNotes[nextPage - 1].note_id),
    );
  };

  const selectorControl = (
    <div
      className={`account-notes-browser__select-wrap${
        selectedSessionNote
          ? " account-notes-browser__select-wrap--session"
          : ""
      }`}
    >
      <select
        className="account-notes-browser__select"
        value={selectedSessionNoteId ?? "account"}
        onChange={(event) => selectPage(event.target.value)}
        disabled={sessionNotes.length === 0}
        aria-label="Choose account or session note"
      >
        <option value="account">{accountOptionLabel}</option>
        {sessionNotes.map((note) => {
          const timestamp = note.session_created_at < 10_000_000_000
            ? note.session_created_at * 1000
            : note.session_created_at;
          const date = new Intl.DateTimeFormat(undefined, {
            month: "short",
            day: "numeric",
            year: "numeric",
          }).format(new Date(timestamp));
          const title = note.session_title?.trim()
            || note.calendar_event_summary?.trim()
            || "Untitled session";
          return (
            <option key={String(note.note_id)} value={String(note.note_id)}>
              {`Session · ${date} · ${title}`}
            </option>
          );
        })}
      </select>
      <FiChevronDown width={14} height={14} />
    </div>
  );

  const pagerControl = (
    <div className="account-notes-browser__pager" aria-label="Note pages">
      <button
        type="button"
        className="account-notes-browser__pager-button"
        onClick={() => selectAdjacentPage(-1)}
        disabled={selectedSessionIndex < 0}
        aria-label="Previous note"
      >
        <NavArrowLeftIcon width={16} height={16} />
      </button>
      {selectorControl}
      <button
        type="button"
        className="account-notes-browser__pager-button"
        onClick={() => selectAdjacentPage(1)}
        disabled={
          sessionNotes.length === 0 ||
          selectedSessionIndex === sessionNotes.length - 1
        }
        aria-label="Next note"
      >
        <NavArrowRightIcon width={16} height={16} />
      </button>
    </div>
  );

  return (
    <>
      {navigationHosts ? (
        <>
          {navigationHosts.pager
            ? createPortal(pagerControl, navigationHosts.pager)
            : null}
        </>
      ) : null}

      <div className="account-notes-browser">
        {!navigationHosts && (
          <div className="account-notes-browser__toolbar">
            {pagerControl}
          </div>
        )}

        <div
          className={`account-notes-browser__editor${
            selectedSessionNote ? " account-notes-browser__editor--hidden" : ""
          }`}
          aria-hidden={selectedSessionNote ? "true" : undefined}
        >
          {accountEditor}
        </div>

        {selectedSessionNote && (
          <div className="account-notes-browser__editor">
            <NotesEditor
              key={`account-session-note:${String(selectedSessionNote.session_id)}`}
              sessionId={selectedSessionNote.session_id}
              initialSessionNote={{
                id: String(selectedSessionNote.note_id),
                content: selectedSessionNote.note_content,
              }}
              additionalPlugins={
                <ExportTriggerPlugin exportTargetId={exportTargetId} />
              }
            />
          </div>
        )}
      </div>
    </>
  );
}
