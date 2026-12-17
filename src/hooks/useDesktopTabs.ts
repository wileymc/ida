import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { NavSection } from "../components/layout/LeftNav";

interface DesktopTabPage {
  href: string;
  section: NavSection;
  title: string;
}

interface DesktopTab {
  id: string;
  history: (DesktopTabPage & { locationKey?: string })[];
  index: number;
}

interface TabRestore {
  target: string;
  status: "pending" | "complete" | "failed";
}

interface DesktopTabsState {
  workspace: string;
  tabs: DesktopTab[];
  activeTabId: string;
  observedHref: string;
  observedIndex: number;
  restore: TabRestore | null;
}

const initialTabId = "initial";

function getActiveTab(state: DesktopTabsState) {
  return state.tabs.find((tab) => tab.id === state.activeTabId)!;
}

function getCurrentPage(tab: DesktopTab) {
  return tab.history[tab.index];
}

function updateTab(state: DesktopTabsState, tab: DesktopTab): DesktopTabsState {
  return {
    ...state,
    tabs: state.tabs.map((current) => (current.id === tab.id ? tab : current)),
  };
}

export function useDesktopTabs({
  workspace,
  href,
  locationKey,
  historyIndex,
  locationReady,
  readResolvedLocation,
  section,
  title,
  navigate,
}: DesktopTabPage & {
  workspace: string | null;
  locationKey?: string;
  historyIndex: number;
  locationReady: boolean;
  readResolvedLocation: () => { href: string; state: { __TSR_key?: string } } | undefined;
  navigate: (href: string) => Promise<void>;
}) {
  const [state, setState] = useState<DesktopTabsState | null>(null);
  const latestState = useRef<DesktopTabsState | null>(null);
  const nextId = useRef(0);
  const commit = useCallback((next: DesktopTabsState) => {
    latestState.current = next;
    setState(next);
  }, []);
  const restore = state?.restore;

  useLayoutEffect(() => {
    if (!workspace || !locationReady) return;
    const resolved = readResolvedLocation();
    if (resolved?.href !== href || resolved.state.__TSR_key !== locationKey) return;

    const previous = latestState.current;
    const page = { href, section, title, locationKey };
    if (previous?.workspace !== workspace) {
      commit({
        workspace,
        tabs: [{ id: initialTabId, history: [page], index: 0 }],
        activeTabId: initialTabId,
        observedHref: href,
        observedIndex: historyIndex,
        restore: null,
      });
      return;
    }

    // An intermediate route can render while a newer tab request is in flight.
    // Wait for the current request, then read the router's committed location.
    if (previous.restore?.status === "pending") return;

    let active = getActiveTab(previous);
    if (previous.restore?.status === "failed") {
      const renderedTab = previous.tabs.find((tab) => getCurrentPage(tab).href === href);
      if (renderedTab) {
        active = renderedTab;
      } else {
        const renderedIndex = active.history.findIndex((entry) => entry.href === href);
        if (renderedIndex !== -1) active = { ...active, index: renderedIndex };
      }
    }
    const current = getCurrentPage(active);
    const locationChanged = href !== previous.observedHref;

    if (
      !previous.restore && !locationChanged && historyIndex === previous.observedIndex &&
      current.locationKey === locationKey && current.section === section && current.title === title
    ) return;

    // Browser Back/Forward revisits an entry with its original router key.
    // A new visit to the same URL has a fresh key and branches the tab history.
    const movedInHistory = !previous.restore && historyIndex !== previous.observedIndex;
    const revisitedIndex = movedInHistory && locationKey
      ? active.history.findIndex((entry) => entry.locationKey === locationKey)
      : -1;
    const addEntry = locationChanged && movedInHistory && revisitedIndex === -1;
    const index = revisitedIndex !== -1 ? revisitedIndex : active.index + Number(addEntry);
    const history = addEntry
      ? [...active.history.slice(0, active.index + 1), page]
      : active.history.map((entry, position) => position === index ? page : entry);

    commit({
      ...updateTab(previous, { ...active, history, index }),
      activeTabId: active.id,
      observedHref: href,
      observedIndex: historyIndex,
      restore: null,
    });
  }, [commit, workspace, href, locationKey, historyIndex, locationReady, readResolvedLocation, section, title, restore]);

  if (!state || !workspace || state.workspace !== workspace) return null;

  const active = getActiveTab(state);

  function moveTo(previous: DesktopTabsState, next: DesktopTabsState) {
    const to = getCurrentPage(getActiveTab(next));
    if (to.href === (previous.restore?.target ?? previous.observedHref)) {
      commit(next);
      return;
    }

    const request: TabRestore = { target: to.href, status: "pending" };
    commit({ ...next, restore: request });
    const settle = (status: "complete" | "failed") => {
      const latest = latestState.current;
      if (latest?.restore !== request) return;
      commit({ ...latest, restore: { ...request, status } });
    };
    void Promise.resolve().then(async () => {
      if (latestState.current?.restore !== request) return;
      try {
        await navigate(to.href);
        settle("complete");
      } catch {
        settle("failed");
      }
    });
  }

  return {
    tabs: state.tabs.map((tab) => ({ id: tab.id, ...getCurrentPage(tab) })),
    activeTabId: active.id,
    canGoBack: active.index > 0,
    canGoForward: active.index < active.history.length - 1,
    go(offset: -1 | 1) {
      const previous = latestState.current;
      if (previous?.workspace !== workspace) return;
      const active = getActiveTab(previous);
      const index = active.index + offset;
      if (!active.history[index]) return;
      moveTo(previous, updateTab(previous, { ...active, index }));
    },
    leaveSettings() {
      const previous = latestState.current;
      if (previous?.workspace !== workspace) return false;
      if (previous.restore?.status === "pending") return true;
      const active = getActiveTab(previous);
      for (let index = active.index - 1; index >= 0; index--) {
        if (active.history[index].section !== "settings") {
          moveTo(previous, updateTab(previous, { ...active, index }));
          return true;
        }
      }
      return false;
    },
    selectTab(id: string) {
      const previous = latestState.current;
      if (previous?.workspace !== workspace || id === previous.activeTabId) return;
      if (!previous.tabs.some((tab) => tab.id === id)) return;
      moveTo(previous, { ...previous, activeTabId: id });
    },
    newTab(initialPage?: DesktopTabPage) {
      const previous = latestState.current;
      if (previous?.workspace !== workspace) return;
      const page = initialPage ?? getCurrentPage(getActiveTab(previous));
      const id = String(++nextId.current);
      const tab: DesktopTab = { id, history: [page], index: 0 };
      moveTo(previous, { ...previous, tabs: [...previous.tabs, tab], activeTabId: id });
    },
    closeTab(id: string) {
      const previous = latestState.current;
      if (previous?.workspace !== workspace || previous.tabs.length === 1) return;
      const index = previous.tabs.findIndex((tab) => tab.id === id);
      if (index === -1) return;
      const tabs = previous.tabs.filter((tab) => tab.id !== id);
      const activeTabId = id === previous.activeTabId
        ? (tabs[index] ?? tabs[index - 1]).id
        : previous.activeTabId;
      moveTo(previous, { ...previous, tabs, activeTabId });
    },
  };
}
