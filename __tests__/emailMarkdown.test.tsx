import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EmailMarkdown } from "../src/components/EmailMarkdown";

function render(markdown: string, askTexts: string[] = []) {
  return renderToStaticMarkup(<EmailMarkdown markdown={markdown} askTexts={askTexts} onOpenLink={() => {}} />);
}

describe("email Markdown reader", () => {
  it("preserves labeled links, parentheses, query strings and inline formatting", () => {
    const html = render("Read [the _proposal_](<https://docs.test/a_(b)?x=1&y=2>) with **bold** and ~~removed~~ text.");
    expect(html).toContain('href="https://docs.test/a_(b)?x=1&amp;y=2"');
    expect(html).toContain("<em>proposal</em>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<del>removed</del>");
  });

  it("renders lists and raw URLs, and retains ask highlighting through formatting", () => {
    const html = render("Can you **confirm** the price?\n\n- See https://docs.test/path\n- _Second_ item", ["Can you confirm the price?"]);
    expect(html).toContain('data-email-ask="true"');
    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain('href="https://docs.test/path"');
  });

  it("blocks executable HTML, unsafe links, and remote tracking images", () => {
    const html = render('[unsafe](javascript:alert%281%29)\n\n![pixel](https://tracker.test/pixel)\n\n<script>alert(1)</script>');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
  });

  it("keeps mailto labels and complete, distinct URL paths", () => {
    const html = render('[Contact Alex](mailto:alex@example.test) [first](https://docs.test/first) [second](https://docs.test/second)');
    expect(html).toContain('href="mailto:alex@example.test"');
    expect(html).toContain('href="https://docs.test/first"');
    expect(html).toContain('href="https://docs.test/second"');
    expect(html).toContain("Contact Alex");
  });
});
