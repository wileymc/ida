import type { JSX } from "react";
import { $createCodeNode } from "@lexical/code";
import {
  $createTextNode,
  $createParagraphNode,
  $getSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isNodeSelection,
  $createNodeSelection,
  CLICK_COMMAND,
  COMMAND_PRIORITY_LOW,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  $getNodeByKey,
  $setSelection,
  DecoratorNode,
  DOMConversionMap,
  DOMConversionOutput,
  LexicalEditor,
  LexicalNode,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from "lexical";

type MermaidTheme = "default" | "dark";

export type SerializedMermaidNode = Spread<
  {
    type: "mermaid";
    version: 1;
    definition: string;
    widthPct?: number | null;
  },
  SerializedLexicalNode
>;

// ── Mermaid lazy-loading ──

let mermaidLoadPromise: Promise<typeof import("mermaid")["default"]> | null =
  null;
let mermaidRenderCounter = 0;

function getMermaid() {
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = import("mermaid").then((m) => m.default);
  }
  return mermaidLoadPromise;
}

function getMermaidTheme(): MermaidTheme {
  if (typeof document === "undefined") return "dark";
  const theme =
    document.documentElement.getAttribute("data-theme")?.toLowerCase() ?? "";
  const lightThemes = new Set(["light", "sunrise", "flatui", "linear-light", "vercel-light"]);
  return lightThemes.has(theme) ? "default" : "dark";
}

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function normalizeSvgForImage(svgMarkup: string): string {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgMarkup, "image/svg+xml");
    const svg = doc.querySelector("svg");
    if (!svg) return svgMarkup;

    const styleValue = svg.getAttribute("style") ?? "";
    if (styleValue) {
      const filtered = styleValue
        .split(";")
        .map((rule) => rule.trim())
        .filter(Boolean)
        .filter((rule) => {
          const [property] = rule.split(":");
          const key = property?.trim().toLowerCase();
          return key !== "width" && key !== "height" && key !== "max-width";
        })
        .join("; ");
      if (filtered) {
        svg.setAttribute("style", filtered);
      } else {
        svg.removeAttribute("style");
      }
    }


    if (typeof document !== "undefined") {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.left = "-10000px";
      host.style.top = "-10000px";
      host.style.visibility = "hidden";
      host.style.pointerEvents = "none";
      host.style.width = "0";
      host.style.height = "0";
      host.style.overflow = "hidden";
      host.appendChild(document.importNode(svg, true));
      document.body.appendChild(host);

      try {
        const renderedSvg = host.querySelector("svg") as SVGSVGElement | null;
        if (renderedSvg) {
          const graphics = renderedSvg.querySelectorAll<SVGGraphicsElement>(
            "g, path, rect, circle, ellipse, polygon, polyline, line, text",
          );

          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          let hasBounds = false;

          for (const graphic of graphics) {
            if (typeof graphic.getBBox !== "function") continue;
            try {
              const box = graphic.getBBox();
              if (!Number.isFinite(box.width) || !Number.isFinite(box.height)) continue;
              if (box.width <= 0 || box.height <= 0) continue;
              minX = Math.min(minX, box.x);
              minY = Math.min(minY, box.y);
              maxX = Math.max(maxX, box.x + box.width);
              maxY = Math.max(maxY, box.y + box.height);
              hasBounds = true;
            } catch {
            }
          }

          if (hasBounds) {
            const padding = 4;
            const x = minX - padding;
            const y = minY - padding;
            const width = Math.max(1, maxX - minX + padding * 2);
            const height = Math.max(1, maxY - minY + padding * 2);

            renderedSvg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
            renderedSvg.setAttribute("width", `${Math.round(width)}`);
            renderedSvg.setAttribute("height", `${Math.round(height)}`);
            renderedSvg.setAttribute("preserveAspectRatio", "xMidYMid meet");
            return new XMLSerializer().serializeToString(renderedSvg);
          }
        }
      } finally {
        host.remove();
      }
    }

    const viewBox = svg.getAttribute("viewBox");
    if (viewBox) {
      const parts = viewBox
        .trim()
        .split(/\s+/)
        .map((value) => Number(value));
      if (parts.length === 4 && parts.every((value) => Number.isFinite(value))) {
        const width = Math.max(1, Math.round(Math.abs(parts[2])));
        const height = Math.max(1, Math.round(Math.abs(parts[3])));
        svg.setAttribute("width", String(width));
        svg.setAttribute("height", String(height));
      }
    }

    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

    return new XMLSerializer().serializeToString(svg);
  } catch {
    return svgMarkup;
  }
}

// ── Resize constants ──

