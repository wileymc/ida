import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { buildSearchSnippet } from "../src/lib/search";

// Keep browser storage and database mocks isolated from other tests.
test("global search content preview regressions", async () => {
  const child = Bun.spawn([
    process.execPath, "test",
    fileURLToPath(new URL("./fixtures/globalSearchPreviews.fixture.ts", import.meta.url)),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 15_000);

test("snippets handle short content, empty queries, and missing body matches", () => {
  expect(buildSearchSnippet("Needle at start", "needle")).toBe("Needle at start");
  expect(buildSearchSnippet("Short body", "title only")).toBe("Short body");
  expect(buildSearchSnippet("Short body", "")).toBe("Short body");
  expect(buildSearchSnippet("", "needle")).toBe("");
  expect(buildSearchSnippet("x".repeat(200), "title only")).toBe(`${"x".repeat(150)}...`);
});

test("snippets preserve literal punctuation and Unicode near a match at the end", () => {
  const preview = buildSearchSnippet(`${"İ🚀界 ".repeat(100)} final C++ match`, "c++");
  expect(preview).toStartWith("...");
  expect(preview).toEndWith("final C++ match");
  expect(Array.from(preview).length).toBeLessThan(80);
});

test("snippets normalize line breaks around a matching phrase", () => {
  const preview = buildSearchSnippet(`${"Intro text. ".repeat(60)}Specific\nNEEDLE passage.`, "specific needle");
  expect(preview).toContain("Specific NEEDLE passage.");
  expect(preview).toStartWith("...");
});
