import type { ReactNode } from "react";
import "./IconTransition.css";

interface IconTransitionProps {
  active: boolean;
  idleIcon: ReactNode;
  activeIcon: ReactNode;
  className?: string;
  idleIconClassName?: string;
  activeIconClassName?: string;
}

/**
 * Crossfades and scales between two same-size icons without changing layout.
 * Useful for transient action feedback such as copy → check or save → saved.
 */
export function IconTransition({
  active,
  idleIcon,
  activeIcon,
  className = "",
  idleIconClassName = "",
  activeIconClassName = "",
}: IconTransitionProps) {
  return (
    <span
      className={`icon-transition${active ? " icon-transition--active" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <span
        className={`icon-transition__icon icon-transition__icon--idle${idleIconClassName ? ` ${idleIconClassName}` : ""}`}
      >
        {idleIcon}
      </span>
      <span
        className={`icon-transition__icon icon-transition__icon--active${activeIconClassName ? ` ${activeIconClassName}` : ""}`}
      >
        {activeIcon}
      </span>
    </span>
  );
}
