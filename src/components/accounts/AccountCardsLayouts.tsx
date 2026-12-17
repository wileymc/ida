import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAccountLogoImage } from "../../hooks/useAccountLogoImage";
import { getPrimaryAccountDomain } from "../../utils/accountDomains";
import { StageIcon as SharedStageIcon, stageBadgeStyle } from "../StageIcon";
import { PriorityIcon } from "../PriorityIcon";
import { ExpandIcon, MoreVerticalIcon, PencilIcon, TrashIcon } from "../icons";
import { Tooltip } from "../Tooltip";
import { ActionIconButton } from "../ActionIconButton";
import { estimateMenuHeight } from "../shared/menuPosition";
import { PiSnowflake } from "react-icons/pi";
import { MdOutlineTimer } from "react-icons/md";
import type { Account, AccountPriority, AccountStage, AccountSummary, StageConfig } from "../../types";
import { PRIORITY_CONFIG } from "../../types";
import { formatActivityTime, formatLastTouch } from "../../utils/activityTime";
import { formatNextMeetingTime } from "../../utils/meetingTime";
import { isAccountCold } from "../../utils/accountActivity";

export type PipelineColumn = { key: string; label: string; stage: AccountStage | null };

const ACCOUNT_ROW_NAVIGATION_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
]);

export function focusAccountRowFromKeyboard(row: HTMLElement | null): void {
  if (!row) return;
  row
    .closest<HTMLElement>(".account-list")
    ?.setAttribute("data-keyboard-navigation", "true");
  row.focus();
}

export const normalizeStageValue = (stage: string | null | undefined): string | null => {
  if (!stage) return null;
  const trimmed = stage.trim();
  return trimmed ? trimmed.toLowerCase() : null;
};

function formatTotalDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "0h";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

function formatDealValue(value: number | null): string | null {
  if (value === null || value === undefined) return null;
  if (value >= 1000000) {
    return `$${(value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1)}M`;
  }
  if (value >= 1000) {
    return `$${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}K`;
  }
  return `$${value.toLocaleString()}`;
}

function AccountCardLogo({ name, domain }: { name: string; domain: string | null }) {
  const {
    logoUrl,
    hasError: logoError,
    isLoading,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, 64);

  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() || "")
    .join("");

  const hue = name.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
  const backgroundColor = `hsl(${hue}, 45%, 55%)`;

  if (!logoUrl || logoError) {
    return (
      <div className="account-card__logo account-card__logo--fallback" style={{ backgroundColor }}>
        <span className="account-card__logo-initials">{initials}</span>
      </div>
    );
  }

  return (
    <div className={`account-card__logo ${isLoading ? "account-card__logo--loading" : ""}`}>
      <img
        src={logoUrl}
        alt={`${name} logo`}
        className="account-card__logo-image"
        decoding="async"
        loading="lazy"
        onError={handleError}
        onLoad={handleLoad}
      />
      {isLoading && (
        <div className="account-card__logo-placeholder" style={{ backgroundColor }}>
          <span className="account-card__logo-initials">{initials}</span>
        </div>
      )}
    </div>
  );
}

interface AccountsGridProps {
  sortedAccounts: AccountSummary[];
  configuredStageConfigs: StageConfig[];
  nextMeetingHighlights: Set<number | string>;
  onViewAccount: (accountId: number | string) => void;
  openStageDropdown: (e: React.MouseEvent | React.KeyboardEvent, accountId: number | string) => void;
  openPriorityDropdown: (e: React.MouseEvent | React.KeyboardEvent, accountId: number | string) => void;
  renderAssigneeControl: (account: Account) => React.ReactNode;
  isPartnerAccount: (account: Account) => boolean;
  gridHoverReady: boolean;
}

