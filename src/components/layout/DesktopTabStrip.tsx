import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { LuPlus, LuX } from "react-icons/lu";
import { ShortcutChip } from "../ShortcutChip";
import "./DesktopTabStrip.css";

export interface DesktopTabItem {
  id: string;
  title: string;
  icon?: ReactNode;
}

interface DesktopTabStripProps {
  tabs: readonly DesktopTabItem[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  newTabShortcut?: string;
}

export function DesktopTabStrip({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  newTabShortcut,
}: DesktopTabStripProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const focusActiveTab = useRef(false);
  const canCloseTab = tabs.length > 1;

  useLayoutEffect(() => {
    const list = listRef.current;
    const tab = activeTabRef.current;
    const item = tab?.parentElement;
    if (!list || !tab || !item) return;

    if (focusActiveTab.current) {
      tab.focus({ preventScroll: true });
      focusActiveTab.current = false;
    }

    const revealActiveTab = () => {
      const viewport = list.getBoundingClientRect();
      const bounds = item.getBoundingClientRect();
      // Scroll positions can round to whole CSS pixels. An edge within one
      // pixel is already visible enough to leave the scroll position alone.
      if (bounds.left < viewport.left - 1) {
        list.scrollLeft += Math.floor(bounds.left - viewport.left);
      } else if (bounds.right > viewport.right + 1) {
        list.scrollLeft += Math.ceil(bounds.right - viewport.right);
      }
    };

    revealActiveTab();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealActiveTab);
    observer.observe(list);
    observer.observe(item);
    return () => observer.disconnect();
  }, [activeTabId, tabs.length]);

  function closeTab(id: string) {
    focusActiveTab.current = true;
    onCloseTab(id);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    let nextIndex: number;
    switch (event.key) {
      case "ArrowLeft":
        nextIndex = (index + tabs.length - 1) % tabs.length;
        break;
      case "ArrowRight":
        nextIndex = (index + 1) % tabs.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabs.length - 1;
        break;
      case "Delete":
        if (canCloseTab) {
          event.preventDefault();
          closeTab(tabs[index].id);
        }
        return;
      default:
        return;
    }

    event.preventDefault();
    const nextId = tabs[nextIndex].id;
    if (nextId !== activeTabId) {
      focusActiveTab.current = true;
      onSelectTab(nextId);
    }
  }

  const newTabButton = (
    <button
      type="button"
      className="desktop-tab-strip__new"
      aria-label="New tab"
      title={newTabShortcut ? undefined : "New tab"}
      onClick={() => {
        focusActiveTab.current = true;
        onNewTab();
      }}
    >
      <LuPlus aria-hidden="true" />
    </button>
  );

  return (
    <div className="desktop-tab-strip">
      <div ref={listRef} className="desktop-tab-strip__list" role="tablist" aria-label="Workspace tabs">
        {tabs.map((tab, index) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              className="desktop-tab-strip__item"
              data-active={active}
              role="presentation"
            >
              <button
                id={`desktop-tab-${tab.id}`}
                type="button"
                className="desktop-tab-strip__tab"
                role="tab"
                aria-selected={active}
                aria-controls={active ? "desktop-tab-content" : undefined}
                aria-keyshortcuts={canCloseTab ? "Delete" : undefined}
                tabIndex={active ? 0 : -1}
                title={tab.title}
                ref={active ? activeTabRef : undefined}
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {tab.icon && (
                  <span className="desktop-tab-strip__icon" aria-hidden="true">{tab.icon}</span>
                )}
                <span className="desktop-tab-strip__label">{tab.title}</span>
              </button>
              {canCloseTab && (
                <button
                  type="button"
                  className="desktop-tab-strip__close"
                  tabIndex={-1}
                  aria-label={`Close ${tab.title} tab`}
                  title="Close tab"
                  onClick={() => closeTab(tab.id)}
                >
                  <LuX aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {newTabShortcut ? (
        <ShortcutChip label="New tab" shortcut={newTabShortcut} position="bottom">
          {newTabButton}
        </ShortcutChip>
      ) : newTabButton}
    </div>
  );
}
