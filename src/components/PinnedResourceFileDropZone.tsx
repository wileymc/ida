import { useState, type ReactNode } from "react";
import { hasFilePayload } from "../utils/fileDrop";

export function PinnedResourceFileDropZone({ children, disabled, onFile }: {
  children: ReactNode;
  disabled: boolean;
  onFile: (file: File) => void;
}) {
  const [isDragging, setIsDragging] = useState(false);
  return (
    <label
      className={`add-pin-modal__file-picker${isDragging ? " is-dragging" : ""}`}
      htmlFor="pin-file"
      aria-disabled={disabled}
      onDragOver={(event) => {
        if (!hasFilePayload(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        setIsDragging(!disabled);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setIsDragging(false);
        if (disabled) return;
        const file = event.dataTransfer.files[0];
        if (file) onFile(file);
      }}
    >
      {children}
    </label>
  );
}
