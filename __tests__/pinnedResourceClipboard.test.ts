import { expect, it } from "bun:test";
import { writeClipboardText } from "../src/lib/platform";
import { resolvePinnedFileUrl } from "../src/utils/pinnedFileUrl";

it("starts a browser clipboard write before the private URL has resolved", async () => {
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  let written: Record<string, Promise<Blob>> | undefined;
  let resolve!: (url: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: {
      write: async (items: { data: Record<string, Promise<Blob>> }[]) => {
        written = items[0].data;
        await written["text/plain"];
      },
      writeText: () => { throw new Error("Should preserve the click gesture with ClipboardItem"); },
    } } });
    Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: class {
      constructor(public data: Record<string, Promise<Blob>>) {}
    } });
    const copying = writeClipboardText(pending);
    expect(written).toBeDefined();
    resolve("https://files.example/fresh-signature");
    await copying;
    expect(await (await written!["text/plain"]).text()).toBe("https://files.example/fresh-signature");
  } finally {
    for (const key of ["window", "navigator", "ClipboardItem"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

it("refreshes both private image and pinned file URLs", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const requests: { command: string; args: unknown }[] = [];
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => null }, __TAURI_INTERNALS__: {
      invoke: async (command: string, args: unknown) => {
        requests.push({ command, args });
        return "https://files.example/fresh";
      },
    } } });
    for (const directory of ["images", "files"]) {
      const url = `https://files.example/workspace/vault%20id/${directory}/photo.png?expired`;
      expect(await resolvePinnedFileUrl(url)).toBe("https://files.example/fresh");
      expect(requests.at(-1)).toEqual({ command: "resolve_note_image", args: { vaultId: "vault id", vault_id: "vault id", url } });
    }
    const publicUrl = "https://example.com/photo.png";
    expect(await resolvePinnedFileUrl(publicUrl)).toBe(publicUrl);
    expect(requests).toHaveLength(2);
    await writeClipboardText(Promise.resolve("copied file URL"));
    expect(requests.at(-1)).toEqual({ command: "plugin:clipboard-manager|write_text", args: { text: "copied file URL" } });
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
