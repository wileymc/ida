import { expect, it } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useDesktopTabs } from "../src/hooks/useDesktopTabs";

type TabOptions = Parameters<typeof useDesktopTabs>[0];
type Location = Omit<TabOptions, "navigate" | "readResolvedLocation">;

async function withTabs(run: (harness: {
  tabs: () => NonNullable<ReturnType<typeof useDesktopTabs>>;
  show: (location: Partial<Location>) => void;
  requests: { href: string; resolve: () => void; reject: (error: Error) => void }[];
}) => Promise<void>) {
  const dom = new Window();
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const requests: Parameters<typeof run>[0]["requests"] = [];
  let result: ReturnType<typeof useDesktopTabs> = null;

  function Harness(props: TabOptions) {
    result = useDesktopTabs(props);
    return null;
  }

  let location: Location = {
    workspace: "workspace-a", href: "/a", historyIndex: 0,
    locationReady: true, section: "sessions", title: "Meeting A",
  };
  const readResolvedLocation = () => location.locationReady
    ? { href: location.href, state: { __TSR_key: location.locationKey } }
    : undefined;
  function show(change: Partial<typeof location>) {
    location = { ...location, ...change };
    act(() => root.render(<Harness {...location} readResolvedLocation={readResolvedLocation} navigate={(href) => new Promise((resolve, reject) => {
      requests.push({ href, resolve, reject });
    })} />));
  }

  try {
    show({});
    await run({ tabs: () => result!, show, requests });
  } finally {
    act(() => root.unmount());
    dom.happyDOM.abort();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

it("keeps the newer tab intact when an older restore renders or finishes first", async () => {
  await withTabs(async ({ tabs, show, requests }) => {
    const first = tabs().activeTabId;
    act(() => tabs().newTab());
    show({ href: "/b", title: "Meeting B", historyIndex: 1 });
    const second = tabs().activeTabId;
    act(() => tabs().newTab());
    show({ href: "/c", title: "Meeting C", historyIndex: 2 });

    await act(async () => { tabs().selectTab(first); });
    await act(async () => { tabs().selectTab(second); });
    expect(requests.map(({ href }) => href)).toEqual(["/a", "/b"]);

    show({ href: "/a", title: "Meeting A" });
    await act(async () => { requests[0].resolve(); });
    expect(tabs().tabs.find(({ id }) => id === second)?.href).toBe("/b");

    show({ href: "/b-canonical", title: "Stale title", locationReady: false });
    await act(async () => { requests[1].resolve(); });
    expect(tabs().tabs.find(({ id }) => id === second)?.title).toBe("Meeting B");
    show({ title: "Meeting B renamed", locationReady: true });
    expect(tabs().activeTabId).toBe(second);
    expect(tabs().tabs.map(({ href, title }) => [href, title])).toEqual([
      ["/a", "Meeting A"], ["/b-canonical", "Meeting B renamed"], ["/c", "Meeting C"],
    ]);
    show({ workspace: null });
    show({ workspace: "workspace-a" });
    expect(tabs().tabs).toHaveLength(3);
    show({ workspace: "workspace-b", href: "/other", title: "Other workspace" });
    expect(tabs().tabs.map(({ href }) => href)).toEqual(["/other"]);
  });
});

it("returns to the exact page that opened Settings and preserves history if Back fails", async () => {
  await withTabs(async ({ tabs, show, requests }) => {
    show({ href: "/settings/profile", title: "Settings", section: "settings", historyIndex: 1 });
    show({ href: "/settings/appearance", title: "Appearance", historyIndex: 2 });

    await act(async () => { expect(tabs().leaveSettings()).toBe(true); });
    expect(requests[0].href).toBe("/a");
    await act(async () => { requests[0].reject(new Error("Navigation unavailable")); });
    expect(tabs().tabs[0].href).toBe("/settings/appearance");
    expect(tabs().canGoForward).toBe(false);

    await act(async () => { expect(tabs().leaveSettings()).toBe(true); });
    show({ href: "/a", title: "Meeting A", section: "sessions" });
    await act(async () => { requests[1].resolve(); });
    expect(tabs().tabs[0].href).toBe("/a");
    expect(tabs().canGoBack).toBe(false);
    expect(tabs().canGoForward).toBe(true);
  });
});

it("keeps tab history in step with the browser Back and Forward buttons", async () => {
  await withTabs(async ({ tabs, show }) => {
    show({ locationKey: "home" });
    show({ href: "/b", locationKey: "b", historyIndex: 1 });
    show({ href: "/c", locationKey: "c", historyIndex: 2 });
    show({ href: "/a", locationKey: "home", historyIndex: 0 });
    expect(tabs().canGoBack).toBe(false);
    expect(tabs().canGoForward).toBe(true);
    show({ href: "/b", locationKey: "b", historyIndex: 1 });
    expect(tabs().canGoBack).toBe(true);
    expect(tabs().canGoForward).toBe(true);
    show({ href: "/a", locationKey: "new-visit", historyIndex: 2 });
    expect(tabs().canGoBack).toBe(true);
    expect(tabs().canGoForward).toBe(false);
  });
});
