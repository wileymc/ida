import { describe, expect, it } from "bun:test";

const source = await Bun.file("src/components/SessionCardsView.tsx").text();
const styles = await Bun.file("src/components/SessionCardsView.css").text();
const appSource = await Bun.file("src/App.tsx").text();

describe("meetings list virtualization", () => {
  it("renders a measured, overscanned window instead of every loaded meeting", () => {
    expect(source).toContain('import { useVirtualizer } from "@tanstack/react-virtual"');
    expect(source).toContain("const sessionListVirtualizer = useVirtualizer");
    expect(source).toContain("measureElement: (element) => element.getBoundingClientRect().height");
    expect(source).toContain("overscan: SESSION_LIST_OVERSCAN");
    expect(source).toContain("virtualSessionListItems.map");
    expect(source).not.toContain("{group.sessions.map((session) => {");
  });

  it("uses stable identities and prefetches from the virtual range", () => {
    expect(source).toContain('key: `session:${String(session.id)}`');
    expect(source).toContain('sessionListItems[index]?.key ?? "sessions-page-loader"');
    expect(source).toContain("SESSION_LIST_PREFETCH_THRESHOLD");
    expect(source).not.toContain("new IntersectionObserver");
    expect(source).not.toContain('container.addEventListener("scroll"');
  });

  it("keeps virtual keyboard navigation and browser anchoring deterministic", () => {
    expect(source).toContain("sessionListVirtualizer.scrollToIndex");
    expect(source).toContain("data-session-id={String(session.id)}");
    expect(source).toContain('"ArrowDown", "ArrowUp", "Home", "End"');
    expect(styles).toContain("overflow-anchor: none");
    expect(styles).toContain(".session-list__sticky-slot");
  });

  it("keeps row-view group headers flush with the meeting rows", () => {
    const stickyHeaderStart = styles.indexOf(
      ".session-list__sticky-slot > .session-list__group-header--virtual-sticky",
    );
    const stickyHeaderEnd = styles.indexOf("}", stickyHeaderStart);
    const stickyHeaderStyles = styles.slice(stickyHeaderStart, stickyHeaderEnd);

    expect(stickyHeaderStyles).toContain("right: 0;");
    expect(styles).not.toContain("--session-scrollbar-gutter");
    expect(styles).not.toContain("scrollbar-gutter: stable");
  });

  it("keeps the meetings index warm after its first visit", () => {
    expect(appSource).toContain("hasMountedSessionsIndex");
    expect(appSource).toContain("requestIdleCallback(warmMeetingsView");
    expect(appSource).toContain(
      "startTransition(() => setHasMountedSessionsIndex(true))",
    );
    expect(appSource).not.toContain("timeout: 1500");
    expect(appSource).not.toContain("setTimeout(warmMeetingsView, 300)");
    expect(appSource).toContain('renderedNavSection === "accounts"');
    expect(appSource).toContain('renderedNavSection === "prospects"');
    expect(appSource).toContain("shouldRenderPersistentSessionsIndex");
    expect(appSource).toContain("{renderSessionsIndexContent()}");
    expect(source).toContain("isActive?: boolean");
    expect(source).toContain("if (!isActive) return;");
  });

  it("reuses the bootstrapped page instead of immediately reading it again", () => {
    expect(source).toContain("staleTime: 60 * 1000");
    expect(source).toContain("gcTime: 60 * 60 * 1000");
  });
});
