import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";

// Isolate browser globals and React's DOM bindings from other UI tests.
if (process.env.IDA_FILE_DROPZONE_WORKER !== "1") {
  it("handles transcript file selection and drag/drop", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_FILE_DROPZONE_WORKER: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect(code).toBe(0);
  });
} else {
it("routes picker and dropped files through one handler and blocks drops while disabled", async () => {
  const dom = new Window();
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { FileDropzone } = await import("../src/components/FileDropzone");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const selected: File[][] = [];
  const onFiles = (files: File[]) => selected.push(files);
  const render = (disabled = false) => act(() => root.render(
    <FileDropzone accept=".txt" description="Transcript files" disabled={disabled} onFiles={onFiles} />,
  ));
  try {
    render();
    const input = host.querySelector("input")!;
    const button = host.querySelector("button")!;
    const file = new File(["Jane: Hello"], "call.txt", { type: "text/plain" });
    let pickerOpened = false;
    input.click = () => { pickerOpened = true; };
    act(() => button.click());
    expect(pickerOpened).toBe(true);
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    act(() => input.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event));
    expect(selected).toEqual([[file]]);
    expect(input.value).toBe("");

    const transfer = { types: ["Files"], files: [file, file], dropEffect: "none" };
    const drag = (name: string) => {
      const event = new dom.Event(name, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      act(() => button.dispatchEvent(event as unknown as Event));
      expect(event.defaultPrevented).toBe(true);
    };
    drag("dragover");
    expect(button.classList.contains("is-drag-active")).toBe(true);
    expect(transfer.dropEffect).toBe("copy");
    drag("drop");
    expect(selected[1]).toEqual([file, file]);
    expect(button.classList.contains("is-drag-active")).toBe(false);
    render(true);
    drag("drop");
    expect(selected.length).toBe(2);
    expect(input.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    dom.happyDOM.abort();
  }
});

}