function clampWidth(value: number): number {
  return Math.max(20, Math.min(100, Math.round(value)));
}

function normalizeWidthPct(widthPct: number | null | undefined): number | null {
  if (widthPct == null) return null;
  const normalized = clampWidth(widthPct);
  return normalized >= 100 ? null : normalized;
}

// ── Global drag state (shared across all mermaid nodes, like ImageNode) ──

type ActiveMermaidDragState = {
  editor: LexicalEditor;
  nodeKey: NodeKey;
  startX: number;
  startWidthPct: number;
  containerWidth: number;
  direction: "left" | "right";
  wrapper: HTMLElement;
  onEnd?: () => void;
};

let activeMermaidDrag: ActiveMermaidDragState | null = null;
let mermaidDragListenersBound = false;
let activeMermaidPreviewCleanup: (() => void) | null = null;

function ensureMermaidDragListeners() {
  if (mermaidDragListenersBound) return;

  const onMouseMove = (event: MouseEvent) => {
    const drag = activeMermaidDrag;
    if (!drag) return;
    event.preventDefault();

    const delta = event.clientX - drag.startX;
    const signedDelta = drag.direction === "right" ? delta : -delta;
    const deltaPct = (signedDelta / drag.containerWidth) * 100;
    const next = clampWidth(drag.startWidthPct + deltaPct);

    // Live preview via style
    drag.wrapper.style.width = `${next}%`;

    // Persist to node
    drag.editor.update(() => {
      const node = $getNodeByKey(drag.nodeKey);
      if ($isMermaidNode(node)) {
        node.setWidthPct(next === 100 ? null : next);
      }
    });
  };

  const onMouseUp = () => {
    const drag = activeMermaidDrag;
    if (!drag) return;
    drag.onEnd?.();
    activeMermaidDrag = null;
  };

  window.addEventListener("mousemove", onMouseMove, true);
  window.addEventListener("mouseup", onMouseUp, true);
  mermaidDragListenersBound = true;
}

// ── SVG icons (inline to avoid React imports) ──

const PENCIL_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`;
const TRASH_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`;
const EXPAND_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;

