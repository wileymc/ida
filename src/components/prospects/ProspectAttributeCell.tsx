import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { FiCheck, FiExternalLink, FiX } from "react-icons/fi";
import {
  parseProspectBoolean,
  splitProspectListValue,
  type ProspectAttributeDisplayType,
} from "../../lib/prospects";

interface ProspectAttributeCellProps {
  attributeKey: string;
  disabled?: boolean;
  displayType: ProspectAttributeDisplayType;
  onCommit: (value: string) => void | Promise<void>;
  value: string;
}

const compactNumber = (value: string): string => {
  const number = Number(
    value
      .replace(/[$€£¥,%]/g, "")
      .replace(/\s*(?:usd|eur|gbp|jpy)$/i, "")
      .replace(/,/g, ""),
  );
  if (!Number.isFinite(number)) return value;
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: Math.abs(number) >= 1_000 ? 1 : 2,
    notation: Math.abs(number) >= 1_000 ? "compact" : "standard",
  }).format(number);
};

const compactCurrency = (value: string): string => {
  const symbol = /(?:€|eur)/i.test(value)
    ? "€"
    : /(?:£|gbp)/i.test(value)
      ? "£"
      : /(?:¥|jpy)/i.test(value)
        ? "¥"
        : "$";
  return `${symbol}${compactNumber(value)}`;
};

const compactDate = (value: string): string => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(/^\d{4}-\d{1,2}-\d{1,2}$/.test(value) ? { timeZone: "UTC" } : {}),
  }).format(date);
};

