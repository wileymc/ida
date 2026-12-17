import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";

// Keep browser globals and animation doubles isolated from other UI tests.
if (process.env.IDA_SECTION_DISCLOSURE_WORKER !== "1") {
  it("animates section content without clipping the header or losing drafts", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_SECTION_DISCLOSURE_WORKER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited,
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect(code).toBe(0);
  });
} else {
  const dom = new Window();
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { AccountSectionTrigger, useAccountSectionDisclosure } = await import(
    "../src/components/AccountSectionDisclosure"
  );
  const animations: {
    target: HTMLElement;
    cancelled: boolean;
    onfinish: (() => void) | null;
    cancel: () => void;
  }[] = [];
  let reducedMotion = false;
  Object.defineProperty(window, "matchMedia", {
    value: () => ({ matches: reducedMotion }),
  });
  Object.defineProperty(dom.HTMLElement.prototype, "animate", {
    value: function (this: HTMLElement) {
      const animation = {
        target: this,
        cancelled: false,
        onfinish: null as (() => void) | null,
        cancel() { this.cancelled = true; },
      };
      animations.push(animation);
      return animation;
    },
  });
  Object.defineProperty(dom.HTMLElement.prototype, "getBoundingClientRect", {
    value: function (this: HTMLElement) {
      return { height: this.hasAttribute("data-section-hidden") ? 0 : 200 };
    },
  });

  function Harness() {
    const disclosure = useAccountSectionDisclosure("People");
    return (
      <section {...disclosure.sectionProps} className="account-panel__section">
        <div className="account-panel__section-header">
          <h3>
            <AccountSectionTrigger disclosure={disclosure}>
              <span>People</span>
            </AccountSectionTrigger>
          </h3>
        </div>
        <div {...disclosure.bodyProps}>
          <div className="account-section-content">
            <input defaultValue="Unsaved person name" />
          </div>
        </div>
      </section>
    );
  }

  it("keeps the header outside the animation through collapse, reversal, and reduced motion", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<React.StrictMode><Harness /></React.StrictMode>));
      const header = container.querySelector(".account-panel__section-header")!;
      const body = container.querySelector<HTMLDivElement>(".account-section-body")!;
      const button = container.querySelector("h3 button")!;
      const input = container.querySelector("input")!;
      expect(animations).toHaveLength(0);
      expect(button.getAttribute("aria-controls")).toBe(body.id);

      await act(async () => button.querySelector("span")!.click());
      expect(animations[0].target).toBe(body);
      expect(body.contains(header)).toBe(false);
      expect(header.closest("[data-section-animating]")).toBeNull();
      expect(body.hasAttribute("data-section-hidden")).toBe(false);
      expect(body.inert).toBe(true);

      await act(async () => button.click());
      expect(animations[0].cancelled).toBe(true);
      expect(animations[1].target).toBe(body);
      await act(async () => animations[1].onfinish?.());
      expect(body.hasAttribute("data-section-animating")).toBe(false);
      expect(body.inert).toBe(false);

      await act(async () => button.click());
      await act(async () => animations[2].onfinish?.());
      expect(body.hasAttribute("data-section-hidden")).toBe(true);
      expect(header.closest("[data-section-hidden]")).toBeNull();

      reducedMotion = true;
      await act(async () => button.click());
      expect(animations).toHaveLength(3);
      expect(body.hasAttribute("data-section-hidden")).toBe(false);
      expect(container.querySelector("input")).toBe(input);
      expect(input.value).toBe("Unsaved person name");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      await dom.happyDOM.abort();
    }
  });
}
