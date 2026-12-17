import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import "../notes/FloatingToolbar.css";
import { ShortcutChip } from "../ShortcutChip";
import { Tooltip } from "../Tooltip";

type SelectionRange = { start: number; end: number };

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getTextareaCaretRect(textarea: HTMLTextAreaElement, caretIndex: number): DOMRect | null {
  const computed = window.getComputedStyle(textarea);
  const rect = textarea.getBoundingClientRect();
  const value = textarea.value;
  const before = value.slice(0, clamp(caretIndex, 0, value.length));

  // Mirror div – positioned offscreen but measurable.
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "fixed";
  mirror.style.left = "-99999px";
  mirror.style.top = "0";
  mirror.style.visibility = "hidden";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordWrap = "break-word";
  mirror.style.overflowWrap = "break-word";
  mirror.style.boxSizing = computed.boxSizing;
  mirror.style.width = `${rect.width}px`;
  mirror.style.fontFamily = computed.fontFamily;
  mirror.style.fontSize = computed.fontSize;
  mirror.style.fontWeight = computed.fontWeight;
  mirror.style.letterSpacing = computed.letterSpacing;
  mirror.style.lineHeight = computed.lineHeight;
  mirror.style.padding = computed.padding;
  mirror.style.border = computed.border;

  // Account for scroll inside textarea.
  mirror.style.transform = `translateY(${-textarea.scrollTop}px)`;

  const span = document.createElement("span");
  span.innerHTML = "\u200b";

  // Use innerHTML to preserve newlines/spaces reliably.
  mirror.innerHTML = escapeHtml(before);
  mirror.appendChild(span);
  document.body.appendChild(mirror);

  const spanRect = span.getBoundingClientRect();
  const mirrorRect = mirror.getBoundingClientRect();
  document.body.removeChild(mirror);

  // Translate from mirror-space to textarea-space.
  const x = rect.left + (spanRect.left - mirrorRect.left);
  const y = rect.top + (spanRect.top - mirrorRect.top);

  // Provide a small rect at caret location.
  return new DOMRect(x, y, 1, parseFloat(computed.lineHeight || "16"));
}

// ─── Inline SVG icons (matched to Lexical floating toolbar) ────────────────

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

