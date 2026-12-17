import { NavArrowLeftIcon, NavArrowRightIcon } from "../icons";
import { ShortcutChip } from "../ShortcutChip";
import { HeaderActionButton } from "../HeaderActionButton";
import "./SessionDetailNavigationControls.css";

interface SessionDetailNavigationControlsProps {
  canSelectPreviousSession: boolean;
  canSelectNextSession: boolean;
  onPreviousSession: () => void;
  onNextSession: () => void;
}

export function SessionDetailNavigationControls({
  canSelectPreviousSession,
  canSelectNextSession,
  onPreviousSession,
  onNextSession,
}: SessionDetailNavigationControlsProps) {
  return (
    <div
      className="session-detail-navigation"
      role="group"
      aria-label="Meeting navigation"
    >
      <ShortcutChip
        label="Previous meeting"
        shortcut="⌥⇧↑"
        position="bottom"
        delay={250}
      >
        <HeaderActionButton
          label="Previous meeting"
          tooltip={null}
          className="session-detail-navigation__button"
          icon={
            <NavArrowLeftIcon
              width={16}
              height={16}
            />
          }
          onClick={onPreviousSession}
          disabled={!canSelectPreviousSession}
        />
      </ShortcutChip>
      <ShortcutChip
        label="Next meeting"
        shortcut="⌥⇧↓"
        position="bottom"
        delay={250}
      >
        <HeaderActionButton
          label="Next meeting"
          tooltip={null}
          className="session-detail-navigation__button"
          icon={
            <NavArrowRightIcon
              width={16}
              height={16}
            />
          }
          onClick={onNextSession}
          disabled={!canSelectNextSession}
        />
      </ShortcutChip>
    </div>
  );
}
