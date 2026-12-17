import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { withCacheBust } from "../src/utils/imageUrl";

test("workspace image and browser cache behavior", async () => {
  const child = Bun.spawn([process.execPath, "test", fileURLToPath(new URL("./fixtures/workspaceImages.fixture.tsx", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stdout + stderr).toBe(0);
}, 15_000);

test("cache busting preserves signed and embedded images and replaces versions before fragments", () => {
  for (const url of ["data:image/png;base64,AAAA", "blob:http://localhost/image", "https://storage.example/image?X-Amz-Signature=abc"]) {
    expect(withCacheBust(url, 2)).toBe(url);
  }
  expect(withCacheBust("/logo.png?size=32&v=old#logo", "new")).toBe("/logo.png?size=32&v=new#logo");
});
