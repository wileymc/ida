import type { JSX, ReactNode } from "react";

interface SettingsGroupProps {
  heading: string;
  description?: string;
  children: ReactNode;
  className?: string;
  noContainer?: boolean;
  headerExtra?: ReactNode;
}

interface SettingsRowProps {
  title?: string;
  description?: string;
  children: ReactNode;
  className?: string;
  controlsClassName?: string;
}

function joinClassNames(...parts: Array<string | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function SettingsGroup({
  heading,
  description,
  children,
  className,
  noContainer = false,
  headerExtra,
}: SettingsGroupProps): JSX.Element {
  return (
    <section className={joinClassNames("settings-standard-group", className)}>
      <header className="settings-standard-group-header">
        <div className="settings-standard-group-heading-row">
          <h2 className="settings-standard-group-heading">{heading}</h2>
          {headerExtra ?? null}
        </div>
        {description ? <p className="settings-standard-group-description">{description}</p> : null}
      </header>
      <div
        className={joinClassNames(
          "settings-standard-list",
          noContainer ? "settings-standard-list--plain" : undefined
        )}
      >
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  title,
  description,
  children,
  className,
  controlsClassName,
}: SettingsRowProps): JSX.Element {
  const normalizedTitle = title?.trim();
  const hasTitle = Boolean(normalizedTitle);
  const hasDescription = Boolean(description);
  const hasMeta = hasTitle || hasDescription;

  return (
    <div
      className={joinClassNames(
        "settings-standard-row",
        hasMeta ? undefined : "settings-standard-row--no-meta",
        hasDescription ? undefined : "settings-standard-row--no-description",
        className
      )}
    >
      {hasMeta ? (
        <div className="settings-standard-row-meta">
          {hasTitle ? <h3 className="settings-standard-row-title">{normalizedTitle}</h3> : null}
          {hasDescription ? <p className="settings-standard-row-description">{description}</p> : null}
        </div>
      ) : null}
      <div className={joinClassNames("settings-standard-row-controls", controlsClassName)}>
        {children}
      </div>
    </div>
  );
}
