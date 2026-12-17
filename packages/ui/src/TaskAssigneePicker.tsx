import { Fragment, useState, useRef, useEffect, useMemo, useCallback, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LuChevronDown } from "react-icons/lu";
export interface AssigneeUser {
  email: string;
  name?: string | null;
  picture?: string | null;
  id?: string;
  sectionLabel?: string;
}
import { PiUserCircleDashed as NoAssigneeIcon } from "react-icons/pi";
import { LuCheck as CheckIcon } from "react-icons/lu";
import { UserAvatar } from "./UserAvatar";
import { Tooltip } from "./Tooltip";
import "./TaskAssigneePicker.css";

const optionId = (user: AssigneeUser) => user.id ?? user.email;

function resolveDisplayName(name: string | null | undefined, email: string): string {
  const trimmedName = name?.trim();
  if (trimmedName && !trimmedName.includes("@")) return trimmedName;
  const local = email.split("@")[0];
  return local
    ? local.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
    : email;
}

function getSafeViewportBottom(): number {
  const padding = 8;
  const bottomBar = document.querySelector(".bottom-bar") as HTMLElement | null;
  const bottomBarTop = bottomBar ? bottomBar.getBoundingClientRect().top : window.innerHeight;
  return (bottomBarTop > 0 ? bottomBarTop : window.innerHeight) - padding;
}

function computeMenuPosition(
  rect: DOMRect,
  menuWidth: number,
  menuHeight: number,
): { top: number; left: number; maxHeight: number } {
  const viewportWidth = window.innerWidth;
  const viewportPadding = 8;
  const gap = 6;
  const safeBottom = getSafeViewportBottom();
  const availableBelow = safeBottom - (rect.bottom + gap);
  const availableAbove = rect.top - gap - viewportPadding;
  const openAbove = availableBelow < 160 && availableAbove > availableBelow;
  const maxHeight = openAbove
    ? Math.max(140, Math.min(360, availableAbove))
    : Math.max(140, Math.min(360, availableBelow));
  const effectiveMenuHeight = Math.min(menuHeight, maxHeight);
  const top = openAbove
    ? Math.max(viewportPadding, rect.top - gap - effectiveMenuHeight)
    : Math.min(Math.max(viewportPadding, rect.bottom + gap), safeBottom - maxHeight);
  const left = Math.min(
    Math.max(viewportPadding, rect.left),
    viewportWidth - menuWidth - viewportPadding,
  );
  return { top, left, maxHeight };
}

export interface TaskAssigneePickerProps {
  disabled?: boolean;
  multiple?: boolean;
  emptyLabel?: string;
  unassignedLabel?: string;
  searchPlaceholder?: string;
  triggerContent?: ReactNode;
  menuFooter?: (search: string, close: () => void) => ReactNode;
  renderAvatar?: (user: AssigneeUser, size: number) => ReactNode;
  /** Current assignee emails */
  assignees: string[];
  /** Full list of org users for the dropdown */
  orgUsers: AssigneeUser[];
  /** Map of email → AssigneeUser for avatar rendering */
  orgUsersByEmail: Map<string, AssigneeUser>;
  /** Called when the assignee list changes */
  onChange: (next: string[]) => void;
  /** CSS class applied to the trigger button */
  buttonClassName: string;
  /**
   * When true, renders a text label next to the avatar stack
   * (used in the TaskModal chip and task detail view).
   * When false (default), renders only the avatar stack + chevron.
   */
  showLabel?: boolean;
  /**
   * CSS class prefix for the dropdown menu elements.
   * Defaults to "task-assignee-picker" which maps to the shared CSS.
   */
  menuClassPrefix?: string;
  /** Called before opening the dropdown (e.g. to refetch users) */
  onBeforeOpen?: () => void;
  /** Extra click handler props forwarded to the trigger button */
  stopPropagationOnClick?: boolean;
  /** Whether to show the chevron icon. Defaults to true. */
  showChevron?: boolean;
  /** Avatar size for the trigger button stack. Defaults to 14. */
  triggerAvatarSize?: number;
  /** Accessible trigger label. Also used as default tooltip content. */
  triggerLabel?: string;
  /** Tooltip content for the trigger. Set to null to disable tooltip. */
  tooltipContent?: ReactNode;
  /** Position of the tooltip relative to the trigger. Defaults to "top". */
  tooltipPosition?: "top" | "bottom" | "left" | "right";
  /** Avatar style for trigger/menu avatars. Defaults to google. */
  avatarStyle?: "google" | "pixel" | "sumi-e" | "radial-mandala";
  /** Notifies parents when the dropdown opens/closes. */
  onOpenChange?: (isOpen: boolean) => void;
  /** Optional focus target used after keyboard-driven close/selection. */
  onCloseAutoFocus?: () => void;
}

