import { beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
const dom = new Window({ url: "https://app.example.org" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: dom.CustomEvent });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
const rows = new Map<string, Record<string, any>>();
const meta = new Map<string, Record<string, any>>();
let failedStore = "";
let batchRows = 0;
const names = ["ACCOUNTS", "SESSIONS", "SESSION_NOTES", "ACCOUNT_NOTES", "TRANSCRIPTIONS", "PINNED_RESOURCES", "ACCOUNT_TASKS", "ACCOUNT_STAGE_TRANSITIONS", "ACCOUNT_COMMENTS", "TALK_TRACKS", "PEOPLE", "ACCOUNT_PEOPLE", "SESSION_PEOPLE", "SYNC_META", "VAULTS"];
const put = async (store: string, row: Record<string, any>) => {
  if (failedStore === store) throw new Error("write failed");
  rows.set(`${store}:${row.id}`, row);
};
mock.module("../../src/lib/sqlitedb", () => ({
  ...Object.fromEntries(names.map((name) => [`STORE_${name}`, name.toLowerCase()])),
  getById: async (store: string, id: string) => rows.get(`${store}:${id}`),
  getAll: async (store: string) => [...rows.entries()].filter(([key]) => key.startsWith(`${store}:`)).map(([, row]) => row),
  getAllByIndex: async () => [],
  put,
  putMany: async (store: string, records: Record<string, any>[]) => { for (const row of records) await put(store, row); },
  putSyncBatch: async (store: string, records: Record<string, any>[]) => { batchRows += records.length; for (const row of records) await put(store, row); },
  hasVaultData: async (vaultIds: string[]) => [...rows.entries()].some(([key, row]) => (key.startsWith("accounts:") || key.startsWith("sessions:")) && vaultIds.includes(row.vault_id)),
  getSyncMeta: async (entity: string) => meta.get(entity),
  setSyncMeta: async (record: Record<string, any>) => { meta.set(record.entity, record); },
  del: async (store: string, id: string) => { if (store === "sync_meta") meta.delete(id); else rows.delete(`${store}:${id}`); },
}));
const { syncEngine } = await import("../../src/lib/syncEngine");
const engine = syncEngine as any;
let requests: string[];
let snapshot: Record<string, any>;
let preview: Record<string, any>;
beforeEach(() => {
  rows.clear(); meta.clear(); requests = []; failedStore = ""; batchRows = 0;
  snapshot = { accounts: [], sessions: [], session_notes: [], account_notes: [], transcriptions: [], pinned_resources: [], talk_tracks: [], server_version: 100 };
  preview = { ...snapshot, accounts: [{ id: "a", name: "Account", vault_id: "v", created_at: 1, updated_at: 2 }], server_version: 0, bootstrap_preview: true };
  engine.startPromise = null;
  engine.actorContext = "me@example.com";
  engine.lastCookieStartKey = null;
  engine.lastCookieSyncAt = 0;
  engine.adminWorkspaceId = null;
  engine.httpBootstrapComplete = false;
  engine.wsReady = false;
  engine.authenticated = false;
  engine.fetchCookieActorContext = async () => "me@example.com";
  engine.connect = () => { engine.wsReady = true; };
  engine.fetchHeadSeq = async () => 0;
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = String(input); requests.push(url);
    return Response.json(url.includes("bootstrap_vault_id=") ? preview : url.endsWith("/vaults") ? { vaults: [] } : snapshot);
  }) as unknown as typeof fetch;
});

test("preview paints rows without advancing either history or realtime checkpoints", async () => {
  await engine.primeActiveWorkspace(["v", "other"]);
  expect(rows.has("accounts:a")).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("bootstrap_vault_id=v");
  expect(meta.has("__user_data_version")).toBe(false);
  expect(meta.has("__full_sync")).toBe(false);
  expect(meta.has("__server_seq")).toBe(false);
  expect(meta.has("__workspace_preview_pending")).toBe(true);
});

test("older servers cannot accidentally certify a full response as a preview", async () => {
  delete preview.bootstrap_preview;
  await engine.primeActiveWorkspace(["v"]);
  expect(rows.size).toBe(0);
  expect(meta.size).toBe(0);
});

test("full history follows a preview from zero and does not fetch duplicate vault snapshots", async () => {
  await engine.primeActiveWorkspace(["v"]);
  await engine.fullSync(["v"]);
  expect(requests.filter((url) => url.endsWith("/api/sync/user-data?since=0"))).toHaveLength(1);
  expect(requests.some((url) => url.endsWith("/full"))).toBe(false);
  expect(meta.get("__user_data_version")?.cursor).toBe("100");
  expect(meta.has("__workspace_preview_pending")).toBe(false);
});

test("failed batch cannot advance the cursor or expose omitted detail as empty", async () => {
  await engine.primeActiveWorkspace(["v"]);
  snapshot.transcriptions = [{ id: "t", session_id: "s", content: "words", speaker: "Me", timestamp: 1 }];
  failedStore = "transcriptions";
  await expect(engine.fetchAndApplyUserData(0, {})).rejects.toThrow("write failed");
  expect(meta.has("__user_data_version")).toBe(false);
  await expect(engine.ensurePreviewDetailsReady()).rejects.toThrow("still updating");
});

test("details wait for initial history, while a complete cached workspace reads immediately", async () => {
  let finish!: () => void;
  engine.startPromise = new Promise<void>((resolve) => { finish = resolve; });
  await engine.ensurePreviewDetailsReady(); // No preview marker: warm reads stay immediate.
  await engine.primeActiveWorkspace(["v"]);
  let ready = false;
  const detail = engine.ensurePreviewDetailsReady().then(() => { ready = true; });
  await Promise.resolve();
  expect(ready).toBe(false);
  meta.delete("__workspace_preview_pending");
  finish(); await detail;
  expect(ready).toBe(true);
});

test("large transcript collections use the batch path", async () => {
  snapshot.transcriptions = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), session_id: "s", speaker: "Me", content: "words", timestamp: i }));
  await engine.fetchAndApplyUserData(0, {});
  expect(batchRows).toBe(1000);
  expect(rows.size).toBe(1000);
});

test("an empty workspace gets one full pull, then incremental pulls on return", async () => {
  preview.accounts = [];
  await engine.startWithCookies(["v"], { activeVaultIds: ["v"] });
  expect(requests.filter((url) => url.endsWith("/user-data?since=0"))).toHaveLength(1);
  await engine.startWithCookies(["v"], { activeVaultIds: ["v"], force: true });
  expect(requests.filter((url) => url.endsWith("/user-data?since=0"))).toHaveLength(1);
  expect(requests.some((url) => url.endsWith("/user-data?since=100"))).toBe(true);
});
