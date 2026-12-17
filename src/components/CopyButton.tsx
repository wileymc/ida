import { useEffect, useRef, useState, forwardRef, useImperativeHandle } from "react";
import { toast } from "sonner";
import { writeClipboardText } from "../lib/platform";
import {
  ActionIconButton,
  type ActionIconButtonAppearance,
  type ActionIconButtonSize,
} from "./ActionIconButton";
import { IconTransition } from "./IconTransition";
import "./CopyButton.css";

interface CopyButtonProps {
  text: string | (() => Promise<string>);
  className?: string;
  title?: string;
  ariaLabel?: string;
  successMessage?: string;
  onCopy?: () => void;
  children?: React.ReactNode;
  appearance?: ActionIconButtonAppearance;
  size?: ActionIconButtonSize;
}

export interface CopyButtonRef {
  triggerCopy: () => void;
}

export const CopyButton = forwardRef<CopyButtonRef, CopyButtonProps>(({
  text,
  className = "",
  title = "Copy",
  ariaLabel,
  successMessage = "Copied to clipboard",
  onCopy,
  children,
  appearance = "ghost",
  size = "default",
}, ref) => {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number>(0);

  const handleCopy = async () => {
    try {
      await writeClipboardText(typeof text === "function" ? text() : text);
      setCopied(true);
      toast.success(successMessage);
      onCopy?.();
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      toast.error("Failed to copy");
    }
  };

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  useImperativeHandle(ref, () => ({
    triggerCopy: handleCopy,
  }));

  return (
    <ActionIconButton
      label={copied ? "Copied" : (ariaLabel ?? title)}
      tooltip={null}
      appearance={appearance}
      size={size}
      className={className}
      onClick={handleCopy}
      title={title}
    >
      <IconTransition
        active={copied}
        idleIcon={children ?? <CopyIcon />}
        activeIcon={<CheckIcon />}
        activeIconClassName="copy-button__success-icon"
      />
    </ActionIconButton>
  );
});

CopyButton.displayName = "CopyButton";

function CopyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
