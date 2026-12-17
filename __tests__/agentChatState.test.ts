import { describe, expect, it } from "bun:test";
import {
  buildAgentChatRequest,
  mergeToolTimeline,
  replaceViewContext,
  type AgentContextItem,
  type AgentToolTimelineEntry,
} from "../src/utils/agentChatState";

const viewContext: AgentContextItem = {
  text: "The user is viewing a session (ID: session-1).",
  source: "Discovery call",
  type: "session",
  origin: "view",
};

describe("agent chat request context", () => {
  it("includes explicitly selected email once and leaves the page context separate", () => {
    const selectedEmail: AgentContextItem = { text: "Customer asked about the annual price.", source: "Acme · Proposal", type: "email", origin: "email" };
    const contexts = replaceViewContext([selectedEmail], { text: "Viewing account Acme", source: "Acme", type: "account" });
    const request = buildAgentChatRequest("What should I follow up on?", contexts, false);
    expect(request.message.match(/Customer asked/g)).toHaveLength(1);
    expect(request.message).toContain("Acme · Proposal");
    expect(request.viewContext).toBe("Viewing account Acme");
    expect(request.message).not.toContain("Viewing account Acme");
  });
  it("binds reads to the selected account and preserves IDs on explicitly attached accounts", () => {
    const attached: AgentContextItem = { text: "Enterprise", source: "Other", type: "account", origin: "search", accountId: "other" };
    const view = { ...viewContext, accountId: "current" };
    expect(buildAgentChatRequest("Compare them", [attached, view], false)).toMatchObject({ accountId: "current" });
    expect(buildAgentChatRequest("Compare them", [attached, view], false).message).toContain("(Account ID: other)");
    expect(buildAgentChatRequest("Read this", [attached], false).accountId).toBe("other");
    expect(buildAgentChatRequest("Find docs", [attached, view], true).accountId).toBeNull();
  });

  it("sends the current meeting through the dedicated channel exactly once", () => {
    const request = buildAgentChatRequest(
      "What did I promise?",
      [
        viewContext,
        {
          text: "Security review notes",
          source: "Pinned note",
          type: "note",
          origin: "search",
        },
      ],
      false,
    );

    expect(request.viewContext).toBe(viewContext.text);
    expect(request.message).toContain("Security review notes");
    expect(request.message).not.toContain(viewContext.text);
    expect(request.message).toEndWith("Question: What did I promise?");
  });

  it("replaces stale automatic meeting context without dropping manual context", () => {
    const next = replaceViewContext(
      [
        viewContext,
        { text: "Keep me", source: "Manual", origin: "search" },
      ],
      {
        text: "The user is viewing a session (ID: session-2).",
        source: "Demo",
        type: "session",
      },
    );

    expect(next.map((context) => context.text)).toEqual([
      "Keep me",
      "The user is viewing a session (ID: session-2).",
    ]);
  });
});

describe("agent tool timeline", () => {
  it("coalesces repeated consecutive meeting-context reads", () => {
    const start: AgentToolTimelineEntry = {
      id: 1,
      phase: "start",
      rawToolName: "get_session_data",
      toolName: "Meeting Context",
      toolKind: "internal",
      message: "Running Meeting Context",
    };
    const done: AgentToolTimelineEntry = {
      ...start,
      id: 2,
      phase: "done",
      message: "Completed Meeting Context",
    };
    const repeatedStart = { ...start, id: 3 };
    const repeatedDone = { ...done, id: 4 };

    let timeline = mergeToolTimeline([], start, 10);
    timeline = mergeToolTimeline(timeline, done, 10);
    timeline = mergeToolTimeline(timeline, repeatedStart, 10);
    timeline = mergeToolTimeline(timeline, repeatedDone, 10);

    expect(timeline).toHaveLength(1);
    expect(timeline[0].phase).toBe("done");
    expect(timeline[0].message).toBe("Completed Meeting Context");
  });
});
