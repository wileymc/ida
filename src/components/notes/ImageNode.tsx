import type { JSX, MouseEvent as ReactMouseEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useLexicalNodeSelection } from "@lexical/react/useLexicalNodeSelection";
import { invoke } from "../../lib/platform";
import {
  getCachedPrivateNoteImageUrl,
  getPrivateNoteImageWorkspaceId,
  resolveCachedPrivateNoteImageUrl,
} from "../../lib/noteImageUrls";
import { mergeRegister } from "@lexical/utils";
import { toast } from "sonner";
import {
  $createParagraphNode,
  $getNodeByKey,
  $getSelection,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  CLICK_COMMAND,
  COMMAND_PRIORITY_LOW,
  DecoratorNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ESCAPE_COMMAND,
  LexicalEditor,
  LexicalNode,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from "lexical";

export type SerializedImageNode = Spread<
  {
    type: "image";
    version: 1;
    src: string;
    altText: string;
    widthPct: number | null;
    kind?: "default" | "mermaid";
    mermaidDefinition?: string | null;
  },
  SerializedLexicalNode
>;

export class ImageNode extends DecoratorNode<JSX.Element> {
  __src: string;
  __altText: string;
  __widthPct: number | null;
  __kind: "default" | "mermaid";
  __mermaidDefinition: string | null;

  static getType(): string {
    return "image";
  }

  static clone(node: ImageNode): ImageNode {
    return new ImageNode(
      node.__src,
      node.__altText,
      node.__widthPct,
      node.__kind,
      node.__mermaidDefinition,
      node.__key,
    );
  }

  static importJSON(serializedNode: SerializedImageNode): ImageNode {
    const { src, altText, widthPct, kind, mermaidDefinition } = serializedNode;
    return $createImageNode({ src, altText, widthPct, kind, mermaidDefinition });
  }

  exportJSON(): SerializedImageNode {
    return {
      ...super.exportJSON(),
      type: "image",
      version: 1,
      src: this.__src,
      altText: this.__altText,
      widthPct: this.__widthPct,
      kind: this.__kind,
      mermaidDefinition: this.__mermaidDefinition,
    };
  }

  constructor(
    src: string,
    altText: string,
    widthPct: number | null = null,
    kind: "default" | "mermaid" = "default",
    mermaidDefinition: string | null = null,
    key?: NodeKey,
  ) {
    super(key);
    this.__src = src;
    this.__altText = altText;
    this.__widthPct = widthPct;
    this.__kind = kind;
    this.__mermaidDefinition = mermaidDefinition;
  }

  setSrc(src: string): void {
    const writable = this.getWritable();
    writable.__src = src;
  }

  setAltText(altText: string): void {
    const writable = this.getWritable();
    writable.__altText = altText;
  }

  setWidthPct(widthPct: number | null): void {
    const writable = this.getWritable();
    writable.__widthPct = widthPct;
  }

  setMermaidDefinition(mermaidDefinition: string | null): void {
    const writable = this.getWritable();
    writable.__mermaidDefinition = mermaidDefinition;
  }

  setKind(kind: "default" | "mermaid"): void {
    const writable = this.getWritable();
    writable.__kind = kind;
  }

  getWidthPct(): number | null {
    return this.getLatest().__widthPct;
  }

  getMermaidDefinition(): string | null {
    return this.getLatest().__mermaidDefinition;
  }

  getKind(): "default" | "mermaid" {
    return this.getLatest().__kind;
  }

  createDOM(): HTMLElement {
    const container = document.createElement("div");
    container.className =
      this.__kind === "mermaid"
        ? "notes-image-node notes-image-node--mermaid"
        : "notes-image-node";
    return container;
  }

  updateDOM(_prev: ImageNode, dom: HTMLElement): false {
    dom.className =
      this.__kind === "mermaid"
        ? "notes-image-node notes-image-node--mermaid"
        : "notes-image-node";
    return false;
  }

  decorate(): JSX.Element {
    return (
      <ResizableImage
        nodeKey={this.getKey()}
        src={this.__src}
        altText={this.__altText}
        widthPct={this.__widthPct}
        kind={this.__kind}
        mermaidDefinition={this.__mermaidDefinition}
      />
    );
  }

  isInline(): false {
    return false;
  }
}

export function $createImageNode({
  src,
  altText = "",
  widthPct = null,
  kind = "default",
  mermaidDefinition = null,
  key,
}: {
  src: string;
  altText?: string;
  widthPct?: number | null;
  kind?: "default" | "mermaid";
  mermaidDefinition?: string | null;
  key?: NodeKey;
}): ImageNode {
  return new ImageNode(src, altText, widthPct, kind, mermaidDefinition, key);
}

type ImageNodeLike = LexicalNode & {
  setSrc: (src: string) => void;
  setAltText: (altText: string) => void;
  setWidthPct: (widthPct: number | null) => void;
  setMermaidDefinition: (mermaidDefinition: string | null) => void;
  setKind: (kind: "default" | "mermaid") => void;
};

export function $isImageNode(node: LexicalNode | null | undefined): node is ImageNodeLike {
  return node != null && node.getType() === "image";
}

const KEYBOARD_NUDGE_STEP = 2;

function clampWidth(value: number): number {
  return Math.max(20, Math.min(100, Math.round(value)));
}

type ActiveImageDragState = {
  editor: LexicalEditor;
  nodeKey: NodeKey;
  startX: number;
  startWidthPct: number;
  containerWidth: number;
  direction: "left" | "right";
  onEnd?: () => void;
};

let activeImageDrag: ActiveImageDragState | null = null;
let imageDragListenersBound = false;
let activeImagePreviewCleanup: (() => void) | null = null;
let mermaidLoadPromise: Promise<typeof import("mermaid")["default"]> | null = null;
let mermaidRenderCounter = 0;

function getMermaid() {
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = import("mermaid").then((m) => m.default);
  }
  return mermaidLoadPromise;
}

