import { describe, expect, it } from "bun:test";

describe("session placeholder ordering", () => {
  it("pins placeholder sessions to a leading group in SessionCardsView", async () => {
    const source = await Bun.file("src/components/SessionCardsView.tsx").text();

    expect(source).toContain("const placeholderSessions = rankableSessions.filter((session) =>");
    expect(source).toContain("isPlaceholderSessionMetadata(session.metadata)");
    expect(source).toContain("{ label: \"Getting Started\", sessions: placeholderSessions }");
    expect(source).toContain("const regularSessions =");
    expect(source).toContain("nonOngoingRegularSessions.forEach((session) => {");
  });
});
