import { describe, expect, it } from "bun:test";
import {
  excerptTranscriptForContext,
  extractSessionIdFromViewContext,
  formatTranscriptForContext,
} from "../src/utils/meetingTranscriptContext";

const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const viewContextSrc = await Bun.file("src/hooks/useViewContext.ts").text();

describe("meeting transcript agent context", () => {
  it("extracts canonical session ids from the current view", () => {
    expect(
      extractSessionIdFromViewContext(
        "The user is viewing a session (ID: 5dd6d55c-91e1-4cc5-a997-26e844d6fc8d).",
      ),
    ).toBe("5dd6d55c-91e1-4cc5-a997-26e844d6fc8d");
  });

  it("preserves wrap-up commitments when a transcript is long", () => {
    const transcript = `${"opening ".repeat(40)}\n[Alex]: I promise to send the pricing deck Friday.\n${"discussion ".repeat(80)}`;
    const excerpt = excerptTranscriptForContext(transcript, 600);

    expect(excerpt).toStartWith("opening opening");
    expect(excerpt).toContain("Potential commitments and next steps");
    expect(excerpt).toContain("I promise to send the pricing deck Friday.");
    expect(excerpt).toEndWith("discussion ");
  });

  it("keeps speaker attribution in agent context", () => {
    expect(
      formatTranscriptForContext([
        { speaker: "Alex", content: "I'll send the security answers." },
        { speaker: "Customer", content: "Thanks." },
      ]),
    ).toBe(
      "[Alex]: I'll send the security answers.\n[Customer]: Thanks.",
    );
  });

  it("wires the selected meeting transcript and current-user identity into agent chat", () => {
    const agentHandler = browserPlatformSrc.slice(
      browserPlatformSrc.indexOf('case "agent_chat"'),
      browserPlatformSrc.indexOf('case "send_account_chat_message"'),
    );

    expect(agentHandler).toContain("extractSessionIdFromViewContext(viewContext)");
    expect(agentHandler).toContain("localdb.STORE_TRANSCRIPTIONS");
    expect(agentHandler).toContain("formatTranscriptForContext(transcriptions)");
    expect(viewContextSrc).toContain("Current user: ${identity}");
  });
});
