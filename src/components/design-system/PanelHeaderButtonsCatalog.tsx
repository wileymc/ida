import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  LuActivity as TranscriptIcon,
  LuCalendarDays as CalendarIcon,
  LuCheck,
  LuCircle as RecordIcon,
  LuClipboard as ClipboardIcon,
  LuEllipsisVertical as MoreVerticalIcon,
  LuFilter as FilterIcon,
  LuLayoutGrid,
  LuLink2 as LinkIcon,
  LuPencil as PencilIcon,
  LuPlus as PlusIcon,
  LuRows3,
  LuSearch as SearchIcon,
  LuSquare as StopIcon,
  LuTrash2 as TrashIcon,
} from "react-icons/lu";
import { HeaderActionButton } from "../HeaderActionButton";
import { HeaderActionGroup } from "../HeaderActionGroup";
import { HeaderActionRow } from "../HeaderActionRow";
import { ActionIconButton } from "../ActionIconButton";
import "./PanelHeaderButtonsCatalog.css";

type CatalogTheme = "ida" | "light";
type PlaygroundStyle = CSSProperties & Record<`--${string}`, string>;

const DEFAULTS = {
  height: 28,
  radius: 8,
  rowGap: 8,
  paddingX: 9,
  accent: "#587df9",
};

const codeExample = `<HeaderActionRow>
  <HeaderActionButton label="Search" icon={<SearchIcon />} />
  <HeaderActionGroup label="View">
    <HeaderActionButton label="Grid" icon={<LuLayoutGrid />} selected />
    <HeaderActionButton label="List" icon={<LuRows3 />} />
  </HeaderActionGroup>
  <HeaderActionButton
    label="New account"
    icon={<PlusIcon />}
    iconOnly={false}
    tone="primary"
  />
</HeaderActionRow>`;

