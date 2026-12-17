import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { HeaderActionButton } from "./HeaderActionButton";
import { LuSearch as SearchIcon } from "react-icons/lu";
import {
  getSubmenuPosition,
  type SubmenuPosition,
} from "./menuPosition";
import "./FilterMenu.css";

export interface FilterMenuCategory<CategoryKey extends string> {
  key: CategoryKey;
  label: string;
  icon: ReactNode;
  count?: number;
}

export interface FilterMenuProps<CategoryKey extends string> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categories: readonly FilterMenuCategory<CategoryKey>[];
  renderSubmenu: (category: CategoryKey) => ReactNode;
  label: string;
  ariaLabel: string;
  icon: ReactNode;
  iconOnly?: boolean;
  selected?: boolean;
  badge?: ReactNode;
  dropdownAlign?: "start" | "end";
  constrainToViewport?: boolean;
  className?: string;
  dropdownClassName?: string;
  submenuClassName?: string;
  submenuWidth?: number;
  onBeforeOpen?: () => void;
  onCategoryChange?: (category: CategoryKey | null) => void;
}

export function FilterMenu<CategoryKey extends string>({
  open,
  onOpenChange,
  categories,
  renderSubmenu,
  label,
  ariaLabel,
  icon,
  iconOnly = true,
  selected = false,
  badge,
  dropdownAlign = "start",
  constrainToViewport = false,
  className = "",
  dropdownClassName = "",
  submenuClassName = "",
  submenuWidth = 220,
  onBeforeOpen,
  onCategoryChange,
}: FilterMenuProps<CategoryKey>) {
  const [activeCategory, setActiveCategory] =
    useState<CategoryKey | null>(null);
  const [categorySearch, setCategorySearch] = useState("");
  const [submenuPosition, setSubmenuPosition] =
    useState<SubmenuPosition | null>(null);
  const [dropdownStyle, setDropdownStyle] = useState<CSSProperties>();
  const rootRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const categoryRefs = useRef<Map<CategoryKey, HTMLDivElement>>(new Map());
  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    if (!open || !constrainToViewport) { setDropdownStyle(undefined); return; }
    const place = () => {
      const root = rootRef.current?.getBoundingClientRect();
      const dropdown = dropdownRef.current;
      if (!root || !dropdown) return;
      const viewport = window.visualViewport;
      const edge = (viewport?.offsetLeft ?? 0) + 8;
      const right = edge + (viewport?.width ?? window.innerWidth) - 16;
      const width = dropdown.getBoundingClientRect().width;
      const desired = dropdownAlign === "end" ? root.right - width : root.left;
      setDropdownStyle({ left: Math.max(edge, Math.min(desired, right - width)) - root.left, right: "auto" });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [open, constrainToViewport, dropdownAlign]);

  const clearHideTimeout = useCallback(() => {
    if (!hideTimeoutRef.current) return;
    clearTimeout(hideTimeoutRef.current);
    hideTimeoutRef.current = null;
  }, []);

  const resetMenu = useCallback(() => {
    clearHideTimeout();
    setActiveCategory(null);
    setCategorySearch("");
    setSubmenuPosition(null);
    onCategoryChange?.(null);
  }, [clearHideTimeout, onCategoryChange]);

  const closeMenu = useCallback(() => {
    resetMenu();
    onOpenChange(false);
  }, [onOpenChange, resetMenu]);

  const positionSubmenu = useCallback(
    (category: CategoryKey) => {
      const categoryElement = categoryRefs.current.get(category);
      const dropdownElement = dropdownRef.current;
      if (categoryElement && dropdownElement) {
        const categoryRect = categoryElement.getBoundingClientRect();
        const dropdownRect = dropdownElement.getBoundingClientRect();
        const viewportPadding = 8;
        setSubmenuPosition(
          getSubmenuPosition(
            {
              top: categoryRect.top,
              left: dropdownRect.left,
              right: dropdownRect.right,
            },
            {
              width: submenuWidth,
              preferredMaxHeight: 360,
              viewportWidth: window.innerWidth,
              viewportBottom: window.innerHeight,
              viewportPadding,
            },
          ),
        );
      }
    },
    [submenuWidth],
  );

  const showSubmenu = useCallback(
    (category: CategoryKey) => {
      clearHideTimeout();
      positionSubmenu(category);

      setActiveCategory(category);
      onCategoryChange?.(category);
    },
    [clearHideTimeout, onCategoryChange, positionSubmenu],
  );

  const hideSubmenu = useCallback(() => {
    clearHideTimeout();
    hideTimeoutRef.current = setTimeout(() => {
      setActiveCategory(null);
      setSubmenuPosition(null);
      onCategoryChange?.(null);
    }, 100);
  }, [clearHideTimeout, onCategoryChange]);

  useEffect(() => {
    if (open) return;
    clearHideTimeout();
    setActiveCategory(null);
    setCategorySearch("");
    setSubmenuPosition(null);
  }, [clearHideTimeout, open]);

  useEffect(() => {
    if (!open) return;

    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current?.contains(target) ||
        submenuRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeMenu();
      rootRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };

    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [closeMenu, open]);

  useEffect(() => {
    if (!open || activeCategory === null) return;
    const updatePosition = () => positionSubmenu(activeCategory);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [activeCategory, open, positionSubmenu]);

  useEffect(() => clearHideTimeout, [clearHideTimeout]);

  const normalizedSearch = categorySearch.trim().toLowerCase();
  const visibleCategories = normalizedSearch
    ? categories.filter((category) =>
        category.label.toLowerCase().includes(normalizedSearch),
      )
    : categories;
  const activeCategoryLabel = categories.find(
    (category) => category.key === activeCategory,
  )?.label;

  return (
    <div className={`filter-menu ${className}`.trim()} ref={rootRef}>
      <HeaderActionButton
        label={label}
        aria-label={ariaLabel}
        tooltip={ariaLabel}
        icon={icon}
        iconOnly={iconOnly}
        selected={selected || open}
        badge={badge}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            closeMenu();
            return;
          }
          onBeforeOpen?.();
          resetMenu();
          onOpenChange(true);
        }}
      />
      {open ? (
        <div
          className={`filter-menu__dropdown filter-menu__dropdown--${dropdownAlign} ${dropdownClassName}`.trim()}
          ref={dropdownRef}
          style={dropdownStyle}
        >
          <div className="filter-menu__search">
            <SearchIcon width={12} height={12} />
            <input
              type="text"
              placeholder="Filter..."
              aria-label="Filter categories"
              value={categorySearch}
              onChange={(event) => {
                setCategorySearch(event.target.value);
                setActiveCategory(null);
                setSubmenuPosition(null);
                onCategoryChange?.(null);
              }}
              autoFocus
            />
          </div>
          <div className="filter-menu__list" onMouseLeave={hideSubmenu}>
            {visibleCategories.map((category) => (
              <div
                key={category.key}
                className="filter-menu__category"
                ref={(element) => {
                  if (element) categoryRefs.current.set(category.key, element);
                  else categoryRefs.current.delete(category.key);
                }}
                onMouseEnter={() => showSubmenu(category.key)}
              >
                <button
                  className={`filter-menu__item ${activeCategory === category.key ? "filter-menu__item--hover" : ""}`}
                  type="button"
                  onClick={() => showSubmenu(category.key)}
                  onFocus={() => showSubmenu(category.key)}
                  aria-haspopup="menu"
                  aria-expanded={activeCategory === category.key}
                >
                  <span className="filter-menu__icon">{category.icon}</span>
                  <span className="filter-menu__item-label">
                    {category.label}
                  </span>
                  {category.count ? (
                    <span className="filter-menu__item-count">
                      {category.count}
                    </span>
                  ) : null}
                  <span className="filter-menu__arrow" aria-hidden="true">
                    ›
                  </span>
                </button>
              </div>
            ))}
          </div>
          {activeCategory !== null &&
            submenuPosition &&
            createPortal(
              <div
                className={`filter-menu__submenu filter-menu__submenu--portal ${submenuClassName}`.trim()}
                ref={submenuRef}
                role="menu"
                aria-label={`${activeCategoryLabel ?? label} filters`}
                data-side={submenuPosition.side}
                style={{
                  top: submenuPosition.top,
                  left: submenuPosition.left,
                  width: submenuWidth,
                  maxHeight: submenuPosition.maxHeight,
                }}
                onMouseEnter={clearHideTimeout}
                onMouseLeave={hideSubmenu}
              >
                {renderSubmenu(activeCategory)}
              </div>,
              document.body,
            )}
        </div>
      ) : null}
    </div>
  );
}
