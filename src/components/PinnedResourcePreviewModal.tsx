import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LuDownload, LuFile, LuScanEye, LuRefreshCw, LuX, LuMinus, LuPlus, LuRotateCw } from "react-icons/lu";
import { invoke, isDesktop, openUrl } from "../lib/platform";
import { resolvePinnedFileUrl } from "../utils/pinnedFileUrl";
import { pinnedFileDescription } from "../utils/emailAttachmentResource";
import { pinnedResourcePreviewKind, readPinnedPreviewText, type PinnedResourcePreviewItem } from "../utils/pinnedResourcePreview";
import { PinnedImagePreview } from "./PinnedImagePreview";
import { ActionIconButton } from "./ActionIconButton";
import { AnimatedSplashLogo } from "./AnimatedSplashLogo";
import { HeaderActionButton } from "./HeaderActionButton";
import "./PinnedResourcePreviewModal.css";

const PinnedPdfPreview = lazy(() => import("./PinnedPdfPreview"));

// Install the policy before parsing the file. The sandbox also denies scripts and app access.
const htmlPreviewHead = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">`;

export function PinnedResourcePreviewModal({ resource, onClose }: {
  resource: PinnedResourcePreviewItem;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const kind = pinnedResourcePreviewKind(resource);
  const nativePreview = isDesktop() && /Mac/i.test(navigator.platform);
  const [source, setSource] = useState("");
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<"download" | "native" | null>(null);
  const [actionError, setActionError] = useState("");
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const onLoaded = useCallback(() => setLoaded(true), []);
  const onPreviewError = useCallback(() => setError("Couldn’t display this file. Try again, download it, or use Quick Look on macOS."), []);

  useEffect(() => {
    if (kind === "unsupported" || loaded || error) return;
    const timer = window.setTimeout(() => {
      setError("This preview took too long to load. Try again, download it, or use Quick Look on macOS.");
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [resource.id, kind, loaded, error, attempt]);

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setSource(""); setText(""); setLoaded(false); setError("");
    setZoom(1); setRotation(0); setActionError("");
    if (resource.resourceType !== "file") { setLoaded(true); return; }
    if (kind === "unsupported" || !resource.url) return;
    void (async () => {
      try {
        const url = await resolvePinnedFileUrl(resource.url!);
        if (controller.signal.aborted) return;
        if (kind === "text" || kind === "html") {
          const content = await readPinnedPreviewText(url, controller.signal, kind);
          if (!controller.signal.aborted) {
            setText(content);
            if (kind === "text" || !content) setLoaded(true);
          }
        } else setSource(url);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Couldn’t load this preview.");
      }
    })();
    return () => controller.abort();
  }, [resource.url, resource.resourceType, kind, attempt]);

  const openFile = async (action: "download" | "native") => {
    if (!resource.url || busy) return;
    setBusy(action); setActionError("");
    try {
      const url = await resolvePinnedFileUrl(resource.url);
      if (action === "native") await invoke("preview_pinned_file", { url, fileName: resource.title });
      else await openUrl(url);
    } catch (cause) {
      setActionError(action === "native" ? String(cause) : "Couldn’t download the file. Please try again.");
    } finally { setBusy(null); }
  };

  return createPortal(
    <dialog ref={dialogRef} className="modal-content pinned-resource-preview" aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <header className="pinned-resource-preview__header">
        <div className="pinned-resource-preview__heading">
          <h2 id={titleId} title={resource.title}>{resource.title}</h2>
          <span>{resource.resourceType === "file" ? pinnedFileDescription(resource.content) || "File preview" : "Pinned resource"}</span>
        </div>
        {nativePreview && resource.resourceType === "file" && resource.url &&
          <HeaderActionButton label={busy === "native" ? "Preparing…" : "Quick Look"} icon={<LuScanEye />} iconOnly={false}
            disabled={busy !== null} onClick={() => void openFile("native")} />}
        {resource.url && <ActionIconButton label="Download file" disabled={busy !== null} onClick={() => void openFile("download")}><LuDownload /></ActionIconButton>}
        <ActionIconButton label="Close preview" tooltip={null} autoFocus onClick={onClose}><LuX /></ActionIconButton>
      </header>
      <div className="pinned-resource-preview__body">
        {kind === "image" && !error && <div className="pinned-resource-preview__toolbar">
          <ActionIconButton label="Zoom out" disabled={zoom <= 0.5} onClick={() => setZoom((value) => value - 0.25)}><LuMinus /></ActionIconButton>
          <button className="pinned-resource-preview__zoom-reset" onClick={() => { setZoom(1); setRotation(0); }} title="Fit image">{Math.round(zoom * 100)}%</button>
          <ActionIconButton label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom((value) => value + 0.25)}><LuPlus /></ActionIconButton>
          <ActionIconButton label="Rotate image" onClick={() => setRotation((value) => value + 90)}><LuRotateCw /></ActionIconButton>
        </div>}
        <div className={`pinned-resource-preview__stage pinned-resource-preview__stage--${kind}`} aria-busy={kind !== "unsupported" && !loaded && !error}>
          {kind !== "unsupported" && !loaded && !error && <div className="pinned-resource-preview__status" role="status">
            <AnimatedSplashLogo size={22} color="var(--text-tertiary)" /><span>Loading preview…</span>
          </div>}
          {error ? <div className="pinned-resource-preview__unsupported" role="status">
            <LuFile size={36} aria-hidden="true" /><p>{error}</p>
            <HeaderActionButton label="Retry preview" icon={<LuRefreshCw />} iconOnly={false} onClick={() => setAttempt((value) => value + 1)} />
          </div> : <>
            {kind === "image" && source && <PinnedImagePreview key={source + attempt} source={source} title={resource.title}
              zoom={zoom} rotation={rotation} onLoaded={onLoaded} onError={onPreviewError} />}
            {kind === "pdf" && source && <Suspense fallback={null}><PinnedPdfPreview key={source + attempt} source={source} onLoaded={onLoaded} onError={onPreviewError} /></Suspense>}
            {kind === "html" && (text ? <iframe className="pinned-resource-preview__html" title={resource.title}
              sandbox="" srcDoc={htmlPreviewHead + text} onLoad={onLoaded} />
              : loaded && <p className="pinned-resource-preview__text">This file is empty.</p>)}
            {kind === "text" && loaded && <pre className="pinned-resource-preview__text">{resource.resourceType === "file" ? text || "This file is empty." : resource.content || "No content available."}</pre>}
            {kind === "video" && source && <video className="pinned-resource-preview__video" src={source} controls playsInline preload="metadata" onLoadedMetadata={onLoaded} onError={onPreviewError} />}
            {kind === "audio" && source && <div className="pinned-resource-preview__audio"><LuFile size={48} aria-hidden="true" /><p>{resource.title}</p><audio src={source} controls preload="metadata" onLoadedMetadata={onLoaded} onError={onPreviewError} /></div>}
            {kind === "unsupported" && <div className="pinned-resource-preview__unsupported">
              <LuFile size={40} aria-hidden="true" /><p>{nativePreview ? "Open this file in Quick Look for a native preview." : "Download this file to view it in its application."}</p>
              <span>Documents, spreadsheets, presentations, and more</span>
              {resource.url && <HeaderActionButton label={nativePreview ? "Open in Quick Look" : "Download file"} icon={nativePreview ? <LuScanEye /> : <LuDownload />} iconOnly={false}
                disabled={busy !== null} onClick={() => void openFile(nativePreview ? "native" : "download")} />}
            </div>}
          </>}
        </div>
        {actionError && <p className="pinned-resource-preview__error" role="alert">{actionError}</p>}
      </div>
    </dialog>, document.body,
  );
}
