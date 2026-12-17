import { forwardRef, type InputHTMLAttributes } from "react";
import { LuSearch, LuX } from "react-icons/lu";
import "./HeaderSearch.css";

interface HeaderSearchProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "className" | "onChange" | "type" | "value"
  > {
  value: string;
  onValueChange: (value: string) => void;
  label: string;
  className?: string;
}

export const HeaderSearch = forwardRef<HTMLInputElement, HeaderSearchProps>(
  function HeaderSearch(
    {
      value,
      onValueChange,
      label,
      className = "",
      placeholder = "Search…",
      ...inputProps
    },
    ref,
  ) {
    return (
      <div className={`header-search${className ? ` ${className}` : ""}`}>
        <LuSearch className="header-search__icon" aria-hidden="true" />
        <input
          {...inputProps}
          ref={ref}
          type="text"
          value={value}
          placeholder={placeholder}
          aria-label={inputProps["aria-label"] ?? label}
          onChange={(event) => onValueChange(event.target.value)}
        />
        {value ? (
          <button
            type="button"
            className="header-search__clear"
            onClick={() => onValueChange("")}
            aria-label={`Clear ${label.toLowerCase()}`}
          >
            <LuX aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  },
);
