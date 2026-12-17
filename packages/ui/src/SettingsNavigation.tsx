import type { ReactNode } from "react";
export function SettingsNavigation<T extends string>({ sections, activeSection, onSectionChange, onBack }: { sections: readonly {id:T;label:string;icon:ReactNode}[];activeSection:T;onSectionChange:(id:T)=>void;onBack:()=>void }) { return (
      <aside className="left-nav settings-left-nav">
        <div className="settings-left-nav-title">
          <button
            className="settings-title-row"
            onClick={onBack}
            aria-label="Back to app"
          >
            <span className="settings-back-item" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
            </span>
            <span className="settings-title-label" aria-hidden="true">
              <span className="settings-title-label-default">Settings</span>
              <span className="settings-title-label-hover">Back to app</span>
            </span>
          </button>
          <div className="settings-nav-divider" />
        </div>

        <div className="left-nav-items">
          {sections.map((section) => (
            <button
              key={section.id}
              className={`nav-item ${
                activeSection === section.id ? "active" : ""
              }`}
              onClick={() => onSectionChange(section.id)}
            >
              <span className="nav-item-icon">{section.icon}</span>
              <span className="nav-item-label">{section.label}</span>
            </button>
          ))}
        </div>
      </aside>
); }
