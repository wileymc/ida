import { describe, expect, it } from "bun:test";

const leftNavSrc = await Bun.file("src/components/layout/LeftNav.tsx").text();

describe("Talk Tracks left navigation", () => {
  const sectionStart = leftNavSrc.indexOf(
    'item.expandable && item.id === "talk-tracks"',
  );
  const sectionEnd = leftNavSrc.indexOf(
    "{/* Expanded talk tracks list */}",
    sectionStart,
  );
  const trigger = leftNavSrc.slice(sectionStart, sectionEnd);

  it("navigates to the index when there are no talk tracks", () => {
    const emptyStart = trigger.indexOf("if (!hasTalkTrackDropdownItems && !talkTracksExpanded)");
    const emptyEnd = trigger.indexOf("return;", emptyStart);
    const emptyBranch = trigger.slice(emptyStart, emptyEnd);

    expect(emptyBranch).toContain("setTalkTracksExpanded(false)");
    expect(emptyBranch).toContain("onNavigate(item.id)");
    expect(trigger).not.toContain("aria-disabled");
  });

  it("toggles the submenu when talk tracks exist", () => {
    const emptyEnd = trigger.indexOf(
      "}",
      trigger.indexOf("return;", trigger.indexOf("if (!hasTalkTrackDropdownItems && !talkTracksExpanded)")),
    );
    const populatedBranch = trigger.slice(emptyEnd + 1);

    expect(populatedBranch).toContain(
      "setTalkTracksExpanded((expanded) => !expanded)",
    );
    expect(populatedBranch).not.toContain("onNavigate(item.id)");
  });
});
