import { useEffect, useRef } from "react";

const CLOSE_ALL_MODALS_EVENT = "ida:close-all-modals";

export function requestCloseAllModals() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CLOSE_ALL_MODALS_EVENT));
}

export function useCloseAllModalsRequest(
  onClose: () => void,
  enabled = true,
) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const handleCloseAllModals = () => {
      onCloseRef.current();
    };

    window.addEventListener(CLOSE_ALL_MODALS_EVENT, handleCloseAllModals);
    return () => {
      window.removeEventListener(CLOSE_ALL_MODALS_EVENT, handleCloseAllModals);
    };
  }, [enabled]);
}
