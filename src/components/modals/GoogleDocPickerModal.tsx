import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GoogleDocsIcon, CloseIcon } from "../icons";

interface GooglePickerConfig {
  apiKey: string;
  appId?: string;
  oauthClientId?: string;
}

interface GoogleDocPickerModalProps {
  isIndexing: boolean;
  pickerSession: GooglePickerConfig & { accessToken: string } | null;
  onPick: (docUrl: string) => Promise<void>;
  onClose: () => void;
}

export function GoogleDocPickerModal({
  isIndexing,
  pickerSession,
  onPick,
  onClose,
}: GoogleDocPickerModalProps) {
  const pickerScriptId = useMemo(() => "google-api-script", []);
  const [isOpeningPicker, setIsOpeningPicker] = useState(false);
  const [hasLaunchedPicker, setHasLaunchedPicker] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastPickedTitle, setLastPickedTitle] = useState<string | null>(null);
  const isUnmountedRef = useRef(false);
  const pickerRef = useRef<any>(null);
  const pickerWatchdogRef = useRef<number | null>(null);
  const pickerLoadedRef = useRef(false);

  const clearPickerWatchdog = useCallback(() => {
    if (pickerWatchdogRef.current !== null) {
      window.clearTimeout(pickerWatchdogRef.current);
      pickerWatchdogRef.current = null;
    }
  }, []);

  const resolvePickerOrigin = useCallback(() => {
    const origin = window.location.origin;
    if (origin.startsWith("http://") || origin.startsWith("https://")) {
      return origin;
    }

    const host = window.location.hostname?.trim();
    if (host) {
      return `https://${host}`;
    }

    return "https://localhost";
  }, []);

  const ensureGoogleApiScript = useCallback(async () => {
    const existing = document.getElementById(pickerScriptId) as
      | HTMLScriptElement
      | null;

    if (existing) {
      if ((window as any).gapi && (window as any).google?.picker) return;
      await new Promise<void>((resolve, reject) => {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener(
          "error",
          () => reject(new Error("Failed to load Google API script")),
          { once: true },
        );
      });
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.id = pickerScriptId;
      script.src = "https://apis.google.com/js/api.js";
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Failed to load Google API script"));
      document.head.appendChild(script);
    });
  }, []);

  const loadPickerLibrary = useCallback(async () => {
    await ensureGoogleApiScript();
    await new Promise<void>((resolve, reject) => {
      const gapi = (window as any).gapi;
      if (!gapi?.load) {
        reject(new Error("Google API client not available"));
        return;
      }
      gapi.load("picker", {
        callback: () => resolve(),
        onerror: () => reject(new Error("Failed to load Google Picker library")),
      });
    });
  }, [ensureGoogleApiScript]);

  const openGooglePicker = useCallback(async () => {
    if (isOpeningPicker || isIndexing) return;

    setIsOpeningPicker(true);
    setError(null);
    try {
      if (!pickerSession) {
        throw new Error("Google Picker is not initialized yet.");
      }

      const config = pickerSession;
      const accessToken = pickerSession.accessToken;

      await loadPickerLibrary();

      const google = (window as any).google;
      if (!google?.picker) {
        throw new Error("Google Picker API did not initialize.");
      }

      const docsView = new google.picker.DocsView(google.picker.ViewId.DOCS)
        .setMimeTypes("application/vnd.google-apps.document")
        .setIncludeFolders(false)
        .setSelectFolderEnabled(false);

      const pickerOrigin = resolvePickerOrigin();

      const pickerBuilder = new google.picker.PickerBuilder()
        .setDeveloperKey(config.apiKey)
        .setOAuthToken(accessToken)
        .setOrigin(pickerOrigin)
        .setTitle("Select a Google Doc")
        .addView(docsView)
        .setCallback((data: any) => {
          if (data.action === google.picker.Action.LOADED) {
            pickerLoadedRef.current = true;
            clearPickerWatchdog();
            return;
          }

          if (data.action === google.picker.Action.CANCEL) {
            clearPickerWatchdog();
            onClose();
            return;
          }

          if (data.action !== google.picker.Action.PICKED) {
            return;
          }

          clearPickerWatchdog();

          const doc = data.docs?.[0];
          const docId = doc?.id;
          const docName = doc?.name || doc?.title || "Google Doc";
          if (!docId) {
            setError("Picker returned an item without an id.");
            return;
          }

          const url = `https://docs.google.com/document/d/${docId}/edit`;
          setLastPickedTitle(docName);
          void onPick(url);
        });

      if (config.appId) {
        pickerBuilder.setAppId(config.appId);
      }

      pickerLoadedRef.current = false;

      // Hide the in-app modal so Google's picker is the only visible dialog.
      setHasLaunchedPicker(true);
      const picker = pickerBuilder.build();
      pickerRef.current = picker;
      picker.setVisible(true);

      // If picker never signals LOADED, recover instead of leaving a blank dead dialog.
      clearPickerWatchdog();
      pickerWatchdogRef.current = window.setTimeout(() => {
        if (pickerLoadedRef.current || isUnmountedRef.current) {
          return;
        }

        try {
          pickerRef.current?.setVisible(false);
        } catch {
          // no-op
        }

        setHasLaunchedPicker(false);
        setError(
          `Google Picker did not load correctly. This is usually an origin/API key restriction issue. Current origin: ${pickerOrigin}`,
        );
      }, 5000);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setHasLaunchedPicker(false);
    } finally {
      if (!isUnmountedRef.current) {
        setIsOpeningPicker(false);
      }
    }
  }, [
    clearPickerWatchdog,
    isOpeningPicker,
    isIndexing,
    loadPickerLibrary,
    onClose,
    onPick,
    pickerSession,
    resolvePickerOrigin,
  ]);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      clearPickerWatchdog();
    };
  }, [clearPickerWatchdog]);

  useEffect(() => {
    void openGooglePicker();
  }, [openGooglePicker]);

  if (hasLaunchedPicker) {
    return null;
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content modal-content--allow-overflow"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <GoogleDocsIcon width={18} height={18} /> Pick Google Doc
          </h2>
          <button
            onClick={onClose}
            className="modal-close-btn"
            aria-label="Close"
          >
            <CloseIcon width={18} height={18} />
          </button>
        </div>

        <div className="paste-form">
          <p className="help-text">
            Google Picker opens in a secure dialog and shows documents this app
            can access with your current Google session.
          </p>

          <div className="modal-footer" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void openGooglePicker()}
              disabled={isOpeningPicker || isIndexing}
            >
              {isOpeningPicker ? "Opening Picker..." : "Open Google Picker"}
            </button>
          </div>

          {error && (
            <p className="help-text" style={{ color: "var(--danger-color, #d14343)" }}>
              {error}
            </p>
          )}

          {lastPickedTitle && (
            <p className="help-text">Last selected: {lastPickedTitle}</p>
          )}

          <div className="modal-footer">
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary btn-cancel"
              disabled={isIndexing}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
