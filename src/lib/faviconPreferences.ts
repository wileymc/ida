import { useSyncExternalStore } from "react";

const key = "ida.remoteFavicons";
const defaultEnabled = import.meta.env?.VITE_ENABLE_REMOTE_FAVICONS === "true";
const changeEvent = "ida-remote-favicons-changed";

export function remoteFaviconsEnabled(): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? defaultEnabled : value === "true";
  } catch {
    return defaultEnabled;
  }
}

export function setRemoteFaviconsEnabled(enabled: boolean) {
  window.localStorage.setItem(key, String(enabled));
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(changeEvent, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(changeEvent, notify);
  };
}

export function useRemoteFaviconsEnabled() {
  return useSyncExternalStore(subscribe, remoteFaviconsEnabled, () => false);
}
