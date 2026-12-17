import { useLayoutEffect, useRef, useState } from "react";

export function shouldShowHeaderActionLabels(
  width: number,
  minimumWidth: number,
): boolean {
  return width > minimumWidth;
}

export function useResponsiveHeaderActionLabels<T extends HTMLElement>(
  minimumWidth: number,
) {
  const headerRef = useRef<T>(null);
  const [showTextLabels, setShowTextLabels] = useState(false);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;

    const update = (width: number) => {
      setShowTextLabels(shouldShowHeaderActionLabels(width, minimumWidth));
    };

    update(header.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(([entry]) => {
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, [minimumWidth]);

  return { headerRef, showTextLabels };
}
