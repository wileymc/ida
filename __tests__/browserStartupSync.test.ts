import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
test("browser preview, history checkpoints, recovery and detail readiness", async () => {
  const child = Bun.spawn([process.execPath, "test", fileURLToPath(new URL("./fixtures/browserStartupSync.fixture.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 15_000);
