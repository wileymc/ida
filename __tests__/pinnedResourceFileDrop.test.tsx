import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PinnedResourceFileDropZone } from "../src/components/PinnedResourceFileDropZone";
import { installFileDropNavigationGuard } from "../src/utils/fileDrop";

it("selects dropped PNGs without native navigation and ignores drops while uploading", async () => {
  const dom = new Window();
  const previous = { window: globalThis.window, document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const removeGuard = installFileDropNavigationGuard(dom as unknown as Window);
  const png = new dom.File(["png data"], "screenshot.png", { type: "image/png" });
  const selected: File[] = [];
  const render = async (disabled: boolean) => {
    await act(async () => root.render(
      <PinnedResourceFileDropZone disabled={disabled} onFile={(file) => selected.push(file)}>
        <span>Select or drop a file</span>
      </PinnedResourceFileDropZone>,
    ));
  };
  const dragEvent = (type: string, files = true) => {
    const event = new dom.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: {
      types: files ? ["Files"] : ["text/plain"], files: files ? [png] : [], dropEffect: "none",
    } });
    return event;
  };
  try {
    await render(false);
    const label = container.querySelector("label")!;
    const over = dragEvent("dragover");
    await act(async () => { label.querySelector("span")!.dispatchEvent(over as any); });
    expect(over.defaultPrevented).toBe(true);
    expect(label.classList.contains("is-dragging")).toBe(true);
    const drop = dragEvent("drop");
    await act(async () => { label.querySelector("span")!.dispatchEvent(drop as any); });
    expect(drop.defaultPrevented).toBe(true);
    expect(selected).toEqual([png]);
    expect(label.classList.contains("is-dragging")).toBe(false);

    await render(true);
    const busyDrop = dragEvent("drop");
    await act(async () => { label.dispatchEvent(busyDrop as any); });
    expect(busyDrop.defaultPrevented).toBe(true);
    expect(selected).toEqual([png]);

    // A missed drop outside the picker must not replace the entire application.
    for (const type of ["dragover", "drop"]) {
      const outside = dragEvent(type);
      document.body.dispatchEvent(outside as any);
      expect(outside.defaultPrevented).toBe(true);
      const text = dragEvent(type, false);
      document.body.dispatchEvent(text as any);
      expect(text.defaultPrevented).toBe(false);
    }
    removeGuard();
    const unguarded = dragEvent("drop");
    document.body.dispatchEvent(unguarded as any);
    expect(unguarded.defaultPrevented).toBe(false);
  } finally {
    removeGuard();
    await act(async () => root.unmount());
    dom.happyDOM.abort();
    Object.assign(globalThis, previous);
  }
});
