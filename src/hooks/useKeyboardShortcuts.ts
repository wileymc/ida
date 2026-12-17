import { useEffect, useRef } from "react";

export interface KeyboardShortcut {
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
  description: string;
  action: () => void;
  category: string;
}

interface UseKeyboardShortcutsOptions {
  shortcuts: KeyboardShortcut[];
  enabled?: boolean;
}

function hasSelectedTextInEditable(target: HTMLElement): boolean {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    const start = target.selectionStart ?? 0;
    const end = target.selectionEnd ?? 0;
    return start !== end;
  }

  const editableRoot = target.isContentEditable
    ? target
    : target.closest<HTMLElement>('[contenteditable="true"]');
  if (!editableRoot) return false;

  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return false;
  }

  const range = selection.getRangeAt(0);
  const commonAncestor = range.commonAncestorContainer;
  const commonNode =
    commonAncestor.nodeType === Node.TEXT_NODE
      ? commonAncestor.parentElement
      : commonAncestor;

  return !!commonNode && editableRoot.contains(commonNode);
}

export function useKeyboardShortcuts({
  shortcuts,
  enabled = true,
}: UseKeyboardShortcutsOptions) {
  // Use refs to avoid recreating the event listener on every render
  const shortcutsRef = useRef(shortcuts);
  const enabledRef = useRef(enabled);

  // Keep refs in sync
  useEffect(() => {
    shortcutsRef.current = shortcuts;
  }, [shortcuts]);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!enabledRef.current) return;

      // Check if we're in an editable element
      const target = event.target as HTMLElement;
      const lowerKey = event.key.toLowerCase();

      if (target.closest?.("[data-page-find-ignore='true'], [data-shortcut-recorder]")) {
        return;
      }

      if (
        document.body.hasAttribute("data-page-find-open") &&
        event.key === "Escape"
      ) {
        return;
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        lowerKey === "f"
      ) {
        return;
      }

      const isContentEditableTarget =
        target.isContentEditable ||
        !!target.closest?.('[contenteditable="true"]');
      const isInEditable =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        isContentEditableTarget;

      // When in editable elements, only allow:
      // - Escape (always)
      // - Shortcuts with meta/ctrl modifier (these are app-level shortcuts, not typing)
      if (isInEditable) {
        // Allow native clipboard and selection shortcuts (Cmd+C/V/X/A)
        if ((event.metaKey || event.ctrlKey) && ["v", "c", "x", "a"].includes(lowerKey)) {
          return;
        }
        // Allow native text formatting shortcuts (Cmd+B/I/U/Z) to pass through to editor
        if ((event.metaKey || event.ctrlKey) && !event.altKey && ["b", "i", "u", "z"].includes(lowerKey)) {
          return;
        }
        // Let editors claim Cmd+K for inserting links when text is selected.
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          lowerKey === "k" &&
          hasSelectedTextInEditable(target)
        ) {
          return;
        }
        const hasModifier = event.metaKey || event.ctrlKey;
        if (event.key !== "Escape" && !hasModifier) {
          return;
        }
      }

      for (const shortcut of shortcutsRef.current) {
        const ctrlMatch = shortcut.ctrl ? event.ctrlKey : !event.ctrlKey;
        const metaMatch = shortcut.meta ? event.metaKey : !event.metaKey;
        const shiftMatch = shortcut.shift ? event.shiftKey : !event.shiftKey;
        const altMatch = shortcut.alt ? event.altKey : !event.altKey;

        const modifierMatch = ctrlMatch && metaMatch && shiftMatch && altMatch;

        if (
          event.key.toLowerCase() === shortcut.key.toLowerCase() &&
          modifierMatch
        ) {
          event.preventDefault();
          shortcut.action();
          break;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []); // Empty deps - only register once
}

// Helper function to format shortcut for display
export function formatShortcut(shortcut: KeyboardShortcut): string {
  const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0;
  const parts: string[] = [];

  if (shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.meta) parts.push(isMac ? "⌘" : "Win");
  if (shortcut.shift) parts.push("⇧");
  if (shortcut.alt) parts.push(isMac ? "⌥" : "Alt");

  parts.push(shortcut.key.toUpperCase());

  return parts.join(isMac ? "" : "+");
}