export function PanelHeaderButtonsCatalog() {
  const [theme, setTheme] = useState<CatalogTheme>("ida");
  const [height, setHeight] = useState(DEFAULTS.height);
  const [radius, setRadius] = useState(DEFAULTS.radius);
  const [rowGap, setRowGap] = useState(DEFAULTS.rowGap);
  const [paddingX, setPaddingX] = useState(DEFAULTS.paddingX);
  const [accent, setAccent] = useState(DEFAULTS.accent);
  const [selectedView, setSelectedView] = useState<"grid" | "list">("grid");
  const [recording, setRecording] = useState(false);
  const [badgeCount, setBadgeCount] = useState(3);

  useEffect(() => {
    const previousTheme = document.documentElement.dataset.theme;
    const previousTitle = document.title;
    document.documentElement.dataset.theme = theme;
    document.title = "Action buttons · Ida design system";
    return () => {
      if (previousTheme) document.documentElement.dataset.theme = previousTheme;
      else delete document.documentElement.dataset.theme;
      document.title = previousTitle;
    };
  }, [theme]);

  const playgroundStyle = useMemo<PlaygroundStyle>(
    () => ({
      "--header-action-button-height": `${height}px`,
      "--header-action-primary-height": `${Math.max(20, height - 2)}px`,
      "--header-action-button-radius": `${radius}px`,
      "--header-action-primary-radius": `${Math.max(2, radius - 1)}px`,
      "--header-action-row-gap": `${rowGap}px`,
      "--header-action-button-padding-x": `${paddingX}px`,
      "--accent-color": accent,
    }),
    [accent, height, paddingX, radius, rowGap],
  );

  const reset = () => {
    setHeight(DEFAULTS.height);
    setRadius(DEFAULTS.radius);
    setRowGap(DEFAULTS.rowGap);
    setPaddingX(DEFAULTS.paddingX);
    setAccent(DEFAULTS.accent);
  };

  return (
    <main className="ds-catalog" style={playgroundStyle}>
      <header className="ds-catalog__topbar">
        <div className="ds-catalog__brand">
          <span className="ds-catalog__mark">I</span>
          <span>Ida design system</span>
          <span className="ds-catalog__crumb">/</span>
          <strong>Action buttons</strong>
        </div>
        <div className="ds-segmented" aria-label="Preview theme">
          <button
            className={theme === "ida" ? "is-active" : ""}
            onClick={() => setTheme("ida")}
          >
            Dark
          </button>
          <button
            className={theme === "light" ? "is-active" : ""}
            onClick={() => setTheme("light")}
          >
            Light
          </button>
        </div>
      </header>

      <div className="ds-catalog__layout">
        <aside className="ds-catalog__nav" aria-label="Design system sections">
          <p className="ds-eyebrow">Components</p>
          <a className="is-current" href="#overview">Action buttons</a>
          <span>More components soon</span>
        </aside>

        <article className="ds-catalog__content">
          <section className="ds-catalog__intro" id="overview">
            <p className="ds-eyebrow">Component family · Actions</p>
            <h1>Action buttons</h1>
            <p>
              Compact controls for panel headers, section utilities, and inline
              row actions. This page renders the production components, so
              component and CSS edits update here immediately during local
              development.
            </p>
          </section>

          <section className="ds-card ds-playground">
            <div className="ds-card__heading">
              <div>
                <p className="ds-eyebrow">Interactive playground</p>
                <h2>Header composition</h2>
              </div>
              <button className="ds-reset" onClick={reset}>Reset values</button>
            </div>

            <div className="ds-stage">
              <div className="ds-mock-panel">
                <div className="ds-mock-panel__header">
                  <div>
                    <span className="ds-mock-panel__kicker">Accounts</span>
                    <strong>Pipeline review</strong>
                  </div>
                  <HeaderActionRow>
                    <HeaderActionButton label="Search" icon={<SearchIcon />} />
                    <HeaderActionButton label="Filter" icon={<FilterIcon />} badge={badgeCount || undefined} />
                    <HeaderActionGroup label="Account view">
                      <HeaderActionButton
                        label="Grid view"
                        icon={<LuLayoutGrid />}
                        selected={selectedView === "grid"}
                        aria-pressed={selectedView === "grid"}
                        onClick={() => setSelectedView("grid")}
                      />
                      <HeaderActionButton
                        label="List view"
                        icon={<LuRows3 />}
                        selected={selectedView === "list"}
                        aria-pressed={selectedView === "list"}
                        onClick={() => setSelectedView("list")}
                      />
                    </HeaderActionGroup>
                    <HeaderActionButton
                      label="New account"
                      icon={<PlusIcon />}
                      iconOnly={false}
                      tone="primary"
                    />
                    <HeaderActionButton label="More actions" icon={<MoreVerticalIcon />} />
                  </HeaderActionRow>
                </div>
                <div className="ds-mock-panel__body">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            </div>

            <div className="ds-controls">
              <label>
                <span>Height <output>{height}px</output></span>
                <input type="range" min="22" max="38" value={height} onChange={(event) => setHeight(Number(event.target.value))} />
              </label>
              <label>
                <span>Radius <output>{radius}px</output></span>
                <input type="range" min="2" max="16" value={radius} onChange={(event) => setRadius(Number(event.target.value))} />
              </label>
              <label>
                <span>Row gap <output>{rowGap}px</output></span>
                <input type="range" min="0" max="20" value={rowGap} onChange={(event) => setRowGap(Number(event.target.value))} />
              </label>
              <label>
                <span>Label padding <output>{paddingX}px</output></span>
                <input type="range" min="4" max="18" value={paddingX} onChange={(event) => setPaddingX(Number(event.target.value))} />
              </label>
              <label className="ds-color-control">
                <span>Accent <output>{accent}</output></span>
                <input type="color" value={accent} onChange={(event) => setAccent(event.target.value)} />
              </label>
              <label>
                <span>Badge count <output>{badgeCount}</output></span>
                <input type="range" min="0" max="12" value={badgeCount} onChange={(event) => setBadgeCount(Number(event.target.value))} />
              </label>
            </div>
          </section>

          <section className="ds-card">
            <div className="ds-card__heading">
              <div>
                <p className="ds-eyebrow">Inventory</p>
                <h2>States & variants</h2>
              </div>
            </div>
            <div className="ds-variant-grid">
              <Variant label="Default"><HeaderActionButton label="Calendar" icon={<CalendarIcon />} tooltip={null} /></Variant>
              <Variant label="Ghost"><HeaderActionButton label="Edit" icon={<PencilIcon />} appearance="ghost" tooltip={null} /></Variant>
              <Variant label="Compact ghost"><HeaderActionButton label="Link" icon={<LinkIcon />} appearance="ghost" size="compact" tooltip={null} /></Variant>
              <Variant label="Ghost hover"><HeaderActionButton className="ds-force-hover" label="Link meeting" icon={<LinkIcon />} appearance="ghost" tooltip={null} /></Variant>
              <Variant label="Selected"><HeaderActionButton label="Notes" icon={<PencilIcon />} selected tooltip={null} /></Variant>
              <Variant label="Accent"><HeaderActionButton label="Transcript" icon={<TranscriptIcon />} tone="accent" tooltip={null} /></Variant>
              <Variant label="Success"><HeaderActionButton label="Copied" icon={<LuCheck />} tone="success" tooltip={null} /></Variant>
              <Variant label="Disabled"><HeaderActionButton label="Delete" icon={<TrashIcon />} disabled tooltip={null} /></Variant>
              <Variant label="Primary label"><HeaderActionButton label="Record" icon={<RecordIcon />} iconOnly={false} tone="primary" tooltip={null} /></Variant>
              <Variant label="Danger label"><HeaderActionButton label="Stop" icon={<StopIcon />} iconOnly={false} tone="danger" tooltip={null} /></Variant>
              <Variant label="Grouped">
                <HeaderActionGroup label="Panel views">
                  <HeaderActionButton label="Notes" icon={<PencilIcon />} selected tooltip={null} />
                  <HeaderActionButton label="Transcript" icon={<TranscriptIcon />} tooltip={null} />
                </HeaderActionGroup>
              </Variant>
              <Variant label="Live toggle">
                <HeaderActionButton
                  label={recording ? "Stop" : "Record"}
                  icon={recording ? <StopIcon /> : <RecordIcon />}
                  iconOnly={false}
                  tone={recording ? "danger" : "primary"}
                  onClick={() => setRecording((value) => !value)}
                  tooltip={null}
                />
              </Variant>
            </div>
          </section>

          <section className="ds-card">
            <div className="ds-card__heading">
              <div>
                <p className="ds-eyebrow">Inline utilities</p>
                <h2>Action icon buttons</h2>
              </div>
            </div>
            <div className="ds-variant-grid ds-variant-grid--icon-actions">
              <Variant label="Ghost"><ActionIconButton label="Edit" tooltip={null}><PencilIcon /></ActionIconButton></Variant>
              <Variant label="Surface"><ActionIconButton label="Copy" tooltip={null} appearance="surface"><ClipboardIcon /></ActionIconButton></Variant>
              <Variant label="Outline"><ActionIconButton label="Link" tooltip={null} appearance="outline"><LinkIcon /></ActionIconButton></Variant>
              <Variant label="Surface + border"><ActionIconButton label="Edit" tooltip={null} appearance="surface-outline"><PencilIcon /></ActionIconButton></Variant>
              <Variant label="Compact"><ActionIconButton label="Edit" tooltip={null} appearance="surface-outline" size="compact"><PencilIcon /></ActionIconButton></Variant>
              <Variant label="Accent"><ActionIconButton label="Add" tooltip={null} tone="accent"><PlusIcon /></ActionIconButton></Variant>
              <Variant label="Danger"><ActionIconButton label="Delete" tooltip={null} tone="danger"><TrashIcon /></ActionIconButton></Variant>
              <Variant label="Copied"><ActionIconButton label="Copied" tooltip={null} className="copied"><ClipboardIcon /></ActionIconButton></Variant>
              <Variant label="Disabled"><ActionIconButton label="Unavailable" tooltip={null} disabled><LinkIcon /></ActionIconButton></Variant>
            </div>
            <div className="ds-component-note">
              Choose ghost, surface, outline, or surface with border based on
              the needed emphasis. The default footprint is 24px with a 14px
              icon; compact row actions use a 20px footprint with a 12px icon.
            </div>
          </section>

          <div className="ds-two-column">
            <section className="ds-card">
              <div className="ds-card__heading">
                <div>
                  <p className="ds-eyebrow">CSS API</p>
                  <h2>Playground tokens</h2>
                </div>
              </div>
              <dl className="ds-token-list">
                <Token name="--header-action-button-height" value={`${height}px`} />
                <Token name="--header-action-button-radius" value={`${radius}px`} />
                <Token name="--header-action-row-gap" value={`${rowGap}px`} />
                <Token name="--header-action-button-padding-x" value={`${paddingX}px`} />
                <Token name="--accent-color" value={accent} swatch={accent} />
              </dl>
            </section>

            <section className="ds-card">
              <div className="ds-card__heading">
                <div>
                  <p className="ds-eyebrow">Usage</p>
                  <h2>Composition</h2>
                </div>
              </div>
              <pre className="ds-code"><code>{codeExample}</code></pre>
            </section>
          </div>

          <section className="ds-guidance">
            <strong>Use icon-only controls for familiar, repeated actions.</strong>
            <span>Use a visible label for a primary action, and group mutually related view or panel toggles.</span>
          </section>
        </article>
      </div>
    </main>
  );
}

function Variant({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ds-variant">
      <div className="ds-variant__preview">{children}</div>
      <span>{label}</span>
    </div>
  );
}

function Token({ name, value, swatch }: { name: string; value: string; swatch?: string }) {
  return (
    <div>
      <dt><code>{name}</code></dt>
      <dd>{swatch ? <i style={{ background: swatch }} /> : null}{value}</dd>
    </div>
  );
}
