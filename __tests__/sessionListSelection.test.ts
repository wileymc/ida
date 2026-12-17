import { describe, expect, it } from "bun:test";

const sessionCardsViewSrc = await Bun.file(
  "src/components/SessionCardsView.tsx",
).text();
const sessionCardsViewCss = await Bun.file(
  "src/components/SessionCardsView.css",
).text();

describe("session list selection behavior", () => {
  it("does not keep row checkboxes visible from child focus alone", () => {
    const selectorStart = sessionCardsViewCss.indexOf(
      ".session-row:hover .session-row__select",
    );
    const selectorEnd = sessionCardsViewCss.indexOf(
      ".session-row--selected {",
      selectorStart,
    );
    const selectorBlock = sessionCardsViewCss.slice(selectorStart, selectorEnd);

    expect(selectorBlock).toContain(".session-row:hover .session-row__select");
    expect(selectorBlock).toContain(
      ".session-row:focus-visible .session-row__select",
    );
    expect(selectorBlock).toContain(
      ".session-row--selected .session-row__select",
    );
    expect(selectorBlock).toContain(".session-row__select:focus-visible");
    expect(selectorBlock).toContain(".session-row__select:checked");
    expect(selectorBlock).not.toContain(
      ".session-row:focus-within .session-row__select",
    );
  });

  it("finalizes bulk delete selection after completed deletes", () => {
    const helperStart = sessionCardsViewSrc.indexOf(
      "const finishBulkSelection = useCallback(",
    );
    const helperEnd = sessionCardsViewSrc.indexOf(
      "const setSessionSelected = useCallback(",
      helperStart,
    );
    const helperBody = sessionCardsViewSrc.slice(helperStart, helperEnd);

    expect(helperBody).toContain(
      "setSelectedSessionIds(new Set(failedSessionIds));",
    );
    expect(helperBody).toContain("clearSelection();");

    const bulkDeleteStart = sessionCardsViewSrc.indexOf(
      "const handleBulkDelete = useCallback(",
    );
    const bulkDeleteEnd = sessionCardsViewSrc.indexOf(
      "const handleCopySessionLink = async (",
      bulkDeleteStart,
    );
    const bulkDeleteBody = sessionCardsViewSrc.slice(
      bulkDeleteStart,
      bulkDeleteEnd,
    );

    expect(bulkDeleteBody).toContain("const failedSessionIds: EntityId[] = [];");
    expect(bulkDeleteBody).toContain("failedSessionIds.push(sessionId);");
    expect(bulkDeleteBody).toContain(
      "finishBulkSelection(successIds.size, failedSessionIds);",
    );
  });
});
