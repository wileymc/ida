import { useEffect, useRef, useState } from "react";
import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { LuChevronLeft, LuChevronRight, LuMinus, LuPlus } from "react-icons/lu";
import { ActionIconButton } from "./ActionIconButton";

GlobalWorkerOptions.workerSrc = workerUrl;

// Bundle font, CMap, and decoder assets locally; private files never go through a third-party viewer.
const assets = import.meta.glob<string>("/node_modules/pdfjs-dist/{cmaps/*.bcmap,standard_fonts/*,wasm/*}", { query: "?url", import: "default" });
class PdfBinaryDataFactory {
  async fetch({ filename }: { filename: string }) {
    const key = Object.keys(assets).find((path) => path.endsWith(`/${filename}`));
    if (!key) throw new Error("Missing PDF support asset");
    const response = await fetch(await assets[key]());
    if (!response.ok) throw new Error("Couldn’t load PDF support asset");
    return new Uint8Array(await response.arrayBuffer());
  }
}

export default function PinnedPdfPreview({ source, onLoaded, onError }: {
  source: string;
  onLoaded: () => void;
  onError: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(800);
  const [rendering, setRendering] = useState(true);

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    const task = getDocument({ url: source, useWorkerFetch: false, BinaryDataFactory: PdfBinaryDataFactory });
    void task.promise.then((document) => { if (active) setPdf(document); }).catch(() => { if (active) onError(); });
    return () => { active = false; void task.destroy(); };
  }, [source, onError]);

  useEffect(() => {
    if (!pdf) return;
    let active = true;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    setRendering(true);
    void pdf.getPage(page).then(async (pdfPage) => {
      if (!active || !canvasRef.current) return;
      // Each render gets its own canvas so rapid paging/zoom never reuses a busy canvas.
      const canvas = document.createElement("canvas");
      const natural = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min((width - 48) / natural.width, 1.5) * zoom;
      const viewport = pdfPage.getViewport({ scale: Math.max(0.1, scale) });
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      renderTask = pdfPage.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      await renderTask.promise;
      if (!active || !canvasRef.current) return;
      const visible = canvasRef.current;
      visible.width = canvas.width;
      visible.height = canvas.height;
      visible.style.width = `${viewport.width}px`;
      visible.style.height = `${viewport.height}px`;
      visible.getContext("2d")?.drawImage(canvas, 0, 0);
      setRendering(false);
      onLoaded();
    }).catch(() => { if (active) onError(); });
    return () => { active = false; renderTask?.cancel(); };
  }, [pdf, page, zoom, width, onLoaded, onError]);

  return <div className="pinned-pdf-preview">
    <div className="pinned-resource-preview__toolbar">
      <ActionIconButton label="Previous page" disabled={!pdf || page <= 1} onClick={() => setPage((value) => value - 1)}><LuChevronLeft /></ActionIconButton>
      <span aria-live="polite">Page {page} of {pdf?.numPages ?? "…"}</span>
      <ActionIconButton label="Next page" disabled={!pdf || page >= pdf.numPages} onClick={() => setPage((value) => value + 1)}><LuChevronRight /></ActionIconButton>
      <span className="pinned-resource-preview__toolbar-divider" />
      <ActionIconButton label="Zoom out" disabled={zoom <= 0.5} onClick={() => setZoom((value) => value - 0.25)}><LuMinus /></ActionIconButton>
      <button className="pinned-resource-preview__zoom-reset" onClick={() => setZoom(1)} title="Fit page width">{Math.round(zoom * 100)}%</button>
      <ActionIconButton label="Zoom in" disabled={zoom >= 3} onClick={() => setZoom((value) => value + 0.25)}><LuPlus /></ActionIconButton>
    </div>
    <div ref={areaRef} className="pinned-pdf-preview__pages" aria-busy={rendering}>
      <canvas ref={canvasRef} role="img" aria-label={`PDF page ${page}`} />
    </div>
  </div>;
}
