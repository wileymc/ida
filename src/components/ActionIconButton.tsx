import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import "./ActionIconButton.css";

export type ActionIconButtonTone = "default" | "danger" | "accent";
export type ActionIconButtonAppearance =
  "ghost" | "surface" | "outline" | "surface-outline";
export type ActionIconButtonSize = "default" | "compact";

interface ActionIconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  tooltip?: ReactNode;
  tooltipPosition?: "top" | "bottom" | "left" | "right";
  tone?: ActionIconButtonTone;
  appearance?: ActionIconButtonAppearance;
  size?: ActionIconButtonSize;
}

export const ActionIconButton = forwardRef<
  HTMLButtonElement,
  ActionIconButtonProps
>(function ActionIconButton(
  {
    label,
    tooltip = label,
    tooltipPosition = "top",
    tone = "default",
    appearance = "ghost",
    size = "default",
    className = "",
    type = "button",
    children,
    ...buttonProps
  },
  ref,
) {
  const toneClass = tone === "default" ? "" : ` action-icon-button--${tone}`;
  const appearanceClass = ` action-icon-button--${appearance}`;
  const sizeClass = ` action-icon-button--${size}`;

  const button = (
    <button
      {...buttonProps}
      ref={ref}
      type={type}
      className={`action-icon-button${appearanceClass}${sizeClass}${toneClass}${className ? ` ${className}` : ""}`}
      aria-label={label}
    >
      {children}
    </button>
  );

  if (tooltip === null) return button;

  return (
    <Tooltip content={tooltip} position={tooltipPosition}>
      {button}
    </Tooltip>
  );
});
