import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  ArrowUpIcon,
  CloseIcon,
  SearchIcon,
} from "./icons";
import "./PageFind.css";

const MATCH_HIGHLIGHT_NAME = "ida-page-find-match";
const ACTIVE_HIGHLIGHT_NAME = "ida-page-find-active";
const DEFAULT_SCOPE_SELECTOR = ".workspace-page-view";
const DEFAULT_ANCHOR_SELECTOR = ".workspace-content";
const FIND_BAR_ANCHOR_INSET = 8;

type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => boolean;
};

type HighlightConstructor = new (...ranges: Range[]) => unknown;

type HighlightApi = {
  registry: HighlightRegistry;
  HighlightCtor: HighlightConstructor;
};

interface PageFindMatch {
  range: Range;
}

interface PageFindOverlayRect {
  key: string;
  top: number;
  left: number;
  width: number;
  height: number;
  active: boolean;
}

interface PageFindProps {
  enabled?: boolean;
  scopeKey?: string;
  scopeSelector?: string;
  anchorSelector?: string;
}

interface PageFindPosition {
  top: number;
  right: number;
  maxWidth: number;
}

function getHighlightApi(): HighlightApi | null {
  const cssWithHighlights = globalThis.CSS as
    | (typeof CSS & { highlights?: HighlightRegistry })
    | undefined;
  const HighlightCtor = (globalThis as { Highlight?: HighlightConstructor })
    .Highlight;

  if (!cssWithHighlights?.highlights || !HighlightCtor) {
    return null;
  }

  return {
    registry: cssWithHighlights.highlights,
    HighlightCtor,
  };
}

function clearPageFindHighlights() {
  const highlightApi = getHighlightApi();
  highlightApi?.registry.delete(MATCH_HIGHLIGHT_NAME);
  highlightApi?.registry.delete(ACTIVE_HIGHLIGHT_NAME);
}

function getRangeElement(range: Range): Element | null {
  const container = range.startContainer;
  if (container.nodeType === Node.ELEMENT_NODE) {
    return container as Element;
  }
  return container.parentElement;
}

function isSearchableTextNode(node: Node, root: HTMLElement): boolean {
  if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) {
    return false;
  }

  const parent = node.parentElement;
  if (!parent || !root.contains(parent)) {
    return false;
  }

  if (parent.closest("[data-page-find-ignore='true']")) {
    return false;
  }

  let current: HTMLElement | null = parent;
  while (current && current !== root.parentElement) {
    const tagName = current.tagName;
    if (
      tagName === "SCRIPT" ||
      tagName === "STYLE" ||
      tagName === "NOSCRIPT" ||
      tagName === "SVG" ||
      tagName === "CANVAS"
    ) {
      return false;
    }

    if (current.hidden || current.getAttribute("aria-hidden") === "true") {
      return false;
    }

    const style = window.getComputedStyle(current);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.contentVisibility === "hidden"
    ) {
      return false;
    }

    if (current === root) {
      break;
    }
    current = current.parentElement;
  }

  return true;
}

function collectMatches(root: HTMLElement, rawQuery: string): PageFindMatch[] {
  const query = rawQuery.trim();
  if (!query) {
    return [];
  }

  const normalizedQuery = query.toLocaleLowerCase();
  const matches: PageFindMatch[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      isSearchableTextNode(node, root)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  });

  let currentNode = walker.nextNode();
  while (currentNode) {
    const text = currentNode.textContent ?? "";
    const normalizedText = text.toLocaleLowerCase();
    let startIndex = 0;

    while (startIndex < normalizedText.length) {
      const matchIndex = normalizedText.indexOf(normalizedQuery, startIndex);
      if (matchIndex === -1) {
        break;
      }

      const range = document.createRange();
      range.setStart(currentNode, matchIndex);
      range.setEnd(currentNode, matchIndex + normalizedQuery.length);

      if (range.getClientRects().length > 0) {
        matches.push({ range });
      }

      startIndex = matchIndex + Math.max(normalizedQuery.length, 1);
    }

    currentNode = walker.nextNode();
  }

  return matches;
}

