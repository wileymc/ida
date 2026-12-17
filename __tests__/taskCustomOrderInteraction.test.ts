import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("custom task order interactions", async () => {
  // Isolate module mocks and DOM globals from the main test suite.
  const child = Bun.spawn([
    process.execPath, "test",
    fileURLToPath(new URL("./fixtures/taskCustomOrder.fixture.tsx", import.meta.url)),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 45_000);
