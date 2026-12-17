/**
 * FloatingToolbarPlugin – a Slack-canvas-style floating formatting toolbar
 * that appears when the user selects text inside a Lexical editor.
 *
 * Provides: Bold, Italic, Underline, Strikethrough, Link, Bullet list,
 * Numbered list, Code formatting, and Clear formatting.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import "./FloatingToolbar.css";
import { ShortcutChip } from "../ShortcutChip";
import { Tooltip } from "../Tooltip";
import {
  $getSelection,
  $isRangeSelection,
  $createRangeSelection,
  $setSelection,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  FORMAT_TEXT_COMMAND,
  KEY_DOWN_COMMAND,
  SELECTION_CHANGE_COMMAND,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  LexicalNode,
  TextFormatType,
} from "lexical";
import {
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
} from "@lexical/list";
import { $createLinkNode, $isLinkNode, $toggleLink } from "@lexical/link";
import { $createCodeNode } from "@lexical/code";
import { $clearFormatting } from "./clearFormatting";

const LINK_POPOVER_GAP = 8;
const LINK_POPOVER_ESTIMATED_HEIGHT = 142;

type LinkPopoverPlacement = "above" | "below";

export function getLinkPopoverPlacement(
  toolbarTop: number,
  toolbarBottom: number,
  popoverHeight: number,
  viewportHeight: number,
): LinkPopoverPlacement {
  const spaceBelow = viewportHeight - toolbarBottom - LINK_POPOVER_GAP;
  const spaceAbove = toolbarTop - LINK_POPOVER_GAP;

  if (spaceBelow >= popoverHeight) return "below";
  if (spaceAbove >= popoverHeight) return "above";
  return spaceAbove > spaceBelow ? "above" : "below";
}

// ─── Inline SVG icons (small, crisp, consistent) ────────────────────────────

const BoldIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z" />
    <path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z" />
  </svg>
);

const ItalicIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <line x1="19" y1="4" x2="10" y2="4" />
    <line x1="14" y1="20" x2="5" y2="20" />
    <line x1="15" y1="4" x2="9" y2="20" />
  </svg>
);

const UnderlineIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3v7a6 6 0 0 0 6 6 6 6 0 0 0 6-6V3" />
    <line x1="4" y1="21" x2="20" y2="21" />
  </svg>
);

const StrikethroughIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M16 4H9a3 3 0 0 0 0 6h6" />
    <path d="M8 20h7a3 3 0 0 0 0-6H4" />
    <line x1="4" y1="12" x2="20" y2="12" />
  </svg>
);

const LinkIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

const BulletListIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <line x1="9" y1="6" x2="20" y2="6" />
    <line x1="9" y1="12" x2="20" y2="12" />
    <line x1="9" y1="18" x2="20" y2="18" />
    <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
  </svg>
);

const NumberedListIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <line x1="10" y1="6" x2="20" y2="6" />
    <line x1="10" y1="12" x2="20" y2="12" />
    <line x1="10" y1="18" x2="20" y2="18" />
    <text x="2" y="8" fontSize="8" fontWeight="bold" fill="currentColor" stroke="none" fontFamily="system-ui">1</text>
    <text x="2" y="14" fontSize="8" fontWeight="bold" fill="currentColor" stroke="none" fontFamily="system-ui">2</text>
    <text x="2" y="20" fontSize="8" fontWeight="bold" fill="currentColor" stroke="none" fontFamily="system-ui">3</text>
  </svg>
);

const CodeIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="16 18 22 12 16 6" />
    <polyline points="8 6 2 12 8 18" />
  </svg>
);

const ClearFormattingIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 4h16M12 4 8 20M13 14l7 7M20 14l-7 7" />
  </svg>
);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function getSelectionRectWithinRoot(rootElement: HTMLElement | null): DOMRect | null {
  if (!rootElement) return null;

  const domSelection = window.getSelection();
  if (!domSelection || domSelection.rangeCount === 0) return null;

  const range = domSelection.getRangeAt(0);
  if (range.collapsed) return null;

  const commonAncestor = range.commonAncestorContainer;
  const commonNode =
    commonAncestor.nodeType === Node.TEXT_NODE
      ? commonAncestor.parentNode
      : commonAncestor;

  if (!commonNode || !rootElement.contains(commonNode)) {
    return null;
  }

  return range.getBoundingClientRect();
}

function getNearestLinkUrlFromNode(startNode: LexicalNode | null): string | null {
  let current = startNode;
  while (current) {
    if ($isLinkNode(current)) {
      return current.getURL();
    }
    current = current.getParent?.() ?? null;
  }
  return null;
}

function isLikelyLinkTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("www.") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("#")
  ) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol.length > 0;
  } catch {
    return false;
  }
}

function getNearestLinkNode(startNode: LexicalNode | null): LexicalNode | null {
  let current = startNode;
  while (current) {
    if ($isLinkNode(current)) {
      return current;
    }
    current = current.getParent?.() ?? null;
  }
  return null;
}

function getSelectedSingleLinkNodeKey(selection: ReturnType<typeof $getSelection>): string | null {
  if (!$isRangeSelection(selection)) return null;

  const nodes = selection.getNodes();
  if (nodes.length === 0) return null;

  const firstLink = getNearestLinkNode(nodes[0]);
  if (!firstLink) return null;

  const firstKey = firstLink.getKey();
  for (const node of nodes) {
    const link = getNearestLinkNode(node);
    if (!link || link.getKey() !== firstKey) {
      return null;
    }
  }

  return firstKey;
}

// ─── Toolbar Button ──────────────────────────────────────────────────────────

function ToolbarButton({
  icon,
  label,
  isActive,
  onClick,
  shortcut,
}: {
  icon: ReactNode;
  label: string;
  isActive?: boolean;
  onClick: () => void;
  shortcut?: string;
}) {
  const button = (
    <button
      type="button"
      className={`floating-toolbar-btn${isActive ? " active" : ""}`}
      onClick={(e) => {
        e.preventDefault();
        onClick();
      }}
      onMouseDown={(e) => e.preventDefault()} // prevent focus loss
      aria-label={label}
    >
      {icon}
    </button>
  );

  if (shortcut) {
    return (
      <ShortcutChip label={label} shortcut={shortcut} position="top">
        {button}
      </ShortcutChip>
    );
  }

  return (
    <Tooltip content={label} position="top">
      {button}
    </Tooltip>
  );
}

// ─── Floating Toolbar ────────────────────────────────────────────────────────

function FloatingToolbar() {
  const SHOW_DELAY_MS = 120;

  const [editor] = useLexicalComposerContext();
  const toolbarRef = useRef<HTMLDivElement>(null);
  const linkPopoverRef = useRef<HTMLDivElement>(null);
  const linkTextInputRef = useRef<HTMLInputElement>(null);
  const linkUrlInputRef = useRef<HTMLInputElement>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [formats, setFormats] = useState<Set<TextFormatType>>(new Set());
  const animationFrameRef = useRef<number | null>(null);
  const showTimerRef = useRef<number | null>(null);
  const [isLinkPopoverOpen, setIsLinkPopoverOpen] = useState(false);
  const [linkPopoverPlacement, setLinkPopoverPlacement] = useState<LinkPopoverPlacement>("below");
  const [linkText, setLinkText] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const savedLinkUrlRef = useRef("");
  const savedLinkNodeKeyRef = useRef<string | null>(null);

  const savedSelectionRef = useRef<null | {
    anchorKey: string;
    anchorOffset: number;
    anchorType: "text" | "element";
    focusKey: string;
    focusOffset: number;
    focusType: "text" | "element";
  }>(null);
  /**
   * Timestamp of last format action. While this is recent (< 300ms),
   * ALL position updates are suppressed — both from SELECTION_CHANGE_COMMAND
   * and registerUpdateListener — so the toolbar stays perfectly still.
   */
  const positionLockedUntil = useRef(0);
  // Track whether the toolbar just appeared (for entrance animation)
  const wasVisible = useRef(false);

  /** True while the position is frozen after a format toggle. */
  const isPositionLocked = useCallback(() => {
    return Date.now() < positionLockedUntil.current;
  }, []);

  /**
   * Reads active formats from the current selection WITHOUT moving the toolbar.
   */
  const updateFormats = useCallback(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || selection.isCollapsed()) {
      // Only hide if we're not in a position-lock window (format may
      // temporarily collapse the selection during node splits)
      if (!isPositionLocked()) {
        setIsVisible(false);
        setIsLinkPopoverOpen(false);
      }
      return;
    }

    const activeFormats = new Set<TextFormatType>();
    if (selection.hasFormat("bold")) activeFormats.add("bold");
    if (selection.hasFormat("italic")) activeFormats.add("italic");
    if (selection.hasFormat("underline")) activeFormats.add("underline");
    if (selection.hasFormat("strikethrough")) activeFormats.add("strikethrough");
    if (selection.hasFormat("code")) activeFormats.add("code");
    setFormats(activeFormats);
  }, [isPositionLocked]);

  /**
   * Measures the DOM selection rect and repositions the toolbar.
   * Skipped entirely while the position is locked.
   */
  const updatePosition = useCallback(() => {
    if (isPositionLocked()) return;

    const editorRoot = editor.getRootElement();

    if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = requestAnimationFrame(() => {
      if (isPositionLocked()) return;

      const rect = getSelectionRectWithinRoot(editorRoot);
      if (!rect || rect.width === 0) {
        if (showTimerRef.current !== null) {
          window.clearTimeout(showTimerRef.current);
          showTimerRef.current = null;
        }
        setIsVisible(false);
        setIsLinkPopoverOpen(false);
        return;
      }

      const toolbar = toolbarRef.current;
      const toolbarWidth = toolbar?.offsetWidth ?? 320;
      const toolbarHeight = toolbar?.offsetHeight ?? 40;
      const GAP = 8;

      let top = rect.top - toolbarHeight - GAP;
      let left = rect.left + rect.width / 2 - toolbarWidth / 2;

      if (top < GAP) {
        top = rect.bottom + GAP;
      }

      const maxLeft = window.innerWidth - toolbarWidth - GAP;
      left = Math.max(GAP, Math.min(left, maxLeft));

      setPosition({ top, left });

      if (isVisible) {
        setIsVisible(true);
        return;
      }

      if (showTimerRef.current !== null) {
        window.clearTimeout(showTimerRef.current);
      }

      showTimerRef.current = window.setTimeout(() => {
        setIsVisible(true);
        showTimerRef.current = null;
      }, SHOW_DELAY_MS);
    });
  }, [SHOW_DELAY_MS, editor, isPositionLocked, isVisible]);

  const canShowLinkPopover = useMemo(() => {
    return isVisible && isLinkPopoverOpen;
  }, [isVisible, isLinkPopoverOpen]);

  useEffect(() => {
    if (!canShowLinkPopover) return;

    // Wait until the form is mounted and the editor has finished handling Cmd+K.
    const frame = requestAnimationFrame(() => {
      linkTextInputRef.current?.focus();
      linkTextInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [canShowLinkPopover]);

  // Listen for selection changes → reposition + update formats
  useEffect(() => {
    return editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => {
        editor.getEditorState().read(() => {
          updateFormats();
          updatePosition();
        });
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
  }, [editor, updateFormats, updatePosition]);

  // On any editor update → update button active-states; reposition only if unlocked
  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        updateFormats();
        updatePosition();
      });
    });
  }, [editor, updateFormats, updatePosition]);

  // Hide on mouse-down outside the toolbar
  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const clickedInsideToolbar = !!toolbarRef.current?.contains(target);
      const clickedInsidePopover = !!linkPopoverRef.current?.contains(target);

      if (!clickedInsideToolbar && !clickedInsidePopover) {
        setIsLinkPopoverOpen(false);
        requestAnimationFrame(() => {
          editor.getEditorState().read(() => {
            updateFormats();
            updatePosition();
          });
        });
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [editor, updateFormats, updatePosition]);

  // Close popover on Escape
  useEffect(() => {
    if (!isLinkPopoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setIsLinkPopoverOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isLinkPopoverOpen]);

  // Keep the complete link form inside the viewport. Measure the real popover
  // after it mounts, then re-evaluate on resize or toolbar repositioning.
  useLayoutEffect(() => {
    if (!isLinkPopoverOpen) return;

    const updatePopoverPlacement = () => {
      const toolbarRect = toolbarRef.current?.getBoundingClientRect();
      if (!toolbarRect) return;

      const popoverHeight = linkPopoverRef.current?.offsetHeight
        ?? LINK_POPOVER_ESTIMATED_HEIGHT;
      setLinkPopoverPlacement(getLinkPopoverPlacement(
        toolbarRect.top,
        toolbarRect.bottom,
        popoverHeight,
        window.innerHeight,
      ));
    };

    updatePopoverPlacement();
    window.addEventListener("resize", updatePopoverPlacement);
    return () => window.removeEventListener("resize", updatePopoverPlacement);
  }, [isLinkPopoverOpen, position.left, position.top]);

  // Cleanup animation frame on unmount
  useEffect(() => {
    return () => {
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
      if (showTimerRef.current !== null) {
        window.clearTimeout(showTimerRef.current);
      }
    };
  }, []);

  // Track visibility transitions for entrance animation
  useEffect(() => {
    wasVisible.current = isVisible;
  }, [isVisible]);

  // ── Format handlers ──

  /** Lock position for 300ms to absorb all cascading events from the format change. */
  const lockPosition = useCallback(() => {
    positionLockedUntil.current = Date.now() + 300;
  }, []);

  const toggleFormat = useCallback(
    (format: TextFormatType) => {
      lockPosition();
      if (format === "code") {
        editor.update(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;

          const selectedText = selection.getTextContent();
          const isMultiLine = selectedText.includes("\n");
          if (!isMultiLine) {
            editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
            return;
          }

          const codeNode = $createCodeNode();
          codeNode.append($createTextNode(selectedText));
          selection.insertNodes([codeNode]);
          codeNode.selectEnd();
        });
        return;
      }

      editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
    },
    [editor, lockPosition],
  );

  const openLinkPopover = useCallback(() => {
    const editorRoot = editor.getRootElement();
    const rect = getSelectionRectWithinRoot(editorRoot);
    if (rect) {
      const toolbar = toolbarRef.current;
      const toolbarWidth = toolbar?.offsetWidth ?? 320;
      const toolbarHeight = toolbar?.offsetHeight ?? 40;
      const GAP = 8;

      let top = rect.top - toolbarHeight - GAP;
      let left = rect.left + rect.width / 2 - toolbarWidth / 2;

      if (top < GAP) {
        top = rect.bottom + GAP;
      }

      const maxLeft = window.innerWidth - toolbarWidth - GAP;
      left = Math.max(GAP, Math.min(left, maxLeft));
      setPosition({ top, left });
      setLinkPopoverPlacement(getLinkPopoverPlacement(
        top,
        top + toolbarHeight,
        LINK_POPOVER_ESTIMATED_HEIGHT,
        window.innerHeight,
      ));
    }

    lockPosition();

    editor.getEditorState().read(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) {
        savedSelectionRef.current = null;
        setLinkText("");
        setLinkUrl("");
        savedLinkUrlRef.current = "";
        savedLinkNodeKeyRef.current = null;
      } else {
        savedSelectionRef.current = {
          anchorKey: selection.anchor.key,
          anchorOffset: selection.anchor.offset,
          anchorType: selection.anchor.type,
          focusKey: selection.focus.key,
          focusOffset: selection.focus.offset,
          focusType: selection.focus.type,
        };

        const selectedText = selection.getTextContent().trim();
        setLinkText(selectedText);

        const nodes = selection.getNodes();
        const existingLinkUrl = nodes
          .map((node) => getNearestLinkUrlFromNode(node))
          .find((url): url is string => typeof url === "string" && url.length > 0) ?? "";
        setLinkUrl(existingLinkUrl);
        savedLinkUrlRef.current = existingLinkUrl;
        savedLinkNodeKeyRef.current = getSelectedSingleLinkNodeKey(selection);
      }
    });

    setIsVisible(true);
    setIsLinkPopoverOpen(true);
  }, [editor, lockPosition]);

  useEffect(() => {
    return editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event: KeyboardEvent) => {
        if (
          event.key.toLowerCase() !== "k" ||
          !event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        ) {
          return false;
        }

        let hasSelectedText = false;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          hasSelectedText =
            $isRangeSelection(selection) &&
            !selection.isCollapsed() &&
            selection.getTextContent().trim().length > 0;
        });

        if (!hasSelectedText) return false;

        event.preventDefault();
        event.stopPropagation();
        openLinkPopover();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, openLinkPopover]);

  const applyLink = useCallback(() => {
    const text = linkText.trim();
    const typedUrl = linkUrl.trim();
    const url = typedUrl || savedLinkUrlRef.current.trim();
    if (!url) return;

    const saved = savedSelectionRef.current;

    // Close popover first so it doesn't interfere with focus
    setIsLinkPopoverOpen(false);
    setLinkUrl("");
    savedLinkUrlRef.current = "";

    // Signal downstream save logic that this toolbar action is user-initiated
    // even though focus is currently in the floating popover input.
    window.dispatchEvent(new CustomEvent("notes-editor-explicit-user-edit"));

    console.debug("[FloatingToolbarLinkDebug] apply:start", {
      text,
      typedUrl,
      resolvedUrl: url,
      hasSavedSelection: !!saved,
      savedLinkNodeKey: savedLinkNodeKeyRef.current,
    });

    lockPosition();

    // Use editor.update with discrete tag to ensure immediate execution
    editor.update(
      () => {
        const savedLinkNodeKey = savedLinkNodeKeyRef.current;
        if (savedLinkNodeKey) {
          const existingNode = $getNodeByKey(savedLinkNodeKey);
          if (existingNode && $isLinkNode(existingNode)) {
            let nextText = text;
            let nextUrl = url;
            const beforeText = existingNode.getTextContent();
            const beforeUrl = existingNode.getURL();

            const currentText = existingNode.getTextContent().trim();
            const textUnchanged = !nextText || nextText === currentText;

            // If URL input looks like plain label text (not URL-like) while
            // Text input is unchanged, interpret URL input as label text.
            if (typedUrl && !isLikelyLinkTarget(typedUrl) && textUnchanged) {
              nextText = typedUrl;
              nextUrl = savedLinkUrlRef.current.trim() || beforeUrl;
              console.debug("[FloatingToolbarLinkDebug] apply:interpreted-url-input-as-label", {
                typedUrl,
                currentText,
                keptUrl: nextUrl,
              });
            }

            if (nextText && nextText !== currentText) {
              // Replace the entire link node instead of clearing selected
              // children, which can invalidate the active selection.
              $getRoot().selectEnd();

              const replacementLinkNode = $createLinkNode(nextUrl || beforeUrl);
              const replacementTextNode = $createTextNode(nextText);
              replacementLinkNode.append(replacementTextNode);
              existingNode.replace(replacementLinkNode);
              replacementTextNode.select(0, nextText.length);
            } else {
              // Keep selection valid even when only URL changes.
              existingNode.selectEnd();
            }

            if (nextUrl && nextUrl !== beforeUrl) {
              existingNode.setURL(nextUrl);
            }

            console.debug("[FloatingToolbarLinkDebug] apply:updated-existing-link", {
              nodeKey: savedLinkNodeKey,
              beforeText,
              beforeUrl,
              afterText: existingNode.getTextContent(),
              afterUrl: existingNode.getURL(),
              nextText,
              nextUrl,
            });
            return;
          }
        }

        // Step 1: Restore the saved selection
        if (saved) {
          const anchorNode = $getNodeByKey(saved.anchorKey);
          const focusNode = $getNodeByKey(saved.focusKey);
          if (anchorNode && focusNode) {
            const sel = $createRangeSelection();
            sel.anchor.set(saved.anchorKey, saved.anchorOffset, saved.anchorType);
            sel.focus.set(saved.focusKey, saved.focusOffset, saved.focusType);
            $setSelection(sel);
          }
        }

        let selection = $getSelection();

        // Step 2: If the selection is collapsed or gone, insert the label text
        // and select it so $toggleLink has something to wrap
        if (!$isRangeSelection(selection) || selection.isCollapsed()) {
          // Place caret at end of editor if no selection
          if (!$isRangeSelection(selection)) {
            $getRoot().selectEnd();
            selection = $getSelection();
            if (!$isRangeSelection(selection)) return;
          }
          // Insert the label text and select it
          const label = text || url;
          const textNode = $createTextNode(label);
          selection.insertNodes([textNode]);
          textNode.select(0, label.length);
        } else if (text && text !== selection.getTextContent().trim()) {
          // User changed the label text — replace selected text first,
          // then apply the link URL to the replacement text.
          selection.removeText();
          const textNode = $createTextNode(text);
          selection.insertNodes([textNode]);
          textNode.select(0, text.length);
        }

        // Step 3: Use Lexical's official $toggleLink to wrap the selection
        $toggleLink(url);

        const postSelection = $getSelection();
        console.debug("[FloatingToolbarLinkDebug] apply:toggle-link", {
          resultingSelectionText:
            $isRangeSelection(postSelection) ? postSelection.getTextContent() : null,
          url,
        });
      },
      { tag: "history-merge" },
    );

    // Re-focus the editor after React re-renders the closed popover
    requestAnimationFrame(() => {
      editor.focus();
    });
  }, [editor, linkText, linkUrl, lockPosition]);

  const cancelLink = useCallback(() => {
    setIsLinkPopoverOpen(false);
    setLinkUrl("");
    savedLinkUrlRef.current = "";
    savedLinkNodeKeyRef.current = null;

    requestAnimationFrame(() => {
      editor.focus();
    });
  }, [editor]);

  const handleBulletList = useCallback(() => {
    lockPosition();
    editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined);
  }, [editor, lockPosition]);

  const handleNumberedList = useCallback(() => {
    lockPosition();
    editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined);
  }, [editor, lockPosition]);

  const handleClearFormatting = useCallback(() => {
    lockPosition();
    setIsLinkPopoverOpen(false);
    editor.update($clearFormatting);
  }, [editor, lockPosition]);

  // ── Render ──

  if (!isVisible) return null;

  // Only play the entrance animation when the toolbar first appears
  const isEntering = !wasVisible.current;

  return createPortal(
    <div
      ref={toolbarRef}
      className={`floating-toolbar${isEntering ? " floating-toolbar-enter" : ""}`}
      role="toolbar"
      aria-label="Text formatting"
      style={{
        transform: `translate3d(${position.left}px, ${position.top}px, 0)`,
      }}
    >
      <div className="floating-toolbar-group">
        <ToolbarButton
          icon={<BoldIcon />}
          label="Bold"
          shortcut="⌘B"
          isActive={formats.has("bold")}
          onClick={() => toggleFormat("bold")}
        />
        <ToolbarButton
          icon={<ItalicIcon />}
          label="Italic"
          shortcut="⌘I"
          isActive={formats.has("italic")}
          onClick={() => toggleFormat("italic")}
        />
        <ToolbarButton
          icon={<UnderlineIcon />}
          label="Underline"
          shortcut="⌘U"
          isActive={formats.has("underline")}
          onClick={() => toggleFormat("underline")}
        />
        <ToolbarButton
          icon={<StrikethroughIcon />}
          label="Strikethrough"
          isActive={formats.has("strikethrough")}
          onClick={() => toggleFormat("strikethrough")}
        />
      </div>

      <span className="floating-toolbar-divider" />

      <div className="floating-toolbar-group">
        <ToolbarButton
          icon={<CodeIcon />}
          label="Inline code"
          isActive={formats.has("code")}
          onClick={() => toggleFormat("code")}
        />
        <ToolbarButton
          icon={<LinkIcon />}
          label="Insert link"
          shortcut="⌘K"
          onClick={openLinkPopover}
        />
      </div>

      <span className="floating-toolbar-divider" />

      <div className="floating-toolbar-group">
        <ToolbarButton
          icon={<BulletListIcon />}
          label="Bullet list"
          onClick={handleBulletList}
        />
        <ToolbarButton
          icon={<NumberedListIcon />}
          label="Numbered list"
          onClick={handleNumberedList}
        />
      </div>

      <span className="floating-toolbar-divider" />

      <ToolbarButton
        icon={<ClearFormattingIcon />}
        label="Clear formatting"
        onClick={handleClearFormatting}
      />

      {canShowLinkPopover && (
        <div
          ref={linkPopoverRef}
          className={`floating-toolbar-popover floating-toolbar-popover--${linkPopoverPlacement}`}
          role="dialog"
          aria-label="Insert link"
          onMouseDown={(e) => {
            // Prevent editor selection changes when interacting with the popover.
            e.stopPropagation();
          }}
        >
          <div className="floating-toolbar-popover__row">
            <input
              ref={linkTextInputRef}
              className="floating-toolbar-input"
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              placeholder="Text"
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  linkUrlInputRef.current?.focus();
                  linkUrlInputRef.current?.select();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelLink();
                }
              }}
            />
          </div>

          <div className="floating-toolbar-popover__row">
            <input
              ref={linkUrlInputRef}
              className="floating-toolbar-input"
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              placeholder="Paste link"
              inputMode="url"
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyLink();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelLink();
                }
              }}
            />
          </div>

          <div className="floating-toolbar-popover__actions">
            <button
              type="button"
              className="floating-toolbar-popover__btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={cancelLink}
            >
              Cancel
            </button>
            <button
              type="button"
              className="floating-toolbar-popover__btn floating-toolbar-popover__btn--primary"
              onMouseDown={(e) => e.preventDefault()}
              onClick={applyLink}
              disabled={!(linkUrl.trim() || savedLinkUrlRef.current.trim())}
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

// ─── Plugin wrapper (exported) ───────────────────────────────────────────────

export function FloatingToolbarPlugin() {
  return <FloatingToolbar />;
}
