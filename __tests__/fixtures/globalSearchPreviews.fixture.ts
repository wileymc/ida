import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import type { GlobalSearchResults } from "../../src/types";

const dom = new Window({ url: "http://localhost" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
localStorage.setItem("ida_workspace_config", JSON.stringify({ active_vaults: [{ vault_id: "vault" }] }));
const body = `${"Intro text. ".repeat(60)}Specific NEEDLE passage. ${"More context. ".repeat(30)}`;
const lexical = JSON.stringify({ root: { children: [
  { type: "paragraph", children: [{ type: "text", text: body }] },
] } });
const stores: Record<string, unknown[]> = {
  STORE_SESSIONS: [{ id: "session", title: "Meeting", vault_id: "vault" }],
  STORE_ACCOUNTS: [{ id: "account", name: "Company", vault_id: "vault" }],
  STORE_TRANSCRIPTIONS: [{ id: "transcript", session_id: "session", speaker: "User", content: body }],
  STORE_SESSION_NOTES: [{ id: "note", session_id: "session", title: "Notes", content: lexical }],
  STORE_ACCOUNT_NOTES: [{ id: "account-note", account_id: "account", title: "Notes", content: lexical }],
  STORE_ACCOUNT_TASKS: [{ id: "task", account_id: "account", title: "Follow up", details: body, status: "todo" }],
  STORE_PINNED_RESOURCES: [{ id: "pin", session_id: "session", title: "Reference", content: body }],
  STORE_TALK_TRACKS: [{ id: "track", title: "Pitch", content: lexical, vault_id: "vault" }],
};
mock.module("../../src/lib/sqlitedb", () => ({
  ...Object.fromEntries(Object.keys(stores).map((key) => [key, key])),
  searchAccountPeople: async (vaultIds: string[], query: string, limit: number) =>
    vaultIds.includes("vault") && query === "Taylor" && limit > 0 ? [{
      result_type: "account_person", id: "contact-link", title: "Taylor Reed",
      subtitle: "Company", content_preview: "Engineer", account_id: "account", timestamp: 1,
    }] : [],
  getAll: async (store: string) => stores[store] ?? [],
}));
localStorage.setItem("ida:web:doc-chat:threads", JSON.stringify([{ id: 101, title: "Research", vault_id: "vault" }]));
localStorage.setItem("ida:web:doc-chat:messages", JSON.stringify([{ thread_id: 101, content: body }]));
const { invoke } = await import("../../src/lib/platform");

test("browser global search previews include deep matches in every content category", async () => {
  const results = await invoke<GlobalSearchResults>("global_search", { query: "needle", limit: 20 });
  for (const group of [results.talk_tracks, results.notes, results.account_notes, results.tasks,
    results.pinned_resources, results.transcripts, results.research_threads]) {
    expect(group).toHaveLength(1);
    const preview = group[0].content_preview!;
    expect(preview).toContain("Specific NEEDLE passage.");
    expect(preview.startsWith("...")).toBe(true);
    expect(preview.endsWith("...")).toBe(true);
    expect(preview.length).toBeLessThan(180);
  }
});

test("title-only talk track matches retain an opening preview", async () => {
  const results = await invoke<GlobalSearchResults>("global_search", { query: "Pitch" });
  expect(results.talk_tracks).toHaveLength(1);
  expect(results.talk_tracks[0].content_preview).toStartWith("Intro text.");
});

test("browser global search includes the linked account on a people-only match", async () => {
  const results = await invoke<GlobalSearchResults>("global_search", { query: "Taylor", limit: 1 });
  expect(results.total_count).toBe(1);
  expect(results.account_people[0]).toMatchObject({
    result_type: "account_person", id: "contact-link", account_id: "account", subtitle: "Company",
  });
});