function getMermaidTheme(): "default" | "dark" {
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

    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

    if (typeof document !== "undefined") {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.left = "-10000px";
      host.style.top = "-10000px";
      host.style.visibility = "hidden";
      host.style.pointerEvents = "none";
      host.innerHTML = new XMLSerializer().serializeToString(svg);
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

    return new XMLSerializer().serializeToString(svg);
  } catch {
    return svgMarkup;
  }
}

async function renderMermaidToImageDataUrl(definition: string): Promise<string> {
  const normalizedDefinition = definition.trim();
  const mermaid = await getMermaid();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: getMermaidTheme(),
    themeVariables: { background: "transparent" },
    flowchart: {
      useMaxWidth: false,
    },
  });

  await mermaid.parse(normalizedDefinition, { suppressErrors: false });
  mermaidRenderCounter += 1;
  const id = `mermaid-image-render-${mermaidRenderCounter}`;
  const host = document.createElement("div");
  host.id = id;
  host.style.position = "fixed";
  host.style.left = "-10000px";
  host.style.top = "-10000px";
  host.style.visibility = "hidden";
  document.body.appendChild(host);

  try {
    const { svg } = await mermaid.render(id, normalizedDefinition);
    return svgToDataUri(normalizeSvgForImage(svg));
  } finally {
    host.remove();
  }
}

