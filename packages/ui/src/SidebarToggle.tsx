import { forwardRef, type ButtonHTMLAttributes } from "react";

export interface SidebarToggleProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  expanded: boolean;
}

/** The same sidebar affordance in IDA's title bar and factory app headers. */
export const SidebarToggle = forwardRef<HTMLButtonElement, SidebarToggleProps>(function SidebarToggle(
  { expanded, disabled, className = "", ...props }, ref,
) {
  const label = disabled ? "Sidebar unavailable in settings" : expanded ? "Collapse Sidebar" : "Open Sidebar";
  return (
    <button
      ref={ref}
      type="button"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      disabled={disabled}
      className={`title-bar-nav-btn title-bar-collapse-btn ${className}`}
      {...props}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <rect x="2.5" y="3.5" width="19" height="17" rx="3.5" fill="none" stroke="currentColor" strokeWidth="1.75" />
        <rect className="sidebar-toggle__panel" x="5" y="6" width="5" height="12" rx="1.5" fill="currentColor" opacity="0.55" />
      </svg>
    </button>
  );
});
