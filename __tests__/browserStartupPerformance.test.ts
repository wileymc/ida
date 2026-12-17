import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { buildInsertBatches, buildSyncBatch } from "../src/lib/sqliteSyncBatch";

describe("atomic SQLite sync batches", () => {
  function database() {
    const db = new Database(":memory:");
    db.run("CREATE TABLE transcriptions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, speaker TEXT, content TEXT, timestamp INTEGER)");
    db.run("CREATE TABLE account_comments (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, parent_id TEXT, author_email TEXT, content TEXT, created_at INTEGER, updated_at INTEGER)");
    return db;
  }
  const row = (id: string, timestamp: number, content = id) => ({ id, session_id: "s", speaker: "Speaker", content, timestamp });
  it("loads 100 rows in one statement and preserves text exactly", () => {
    const db = database();
    const content = "Quotes ' ; DROP TABLE transcriptions; -- \u0000 café 😀";
    const batch = buildSyncBatch("transcriptions", Array.from({ length: 100 }, (_, i) => row(String(i), 100, content)))!;
    db.run(batch.sql, batch.bind);
    expect(db.query("SELECT COUNT(*) AS n FROM transcriptions").get()).toEqual({ n: 100 });
    expect(db.query("SELECT content FROM transcriptions WHERE id = '1'").get()).toEqual({ content });
    db.close();
  });
  it("retains newer offline edits and normalizes legacy millisecond timestamps", () => {
    const db = database();
    db.run("INSERT INTO transcriptions VALUES ('edit', 's', 'Me', 'Offline edit', 1700000001000)");
    const batch = buildSyncBatch("transcriptions", [row("edit", 1700000000, "Stale"), row("new", 1700000002)])!;
    db.run(batch.sql, batch.bind);
    expect(db.query("SELECT content FROM transcriptions WHERE id = 'edit'").get()).toEqual({ content: "Offline edit" });
    const newer = buildSyncBatch("transcriptions", [row("edit", 1700000002, "Fresh")])!;
    db.run(newer.sql, newer.bind);
    expect(db.query("SELECT content FROM transcriptions WHERE id = 'edit'").get()).toEqual({ content: "Fresh" });
    db.close();
  });
  it("rolls back the entire statement on a bad row, leaving local writes intact", () => {
    const db = database();
    db.run("INSERT INTO transcriptions VALUES ('local', 's', 'Me', 'Saved', 1)");
    const batch = buildSyncBatch("transcriptions", [row("valid", 2), { ...row("invalid", 2), session_id: null }])!;
    expect(() => db.run(batch.sql, batch.bind)).toThrow();
    expect(db.query("SELECT id FROM transcriptions").all()).toEqual([{ id: "local" }]);
    db.close();
  });
  it("preserves equal-timestamp comments and applies strictly newer edits", () => {
    const db = database();
    const comment = { id: "c", account_id: "a", parent_id: null, author_email: "me@example.com", content: "Local", created_at: 1, updated_at: 2 };
    for (const record of [comment, { ...comment, content: "Stale" }]) {
      const batch = buildSyncBatch("account_comments", [record])!;
      db.run(batch.sql, batch.bind);
    }
    expect(db.query("SELECT content FROM account_comments").get()).toEqual({ content: "Local" });
    const batch = buildSyncBatch("account_comments", [{ ...comment, content: "Fresh", updated_at: 3 }])!;
    db.run(batch.sql, batch.bind);
    expect(db.query("SELECT content FROM account_comments").get()).toEqual({ content: "Fresh" });
    db.close();
  });
});


describe("bulk cache writes", () => {
  it("preserves omitted-column defaults and order across mixed record shapes", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT DEFAULT 'default')");
    const batches = buildInsertBatches("items", [{ id: "a", value: "first" }, { id: "b" }, { id: "a", value: "last" }]);
    db.transaction(() => { for (const batch of batches) db.run(batch.sql, batch.bind); })();
    expect(db.query("SELECT * FROM items ORDER BY id").all()).toEqual([{ id: "a", value: "last" }, { id: "b", value: "default" }]);
    db.close();
  });
  it("uses bounded statements and rolls back earlier chunks if a later chunk fails", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const records = Array.from({ length: 250 }, (_, i) => ({ id: String(i), value: i === 249 ? null : "value" }));
    const batches = buildInsertBatches("items", records);
    expect(batches.length).toBe(3);
    expect(batches.every((batch) => batch.bind.length <= 900)).toBe(true);
    expect(() => db.transaction(() => { for (const batch of batches) db.run(batch.sql, batch.bind); })()).toThrow();
    expect(db.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
    db.close();
  });
});