function openGlobalImagePreview(src: string, altText: string) {
  if (typeof document === "undefined") {
    return;
  }

  activeImagePreviewCleanup?.();

  const overlay = document.createElement("div");
  overlay.className = "notes-image-preview-overlay notes-image-preview-overlay--image";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "Expanded image preview");

  const content = document.createElement("div");
  content.className = "notes-image-preview-content notes-image-preview-content--image";

  const viewport = document.createElement("div");
  viewport.className = "notes-image-preview-viewport notes-image-preview-viewport--image";

  const image = document.createElement("img");
  image.className = "notes-image-preview";
  image.src = src;
  image.alt = altText;

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "notes-image-preview-close";
  closeButton.setAttribute("aria-label", "Close");
  closeButton.setAttribute("title", "Close");
  closeButton.textContent = "×";

  const close = () => {
    window.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
    if (activeImagePreviewCleanup === close) {
      activeImagePreviewCleanup = null;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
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
  content.append(viewport, closeButton);
  overlay.append(content);
  document.body.appendChild(overlay);

  window.addEventListener("keydown", onKeyDown, true);
  activeImagePreviewCleanup = close;
}

function ensureImageDragListeners() {
  if (imageDragListenersBound) return;

  const onMouseMove = (event: MouseEvent) => {
    const drag = activeImageDrag;
    if (!drag) return;

    event.preventDefault();

    const delta = event.clientX - drag.startX;
    const signedDelta = drag.direction === "right" ? delta : -delta;
    const deltaPct = (signedDelta / drag.containerWidth) * 100;
    const next = clampWidth(drag.startWidthPct + deltaPct);

    drag.editor.update(() => {
      const node = $getNodeByKey(drag.nodeKey);
      if ($isImageNode(node)) {
        node.setWidthPct(next === 100 ? null : next);
      }
    });

  };

  const onMouseUp = () => {
    const drag = activeImageDrag;
    if (!drag) return;

    drag.onEnd?.();
    activeImageDrag = null;
  };

  window.addEventListener("mousemove", onMouseMove, true);
  window.addEventListener("mouseup", onMouseUp, true);
  imageDragListenersBound = true;
}

function ResizableImage({
  nodeKey,
  src,
  altText,
  widthPct,
  kind,
  mermaidDefinition,
}: {
  nodeKey: NodeKey;
  src: string;
  altText: string;
  widthPct: number | null;
  kind: "default" | "mermaid";
  mermaidDefinition: string | null;
}) {
  const [editor] = useLexicalComposerContext();
  const [isDragging, setIsDragging] = useState(false);
  const [isSelected, setSelected, clearSelection] = useLexicalNodeSelection(nodeKey);
  const isMountedRef = useRef(true);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [displaySrc, setDisplaySrc] = useState(() =>
    getPrivateNoteImageWorkspaceId(src)
      ? (getCachedPrivateNoteImageUrl(src) ?? "")
      : src,
  );
  const lastPrivateErrorRetryAtRef = useRef(0);
  const effectiveWidthPct = widthPct ?? 100;
  const showToolbar = isSelected;
  const isMermaidImage = kind === "mermaid";

  const resolvePrivateImage = useCallback(async (forceRefresh = false) => {
    const vaultId = getPrivateNoteImageWorkspaceId(src);
    if (!vaultId) return null;

    return resolveCachedPrivateNoteImageUrl(
      src,
      () =>
        invoke<string>("resolve_note_image", {
          vaultId,
          url: src,
        }),
      forceRefresh,
    );
  }, [src]);

  useEffect(() => {
    const vaultId = getPrivateNoteImageWorkspaceId(src);
    if (!vaultId) {
      setDisplaySrc(src);
      return;
    }
    lastPrivateErrorRetryAtRef.current = 0;
    let cancelled = false;
    void resolvePrivateImage()
      .then((resolvedUrl) => {
        if (!cancelled && resolvedUrl) {
          setDisplaySrc(resolvedUrl);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          console.error("Failed to refresh private note image URL:", error);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [resolvePrivateImage, src]);

  const handleImageError = useCallback(() => {
    if (!getPrivateNoteImageWorkspaceId(src)) return;
    // A rendered signed URL may expire while a note remains open. Avoid a
    // retry loop for genuinely missing objects, but refresh an older URL.
    if (Date.now() - lastPrivateErrorRetryAtRef.current < 30_000) return;
    lastPrivateErrorRetryAtRef.current = Date.now();
    void resolvePrivateImage(true)
      .then((resolvedUrl) => {
        if (resolvedUrl) {
          setDisplaySrc(resolvedUrl);
        }
      })
      .catch((error) => {
        console.error("Failed to renew expired private note image URL:", error);
      });
  }, [resolvePrivateImage, src]);

  const updateNodeWidth = useCallback(
    (nextWidthPct: number | null) => {
      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if ($isImageNode(node)) {
          node.setWidthPct(nextWidthPct);
        }
      });
    },
    [editor, nodeKey],
  );

  const preserveEditorScrollPosition = useCallback(() => {
    const rootElement = editor.getRootElement();
    if (!rootElement) {
      return () => {};
    }

    const scrollContainer = rootElement as HTMLElement;
    const previousScrollTop = scrollContainer.scrollTop;
    const previousScrollLeft = scrollContainer.scrollLeft;

    return () => {
      requestAnimationFrame(() => {
        scrollContainer.scrollTop = previousScrollTop;
        scrollContainer.scrollLeft = previousScrollLeft;
      });
    };
  }, [editor]);

  const selectThisImage = useCallback(() => {
    if (isSelected) {
      return;
    }

    const restoreScrollPosition = preserveEditorScrollPosition();

    clearSelection();
    setSelected(true);
    restoreScrollPosition();
  }, [clearSelection, isSelected, preserveEditorScrollPosition, setSelected]);

  const stopEditorMouseEvent = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleContainerMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest(".notes-image-resize-handle") ||
      target.closest(".notes-image-size-toolbar") ||
      target.closest(".notes-image-action-toolbar") ||
      target.closest(".notes-image-preview-overlay")
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    selectThisImage();
  }, [selectThisImage]);

  const onHandleMouseDown = useCallback(
    (direction: "left" | "right") => (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();

      const container = containerRef.current;
      if (!container) return;

      const parent = container.parentElement;
      if (!parent) return;

      const parentWidth = parent.getBoundingClientRect().width;
      if (!Number.isFinite(parentWidth) || parentWidth <= 0) return;

      ensureImageDragListeners();
      setIsDragging(true);

      activeImageDrag = {
        editor,
        nodeKey,
        startX: event.clientX,
        startWidthPct: effectiveWidthPct,
        containerWidth: parentWidth,
        direction,
        onEnd: () => {
          if (isMountedRef.current) {
            setIsDragging(false);
          }
        },
      };
    },
    [editor, effectiveWidthPct, nodeKey],
  );

  useEffect(() => {
    isMountedRef.current = true;
    ensureImageDragListeners();
    return () => {
      isMountedRef.current = false;
      if (activeImageDrag?.nodeKey === nodeKey && activeImageDrag.editor === editor) {
        activeImageDrag.onEnd = undefined;
      }
    };
  }, [editor, nodeKey]);

  // ── Lexical command handlers for click selection and arrow-key navigation ──
  useEffect(() => {
    return mergeRegister(
      editor.registerCommand<MouseEvent>(
        CLICK_COMMAND,
        (event) => {
          const target = event.target as HTMLElement | null;
          if (!target) {
            return false;
          }

          const lexicalDom = editor.getElementByKey(nodeKey);
          const isInImage = lexicalDom != null && (target === lexicalDom || lexicalDom.contains(target));
          if (!isInImage) {
            return false;
          }

          if (
            target.closest(".notes-image-resize-handle") ||
            target.closest(".notes-image-size-toolbar") ||
            target.closest(".notes-image-action-toolbar") ||
            target.closest(".notes-image-preview-overlay")
          ) {
            return false;
          }

          event.preventDefault();
          selectThisImage();
          return true;
        },
        COMMAND_PRIORITY_LOW,
      ),

      // ArrowDown while this mermaid image is selected → move caret below
      editor.registerCommand<KeyboardEvent>(
        KEY_ARROW_DOWN_COMMAND,
        (event) => {
          const selection = $getSelection();

          // Case 1: mermaid is already node-selected → move caret below it
          if ($isNodeSelection(selection) && selection.has(nodeKey)) {
            event.preventDefault();
            const node = $getNodeByKey(nodeKey);
            if (!$isImageNode(node)) return false;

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

          // Case 2: text cursor in paragraph just above → select the mermaid
          if ($isRangeSelection(selection) && selection.isCollapsed()) {
            const anchorNode = selection.anchor.getNode();
            const topElement = anchorNode.getTopLevelElement();
            if (topElement == null) return false;

            const nextSibling = topElement.getNextSibling();
            if (nextSibling != null && $isImageNode(nextSibling) && nextSibling.getKey() === nodeKey) {
              // Only intercept when cursor is on the last line of the paragraph.
              // Compare the cursor's vertical position with the bottom of the block.
              const blockDom = editor.getElementByKey(topElement.getKey());
              if (blockDom != null) {
                const domSelection = window.getSelection();
                if (domSelection && domSelection.rangeCount > 0) {
                  const range = domSelection.getRangeAt(0);
                  const cursorRect = range.getBoundingClientRect();
                  const blockRect = blockDom.getBoundingClientRect();
                  // If the cursor is not near the bottom of its block, let default behavior handle it
                  if (blockRect.bottom - cursorRect.bottom > cursorRect.height * 0.5) {
                    return false;
                  }
                }
              }

              event.preventDefault();
              selectThisImage();
              return true;
            }
          }

          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),

      // ArrowUp while this mermaid image is selected → move caret above
      editor.registerCommand<KeyboardEvent>(
        KEY_ARROW_UP_COMMAND,
        (event) => {
          const selection = $getSelection();

          // Case 1: mermaid is already node-selected → move caret above it
          if ($isNodeSelection(selection) && selection.has(nodeKey)) {
            event.preventDefault();
            const node = $getNodeByKey(nodeKey);
            if (!$isImageNode(node)) return false;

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

          // Case 2: text cursor in paragraph just below → select the mermaid
          if ($isRangeSelection(selection) && selection.isCollapsed()) {
            const anchorNode = selection.anchor.getNode();
            const topElement = anchorNode.getTopLevelElement();
            if (topElement == null) return false;

            const prevSibling = topElement.getPreviousSibling();
            if (prevSibling != null && $isImageNode(prevSibling) && prevSibling.getKey() === nodeKey) {
              // Only intercept when cursor is on the first line of the paragraph.
              const blockDom = editor.getElementByKey(topElement.getKey());
              if (blockDom != null) {
                const domSelection = window.getSelection();
                if (domSelection && domSelection.rangeCount > 0) {
                  const range = domSelection.getRangeAt(0);
                  const cursorRect = range.getBoundingClientRect();
                  const blockRect = blockDom.getBoundingClientRect();
                  // If the cursor is not near the top of its block, let default behavior handle it
                  if (cursorRect.top - blockRect.top > cursorRect.height * 0.5) {
                    return false;
                  }
                }
              }

              event.preventDefault();
              selectThisImage();
              return true;
            }
          }

          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),

      // Left/Right arrow → nudge image width when image is node-selected
      editor.registerCommand<KeyboardEvent>(
        KEY_ARROW_LEFT_COMMAND,
        (event) => {
          const selection = $getSelection();
          if (!$isNodeSelection(selection) || !selection.has(nodeKey)) return false;

          event.preventDefault();
          const next = clampWidth(effectiveWidthPct - KEYBOARD_NUDGE_STEP);
          updateNodeWidth(next === 100 ? null : next);
          return true;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand<KeyboardEvent>(
        KEY_ARROW_RIGHT_COMMAND,
        (event) => {
          const selection = $getSelection();
          if (!$isNodeSelection(selection) || !selection.has(nodeKey)) return false;

          event.preventDefault();
          const next = clampWidth(effectiveWidthPct + KEYBOARD_NUDGE_STEP);
          updateNodeWidth(next === 100 ? null : next);
          return true;
        },
        COMMAND_PRIORITY_LOW,
      ),

      // Escape while image is selected → deselect and move cursor to paragraph below
      editor.registerCommand<KeyboardEvent>(
        KEY_ESCAPE_COMMAND,
        (event) => {
          const selection = $getSelection();
          if (!$isNodeSelection(selection) || !selection.has(nodeKey)) return false;

          event.preventDefault();
          const node = $getNodeByKey(nodeKey);
          if (!$isImageNode(node)) return false;

          const nextSibling = node.getNextSibling();
          if (nextSibling && $isParagraphNode(nextSibling)) {
            nextSibling.selectStart();
          } else {
            const paragraph = $createParagraphNode();
            node.insertAfter(paragraph);
            paragraph.selectStart();
          }
          return true;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );
  }, [editor, effectiveWidthPct, isMermaidImage, nodeKey, selectThisImage, updateNodeWidth]);

  const resolveApiImageUrl = useCallback((): string | null => {
    // Keep the durable URL in note content, but copy the currently resolved
    // signed URL so the clipboard value is actually usable.
    const trimmed = (
      getPrivateNoteImageWorkspaceId(src) ? displaySrc : src
    ).trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
      return null;
    }

    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      return trimmed;
    }

    if (trimmed.startsWith("/")) {
      return new URL(trimmed, window.location.origin).toString();
    }

    return null;
  }, [displaySrc, src]);

  const handleExpandMouseDown = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    stopEditorMouseEvent(event);
    window.setTimeout(() => {
      openGlobalImagePreview(displaySrc, altText);
    }, 0);
  }, [altText, displaySrc, stopEditorMouseEvent]);

  const handleDownloadMouseDown = useCallback(async (event: ReactMouseEvent<HTMLElement>) => {
    stopEditorMouseEvent(event);

    const sanitizedBaseName = ((altText || "note-image").trim() || "note-image")
      .replace(/[\\/:*?"<>|]/g, "-")
      .replace(/\s+/g, " ")
      .slice(0, 120);

    const inferExtension = (): string => {
      try {
        const parsed = new URL(displaySrc);
        const pathName = parsed.pathname ?? "";
        if (pathName.includes(".")) {
          return pathName.slice(pathName.lastIndexOf("."));
        }
      } catch {
      }

      if (displaySrc.startsWith("data:")) {
        const mimeMatch = displaySrc.match(/^data:([^;,]+)/i);
        const mime = mimeMatch?.[1]?.toLowerCase() ?? "";
        if (mime === "image/png") return ".png";
        if (mime === "image/jpeg") return ".jpg";
        if (mime === "image/webp") return ".webp";
        if (mime === "image/gif") return ".gif";
        if (mime === "image/svg+xml") return ".svg";
      }

      return ".png";
    };

    const fileName = `${sanitizedBaseName}${inferExtension()}`;

    const resolveDownloadUrl = (): string => {
      const trimmed = displaySrc.trim();
      if (!trimmed) {
        return trimmed;
      }

      if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
        return trimmed;
      }

      try {
        return new URL(trimmed, window.location.origin).toString();
      } catch {
        return trimmed;
      }
    };

    try {
      const resolvedSrc = resolveDownloadUrl();

      if (!resolvedSrc) {
        throw new Error("Image source is empty");
      }

      let dataUrlForSave: string | null = null;
      let sourceUrlForSave: string | null = null;

      if (resolvedSrc.startsWith("data:")) {
        dataUrlForSave = resolvedSrc;
      } else if (resolvedSrc.startsWith("blob:")) {
        const blobResponse = await fetch(resolvedSrc);
        if (!blobResponse.ok) {
          throw new Error(`Blob read failed: ${blobResponse.status}`);
        }

        const blob = await blobResponse.blob();
        dataUrlForSave = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === "string") {
              resolve(reader.result);
            } else {
              reject(new Error("Failed to read blob for save"));
            }
          };
          reader.onerror = () => reject(new Error("Failed to read blob for save"));
          reader.readAsDataURL(blob);
        });
      } else {
        sourceUrlForSave = resolvedSrc;
      }

      const savedPath = await invoke<string>("save_image_to_downloads", {
        fileName,
        dataUrl: dataUrlForSave,
        sourceUrl: sourceUrlForSave,
      });

      toast.success("Saved image to Downloads");
      console.info("Saved note image to:", savedPath);
    } catch (error) {
      console.error("Failed to download note image:", error);
      toast.error("Failed to download image");
    }
  }, [altText, displaySrc, stopEditorMouseEvent]);

  const handleCopyUrlMouseDown = useCallback(async (event: ReactMouseEvent<HTMLElement>) => {
    stopEditorMouseEvent(event);
    const apiUrl = resolveApiImageUrl();
    if (!apiUrl) {
      toast.error("No uploaded image URL available yet");
      return;
    }

    try {
      await navigator.clipboard.writeText(apiUrl);
      toast.success("Image URL copied");
    } catch (error) {
      console.error("Failed to copy image URL:", error);
      toast.error("Failed to copy image URL");
    }
  }, [resolveApiImageUrl, stopEditorMouseEvent]);

  const handleDeleteMouseDown = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    stopEditorMouseEvent(event);
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isImageNode(node)) {
        node.remove();
      }
    });
  }, [editor, nodeKey, stopEditorMouseEvent]);

  const handleEditMermaidMouseDown = useCallback(async (event: ReactMouseEvent<HTMLElement>) => {
    stopEditorMouseEvent(event);
    const currentDefinition = mermaidDefinition?.trim();
    if (!currentDefinition) {
      toast.error("Mermaid definition not available");
      return;
    }

    const nextDefinition = window.prompt("Edit Mermaid chart", currentDefinition);
    if (nextDefinition == null) {
      return;
    }

    const trimmed = nextDefinition.trim();
    if (!trimmed || trimmed === currentDefinition) {
      return;
    }

    try {
      const nextSrc = await renderMermaidToImageDataUrl(trimmed);
      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if ($isImageNode(node)) {
          node.setSrc(nextSrc);
          node.setAltText("Mermaid diagram");
          node.setKind("mermaid");
          node.setMermaidDefinition(trimmed);
        }
      });
    } catch {
      toast.error("Unable to render Mermaid diagram");
    }
  }, [editor, mermaidDefinition, nodeKey, stopEditorMouseEvent]);

  const containerStyle = {
    width: `${effectiveWidthPct}%`,
  };

  const containerClassName = `notes-image-resizable${isSelected ? " is-selected" : ""}${isDragging ? " is-dragging" : ""}`;

  return (
    <div
      ref={containerRef}
      className={containerClassName}
      style={containerStyle}
      contentEditable={false}
      onMouseDown={handleContainerMouseDown}
    >
      {displaySrc ? (
        <img
          src={displaySrc}
          alt={altText}
          className="notes-image"
          loading="eager"
          draggable={false}
          onError={handleImageError}
        />
      ) : (
        <div
          className="notes-image notes-image--loading"
          role="img"
          aria-label={`Loading ${altText || "note image"}`}
        />
      )}

      {showToolbar && !isMermaidImage && (
        <>
          <button
            type="button"
            className="notes-image-resize-handle notes-image-resize-handle--left"
            contentEditable={false}
            onMouseDown={onHandleMouseDown("left")}
            aria-label="Resize image from left"
          />
          <button
            type="button"
            className="notes-image-resize-handle notes-image-resize-handle--right"
            contentEditable={false}
            onMouseDown={onHandleMouseDown("right")}
            aria-label="Resize image from right"
          />
        </>
      )}

      {showToolbar && (
        <div
          className="notes-image-size-toolbar"
          role="toolbar"
          aria-label="Image controls"
          title="Image controls"
          contentEditable={false}
          onMouseDown={stopEditorMouseEvent}
        >
          <button
            type="button"
            contentEditable={false}
            className="notes-image-size-chip notes-image-size-chip--icon notes-image-size-chip--icon-expand"
            onMouseDown={handleExpandMouseDown}
            aria-label="Expand"
            title="Expand"
          />
          <button
            type="button"
            contentEditable={false}
            className="notes-image-size-chip notes-image-size-chip--icon notes-image-size-chip--icon-download"
            onMouseDown={handleDownloadMouseDown}
            aria-label="Download"
            title="Download"
          />

          {!isMermaidImage && (
            <button
              type="button"
              contentEditable={false}
              className="notes-image-size-chip notes-image-size-chip--icon notes-image-size-chip--icon-link"
              onMouseDown={handleCopyUrlMouseDown}
              aria-label="Copy URL"
              title="Copy URL"
            />
          )}

          {isMermaidImage && (
            <button
              type="button"
              contentEditable={false}
              className="notes-image-size-chip notes-image-size-chip--icon notes-image-size-chip--icon-edit"
              onMouseDown={handleEditMermaidMouseDown}
              aria-label="Edit"
              title="Edit"
            />
          )}

          <button
            type="button"
            contentEditable={false}
            className="notes-image-size-chip notes-image-size-chip--icon notes-image-size-chip--icon-trash notes-image-size-chip--danger"
            onMouseDown={handleDeleteMouseDown}
            aria-label="Delete"
            title="Delete"
          />
        </div>
      )}

    </div>
  );
}
