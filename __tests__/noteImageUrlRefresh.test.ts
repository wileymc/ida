import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPrivateNoteImageWorkspaceId } from "../src/lib/noteImageUrls";

const root = join(import.meta.dir, "..");
const readSource = (path: string) => readFileSync(join(root, path), "utf8");

describe("private note image URL refresh", () => {
  const expiredUrl =
    "https://fly.storage.tigris.dev/example-images/workspace/00000000-0000-4000-8000-000000000001/images/2026/08/image.png?X-Amz-Expires=900&X-Amz-Signature=expired";

  it("recognizes the workspace in both expired and durable object URLs", () => {
    expect(getPrivateNoteImageWorkspaceId(expiredUrl)).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(
      getPrivateNoteImageWorkspaceId(expiredUrl.split("?")[0]),
    ).toBe("00000000-0000-4000-8000-000000000001");
    expect(getPrivateNoteImageWorkspaceId("https://example.com/image.png")).toBeNull();
  });

  it("stores durable upload references and exposes an authenticated refresh route", () => {
    const server = readSource("server/src/sync.rs");
    const desktop = readSource("src-tauri/src/sync.rs");
    const desktopCommands = readSource("src-tauri/src/lib.rs");
    const web = readSource("src/lib/platform.ts");
    const imageNode = readSource("src/components/notes/ImageNode.tsx");

    expect(server).toContain("private_object_reference(&endpoint, &bucket, &object_key)");
    expect(server).toContain(
      '.route("/vault/{vault_id}/images/resolve", post(resolve_user_image))',
    );
    expect(server).toContain('let allowed_prefix = format!("workspace/{}/images/", vault_id)');
    expect(desktop).toContain('/api/sync/vault/{}/images/resolve');
    expect(desktopCommands).toContain("sync::resolve_note_image");
    expect(web).toContain('case "resolve_note_image"');
    expect(imageNode).toContain('invoke<string>("resolve_note_image"');
  });
});
