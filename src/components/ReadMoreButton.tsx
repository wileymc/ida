import type { ButtonHTMLAttributes } from "react";
import "./ReadMoreButton.css";

type ReadMoreButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "type"> & {
  visible?: boolean;
};

export function ReadMoreButton({
  children = "Read more",
  visible = true,
  ...props
}: ReadMoreButtonProps) {
  return (
    <div className="read-more-button-slot">
      {visible && (
        <button type="button" className="read-more-button" {...props}>
          {children}
        </button>
      )}
    </div>
  );
}
