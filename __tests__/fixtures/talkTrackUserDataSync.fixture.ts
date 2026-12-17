import { beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "https://app.example.org" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
const rows = new Map<string, Record<string, unknown>>();
const meta = new Map<string, { entity: string; cursor: string; last_sync_at: number }>();
let failWrite = false;
const storeNames = ["ACCOUNTS", "SESSIONS", "SESSION_NOTES", "ACCOUNT_NOTES", "TRANSCRIPTIONS",
  "PINNED_RESOURCES", "ACCOUNT_TASKS", "ACCOUNT_STAGE_TRANSITIONS", "ACCOUNT_COMMENTS",
  "TALK_TRACKS", "PEOPLE", "ACCOUNT_PEOPLE", "SESSION_PEOPLE"];
mock.module("../../src/lib/sqlitedb", () => ({
  ...Object.fromEntries(storeNames.map(name => [`STORE_${name}`, name.toLowerCase()])),
  getById: async (store: string, id: string) => rows.get(`${store}:${id}`),
  put: async (store: string, row: Record<string, unknown>) => {
    if (failWrite) throw new Error("disk write failed");
    rows.set(`${store}:${row.id}`, row);
  },
  del: async (store: string, id: string) => { rows.delete(`${store}:${id}`); },
  getSyncMeta: async (entity: string) => meta.get(entity),
  setSyncMeta: async (row: { entity: string; cursor: string; last_sync_at: number }) => {
    meta.set(row.entity, row);
  },
}));
const { syncEngine } = await import("../../src/lib/syncEngine");
// Exercise the production HTTP bootstrap and adapters; only storage/network are substituted.
const engine = syncEngine as unknown as {
  getPersistedUserDataCursor(): Promise<number>;
  fetchAndApplyUserData(since: number, init: RequestInit, adminWorkspaceId?: string): Promise<unknown>;
};
const track = (id: string, updated_at = 20) => ({
  id, title: id, content: `Content for ${id}`, vault_id: "ida", sort_order: 0,
  created_at: 10, updated_at,
});
let response: Record<string, unknown>;
let requestedUrl = "";
beforeEach(() => {
  rows.clear(); meta.clear(); failWrite = false;
  response = { accounts: [], sessions: [], session_notes: [], account_notes: [],
    transcriptions: [], pinned_resources: [], talk_tracks: [], deleted_talk_track_ids: [], server_version: 100 };
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    requestedUrl = String(url);
    return Response.json(response);
  }) as unknown as typeof fetch;
});

test("a warm browser with one track recovers all three despite an advanced legacy cursor", async () => {
  rows.set("talk_tracks:latest", track("latest", 90));
  meta.set("__user_data_version", { entity: "__user_data_version", cursor: "90", last_sync_at: 90 });
  response.talk_tracks = [track("pitch"), track("agents"), track("latest", 90)];
  const since = await engine.getPersistedUserDataCursor();
  expect(since).toBe(0);
  await engine.fetchAndApplyUserData(since, {});
  expect(requestedUrl).toEndWith("/api/sync/user-data?since=0");
  expect([...rows.keys()].sort()).toEqual(["talk_tracks:agents", "talk_tracks:latest", "talk_tracks:pitch"]);
  expect(await engine.getPersistedUserDataCursor()).toBe(100);
});

test("later deltas apply offline creates, edits, and deletions", async () => {
  response.talk_tracks = [track("pitch"), track("removed")];
  await engine.fetchAndApplyUserData(0, {});
  response.talk_tracks = [track("agents", 110), { ...track("pitch", 110), title: "New pitch" }];
  response.deleted_talk_track_ids = ["removed"];
  response.server_version = 110;
  await engine.fetchAndApplyUserData(await engine.getPersistedUserDataCursor(), {});
  expect(requestedUrl).toEndWith("?since=100");
  expect(rows.get("talk_tracks:pitch")?.title).toBe("New pitch");
  expect(rows.has("talk_tracks:agents")).toBe(true);
  expect(rows.has("talk_tracks:removed")).toBe(false);
});

test("recovery preserves a newer local content field while merging a remote title", async () => {
  const crdt = (content: number, title: number) => JSON.stringify({ version: 1, fields: {
    content: { clock: content, actor: "device" }, title: { clock: title, actor: "device" },
  } });
  rows.set("talk_tracks:pitch", { ...track("pitch", 30), content: "Unsynced draft", crdt_state: crdt(30, 10) });
  response.talk_tracks = [{ ...track("pitch", 40), title: "Remote title", crdt_state: crdt(20, 40) }];
  await engine.fetchAndApplyUserData(0, {});
  expect(rows.get("talk_tracks:pitch")?.content).toBe("Unsynced draft");
  expect(rows.get("talk_tracks:pitch")?.title).toBe("Remote title");
});

test("a failed track write cannot certify recovery or advance the cursor", async () => {
  response.talk_tracks = [track("pitch")];
  failWrite = true;
  await expect(engine.fetchAndApplyUserData(0, {})).rejects.toThrow("disk write failed");
  expect(meta.has("__talk_tracks_user_data_v1")).toBe(false);
  expect(meta.has("__user_data_version")).toBe(false);
  failWrite = false;
  await engine.fetchAndApplyUserData(await engine.getPersistedUserDataCursor(), {});
  expect(rows.has("talk_tracks:pitch")).toBe(true);
});

test("admin snapshots load talk tracks without certifying the normal user's cache", async () => {
  response.talk_tracks = [track("admin-track")];
  await engine.fetchAndApplyUserData(0, {}, "admin-workspace");
  expect(requestedUrl).toContain("/api/admin/workspaces/admin-workspace/data?since=0");
  expect(rows.has("talk_tracks:admin-track")).toBe(true);
  expect(meta.size).toBe(0);
});

test("legacy responses without talk tracks do not certify completeness", async () => {
  delete response.talk_tracks;
  delete response.deleted_talk_track_ids;
  await engine.fetchAndApplyUserData(0, {});
  expect(await engine.getPersistedUserDataCursor()).toBe(0);
});
