import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import "./HeaderActionButton.css";

type HeaderActionButtonTone =
  "default" | "accent" | "primary" | "danger" | "success";
type HeaderActionButtonAppearance = "surface" | "ghost";
type HeaderActionButtonSize = "default" | "compact";

interface HeaderActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon?: ReactNode;
  iconOnly?: boolean;
  selected?: boolean;
  tone?: HeaderActionButtonTone;
  appearance?: HeaderActionButtonAppearance;
  size?: HeaderActionButtonSize;
  badge?: ReactNode;
  tooltip?: ReactNode;
  tooltipPosition?: "top" | "bottom" | "left" | "right";
}

export const HeaderActionButton = forwardRef<
  HTMLButtonElement,
  HeaderActionButtonProps
>(function HeaderActionButton(
  {
    label,
    icon,
    iconOnly = true,
    selected = false,
    tone = "default",
    appearance = "surface",
    size = "default",
    badge,
    tooltip = label,
    tooltipPosition = "bottom",
    className = "",
    type = "button",
    children,
    ...buttonProps
  },
  ref,
) {
  const button = (
    <button
      {...buttonProps}
      ref={ref}
      type={type}
      className={[
        "header-action-button",
        `header-action-button--${tone}`,
        `header-action-button--${appearance}`,
        `header-action-button--${size}`,
        iconOnly ? "header-action-button--icon-only" : "",
        selected ? "is-selected" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={buttonProps["aria-label"] ?? (iconOnly ? label : undefined)}
    >
      {children ?? (
        <>
          {icon !== undefined && icon !== null ? (
            <span className="header-action-button__icon" aria-hidden="true">
              {icon}
            </span>
          ) : null}
          {!iconOnly ? (
            <span className="header-action-button__label">{label}</span>
          ) : null}
          {badge !== undefined && badge !== null ? (
            <span className="header-action-button__badge">{badge}</span>
          ) : null}
        </>
      )}
    </button>
  );

  if (!iconOnly || tooltip === null) return button;

  return (
    <Tooltip content={tooltip} position={tooltipPosition}>
      {button}
    </Tooltip>
  );
});
