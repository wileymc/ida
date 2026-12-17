import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AccountIcon, SearchIcon } from "./icons";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import type { EntityId, NullableEntityId } from "../types";
import "./AccountDropdownPicker.css";

export interface AccountDropdownOption {
  id: EntityId;
  name: string;
  domain?: string | null;
}

interface AccountDropdownPickerProps {
  options: AccountDropdownOption[];
  value: NullableEntityId;
  onChange: (value: NullableEntityId) => void;
  placeholder?: string;
  disabled?: boolean;
  includeNoneOption?: boolean;
  noneLabel?: string;
  /** Hide account-specific logos/icons when using the picker for plain options. */
  showAccountVisuals?: boolean;
  searchPlaceholder?: string;
  emptyLabel?: string;
}

export function AccountDropdownLogo({
  name,
  domain,
  size = 20,
}: {
  name: string;
  domain?: string | null;
  size?: number;
}) {
  const {
    logoUrl,
    hasError: logoError,
    isLoading,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, 32);

  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .join("");

  const hue = name.split("").reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
  const backgroundColor = `hsl(${hue}, 45%, 55%)`;

  if (!logoUrl || logoError) {
    return (
      <div
        className="account-dropdown-logo account-dropdown-logo--fallback"
        style={{ backgroundColor, width: size, height: size }}
      >
        <span className="account-dropdown-logo__initials">{initials}</span>
      </div>
    );
  }

  return (
    <div
      className={`account-dropdown-logo ${isLoading ? "account-dropdown-logo--loading" : ""}`}
      style={{ width: size, height: size }}
    >
      <img
        src={logoUrl}
        alt={`${name} logo`}
        className="account-dropdown-logo__image"
        decoding="async"
        loading="lazy"
        onError={handleError}
        onLoad={handleLoad}
      />
      {isLoading && (
        <div className="account-dropdown-logo__placeholder" style={{ backgroundColor }}>
          <span className="account-dropdown-logo__initials">{initials}</span>
        </div>
      )}
    </div>
  );
}

export function AccountDropdownPicker({
  options,
  value,
  onChange,
  placeholder = "No account",
  disabled = false,
  includeNoneOption = true,
  noneLabel = "No account",
  showAccountVisuals = true,
  searchPlaceholder = "Search...",
  emptyLabel = "No accounts found",
}: AccountDropdownPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const selectedOption = useMemo(
    () => options.find((option) => option.id === value) ?? null,
    [options, value],
  );

  const filteredOptions = useMemo(() => {
    if (!searchQuery.trim()) return options;
    const q = searchQuery.toLowerCase();
    return options.filter((o) => o.name.toLowerCase().includes(q));
  }, [options, searchQuery]);

  const updateMenuPosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setMenuStyle({
      position: "fixed",
      top: rect.bottom + 4,
      left: rect.left,
      minWidth: Math.max(rect.width, 220),
      zIndex: 2147483647,
    });
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setSearchQuery("");
      return;
    }
    updateMenuPosition();
    // Auto-focus search input
    requestAnimationFrame(() => searchRef.current?.focus());
    const onWindowChange = () => updateMenuPosition();
    window.addEventListener("resize", onWindowChange);
    window.addEventListener("scroll", onWindowChange, true);
    return () => {
      window.removeEventListener("resize", onWindowChange);
      window.removeEventListener("scroll", onWindowChange, true);
    };
  }, [isOpen, updateMenuPosition]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };

    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen]);

  const handleSelect = useCallback((nextId: NullableEntityId) => {
    onChange(nextId);
    setIsOpen(false);
    setSearchQuery("");
    triggerRef.current?.focus();
  }, [onChange]);

  return (
    <div className="account-dropdown-picker">
      <button
        ref={triggerRef}
        type="button"
        className={`account-dropdown__trigger ${isOpen ? "account-dropdown__trigger--open" : ""}`}
        onClick={() => {
          if (disabled) return;
          setIsOpen((prev) => !prev);
        }}
        disabled={disabled}
      >
        <div className="account-dropdown__trigger-content">
          {selectedOption ? (
            <>
              {showAccountVisuals ? (
                <AccountDropdownLogo
                  name={selectedOption.name}
                  domain={selectedOption.domain}
                  size={14}
                />
              ) : null}
              <span className="account-dropdown__name">{selectedOption.name}</span>
            </>
          ) : (
            <>
              {showAccountVisuals ? (
                <AccountIcon
                  width={13}
                  height={13}
                  className="account-dropdown__generic-icon"
                />
              ) : null}
              <span className="account-dropdown__placeholder">{placeholder}</span>
            </>
          )}
        </div>
      </button>

      {isOpen && menuStyle
        ? createPortal(
            <div ref={menuRef} className="account-dropdown__menu" style={menuStyle}>
              <div className="account-dropdown__search-wrap">
                <SearchIcon width={13} height={13} className="account-dropdown__search-icon" />
                <input
                  ref={searchRef}
                  type="text"
                  className="account-dropdown__search"
                  placeholder={searchPlaceholder}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </div>
              <div className="account-dropdown__options-list">
              {includeNoneOption && !searchQuery ? (
                <button
                  type="button"
                  className={`account-dropdown__option ${value === null ? "account-dropdown__option--selected" : ""}`}
                  onClick={() => handleSelect(null)}
                >
                  <span className="account-dropdown__option-text">{noneLabel}</span>
                </button>
              ) : null}
              {filteredOptions.length === 0 ? (
                <div className="account-dropdown__empty">{emptyLabel}</div>
              ) : null}
              {filteredOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`account-dropdown__option ${value === option.id ? "account-dropdown__option--selected" : ""}`}
                  onClick={() => handleSelect(option.id)}
                >
                  {showAccountVisuals ? (
                    <AccountDropdownLogo
                      name={option.name}
                      domain={option.domain}
                    />
                  ) : null}
                  <span className="account-dropdown__option-text">{option.name}</span>
                </button>
              ))}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
