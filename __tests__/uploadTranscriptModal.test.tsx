import { afterAll, describe, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Session } from "../src/types";

// Isolate the platform mock and DOM globals from the rest of the Bun suite.
if (process.env.IDA_TRANSCRIPT_UI_TEST_WORKER !== "1") {
  it("handles transcript paste, file upload, and save errors", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_TRANSCRIPT_UI_TEST_WORKER: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect(code).toBe(0);
  });
} else {
  const dom = new Window();
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  let failImport = false;
  const calls: unknown[] = [];
  mock.module("../src/lib/platform", () => ({
    invoke: async (command: string, args: unknown) => {
      calls.push({ command, args });
      if (failImport) throw new Error("Storage unavailable");
      return 2;
    },
  }));
  const { UploadTranscriptModal } = await import("../src/components/modals/UploadTranscriptModal");
  afterAll(() => {
    mock.restore();
    Object.assign(globalThis, { window: oldWindow, document: oldDocument, IS_REACT_ACT_ENVIRONMENT: false });
    dom.happyDOM.abort();
  });

  async function mount() {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let closed = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}>
        <UploadTranscriptModal session={{ id: "meeting-123", title: "Customer sync" } as Session}
          onClose={() => { closed = true; }} />
      </QueryClientProvider>);
    });
    return { get closed() { return closed; }, async cleanup() {
      await act(async () => root.unmount()); container.remove(); client.clear();
    } };
  }
  async function paste(value: string) {
    const textarea = document.querySelector("textarea")!;
    // Native setter exercises React's input event handling.
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    await act(async () => textarea.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event));
  }
  async function submit() {
    await act(async () => document.querySelector("form")!.dispatchEvent(
      new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
    ));
  }

  describe("upload transcript modal", () => {
    it("previews pasted turns and saves them to the selected meeting", async () => {
      failImport = false; calls.length = 0;
      const modal = await mount();
      try {
        expect((document.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
        await paste("Jane: Send the proposal.\nAlex: Friday works.");
        expect(document.querySelector(".transcript-import__preview")?.textContent).toContain("2 turns");
        await submit();
        expect(calls).toEqual([{ command: "import_session_transcript", args: {
          sessionId: "meeting-123", turns: [
            { speaker: "Jane", content: "Send the proposal." },
            { speaker: "Alex", content: "Friday works." },
          ],
        } }]);
        expect(modal.closed).toBe(true);
      } finally { await modal.cleanup(); }
    });
    it("previews an uploaded transcript file", async () => {
      failImport = false;
      const modal = await mount();
      try {
        const input = document.querySelector('input[type="file"]')!;
        Object.defineProperty(input, "files", { value: [{ name: "gong.txt", size: 15,
          text: async () => "Jane: Uploaded text.",
        }] });
        await act(async () => input.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event));
        expect(document.querySelector("textarea")?.value).toBe("Jane: Uploaded text.");
        expect(document.querySelector(".transcript-import__preview")?.textContent).toContain("Uploaded text.");
      } finally { await modal.cleanup(); }
    });
    it("keeps the transcript available after a save failure", async () => {
      failImport = true;
      const modal = await mount();
      try {
        await paste("Jane: Keep this text.");
        await submit();
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("Storage unavailable");
        expect(document.querySelector("textarea")?.value).toBe("Jane: Keep this text.");
        expect(modal.closed).toBe(false);
      } finally { await modal.cleanup(); }
    });
  });

}
