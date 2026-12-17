import { describe, expect, it } from "bun:test";

const layoutsSrc = await Bun.file("src/components/accounts/AccountCardsLayouts.tsx").text();
const viewSrc = await Bun.file("src/components/AccountCardsView.tsx").text();

describe("account pipeline card actions", () => {
  it("renders an accessible icon-only actions trigger in the card footer", () => {
    expect(layoutsSrc).toContain("<ActionIconButton");
    expect(layoutsSrc).toContain('className="pipeline-card__menu-trigger"');
    expect(layoutsSrc).toContain('size="compact"');
    expect(layoutsSrc).toContain("<MoreVerticalIcon");
    expect(layoutsSrc).toContain('aria-haspopup="menu"');
    expect(layoutsSrc).toContain("More actions for ${account.name}");
    expect(layoutsSrc).toContain('document.addEventListener("pointerdown", closeOnOutsidePress)');
    expect(layoutsSrc).toContain("stageDropdownRef.current?.contains(target)");
    expect(layoutsSrc).toContain("stageDisqualifiedSubmenuPortalRef.current?.contains(target)");
    expect(layoutsSrc).toContain('menu?.matches(":hover")');
    expect(layoutsSrc).toContain("draggable={!isPartner && !isCardMenuOpen}");
    expect(layoutsSrc).toContain("focus({ preventScroll: true })");
    expect(layoutsSrc).toContain("event.preventDefault();\n                            event.stopPropagation();");
  });

  it("offers account actions and reuses the inline stage picker as a submenu", () => {
    expect(layoutsSrc).toContain("Open account");
    expect(layoutsSrc).toContain("Edit account");
    expect(layoutsSrc).toContain("Move to Stage");
    expect(layoutsSrc).toContain("Delete account");
    expect(layoutsSrc).toContain('openStageDropdown(event, menuAccount.id, "submenu")');
    expect(layoutsSrc).toContain("onMouseEnter={(event)");
    expect(layoutsSrc).toContain("onMouseLeave={scheduleStageDropdownHoverClose}");
    expect(viewSrc).toContain('placement: "dropdown" | "submenu" = "dropdown"');
    expect(viewSrc).toContain('stageDropdownPlacement === "submenu"');
    expect(viewSrc).toContain('placement === "submenu"');
    expect(viewSrc).toContain('{ top: rect.top, left: rect.right - 1 }');
    expect(viewSrc).toContain("<InlineStageDropdown");
  });
});
