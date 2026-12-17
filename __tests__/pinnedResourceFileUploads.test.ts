import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const readSource = (path: string) => readFileSync(join(root, path), "utf8");

describe("account pinned resource file uploads", () => {
  it("exposes authenticated upload and cleanup routes backed by Tigris", () => {
    const server = readSource("server/src/sync.rs");

    expect(server).toContain(
      '.route("/vault/{vault_id}/files/upload", post(upload_user_file))',
    );
    expect(server).toContain(
      '.route("/vault/{vault_id}/files/delete", post(delete_user_images))',
    );
    expect(server).toContain("const MAX_PINNED_FILE_BYTES: usize = 20 * 1024 * 1024");
    expect(server).toContain('.content_disposition(format!("attachment; filename=');
    expect(server).toContain('"workspace/{}/files/{}/{:02}/{}-{}.{}"');
    expect(server).not.toContain("ObjectCannedAcl::PublicRead");
    expect(server).toContain("presign_private_object");
  });

  it("supports the upload command on desktop and web", () => {
    const desktop = readSource("src-tauri/src/sync.rs");
    const desktopCommands = readSource("src-tauri/src/lib.rs");
    const web = readSource("src/lib/platform.ts");

    expect(desktop).toContain('/api/sync/vault/{}/files/upload');
    expect(desktopCommands).toContain("sync::upload_pinned_resource_file");
    expect(web).toContain('case "upload_pinned_resource_file"');
    expect(web).toContain('/files/upload`');
  });

  it("persists uploaded files as synced account pins", () => {
    const overview = readSource("src/components/AccountOverview.tsx");

    expect(overview).toContain('resourceType: "file"');
    expect(overview).toContain('resource_type: "file"');
    expect(overview).toContain('invoke<string>("upload_pinned_resource_file"');
    expect(overview).toContain("Files must be 20 MB or smaller");
  });
});