function openGlobalMermaidPreview(src: string, altText: string) {
  if (typeof document === "undefined" || !src.trim()) {
    return;
  }

  activeMermaidPreviewCleanup?.();

  const overlay = document.createElement("div");
  overlay.className = "notes-image-preview-overlay notes-image-preview-overlay--mermaid";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "Expanded Mermaid preview");

  const content = document.createElement("div");
  content.className = "notes-image-preview-content notes-image-preview-content--mermaid";

  const viewport = document.createElement("div");
  viewport.className = "notes-image-preview-viewport notes-image-preview-viewport--mermaid";

  const image = document.createElement("img");
  image.className =
    "notes-image-preview notes-image-preview--interactive notes-image-preview--mermaid";
  image.src = src;
  image.alt = altText;

  const controls = document.createElement("div");
  controls.className = "notes-image-preview-controls";

  const zoomOutButton = document.createElement("button");
  zoomOutButton.type = "button";
  zoomOutButton.className = "notes-image-preview-control-btn";
  zoomOutButton.setAttribute("aria-label", "Zoom out");
  zoomOutButton.textContent = "-";

  const zoomResetButton = document.createElement("button");
  zoomResetButton.type = "button";
  zoomResetButton.className = "notes-image-preview-control-btn notes-image-preview-control-btn--reset";
  zoomResetButton.setAttribute("aria-label", "Reset zoom");
  zoomResetButton.textContent = "100%";

  const zoomInButton = document.createElement("button");
  zoomInButton.type = "button";
  zoomInButton.className = "notes-image-preview-control-btn";
  zoomInButton.setAttribute("aria-label", "Zoom in");
  zoomInButton.textContent = "+";

  controls.append(zoomOutButton, zoomResetButton, zoomInButton);

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "notes-image-preview-close";
  closeButton.setAttribute("aria-label", "Close");
  closeButton.setAttribute("title", "Close");
  closeButton.textContent = "×";

  let scale = 1;
  let translateX = 0;
  let translateY = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginX = 0;
  let dragOriginY = 0;
  let gestureStartScale = 1;

  const MIN_SCALE = 0.25;
  const MAX_SCALE = 6;

  const applyTransform = () => {
    image.style.transform = `translate(${translateX}px, ${translateY}px) scale(${scale})`;
    image.style.cursor = dragging ? "grabbing" : "grab";
    zoomResetButton.textContent = `${Math.round(scale * 100)}%`;
  };

  const setScale = (nextScale: number) => {
    scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScale));
    applyTransform();
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const wheelDelta = -event.deltaY;
    const intensity = event.ctrlKey ? 0.0042 : 0.0022;
    const factor = Math.exp(wheelDelta * intensity);
    setScale(scale * factor);
  };

  const onGestureStart = (event: Event) => {
    event.preventDefault();
    gestureStartScale = scale;
  };

  const onGestureChange = (event: Event) => {
    event.preventDefault();
    const scaleDelta = (event as Event & { scale?: number }).scale ?? 1;
    setScale(gestureStartScale * scaleDelta);
  };

  const onGestureEnd = (event: Event) => {
    event.preventDefault();
  };

  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragOriginX = translateX;
    dragOriginY = translateY;
    applyTransform();
  };

  const onMouseMove = (event: MouseEvent) => {
    if (!dragging) return;
    event.preventDefault();
    translateX = dragOriginX + (event.clientX - dragStartX);
    translateY = dragOriginY + (event.clientY - dragStartY);
    applyTransform();
  };

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    applyTransform();
  };

  zoomOutButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setScale(scale / 1.15);
  });

  zoomInButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setScale(scale * 1.15);
  });

  zoomResetButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setScale(1);
  });

  const onDoubleClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (scale <= 1) {
      setScale(2);
    } else {
      setScale(1);
    }
  };

  viewport.addEventListener("wheel", onWheel, { passive: false });
  viewport.addEventListener("mousedown", onMouseDown);
  viewport.addEventListener("dblclick", onDoubleClick);
  viewport.addEventListener("gesturestart", onGestureStart as EventListener, { passive: false });
  viewport.addEventListener("gesturechange", onGestureChange as EventListener, { passive: false });
  viewport.addEventListener("gestureend", onGestureEnd as EventListener, { passive: false });
  window.addEventListener("mousemove", onMouseMove, true);
  window.addEventListener("mouseup", endDrag, true);

  applyTransform();

  const close = () => {
    viewport.removeEventListener("wheel", onWheel as EventListener);
    viewport.removeEventListener("mousedown", onMouseDown as EventListener);
    viewport.removeEventListener("dblclick", onDoubleClick as EventListener);
    viewport.removeEventListener("gesturestart", onGestureStart as EventListener);
    viewport.removeEventListener("gesturechange", onGestureChange as EventListener);
    viewport.removeEventListener("gestureend", onGestureEnd as EventListener);
    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("mouseup", endDrag, true);
    window.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
    if (activeMermaidPreviewCleanup === close) {
      activeMermaidPreviewCleanup = null;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }

    if (event.key === "+" || event.key === "=" || event.key === "NumpadAdd") {
      event.preventDefault();
      setScale(scale * 1.15);
      return;
    }

    if (event.key === "-" || event.key === "_" || event.key === "NumpadSubtract") {
      event.preventDefault();
      setScale(scale / 1.15);
      return;
    }

    if (event.key === "0") {
      event.preventDefault();
      setScale(1);
      return;
    }

    const PAN_STEP = 36;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      translateX -= PAN_STEP;
      applyTransform();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      translateX += PAN_STEP;
      applyTransform();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      translateY -= PAN_STEP;
      applyTransform();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      translateY += PAN_STEP;
      applyTransform();
    }
  };

  closeButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    close();
  });

  content.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  overlay.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    close();
  });

  viewport.append(image);
  content.append(viewport, controls, closeButton);
  overlay.append(content);
  document.body.appendChild(overlay);

  window.addEventListener("keydown", onKeyDown, true);
  activeMermaidPreviewCleanup = close;
}

// ── Vanilla DOM renderer (completely outside React / Lexical reconciliation) ──

/**
 * Mounts a self-contained Mermaid renderer into the given container element.
 * Everything is plain DOM — no React, no Lexical decorator portals.
 * Includes inline code editor and drag-to-resize handles.
 *
 * Returns a cleanup function to disconnect observers and listeners.
 */
