import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PinnedImagePreview } from "../src/components/PinnedImagePreview";

it("finishes loading cached images even when the load event was missed", async () => {
  const dom = new Window();
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries({ window: dom, document: dom.document,
    ResizeObserver: dom.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperties(dom.HTMLImageElement.prototype, {
    complete: { configurable: true, get: () => true },
    naturalWidth: { configurable: true, get: () => 640 },
    naturalHeight: { configurable: true, get: () => 480 },
  });
  const container = document.createElement("div");
  document.body.append(container);
  document.addEventListener("load", (event) => event.stopImmediatePropagation(), true);
  const root = createRoot(container);
  let loaded = 0;
  let errors = 0;
  try {
    await act(async () => root.render(<PinnedImagePreview source="data:image/png;base64,cached"
      title="Pinned image" zoom={1} rotation={0} onLoaded={() => { loaded++; }} onError={() => { errors++; }} />));
    expect(loaded).toBe(1);
    expect(errors).toBe(0);
    expect(container.querySelector("img")!.style.opacity).toBe("1");
    expect(container.querySelector("img")!.style.width).toBe("640px");
  } finally {
    await act(async () => root.unmount());
    dom.happyDOM.abort();
    for (const key of ["window", "document", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
