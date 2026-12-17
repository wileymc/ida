import "./WorkspaceHeader.css";

export interface Breadcrumb {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onClick?: () => void;
}

interface WorkspaceHeaderProps {
  breadcrumbs: Breadcrumb[];
  title?: string;
  subtitle?: string;
  actions?: React.ReactNode;
}

export function WorkspaceHeader({
  breadcrumbs,
  title,
  subtitle,
  actions,
}: WorkspaceHeaderProps) {
  return (
    <header className="workspace-header">
      <div className="workspace-header-left">
        {/* Breadcrumbs */}
        <nav className="breadcrumbs" aria-label="Breadcrumb">
          {breadcrumbs.map((crumb, index) => (
            <div key={crumb.id} className="breadcrumb-item">
              {index > 0 && (
                <span className="breadcrumb-separator">
                  <ChevronRightIcon width={14} height={14} />
                </span>
              )}
              <button
                className={`breadcrumb-link ${
                  index === breadcrumbs.length - 1 ? "current" : ""
                }`}
                onClick={crumb.onClick}
                disabled={!crumb.onClick}
              >
                {crumb.icon && (
                  <span className="breadcrumb-icon">{crumb.icon}</span>
                )}
                <span className="breadcrumb-label">{crumb.label}</span>
              </button>
            </div>
          ))}
        </nav>

        {/* Title (optional, for detail views) */}
        {title && (
          <div className="workspace-title-section">
            <h1 className="workspace-title">{title}</h1>
            {subtitle && <p className="workspace-subtitle">{subtitle}</p>}
          </div>
        )}
      </div>

      {/* Actions */}
      {actions && <div className="workspace-header-actions">{actions}</div>}
    </header>
  );
}

// Chevron icon for breadcrumbs
function ChevronRightIcon({ width = 16, height = 16 }: { width?: number; height?: number }) {
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}
