import { describe, expect, test } from "bun:test";
import { emailAttachmentMetadata, pinnedFileDescription } from "../src/utils/emailAttachmentResource";

describe("email attachment pins", () => {
  test("exposes email provenance and presents file details without raw JSON", () => {
    const content = JSON.stringify({ source: "email", content_type: "application/pdf", size_bytes: 2048, subject: "Proposal", email_url: "https://mail.google.com/mail/#all/abc" });
    expect(emailAttachmentMetadata(content)?.source).toBe("email");
    expect(pinnedFileDescription(content)).toBe("application/pdf · 2.0 KB · Proposal");
  });
  test("preserves existing file descriptions and rejects malformed metadata", () => {
    for (const content of ["application/pdf · 4 KB", "null", '{"source":"email"}', '{"source":"email","content_type":"x","size_bytes":-1,"subject":"x","email_url":"x"}']) {
      expect(emailAttachmentMetadata(content)).toBeNull();
      expect(pinnedFileDescription(content)).toBe(content);
    }
  });
});
