import type { ReactNode } from "react";
export function NavigationItem({ id, label, icon, badge, active, onClick }: { id: string; label: string; icon: ReactNode; badge?: ReactNode; active: boolean; onClick: () => void }) {
  return <button className={`nav-item ${active ? "active" : ""}`} onClick={onClick} data-nav-id={id} aria-current={active ? "page" : undefined}>
    <span className="nav-item-icon">{icon}</span><span className="nav-item-label">{label}</span>{badge ? <span className="nav-item-badge">{badge}</span> : null}
  </button>;
}
