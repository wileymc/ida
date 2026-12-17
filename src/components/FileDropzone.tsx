import { useRef, useState } from "react";
import { CloudUploadIcon } from "./icons";
import "./FileDropzone.css";

interface FileDropzoneProps {
  accept: string;
  description: string;
  label?: string;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
}

/** Use the same selection path for the native picker and dropped files. */
export function FileDropzone({ accept, description, label = "Drag and drop a file, or browse", disabled = false, onFiles }: FileDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);

  return (
    <div className="file-dropzone">
      <input ref={inputRef} type="file" accept={accept} hidden disabled={disabled} tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) onFiles(files);
        }} />
      <button type="button" className={`file-dropzone__target${dragActive && !disabled ? " is-drag-active" : ""}`}
        disabled={disabled} onClick={() => inputRef.current?.click()}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
          if (!disabled && event.dataTransfer.types.includes("Files")) setDragActive(true);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          if (!disabled && event.dataTransfer.files.length) onFiles(Array.from(event.dataTransfer.files));
        }}>
        <CloudUploadIcon width={26} height={26} />
        <span className="file-dropzone__title">{dragActive && !disabled ? "Drop your file here" : label}</span>
        <span className="file-dropzone__description">{description}</span>
      </button>
    </div>
  );
}
