import type { HTMLAttributes, ReactNode } from "react";
import "./HeaderActionRow.css";

interface HeaderActionRowProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

export function HeaderActionRow({
  children,
  className = "",
  ...divProps
}: HeaderActionRowProps) {
  return (
    <div
      {...divProps}
      className={`header-action-row${className ? ` ${className}` : ""}`}
    >
      {children}
    </div>
  );
}
