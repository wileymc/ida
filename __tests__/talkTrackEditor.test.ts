import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

for (const strictMode of ["0", "1"]) {
  test(`talk track editor lifecycle (StrictMode=${strictMode})`, async () => {
    // Isolate DOM globals and platform mocks from the rest of the suite.
    const child = Bun.spawn([
      process.execPath,
      "test",
      fileURLToPath(new URL("./fixtures/talkTrackEditor.fixture.tsx", import.meta.url)),
    ], {
      env: { ...process.env, IDA_TEST_STRICT_MODE: strictMode },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stdout + stderr).toBe(0);
  }, 15_000);
}
