import { expect, it } from "bun:test";
import postcss from "postcss";

const layout = postcss.parse(await Bun.file("packages/ui/styles/NewLayout.css").text());

function property(selector: string, name: string) {
  let value: string | undefined;
  layout.walkRules(selector, rule => {
    rule.walkDecls(name, decl => {
      value = decl.value.replace(/\s+/g, " ").trim();
    });
  });
  return value;
}

it("centers desktop navigation and tabs in the row measured by AppKit", () => {
  expect(property(".new-layout", "--title-bar-height-effective")).toMatch(
    /^calc\(\s*2 \* var\(--native-window-controls-center-y, 18px\)\s*\)$/,
  );
  expect(property(".title-bar-drag-region", "height")).toBe("var(--title-bar-height-effective, 28px)");
  expect(property(".title-bar-drag-region", "align-items")).toBe("center");
  expect(property(".title-bar-nav-arrows", "align-self")).toBeUndefined();
});
