import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

type SeparatorPosition = { left: number; top: number };

export function AccountMetadataBar({ children }: { children: ReactNode }) {
  const barRef = useRef<HTMLDivElement>(null);
  const [separators, setSeparators] = useState<SeparatorPosition[]>([]);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;

    const measure = () => {
      const bounds = bar.getBoundingClientRect();
      const items = Array.from(bar.children)
        .filter((child) => !child.hasAttribute("data-metadata-separators"))
        .map((child) => child.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0);
      const next: SeparatorPosition[] = [];

      // Flex items are center-aligned. Only place dots in gaps within a row.
      for (let index = 1; index < items.length; index += 1) {
        const previous = items[index - 1];
        const current = items[index];
        const center = current.top + current.height / 2;
        const previousCenter = previous.top + previous.height / 2;
        if (Math.abs(center - previousCenter) < 1 && current.left > previous.right) {
          next.push({
            left: (previous.right + current.left) / 2 - bounds.left,
            top: center - bounds.top,
          });
        }
      }

      setSeparators((previous) =>
        previous.length === next.length && previous.every((position, index) =>
          position.left === next[index].left && position.top === next[index].top,
        ) ? previous : next,
      );
    };

    const resizeObserver = new ResizeObserver(measure);
    const observeItems = () => {
      resizeObserver.disconnect();
      resizeObserver.observe(bar);
      for (const child of Array.from(bar.children)) {
        if (!child.hasAttribute("data-metadata-separators")) resizeObserver.observe(child);
      }
      measure();
    };
    const mutationObserver = new MutationObserver(observeItems);
    mutationObserver.observe(bar, { childList: true, subtree: true, characterData: true });
    observeItems();

    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [children]);

  return (
    <div ref={barRef} className="account-panel__meta">
      {children}
      <span className="account-panel__meta-separators" data-metadata-separators aria-hidden="true">
        {separators.map((position, index) => <span key={index} style={position}>•</span>)}
      </span>
    </div>
  );
}
