import { useState, useRef, useCallback } from "react";
import { toast } from "sonner";
import { invoke, openDialog, listen, isDesktop } from "../lib/platform";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type GooglePickerWaitHandle = {
  cancel: (reason?: string) => void;
};

export interface IndexingDeps {
  addLog: (type: "info" | "error" | "transcription", message: string) => void;
  docsBaseUrl: string;
  openSettingsWithAuth: (section?: string) => void;
  setShowUrlIngestModal: (show: boolean) => void;
  setShowTextPasteModal: (show: boolean) => void;
  setShowTestModal: (show: boolean) => void;
  telemetry: {
    trackDocIndexed: (count: number) => Promise<void>;
    trackPerformance: (
      metric: string,
      durationMs: number,
      metadata?: any,
    ) => Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useIndexing(depsRef: React.RefObject<IndexingDeps>) {
  // ---- State ----
  const [isIndexing, setIsIndexing] = useState(false);
  const [indexingStatus, setIndexingStatus] = useState("");
  const [isWaitingForGooglePicker, setIsWaitingForGooglePicker] = useState(false);
  const [urlIngestMode, setUrlIngestMode] = useState<"website" | "google-doc">("website");
  const [urlToIngest, setUrlToIngest] = useState("");
  const [maxPagesToIngest, setMaxPagesToIngest] = useState("100");
  const [crawlMode, setCrawlMode] = useState<"auto" | "sitemap" | "recursive">("auto");
  const [sourceFolder, setSourceFolder] = useState<string | null>(null);
  const [indexingVaultId, setIndexingVaultId] = useState<string | null>(null);
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [testInput, setTestInput] = useState("");
  const googlePickerWaitRef = useRef<GooglePickerWaitHandle | null>(null);

  // ---- Handlers ----

  const handleIndexDocuments = useCallback(async () => {
    const deps = depsRef.current!;
    let indexStart: number | null = null;
    const desktopMode = isDesktop();
    if (!deps.docsBaseUrl.trim()) {
      toast.info(
        "You can index local files without a docs URL. Add one in Settings to generate clickable source links.",
        {
          action: {
            label: "Open settings",
            onClick: () => deps.openSettingsWithAuth("documentation"),
          },
        },
      );
    }

    try {
      let selectedPath: string | null = null;
      let selectedDirectoryHandle: FileSystemDirectoryHandle | null = null;

      if (desktopMode) {
        const selected = await openDialog({
          directory: true,
          multiple: false,
          title: "Select Documentation Folder",
        });
        if (!selected) return;
        selectedPath = typeof selected === "string" ? selected : selected[0] ?? null;
        if (!selectedPath) return;
      } else {
        const picker = (
          window as Window & { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> }
        ).showDirectoryPicker;
        if (typeof picker !== "function") {
          throw new Error(
            "Your browser does not support local folder access. Use a Chromium-based browser for folder indexing.",
          );
        }
        try {
          selectedDirectoryHandle = await picker();
        } catch (pickerError) {
          const pickerErrorText = String(pickerError);
          if (/AbortError/i.test(pickerErrorText) || /user aborted a request/i.test(pickerErrorText)) {
            deps.addLog("info", "Local folder selection cancelled");
            setIndexingVaultId(null);
            return;
          }
          throw pickerError;
        }
      }

      setIsIndexing(true);
      setIndexingStatus("Starting indexing...");
      deps.addLog(
        "info",
        selectedPath
          ? `Indexing documents from: ${selectedPath}`
          : "Select a local folder in your browser to start indexing",
      );
      indexStart = performance.now();

      const result = await invoke<string>("index_documents", {
        docsPath: selectedPath,
        directoryHandle: selectedDirectoryHandle,
        folder: sourceFolder,
        vaultId: indexingVaultId,
      });

      deps.telemetry.trackDocIndexed(1).catch(console.error);
      void deps.telemetry.trackPerformance(
        "index_documents_local",
        Math.max(0, Math.round(performance.now() - indexStart)),
        { success: true },
      );
      deps.addLog("info", result);
      setIsIndexing(false);
      setIndexingStatus("");
      setIndexingVaultId(null);
    } catch (error) {
      const errorText = String(error);
      const userCancelledDirectoryPick =
        /AbortError/i.test(errorText) || /user aborted a request/i.test(errorText);

      if (userCancelledDirectoryPick) {
        deps.addLog("info", "Local folder selection cancelled");
        setIsIndexing(false);
        setIndexingStatus("");
        setIndexingVaultId(null);
        return;
      }

      void deps.telemetry.trackPerformance(
        "index_documents_local",
        indexStart === null ? 0 : Math.max(0, Math.round(performance.now() - indexStart)),
        { success: false },
      );
      const errorMsg = `Failed to index documents: ${error}`;
      deps.addLog("error", errorMsg);
      alert(errorMsg);
      setIsIndexing(false);
      setIndexingStatus("");
      setIndexingVaultId(null);
    }
  }, [depsRef, sourceFolder, indexingVaultId]);

  const handleIngestUrl = useCallback(async () => {
    const deps = depsRef.current!;
    let ingestStart: number | null = null;
    let ingestOperation: "index_google_doc_url" | "ingest_url_docs" = "ingest_url_docs";
    try {
      const trimmedUrl = urlToIngest.trim();
      if (!trimmedUrl) {
        alert("Please enter a URL");
        return;
      }
      if (!trimmedUrl.startsWith("http://") && !trimmedUrl.startsWith("https://")) {
        alert("URL must start with http:// or https://");
        return;
      }

      const isGoogleDocUrl = (() => {
        try {
          const parsed = new URL(trimmedUrl);
          return parsed.hostname.toLowerCase() === "docs.google.com" && parsed.pathname.includes("/document/");
        } catch {
          return false;
        }
      })();

      deps.setShowUrlIngestModal(false);
      setIsIndexing(true);
      let result = "";
      ingestStart = performance.now();

      if (urlIngestMode === "google-doc" || isGoogleDocUrl) {
        ingestOperation = "index_google_doc_url";
        setIndexingStatus("Starting Google Doc indexing...");
        deps.addLog("info", `Indexing Google Doc: ${trimmedUrl}`);
        result = await invoke<string>("index_google_doc", {
          googleDocUrl: trimmedUrl,
          folder: sourceFolder,
          vaultId: indexingVaultId,
        });
      } else {
        setIndexingStatus("Starting URL crawler...");
        deps.addLog("info", `Ingesting documentation from: ${trimmedUrl} (mode: ${crawlMode})`);
        const maxPages = parseInt(maxPagesToIngest) || 100;
        const useSitemap = crawlMode === "auto" ? undefined : crawlMode === "sitemap";
        result = await invoke<string>("ingest_url_docs", {
          url: trimmedUrl,
          maxPages,
          useSitemap,
          folder: sourceFolder,
          vaultId: indexingVaultId,
        });
      }

      void deps.telemetry.trackPerformance(
        ingestOperation,
        Math.max(0, Math.round(performance.now() - ingestStart)),
        { success: true },
      );
      deps.addLog("info", result);
      setIsIndexing(false);
      setIndexingStatus("");
      setUrlToIngest("");
      setMaxPagesToIngest("100");
      setCrawlMode("auto");
      setUrlIngestMode("website");
      setIndexingVaultId(null);
    } catch (error) {
      void deps.telemetry.trackPerformance(
        ingestOperation,
        ingestStart === null ? 0 : Math.max(0, Math.round(performance.now() - ingestStart)),
        { success: false },
      );
      const errorMsg = `Failed to ingest URL: ${error}`;
      deps.addLog("error", errorMsg);
      alert(errorMsg);
      setIsIndexing(false);
      setIndexingStatus("");
      setUrlIngestMode("website");
      setIndexingVaultId(null);
    }
  }, [depsRef, urlToIngest, urlIngestMode, crawlMode, maxPagesToIngest, sourceFolder, indexingVaultId]);

  const handleIndexGoogleDocFromPicker = useCallback(
    async (googleDocUrl: string, targetVaultId?: string | null) => {
      const deps = depsRef.current!;
      const vaultIdForIndexing = targetVaultId ?? indexingVaultId;
      let indexStart: number | null = null;

      try {
        setIsIndexing(true);
        setIndexingStatus("Starting Google Doc indexing...");
        deps.addLog("info", `Indexing Google Doc from picker: ${googleDocUrl}`);
        indexStart = performance.now();

        const result = await invoke<string>("index_google_doc", {
          googleDocUrl,
          folder: sourceFolder,
          vaultId: vaultIdForIndexing,
        });

        void deps.telemetry.trackPerformance(
          "index_google_doc_picker",
          Math.max(0, Math.round(performance.now() - indexStart)),
          { success: true },
        );
        deps.addLog("info", result);
        setIsIndexing(false);
        setIndexingStatus("");
        setIndexingVaultId(null);
      } catch (error) {
        void deps.telemetry.trackPerformance(
          "index_google_doc_picker",
          indexStart === null ? 0 : Math.max(0, Math.round(performance.now() - indexStart)),
          { success: false },
        );
        const errorMsg = `Failed to index Google Doc: ${error}`;
        deps.addLog("error", errorMsg);
        alert(errorMsg);
        setIsIndexing(false);
        setIndexingStatus("");
        setIndexingVaultId(null);
      }
    },
    [depsRef, indexingVaultId, sourceFolder],
  );

  const cancelGooglePickerWait = useCallback((reason?: string) => {
    googlePickerWaitRef.current?.cancel(reason || "Google Picker selection canceled.");
  }, []);

  const handleOpenGoogleDocPicker = useCallback(
    async (vaultId: string) => {
      const deps = depsRef.current!;
      if (googlePickerWaitRef.current) {
        toast.info("Google Picker is already waiting for a selection.");
        return;
      }

      try {
        setIndexingVaultId(vaultId);
        setIndexingStatus("Waiting for Google Picker selection...");
        setIsWaitingForGooglePicker(true);

        const selectionPromise = new Promise<string>((resolve, reject) => {
          let timeoutId: number | null = null;
          let unlistenSelection: (() => void) | null = null;
          let unlistenError: (() => void) | null = null;
          let settled = false;

          const rejectWith = (message: string) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(message));
          };

          const resolveWith = (url: string) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(url);
          };

          const cleanup = () => {
            if (timeoutId !== null) {
              window.clearTimeout(timeoutId);
              timeoutId = null;
            }
            if (unlistenSelection) {
              unlistenSelection();
              unlistenSelection = null;
            }
            if (unlistenError) {
              unlistenError();
              unlistenError = null;
            }
            if (googlePickerWaitRef.current) {
              googlePickerWaitRef.current = null;
            }
          };

          googlePickerWaitRef.current = {
            cancel: (reason?: string) => {
              rejectWith(reason || "Google Picker selection canceled.");
            },
          };

          const onSelection = (event: { payload: { pickedFileIds?: string[] } }) => {
            const pickedIds = event.payload?.pickedFileIds ?? [];
            const first = pickedIds[0];
            if (!first) {
              rejectWith("No Google Doc selected.");
              return;
            }
            resolveWith(`https://docs.google.com/document/d/${first}/edit`);
          };

          const onError = (event: { payload: string }) => {
            rejectWith(event.payload || "Google Picker failed.");
          };

          void listen<{ pickedFileIds?: string[] }>("google-picker-selection", onSelection).then(
            (unlisten) => {
              unlistenSelection = unlisten;
            },
          );

          void listen<string>("google-picker-error", onError).then((unlisten) => {
            unlistenError = unlisten;
          });

          void invoke("open_google_doc_picker").catch((err) => {
            rejectWith(`Failed to open Google Picker: ${err}`);
          });

          timeoutId = window.setTimeout(() => {
            rejectWith("Google Picker timed out after 5 minutes.");
          }, 5 * 60 * 1000);
        });

        const googleDocUrl = await selectionPromise;
        setIndexingStatus("");

        await handleIndexGoogleDocFromPicker(googleDocUrl, vaultId);
      } catch (error) {
        const errorMsg = String(error);
        if (!errorMsg.includes("canceled")) {
          deps.addLog("error", `Google Picker error: ${errorMsg}`);
        }
        setIndexingStatus("");
        setIndexingVaultId(null);
      } finally {
        setIsWaitingForGooglePicker(false);
        googlePickerWaitRef.current = null;
      }
    },
    [depsRef, handleIndexGoogleDocFromPicker],
  );

  const handleIndexPastedText = useCallback(
    async (e: React.FormEvent) => {
      const deps = depsRef.current!;
      e.preventDefault();
      if (!pasteTitle.trim() || !pasteText.trim()) {
        alert("Please provide both a title and text content");
        return;
      }

      try {
        setIsIndexing(true);
        setIndexingStatus("Indexing pasted text...");
        deps.addLog("info", `Indexing pasted text: ${pasteTitle}`);

        const result = await invoke<string>("index_text_snippet", {
          title: pasteTitle,
          text: pasteText,
          folder: sourceFolder,
          vaultId: indexingVaultId,
        });

        deps.addLog("info", result);
        setIsIndexing(false);
        setIndexingStatus("");
        deps.setShowTextPasteModal(false);
        setPasteTitle("");
        setPasteText("");
        setIndexingVaultId(null);
      } catch (error) {
        const errorMsg = `Failed to index text: ${error}`;
        deps.addLog("error", errorMsg);
        alert(errorMsg);
        setIsIndexing(false);
        setIndexingStatus("");
        setIndexingVaultId(null);
      }
    },
    [depsRef, pasteTitle, pasteText, sourceFolder, indexingVaultId],
  );

  const handleTestSubmit = useCallback(
    async (e: React.FormEvent) => {
      const deps = depsRef.current!;
      e.preventDefault();
      if (!testInput.trim()) return;

      try {
        await invoke("inject_test_transcription", { text: testInput });
        deps.addLog("info", `Injected test transcription: ${testInput}`);
        setTestInput("");
        deps.setShowTestModal(false);
      } catch (error) {
        deps.addLog("error", `Failed to inject transcription: ${error}`);
        alert(`Error: ${error}`);
      }
    },
    [depsRef, testInput],
  );

  return {
    // State
    isIndexing,
    setIsIndexing,
    indexingStatus,
    setIndexingStatus,
    isWaitingForGooglePicker,
    setIsWaitingForGooglePicker,
    urlIngestMode,
    setUrlIngestMode,
    urlToIngest,
    setUrlToIngest,
    maxPagesToIngest,
    setMaxPagesToIngest,
    crawlMode,
    setCrawlMode,
    sourceFolder,
    setSourceFolder,
    indexingVaultId,
    setIndexingVaultId,
    pasteTitle,
    setPasteTitle,
    pasteText,
    setPasteText,
    testInput,
    setTestInput,
    cancelGooglePickerWait,

    // Handlers
    handleIndexDocuments,
    handleIngestUrl,
    handleIndexGoogleDocFromPicker,
    handleOpenGoogleDocPicker,
    handleIndexPastedText,
    handleTestSubmit,
  };
}