function mountMermaidRenderer(
  container: HTMLElement,
  definition: string,
  widthPct: number | null,
  editor: LexicalEditor,
  nodeKey: NodeKey,
): () => void {
  let cancelled = false;
  let lastRenderedDef: string | null = null;
  let lastRenderedTheme: MermaidTheme | null = null;
  let isEditing = false;

  // ── Build DOM skeleton ──
  const wrapper = document.createElement("div");
  wrapper.className = "notes-mermaid-node notes-mermaid-resizable";
  wrapper.contentEditable = "false";

  // Action toolbar (top-right, visible on hover)
  const toolbar = document.createElement("div");
  toolbar.className = "notes-mermaid-action-toolbar";
  toolbar.contentEditable = "false";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "Mermaid actions");

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "notes-mermaid-action-btn";
  editBtn.setAttribute("aria-label", "Edit source");
  editBtn.title = "Edit source";
  editBtn.innerHTML = PENCIL_SVG;

  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "notes-mermaid-action-btn";
  expandBtn.setAttribute("aria-label", "Expand chart");
  expandBtn.title = "Expand chart";
  expandBtn.innerHTML = EXPAND_SVG;

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "notes-mermaid-action-btn notes-mermaid-action-btn--danger";
  deleteBtn.setAttribute("aria-label", "Delete chart");
  deleteBtn.title = "Delete chart";
  deleteBtn.innerHTML = TRASH_SVG;

  toolbar.appendChild(expandBtn);
  toolbar.appendChild(editBtn);
  toolbar.appendChild(deleteBtn);

  // ── Diagram body ──
  const body = document.createElement("div");
  body.className = "notes-mermaid-node__body";

  const img = document.createElement("img");
  img.className = "notes-mermaid-node__diagram";
  img.alt = "Mermaid diagram";
  img.draggable = false;
  img.style.display = "none";

  const loading = document.createElement("div");
  loading.className = "notes-mermaid-node__diagram notes-mermaid-node__loading";

  const fallback = document.createElement("pre");
  fallback.className = "notes-mermaid-node__fallback";
  fallback.style.display = "none";

  body.appendChild(img);
  body.appendChild(loading);
  body.appendChild(fallback);

  // ── Inline code editor (hidden by default) ──
  const editorPanel = document.createElement("div");
  editorPanel.className = "notes-mermaid-editor";
  editorPanel.style.display = "none";

  const textarea = document.createElement("textarea");
  textarea.className = "notes-mermaid-editor__input";
  textarea.spellcheck = false;
  textarea.placeholder = "Enter Mermaid chart definition…";

  const editorActions = document.createElement("div");
  editorActions.className = "notes-mermaid-editor__actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "notes-mermaid-editor__btn";
  cancelBtn.textContent = "Cancel";

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "notes-mermaid-editor__btn notes-mermaid-editor__btn--primary";
  saveBtn.textContent = "Save";

  editorActions.appendChild(cancelBtn);
  editorActions.appendChild(saveBtn);
  editorPanel.appendChild(textarea);
  editorPanel.appendChild(editorActions);

  // ── Resize handles ──
  const leftHandle = document.createElement("button");
  leftHandle.type = "button";
  leftHandle.className = "notes-mermaid-resize-handle notes-mermaid-resize-handle--left";
  leftHandle.contentEditable = "false";
  leftHandle.setAttribute("aria-label", "Resize chart from left");

  const rightHandle = document.createElement("button");
  rightHandle.type = "button";
  rightHandle.className = "notes-mermaid-resize-handle notes-mermaid-resize-handle--right";
  rightHandle.contentEditable = "false";
  rightHandle.setAttribute("aria-label", "Resize chart from right");

  // Assemble
  wrapper.appendChild(toolbar);
  wrapper.appendChild(body);
  wrapper.appendChild(editorPanel);
  wrapper.appendChild(leftHandle);
  wrapper.appendChild(rightHandle);
  container.appendChild(wrapper);
  const parentCodeBlock = container.closest(".notes-code") as HTMLElement | null;
  const parentCodeOuter = parentCodeBlock?.parentElement as HTMLElement | null;

  // ── Helpers ──
  const stopEvent = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const selectThisMermaid = () => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!$isMermaidNode(node)) {
        return;
      }

      const nodeSelection = $createNodeSelection();
      nodeSelection.add(nodeKey);
      $setSelection(nodeSelection);
    });
  };

  const onWrapperMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) {
      return;
    }

    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }

    if (
      target.closest(".notes-mermaid-action-toolbar") ||
      target.closest(".notes-mermaid-editor") ||
      target.closest(".notes-mermaid-resize-handle")
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    selectThisMermaid();
  };

  wrapper.addEventListener("mousedown", onWrapperMouseDown);

  toolbar.addEventListener("mousedown", stopEvent);
  editorPanel.addEventListener("mousedown", (e) => e.stopPropagation());

  const setSelectedState = (isSelected: boolean) => {
    wrapper.classList.toggle("is-selected", isSelected);
  };

  const unregisterClickCommand = editor.registerCommand<MouseEvent>(
    CLICK_COMMAND,
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target) {
        return false;
      }

      const lexicalDom = editor.getElementByKey(nodeKey);
      const isInMermaid = lexicalDom != null && (target === lexicalDom || lexicalDom.contains(target));
      if (!isInMermaid) {
        return false;
      }

      if (
        target.closest(".notes-mermaid-action-toolbar") ||
        target.closest(".notes-mermaid-editor") ||
        target.closest(".notes-mermaid-resize-handle")
      ) {
        return false;
      }

      event.preventDefault();
      selectThisMermaid();
      return true;
    },
    COMMAND_PRIORITY_LOW,
  );

  const unregisterArrowDownCommand = editor.registerCommand<KeyboardEvent>(
    KEY_ARROW_DOWN_COMMAND,
    (event) => {
      const selection = $getSelection();

      if ($isNodeSelection(selection) && selection.has(nodeKey)) {
        event.preventDefault();
        const node = $getNodeByKey(nodeKey);
        if (!$isMermaidNode(node)) return false;

        const nextSibling = node.getNextSibling();
        if (nextSibling && $isParagraphNode(nextSibling)) {
          nextSibling.selectStart();
        } else {
          const paragraph = $createParagraphNode();
          node.insertAfter(paragraph);
          paragraph.selectStart();
        }
        return true;
      }

      if ($isRangeSelection(selection) && selection.isCollapsed()) {
        const anchorNode = selection.anchor.getNode();
        const topElement = anchorNode.getTopLevelElement();
        if (topElement == null) return false;

        const nextSibling = topElement.getNextSibling();
        if (nextSibling != null && $isMermaidNode(nextSibling) && nextSibling.getKey() === nodeKey) {
          const blockDom = editor.getElementByKey(topElement.getKey());
          if (blockDom != null) {
            const domSelection = window.getSelection();
            if (domSelection && domSelection.rangeCount > 0) {
              const range = domSelection.getRangeAt(0);
              const cursorRect = range.getBoundingClientRect();
              const blockRect = blockDom.getBoundingClientRect();
              if (blockRect.bottom - cursorRect.bottom > cursorRect.height * 0.5) {
                return false;
              }
            }
          }

          event.preventDefault();
          selectThisMermaid();
          return true;
        }
      }

      return false;
    },
    COMMAND_PRIORITY_LOW,
  );

  const unregisterArrowUpCommand = editor.registerCommand<KeyboardEvent>(
    KEY_ARROW_UP_COMMAND,
    (event) => {
      const selection = $getSelection();

      if ($isNodeSelection(selection) && selection.has(nodeKey)) {
        event.preventDefault();
        const node = $getNodeByKey(nodeKey);
        if (!$isMermaidNode(node)) return false;

        const prevSibling = node.getPreviousSibling();
        if (prevSibling && $isParagraphNode(prevSibling)) {
          prevSibling.selectEnd();
        } else {
          const paragraph = $createParagraphNode();
          node.insertBefore(paragraph);
          paragraph.selectStart();
        }
        return true;
      }

      if ($isRangeSelection(selection) && selection.isCollapsed()) {
        const anchorNode = selection.anchor.getNode();
        const topElement = anchorNode.getTopLevelElement();
        if (topElement == null) return false;

        const prevSibling = topElement.getPreviousSibling();
        if (prevSibling != null && $isMermaidNode(prevSibling) && prevSibling.getKey() === nodeKey) {
          const blockDom = editor.getElementByKey(topElement.getKey());
          if (blockDom != null) {
            const domSelection = window.getSelection();
            if (domSelection && domSelection.rangeCount > 0) {
              const range = domSelection.getRangeAt(0);
              const cursorRect = range.getBoundingClientRect();
              const blockRect = blockDom.getBoundingClientRect();
              if (cursorRect.top - blockRect.top > cursorRect.height * 0.5) {
                return false;
              }
            }
          }

          event.preventDefault();
          selectThisMermaid();
          return true;
        }
      }

      return false;
    },
    COMMAND_PRIORITY_LOW,
  );

  const unregisterSelectionSync = editor.registerUpdateListener(({ editorState }) => {
    editorState.read(() => {
      const selection = $getSelection();
      setSelectedState($isNodeSelection(selection) && selection.has(nodeKey));
    });
  });

  editor.getEditorState().read(() => {
    const selection = $getSelection();
    setSelectedState($isNodeSelection(selection) && selection.has(nodeKey));
  });

  const onViewportChange = () => {
    syncAutoWrapperWidth();
  };
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);

  function getRenderedWidthPct(): number {
    const parent = wrapper.parentElement;
    if (!parent) return 100;
    const parentWidth = parent.getBoundingClientRect().width;
    if (!Number.isFinite(parentWidth) || parentWidth <= 0) return 100;
    const wrapperWidth = wrapper.getBoundingClientRect().width;
    if (!Number.isFinite(wrapperWidth) || wrapperWidth <= 0) return 100;
    return clampWidth((wrapperWidth / parentWidth) * 100);
  }

  function readCurrentWidth(): number {
    let w: number | null = null;
    editor.getEditorState().read(() => {
      const node = $getNodeByKey(nodeKey);
      if (node && $isMermaidNode(node)) {
        w = normalizeWidthPct(node.getWidthPct());
      }
    });
    if (w == null) {
      return getRenderedWidthPct();
    }
    return w;
  }

  function applyWrapperWidth(nextWidthPct: number | null | undefined) {
    const normalized = normalizeWidthPct(nextWidthPct ?? null);
    if (normalized == null) {
      wrapper.style.width = "fit-content";
      wrapper.classList.remove("has-explicit-width");
      requestAnimationFrame(syncAutoWrapperWidth);
      return;
    }

    wrapper.style.width = `${normalized}%`;
    wrapper.classList.add("has-explicit-width");
  }

  function syncAutoWrapperWidth() {
    if (isEditing || wrapper.classList.contains("has-explicit-width")) {
      return;
    }

    const parent = wrapper.parentElement;
    if (!parent) return;

    const parentWidth = parent.getBoundingClientRect().width;
    if (!Number.isFinite(parentWidth) || parentWidth <= 0) return;

    const naturalWidth = img.naturalWidth;
    if (!Number.isFinite(naturalWidth) || naturalWidth <= 0) return;

    const nextWidth = Math.max(120, Math.min(naturalWidth, parentWidth));
    wrapper.style.width = `${Math.round(nextWidth)}px`;
  }

  function exitEditMode() {
    if (!isEditing) return;
    isEditing = false;
    wrapper.classList.remove("is-editing");
    container.classList.remove("is-editing");
    if (parentCodeBlock) {
      parentCodeBlock.classList.remove("notes-code--mermaid-editing");
      parentCodeBlock.style.removeProperty("display");
      parentCodeBlock.style.removeProperty("width");
      parentCodeBlock.style.removeProperty("max-width");
    }
    if (parentCodeOuter) {
      parentCodeOuter.style.removeProperty("display");
      parentCodeOuter.style.removeProperty("width");
      parentCodeOuter.style.removeProperty("max-width");
    }
    container.style.removeProperty("display");
    container.style.removeProperty("width");
    container.style.removeProperty("max-width");
    wrapper.style.removeProperty("display");
    wrapper.style.removeProperty("max-width");
    editorPanel.style.removeProperty("width");
    editorPanel.style.removeProperty("max-width");
    textarea.style.removeProperty("display");
    textarea.style.removeProperty("width");
    textarea.style.removeProperty("max-width");
    textarea.style.removeProperty("box-sizing");
    const current = readCurrentWidth();
    applyWrapperWidth(current === 100 ? null : current);
    body.style.display = "";
    editorPanel.style.display = "none";
    toolbar.style.display = "";
  }

  // ── Edit handlers ──
  editBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();

    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!$isMermaidNode(node)) {
        return;
      }

      const codeNode = $createCodeNode();
      codeNode.setLanguage("mermaid");
      const source = node.getDefinition();
      if (source) {
        codeNode.append($createTextNode(source));
      }

      node.replace(codeNode);
      codeNode.selectEnd();
    });
  });

  cancelBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    exitEditMode();
  });

  saveBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();

    const trimmed = textarea.value.trim();
    if (!trimmed) return;

    let currentDef = definition;
    editor.getEditorState().read(() => {
      const node = $getNodeByKey(nodeKey);
      if (node && $isMermaidNode(node)) {
        currentDef = node.getDefinition();
      }
    });

    if (trimmed !== currentDef) {
      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if ($isMermaidNode(node)) {
          node.setDefinition(trimmed);
        }
      });
    }

    exitEditMode();
  });

  expandBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (img.src) {
      openGlobalMermaidPreview(img.src, "Mermaid diagram");
    }
  });

  // Ctrl/Cmd+Enter to save, Escape to cancel
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      exitEditMode();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      saveBtn.click();
    }
  });

  // Auto-resize textarea as user types
  textarea.addEventListener("input", () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.max(120, textarea.scrollHeight)}px`;
  });

  img.addEventListener("load", syncAutoWrapperWidth);

  // Delete
  deleteBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isMermaidNode(node)) {
        node.remove();
      }
    });
  });

  // ── Resize handle handlers ──
  function startDrag(direction: "left" | "right", e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();

    const parent = wrapper.parentElement;
    if (!parent) return;
    const parentWidth = parent.getBoundingClientRect().width;
    if (!Number.isFinite(parentWidth) || parentWidth <= 0) return;

    ensureMermaidDragListeners();

    activeMermaidDrag = {
      editor,
      nodeKey,
      startX: e.clientX,
      startWidthPct: readCurrentWidth(),
      containerWidth: parentWidth,
      direction,
      wrapper,
      onEnd: () => {
        setSelectedState(true);
      },
    };
  }

  leftHandle.addEventListener("mousedown", (e) => startDrag("left", e));
  rightHandle.addEventListener("mousedown", (e) => startDrag("right", e));

  applyWrapperWidth(widthPct);

  // ── Render logic ──
  async function renderDiagram(theme: MermaidTheme) {
    const normalized = definition.trim();
    if (lastRenderedDef === normalized && lastRenderedTheme === theme) return;
    if (cancelled) return;

    try {
      const mermaid = await getMermaid();
      if (cancelled) return;

      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme,
        themeVariables: { background: "transparent" },
        flowchart: {
          useMaxWidth: false,
          htmlLabels: false,
        },
      });

      if (!normalized) {
        showFallback("Mermaid diagram is empty");
        return;
      }

      await mermaid.parse(normalized, { suppressErrors: false });
      if (cancelled) return;

      mermaidRenderCounter += 1;

      // Render in a detached element — never inside Lexical's DOM
      const temp = document.createElement("div");
      temp.id = `mermaid-render-${mermaidRenderCounter}`;
      document.body.appendChild(temp);

      let svg: string;
      try {
        const result = await mermaid.render(temp.id, normalized);
        svg = normalizeSvgForImage(result.svg);
      } finally {
        temp.remove();
      }
      if (cancelled) return;

      img.src = svgToDataUri(svg);
      img.style.display = "block";
      loading.style.display = "none";
      fallback.style.display = "none";

      if (img.complete) {
        syncAutoWrapperWidth();
      }

      lastRenderedDef = normalized;
      lastRenderedTheme = theme;
    } catch {
      if (cancelled) return;
      showFallback(definition);
    }
  }

  function showFallback(text: string) {
    fallback.textContent = text;
    fallback.style.display = "block";
    img.style.display = "none";
    loading.style.display = "none";
  }

  // Initial render
  void renderDiagram(getMermaidTheme());

  // Watch theme changes
  const themeObserver = new MutationObserver(() => {
    if (!cancelled) void renderDiagram(getMermaidTheme());
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });

  // Cleanup
  return () => {
    cancelled = true;
    themeObserver.disconnect();
    toolbar.removeEventListener("mousedown", stopEvent);
    wrapper.removeEventListener("mousedown", onWrapperMouseDown);
    unregisterClickCommand();
    unregisterArrowDownCommand();
    unregisterArrowUpCommand();
    unregisterSelectionSync();
    window.removeEventListener("resize", onViewportChange);
    window.removeEventListener("scroll", onViewportChange, true);
    img.removeEventListener("load", syncAutoWrapperWidth);
    if (parentCodeBlock) {
      parentCodeBlock.classList.remove("notes-code--mermaid-editing");
      parentCodeBlock.style.removeProperty("display");
      parentCodeBlock.style.removeProperty("width");
      parentCodeBlock.style.removeProperty("max-width");
    }
    if (parentCodeOuter) {
      parentCodeOuter.style.removeProperty("display");
      parentCodeOuter.style.removeProperty("width");
      parentCodeOuter.style.removeProperty("max-width");
    }

  };
}

// ── Cleanup registry (keyed by DOM element) ──
const cleanupMap = new WeakMap<HTMLElement, () => void>();

// ── MermaidNode ──

export class MermaidNode extends DecoratorNode<JSX.Element | null> {
  __definition: string;
  __widthPct: number | null;

  static getType(): string {
    return "mermaid";
  }

  static clone(node: MermaidNode): MermaidNode {
    return new MermaidNode(node.__definition, node.__widthPct, node.__key);
  }

  static importJSON(serializedNode: SerializedMermaidNode): MermaidNode {
    return $createMermaidNode(
      serializedNode.definition,
      normalizeWidthPct(serializedNode.widthPct ?? null),
    );
  }

  static importDOM(): DOMConversionMap | null {
    return {
      // Handle <pre><code class="language-mermaid">…</code></pre> — the outer
      // element $generateNodesFromDOM encounters first. Priority 2 beats
      // CodeNode's default <pre> handler so mermaid blocks skip the CodeNode
      // intermediate entirely.
      pre: (node: Node) => {
        const preElement = node as HTMLElement;
        const codeChild = preElement.querySelector("code");
        if (!codeChild) return null;

        const className = codeChild.getAttribute("class") ?? "";
        const isMermaid =
          /\blanguage-mermaid\b/i.test(className) ||
          /\blanguage-mmd\b/i.test(className) ||
          /\bmermaid\b/i.test(className);

        if (!isMermaid) return null;

        return {
          conversion: (domNode: Node): DOMConversionOutput | null => {
            const pre = domNode as HTMLElement;
            const code = pre.querySelector("code");
            const textContent = (code ?? pre).textContent ?? "";
            if (!textContent.trim()) return null;
            return { node: $createMermaidNode(textContent.trim()) };
          },
          priority: 2 as const,
        };
      },

      // Also handle bare <code class="language-mermaid"> (e.g. from HTML paste
      // without a <pre> wrapper).
      code: (node: Node) => {
        const element = node as HTMLElement;
        const className = element.getAttribute("class") ?? "";
        const isMermaid =
          /\blanguage-mermaid\b/i.test(className) ||
          /\blanguage-mmd\b/i.test(className) ||
          /\bmermaid\b/i.test(className);

        if (!isMermaid) return null;

        return {
          conversion: (domNode: Node): DOMConversionOutput | null => {
            const codeElement = domNode as HTMLElement;
            const textContent = codeElement.textContent ?? "";
            if (!textContent.trim()) return null;
            return { node: $createMermaidNode(textContent.trim()) };
          },
          priority: 2 as const,
        };
      },
    };
  }

  exportJSON(): SerializedMermaidNode {
    return {
      ...super.exportJSON(),
      type: "mermaid",
      version: 1,
      definition: this.__definition,
      widthPct: this.__widthPct,
    };
  }

  constructor(definition: string, widthPct: number | null = null, key?: NodeKey) {
    super(key);
    this.__definition = definition;
    this.__widthPct = normalizeWidthPct(widthPct);
  }

  getDefinition(): string {
    return this.getLatest().__definition;
  }

  setDefinition(definition: string): void {
    const writable = this.getWritable();
    writable.__definition = definition;
  }

  getWidthPct(): number | null {
    return this.getLatest().__widthPct;
  }

  setWidthPct(widthPct: number | null): void {
    const writable = this.getWritable();
    writable.__widthPct = normalizeWidthPct(widthPct);
  }

  createDOM(_config: unknown, editor: LexicalEditor): HTMLElement {
    const el = document.createElement("div");
    el.className = "notes-mermaid-wrapper";
    el.contentEditable = "false";

    // Mount the vanilla renderer — entirely outside React/Lexical reconciliation
    const cleanup = mountMermaidRenderer(
      el,
      this.__definition,
      this.__widthPct,
      editor,
      this.__key,
    );
    cleanupMap.set(el, cleanup);

    return el;
  }

  updateDOM(prevNode: MermaidNode, dom: HTMLElement): boolean {
    if (prevNode.__definition !== this.__definition) {
      // Definition changed — tear down old renderer and tell Lexical to re-create
      const cleanup = cleanupMap.get(dom);
      if (cleanup) {
        cleanup();
        cleanupMap.delete(dom);
      }
      return true; // Lexical will call createDOM() again
    }
    // Width change — update inline style without full DOM recreation
    if (prevNode.__widthPct !== this.__widthPct) {
      const innerWrapper = dom.querySelector(".notes-mermaid-node") as HTMLElement | null;
      if (innerWrapper) {
        const normalizedWidth = normalizeWidthPct(this.__widthPct);
        if (normalizedWidth == null) {
          innerWrapper.style.width = "fit-content";
          innerWrapper.classList.remove("has-explicit-width");
        } else {
          innerWrapper.style.width = `${normalizedWidth}%`;
          innerWrapper.classList.add("has-explicit-width");
        }
      }
    }
    return false;
  }

  /**
   * Return null so Lexical's $reconcileNode skips reconcileDecorator entirely.
   * This is the key fix: the decorator reconciliation path
   *   (decorate() → strict-equality check → flushSync → React re-render)
   * was the root cause of the infinite rerender loop.
   */
  decorate(): null {
    return null;
  }

  isInline(): false {
    return false;
  }
}

export function $createMermaidNode(
  definition: string,
  widthPct: number | null = null,
): MermaidNode {
  return new MermaidNode(definition, normalizeWidthPct(widthPct));
}

export function $isMermaidNode(
  node: LexicalNode | null | undefined,
): node is MermaidNode {
  return node instanceof MermaidNode;
}
