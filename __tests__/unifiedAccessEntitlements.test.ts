import { describe, expect, it } from "bun:test";

const serverDbSrc = await Bun.file("server/src/db.rs").text();
const migrationsSrc = await Bun.file("server/src/db/migrations.rs").text();
const tauriSyncSrc = await Bun.file("src-tauri/src/sync.rs").text();
const adminSrc = await Bun.file("server/src/admin.rs").text();

describe("unified user access entitlements", () => {
  it("does not create or expose the retired beta flag columns", () => {
    const usersTableStart = serverDbSrc.indexOf(
      '"CREATE TABLE IF NOT EXISTS users (',
    );
    const usersTableEnd = serverDbSrc.indexOf(
      '.execute(&self.pool)',
      usersTableStart,
    );
    const usersTable = serverDbSrc.slice(usersTableStart, usersTableEnd);

    expect(usersTable).not.toContain("beta_access");
    expect(usersTable).not.toContain("beta_expires_at");
    expect(tauriSyncSrc).not.toContain("pub beta_access:");
    expect(tauriSyncSrc).not.toContain("pub beta_expires_at:");
    expect(tauriSyncSrc).toContain("pub access_status: String");
    expect(tauriSyncSrc).toContain("pub access_source: String");
    expect(tauriSyncSrc).toContain("pub access_expires_at: Option<i64>");
  });

  it("performs the legacy import once and then removes its replay trigger", () => {
    const legacyImport = migrationsSrc.indexOf(
      "if legacy_beta_access_exists",
    );
    const dropColumns = migrationsSrc.indexOf(
      "DROP COLUMN IF EXISTS beta_access",
    );

    expect(legacyImport).toBeGreaterThan(-1);
    expect(dropColumns).toBeGreaterThan(legacyImport);
    expect(migrationsSrc).toContain(
      "DROP COLUMN IF EXISTS beta_expires_at",
    );
    expect(migrationsSrc).toContain(
      "AND access_status = 'inactive'",
    );
  });

  it("fails closed on malformed or unbounded paid and trial access", () => {
    const accessCheckStart = serverDbSrc.indexOf(
      "pub fn has_access_at(&self, now: i64)",
    );
    const accessCheckEnd = serverDbSrc.indexOf(
      "/// Backward-compatible view of trial state",
      accessCheckStart,
    );
    const accessCheck = serverDbSrc.slice(accessCheckStart, accessCheckEnd);

    expect(accessCheck).toContain('("beta", "active")');
    expect(accessCheck).toContain('("trial", "trialing")');
    expect(accessCheck).toContain('("paid", "active" | "trialing")');
    expect(accessCheck).toContain(".is_some_and");
    expect(accessCheck).toContain("_ => false");
  });

  it("invalidates cached authorization after every admin access mutation", () => {
    for (const functionName of [
      "grant_beta_access",
      "revoke_beta_access",
      "block_user",
      "unblock_user",
    ]) {
      const start = adminSrc.indexOf(`pub async fn ${functionName}(`);
      const end = adminSrc.indexOf("\n}\n", start);
      const handler = adminSrc.slice(start, end);

      expect(start).toBeGreaterThan(-1);
      expect(handler).toContain("invalidate_access_cache");
    }
  });
});
