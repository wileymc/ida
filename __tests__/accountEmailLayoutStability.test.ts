import { describe, expect, it } from "bun:test";

const reader = await Bun.file("src/components/AccountEmailSection.tsx").text();
const styles = await Bun.file("src/components/AccountEmailSection.css").text();
const overview = await Bun.file("src/components/AccountOverview.tsx").text();
const overviewStyles = await Bun.file(
  "src/components/AccountOverview.css",
).text();
const tasks = await Bun.file(
  "src/components/tasks/AccountTasksSection.tsx",
).text();
const features = await Bun.file("src/lib/workspaceFeatures.ts").text();
const threadUtils = await Bun.file("src/utils/accountEmailThreads.ts").text();

describe("account email layout stability", () => {
  it("uses inline accordion panels instead of replacing the list", () => {
    expect(reader).toContain("EmailThreadAccordionItem");
    expect(reader).toContain("EmailAccordionPanel");
    expect(reader).toContain('role="region"');
    expect(reader).toContain("aria-expanded={expanded}");
    expect(reader).toContain("aria-controls={panelId}");
    expect(reader).not.toContain("email-inbox__viewport--reader");
    expect(reader).not.toContain("animatedHeight");
    expect(reader).toContain("getBoundingClientRect().height");
    expect(reader).toContain("contentRef.current?.scrollHeight");
    expect(styles).toContain(".email-inbox__accordion-panel--animating");
    expect(styles).toContain("transition: height 220ms");
    expect(styles).toContain('.email-inbox__row[aria-expanded="true"]');
    expect(styles).toContain("transform: rotate(90deg)");
  });

  it("loads email locally without blocking the account sections below it", () => {
    expect(features).toContain("useWorkspaceAccountEmailState");
    expect(overview).toContain("AccountEmailLoadingSection");
    expect(reader).toContain("EmailConversationLoader");
    expect(styles).toContain("--email-empty-state-height: var(--email-thread-card-height);");
    expect(styles).toContain("--email-thread-card-height: 116px;");
    expect(styles).toContain("height: var(--email-empty-state-height);");
    expect(styles).not.toMatch(
      /\.email-inbox__list-view--loading \{[^}]*padding-bottom: 0;/s,
    );
    expect(styles).toContain(
      "min-height: calc(var(--email-thread-card-height) - 2px);",
    );
    expect(reader).toContain(
      "emails.length === 0 && (query.isPending || query.isFetching)",
    );
    expect(overview).not.toContain("isAccountEmailInitialLoading");
    expect(overview).not.toContain("onInitialLoadSettled");
    expect(reader).not.toContain("hasSettledInitialLoad");
    expect(overviewStyles).not.toContain("account-panel__email-slot--loading");
    expect(overviewStyles).not.toContain("account-panel__email-slot ~ *");
  });

  it("reuses cached email on account revisits without polling", () => {
    expect(threadUtils).toContain("staleTime: Number.POSITIVE_INFINITY");
    expect(threadUtils).toContain("gcTime: 60 * 60 * 1000");
    expect(threadUtils).toContain("refetchOnMount: false");
    expect(threadUtils).toContain("refetchOnWindowFocus: false");
    expect(threadUtils).toContain("refetchOnReconnect: false");
    expect(threadUtils).not.toContain("refetchInterval");
    expect(threadUtils).toContain("meta: { persist: false }");
  });

  it("lets expanded content move the account column without an inner scroller", () => {
    expect(reader).toContain("target.scrollIntoView");
    expect(styles).not.toContain("overflow-y: auto");
  });

  it("uses shared button components for conventional email actions", () => {
    expect(reader).toContain('from "./ActionIconButton"');
    expect(reader).toContain('from "./HeaderActionButton"');
    expect(reader).toContain('from "./HeaderActionRow"');
    expect(reader).not.toContain("email-inbox__filters");
    expect(reader).not.toContain('useState<"all" | "review" | "waiting">');
    expect(reader).not.toContain("email-inbox__icon-button");
    expect(reader).not.toContain('className="email-inbox__action"');
    expect(reader).not.toContain("<button");
  });

  it("keeps thread hover subtle and omits the redundant next-step summary", () => {
    expect(reader).toContain(
      "account-overview-item email-inbox__accordion-item",
    );
    expect(reader).not.toContain("account-overview-item email-inbox__row");
    expect(styles).toContain(
      ".header-action-button.email-inbox__row:hover:not(:disabled)",
    );
    expect(styles).toContain("background: var(--surface-2);");
    expect(styles).toContain("transform: none;");
    expect(styles).toContain(".email-inbox__row-chevron");
    expect(styles).not.toContain(".email-inbox__accordion-item:has");
    expect(styles).not.toContain(
      ".email-inbox__row:hover\n  .email-inbox__row-title",
    );
    expect(reader).not.toContain("email-reader__brief");
    expect(reader).not.toContain(">Next step<");
    expect(reader).not.toContain("Customer request");
  });

  it("shares the meeting timeline hover contract across account item cards", () => {
    expect(overviewStyles).toContain(
      ".account-panel .account-overview-item:hover",
    );
    expect(overviewStyles).toContain("transition: border-color 0.15s ease;");
    expect(overviewStyles).toContain(
      "border-color: color-mix(in srgb, var(--border-1) 88%, transparent);",
    );
    expect(overviewStyles).toContain("var(--border-1) 88%");
    expect(overviewStyles).not.toContain(".account-session--past {");
    expect(
      overviewStyles.match(/\.account-panel \.account-overview-item:hover/g),
    ).toHaveLength(1);
    expect(overviewStyles).not.toContain(
      ".account-panel__child-account-card:hover",
    );
    expect(
      overview.match(/account-overview-item/g)?.length,
    ).toBeGreaterThanOrEqual(4);
    expect(tasks).toContain("account-overview-item");
  });

  it("collapses from the same persistent thread trigger", () => {
    expect(reader).toMatch(/expanded\s+\? null/);
    expect(reader).toContain('label={`${expanded ? "Collapse" : "Expand"}');
    expect(reader).not.toContain('label="Conversations"');
    expect(reader).not.toContain("onBack");
  });

  it("highlights detected request text inside the expanded message body", async () => {
    const markdown = await Bun.file("src/components/EmailMarkdown.tsx").text();
    expect(markdown).toContain("data-email-ask={isAsk || undefined}");
    expect(reader).not.toContain("email-inbox__ask-label");
    expect(reader).toContain("ask.messageId === message.id");
    expect(styles).toContain(".email-inbox__body-line--ask");
    expect(styles).toContain("color: var(--accent-color);");
    expect(styles).not.toContain("border-inline-start");
    expect(styles).not.toContain("accent-color) 9%");
  });

  it("keeps thread cards compact with one-line titles and divided metadata", () => {
    expect(styles).toContain("white-space: nowrap;");
    expect(styles).toContain("text-overflow: ellipsis;");
    expect(styles).toContain(
      ".email-inbox__metadata-info > :not(:first-child)::before",
    );
    expect(reader).toContain('<span className="email-inbox__row-count">');
  });

  it("uses actionable email statuses with distinct symbols", () => {
    expect(reader).toContain("function EmailFollowUpStatus");
    expect(reader).toContain('label = "Reply needed"');
    expect(reader).toContain('label = "Review sent reply"');
    expect(reader).toContain('label = "Review new reply"');
    expect(reader).toContain('label = "Waiting on customer"');
    expect(reader).toContain("Icon = LuReply");
    expect(reader).toContain("Icon = LuSearchCheck");
    expect(reader).not.toContain("Check questions");
    expect(reader).not.toContain("Review asks");
  });

  it("keeps sender identity sizing consistent when a thread opens", () => {
    expect(reader.match(/size=\{18\}/g)?.length).toBeGreaterThanOrEqual(2);
    expect(styles).toMatch(
      /\.email-reader__message > header strong \{[^}]*font-size: 11px;/s,
    );
  });
});