export function TaskAssigneePicker({
  disabled = false,
  multiple = true,
  emptyLabel = "Assignees",
  unassignedLabel = "No assignee",
  searchPlaceholder = "Assign to…",
  triggerContent,
  menuFooter,
  renderAvatar,
  assignees,
  orgUsers,
  orgUsersByEmail,
  onChange,
  buttonClassName,
  showLabel = false,
  menuClassPrefix = "task-assignee-picker",
  onBeforeOpen,
  stopPropagationOnClick = false,
  showChevron = true,
  triggerAvatarSize = 14,
  triggerLabel = "Assign task",
  tooltipContent,
  tooltipPosition = "top",
  avatarStyle = "google",
  onOpenChange,
  onCloseAutoFocus,
}: TaskAssigneePickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasReportedOpenStateRef = useRef(false);

  const filteredUsers = useMemo(() => {
    const search = searchInput.trim().toLowerCase();
    if (!search) return orgUsers;
    return orgUsers.filter((u) => {
      const name = resolveDisplayName(u.name, u.email).toLowerCase();
      return name.includes(search) || u.email.toLowerCase().includes(search);
    });
  }, [orgUsers, searchInput]);

  const getAssigneeDisplayName = useCallback(
    (email: string) => {
      const user = orgUsersByEmail.get(email.toLowerCase());
      return resolveDisplayName(user?.name, email);
    },
    [orgUsersByEmail],
  );

  const assigneeLabel = useMemo(() => {
    if (assignees.length === 0) return emptyLabel;
    const firstAssigneeName = getAssigneeDisplayName(assignees[0]);
    if (assignees.length === 1) return firstAssigneeName;
    return `${firstAssigneeName} +${assignees.length - 1}`;
  }, [assignees, getAssigneeDisplayName, emptyLabel]);

  const assigneeNamesTooltip = useMemo(() => {
    if (assignees.length === 0) return null;
    return assignees.map((email) => getAssigneeDisplayName(email)).join(", ");
  }, [assignees, getAssigneeDisplayName]);

  const updateMenuPosition = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;

    const rect = btn.getBoundingClientRect();
    const measuredWidth = menuRef.current?.offsetWidth;
    const measuredHeight = menuRef.current?.offsetHeight;

    setMenuPosition(
      computeMenuPosition(
        rect,
        measuredWidth && measuredWidth > 0 ? measuredWidth : 260,
        measuredHeight && measuredHeight > 0 ? measuredHeight : 220,
      ),
    );
  }, []);

  const getInitialHighlightedIndex = useCallback((users: AssigneeUser[]) => {
    if (assignees.length === 0) return 0;
    const selectedUserIndex = users.findIndex((user) =>
      assignees.some((assignee) => assignee.toLowerCase() === optionId(user).toLowerCase()),
    );
    return selectedUserIndex >= 0 ? selectedUserIndex + 1 : 0;
  }, [assignees]);

  const open = useCallback(() => {
    if (disabled) return;
    onBeforeOpen?.();
    updateMenuPosition();
    setIsOpen(true);
    setSearchInput("");
    setHighlightedIndex(getInitialHighlightedIndex(orgUsers));
  }, [disabled, getInitialHighlightedIndex, onBeforeOpen, orgUsers, updateMenuPosition]);

  const close = useCallback(() => {
    setIsOpen(false);
    setMenuPosition(null);
    setSearchInput("");
  }, []);

  useEffect(() => { if (disabled) close(); }, [disabled, close]);

  const closeAndRestoreFocus = useCallback(() => {
    close();
    window.requestAnimationFrame(() => {
      if (onCloseAutoFocus) {
        onCloseAutoFocus();
      } else {
        buttonRef.current?.focus();
      }
    });
  }, [close, onCloseAutoFocus]);

  const optionCount = filteredUsers.length + 1;

  const focusOptionAt = useCallback((nextIndex: number) => {
    if (optionCount <= 0) return;
    const normalized = (nextIndex + optionCount) % optionCount;
    setHighlightedIndex(normalized);
    optionRefs.current[normalized]?.focus();
  }, [optionCount]);

  const selectOptionAt = useCallback((index: number, options: { closeMenu?: boolean } = {}) => {
    const { closeMenu = true } = options;
    if (index <= 0) {
      onChange([]);
      if (closeMenu) {
        closeAndRestoreFocus();
      } else {
        window.requestAnimationFrame(() => optionRefs.current[0]?.focus());
      }
      return;
    }
    const user = filteredUsers[index - 1];
    if (!user) return;
    const id = optionId(user);
    const isSelected = assignees.some((a) => a.toLowerCase() === id.toLowerCase());
    const next = isSelected
      ? assignees.filter((a) => a.toLowerCase() !== id.toLowerCase())
      : multiple ? [...assignees, id] : [id];
    onChange(next);
    if (closeMenu) {
      closeAndRestoreFocus();
    } else {
      window.requestAnimationFrame(() => optionRefs.current[index]?.focus());
    }
  }, [assignees, closeAndRestoreFocus, filteredUsers, onChange, multiple]);

  const handleSearchInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const nextSearchInput = event.target.value;
    setSearchInput(nextSearchInput);

    const search = nextSearchInput.trim().toLowerCase();
    if (!search) {
      setHighlightedIndex(getInitialHighlightedIndex(orgUsers));
      return;
    }

    const hasMatch = orgUsers.some((user) => {
      const name = resolveDisplayName(user.name, user.email).toLowerCase();
      return name.includes(search) || user.email.toLowerCase().includes(search);
    });
    setHighlightedIndex(hasMatch ? 1 : 0);
  }, [getInitialHighlightedIndex, orgUsers]);

  const handleInputKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        focusOptionAt(highlightedIndex + 1);
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        focusOptionAt(highlightedIndex - 1);
        break;
      }
      case "Home": {
        event.preventDefault();
        focusOptionAt(0);
        break;
      }
      case "End": {
        event.preventDefault();
        focusOptionAt(optionCount - 1);
        break;
      }
      case "Enter": {
        event.preventDefault();
        if (searchInput.trim().length > 0 && filteredUsers.length === 0) {
          break;
        }
        selectOptionAt(highlightedIndex);
        break;
      }
      case "Escape": {
        event.preventDefault();
        closeAndRestoreFocus();
        break;
      }
      default:
        break;
    }
  }, [closeAndRestoreFocus, filteredUsers.length, focusOptionAt, highlightedIndex, optionCount, searchInput, selectOptionAt]);

  const handleOptionKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, optionIndex: number) => {
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        focusOptionAt(optionIndex + 1);
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        focusOptionAt(optionIndex - 1);
        break;
      }
      case "Home": {
        event.preventDefault();
        focusOptionAt(0);
        break;
      }
      case "End": {
        event.preventDefault();
        focusOptionAt(optionCount - 1);
        break;
      }
      case "Enter": {
        event.preventDefault();
        selectOptionAt(optionIndex);
        break;
      }
      case " ": {
        event.preventDefault();
        selectOptionAt(optionIndex, { closeMenu: false });
        break;
      }
      case "Escape": {
        event.preventDefault();
        closeAndRestoreFocus();
        break;
      }
      default:
        break;
    }
  }, [closeAndRestoreFocus, focusOptionAt, optionCount, selectOptionAt]);

  useEffect(() => {
    if (!hasReportedOpenStateRef.current) {
      hasReportedOpenStateRef.current = true;
      return;
    }
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const insideMenu = !!menuRef.current && menuRef.current.contains(target);
      const insideButton = !!buttonRef.current && buttonRef.current.contains(target);
      if (!insideMenu && !insideButton) close();
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen, close]);

  useEffect(() => {
    if (!isOpen) return;
    setHighlightedIndex((current) => {
      if (current < 0) return 0;
      if (current >= optionCount) return optionCount - 1;
      return current;
    });
  }, [isOpen, optionCount]);

  useEffect(() => {
    if (!isOpen) return;
    const rafId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const rafId = window.requestAnimationFrame(() => {
      updateMenuPosition();
    });

    const handleViewportChange = () => {
      updateMenuPosition();
    };

    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [isOpen, updateMenuPosition]);

  const avatarsToShow = assignees.slice(0, 3);
  const p = menuClassPrefix;
  const triggerAvatarStyle =
    triggerAvatarSize === 14 ? undefined : { width: triggerAvatarSize, height: triggerAvatarSize };
  const triggerEmptyIconSize = Math.max(12, Math.round(triggerAvatarSize * 0.85));
  const resolvedTooltipContent =
    tooltipContent === undefined
      ? (assigneeNamesTooltip ?? triggerLabel)
      : tooltipContent;
  const footer = isOpen && menuFooter?.(searchInput.trim(), closeAndRestoreFocus);
  const triggerButton = (
    <button
      ref={buttonRef}
      type="button"
      disabled={disabled}
      className={`${buttonClassName} ${isOpen ? "is-open" : ""}`}
      aria-label={triggerLabel}
      aria-haspopup="listbox"
      aria-expanded={isOpen}
      onClick={(event) => {
        if (stopPropagationOnClick) event.stopPropagation();
        if (isOpen) close();
        else open();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (!isOpen) open();
        }
      }}
    >
      {triggerContent ?? (
        <>
          {assignees.length === 0 ? (
            <span className={`${p}__avatar ${p}__avatar--empty`} style={triggerAvatarStyle}>
              <NoAssigneeIcon width={triggerEmptyIconSize} height={triggerEmptyIconSize} />
            </span>
          ) : (
            <span className={`${p}__avatar-stack`} aria-hidden="true">
              {avatarsToShow.map((email, index) => {
                const user = orgUsersByEmail.get(email.toLowerCase());
                return (
                  <span
                    key={email}
                    className={`${p}__avatar ${p}__avatar--stacked`}
                    style={{ ...triggerAvatarStyle, zIndex: avatarsToShow.length - index }}
                  >
                    {renderAvatar ? renderAvatar(user ?? {email}, triggerAvatarSize) : <UserAvatar
                      style={avatarStyle}
                      seed={email}
                      size={triggerAvatarSize}
                      googlePhotoUrl={user?.picture ?? undefined}
                      googlePhotoAlt={user?.name ?? email}
                    />}
                  </span>
                );
              })}
              {assignees.length > avatarsToShow.length ? (
                <span
                  className={`${p}__avatar ${p}__avatar--stacked ${p}__avatar--more`}
                  style={triggerAvatarStyle}
                >
                  +{assignees.length - avatarsToShow.length}
                </span>
              ) : null}
            </span>
          )}
          {showLabel && (
            <span className={`${p}__label`}>
              {assigneeLabel}
            </span>
          )}
          {showChevron && <LuChevronDown size={10} aria-hidden="true" />}
        </>
      )}
    </button>
  );

  return (
    <>
      {resolvedTooltipContent ? (
        <Tooltip content={resolvedTooltipContent} position={tooltipPosition} disabled={isOpen}>
          {triggerButton}
        </Tooltip>
      ) : triggerButton}

      {isOpen && menuPosition && createPortal(
        <div
          ref={menuRef}
          className={`${p}__menu ${p}__menu--portal`}
          style={{
            top: menuPosition.top,
            left: menuPosition.left,
            maxHeight: menuPosition.maxHeight,
          }}
        >
          <div className={`${p}__input-row`}>
            <input
              ref={searchInputRef}
              className={`${p}__input`}
              value={searchInput}
              onChange={handleSearchInputChange}
              onKeyDown={handleInputKeyDown}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              autoFocus
            />
          </div>
          <div className={`${p}__options`} role="listbox" aria-multiselectable={multiple}>
            <button
              ref={(node) => {
                optionRefs.current[0] = node;
              }}
              role="option"
              aria-selected={assignees.length === 0}
              className={`${p}__option ${assignees.length === 0 ? "selected" : ""} ${highlightedIndex === 0 ? "keyboard-active" : ""}`}
              onClick={(e) => {
                if (stopPropagationOnClick) e.stopPropagation();
                onChange([]);
                closeAndRestoreFocus();
              }}
              onMouseEnter={() => setHighlightedIndex(0)}
              onFocus={() => setHighlightedIndex(0)}
              onKeyDown={(event) => handleOptionKeyDown(event, 0)}
            >
              <span className={`${p}__avatar ${p}__avatar--empty`}>
                <NoAssigneeIcon width={14} height={14} />
              </span>
              <span className={`${p}__name`}>{unassignedLabel}</span>
              {assignees.length === 0 && (
                <CheckIcon width={12} height={12} className={`${p}__check`} />
              )}
            </button>
            {filteredUsers.map((user, userIndex) => {
              const optionIndex = userIndex + 1;
              const id = optionId(user);
              const sectionLabel = user.sectionLabel ?? "Team members";
              const startsSection = userIndex === 0 ||
                sectionLabel !== (filteredUsers[userIndex - 1].sectionLabel ?? "Team members");
              const isSelected = assignees.some(
                (a) => a.toLowerCase() === id.toLowerCase(),
              );
              const displayName = resolveDisplayName(user.name, user.email);
              return (
                <Fragment key={id}>
                  {startsSection && <div className={`${p}__section-label`}>{sectionLabel}</div>}
                  <button
                    ref={(node) => {
                      optionRefs.current[optionIndex] = node;
                    }}
                    role="option"
                    aria-selected={isSelected}
                    className={`${p}__option ${isSelected ? "selected" : ""} ${highlightedIndex === optionIndex ? "keyboard-active" : ""}`}
                    onClick={(e) => {
                      if (stopPropagationOnClick) e.stopPropagation();
                      selectOptionAt(optionIndex);
                    }}
                    onMouseEnter={() => setHighlightedIndex(optionIndex)}
                    onFocus={() => setHighlightedIndex(optionIndex)}
                    onKeyDown={(event) => handleOptionKeyDown(event, optionIndex)}
                  >
                    <span className={`${p}__avatar`} aria-hidden="true">
                      {renderAvatar ? renderAvatar(user, 14) : <UserAvatar
                        style={avatarStyle}
                        seed={user.email}
                        size={14}
                        googlePhotoUrl={user.picture ?? undefined}
                        googlePhotoAlt={displayName}
                      />}
                    </span>
                    <span className={`${p}__name`}>{displayName}</span>
                    {isSelected && (
                      <CheckIcon width={12} height={12} className={`${p}__check`} />
                    )}
                  </button>
                </Fragment>
              );
            })}
            {filteredUsers.length === 0 && (
              <div className={`${p}__empty`}>No matches</div>
            )}
          </div>
          {footer && <div className={`${p}__footer`}>{footer}</div>}
        </div>,
        buttonRef.current?.closest("dialog") ?? document.body,
      )}
    </>
  );
}
