import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { PiSidebar } from "react-icons/pi";
import { SidebarToggle } from "./SidebarToggle";
import { useSidebarVisibility } from "./useSidebarVisibility";
import { WorkspaceFrame } from "./WorkspaceFrame";
import "./AppShell.css";

export function AppShell({ navigation, header, footer, actions, title, children, settings = false, sidebarStorageKey }: {
  navigation: ReactNode; header: ReactNode; footer: ReactNode; actions?: ReactNode; title: string;
  children: ReactNode; settings?: boolean; sidebarStorageKey?: string;
}) {
  const [mobile, setMobile] = useState(() => window.innerWidth <= 900);
  const [open, setOpen] = useState(false);
  const { visible, toggle } = useSidebarVisibility(sidebarStorageKey);
  const navigationId = useId();
  const mobileTrigger = useRef<HTMLButtonElement>(null);
  const navVisible = mobile ? open : visible;

  useEffect(() => {
    const resize = () => {
      const nextMobile = window.innerWidth <= 900;
      setMobile(nextMobile);
      if (!nextMobile) setOpen(false);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => { if (settings) setOpen(false); }, [settings]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || settings) return;
      if (event.key === "Escape" && mobile && open) {
        setOpen(false);
        requestAnimationFrame(() => mobileTrigger.current?.focus());
      }
      if (!mobile && !event.repeat && !event.altKey && !event.shiftKey && (event.metaKey || event.ctrlKey) && event.key === "\\") {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [mobile, open, settings, toggle]);

  return <div className={`new-layout webapp-mode new-layout--without-bottom-bar ${settings ? "new-layout--settings" : ""} ${mobile ? "mobile-layout" : !visible ? "left-nav-hidden" : ""} ${mobile && open ? "mobile-drawer-open" : ""}`}>
    {!settings && <nav id={navigationId} className="left-nav" aria-label="Main navigation"
      aria-hidden={!navVisible} {...(!navVisible ? { inert: "" } : {})}>
      <div className="left-nav-header"><div className="left-nav-header-main">{header}</div></div>
      <div className="left-nav-items" onClick={() => setOpen(false)}>{navigation}</div>
      <div className="left-nav-footer"><div className="left-nav-footer-row">{footer}</div></div>
    </nav>}
    {!settings && mobile && <button type="button" className="mobile-nav-backdrop" aria-label="Close navigation" disabled={!open} onClick={() => setOpen(false)} />}
    <div className="right-pane"><WorkspaceFrame borderless={settings}><div className="workspace-content-wrapper"><main className="workspace-content"><div className="workspace-page-view">
      {!settings && <header className="foundation-module-header">
        <div className="foundation-module-heading">
          {!mobile && <SidebarToggle expanded={visible} onClick={toggle} aria-controls={navigationId} />}
          <h1>{title}</h1>
        </div>
        {actions}
      </header>}
      {children}
    </div>{!settings && mobile && !open && <button ref={mobileTrigger} type="button" className="agent-chat-toggle-btn agent-chat-toggle-btn--menu"
      aria-label="Open menu" aria-expanded={open} aria-controls={navigationId} onClick={() => setOpen(true)}><PiSidebar size={18} aria-hidden="true" /></button>}
    </main></div></WorkspaceFrame></div>
  </div>;
}
