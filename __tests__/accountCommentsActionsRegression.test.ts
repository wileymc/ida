import { describe, expect, it } from "bun:test";

const accountActivitySrc = await Bun.file(
  "src/components/AccountActivitySection.tsx",
).text();
const accountActivityCss = await Bun.file(
  "src/components/AccountActivitySection.css",
).text();

describe("account comment actions", () => {
  it("opens the inline reply editor from the compact comment action", () => {
    expect(accountActivitySrc).toMatch(
      /className="account-comments__item-actions">\s*<ActionIconButton label="Reply"[^>]*>\s*<LuReply/,
    );
    expect(accountActivitySrc).toMatch(
      /\{replying && \(\s*<div className="account-comments__reply-composer">[\s\S]*?placeholder="Write a reply…"/,
    );
    expect(accountActivitySrc).not.toContain("account-comments__reply-footer");
  });

  it("reveals comment buttons only on hover or keyboard focus", () => {
    const actionsStart = accountActivityCss.indexOf(
      ".account-comments__item-actions {",
    );
    const actionsEnd = accountActivityCss.indexOf(
      ".account-comments__edit {",
      actionsStart,
    );
    const actionsCss = accountActivityCss.slice(actionsStart, actionsEnd);

    expect(actionsCss).toContain("opacity: 0");
    // Visibility must not remove hidden actions from keyboard navigation or
    // clear focus while ancestor/reply hover rules change.
    expect(actionsCss).not.toContain("visibility:");
    expect(actionsCss).toContain("pointer-events: none");
    expect(actionsCss).toContain(".account-comments__item:hover");
    expect(actionsCss).toContain(".account-comments__item:has(:focus-visible)");
    expect(actionsCss).not.toContain(":focus-within");
    expect(actionsCss).toContain(
      ".account-comments__item:has(.account-comments__item :focus-visible)",
    );
    expect(actionsCss).toContain("opacity: 1");
  });

  it("keeps the comment composer and column anchored when a draft is submitted", () => {
    expect(accountActivityCss).toMatch(
      /\.account-activity\s*\{[^}]*overflow-anchor: none;/s,
    );
    expect(accountActivityCss).toMatch(
      /\.account-comments__composer \.account-comments__input\s*\{[^}]*height: 92px;[^}]*min-height: 92px;[^}]*max-height: 92px;/s,
    );
    expect(accountActivityCss).toMatch(
      /\.account-comments__composer \.account-comments__textarea\s*\{[^}]*height: 100%;[^}]*overflow-y: auto;/s,
    );
  });
});
