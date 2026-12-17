import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DesktopTabStrip } from "../src/components/layout/DesktopTabStrip";

it("reveals the selected tab within the strip after a resize or selection", () => {
  const dom = new Window();
  let resize: (() => void) | undefined;
  let width = 300;
  let ancestorScrolls = 0;
  const globals = {
    window: dom,
    document: dom.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() { resize = undefined; }
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);

  dom.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.getAttribute("role") === "tablist") return new dom.DOMRect(100, 0, width, 26);
    const list = this.parentElement!;
    const index = Array.from(list.children).indexOf(this);
    return new dom.DOMRect(100 + 100 * index - list.scrollLeft, 0, 100, 26);
  };
  dom.HTMLElement.prototype.scrollIntoView = () => { ancestorScrolls++; };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (activeTabId: string) => root.render(
    <DesktopTabStrip
      tabs={[{ id: "first", title: "First" }, { id: "last", title: "Last" }]}
      activeTabId={activeTabId}
      onSelectTab={render}
      onCloseTab={() => {}}
      onNewTab={() => {}}
      newTabShortcut="⌘T"
    />,
  );

  try {
    act(() => render("last"));
    const list = host.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(list.scrollLeft).toBe(0);

    width = 120.8;
    resize!();
    expect(list.scrollLeft).toBe(80);

    const active = list.querySelector('[aria-selected="true"]')!;
    act(() => {
      active.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(list.scrollLeft).toBe(0);
    expect(document.activeElement?.id).toBe("desktop-tab-first");
    expect(ancestorScrolls).toBe(0);
  } finally {
    act(() => root.unmount());
    dom.happyDOM.abort();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  expect(resize).toBeUndefined();
});
