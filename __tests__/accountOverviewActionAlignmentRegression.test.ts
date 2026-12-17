import { describe, expect, it } from "bun:test";

const accountCardsCss = await Bun.file(
  "src/components/AccountCardsView.css",
).text();

describe("account overview row action alignment", () => {
  it("keeps card action and assignee sizing aligned while allowing the full stack", () => {
    expect(accountCardsCss).toContain("--account-overview-action-size: 24px;");
    expect(accountCardsCss).toContain("--account-overview-action-radius: 6px;");
    expect(accountCardsCss).toMatch(
      /\.account-row__assignees \.task-assignee-picker__row-button \{[\s\S]*?width: auto;[\s\S]*?height: var\(--account-overview-action-size\);[\s\S]*?min-width: var\(--account-overview-action-size\);[\s\S]*?padding: 0 2px;[\s\S]*?border-radius: var\(--account-overview-action-radius\);/,
    );
    expect(accountCardsCss).toMatch(
      /\.account-card__action \{[\s\S]*?width: var\(--account-overview-action-size\);[\s\S]*?height: var\(--account-overview-action-size\);[\s\S]*?padding: 0;[\s\S]*?border-radius: var\(--account-overview-action-radius\);/,
    );
  });

  it("centers the empty-assignee glyph inside the shared box", () => {
    expect(accountCardsCss).toMatch(
      /\.task-assignee-picker__avatar--empty\s+svg \{\s*width: 16px;\s*height: 16px;/,
    );
  });

  it("keeps stacked photos, initials, and artwork inside the shared assignee frame", async () => {
    const pickerCss = await Bun.file("packages/ui/src/TaskAssigneePicker.css").text();
    expect(pickerCss).toMatch(
      /\.task-assignee-picker__avatar--stacked > :is\(img, span, svg\) \{\s*box-sizing: border-box;\s*max-width: 100%;\s*max-height: 100%;/,
    );
  });

  it("only shows the assignee control surface on hover, focus, or open", () => {
    expect(accountCardsCss).toMatch(
      /\.account-row__assignees \.task-assignee-picker__row-button \{[\s\S]*?border: 1px solid transparent;[\s\S]*?background: transparent;/,
    );
    expect(accountCardsCss).toMatch(
      /\.task-assignee-picker__row-button\.is-open \{[\s\S]*?background: var\(--surface-1\) !important;[\s\S]*?border-color: var\(--border-2\);/,
    );
  });

  it("does not let the generic pipeline trigger recipe override account actions", () => {
    expect(accountCardsCss).toContain(
      ".pipeline-card__assignees .task-assignee-picker__row-button {\n" +
        "  border: 1px solid transparent;",
    );
    expect(accountCardsCss).not.toMatch(
      /\.account-row__assignees \.task-assignee-picker__row-button,\s*\.pipeline-card__assignees \.task-assignee-picker__row-button \{\s*border:/,
    );
  });
});
