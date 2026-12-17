import {
  Children,
  isValidElement,
  useState,
  useRef,
  useEffect,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import "./Tooltip.css";

export const DEFAULT_TOOLTIP_DELAY_MS = 469;

const TOOLTIP_WARM_BASE_MS = 900;
const TOOLTIP_WARM_STEP_MS = 650;
const TOOLTIP_WARM_MAX_MS = 4200;
const TOOLTIP_WARM_MAX_LEVEL = 4;
const TOOLTIP_WARM_DECAY_INTERVAL_MS = 1400;

let tooltipWarmUntilMs = 0;
let tooltipWarmLevel = 0;
let tooltipWarmLastUpdateMs = 0;

type ExpandableTriggerProps = {
  "aria-expanded"?: boolean | "true" | "false";
  children?: ReactNode;
};

function hasExpandedTrigger(node: ReactNode): boolean {
  return Children.toArray(node).some((child) => {
    if (!isValidElement<ExpandableTriggerProps>(child)) return false;
    const expanded = child.props["aria-expanded"];
    if (expanded === true || expanded === "true") return true;
    return hasExpandedTrigger(child.props.children);
  });
}

function decayTooltipWarm(nowMs: number): void {
  if (tooltipWarmLevel <= 0 || tooltipWarmLastUpdateMs <= 0) return;

  const elapsedMs = nowMs - tooltipWarmLastUpdateMs;
  if (elapsedMs < TOOLTIP_WARM_DECAY_INTERVAL_MS) return;

  const decaySteps = Math.floor(elapsedMs / TOOLTIP_WARM_DECAY_INTERVAL_MS);
  tooltipWarmLevel = Math.max(0, tooltipWarmLevel - decaySteps);
  tooltipWarmLastUpdateMs += decaySteps * TOOLTIP_WARM_DECAY_INTERVAL_MS;
}

function isTooltipWarm(nowMs: number): boolean {
  decayTooltipWarm(nowMs);
  return nowMs <= tooltipWarmUntilMs;
}

function primeTooltipWarm(nowMs: number): void {
  decayTooltipWarm(nowMs);
  tooltipWarmLevel = Math.min(TOOLTIP_WARM_MAX_LEVEL, tooltipWarmLevel + 1);
  tooltipWarmLastUpdateMs = nowMs;

  const warmWindowMs = Math.min(
    TOOLTIP_WARM_MAX_MS,
    TOOLTIP_WARM_BASE_MS + tooltipWarmLevel * TOOLTIP_WARM_STEP_MS,
  );
  tooltipWarmUntilMs = nowMs + warmWindowMs;
}

interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  position?: "top" | "bottom" | "left" | "right";
  delay?: number;
  maxWidth?: number;
  disabled?: boolean;
}

export function Tooltip({
  content,
  children,
  position = "top",
  delay = DEFAULT_TOOLTIP_DELAY_MS,
  maxWidth = 240,
  disabled = false,
}: TooltipProps) {
  const [isVisible, setIsVisible] = useState(false);
  const [isDomTriggerExpanded, setIsDomTriggerExpanded] = useState(false);
  const [coords, setCoords] = useState({ x: 0, y: 0 });
  const triggerRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverStartRef = useRef<number | null>(null);
  const isTriggerExpanded =
    hasExpandedTrigger(children) || isDomTriggerExpanded;
  const isTooltipSuppressed = disabled || isTriggerExpanded;

  const showTooltip = () => {
    if (isTooltipSuppressed) return;

    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }

    hoverStartRef.current = Date.now();

    const nowMs = Date.now();
    if (delay <= 0 || isTooltipWarm(nowMs)) {
      setIsVisible(true);
      return;
    }

    timeoutRef.current = setTimeout(() => {
      setIsVisible(true);

      // Only prime warm mode when this tooltip actually respected
      // its configured delay; this preserves the default UX while
      // enabling short bursts of instant tooltip hopping.
      const startedAt = hoverStartRef.current;
      const shownAt = Date.now();
      if (startedAt !== null && shownAt - startedAt >= delay) {
        primeTooltipWarm(shownAt);
      }
    }, delay);
  };

  const hideTooltip = () => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    hoverStartRef.current = null;
    setIsVisible(false);
  };

  useEffect(() => {
    if (isTooltipSuppressed) {
      hideTooltip();
    }
  }, [isTooltipSuppressed]);

  useEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof MutationObserver === "undefined") return;

    const expandedAncestor = trigger.parentElement?.closest("[aria-expanded]");
    const syncExpandedState = () => {
      const expandedWithin = Boolean(
        trigger.querySelector('[aria-expanded="true"]'),
      );
      const expandedAbove =
        expandedAncestor?.getAttribute("aria-expanded") === "true";
      setIsDomTriggerExpanded(expandedWithin || expandedAbove);
    };

    syncExpandedState();
    const observer = new MutationObserver(syncExpandedState);
    observer.observe(trigger, {
      attributes: true,
      attributeFilter: ["aria-expanded"],
      subtree: true,
    });
    if (expandedAncestor) {
      observer.observe(expandedAncestor, {
        attributes: true,
        attributeFilter: ["aria-expanded"],
      });
    }

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (isVisible && triggerRef.current && tooltipRef.current) {
      const triggerRect = triggerRef.current.getBoundingClientRect();
      const tooltipRect = tooltipRef.current.getBoundingClientRect();

      let x = 0;
      let y = 0;
      const gap = 6;

      switch (position) {
        case "top":
          x = triggerRect.left + triggerRect.width / 2 - tooltipRect.width / 2;
          y = triggerRect.top - tooltipRect.height - gap;
          break;
        case "bottom":
          x = triggerRect.left + triggerRect.width / 2 - tooltipRect.width / 2;
          y = triggerRect.bottom + gap;
          break;
        case "left":
          x = triggerRect.left - tooltipRect.width - gap;
          y = triggerRect.top + triggerRect.height / 2 - tooltipRect.height / 2;
          break;
        case "right":
          x = triggerRect.right + gap;
          y = triggerRect.top + triggerRect.height / 2 - tooltipRect.height / 2;
          break;
      }

      // Keep tooltip within viewport
      const padding = 12;
      x = Math.max(
        padding,
        Math.min(x, window.innerWidth - tooltipRect.width - padding),
      );
      y = Math.max(
        padding,
        Math.min(y, window.innerHeight - tooltipRect.height - padding),
      );

      setCoords({ x, y });
    }
  }, [isVisible, position]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  return (
    <>
      <div
        ref={triggerRef}
        className="tooltip-trigger"
        onMouseEnter={showTooltip}
        onMouseLeave={hideTooltip}
        onFocus={showTooltip}
        onBlur={hideTooltip}
      >
        {children}
      </div>
      {isVisible &&
        !isTooltipSuppressed &&
        createPortal(
          <div
            ref={tooltipRef}
            className={`tooltip tooltip--${position}`}
            style={{
              left: coords.x,
              top: coords.y,
              maxWidth,
            }}
          >
            <div className="tooltip__content">{content}</div>
            <div className="tooltip__arrow" />
          </div>,
          document.body,
        )}
    </>
  );
}

// Helper for multi-line tooltip content
interface TooltipLinesProps {
  title?: string;
  lines: string[];
}

export function TooltipLines({ title, lines }: TooltipLinesProps) {
  return (
    <div className="tooltip-lines">
      {title && <div className="tooltip-lines__title">{title}</div>}
      {lines.map((line, i) => (
        <div key={i} className="tooltip-lines__line">
          {line}
        </div>
      ))}
    </div>
  );
}
