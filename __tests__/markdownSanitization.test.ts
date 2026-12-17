import { describe, expect, it } from "bun:test";
import { markdownToHtml } from "../src/components/notes/lexicalConfig";

describe("markdown HTML sanitization", () => {
  it("escapes raw HTML and event handlers", () => {
    const html = markdownToHtml('<img src=x onerror="alert(1)"><script>alert(2)</script>');

    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
  });

  it("rejects script URLs while retaining safe links", () => {
    expect(markdownToHtml("[unsafe](javascript:alert(1))")).not.toContain("href=");
    expect(markdownToHtml("[safe](https://app.example.org/help)")).toContain(
      'href="https://app.example.org/help"',
    );
  });
});
