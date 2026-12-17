import { useState, useEffect, useCallback, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { StageIcon as SharedStageIcon, stageBadgeStyle } from "../StageIcon";
import { PriorityIcon } from "../PriorityIcon";
import { CheckIcon, NoAssigneeIcon } from "../icons";
import { UserAvatar } from "../UserAvatar";
import type { Account, AccountPriority, AccountStage, EntityId, NullableEntityId, OrgUser, StageConfig, UserInfo } from "../../types";
import { ACCOUNT_PRIORITIES, PRIORITY_CONFIG } from "../../types";

const DISQUALIFIED_REASONS = [
  "No Fit",
  "No Budget",
  "No Authority",
  "No Need",
  "Timing",
  "Competition",
  "Non-responsive",
  "Other",
];

const PRIORITY_OPTION_COUNT = ACCOUNT_PRIORITIES.length + 1;

const getPriorityOptionLabel = (index: number) => index === 0 ? "No Priority" : ACCOUNT_PRIORITIES[index - 1] ?? "";
const getPriorityOptionValue = (index: number): AccountPriority | null => index === 0 ? null : ACCOUNT_PRIORITIES[index - 1] ?? null;

interface InlineAssigneeDropdownProps {
  assigneeDropdownAccountId: NullableEntityId;
  assigneeDropdownPos: { top: number; left: number } | null;
  assigneeDropdownAccount: Account | null;
  assigneeDropdownRef: React.RefObject<HTMLDivElement>;
  assigneeInputRef: React.RefObject<HTMLInputElement>;
  assigneeInput: string;
  setAssigneeInput: (value: string) => void;
  handleClearAccountAssignees: (accountId: EntityId) => Promise<void>;
  filteredAssigneeUsers: OrgUser[];
  assigneeNameOverrides: Record<string, string>;
  currentUserInfo: UserInfo | null | undefined;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  toggleAccountAssignee: (accountId: EntityId, currentAssignees: string[], assigneeEmail: string) => Promise<void>;
  onClose?: () => void;
}

export function InlineAssigneeDropdown({
  assigneeDropdownAccountId,
  assigneeDropdownPos,
  assigneeDropdownAccount,
  assigneeDropdownRef,
  assigneeInputRef,
  assigneeInput,
  setAssigneeInput,
  handleClearAccountAssignees,
  filteredAssigneeUsers,
  assigneeNameOverrides,
  currentUserInfo,
  assigneeAvatarStyle,
  toggleAccountAssignee,
  onClose,
}: InlineAssigneeDropdownProps) {
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isVisible = assigneeDropdownAccountId !== null && !!assigneeDropdownPos && !!assigneeDropdownAccount;
  const optionCount = filteredAssigneeUsers.length + 1;

  const focusOptionAt = useCallback((nextIndex: number) => {
    if (optionCount <= 0) return;
    const normalized = (nextIndex + optionCount) % optionCount;
    setHighlightedIndex(normalized);
    optionRefs.current[normalized]?.focus();
  }, [optionCount]);

  const selectOptionAt = useCallback((index: number) => {
    if (!assigneeDropdownAccount || assigneeDropdownAccountId === null) return;
    if (index <= 0) {
      void handleClearAccountAssignees(assigneeDropdownAccountId);
      onClose?.();
      return;
    }
    const user = filteredAssigneeUsers[index - 1];
    if (!user) return;
    const currentAssignees = assigneeDropdownAccount.assignees ?? [];
    void toggleAccountAssignee(assigneeDropdownAccountId, currentAssignees, user.email);
  }, [assigneeDropdownAccount, assigneeDropdownAccountId, filteredAssigneeUsers, handleClearAccountAssignees, onClose, toggleAccountAssignee]);

  const handleInputKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusOptionAt(highlightedIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusOptionAt(highlightedIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        focusOptionAt(0);
        break;
      case "End":
        event.preventDefault();
        focusOptionAt(optionCount - 1);
        break;
      case "Enter":
        event.preventDefault();
        selectOptionAt(highlightedIndex);
        break;
      case "Escape":
        event.preventDefault();
        onClose?.();
        break;
    }
  }, [focusOptionAt, highlightedIndex, onClose, optionCount, selectOptionAt]);

  const handleOptionKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, optionIndex: number) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusOptionAt(optionIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusOptionAt(optionIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        focusOptionAt(0);
        break;
      case "End":
        event.preventDefault();
        focusOptionAt(optionCount - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        selectOptionAt(optionIndex);
        break;
      case "Escape":
        event.preventDefault();
        onClose?.();
        break;
    }
  }, [focusOptionAt, onClose, optionCount, selectOptionAt]);

  // Reset highlight index when list changes
  useEffect(() => {
    if (!isVisible) return;
    setHighlightedIndex((current) => {
      if (current >= optionCount) return optionCount - 1;
      return current;
    });
  }, [isVisible, optionCount]);

  // Auto-focus input when visible
  useEffect(() => {
    if (!isVisible) return;
    const rafId = window.requestAnimationFrame(() => {
      assigneeInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [isVisible, assigneeInputRef]);

  if (!isVisible) {
    return null;
  }

  return createPortal(
    <div
      ref={assigneeDropdownRef}
      className="inline-assignee-dropdown"
      style={{ top: assigneeDropdownPos.top, left: assigneeDropdownPos.left }}
    >
      <div className="inline-assignee-dropdown__input-row">
        <input
          ref={assigneeInputRef}
          className="inline-assignee-dropdown__input"
          value={assigneeInput}
          onChange={(e) => setAssigneeInput(e.target.value)}
          onKeyDown={handleInputKeyDown}
          placeholder="Assign to…"
          autoFocus
        />
      </div>
      <div className="inline-assignee-dropdown__options" role="listbox" aria-multiselectable="true">
        <button
          ref={(node) => { optionRefs.current[0] = node; }}
          role="option"
          aria-selected={(assigneeDropdownAccount.assignees ?? []).length === 0}
          className={`inline-assignee-dropdown__option ${(assigneeDropdownAccount.assignees ?? []).length === 0 ? "selected" : ""} ${highlightedIndex === 0 ? "keyboard-active" : ""}`}
          onClick={() => {
            void handleClearAccountAssignees(assigneeDropdownAccountId);
          }}
          onMouseEnter={() => setHighlightedIndex(0)}
          onFocus={() => setHighlightedIndex(0)}
          onKeyDown={(event) => handleOptionKeyDown(event, 0)}
        >
          <div className="inline-assignee-dropdown__content">
            <span className="inline-assignee-dropdown__no-assignee-icon">
              <NoAssigneeIcon width={16} height={16} />
            </span>
            <span className="inline-assignee-dropdown__name">No assignee</span>
          </div>
          {(assigneeDropdownAccount.assignees ?? []).length === 0 && <CheckIcon width={12} height={12} className="inline-assignee-dropdown__check" />}
        </button>
        <div className="inline-assignee-dropdown__section-label">Team members</div>
        {filteredAssigneeUsers.map((user, userIndex) => {
          const optionIndex = userIndex + 1;
          const currentAssignees = assigneeDropdownAccount.assignees ?? [];
          const isSelected = currentAssignees.some(
            (a) => a.toLowerCase() === user.email.toLowerCase()
          );
          const displayName = assigneeNameOverrides[user.email.toLowerCase()] ||
            (currentUserInfo && user.email.toLowerCase() === currentUserInfo.email.toLowerCase()
              ? currentUserInfo.name
              : user.name);
          return (
            <button
              key={user.email}
              ref={(node) => { optionRefs.current[optionIndex] = node; }}
              role="option"
              aria-selected={isSelected}
              className={`inline-assignee-dropdown__option ${isSelected ? "selected" : ""} ${highlightedIndex === optionIndex ? "keyboard-active" : ""}`}
              onClick={() => {
                void toggleAccountAssignee(assigneeDropdownAccountId, currentAssignees, user.email);
              }}
              onMouseEnter={() => setHighlightedIndex(optionIndex)}
              onFocus={() => setHighlightedIndex(optionIndex)}
              onKeyDown={(event) => handleOptionKeyDown(event, optionIndex)}
            >
              <div className="inline-assignee-dropdown__content">
                <span className="inline-assignee-dropdown__avatar">
                  <UserAvatar
                    style={assigneeAvatarStyle}
                    seed={user.email}
                    size={16}
                    googlePhotoUrl={user.picture}
                    googlePhotoAlt={user.name}
                    className="inline-assignee-dropdown__avatar-svg"
                  />
                </span>
                <span className="inline-assignee-dropdown__name">{displayName || user.email}</span>
              </div>
              {isSelected && <CheckIcon width={12} height={12} className="inline-assignee-dropdown__check" />}
            </button>
          );
        })}
        {filteredAssigneeUsers.length === 0 && (
          <div className="inline-assignee-dropdown__empty">No matches</div>
        )}
      </div>
    </div>,
    document.body
  );
}

interface InlineStageDropdownProps {
  stageDropdownAccountId: NullableEntityId;
  stageDropdownPos: { top: number; left: number } | null;
  stageDropdownAccount: Account | null;
  stageDropdownRef: React.RefObject<HTMLDivElement>;
  configuredStages: AccountStage[];
  configuredStageConfigs: StageConfig[];
  shouldAutoFocus?: boolean;
  closeOnMouseLeave?: boolean;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  stageDisqualifiedAnchorRef: React.RefObject<HTMLButtonElement>;
  showStageDisqualifiedSubmenuNow: () => void;
  hideStageDisqualifiedSubmenu: () => void;
  handleInlineStageChange: (accountId: EntityId, newStage: AccountStage, reason?: string) => Promise<void>;
  showStageDisqualifiedSubmenu: boolean;
  stageDisqualifiedSubmenuPos: { top: number; left: number; maxHeight: number | null } | null;
  stageDisqualifiedSubmenuPortalRef: React.RefObject<HTMLDivElement>;
  stageDisqualifiedSubmenuSide: "left" | "right";
  cancelHideStageDisqualifiedSubmenu: () => void;
  onClose?: () => void;
}

export function InlineStageDropdown({
  stageDropdownAccountId,
  stageDropdownPos,
  stageDropdownAccount,
  stageDropdownRef,
  configuredStages,
  configuredStageConfigs,
  shouldAutoFocus = true,
  closeOnMouseLeave = false,
  onMouseEnter,
  onMouseLeave,
  stageDisqualifiedAnchorRef,
  showStageDisqualifiedSubmenuNow,
  hideStageDisqualifiedSubmenu,
  handleInlineStageChange,
  showStageDisqualifiedSubmenu,
  stageDisqualifiedSubmenuPos,
  stageDisqualifiedSubmenuPortalRef,
  stageDisqualifiedSubmenuSide,
  cancelHideStageDisqualifiedSubmenu,
  onClose,
}: InlineStageDropdownProps) {
  const [highlightedStageIndex, setHighlightedStageIndex] = useState(0);
  const [highlightedReasonIndex, setHighlightedReasonIndex] = useState(0);
  const stageOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const reasonOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isVisible = stageDropdownAccountId !== null && !!stageDropdownPos && !!stageDropdownAccount;

  const focusStageOptionAt = useCallback((nextIndex: number) => {
    if (configuredStages.length === 0) return;
    const normalized = (nextIndex + configuredStages.length) % configuredStages.length;
    setHighlightedStageIndex(normalized);
    const stage = configuredStages[normalized];
    if (stage !== "Disqualified") {
      hideStageDisqualifiedSubmenu();
    }
    const option = stage === "Disqualified"
      ? stageDisqualifiedAnchorRef.current
      : stageOptionRefs.current[normalized];
    option?.focus({ preventScroll: true });
  }, [configuredStages, hideStageDisqualifiedSubmenu, stageDisqualifiedAnchorRef]);

  const selectStageAt = useCallback((index: number) => {
    if (stageDropdownAccountId === null) return;
    const stage = configuredStages[index];
    if (!stage) return;
    void handleInlineStageChange(stageDropdownAccountId, stage);
  }, [configuredStages, handleInlineStageChange, stageDropdownAccountId]);

  const focusReasonOptionAt = useCallback((nextIndex: number) => {
    const normalized = (nextIndex + DISQUALIFIED_REASONS.length) % DISQUALIFIED_REASONS.length;
    setHighlightedReasonIndex(normalized);
    window.requestAnimationFrame(() => {
      reasonOptionRefs.current[normalized]?.focus({ preventScroll: true });
    });
  }, []);

  const selectReasonAt = useCallback((index: number) => {
    if (stageDropdownAccountId === null) return;
    const reason = DISQUALIFIED_REASONS[index];
    if (!reason) return;
    void handleInlineStageChange(stageDropdownAccountId, "Disqualified", reason);
  }, [handleInlineStageChange, stageDropdownAccountId]);

  const findStageIndexForKey = useCallback((key: string, currentIndex: number) => {
    const normalizedKey = key.toLowerCase();
    for (let offset = 1; offset <= configuredStages.length; offset += 1) {
      const nextIndex = (currentIndex + offset) % configuredStages.length;
      if (configuredStages[nextIndex]?.toLowerCase().startsWith(normalizedKey)) {
        return nextIndex;
      }
    }
    return currentIndex;
  }, [configuredStages]);

  const findReasonIndexForKey = useCallback((key: string, currentIndex: number) => {
    const normalizedKey = key.toLowerCase();
    for (let offset = 1; offset <= DISQUALIFIED_REASONS.length; offset += 1) {
      const nextIndex = (currentIndex + offset) % DISQUALIFIED_REASONS.length;
      if (DISQUALIFIED_REASONS[nextIndex].toLowerCase().startsWith(normalizedKey)) {
        return nextIndex;
      }
    }
    return currentIndex;
  }, []);

  const focusDisqualifiedReasons = useCallback(() => {
    cancelHideStageDisqualifiedSubmenu();
    showStageDisqualifiedSubmenuNow();
    const selectedReasonIndex = DISQUALIFIED_REASONS.findIndex(
      (reason) => reason === stageDropdownAccount?.disqualified_reason,
    );
    focusReasonOptionAt(selectedReasonIndex >= 0 ? selectedReasonIndex : 0);
  }, [cancelHideStageDisqualifiedSubmenu, focusReasonOptionAt, showStageDisqualifiedSubmenuNow, stageDropdownAccount?.disqualified_reason]);

  const activateStageShortcutAt = useCallback((index: number) => {
    const stage = configuredStages[index];
    if (!stage) return;
    if (stage === "Disqualified") {
      setHighlightedStageIndex(index);
      stageDisqualifiedAnchorRef.current?.focus({ preventScroll: true });
      focusDisqualifiedReasons();
      return;
    }
    selectStageAt(index);
  }, [configuredStages, focusDisqualifiedReasons, selectStageAt, stageDisqualifiedAnchorRef]);

  const handleStageOptionKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, optionIndex: number) => {
    const stage = configuredStages[optionIndex];

    if (/^[1-9]$/.test(event.key)) {
      const quickIndex = Number(event.key) - 1;
      if (quickIndex < configuredStages.length) {
        event.preventDefault();
        activateStageShortcutAt(quickIndex);
      }
      return;
    }

    if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      focusStageOptionAt(findStageIndexForKey(event.key, optionIndex));
      return;
    }

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusStageOptionAt(optionIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusStageOptionAt(optionIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        focusStageOptionAt(0);
        break;
      case "End":
        event.preventDefault();
        focusStageOptionAt(configuredStages.length - 1);
        break;
      case "ArrowRight":
        if (stage === "Disqualified") {
          event.preventDefault();
          focusDisqualifiedReasons();
        }
        break;
      case "ArrowLeft":
        if (closeOnMouseLeave) {
          event.preventDefault();
          event.stopPropagation();
          onClose?.();
        }
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        selectStageAt(optionIndex);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
        break;
    }
  }, [activateStageShortcutAt, closeOnMouseLeave, configuredStages, findStageIndexForKey, focusDisqualifiedReasons, focusStageOptionAt, onClose, selectStageAt]);

  const handleReasonOptionKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, optionIndex: number) => {
    if (/^[1-9]$/.test(event.key)) {
      const quickIndex = Number(event.key) - 1;
      if (quickIndex < DISQUALIFIED_REASONS.length) {
        event.preventDefault();
        selectReasonAt(quickIndex);
      }
      return;
    }

    if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      focusReasonOptionAt(findReasonIndexForKey(event.key, optionIndex));
      return;
    }

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusReasonOptionAt(optionIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusReasonOptionAt(optionIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        focusReasonOptionAt(0);
        break;
      case "End":
        event.preventDefault();
        focusReasonOptionAt(DISQUALIFIED_REASONS.length - 1);
        break;
      case "ArrowLeft":
        event.preventDefault();
        hideStageDisqualifiedSubmenu();
        stageDisqualifiedAnchorRef.current?.focus();
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        selectReasonAt(optionIndex);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
        break;
    }
  }, [findReasonIndexForKey, focusReasonOptionAt, hideStageDisqualifiedSubmenu, onClose, selectReasonAt, stageDisqualifiedAnchorRef]);

  useEffect(() => {
    if (!isVisible) return;
    const selectedIndex = configuredStages.findIndex((stage) => stage === stageDropdownAccount.stage);
    const initialIndex = selectedIndex >= 0 ? selectedIndex : 0;
    setHighlightedStageIndex(initialIndex);
    const rafId = shouldAutoFocus
      ? window.requestAnimationFrame(() => {
          const stage = configuredStages[initialIndex];
          const option = stage === "Disqualified"
            ? stageDisqualifiedAnchorRef.current
            : stageOptionRefs.current[initialIndex];
            option?.focus({ preventScroll: true });
        })
      : null;
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [configuredStages, isVisible, shouldAutoFocus, stageDisqualifiedAnchorRef, stageDropdownAccount?.stage]);

  useEffect(() => {
    if (!showStageDisqualifiedSubmenu) return;
    const selectedReasonIndex = DISQUALIFIED_REASONS.findIndex(
      (reason) => reason === stageDropdownAccount?.disqualified_reason,
    );
    setHighlightedReasonIndex(selectedReasonIndex >= 0 ? selectedReasonIndex : 0);
  }, [showStageDisqualifiedSubmenu, stageDropdownAccount?.disqualified_reason]);

  if (stageDropdownAccountId === null || !stageDropdownPos || !stageDropdownAccount) {
    return null;
  }

  return (
    <>
      {createPortal(
        <div
          ref={stageDropdownRef}
          className="inline-stage-dropdown"
          style={{ top: stageDropdownPos.top, left: stageDropdownPos.left }}
          role="menu"
          aria-label="Change stage"
          onMouseEnter={onMouseEnter}
          onMouseLeave={closeOnMouseLeave ? onMouseLeave : undefined}
        >
          {configuredStages.map((stage, stageIndex) => {
            const isSelected = stageDropdownAccount.stage === stage;
            if (stage === "Disqualified") {
              return (
                <div
                  key={stage}
                  className="inline-stage-dropdown__option-group"
                  onMouseEnter={() => {
                    setHighlightedStageIndex(stageIndex);
                    showStageDisqualifiedSubmenuNow();
                  }}
                  onMouseLeave={hideStageDisqualifiedSubmenu}
                  onFocusCapture={showStageDisqualifiedSubmenuNow}
                  onBlurCapture={hideStageDisqualifiedSubmenu}
                >
                  <button
                    ref={stageDisqualifiedAnchorRef}
                    role="menuitemradio"
                    aria-checked={isSelected}
                    className={`inline-stage-dropdown__option ${isSelected ? "inline-stage-dropdown__option--selected" : ""} ${highlightedStageIndex === stageIndex ? "inline-stage-dropdown__option--keyboard-active" : ""}`}
                    onClick={() => {
                      void handleInlineStageChange(stageDropdownAccountId, stage);
                    }}
                    onFocus={() => setHighlightedStageIndex(stageIndex)}
                    onKeyDown={(event) => handleStageOptionKeyDown(event, stageIndex)}
                  >
                    <span className="inline-stage-dropdown__icon" style={stageBadgeStyle(stage, configuredStageConfigs)}>
                      <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={14} />
                    </span>
                    {stage}
                    <span className="inline-stage-dropdown__trailing">
                      {stageIndex < 9 && (
                        <span className="inline-stage-dropdown__shortcut">{stageIndex + 1}</span>
                      )}
                      <span className="inline-stage-dropdown__submenu-caret">›</span>
                    </span>
                  </button>
                </div>
              );
            }
            return (
              <button
                key={stage}
                ref={(node) => { stageOptionRefs.current[stageIndex] = node; }}
                role="menuitemradio"
                aria-checked={isSelected}
                className={`inline-stage-dropdown__option ${isSelected ? "inline-stage-dropdown__option--selected" : ""} ${highlightedStageIndex === stageIndex ? "inline-stage-dropdown__option--keyboard-active" : ""}`}
                onClick={() => {
                  void handleInlineStageChange(stageDropdownAccountId, stage);
                }}
                onMouseEnter={() => setHighlightedStageIndex(stageIndex)}
                onFocus={() => setHighlightedStageIndex(stageIndex)}
                onKeyDown={(event) => handleStageOptionKeyDown(event, stageIndex)}
              >
                <span className="inline-stage-dropdown__icon" style={stageBadgeStyle(stage, configuredStageConfigs)}>
                  <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={14} />
                </span>
                {stage}
                {stageIndex < 9 && (
                  <span className="inline-stage-dropdown__shortcut">{stageIndex + 1}</span>
                )}
              </button>
            );
          })}
        </div>,
        document.body
      )}

      {stageDropdownAccountId !== null && showStageDisqualifiedSubmenu && stageDisqualifiedSubmenuPos && stageDropdownAccount && createPortal(
        <div
          ref={stageDisqualifiedSubmenuPortalRef}
          className={`inline-stage-dropdown__submenu--portal inline-stage-dropdown__submenu--portal--${stageDisqualifiedSubmenuSide}`}
          style={{
            top: stageDisqualifiedSubmenuPos.top,
            left: stageDisqualifiedSubmenuPos.left,
            ...(stageDisqualifiedSubmenuPos.maxHeight ? { maxHeight: stageDisqualifiedSubmenuPos.maxHeight } : {}),
          }}
          onMouseEnter={cancelHideStageDisqualifiedSubmenu}
          onMouseLeave={hideStageDisqualifiedSubmenu}
          onFocusCapture={cancelHideStageDisqualifiedSubmenu}
          role="menu"
          aria-label="Disqualification reason"
        >
          {DISQUALIFIED_REASONS.map((reason, reasonIndex) => (
            <button
              key={reason}
              ref={(node) => { reasonOptionRefs.current[reasonIndex] = node; }}
              role="menuitemradio"
              aria-checked={stageDropdownAccount.disqualified_reason === reason}
              className={`inline-stage-dropdown__submenu-option ${stageDropdownAccount.disqualified_reason === reason ? "inline-stage-dropdown__submenu-option--selected" : ""} ${highlightedReasonIndex === reasonIndex ? "inline-stage-dropdown__submenu-option--keyboard-active" : ""}`}
              onClick={() => {
                void handleInlineStageChange(stageDropdownAccountId, "Disqualified", reason);
              }}
              onMouseEnter={() => setHighlightedReasonIndex(reasonIndex)}
              onFocus={() => setHighlightedReasonIndex(reasonIndex)}
              onKeyDown={(event) => handleReasonOptionKeyDown(event, reasonIndex)}
            >
              {reason}
              {reasonIndex < 9 && (
                <span className="inline-stage-dropdown__shortcut">{reasonIndex + 1}</span>
              )}
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}
interface InlinePriorityDropdownProps {
  priorityDropdownAccountId: NullableEntityId;
  priorityDropdownPos: { top: number; left: number } | null;
  priorityDropdownAccount: Account | null;
  priorityDropdownRef: React.RefObject<HTMLDivElement>;
  handleInlinePriorityChange: (accountId: EntityId, newPriority: AccountPriority | null) => Promise<void>;
  onClose?: () => void;
}

export function InlinePriorityDropdown({
  priorityDropdownAccountId,
  priorityDropdownPos,
  priorityDropdownAccount,
  priorityDropdownRef,
  handleInlinePriorityChange,
  onClose,
}: InlinePriorityDropdownProps) {
  const [highlightedPriorityIndex, setHighlightedPriorityIndex] = useState(0);
  const priorityOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isVisible = priorityDropdownAccountId !== null && !!priorityDropdownPos && !!priorityDropdownAccount;

  const focusPriorityOptionAt = useCallback((nextIndex: number) => {
    const normalized = (nextIndex + PRIORITY_OPTION_COUNT) % PRIORITY_OPTION_COUNT;
    setHighlightedPriorityIndex(normalized);
    priorityOptionRefs.current[normalized]?.focus();
  }, []);

  const selectPriorityAt = useCallback((index: number) => {
    if (priorityDropdownAccountId === null) return;
    void handleInlinePriorityChange(priorityDropdownAccountId, getPriorityOptionValue(index));
  }, [handleInlinePriorityChange, priorityDropdownAccountId]);

  const findPriorityIndexForKey = useCallback((key: string, currentIndex: number) => {
    const normalizedKey = key.toLowerCase();
    for (let offset = 1; offset <= PRIORITY_OPTION_COUNT; offset += 1) {
      const nextIndex = (currentIndex + offset) % PRIORITY_OPTION_COUNT;
      if (getPriorityOptionLabel(nextIndex).toLowerCase().startsWith(normalizedKey)) {
        return nextIndex;
      }
    }
    return currentIndex;
  }, []);

  const handlePriorityOptionKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, optionIndex: number) => {
    if (/^[1-9]$/.test(event.key)) {
      const quickIndex = Number(event.key) - 1;
      if (quickIndex < PRIORITY_OPTION_COUNT) {
        event.preventDefault();
        selectPriorityAt(quickIndex);
      }
      return;
    }

    if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      focusPriorityOptionAt(findPriorityIndexForKey(event.key, optionIndex));
      return;
    }

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusPriorityOptionAt(optionIndex + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusPriorityOptionAt(optionIndex - 1);
        break;
      case "Home":
        event.preventDefault();
        focusPriorityOptionAt(0);
        break;
      case "End":
        event.preventDefault();
        focusPriorityOptionAt(PRIORITY_OPTION_COUNT - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        selectPriorityAt(optionIndex);
        break;
      case "Escape":
        event.preventDefault();
        onClose?.();
        break;
    }
  }, [findPriorityIndexForKey, focusPriorityOptionAt, onClose, selectPriorityAt]);

  useEffect(() => {
    if (!isVisible) return;
    const selectedPriorityIndex = priorityDropdownAccount.priority
      ? ACCOUNT_PRIORITIES.indexOf(priorityDropdownAccount.priority as AccountPriority) + 1
      : 0;
    const initialIndex = selectedPriorityIndex > 0 || !priorityDropdownAccount.priority ? selectedPriorityIndex : 0;
    setHighlightedPriorityIndex(initialIndex);
    const rafId = window.requestAnimationFrame(() => {
      priorityOptionRefs.current[initialIndex]?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [isVisible, priorityDropdownAccount?.priority]);

  if (priorityDropdownAccountId === null || !priorityDropdownPos || !priorityDropdownAccount) {
    return null;
  }

  return (
    <>
      {createPortal(
        <div
          ref={priorityDropdownRef}
          className="inline-stage-dropdown"
          style={{ top: priorityDropdownPos.top, left: priorityDropdownPos.left }}
          role="menu"
          aria-label="Change priority"
        >
          {Array.from({ length: PRIORITY_OPTION_COUNT }, (_, optionIndex) => {
            const priority = getPriorityOptionValue(optionIndex);
            const label = getPriorityOptionLabel(optionIndex);
            const isSelected = priority === null
              ? !priorityDropdownAccount.priority
              : priorityDropdownAccount.priority === priority;
            const iconColor = priority === null ? "#94a3b8" : PRIORITY_CONFIG[priority].color;
            return (
              <button
                key={label}
                ref={(node) => { priorityOptionRefs.current[optionIndex] = node; }}
                role="menuitemradio"
                aria-checked={isSelected}
                className={`inline-stage-dropdown__option ${isSelected ? "inline-stage-dropdown__option--selected" : ""} ${highlightedPriorityIndex === optionIndex ? "inline-stage-dropdown__option--keyboard-active" : ""}`}
                onClick={() => {
                  void handleInlinePriorityChange(priorityDropdownAccountId, priority);
                }}
                onMouseEnter={() => setHighlightedPriorityIndex(optionIndex)}
                onFocus={() => setHighlightedPriorityIndex(optionIndex)}
                onKeyDown={(event) => handlePriorityOptionKeyDown(event, optionIndex)}
              >
                <span className="inline-stage-dropdown__icon" style={{ color: iconColor }}>
                  <PriorityIcon priority={priority} size={14} />
                </span>
                {label}
                {optionIndex < 9 && (
                  <span className="inline-stage-dropdown__shortcut">{optionIndex + 1}</span>
                )}
              </button>
            );
          })}
        </div>,
        document.body
      )}
    </>
  );
}