const urlLabel = (value: string): string => {
  try {
    const url = new URL(
      /^https?:\/\//i.test(value) ? value : `https://${value}`,
    );
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.hostname.replace(/^www\./, "")}${path}`;
  } catch {
    return value;
  }
};

const urlHref = (value: string): string =>
  /^https?:\/\//i.test(value) ? value : `https://${value}`;

const getEditorStyle = (
  rect: DOMRect,
  displayType: ProspectAttributeDisplayType,
): CSSProperties => {
  const width = displayType === "text" || displayType === "list" ? 340 : 280;
  const estimatedHeight =
    displayType === "text" || displayType === "list" ? 260 : 170;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const top =
    rect.bottom + 6 + estimatedHeight <= window.innerHeight
      ? rect.bottom + 6
      : Math.max(8, rect.top - estimatedHeight - 6);
  return { left, top, width };
};

function AttributeValue({
  attributeKey,
  displayType,
  value,
}: Pick<ProspectAttributeCellProps, "attributeKey" | "displayType" | "value">) {
  if (!value.trim()) {
    return <span className="prospects-attribute-value--empty">—</span>;
  }

  if (displayType === "boolean") {
    const booleanValue = parseProspectBoolean(value);
    return (
      <span
        className={`prospects-attribute-boolean prospects-attribute-boolean--${booleanValue ? "true" : "false"}`}
      >
        {booleanValue ? <FiCheck /> : <FiX />}
        {booleanValue ? "Yes" : "No"}
      </span>
    );
  }

  if (displayType === "list") {
    const items = splitProspectListValue(value, attributeKey);
    return (
      <span className="prospects-attribute-chips">
        {items.slice(0, 2).map((item, index) => (
          <span key={`${item}-${index}`}>{item}</span>
        ))}
        {items.length > 2 ? <b>+{items.length - 2}</b> : null}
      </span>
    );
  }

  if (displayType === "url") {
    return (
      <span className="prospects-attribute-url">
        <FiExternalLink />
        <span>{urlLabel(value)}</span>
      </span>
    );
  }

  const formattedValue =
    displayType === "number"
      ? compactNumber(value)
      : displayType === "currency"
        ? compactCurrency(value)
        : displayType === "date"
          ? compactDate(value)
          : displayType === "percentage"
            ? `${compactNumber(value)}%`
            : value.replace(/\s+/g, " ").trim();

  return (
    <span
      className={`prospects-attribute-value prospects-attribute-value--${displayType}`}
    >
      {formattedValue}
    </span>
  );
}

export function ProspectAttributeCell({
  attributeKey,
  disabled = false,
  displayType,
  onCommit,
  value,
}: ProspectAttributeCellProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const editorControlRef = useRef<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null
  >(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [draft, setDraft] = useState(value);
  const [editorStyle, setEditorStyle] = useState<CSSProperties | null>(null);
  const setEditorControlRef = (
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
  ) => {
    editorControlRef.current = element;
  };

  useEffect(() => {
    if (!isOpen) setDraft(value);
  }, [isOpen, value]);

  useEffect(() => {
    if (!isOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        editorRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    let repositionFrame = 0;
    const repositionEditor = () => {
      window.cancelAnimationFrame(repositionFrame);
      repositionFrame = window.requestAnimationFrame(() => {
        const rect = triggerRef.current?.getBoundingClientRect();
        if (!rect) {
          setIsOpen(false);
          return;
        }
        setEditorStyle(getEditorStyle(rect, displayType));
      });
    };
    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", repositionEditor);
    window.addEventListener("scroll", repositionEditor, true);
    return () => {
      window.cancelAnimationFrame(repositionFrame);
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", repositionEditor);
      window.removeEventListener("scroll", repositionEditor, true);
    };
  }, [displayType, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const focusFrame = window.requestAnimationFrame(() => {
      editorControlRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(focusFrame);
  }, [isOpen]);

  const openEditor = () => {
    if (disabled) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setDraft(value);
    setEditorStyle(getEditorStyle(rect, displayType));
    setIsOpen(true);
  };

  const save = async () => {
    if (isSaving) return;
    if (draft === value) {
      setIsOpen(false);
      return;
    }
    setIsSaving(true);
    try {
      await onCommit(draft.trim());
      setIsOpen(false);
    } finally {
      setIsSaving(false);
    }
  };

  const handleEditorKeyDown = (
    event: KeyboardEvent<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >,
  ) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      setIsOpen(false);
      return;
    }
    const isMultiline = displayType === "text" || displayType === "list";
    if (
      event.key === "Enter" &&
      (!isMultiline || event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        className={`prospects-attribute-cell prospects-attribute-cell--${displayType}`}
        type="button"
        onClick={openEditor}
        disabled={disabled}
        aria-expanded={isOpen}
        title={`View or edit ${attributeKey}`}
      >
        <AttributeValue
          attributeKey={attributeKey}
          displayType={displayType}
          value={value}
        />
      </button>
      {isOpen && editorStyle
        ? createPortal(
            <div
              ref={editorRef}
              className="prospects-attribute-editor"
              style={editorStyle}
              role="dialog"
              aria-label={`Edit ${attributeKey}`}
            >
              <div className="prospects-attribute-editor__header">
                <strong>{attributeKey}</strong>
                <span>{displayType}</span>
              </div>
              {displayType === "boolean" ? (
                <select
                  ref={setEditorControlRef}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleEditorKeyDown}
                >
                  <option value="">No value</option>
                  <option value="Yes">Yes</option>
                  <option value="No">No</option>
                </select>
              ) : displayType === "text" || displayType === "list" ? (
                <textarea
                  ref={setEditorControlRef}
                  rows={6}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleEditorKeyDown}
                />
              ) : (
                <input
                  ref={setEditorControlRef}
                  value={draft}
                  inputMode={
                    displayType === "number" ||
                    displayType === "currency" ||
                    displayType === "percentage"
                      ? "decimal"
                      : "text"
                  }
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleEditorKeyDown}
                />
              )}
              {displayType === "url" && draft.trim() ? (
                <a
                  className="prospects-attribute-editor__open-link"
                  href={urlHref(draft.trim())}
                  target="_blank"
                  rel="noreferrer"
                >
                  <FiExternalLink /> Open link
                </a>
              ) : null}
              <div className="prospects-attribute-editor__actions">
                <button
                  className="ui-btn-compact ui-btn-sm"
                  type="button"
                  onClick={() => setIsOpen(false)}
                >
                  Cancel
                </button>
                <button
                  className="ui-btn-compact ui-btn-sm is-primary"
                  type="button"
                  onClick={() => void save()}
                  disabled={isSaving}
                >
                  {isSaving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
