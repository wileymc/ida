import { describe, expect, it } from "bun:test";

const prospectsCss = await Bun.file(
  "src/components/prospects/ProspectsView.css",
).text();

describe("prospects row action column", () => {
  it("scrolls the dot-menu column with the table instead of overlaying data", () => {
    const actionsStart = prospectsCss.indexOf(".prospects-row-actions {");
    const actionsEnd = prospectsCss.indexOf("}", actionsStart);
    const actionsRule = prospectsCss.slice(actionsStart, actionsEnd);

    const headerStart = prospectsCss.indexOf(
      ".prospects-table th.prospects-actions-column {",
    );
    const headerEnd = prospectsCss.indexOf("}", headerStart);
    const headerRule = prospectsCss.slice(headerStart, headerEnd);

    expect(actionsRule).not.toContain("position: sticky");
    expect(actionsRule).not.toContain("right: 0");
    expect(actionsRule).not.toContain("background:");
    expect(actionsRule).not.toContain("box-shadow");
    expect(headerRule).not.toContain("right: 0");
    expect(headerRule).not.toContain("box-shadow");
  });
});