export function PageFind({
  enabled = true,
  scopeKey,
  anchorSelector = DEFAULT_ANCHOR_SELECTOR,
  scopeSelector = DEFAULT_SCOPE_SELECTOR,
}: PageFindProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<PageFindMatch[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<PageFindPosition | null>(null);
  const [overlayRects, setOverlayRects] = useState<PageFindOverlayRect[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  const getScopeRoot = useCallback(
    () => document.querySelector<HTMLElement>(scopeSelector),
    [scopeSelector],
  );

  const getAnchorRoot = useCallback(
    () =>
      document.querySelector<HTMLElement>(anchorSelector) ?? getScopeRoot(),
    [anchorSelector, getScopeRoot],
  );

  const updatePosition = useCallback(() => {
    const anchor = getAnchorRoot();
    if (!anchor) {
      setPosition(null);
      return;
    }

    const rect = anchor.getBoundingClientRect();
    setPosition({
      top: Math.max(FIND_BAR_ANCHOR_INSET, rect.top + FIND_BAR_ANCHOR_INSET),
      right: Math.max(
        FIND_BAR_ANCHOR_INSET,
        window.innerWidth - rect.right + FIND_BAR_ANCHOR_INSET,
      ),
      maxWidth: Math.max(
        240,
        Math.min(420, rect.width - FIND_BAR_ANCHOR_INSET * 2),
      ),
    });
  }, [getAnchorRoot]);

  const updateOverlayRects = useCallback(() => {
    const root = getScopeRoot();
    if (!isOpen || !root || matches.length === 0) {
      setOverlayRects([]);
      return;
    }

    const rootRect = root.getBoundingClientRect();
    const nextRects: PageFindOverlayRect[] = [];

    matches.forEach((match, matchIndex) => {
      const clientRects = Array.from(match.range.getClientRects());
      clientRects.forEach((rect, rectIndex) => {
        const left = Math.max(rect.left, rootRect.left, 0);
        const top = Math.max(rect.top, rootRect.top, 0);
        const right = Math.min(rect.right, rootRect.right, window.innerWidth);
        const bottom = Math.min(rect.bottom, rootRect.bottom, window.innerHeight);
        const width = right - left;
        const height = bottom - top;

        if (width <= 1 || height <= 1) {
          return;
        }

        nextRects.push({
          key: `${matchIndex}-${rectIndex}`,
          top,
          left,
          width,
          height,
          active: matchIndex === activeIndex,
        });
      });
    });

    setOverlayRects(nextRects);
  }, [activeIndex, getScopeRoot, isOpen, matches]);

  const focusFindInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  const readSelectedTextInScope = useCallback(() => {
    const root = getScopeRoot();
    const selection = window.getSelection();
    if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) {
      return "";
    }

    const anchorNode = selection.anchorNode;
    const focusNode = selection.focusNode;
    if (
      !anchorNode ||
      !focusNode ||
      !root.contains(anchorNode) ||
      !root.contains(focusNode)
    ) {
      return "";
    }

    const selectedText = selection.toString().replace(/\s+/g, " ").trim();
    return selectedText.length <= 80 ? selectedText : "";
  }, [getScopeRoot]);

  const openFind = useCallback(() => {
    const selectedText = readSelectedTextInScope();
    updatePosition();
    setIsOpen(true);
    if (selectedText) {
      setQuery(selectedText);
      setActiveIndex(0);
    }
    focusFindInput();
  }, [focusFindInput, readSelectedTextInScope, updatePosition]);

  const closeFind = useCallback(() => {
    setIsOpen(false);
    setMatches([]);
    setOverlayRects([]);
    setActiveIndex(0);
    clearPageFindHighlights();
  }, []);

  const rebuildMatches = useCallback(() => {
    if (!isOpen) {
      setMatches([]);
      return;
    }

    const root = getScopeRoot();
    const nextMatches = root ? collectMatches(root, query) : [];
    setMatches(nextMatches);
    setActiveIndex((current) =>
      nextMatches.length === 0 ? 0 : Math.min(current, nextMatches.length - 1),
    );
  }, [getScopeRoot, isOpen, query]);

  const goToMatch = useCallback(
    (direction: 1 | -1) => {
      setActiveIndex((current) => {
        if (matches.length === 0) {
          return 0;
        }
        return (current + direction + matches.length) % matches.length;
      });
    },
    [matches.length],
  );

  useEffect(() => {
    if (!enabled && isOpen) {
      closeFind();
    }
  }, [closeFind, enabled, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    updatePosition();

    const anchor = getAnchorRoot();
    let rafId: number | null = null;
    const scheduleUpdate = () => {
      if (rafId !== null) {
        return;
      }

      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updatePosition();
        updateOverlayRects();
      });
    };

    const resizeObserver =
      anchor && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleUpdate)
        : null;
    if (anchor) {
      resizeObserver?.observe(anchor);
    }

    window.addEventListener("resize", scheduleUpdate);
    document.addEventListener("scroll", scheduleUpdate, true);
    document.addEventListener("transitionrun", scheduleUpdate, true);
    document.addEventListener("transitionend", scheduleUpdate, true);

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleUpdate);
      document.removeEventListener("scroll", scheduleUpdate, true);
      document.removeEventListener("transitionrun", scheduleUpdate, true);
      document.removeEventListener("transitionend", scheduleUpdate, true);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [getAnchorRoot, isOpen, updateOverlayRects, updatePosition]);

  useEffect(() => {
    document.body.toggleAttribute("data-page-find-open", isOpen);
    return () => {
      document.body.removeAttribute("data-page-find-open");
    };
  }, [isOpen]);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isInFindBar = Boolean(
        target?.closest?.("[data-page-find-ignore='true']"),
      );
      const key = event.key.toLowerCase();
      const isFindShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        key === "f";

      if (isFindShortcut) {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }

      if (isOpen && event.key === "Escape" && !isInFindBar) {
        event.preventDefault();
        event.stopPropagation();
        closeFind();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [closeFind, enabled, isOpen, openFind]);

  useEffect(() => {
    setActiveIndex(0);
    rebuildMatches();
  }, [rebuildMatches, scopeKey]);

  useEffect(() => {
    if (!isOpen || !query.trim()) {
      return;
    }

    const root = getScopeRoot();
    if (!root) {
      return;
    }

    let rafId: number | null = null;
    const scheduleRebuild = () => {
      if (rafId !== null) {
        return;
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        rebuildMatches();
      });
    };

    const observer = new MutationObserver(scheduleRebuild);
    observer.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    return () => {
      observer.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [getScopeRoot, isOpen, query, rebuildMatches]);

  useEffect(() => {
    const highlightApi = getHighlightApi();
    if (!isOpen || matches.length === 0) {
      clearPageFindHighlights();
      return;
    }

    const activeMatch = matches[activeIndex] ?? matches[0];

    if (!highlightApi) {
      return;
    }

    const passiveRanges = matches
      .filter((_, index) => index !== activeIndex)
      .map((match) => match.range);

    highlightApi.registry.delete(MATCH_HIGHLIGHT_NAME);
    highlightApi.registry.delete(ACTIVE_HIGHLIGHT_NAME);

    if (passiveRanges.length > 0) {
      highlightApi.registry.set(
        MATCH_HIGHLIGHT_NAME,
        new highlightApi.HighlightCtor(...passiveRanges),
      );
    }
    highlightApi.registry.set(
      ACTIVE_HIGHLIGHT_NAME,
      new highlightApi.HighlightCtor(activeMatch.range),
    );
  }, [activeIndex, isOpen, matches]);

  useEffect(() => {
    updateOverlayRects();
  }, [updateOverlayRects]);

  useEffect(() => {
    if (!isOpen || matches.length === 0) {
      return;
    }

    const activeMatch = matches[activeIndex] ?? matches[0];
    const element = getRangeElement(activeMatch.range);
    element?.scrollIntoView({
      block: "center",
      inline: "nearest",
      behavior: "smooth",
    });
  }, [activeIndex, isOpen, matches]);

  useEffect(
    () => () => {
      clearPageFindHighlights();
      document.body.removeAttribute("data-page-find-open");
    },
    [],
  );

  if (!isOpen) {
    return null;
  }

  const trimmedQuery = query.trim();
  const hasMatches = matches.length > 0;
  const matchStatus = !trimmedQuery
    ? "0 / 0"
    : hasMatches
      ? `${activeIndex + 1} / ${matches.length}`
      : "No results";
  const positionStyle =
    position === null
      ? undefined
      : ({
          "--page-find-top": `${position.top}px`,
          "--page-find-right": `${position.right}px`,
          "--page-find-max-width": `${position.maxWidth}px`,
        } as CSSProperties);

  return (
    <>
      <div className="page-find__overlay" data-page-find-ignore="true">
        {overlayRects.map((rect) => (
          <span
            key={rect.key}
            className={`page-find__highlight ${
              rect.active ? "page-find__highlight--active" : ""
            }`}
            style={{
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height,
            }}
          />
        ))}
      </div>
      <div
        ref={barRef}
        className="page-find"
        style={positionStyle}
        data-page-find-ignore="true"
        role="dialog"
        aria-label="Find on page"
      >
        <SearchIcon width={15} height={15} className="page-find__search-icon" />
        <input
          ref={inputRef}
          className="page-find__input"
          aria-label="Find on page"
          value={query}
          placeholder="Find on page"
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              goToMatch(event.shiftKey ? -1 : 1);
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeFind();
            }
          }}
        />
        <span
          className={`page-find__count ${
            trimmedQuery && !hasMatches ? "page-find__count--empty" : ""
          }`}
          aria-live="polite"
        >
          {matchStatus}
        </span>
        <div className="page-find__actions">
          <button
            type="button"
            className="page-find__button"
            aria-label="Previous match"
            title="Previous match"
            disabled={!hasMatches}
            onClick={() => goToMatch(-1)}
          >
            <ArrowUpIcon width={18} height={18} />
          </button>
          <button
            type="button"
            className="page-find__button"
            aria-label="Next match"
            title="Next match"
            disabled={!hasMatches}
            onClick={() => goToMatch(1)}
          >
            <ArrowUpIcon
              width={18}
              height={18}
              className="page-find__icon--down"
            />
          </button>
          <button
            type="button"
            className="page-find__button"
            aria-label="Close find"
            title="Close"
            onClick={closeFind}
          >
            <CloseIcon width={18} height={18} />
          </button>
        </div>
      </div>
    </>
  );
}
