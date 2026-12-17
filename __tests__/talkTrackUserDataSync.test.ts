import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Isolate browser storage and network mocks from the rest of the suite.
test("talk-track HTTP sync and existing-cache recovery", async () => {
  const child = Bun.spawn([
    process.execPath, "test",
    fileURLToPath(new URL("./fixtures/talkTrackUserDataSync.fixture.ts", import.meta.url)),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 15_000);