function ToolbarButton({
  icon,
  label,
  isActive,
  onMouseDown,
  shortcut,
}: {
  icon: ReactNode;
  label: string;
  isActive?: boolean;
  onMouseDown: (e: ReactMouseEvent) => void;
  shortcut?: string;
}) {
  const button = (
    <button
      type="button"
      className={`floating-toolbar-btn${isActive ? " active" : ""}`}
      aria-label={label}
      onMouseDown={onMouseDown}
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

function isWrapped(value: string, range: SelectionRange, left: string, right: string): boolean {
  const before = value.slice(0, range.start);
  const selected = value.slice(range.start, range.end);
  const after = value.slice(range.end);
  if (!selected) return false;
  return before.endsWith(left) && after.startsWith(right);
}

function toggleWrap(value: string, range: SelectionRange, left: string, right: string): { next: string; nextRange: SelectionRange } {
  const { start, end } = range;
  if (start === end) {
    const insert = `${left}${right}`;
    const next = value.slice(0, start) + insert + value.slice(end);
    const caret = start + left.length;
    return { next, nextRange: { start: caret, end: caret } };
  }

  const before = value.slice(0, start);
  const selected = value.slice(start, end);
  const after = value.slice(end);

  if (before.endsWith(left) && after.startsWith(right)) {
    const next = before.slice(0, -left.length) + selected + after.slice(right.length);
    return {
      next,
      nextRange: { start: start - left.length, end: end - left.length },
    };
  }

  const next = before + left + selected + right + after;
  return {
    next,
    nextRange: { start: start + left.length, end: end + left.length },
  };
}

function toggleCode(value: string, range: SelectionRange): { next: string; nextRange: SelectionRange } {
  const selected = value.slice(range.start, range.end);
  const isMultiLine = selected.includes("\n");
  if (!selected) {
    return toggleWrap(value, range, "`", "`");
  }
  if (isMultiLine) {
    const fencedLeft = "```\n";
    const fencedRight = "\n```";
    return toggleWrap(value, range, fencedLeft, fencedRight);
  }
  return toggleWrap(value, range, "`", "`");
}

function toggleListPrefix(value: string, range: SelectionRange, prefix: string): { next: string; nextRange: SelectionRange } {
  const start = range.start;
  const end = range.end;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = value.indexOf("\n", end);
  const sliceEnd = lineEnd === -1 ? value.length : lineEnd;
  const block = value.slice(lineStart, sliceEnd);
  const lines = block.split("\n");

  const allPrefixed = lines.every((line) => line.startsWith(prefix) || line.trim().length === 0);
  const nextLines = lines.map((line) => {
    if (line.trim().length === 0) return line;
    if (allPrefixed) return line.startsWith(prefix) ? line.slice(prefix.length) : line;
    return line.startsWith(prefix) ? line : `${prefix}${line}`;
  });
  const nextBlock = nextLines.join("\n");
  const next = value.slice(0, lineStart) + nextBlock + value.slice(sliceEnd);

  // Keep selection covering same visual block.
  const deltaPerLine = allPrefixed ? -prefix.length : prefix.length;
  const affectedLines = lines.filter((l) => l.trim().length > 0).length;
  const delta = deltaPerLine * affectedLines;

  return {
    next,
    nextRange: {
      start: start + (allPrefixed ? (value.slice(lineStart, start).startsWith(prefix) ? -prefix.length : 0) : 0),
      end: end + delta,
    },
  };
}

export function FloatingMarkdownToolbar({
  textareaRef,
  value,
  onChange,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (next: string) => void;
}) {
  const [isVisible, setIsVisible] = useState(false);
  const [isEntering, setIsEntering] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [selection, setSelection] = useState<SelectionRange>({ start: 0, end: 0 });

  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkText, setLinkText] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const savedSelectionRef = useRef<SelectionRange | null>(null);
  const linkTextInputRef = useRef<HTMLInputElement | null>(null);
  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);

  const updateFromTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const isFocused = document.activeElement === textarea;
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    const hasRange = isFocused && start !== end;

    if (!hasRange) {
      setIsVisible(false);
      setLinkPopoverOpen(false);
      return;
    }

    setSelection({ start, end });

    const caretRect = getTextareaCaretRect(textarea, start) ?? textarea.getBoundingClientRect();

    const toolbarWidth = 260;
    const x = clamp(caretRect.left + caretRect.width / 2 - toolbarWidth / 2, 8, window.innerWidth - toolbarWidth - 8);
    const y = clamp(caretRect.top - 44, 8, window.innerHeight - 44 - 8);
    setPosition({ x, y });
    setIsVisible(true);
    setIsEntering(true);
    window.setTimeout(() => setIsEntering(false), 160);
  }, [textareaRef]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const onSelectionChange = () => updateFromTextarea();
    const onScroll = () => updateFromTextarea();
    const onResize = () => updateFromTextarea();
    const onBlur = () => {
      setIsVisible(false);
      setLinkPopoverOpen(false);
    };

    document.addEventListener("selectionchange", onSelectionChange);
    textarea.addEventListener("keyup", onSelectionChange);
    textarea.addEventListener("mouseup", onSelectionChange);
    textarea.addEventListener("scroll", onScroll);
    textarea.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);

    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      textarea.removeEventListener("keyup", onSelectionChange);
      textarea.removeEventListener("mouseup", onSelectionChange);
      textarea.removeEventListener("scroll", onScroll);
      textarea.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [textareaRef, updateFromTextarea]);

  const applyChange = useCallback(
    (next: string, nextRange: SelectionRange) => {
      onChange(next);

      // Restore focus & selection after React state update.
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextRange.start, nextRange.end);
        updateFromTextarea();
      });
    },
    [onChange, textareaRef, updateFromTextarea]
  );

  const active = useMemo(() => {
    return {
      bold: isWrapped(value, selection, "**", "**"),
      italic: isWrapped(value, selection, "*", "*"),
      underline: isWrapped(value, selection, "<u>", "</u>"),
      strike: isWrapped(value, selection, "~~", "~~"),
      codeInline: isWrapped(value, selection, "`", "`") || isWrapped(value, selection, "```\n", "\n```"),
    };
  }, [selection, value]);

  const onBold = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleWrap(value, selection, "**", "**");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onItalic = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleWrap(value, selection, "*", "*");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onUnderline = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleWrap(value, selection, "<u>", "</u>");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onStrike = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleWrap(value, selection, "~~", "~~");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onCode = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleCode(value, selection);
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onBullets = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const result = toggleListPrefix(value, selection, "- ");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const onNumbers = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      // Keep it simple: 1. prefix on each line.
      const result = toggleListPrefix(value, selection, "1. ");
      applyChange(result.next, result.nextRange);
    },
    [applyChange, selection, value]
  );

  const openLinkPopoverForSelection = useCallback(
    (range: SelectionRange, toggle = false) => {
      if (range.start === range.end) return;

      savedSelectionRef.current = range;
      setSelection(range);
      const selected = value.slice(range.start, range.end).trim();
      setLinkText(selected);
      setLinkUrl("");
      setLinkPopoverOpen((open) => (toggle ? !open : true));
      setIsVisible(true);
      updateFromTextarea();

      requestAnimationFrame(() => {
        linkTextInputRef.current?.focus();
        linkTextInputRef.current?.select();
      });
    },
    [updateFromTextarea, value]
  );

  const onOpenLinkPopover = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      openLinkPopoverForSelection(selection, true);
    },
    [openLinkPopoverForSelection, selection]
  );

  const onApplyLink = useCallback(() => {
    const textarea = textareaRef.current;
    const saved = savedSelectionRef.current;
    if (!textarea || !saved) return;

    const url = linkUrl.trim();
    if (!url) return;

    const selected = value.slice(saved.start, saved.end).trim();
    const text = linkText.trim() || selected || url;
    const insert = `[${text}](${url})`;

    const next = value.slice(0, saved.start) + insert + value.slice(saved.end);
    const nextRange: SelectionRange = {
      start: saved.start + 1,
      end: saved.start + 1 + text.length,
    };

    setLinkPopoverOpen(false);
    setLinkText("");
    setLinkUrl("");
    applyChange(next, nextRange);
  }, [applyChange, linkText, linkUrl, textareaRef, value]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "k" ||
        !event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        document.activeElement !== textarea
      ) {
        return;
      }

      const start = textarea.selectionStart ?? 0;
      const end = textarea.selectionEnd ?? 0;
      if (start === end || value.slice(start, end).trim().length === 0) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      openLinkPopoverForSelection({ start, end });
    };

    textarea.addEventListener("keydown", onKeyDown);
    return () => textarea.removeEventListener("keydown", onKeyDown);
  }, [openLinkPopoverForSelection, textareaRef, value]);

  if (!isVisible) return null;

  return createPortal(
    <div
      className={`floating-toolbar${isEntering ? " floating-toolbar-enter" : ""}`}
      style={{ transform: `translate3d(${position.x}px, ${position.y}px, 0)` }}
      role="toolbar"
      aria-label="Markdown formatting"
      onMouseDown={(e) => {
        // Prevent losing textarea selection.
        e.preventDefault();
      }}
    >
      <div className="floating-toolbar-group">
        <ToolbarButton icon={<BoldIcon />} label="Bold" shortcut="⌘B" isActive={active.bold} onMouseDown={onBold} />
        <ToolbarButton icon={<ItalicIcon />} label="Italic" shortcut="⌘I" isActive={active.italic} onMouseDown={onItalic} />
        <ToolbarButton icon={<UnderlineIcon />} label="Underline" shortcut="⌘U" isActive={active.underline} onMouseDown={onUnderline} />
        <ToolbarButton icon={<StrikethroughIcon />} label="Strikethrough" isActive={active.strike} onMouseDown={onStrike} />
      </div>

      <span className="floating-toolbar-divider" />

      <div className="floating-toolbar-group">
        <ToolbarButton icon={<LinkIcon />} label="Insert link" shortcut="⌘K" onMouseDown={onOpenLinkPopover} />
      </div>

      <span className="floating-toolbar-divider" />

      <div className="floating-toolbar-group">
        <ToolbarButton icon={<BulletListIcon />} label="Bullet list" onMouseDown={onBullets} />
        <ToolbarButton icon={<NumberedListIcon />} label="Numbered list" onMouseDown={onNumbers} />
        <ToolbarButton icon={<CodeIcon />} label="Code" shortcut="⌘E" isActive={active.codeInline} onMouseDown={onCode} />
      </div>

      {linkPopoverOpen && (
        <div className="floating-toolbar-popover" onMouseDown={(e) => e.preventDefault()}>
          <div className="floating-toolbar-popover__row">
            <input
              ref={linkTextInputRef}
              className="floating-toolbar-input"
              placeholder="Text"
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  linkUrlInputRef.current?.focus();
                  linkUrlInputRef.current?.select();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setLinkPopoverOpen(false);
                }
              }}
            />
          </div>

          <div className="floating-toolbar-popover__row">
            <input
              ref={linkUrlInputRef}
              className="floating-toolbar-input"
              placeholder="https://example.com"
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onApplyLink();
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setLinkPopoverOpen(false);
                }
              }}
            />
          </div>

          <div className="floating-toolbar-popover__actions">
            <button
              type="button"
              className="floating-toolbar-popover__btn"
              onMouseDown={(e) => {
                e.preventDefault();
                setLinkPopoverOpen(false);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="floating-toolbar-popover__btn floating-toolbar-popover__btn--primary"
              disabled={!linkUrl.trim()}
              onMouseDown={(e) => {
                e.preventDefault();
                onApplyLink();
              }}
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
}
