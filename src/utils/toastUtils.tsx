import { toast } from "sonner";
import { CopyButton } from "../components/CopyButton";

const MAX_TOAST_LENGTH = 120;

/**
 * Shows an error toast with truncation and copy button for long messages
 */
export function toastError(message: string) {
  const isTruncated = message.length > MAX_TOAST_LENGTH;
  const displayMessage = isTruncated
    ? message.substring(0, MAX_TOAST_LENGTH) + "..."
    : message;

  toast.error(
    <div className="toast-error-content">
      <span>{displayMessage}</span>
      {isTruncated && (
        <CopyButton
          text={message}
          className="toast-copy-btn"
          title="Copy full error message"
        />
      )}
    </div>
  );
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Shows a success toast (passthrough for consistency)
 */
export function toastSuccess(message: string) {
  toast.success(message);
}

/**
 * Shows an info toast (passthrough for consistency)
 */
export function toastInfo(message: string) {
  toast(message);
}
