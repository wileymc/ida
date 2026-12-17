import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type TransitionEvent,
} from "react";
import { CloseIcon } from "../icons";
import "./SharedPill.css";

type RemovalPhase = "idle" | "locked" | "collapsing";

interface SharedPillProps {
  children: ReactNode;
  className?: string;
  onRemove?: () => void;
  removeLabel?: string;
  title?: string;
}

const REMOVE_ANIMATION_MS = 320;

function joinClassNames(...parts: Array<string | undefined | false>): string {
  return parts.filter(Boolean).join(" ");
}

export function SharedPill({
  children,
  className,
  onRemove,
  removeLabel = "Remove",
  title,
}: SharedPillProps): JSX.Element {
  const pillRef = useRef<HTMLSpanElement>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameRef = useRef<number | null>(null);
  const didRemoveRef = useRef(false);
  const [lockedWidth, setLockedWidth] = useState<number | null>(null);
  const [removalPhase, setRemovalPhase] = useState<RemovalPhase>("idle");

  const finishRemove = useCallback(() => {
    if (didRemoveRef.current) return;
    didRemoveRef.current = true;
    onRemove?.();
  }, [onRemove]);

  useEffect(() => {
    if (removalPhase !== "locked") return undefined;

    frameRef.current = window.requestAnimationFrame(() => {
      setRemovalPhase("collapsing");
    });

    return () => {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [removalPhase]);

  useEffect(() => {
    if (removalPhase !== "collapsing") return undefined;

    timeoutRef.current = setTimeout(finishRemove, REMOVE_ANIMATION_MS);

    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [finishRemove, removalPhase]);

  const handleRemove = () => {
    if (!onRemove || removalPhase !== "idle") return;

    const width = pillRef.current?.getBoundingClientRect().width ?? 0;
    setLockedWidth(width);
    setRemovalPhase("locked");
  };

  const handleTransitionEnd = (event: TransitionEvent<HTMLSpanElement>) => {
    if (
      removalPhase === "collapsing"
      && event.target === event.currentTarget
      && event.propertyName === "width"
    ) {
      finishRemove();
    }
  };

  const style: CSSProperties | undefined =
    lockedWidth === null
      ? undefined
      : { width: removalPhase === "collapsing" ? 0 : lockedWidth };

  return (
    <span
      ref={pillRef}
      className={joinClassNames(
        "shared-pill",
        onRemove ? "shared-pill--removable" : undefined,
        removalPhase === "collapsing" ? "shared-pill--removing" : undefined,
        className
      )}
      onTransitionEnd={handleTransitionEnd}
      style={style}
      title={title}
    >
      <span className="shared-pill__content">{children}</span>
      {onRemove ? (
        <button
          type="button"
          className="shared-pill__remove"
          aria-label={removeLabel}
          onClick={handleRemove}
          disabled={removalPhase !== "idle"}
        >
          <CloseIcon width={12} height={12} />
        </button>
      ) : null}
    </span>
  );
}
