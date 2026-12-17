import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  PROSPECT_STATUSES,
  PROSPECT_STATUS_CONFIGS,
  type ProspectStatus,
} from "../../lib/prospects";
import { StageIcon, stageBadgeStyle } from "../StageIcon";
import { estimateMenuHeight } from "../shared/menuPosition";

interface ProspectStatusCellProps {
  disabled?: boolean;
  onChange: (status: ProspectStatus) => void | Promise<void>;
  status: ProspectStatus;
  variant?: "detail" | "table";
}

export function ProspectStatusCell({
  disabled = false,
  onChange,
  status,
  variant = "table",
}: ProspectStatusCellProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menuPosition, setMenuPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setIsOpen(false);
      triggerRef.current?.focus();
    };
    const closeOnViewportChange = () => setIsOpen(false);
    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [isOpen]);

  const openMenu = () => {
    if (disabled) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 170;
    const estimatedHeight = estimateMenuHeight(PROSPECT_STATUSES.length);
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - width - 8),
    );
    const top =
      rect.bottom + 4 + estimatedHeight <= window.innerHeight
        ? rect.bottom + 4
        : Math.max(8, rect.top - estimatedHeight - 4);
    setMenuPosition({ left, top });
    setIsOpen(true);
    const selectedIndex = PROSPECT_STATUSES.indexOf(status);
    setHighlightedIndex(selectedIndex);
    requestAnimationFrame(() => {
      optionRefs.current[selectedIndex]?.focus();
    });
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key === "Enter" ||
      event.key === " " ||
      event.key === "ArrowDown"
    ) {
      event.preventDefault();
      openMenu();
    }
  };

  const handleOptionKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (/^[1-9]$/.test(event.key)) {
      const shortcutIndex = Number(event.key) - 1;
      const shortcutStatus = PROSPECT_STATUSES[shortcutIndex];
      if (shortcutStatus) {
        event.preventDefault();
        selectStatus(shortcutStatus);
      }
      return;
    }

    if (
      event.key.length === 1 &&
      event.key !== " " &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      const key = event.key.toLowerCase();
      for (let offset = 1; offset <= PROSPECT_STATUSES.length; offset += 1) {
        const nextIndex = (index + offset) % PROSPECT_STATUSES.length;
        if (PROSPECT_STATUSES[nextIndex]?.toLowerCase().startsWith(key)) {
          setHighlightedIndex(nextIndex);
          optionRefs.current[nextIndex]?.focus();
          break;
        }
      }
      return;
    }

    let nextIndex: number | null = null;
    if (event.key === "ArrowDown") nextIndex = index + 1;
    if (event.key === "ArrowUp") nextIndex = index - 1;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = PROSPECT_STATUSES.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      const normalizedIndex =
        (nextIndex + PROSPECT_STATUSES.length) % PROSPECT_STATUSES.length;
      setHighlightedIndex(normalizedIndex);
      optionRefs.current[normalizedIndex]?.focus();
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectStatus(PROSPECT_STATUSES[index]);
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    }
  };

  const selectStatus = (nextStatus: ProspectStatus) => {
    setIsOpen(false);
    triggerRef.current?.focus();
    if (nextStatus !== status) void onChange(nextStatus);
  };

  const handleTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (isOpen) {
      setIsOpen(false);
      return;
    }
    openMenu();
  };

  const isNew = status === "New";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={
          variant === "detail"
            ? `account-panel__stage-trigger prospects-status-trigger ${isNew ? "account-panel__stage--empty" : ""}`
            : `account-row__stage stage-clickable prospects-status-trigger ${isNew ? "account-row__stage--no-stage" : ""}`
        }
        style={
          isNew ? undefined : stageBadgeStyle(status, PROSPECT_STATUS_CONFIGS)
        }
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={`Change prospect status from ${status}`}
      >
        <span>{status}</span>
      </button>
      {isOpen && menuPosition
        ? createPortal(
            <div
              ref={menuRef}
              className="inline-stage-dropdown prospects-status-dropdown"
              style={{
                left: menuPosition.left,
                top: menuPosition.top,
                width: 170,
              }}
              role="menu"
              aria-label="Change prospect status"
            >
              {PROSPECT_STATUSES.map((option, index) => (
                <button
                  key={option}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={option === status}
                  className={`inline-stage-dropdown__option ${option === status ? "inline-stage-dropdown__option--selected" : ""} ${highlightedIndex === index ? "inline-stage-dropdown__option--keyboard-active" : ""}`}
                  onClick={() => selectStatus(option)}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onFocus={() => setHighlightedIndex(index)}
                  onKeyDown={(event) => handleOptionKeyDown(event, index)}
                >
                  <span
                    className="inline-stage-dropdown__icon"
                    style={stageBadgeStyle(option, PROSPECT_STATUS_CONFIGS)}
                  >
                    <StageIcon
                      stage={option}
                      configs={PROSPECT_STATUS_CONFIGS}
                      size={14}
                    />
                  </span>
                  {option}
                  <span className="inline-stage-dropdown__shortcut">
                    {index + 1}
                  </span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
