import type { ReactNode } from "react";
import "./HeaderActionGroup.css";

interface HeaderActionGroupProps {
  label: string;
  children: ReactNode;
  className?: string;
}

export function HeaderActionGroup({
  label,
  children,
  className = "",
}: HeaderActionGroupProps) {
  return (
    <div
      className={`header-action-group${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={label}
    >
      {children}
    </div>
  );
}
