import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { LuChevronDown } from "react-icons/lu";
import "./AccountSectionDisclosure.css";

export function AccountSectionTrigger({
  disclosure,
  children,
}: {
  disclosure: ReturnType<typeof useAccountSectionDisclosure>;
  children: ReactNode;
}) {
  return (
    <button {...disclosure.triggerProps}>
      {children}
      {disclosure.chevron}
    </button>
  );
}

/** Keep section contents mounted so closing a section preserves its drafts. */
export function useAccountSectionDisclosure(label: string) {
  const id = useId();
  const [collapsed, setCollapsed] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const previousCollapsed = useRef(collapsed);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (previousCollapsed.current === collapsed) return;
    previousCollapsed.current = collapsed;

    // Read the current animated height before cancelling, so quick toggles
    // reverse smoothly from wherever the section has reached.
    const fromHeight = body.getBoundingClientRect().height;
    animationRef.current?.cancel();
    animationRef.current = null;
    body.removeAttribute("data-section-hidden");
    body.inert = collapsed;
    const toHeight = collapsed ? 0 : body.getBoundingClientRect().height;

    const finish = () => {
      body.toggleAttribute("data-section-hidden", collapsed);
      body.removeAttribute("data-section-animating");
    };

    if (
      typeof body.animate !== "function" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      finish();
      return;
    }

    body.setAttribute("data-section-animating", "");
    const animation = body.animate(
      [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
      { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
    );
    animationRef.current = animation;
    animation.onfinish = () => {
      if (animationRef.current !== animation) return;
      finish();
      animation.cancel();
      animationRef.current = null;
    };
  }, [collapsed]);

  useLayoutEffect(() => () => animationRef.current?.cancel(), []);

  return {
    sectionProps: {
      id,
      "data-section-collapsed": collapsed,
    },
    bodyProps: {
      ref: (node: HTMLDivElement | null) => {
        bodyRef.current = node;
      },
      id: `${id}-content`,
      className: "account-section-body",
      "aria-hidden": collapsed,
    },
    triggerProps: {
      type: "button" as const,
      className: "account-section-disclosure",
      "aria-label": `${collapsed ? "Expand" : "Collapse"} ${label}`,
      "aria-expanded": !collapsed,
      "aria-controls": `${id}-content`,
      onClick: () => setCollapsed((value) => !value),
    },
    chevron: (
      <LuChevronDown
        className="account-section-disclosure__chevron"
        strokeWidth={1.5}
        aria-hidden="true"
      />
    ),
  };
}
