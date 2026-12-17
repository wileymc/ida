import { describe, expect, it } from "bun:test";
import { mergeTalkTrackSnapshots } from "../src/lib/talkTrackMerge";

function crdt(fields: Record<string, { clock: number; actor: string }>): string {
  return JSON.stringify({ version: 1, fields });
}

describe("talk-track data-loss hardening", () => {
  it("keeps newer pasted content when an older snapshot arrives with a newer envelope timestamp", () => {
    const localContent = "pasted production talk track";
    const merged = mergeTalkTrackSnapshots(
      {
        id: "track-1",
        title: "Talk track",
        content: localContent,
        icon: null,
        sort_order: 0,
        vault_id: "vault-1",
        crdt_state: crdt({
          content: { clock: 205, actor: "device-a" },
          title: { clock: 100, actor: "device-a" },
        }),
        created_at: 50,
        updated_at: 205,
      },
      {
        id: "track-1",
        title: "Talk track",
        content: "old content",
        icon: null,
        sort_order: 0,
        vault_id: "vault-1",
        crdt_state: crdt({
          content: { clock: 180, actor: "device-b" },
          title: { clock: 100, actor: "device-a" },
        }),
        // Transport/server receipt time is newer than the actual content edit.
        updated_at: 300,
        created_at: 50,
      },
    );

    expect(merged.content).toBe(localContent);
    expect(merged.updated_at).toBe(300);
  });

  it("merges independent remote fields without replacing newer local content", () => {
    const merged = mergeTalkTrackSnapshots(
      {
        content: "local draft",
        title: "Old title",
        crdt_state: crdt({
          content: { clock: 20, actor: "device-a" },
          title: { clock: 10, actor: "device-a" },
        }),
        updated_at: 20,
      },
      {
        content: "stale draft",
        title: "New title",
        crdt_state: crdt({
          content: { clock: 15, actor: "device-b" },
          title: { clock: 25, actor: "device-b" },
        }),
        updated_at: 25,
      },
    );

    expect(merged.content).toBe("local draft");
    expect(merged.title).toBe("New title");
  });

  it("falls back to timestamps for legacy snapshots without field clocks", () => {
    const merged = mergeTalkTrackSnapshots(
      { content: "old", updated_at: 10 },
      { content: "new", updated_at: 11 },
    );

    expect(merged.content).toBe("new");
  });

  it("keeps explicit local empty content instead of treating it as no draft", async () => {
    const editorSource = await Bun.file("src/components/TalkTracksPage.tsx").text();

    expect(editorSource).toContain(
      "prevId !== null && didSwitchTracks && hasLocalContentEditsRef.current",
    );
    expect(editorSource).toContain(
      "trackId !== null && hasLocalContentEditsRef.current",
    );
    expect(editorSource).not.toContain(
      "trackId && editingContentRef.current",
    );
  });

  it("never replaces a locally edited open document with a sync snapshot", async () => {
    const editorSource = await Bun.file("src/components/TalkTracksPage.tsx").text();

    expect(editorSource).toContain("if (hasLocalContentEditsRef.current)");
    expect(editorSource).toContain(
      'logger.warn("sync-refresh: rejected conflicting remote content"',
    );
    expect(editorSource).toContain("createContentSavePayload(");
    expect(editorSource).toContain("saveVersion: ++contentSaveVersionRef.current");
  });

  it("persists talk-track content field clocks in the browser mutation path", async () => {
    const platformSource = await Bun.file("src/lib/platform.ts").text();
    const start = platformSource.indexOf('case "update_talk_track_content"');
    const end = platformSource.indexOf('case "update_talk_track_icon"', start);
    const handler = platformSource.slice(start, end);

    expect(handler).toContain("track.crdt_state = bumpCrdtFields(");
    expect(handler).toContain('["content"]');
    expect(handler).toContain("getBrowserCrdtActor()");
  });

  it("migrates existing browser databases to retain talk-track field clocks", async () => {
    const databaseSource = await Bun.file("src/lib/sqlitedb.ts").text();

    expect(databaseSource).toContain(
      "ALTER TABLE talk_tracks ADD COLUMN crdt_state TEXT;",
    );
  });
});
