import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Isolate platform mocks and DOM globals from the rest of the test suite.
test("session transcript sync lifecycle regressions", async () => {
  const child = Bun.spawn([
    process.execPath,
    "test",
    fileURLToPath(new URL("./fixtures/sessionTranscriptSync.fixture.tsx", import.meta.url)),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 15_000);
