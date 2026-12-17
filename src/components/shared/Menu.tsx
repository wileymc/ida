import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { getSubmenuPosition, type SubmenuPosition } from "./menuPosition";
import "./Menu.css";

function joinClassNames(...classNames: Array<string | false | null | undefined>) {
  return classNames.filter(Boolean).join(" ");
}

interface MenuDropdownProps {
  id: string;
  anchorRef: RefObject<HTMLElement>;
  ariaLabel: string;
  children: ReactNode;
  onClose: () => void;
}

/** A dropdown rendered outside header overflow, with keyboard menu navigation. */
export function MenuDropdown({
  id,
  anchorRef,
  ariaLabel,
  children,
  onClose,
}: MenuDropdownProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({});

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const rect = anchor.getBoundingClientRect();
      const top = rect.bottom + 4;
      setStyle({
        top,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)),
        maxHeight: Math.max(0, window.innerHeight - top - 8),
      });
    };
    updatePosition();
    menuRef.current?.querySelector<HTMLElement>("[role='menuitem']:not(:disabled)")?.focus();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef]);

  useEffect(() => {
    const dismiss = (event: PointerEvent | FocusEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !anchorRef.current?.contains(target)) {
        onClose();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      anchorRef.current?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [anchorRef, onClose]);

  return createPortal(
    <div
      id={id}
      ref={menuRef}
      className="shared-menu-dropdown"
      role="menu"
      aria-label={ariaLabel}
      style={style}
      onKeyDown={(event) => {
        if (event.key === "Tab") {
          onClose();
          anchorRef.current?.focus();
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']:not(:disabled)"));
        if (!items.length) return;
        const current = items.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

interface MenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  selected?: boolean;
  reserveLeadingSpace?: boolean;
}

export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(
  function MenuItem(
    {
      label,
      leading,
      trailing,
      selected = false,
      reserveLeadingSpace = true,
      className,
      type = "button",
      ...buttonProps
    },
    ref,
  ) {
    return (
      <button
        {...buttonProps}
        ref={ref}
        type={type}
        role="menuitem"
        aria-current={selected ? "true" : undefined}
        className={joinClassNames(
          "shared-menu-item",
          selected && "shared-menu-item--selected",
          !reserveLeadingSpace && "shared-menu-item--no-leading-space",
          className,
        )}
      >
        {reserveLeadingSpace && (
          <span className="shared-menu-item__leading" aria-hidden={!leading}>
            {leading}
          </span>
        )}
        <span className="shared-menu-item__label">{label}</span>
        {trailing && (
          <span className="shared-menu-item__trailing">{trailing}</span>
        )}
      </button>
    );
  },
);

interface MenuSubmenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement>;
  children: ReactNode;
  ariaLabel: string;
  className?: string;
  width?: number;
  preferredMaxHeight?: number;
  viewportPadding?: number;
  getViewportBottom?: () => number;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onEscape?: () => void;
}

/**
 * A viewport-aware, portal-backed submenu. It overlaps its trigger by one pixel
 * and adds an invisible hover bridge so moving diagonally between surfaces does
 * not dismiss the submenu.
 */
export function MenuSubmenu({
  open,
  anchorRef,
  children,
  ariaLabel,
  className,
  width = 260,
  preferredMaxHeight = 360,
  viewportPadding = 8,
  getViewportBottom = () => window.innerHeight,
  onMouseEnter,
  onMouseLeave,
  onEscape,
}: MenuSubmenuProps) {
  const [position, setPosition] = useState<SubmenuPosition | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }

    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;

      const rect = anchor.getBoundingClientRect();
      const viewportBottom = getViewportBottom();
      setPosition(
        getSubmenuPosition(rect, {
          width,
          preferredMaxHeight,
          viewportWidth: window.innerWidth,
          viewportBottom,
          viewportPadding,
        }),
      );
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [
    anchorRef,
    getViewportBottom,
    open,
    preferredMaxHeight,
    viewportPadding,
    width,
  ]);

  if (!open || !position) return null;

  const style: CSSProperties = {
    top: position.top,
    left: position.left,
    width,
    maxHeight: position.maxHeight,
  };

  return createPortal(
    <div
      className={joinClassNames("shared-menu-submenu", className)}
      data-side={position.side}
      role="menu"
      aria-label={ariaLabel}
      style={style}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onEscape?.();
          anchorRef.current?.focus();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
