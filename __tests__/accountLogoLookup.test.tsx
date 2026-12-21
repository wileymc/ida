import { expect, it, mock } from "bun:test";

if (!process.env.IDA_LOGO_TEST) {
  it("isolates logo cache entries and respects the device preference", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_LOGO_TEST: "1", VITE_ENABLE_REMOTE_FAVICONS: "false" },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    expect(code, out + err).toBe(0);
  });
} else {
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom, document: dom.document, Event: dom.Event,
    navigator: dom.navigator, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const calls: Array<{ domain: string; size: number; allowRemote: boolean }> = [];
  const cached = "data:image/png;base64,Y2FjaGVk";
  const downloaded = "data:image/png;base64,bmV3";
  mock.module("../src/lib/platform", () => ({
    isDesktop: () => true,
    invoke: async (_cmd: string, args: typeof calls[number]) => {
      calls.push(args);
      if (args.domain === "example.org" && args.size === 64) return cached;
      return args.allowRemote ? downloaded : null;
    },
  }));
  const { getFaviconCacheKey, fetchAndCacheLogoDataUrl } = await import("../src/utils/logoCache");
  const { setRemoteFaviconsEnabled } = await import("../src/lib/faviconPreferences");
  const { AccountFaviconImage } = await import("../src/components/AccountFaviconImage");

  it("keeps browser requests same-origin and excludes credentials, paths and local hosts", async () => {
    const url = getFaviconCacheKey("https://Example.org:443/path?private=1", 64)!;
    expect(url).toBe("/api/proxy/favicon?domain=example.org&sz=64");
    for (const domain of ["user:pass@example.org", "localhost", "192.168.1.1", "host.local"]) {
      expect(getFaviconCacheKey(domain)).toBeNull();
    }
    const fetchSpy = mock(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    expect(await fetchAndCacheLogoDataUrl(url)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    setRemoteFaviconsEnabled(true);
    await fetchAndCacheLogoDataUrl(url);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    setRemoteFaviconsEnabled(false);
  });

  it("displays native cache hits offline without reusing a logo across domains or sizes", async () => {
    Object.assign(dom, { __TAURI_INTERNALS__: {} });
    const container = document.createElement("div");
    const root = createRoot(container);
    const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
    try {
      await act(async () => root.render(<>
        <AccountFaviconImage domain="https://Example.org?private=1" requestSize={64} />
        <AccountFaviconImage domain="example.com" requestSize={64} />
        <AccountFaviconImage domain="example.org" requestSize={32} />
      </>));
      await flush();
      expect(calls).toHaveLength(3);
      expect(calls.every(call => !call.allowRemote)).toBe(true);
      expect(container.querySelectorAll("img")).toHaveLength(1);
      expect(container.querySelector("img")?.src).toBe(cached);
      await act(async () => setRemoteFaviconsEnabled(true));
      await flush();
      expect(calls.filter(call => call.allowRemote)).toHaveLength(2);
      expect([...container.querySelectorAll("img")].map(img => img.src)).toEqual([cached, downloaded, downloaded]);
      await act(async () => setRemoteFaviconsEnabled(false));
      expect(container.querySelectorAll("img")).toHaveLength(3);
    } finally {
      await act(async () => root.unmount());
    }
  });
}
