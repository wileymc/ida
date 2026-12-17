import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("Talk Tracks dropdown survives background data refreshes", async () => {
  const child = Bun.spawn([
    process.execPath, "test",
    fileURLToPath(new URL("./fixtures/talkTracksDropdown.fixture.tsx", import.meta.url)),
  ], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(code, stdout + stderr).toBe(0);
}, 15_000);
