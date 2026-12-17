import { describe, expect, it } from "bun:test";
import { normalizeDesktopCommandResult } from "../src/lib/platform";

const tauriInvokeStub = async <T = void>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> => {
  if (cmd === "resolve_account_canonical_ids") {
    return (args?.accountIds as string[]).map((id) => `canonical-account-${id}`) as T;
  }

  if (cmd === "resolve_session_canonical_ids") {
    return (args?.sessionIds as string[]).map((id) => `canonical-session-${id}`) as T;
  }

  return null as T;
};

describe("desktop invoke result normalization", () => {
  it("drops malformed account rows instead of throwing on id access", async () => {
    const result = await normalizeDesktopCommandResult(
      "get_parent_account_members",
      [
        undefined,
        null,
        { name: "Missing id" },
        { id: 42, name: "Acme" },
      ],
      tauriInvokeStub,
    );

    expect(result).toEqual([
      { id: "canonical-account-42", name: "Acme" },
    ]);
  });

  it("drops malformed account summaries before canonicalizing nested ids", async () => {
    const result = await normalizeDesktopCommandResult(
      "get_all_accounts_with_stats",
      [
        undefined,
        { session_count: 1 },
        { account: null },
        { account: { name: "Missing id" }, session_count: 2 },
        { account: { id: 7, name: "Globex" }, session_count: 3 },
      ],
      tauriInvokeStub,
    );

    expect(result).toEqual([
      {
        account: { id: "canonical-account-7", name: "Globex" },
        session_count: 3,
      },
    ]);
  });

  it("normalizes malformed calendar event payloads to safe events", async () => {
    const result = await normalizeDesktopCommandResult(
      "get_upcoming_calendar_events",
      [
        undefined,
        { summary: "Missing id" },
        {
          id: "evt-1",
          summary: null,
          start: null,
          end: "2026-05-05T16:00:00Z",
          attendees: [
            null,
            { email: "" },
            {
              email: "person@example.com",
              displayName: "Person Example",
              responseStatus: "accepted",
              self: true,
            },
          ],
          attendeesOmitted: true,
        },
      ],
      tauriInvokeStub,
    );

    expect(result).toEqual([
      {
        id: "evt-1",
        summary: "(No title)",
        status: null,
        recurring_event_id: null,
        start: "",
        end: "2026-05-05T16:00:00Z",
        html_link: "",
        hangout_link: null,
        attendees: [
          {
            email: "person@example.com",
            display_name: "Person Example",
            response_status: "accepted",
            is_self: true,
          },
        ],
        attendees_omitted: true,
      },
    ]);
  });
});
