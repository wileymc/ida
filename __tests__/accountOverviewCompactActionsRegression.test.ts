import { describe, expect, it } from "bun:test";

const actionButtonSrc = await Bun.file(
  "src/components/ActionIconButton.tsx",
).text();
const actionButtonCss = await Bun.file(
  "src/components/ActionIconButton.css",
).text();
const accountOverviewSrc = await Bun.file(
  "src/components/AccountOverview.tsx",
).text();
const accountActivitySrc = await Bun.file(
  "src/components/AccountActivitySection.tsx",
).text();
const accountTasksSrc = await Bun.file(
  "src/components/tasks/AccountTasksSection.tsx",
).text();
const accountOverviewCss = await Bun.file(
  "src/components/AccountOverview.css",
).text();
const accountTasksCss = await Bun.file(
  "src/components/tasks/AccountTasksSection.css",
).text();
const buttonCatalogSrc = await Bun.file(
  "src/components/design-system/PanelHeaderButtonsCatalog.tsx",
).text();

describe("compact account overview hover actions", () => {
  it("provides a compact shared icon-button size", () => {
    expect(actionButtonSrc).toContain(
      'type ActionIconButtonSize = "default" | "compact"',
    );
    expect(actionButtonSrc).toContain("size = \"default\"");
    expect(actionButtonSrc).toContain("action-icon-button--${size}");
    expect(actionButtonCss).toContain(".action-icon-button--compact {");
    expect(actionButtonCss).toContain("width: 20px");
    expect(actionButtonCss).toContain("height: 20px");
    expect(actionButtonCss).toContain(
      ".action-icon-button--compact:active:not(:disabled) {\n  transform: none;",
    );
    expect(actionButtonCss).toContain(
      ".action-icon-button--compact.action-icon-button--surface-outline {\n  border-width: 1px;",
    );
    expect(buttonCatalogSrc).toContain(
      '<ActionIconButton label="Edit" tooltip={null} appearance="surface-outline" size="compact">',
    );
  });

  it("uses compact actions for comments, people, pinned resources, and tasks", () => {
    const hoverActionClasses = accountOverviewSrc.match(
      /className="action-icon-button[^\"]*action-icon-button--compact[^\"]*"/g,
    );
    const taskActionsStart = accountTasksSrc.indexOf(
      '<div className="account-tasks__row-actions">',
    );
    const taskActionsEnd = accountTasksSrc.indexOf("</div>", taskActionsStart);
    const taskActions = accountTasksSrc.slice(taskActionsStart, taskActionsEnd);

    const sharedCompactActions = accountOverviewSrc.match(/size="compact"/g) ?? [];
    expect((hoverActionClasses?.length ?? 0) + sharedCompactActions.length).toBeGreaterThanOrEqual(5);
    for (const label of ["Reply", "Edit", "Delete"]) {
      expect(accountActivitySrc).toMatch(new RegExp(
        `<ActionIconButton\\s+label="${label}"\\s+appearance="ghost"[^>]*size="compact"`,
      ));
    }
    expect(taskActions.match(/size="compact"/g)).toHaveLength(2);
    expect(taskActions.match(/appearance="ghost"/g)).toHaveLength(2);
    expect(accountOverviewSrc).toContain(
      'className="action-icon-button action-icon-button--ghost action-icon-button--compact"',
    );
    expect(accountOverviewSrc).toContain(
      'className="account-session__actions"',
    );
    expect(accountOverviewSrc).toContain(
      'tooltipPosition="bottom"\n                                  appearance="ghost"\n                                  size="compact"',
    );
  });

  it("keeps pinned-resource and task action rails out of row layout", () => {
    expect(accountOverviewSrc).toContain(
      'resource.url ? "pinned-resource-item--with-url-actions" : ""',
    );
    expect(accountOverviewCss).toContain(
      ".pinned-resource-item--with-url-actions {\n  padding-right: 5.5rem;",
    );
    expect(accountOverviewCss).toContain(
      ".pinned-resource-item__actions {\n  position: absolute;",
    );
    expect(accountOverviewCss).toContain(
      ".pinned-resource-item__actions {\n  position: absolute;\n  top: 50%;\n  right: 0.5rem;\n  transform: translateY(-50%);",
    );
    expect(accountOverviewCss).toContain("transition: none");
    expect(accountTasksCss).toContain(
      "padding: 0.375rem 3.875rem 0.375rem 0.5rem;",
    );
    expect(accountTasksCss).toContain(
      ".account-tasks__row-actions {\n  position: absolute;",
    );
    expect(accountTasksCss).toContain("top: 50%;");
    expect(accountTasksCss).toContain("transform: translateY(-50%);");
    expect(accountTasksCss).toContain(
      ".account-tasks__row-actions > .tooltip-trigger {\n  flex: 0 0 20px;",
    );
    expect(accountOverviewCss).toContain(
      ".account-session__actions {\n  position: absolute;",
    );
    expect(accountOverviewCss).toContain(
      ".account-session__actions > .tooltip-trigger {\n  flex: 0 0 20px;",
    );
    expect(accountOverviewCss).toContain("right: 0.5rem;");
    expect(accountOverviewCss).toContain("gap: 6px;");
    expect(accountOverviewSrc).not.toContain("account-session__arrow");
  });
});
