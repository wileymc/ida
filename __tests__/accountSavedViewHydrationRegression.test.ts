import { describe, expect, it } from "bun:test";

const accountCardsViewSrc = await Bun.file("src/components/AccountCardsView.tsx").text();

const hydrationStart = accountCardsViewSrc.indexOf(
  "const applyAccountViewSnapshot = useCallback",
);
const hydrationEnd = accountCardsViewSrc.indexOf(
  "const openSaveAccountViewDraft",
  hydrationStart,
);
const hydrationSrc = accountCardsViewSrc.slice(hydrationStart, hydrationEnd);

describe("account saved-view hydration", () => {
  it("restores saved filters before the account list paints on return", () => {
    const storageLoad = accountCardsViewSrc.slice(
      accountCardsViewSrc.indexOf("// Saved views live in localStorage"),
      accountCardsViewSrc.indexOf("const persistSavedAccountViews"),
    );
    expect(storageLoad).toContain("useLayoutEffect(() => {");
    expect(storageLoad).toContain("setSavedAccountViews(readSavedAccountViews(accountViewsStorageKey))");
    expect(hydrationSrc).toContain("useLayoutEffect(() => {");
  });

  it("stores layout mode in saved view snapshots", () => {
    expect(accountCardsViewSrc).toContain("viewMode: AccountViewMode;");
    expect(accountCardsViewSrc).toContain("viewMode: snapshot.viewMode");
    expect(accountCardsViewSrc).toContain("viewMode,");
  });

  it("does not repeatedly rehydrate the same saved-view revision", () => {
    expect(hydrationSrc).toContain("hydratedAccountViewKeyRef.current === hydrationKey");
    expect(hydrationSrc).toContain("activeSavedAccountView.updatedAt");
    expect(hydrationSrc).toContain(
      "loadedAccountViewsStorageKey !== accountViewsStorageKey",
    );
    expect(hydrationSrc).toContain("!accountViewsStorageKey");
  });

  it("preserves layout changes made while a saved view is still loading", () => {
    expect(accountCardsViewSrc).toContain(
      'onClick={() => selectAccountViewMode("pipeline")}',
    );
    expect(hydrationSrc).toContain(
      "setViewMode(localOverrides?.viewMode ?? normalized.viewMode)",
    );
    expect(hydrationSrc).toContain(
      "setHiddenColumns(new Set(localOverrides?.hiddenColumns ?? normalized.hiddenColumns))",
    );
  });

  it("keeps every setting change attached to the active named view", () => {
    expect(accountCardsViewSrc).not.toContain("detachFromAccountView");
    expect(accountCardsViewSrc).toContain("const setAccountViewSearchQuery");
    expect(accountCardsViewSrc).toContain("const setAccountViewScope");
    expect(accountCardsViewSrc).toContain("const setAccountViewSortField");
    expect(accountCardsViewSrc).toContain("const setAccountViewSortDirection");
    expect(accountCardsViewSrc).toContain("recordAccountViewLocalOverride({ filters:");
  });

  it("retains unsaved named-view drafts while switching views", () => {
    expect(accountCardsViewSrc).toContain(
      "accountViewDraftsRef.current.set(",
    );
    expect(hydrationSrc).toContain(
      "accountViewDraftsRef.current.get(draftKey) ?? activeSavedAccountView.snapshot",
    );
    expect(accountCardsViewSrc).toContain("revertAccountViewChanges");
    expect(accountCardsViewSrc).toContain("Save as new view");
  });

  it("keeps named-view identity and dirty actions inside one menu", () => {
    expect(accountCardsViewSrc).toContain("accounts-view-control__trigger");
    expect(accountCardsViewSrc).toContain("accounts-view-control__dirty");
    expect(accountCardsViewSrc).not.toContain("accounts-view-control__action");
    expect(accountCardsViewSrc).toContain("<span>Revert changes</span>");
    expect(accountCardsViewSrc).toContain("<span>Save changes</span>");
    expect(accountCardsViewSrc).not.toContain("<span>Save as New</span>");
    expect(accountCardsViewSrc).not.toContain("<span>Revert</span>");
  });

  it("returns to the unfiltered current list instead of saving an empty view", () => {
    expect(accountCardsViewSrc).toContain(
      "currentAccountListSnapshotRef.current = clearedDefaultSnapshot",
    );
    expect(accountCardsViewSrc).toContain(
      "filters: createEmptyAccountFilters()",
    );
    expect(accountCardsViewSrc).toContain(
      'applyAccountViewSnapshot(clearedDefaultSnapshot, "current-list")',
    );
    expect(accountCardsViewSrc).toContain("accountViewDraftsRef.current.delete(activeAccountViewDraftKey)");
    expect(accountCardsViewSrc).toContain("onNavigateToAccountView?.(null)");
    expect(accountCardsViewSrc).toContain("{hasActiveFilters && (");
    expect(accountCardsViewSrc).toContain(
      "activeSavedAccountView && hasUnsavedAccountViewChanges && hasActiveFilters",
    );
    expect(accountCardsViewSrc).toContain(
      'toastError("Add at least one filter before saving a view")',
    );
  });

  it("keeps Current list preferences separate from named views", () => {
    expect(accountCardsViewSrc).toContain(
      "if (normalizedActiveAccountViewSlug) return;",
    );
    expect(accountCardsViewSrc).toContain(
      "currentAccountListSnapshotRef.current = currentAccountViewSnapshot",
    );
    expect(accountCardsViewSrc).toContain(
      'applyAccountViewSnapshot(currentAccountListSnapshotRef.current, "current-list")',
    );
  });

  it("does not close transient menus as a side effect of data hydration", () => {
    expect(hydrationSrc).not.toContain("closeAccountFilterMenu()");
    expect(hydrationSrc).not.toContain("setShowSortDropdown(false)");
    expect(hydrationSrc).not.toContain("setShowColumnsDropdown(false)");
    expect(hydrationSrc).not.toContain("setShowViewDropdown(false)");
  });
});
