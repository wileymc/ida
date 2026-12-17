import { describe, expect, it } from "bun:test";
import {
  formatAccessRequestForClipboard,
  formatAccessRequestsForClipboard,
  type AccessRequestLead,
} from "../src/utils/accessRequests";

const request: AccessRequestLead = {
  id: "request-1",
  email: "lead@example.com",
  how_can_we_help: "We need help rolling Ida out to our sales team.",
  created_at: 1_700_000_000,
};

describe("access request clipboard formatting", () => {
  it("includes the email, help request, and submission time", () => {
    expect(formatAccessRequestForClipboard(request)).toBe(
      [
        "Email: lead@example.com",
        "How can we help? We need help rolling Ida out to our sales team.",
        "Submitted: 2023-11-14T22:13:20.000Z",
      ].join("\n"),
    );
  });

  it("supports legacy requests and separates bulk-copied leads", () => {
    const legacyRequest = {
      ...request,
      id: "request-2",
      email: "legacy@example.com",
      how_can_we_help: null,
    };

    const copied = formatAccessRequestsForClipboard([request, legacyRequest]);
    expect(copied).toContain("How can we help? Not provided");
    expect(copied).toContain("\n\n---\n\n");
  });
});
