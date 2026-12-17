import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../icons";
import { estimateMenuHeight } from "../shared/menuPosition";
import "./taskStatus.css";

export type TaskStatus = "backlog" | "todo" | "in_progress" | "done" | "canceled";

export const TASK_STATUS_OPTIONS: Array<{ value: TaskStatus; label: string }> = [
  { value: "backlog", label: "Backlog" },
  { value: "todo", label: "Todo" },
  { value: "in_progress", label: "In Progress" },
  { value: "done", label: "Done" },
  { value: "canceled", label: "Canceled" },
];

export function normalizeTaskStatus(status: string | null | undefined, completed: boolean): TaskStatus {
  switch (status) {
    case "backlog":
    case "todo":
    case "in_progress":
    case "done":
    case "canceled":
      return status;
    default:
      return completed ? "done" : "todo";
  }
}

export function isClosedStatus(status: TaskStatus): boolean {
  return status === "done" || status === "canceled";
}

export function getTaskStatusLabel(status: TaskStatus): string {
  return TASK_STATUS_OPTIONS.find((option) => option.value === status)?.label ?? "Todo";
}

export function getTaskStatusClassName(status: TaskStatus): string {
  return status.replace("_", "-");
}

function renderStatusCircle(
  size: number,
  options?: {
    dotted?: boolean;
    fillWedge?: boolean;
    withCheck?: boolean;
  },
) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        r="8"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeDasharray={options?.dotted ? "0.1 5" : undefined}
        opacity={options?.fillWedge ? 0.5 : 1}
      />
      {options?.fillWedge ? <path d="M12 12V4A8 8 0 0 1 20 12H12Z" fill="currentColor" /> : null}
      {options?.withCheck ? (
        <path
          d="M9 12.3l1.9 1.9 4.1-4.1"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
    </svg>
  );
}

export function renderTaskStatusIcon(status: TaskStatus, size = 14) {
  switch (status) {
    case "backlog":
      return renderStatusCircle(size, { dotted: true });
    case "todo":
      return renderStatusCircle(size);
    case "in_progress":
      return renderStatusCircle(size, { fillWedge: true });
    case "done":
      return renderStatusCircle(size, { withCheck: true });
    case "canceled":
      return <CloseIcon width={size} height={size} />;
    default:
      return renderStatusCircle(size);
  }
}

interface TaskStatusInlineDropdownProps {
  value: TaskStatus;
  onChange: (nextStatus: TaskStatus) => void;
  triggerClassName: string;
  ariaLabel: string;
}

export function TaskStatusInlineDropdown({
  value,
  onChange,
  triggerClassName,
  ariaLabel,
}: TaskStatusInlineDropdownProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!isOpen) {
      setMenuStyle(null);
      return;
    }

    const updateMenuPosition = () => {
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      if (!triggerRect) return;
      const viewportPadding = 12;
      const gap = 6;
      const measuredHeight = menuRef.current?.offsetHeight ?? 0;
      const menuHeight = measuredHeight || estimateMenuHeight(TASK_STATUS_OPTIONS.length);
      const menuWidth = Math.max(triggerRect.width, 168);
      const spaceBelow = window.innerHeight - triggerRect.bottom;
      const shouldOpenAbove = spaceBelow < menuHeight + gap + viewportPadding && triggerRect.top > spaceBelow;
      const top = shouldOpenAbove
        ? Math.max(viewportPadding, triggerRect.top - menuHeight - gap)
        : Math.min(triggerRect.bottom + gap, window.innerHeight - viewportPadding);
      const left = Math.min(
        Math.max(triggerRect.left, viewportPadding),
        Math.max(viewportPadding, window.innerWidth - menuWidth - viewportPadding),
      );

      setMenuStyle({
        position: "fixed",
        top,
        left,
        width: menuWidth,
        zIndex: 2147483647,
      });
    };

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setIsOpen(false);
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };

    updateMenuPosition();
    const rafId = window.requestAnimationFrame(updateMenuPosition);
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleEscape);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const selectedIndex = TASK_STATUS_OPTIONS.findIndex((option) => option.value === value);
    const nextIndex = selectedIndex >= 0 ? selectedIndex : 0;
    setHighlightedIndex(nextIndex);
    requestAnimationFrame(() => optionRefs.current[nextIndex]?.focus());
  }, [isOpen, value]);

  const selectStatus = (nextStatus: TaskStatus) => {
    onChange(nextStatus);
    setIsOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const focusOption = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(TASK_STATUS_OPTIONS.length - 1, nextIndex));
    setHighlightedIndex(clamped);
    optionRefs.current[clamped]?.focus();
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!isOpen) return;
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        focusOption((highlightedIndex + 1) % TASK_STATUS_OPTIONS.length);
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        focusOption((highlightedIndex - 1 + TASK_STATUS_OPTIONS.length) % TASK_STATUS_OPTIONS.length);
        break;
      }
      case "Home": {
        event.preventDefault();
        focusOption(0);
        break;
      }
      case "End": {
        event.preventDefault();
        focusOption(TASK_STATUS_OPTIONS.length - 1);
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        const option = TASK_STATUS_OPTIONS[highlightedIndex];
        if (option) selectStatus(option.value);
        break;
      }
      case "Escape": {
        event.preventDefault();
        setIsOpen(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
        break;
      }
      default:
        break;
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${triggerClassName} task-status-dropdown__row-trigger`}
        onClick={(event) => {
          event.stopPropagation();
          setIsOpen((prev) => !prev);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setIsOpen(true);
          }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setIsOpen((prev) => !prev);
          }
        }}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        <span className={`task-status-dropdown__icon task-status-dropdown__icon--${getTaskStatusClassName(value)}`}>
          {renderTaskStatusIcon(value, 16)}
        </span>
        <span>{getTaskStatusLabel(value)}</span>
      </button>

      {isOpen && menuStyle
        ? createPortal(
            <div
              ref={menuRef}
              className="task-status-dropdown__menu"
              style={menuStyle}
              role="listbox"
              aria-label="Task status"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={handleMenuKeyDown}
            >
              {TASK_STATUS_OPTIONS.map((option, index) => {
                const isActive = option.value === value;
                return (
                  <button
                    ref={(el) => {
                      optionRefs.current[index] = el;
                    }}
                    key={option.value}
                    type="button"
                    className={`task-status-dropdown__option ${isActive ? "task-status-dropdown__option--active" : ""}`}
                    role="option"
                    aria-selected={isActive}
                    onClick={(event) => {
                      event.stopPropagation();
                      selectStatus(option.value);
                    }}
                    onMouseEnter={() => setHighlightedIndex(index)}
                  >
                    <span className={`task-status-dropdown__icon task-status-dropdown__icon--${getTaskStatusClassName(option.value)}`}>
                      {renderTaskStatusIcon(option.value, 16)}
                    </span>
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