export function AccountsGrid({
  sortedAccounts,
  configuredStageConfigs,
  nextMeetingHighlights,
  onViewAccount,
  openStageDropdown,
  openPriorityDropdown,
  renderAssigneeControl,
  isPartnerAccount,
  gridHoverReady,
}: AccountsGridProps) {
  return (
    <div className={`account-cards-grid ${gridHoverReady ? "account-cards-grid--ready" : ""}`}>
      {sortedAccounts.map((summary) => {
        const { account, session_count, total_duration, last_session_at, next_session_at } = summary;
        const isCold = isAccountCold(last_session_at, next_session_at);
        const stage = account.stage as AccountStage | null;
        const isPartner = isPartnerAccount(account);
        const primaryDomain = getPrimaryAccountDomain(account.domain);
        const nextMeeting = formatNextMeetingTime(next_session_at);
        const activity = formatActivityTime(last_session_at);
        const isNextMeetingUpdated = nextMeetingHighlights.has(account.id);

        return (
          <div
            key={account.id}
            className={`account-card ${isCold ? "account-card--cold" : ""}`}
            onClick={() => onViewAccount(account.id)}
          >
            <div className="account-card__header">
              <AccountCardLogo name={account.name} domain={account.domain} />
              <div className="account-card__info">
                <h3 className="account-card__name">{account.name}</h3>
                {primaryDomain && <span className="account-card__domain">{primaryDomain}</span>}
              </div>
              <div className="account-card__top-right">
                <span className="account-card__assignees account-card__assignees--top-right">
                  {renderAssigneeControl(account)}
                </span>
              </div>
            </div>

            <div className="account-card__meta">
              {isPartner ? (
                <span className="account-card__stage account-card__stage--partner">
                  Partner
                </span>
              ) : stage ? (
                <Tooltip content="Set stage" position="top">
                  <span
                    className={`account-card__stage account-card__stage--${stage.toLowerCase().replace(" ", "-")} stage-clickable`}
                    style={stageBadgeStyle(stage, configuredStageConfigs)}
                    onClick={(e) => openStageDropdown(e, account.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                        openStageDropdown(e, account.id);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-haspopup="menu"
                    aria-label={`Change stage for ${account.name}`}
                  >
                    <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={10} />
                    {stage}
                  </span>
                </Tooltip>
              ) : (
                <Tooltip content="Set stage" position="top">
                  <span
                    className="account-card__stage account-card__stage--no-stage stage-clickable"
                    onClick={(e) => openStageDropdown(e, account.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                        openStageDropdown(e, account.id);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-haspopup="menu"
                    aria-label={`Set stage for ${account.name}`}
                  >
                    No Stage
                  </span>
                </Tooltip>
              )}
              {account.priority ? (
                <span
                  className="account-card__priority priority-clickable"
                  style={{ color: PRIORITY_CONFIG[account.priority as AccountPriority]?.color }}
                  onClick={(e) => openPriorityDropdown(e, account.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                      openPriorityDropdown(e, account.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-haspopup="menu"
                  aria-label={`Priority ${account.priority}`}
                >
                  <PriorityIcon priority={account.priority} size={16} />
                </span>
              ) : (
                <span
                  className="account-card__priority account-card__priority--none priority-clickable"
                  onClick={(e) => openPriorityDropdown(e, account.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                      openPriorityDropdown(e, account.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-haspopup="menu"
                  aria-label={`Set priority for ${account.name}`}
                >
                  <PriorityIcon priority={null} size={16} />
                </span>
              )}
              {isCold && (
                <span className="account-card__cold-indicator" title="No activity in 7+ days">
                  <PiSnowflake />
                </span>
              )}
              {account.estimated_deal_size !== null && account.estimated_deal_size !== undefined && (
                <span className="account-card__deal-value">{formatDealValue(account.estimated_deal_size)}</span>
              )}
              {account.estimated_deal_size !== null && account.estimated_deal_size !== undefined && (session_count > 0 || total_duration > 0) && (
                <span className="account-card__meta-dot">·</span>
              )}
              {session_count > 0 && (
                <span className="account-card__session-count">{session_count} meeting{session_count !== 1 ? "s" : ""}</span>
              )}
              {session_count > 0 && total_duration > 0 && <span className="account-card__meta-dot">·</span>}
              {total_duration > 0 && (
                <span className="account-card__duration">
                  <MdOutlineTimer className="account-card__duration-icon" />
                  {formatTotalDuration(total_duration)}
                </span>
              )}
            </div>

            <div className="account-card__footer">
              {nextMeeting.hasNextMeeting ? (
                <>
                  <span className="account-card__footer-label">Next meeting</span>
                  <span className={`account-card__footer-value account-card__footer-value--next-meeting ${isNextMeetingUpdated ? "account-card__footer-value--updated" : ""}`}>
                    {nextMeeting.primary}, {nextMeeting.secondary}
                  </span>
                </>
              ) : last_session_at ? (
                <>
                  <span className="account-card__footer-label">Last activity</span>
                  <span className={`account-card__footer-value ${isCold ? "account-card__footer-value--cold" : ""}`}>
                    {activity.value}
                  </span>
                </>
              ) : (
                <span className="account-card__footer-value account-card__footer-value--empty">No meetings yet</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface AccountsListProps {
  sortedAccounts: AccountSummary[];
  configuredStageConfigs: StageConfig[];
  nextMeetingHighlights: Set<number | string>;
  stageDropdownAccountId: number | string | null;
  priorityDropdownAccountId: number | string | null;
  assigneeDropdownAccountId: number | string | null;
  onViewAccount: (accountId: number | string) => void;
  openStageDropdown: (e: React.MouseEvent | React.KeyboardEvent, accountId: number | string) => void;
  openPriorityDropdown: (e: React.MouseEvent | React.KeyboardEvent, accountId: number | string) => void;
  handleEditAccount: (account: Account, e: React.MouseEvent) => void;
  handleDeleteAccount: (accountId: number | string, e: React.MouseEvent) => void;
  renderAssigneeControl: (account: Account) => React.ReactNode;
  isPartnerAccount: (account: Account) => boolean;
}

export function AccountsList({
  sortedAccounts,
  configuredStageConfigs,
  nextMeetingHighlights,
  stageDropdownAccountId,
  priorityDropdownAccountId,
  assigneeDropdownAccountId,
  onViewAccount,
  openStageDropdown,
  openPriorityDropdown,
  handleEditAccount,
  handleDeleteAccount,
  renderAssigneeControl,
  isPartnerAccount,
}: AccountsListProps) {
  const hasOpenRowControl =
    stageDropdownAccountId !== null ||
    priorityDropdownAccountId !== null ||
    assigneeDropdownAccountId !== null;

  return (
    <div
      className="account-list"
      data-has-open-row-control={hasOpenRowControl ? "true" : undefined}
      onKeyDownCapture={(event) => {
        if (ACCOUNT_ROW_NAVIGATION_KEYS.has(event.key)) {
          event.currentTarget.setAttribute("data-keyboard-navigation", "true");
        }
      }}
      onPointerDown={(event) => {
        event.currentTarget.removeAttribute("data-keyboard-navigation");
      }}
    >
      {sortedAccounts.map((summary) => {
        const { account, session_count, total_duration, last_session_at, next_session_at } = summary;
        const isCold = isAccountCold(last_session_at, next_session_at);
        const stage = account.stage as AccountStage | null;
        const isPartner = isPartnerAccount(account);
        const nextMeeting = formatNextMeetingTime(next_session_at);
        const isNextMeetingUpdated = nextMeetingHighlights.has(account.id);
        const isStageDropdownOpen = stageDropdownAccountId !== null && String(stageDropdownAccountId) === String(account.id);
        const isPriorityDropdownOpen = priorityDropdownAccountId !== null && String(priorityDropdownAccountId) === String(account.id);
        const isAssigneeDropdownOpen = assigneeDropdownAccountId !== null && String(assigneeDropdownAccountId) === String(account.id);
        const isRowControlOpen =
          isStageDropdownOpen ||
          isPriorityDropdownOpen ||
          isAssigneeDropdownOpen;

        return (
          <div
            key={account.id}
            data-account-id={String(account.id)}
            className={`account-row navigable-row ${isCold ? "account-row--cold" : ""} ${isRowControlOpen ? "account-row--control-open" : ""} ${isStageDropdownOpen ? "account-row--stage-open" : ""} ${isPriorityDropdownOpen ? "account-row--priority-open" : ""} ${isAssigneeDropdownOpen ? "account-row--assignees-open" : ""}`}
            onClick={() => onViewAccount(account.id)}
            onKeyDown={(event) => {
              const target = event.target as HTMLElement;
              const isRowTarget = target === event.currentTarget;
              const isInteractiveChild = !isRowTarget && !!target.closest("button, a, input, select, textarea, [role='button']");

              if (isInteractiveChild) return;

              if (event.key === "ArrowDown") {
                event.preventDefault();
                const nextRow = event.currentTarget
                  .nextElementSibling as HTMLElement | null;
                focusAccountRowFromKeyboard(nextRow);
                return;
              }

              if (event.key === "ArrowUp") {
                event.preventDefault();
                const prevRow = event.currentTarget
                  .previousElementSibling as HTMLElement | null;
                focusAccountRowFromKeyboard(prevRow);
                return;
              }

              if (event.key === "Home") {
                event.preventDefault();
                const list = event.currentTarget.parentElement;
                const firstRow = list?.querySelector<HTMLElement>(".account-row");
                focusAccountRowFromKeyboard(firstRow ?? null);
                return;
              }

              if (event.key === "End") {
                event.preventDefault();
                const list = event.currentTarget.parentElement;
                const rows = list?.querySelectorAll<HTMLElement>(".account-row");
                focusAccountRowFromKeyboard(
                  rows?.item(rows.length - 1) ?? null,
                );
                return;
              }

              if (event.key.toLowerCase() === "s" && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                const stageTrigger = event.currentTarget.querySelector<HTMLElement>(".stage-clickable");
                stageTrigger?.focus();
                stageTrigger?.click();
                return;
              }

              if (event.key.toLowerCase() === "p" && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                const priorityTrigger = event.currentTarget.querySelector<HTMLElement>(".priority-clickable");
                priorityTrigger?.focus();
                priorityTrigger?.click();
                return;
              }

              if (event.key.toLowerCase() === "a" && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                const assigneeTrigger = event.currentTarget.querySelector<HTMLElement>(".account-row__assignees .task-assignee-picker__row-button");
                assigneeTrigger?.focus();
                assigneeTrigger?.click();
                return;
              }

              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onViewAccount(account.id);
              }
            }}
            role="button"
            tabIndex={0}
          >
            <div className="account-row__left">
              <AccountCardLogo name={account.name} domain={account.domain} />
              <span className="account-row__name">{account.name}</span>
            </div>
            {isPartner ? (
              <span className="account-row__stage account-row__stage--partner">
                Partner
              </span>
            ) : stage ? (
              <Tooltip content="Set stage" position="top" disabled={isStageDropdownOpen}>
                <span
                  className={`account-row__stage account-row__stage--${stage.toLowerCase().replace(" ", "-")} stage-clickable`}
                  style={stageBadgeStyle(stage, configuredStageConfigs)}
                  onClick={(e) => openStageDropdown(e, account.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                      openStageDropdown(e, account.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-haspopup="menu"
                  aria-label={`Change stage for ${account.name}`}
                >
                  <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={10} />
                  {stage}
                </span>
              </Tooltip>
            ) : (
              <Tooltip content="Set stage" position="top" disabled={isStageDropdownOpen}>
                <span
                  className="account-row__stage account-row__stage--no-stage stage-clickable"
                  onClick={(e) => openStageDropdown(e, account.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                      openStageDropdown(e, account.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-haspopup="menu"
                  aria-label={`Set stage for ${account.name}`}
                >
                  No Stage
                </span>
              </Tooltip>
            )}
            <Tooltip content={account.priority ? `Priority: ${account.priority}` : "Set priority"} position="top" disabled={isPriorityDropdownOpen}>
              <span
                className={`account-row__priority priority-clickable ${!account.priority ? "account-row__priority--none" : ""}`}
                style={account.priority ? { color: PRIORITY_CONFIG[account.priority as AccountPriority]?.color } : undefined}
                onClick={(e) => openPriorityDropdown(e, account.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
                    openPriorityDropdown(e, account.id);
                  }
                }}
                role="button"
                tabIndex={0}
                aria-haspopup="menu"
                aria-label={account.priority ? `Change priority for ${account.name}` : `Set priority for ${account.name}`}
              >
                <PriorityIcon priority={account.priority} size={16} />
              </span>
            </Tooltip>
            <span className={`account-row__deal-size ${account.estimated_deal_size === null || account.estimated_deal_size === undefined ? "account-row__deal-size--empty" : ""}`}>
              {account.estimated_deal_size !== null && account.estimated_deal_size !== undefined ? formatDealValue(account.estimated_deal_size) : "-"}
            </span>
            <div className="account-row__right">
              <span className={`account-row__next-meeting ${nextMeeting.hasNextMeeting ? "account-row__next-meeting--active" : ""} ${isNextMeetingUpdated ? "account-row__next-meeting--updated" : ""}`}>
                {nextMeeting.hasNextMeeting ? `${nextMeeting.primary}, ${nextMeeting.secondary}` : "-"}
              </span>
              <span className="account-row__assignees">
                {renderAssigneeControl(account)}
              </span>
              <span className="account-row__stat">
                {session_count}
              </span>
              <span className={`account-row__date ${!last_session_at ? "account-row__date--empty" : ""} ${isCold ? "account-row__date--cold" : ""}`}>
                {formatLastTouch(last_session_at)}
              </span>
              <span className="account-row__stat account-row__duration">
                {formatTotalDuration(total_duration)}
              </span>
              <div className="account-row__actions">
                <ActionIconButton
                  label="Edit account"
                  size="compact"
                  onClick={(e) => handleEditAccount(account, e)}
                >
                  <PencilIcon width={12} height={12} />
                </ActionIconButton>
                <ActionIconButton
                  label="Delete account"
                  size="compact"
                  tone="danger"
                  onClick={(e) => handleDeleteAccount(account.id, e)}
                >
                  <TrashIcon width={12} height={12} />
                </ActionIconButton>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface AccountsPipelineProps {
  sortedAccounts: AccountSummary[];
  configuredStages: AccountStage[];
  configuredStageConfigs: StageConfig[];
  pipelineColumns: PipelineColumn[];
  hiddenColumns: Set<string>;
  dropTargetColumn: string | null;
  draggingAccountId: number | string | null;
  suppressPipelineHover: boolean;
  nextMeetingHighlights: Set<number | string>;
  stageDropdownAccountId: number | string | null;
  stageDropdownRef: React.RefObject<HTMLDivElement>;
  stageDisqualifiedSubmenuPortalRef: React.RefObject<HTMLDivElement>;
  onViewAccount: (accountId: number | string) => void;
  openStageDropdown: (
    e: React.MouseEvent | React.KeyboardEvent,
    accountId: number | string,
    placement?: "dropdown" | "submenu",
  ) => void;
  scheduleStageDropdownHoverClose: () => void;
  handleEditAccount: (account: Account, e: React.MouseEvent) => void;
  handleDeleteAccount: (accountId: number | string, e: React.MouseEvent) => void;
  renderAssigneeControl: (account: Account) => React.ReactNode;
  isPartnerAccount: (account: Account) => boolean;
  handleDragOver: (e: React.DragEvent, columnKey: string) => void;
  handleDrop: (e: React.DragEvent, targetStage: AccountStage | null) => Promise<void>;
  handleDragStart: (e: React.DragEvent, accountId: number | string) => void;
  handleDragEnd: () => void;
}

export function AccountsPipeline({
  sortedAccounts,
  configuredStages,
  configuredStageConfigs,
  pipelineColumns,
  hiddenColumns,
  dropTargetColumn,
  draggingAccountId,
  suppressPipelineHover,
  nextMeetingHighlights,
  stageDropdownAccountId,
  stageDropdownRef,
  stageDisqualifiedSubmenuPortalRef,
  onViewAccount,
  openStageDropdown,
  scheduleStageDropdownHoverClose,
  handleEditAccount,
  handleDeleteAccount,
  renderAssigneeControl,
  isPartnerAccount,
  handleDragOver,
  handleDrop,
  handleDragStart,
  handleDragEnd,
}: AccountsPipelineProps) {
  const [cardMenu, setCardMenu] = useState<{
    accountId: number | string;
    top: number;
    left: number;
  } | null>(null);
  const cardMenuRef = useRef<HTMLDivElement>(null);
  const cardMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuPointerDownAccountIdRef = useRef<number | string | null>(null);
  const stageSubmenuWasOpenRef = useRef(false);

  useEffect(() => {
    const stageSubmenuIsOpen = cardMenu !== null && stageDropdownAccountId !== null &&
      String(cardMenu.accountId) === String(stageDropdownAccountId);
    if (stageSubmenuWasOpenRef.current && !stageSubmenuIsOpen) {
      const menu = cardMenuRef.current;
      const interactionReturnedToMenu = Boolean(
        menu?.matches(":hover") || menu?.contains(document.activeElement),
      );
      // Closing a flyout after moving to another root-menu item must not also
      // dismiss the root menu. A completed submenu action still closes both.
      if (!interactionReturnedToMenu) setCardMenu(null);
    }
    stageSubmenuWasOpenRef.current = stageSubmenuIsOpen;
  }, [cardMenu, stageDropdownAccountId]);

  useEffect(() => {
    if (!cardMenu) return;

    const focusFrame = window.requestAnimationFrame(() => {
      cardMenuRef.current
        ?.querySelector<HTMLButtonElement>("[role='menuitem']")
        ?.focus({ preventScroll: true });
    });
    const stageSubmenuIsOpen = stageDropdownAccountId !== null &&
      String(cardMenu.accountId) === String(stageDropdownAccountId);
    const isInsideMenuTree = (event: Event) => event.composedPath().some((target) => {
      if (!(target instanceof Node)) return false;
      return Boolean(
        cardMenuTriggerRef.current?.contains(target) ||
        cardMenuRef.current?.contains(target) ||
        (stageSubmenuIsOpen && stageDropdownRef.current?.contains(target)) ||
        (stageSubmenuIsOpen && stageDisqualifiedSubmenuPortalRef.current?.contains(target)),
      );
    });
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!isInsideMenuTree(event)) setCardMenu(null);
    };
    const closeOnFocusOutside = (event: FocusEvent) => {
      if (!isInsideMenuTree(event)) setCardMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || stageSubmenuIsOpen) return;
      event.preventDefault();
      setCardMenu(null);
      cardMenuTriggerRef.current?.focus({ preventScroll: true });
    };
    const closeOnViewportChange = (event: Event) => {
      // A scrollable submenu remains part of the active interaction surface.
      if (event.type === "scroll" && isInsideMenuTree(event)) return;
      setCardMenu(null);
    };

    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("focusin", closeOnFocusOutside);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    window.visualViewport?.addEventListener("resize", closeOnViewportChange);
    window.visualViewport?.addEventListener("scroll", closeOnViewportChange);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("focusin", closeOnFocusOutside);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
      window.visualViewport?.removeEventListener("resize", closeOnViewportChange);
      window.visualViewport?.removeEventListener("scroll", closeOnViewportChange);
    };
  }, [cardMenu, stageDisqualifiedSubmenuPortalRef, stageDropdownAccountId, stageDropdownRef]);

  const toggleCardMenu = (event: React.MouseEvent<HTMLButtonElement>, accountId: number | string) => {
    event.preventDefault();
    event.stopPropagation();
    if (cardMenu && String(cardMenu.accountId) === String(accountId)) {
      setCardMenu(null);
      return;
    }

    cardMenuTriggerRef.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    const menuWidth = 190;
    const estimatedMenuHeight = estimateMenuHeight(4, 1);
    const viewportPadding = 8;
    const top = rect.bottom + 4 + estimatedMenuHeight <= window.innerHeight - viewportPadding
      ? rect.bottom + 4
      : Math.max(viewportPadding, rect.top - estimatedMenuHeight - 4);
    const left = Math.min(
      Math.max(viewportPadding, rect.right - menuWidth),
      window.innerWidth - menuWidth - viewportPadding,
    );
    setCardMenu({ accountId, top, left });
  };

  const menuAccount = cardMenu
    ? sortedAccounts.find(({ account }) => String(account.id) === String(cardMenu.accountId))?.account ?? null
    : null;

  return (
    <>
      <div className={`pipeline-board ${draggingAccountId !== null ? "pipeline-board--dragging" : ""} ${suppressPipelineHover ? "pipeline-board--hover-suppressed" : ""}`}>
      {(() => {
        const configuredLower = new Set(
          configuredStages.map((stage) => normalizeStageValue(stage))
        );
        const observedStageColumns = Array.from(
          new Set(
            sortedAccounts
              .filter((summary) => !isPartnerAccount(summary.account))
              .map((summary) => summary.account.stage)
              .filter((stage): stage is string => Boolean(normalizeStageValue(stage)))
              .filter((stage) => !configuredLower.has(normalizeStageValue(stage)))
          )
        ).map((stage) => ({
          key: `stage-unmapped-${stage.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          label: stage,
          stage,
        }));

        const hasPartnerAccounts = sortedAccounts.some((summary) => isPartnerAccount(summary.account));
        const partnerColumns = hasPartnerAccounts
          ? [{ key: "partner", label: "Partners", stage: null as AccountStage | null }]
          : [];
        return [...partnerColumns, ...pipelineColumns, ...observedStageColumns];
      })()
        .filter((col) => !hiddenColumns.has(col.key))
        .map((col) => {
          const stage = col.stage;
          const isPartnerColumn = col.key === "partner";
          const stageAccounts = sortedAccounts.filter((s) => {
            const isPartner = isPartnerAccount(s.account);
            if (isPartnerColumn) return isPartner;
            if (isPartner) return false;
            const accountStage = s.account.stage as AccountStage | null;
            return stage === null
              ? !normalizeStageValue(accountStage)
              : normalizeStageValue(accountStage) === normalizeStageValue(stage);
          });
          const stageKey = col.key;

          return (
            <div
              key={stageKey}
              className={`pipeline-column ${dropTargetColumn === stageKey ? "pipeline-column--drop-target" : ""}`}
              onDragOver={(e) => {
                if (!isPartnerColumn) handleDragOver(e, stageKey);
              }}
              onDrop={(e) => {
                if (!isPartnerColumn) void handleDrop(e, stage);
              }}
            >
              <div className={`pipeline-column__header pipeline-column__header--${stageKey}`}>
                <div className="pipeline-column__title">
                  {stage ? (
                    <span style={stageBadgeStyle(stage, configuredStageConfigs)} className="inline-stage-dropdown__icon">
                      <SharedStageIcon stage={stage} configs={configuredStageConfigs} size={14} />
                    </span>
                  ) : null}
                  <span>{col.label}</span>
                </div>
                <span className="pipeline-column__count">{stageAccounts.length}</span>
              </div>
              <div className="pipeline-column__cards">
                {stageAccounts.map((summary) => {
                  const { account, session_count, total_duration, last_session_at, next_session_at } = summary;
                  const isCold = isAccountCold(last_session_at, next_session_at);
                  const isDragging = draggingAccountId === account.id;
                  const isPartner = isPartnerAccount(account);
                  const isCardMenuOpen = cardMenu !== null &&
                    String(cardMenu.accountId) === String(account.id);
                  const primaryDomain = getPrimaryAccountDomain(account.domain);
                  const activity = formatActivityTime(last_session_at);
                  const nextMeeting = formatNextMeetingTime(next_session_at);
                  const isNextMeetingUpdated = nextMeetingHighlights.has(account.id);

                  return (
                    <div
                      key={account.id}
                      className={`pipeline-card ${isCold ? "pipeline-card--cold" : ""} ${isDragging ? "pipeline-card--dragging" : ""}`}
                      draggable={!isPartner && !isCardMenuOpen}
                      onDragStart={(e) => {
                        if (
                          isPartner ||
                          (menuPointerDownAccountIdRef.current !== null &&
                            String(menuPointerDownAccountIdRef.current) === String(account.id))
                        ) {
                          e.preventDefault();
                          menuPointerDownAccountIdRef.current = null;
                          return;
                        }
                        handleDragStart(e, account.id);
                      }}
                      onDragEnd={handleDragEnd}
                      onClick={() => onViewAccount(account.id)}
                    >
                      <div className="pipeline-card__header">
                        <AccountCardLogo name={account.name} domain={account.domain} />
                        <div className="pipeline-card__info">
                          <span className="pipeline-card__name">{account.name}</span>
                          {primaryDomain && <span className="pipeline-card__domain">{primaryDomain}</span>}
                        </div>
                        <div className="pipeline-card__top-right">
                          <span className="pipeline-card__assignees">
                            {renderAssigneeControl(account)}
                          </span>
                        </div>
                      </div>
                      {((account.estimated_deal_size !== null && account.estimated_deal_size !== undefined) || session_count > 0 || total_duration > 0 || isCold) && (
                        <div className="pipeline-card__meta">
                          {isCold && (
                            <span className="pipeline-card__cold-indicator" title="No activity in 7+ days">
                              <PiSnowflake />
                            </span>
                          )}
                          {account.estimated_deal_size !== null && account.estimated_deal_size !== undefined && (
                            <span className="pipeline-card__deal-value">{formatDealValue(account.estimated_deal_size)}</span>
                          )}
                          {account.estimated_deal_size !== null && account.estimated_deal_size !== undefined && (session_count > 0 || total_duration > 0) && (
                            <span className="pipeline-card__meta-dot">·</span>
                          )}
                          {session_count > 0 && (
                            <span className="pipeline-card__session-count">{session_count} meeting{session_count !== 1 ? "s" : ""}</span>
                          )}
                          {session_count > 0 && total_duration > 0 && <span className="pipeline-card__meta-dot">·</span>}
                          {total_duration > 0 && (
                            <span className="pipeline-card__duration">
                              <MdOutlineTimer className="pipeline-card__duration-icon" />
                              {formatTotalDuration(total_duration)}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="pipeline-card__footer">
                        <div className="pipeline-card__footer-content">
                          {nextMeeting.hasNextMeeting ? (
                            <>
                              <span className="pipeline-card__footer-label">Next meeting</span>
                              <span className={`pipeline-card__footer-value pipeline-card__footer-value--next-meeting ${isNextMeetingUpdated ? "pipeline-card__footer-value--updated" : ""}`}>
                                {nextMeeting.primary}, {nextMeeting.secondary}
                              </span>
                            </>
                          ) : last_session_at ? (
                            <>
                              <span className="pipeline-card__footer-label">Last activity</span>
                              <span className={`pipeline-card__footer-value ${isCold ? "pipeline-card__footer-value--cold" : ""}`}>
                                {activity.value}
                              </span>
                            </>
                          ) : (
                            <span className="pipeline-card__footer-value pipeline-card__footer-value--empty">No meetings yet</span>
                          )}
                        </div>
                        <ActionIconButton
                          className="pipeline-card__menu-trigger"
                          label={`More actions for ${account.name}`}
                          tooltip="More actions"
                          size="compact"
                          aria-haspopup="menu"
                          aria-expanded={cardMenu?.accountId === account.id}
                          onClick={(event) => toggleCardMenu(event, account.id)}
                          onPointerDown={(event) => {
                            menuPointerDownAccountIdRef.current = account.id;
                            event.stopPropagation();
                          }}
                          onPointerUp={() => {
                            menuPointerDownAccountIdRef.current = null;
                          }}
                          onPointerCancel={() => {
                            menuPointerDownAccountIdRef.current = null;
                          }}
                          onDragStart={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                          }}
                        >
                          <MoreVerticalIcon />
                        </ActionIconButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {cardMenu && menuAccount && createPortal(
        <div
          ref={cardMenuRef}
          className="pipeline-card-menu"
          style={{ top: cardMenu.top, left: cardMenu.left }}
          role="menu"
          aria-label={`Actions for ${menuAccount.name}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)"),
            );
            if (items.length === 0) return;
            event.preventDefault();
            const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === "Home") items[0]?.focus({ preventScroll: true });
            else if (event.key === "End") items[items.length - 1]?.focus({ preventScroll: true });
            else if (event.key === "ArrowDown") items[(currentIndex + 1 + items.length) % items.length]?.focus({ preventScroll: true });
            else items[(currentIndex - 1 + items.length) % items.length]?.focus({ preventScroll: true });
          }}
        >
          <button
            type="button"
            className="pipeline-card-menu__item"
            role="menuitem"
            onClick={() => {
              setCardMenu(null);
              onViewAccount(menuAccount.id);
            }}
          >
            <ExpandIcon width={14} height={14} />
            Open account
          </button>
          <button
            type="button"
            className="pipeline-card-menu__item"
            role="menuitem"
            onClick={(event) => {
              setCardMenu(null);
              handleEditAccount(menuAccount, event);
            }}
          >
            <PencilIcon width={14} height={14} />
            Edit account
          </button>
          <button
            type="button"
            className="pipeline-card-menu__item pipeline-card-menu__item--submenu"
            data-stage-dropdown-trigger="true"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={stageDropdownAccountId !== null && String(stageDropdownAccountId) === String(menuAccount.id)}
            disabled={isPartnerAccount(menuAccount)}
            title={isPartnerAccount(menuAccount) ? "Partner accounts stay in the Partners column" : undefined}
            onMouseEnter={(event) => {
              if (!isPartnerAccount(menuAccount)) openStageDropdown(event, menuAccount.id, "submenu");
            }}
            onMouseLeave={scheduleStageDropdownHoverClose}
            onClick={(event) => openStageDropdown(event, menuAccount.id, "submenu")}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") openStageDropdown(event, menuAccount.id, "submenu");
            }}
          >
            <SharedStageIcon stage={menuAccount.stage} configs={configuredStageConfigs} size={14} />
            Move to Stage
            <span className="pipeline-card-menu__caret" aria-hidden="true">›</span>
          </button>
          <div className="pipeline-card-menu__separator" role="separator" />
          <button
            type="button"
            className="pipeline-card-menu__item pipeline-card-menu__item--danger"
            role="menuitem"
            onClick={(event) => {
              setCardMenu(null);
              void handleDeleteAccount(menuAccount.id, event);
            }}
          >
            <TrashIcon width={14} height={14} />
            Delete account
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}
