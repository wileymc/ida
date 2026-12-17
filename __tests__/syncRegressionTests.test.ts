import { describe, expect, it } from "bun:test";
import { nextMonotonicUpdatedAt, normalizeId } from "../src/lib/platform";

/**
 * SH-012: Regression tests for critical sync scenarios.
 *
 * These tests lock in the reliability gains from SH-000 through SH-011
 * by verifying the behavioral contracts that prevent previously-encountered
 * sync failures from reoccurring.
 *
 * Categories:
 *   1. Title edit persist-after-refresh (task + talk_track)
 *   2. Cross-tab propagation (task status/assignee/title, note edit, comment edit)
 *   3. Same-second update conflict handling
 *   4. Hard-delete fanout + catchup
 */

// Source files for structural contract verification
const platformSrc = await Bun.file("src/lib/platform.ts").text();
const syncEngineSrc = await Bun.file("src/lib/syncEngine.ts").text();
const entityRegistrySrc = await Bun.file("src/lib/entityRegistry.ts").text();
const appSrc = await Bun.file("src/App.tsx").text();
const allAccountsTasksSrc = await Bun.file("src/components/AllAccountsTasks.tsx").text();
const allAccountsTasksCss = await Bun.file("src/components/AllAccountsTasks.css").text();
const routerSrc = await Bun.file("src/router.tsx").text();
const accountNoteEditorSrc = await Bun.file("src/components/AccountNoteEditor.tsx").text();
const notesEditorSrc = await Bun.file("src/components/NotesEditor.tsx").text();
const useAccountsQuerySrc = await Bun.file("src/hooks/queries/useAccountsQuery.ts").text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();
const tauriRealtimeSrc = await Bun.file("src-tauri/src/realtime.rs").text();
const tauriSyncSrc = await Bun.file("src-tauri/src/sync.rs").text();
const tauriProfilesSrc = await Bun.file("src-tauri/src/profiles.rs").text();
const serverRealtimeSrc = await Bun.file("server/src/realtime.rs").text();
const serverSyncSrc = await Bun.file("server/src/sync.rs").text();
const serverOauthSrc = await Bun.file("server/src/oauth.rs").text();
const serverDbSrc = await Bun.file("server/src/db.rs").text();
const serverDbRealtimeSrc = await Bun.file("crates/sync/src/postgres/mod.rs").text();
const foundationSchemaSrc = await Bun.file("crates/sync/src/postgres/schema.sql").text();
const serverDbMigrationsSrc = await Bun.file("server/src/db/migrations.rs").text();
const syncCrateSrc = await Bun.file("sync/src/lib.rs").text();
const tauriQuerySyncSrc = await Bun.file("src/components/TauriQuerySync.tsx").text();

// =========================================================================
// 1. Title edit persist-after-refresh (task + talk_track)
// =========================================================================

describe("Title edit persist-after-refresh", () => {
  describe("account_task title update", () => {
    it("update_account_task writes to local store before sending mutation", () => {
      // The platform handler must write to localdb.put BEFORE syncEngine.sendMutation
      const caseStart = platformSrc.indexOf('case "update_account_task"');
      const caseEnd = platformSrc.indexOf('case "update_task_assignees"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      const putIdx = handler.indexOf("await localdb.put(localdb.STORE_ACCOUNT_TASKS, task)");
      const sendIdx = handler.indexOf("await syncEngine.sendMutation(");
      expect(putIdx).toBeGreaterThan(-1);
      expect(sendIdx).toBeGreaterThan(-1);
      expect(putIdx).toBeLessThan(sendIdx);
    });

    it("task mutation uses monotonic updated_at, not raw Date.now()", () => {
      const caseStart = platformSrc.indexOf('case "update_account_task"');
      const caseEnd = platformSrc.indexOf('case "update_task_assignees"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("nextMonotonicUpdatedAt(existing?.updated_at)");
      expect(handler).not.toContain("Math.floor(Date.now() / 1000)");
    });

    it("task mutation includes title in the wire data", () => {
      const caseStart = platformSrc.indexOf('case "update_account_task"');
      const caseEnd = platformSrc.indexOf('case "update_task_assignees"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("title: task.title");
      expect(handler).toContain('action: "update"');
    });

    it("task entity adapter has correct store and query domains for refresh", () => {
      const taskAdapterStart = entityRegistrySrc.indexOf('entityType: "account_task"');
      const taskAdapterEnd = entityRegistrySrc.indexOf("}", taskAdapterStart + 50);
      const section = entityRegistrySrc.slice(taskAdapterStart, taskAdapterEnd);

      expect(section).toContain("account_tasks");
    });
  });

  describe("talk_track title update", () => {
    it("update_talk_track_title writes to local store before sending mutation", () => {
      const caseStart = platformSrc.indexOf('case "update_talk_track_title"');
      const caseEnd = platformSrc.indexOf('case "update_talk_track_content"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      const putIdx = handler.indexOf("await localdb.put(localdb.STORE_TALK_TRACKS, track)");
      const sendIdx = handler.indexOf("await syncEngine.sendMutation(");
      expect(putIdx).toBeGreaterThan(-1);
      expect(sendIdx).toBeGreaterThan(-1);
      expect(putIdx).toBeLessThan(sendIdx);
    });

    it("talk_track title mutation uses monotonic updated_at", () => {
      const caseStart = platformSrc.indexOf('case "update_talk_track_title"');
      const caseEnd = platformSrc.indexOf('case "update_talk_track_content"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("nextMonotonicUpdatedAt(track.updated_at)");
      expect(handler).not.toContain("Math.floor(Date.now() / 1000)");
    });

    it("talk_track title mutation sends updated_at in wire data", () => {
      const caseStart = platformSrc.indexOf('case "update_talk_track_title"');
      const caseEnd = platformSrc.indexOf('case "update_talk_track_content"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("updated_at: now");
      expect(handler).toContain('action: "update"');
    });

    it("full sync merges talk tracks non-destructively (local wins if newer)", () => {
      // syncVaultTalkTracks must skip server records when local has newer updated_at
      const methodStart = syncEngineSrc.indexOf("private async syncVaultTalkTracks");
      const methodEnd = syncEngineSrc.indexOf("private async applyUserData");
      const method = syncEngineSrc.slice(methodStart, methodEnd);

      expect(method).toContain("local.updated_at >= track.updated_at");
      expect(method).toContain("continue");
    });

    it("browser list_talk_tracks only returns active-vault rows", () => {
      const caseStart = platformSrc.indexOf('case "list_talk_tracks"');
      const caseEnd = platformSrc.indexOf('case "create_talk_track"');
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(platformSrc).toContain("function isWithinActiveVaultScope");
      expect(handler).toMatch(
        /\.filter\(\s*\(track\) => isWithinActiveVaultScope\(track\.vault_id\),?\s*\)/,
      );
    });

    it("desktop talk track commands require and pass the active vault", () => {
      const commandStart = tauriLibSrc.indexOf("async fn list_talk_tracks");
      const commandEnd = tauriLibSrc.indexOf("#[tauri::command]", commandStart + 1);
      const command = tauriLibSrc.slice(commandStart, commandEnd);

      expect(command).toContain("require_primary_active_workspace_vault_id");
      expect(command).toContain("db.list_talk_tracks_for_vault(Some(active_vault_id.as_str()))");
    });

    it("desktop talk track database helpers filter by vault_id", () => {
      expect(tauriLibSrc).toContain("create_talk_track_for_vault(title, Some(active_vault_id.as_str()))");
      expect(tauriLibSrc).toContain("get_talk_track_for_vault(&id, Some(active_vault_id.as_str()))");
      expect(tauriLibSrc).toContain("delete_talk_track_for_vault(&id, Some(active_vault_id.as_str()))");
      expect(tauriLibSrc).toContain("reorder_talk_tracks_for_vault(ids, Some(active_vault_id.as_str()))");
      expect(tauriSessionsSrc).toContain("WHERE id = ?1 AND vault_id = ?2");
      expect(tauriSessionsSrc).toContain("WHERE id = ?4 AND vault_id = ?5");
      expect(tauriSessionsSrc).toContain("DELETE FROM talk_tracks WHERE id = ?1 AND vault_id = ?2");
    });

    it("manual desktop sync forces a user-data snapshot to recover missing older rows", () => {
      const syncStart = tauriSyncSrc.indexOf("pub async fn trigger_sync_internal");
      const syncEnd = tauriSyncSrc.indexOf("let now = std::time::SystemTime::now()", syncStart);
      const method = tauriSyncSrc.slice(syncStart, syncEnd);

      expect(method).toContain("let force_snapshot_user_data = matches!(source, SyncTriggerSource::Manual);");
      expect(method).toContain("if force_snapshot_user_data || user_data_sync_version == 0");
      expect(tauriSyncSrc).toContain("trigger_sync_internal(handle.clone(), &state, false, SyncTriggerSource::Background)");
    });

    it("audits full snapshots and retries locally acknowledged accounts missing from cloud", () => {
      const snapshotStart = tauriSyncSrc.indexOf("async fn snapshot_pull_user_data_internal");
      const snapshotEnd = tauriSyncSrc.indexOf("async fn incremental_pull_user_data_internal", snapshotStart);
      const snapshotMethod = tauriSyncSrc.slice(snapshotStart, snapshotEnd);

      expect(snapshotMethod).toContain("snapshot_account_ids");
      expect(snapshotMethod).toContain("mark_accounts_unsynced(&missing_account_ids)");
      expect(tauriSessionsSrc).toContain("pub fn mark_accounts_unsynced(&self, ids: &[String])");
    });

    it("marks only account ids explicitly acknowledged by the server", () => {
      expect(serverSyncSrc).toContain("pub account_ids_synced: Vec<String>");
      expect(serverSyncSrc).toContain("account_ids_synced,");
      expect(tauriSyncSrc).toContain("&response.account_ids_synced");
      expect(tauriSyncSrc).not.toContain("mark_accounts_synced(&account_ids");
    });
  });

  describe("applyUpsert persists inbound deltas for refresh", () => {
    it("applyUpsert uses entity adapter fromWireData then db.put", () => {
      const upsertStart = syncEngineSrc.indexOf("private async applyUpsert(");
      const upsertEnd = syncEngineSrc.indexOf("private async applyDelete(");
      const method = syncEngineSrc.slice(upsertStart, upsertEnd);

      expect(method).toContain("adapter.fromWireData(id, data)");
      expect(method).toContain("db.put(adapter.storeName, record)");
    });
  });
});

// =========================================================================
// 2. Cross-tab propagation (task status/assignee/title, note, comment)
// =========================================================================

describe("Cross-tab propagation", () => {
  describe("sync-data-changed event dispatching", () => {
    it("applyDelta dispatches ida:sync-data-changed with query domains", () => {
      const deltaStart = syncEngineSrc.indexOf("private async applyDelta(");
      const deltaEnd = syncEngineSrc.indexOf("private async rehydrateTalkTracksFromServer");
      const method = syncEngineSrc.slice(deltaStart, deltaEnd);

      expect(method).toContain('new CustomEvent("ida:sync-data-changed"');
      expect(method).toContain("adapter.queryDomains");
    });

    it("full sync dispatches sync-data-changed for all domains", () => {
      const cookieSyncStart = syncEngineSrc.indexOf("async startWithCookies(");
      const cookieSyncEnd = syncEngineSrc.indexOf("/** Stop the sync engine");
      const method = syncEngineSrc.slice(cookieSyncStart, cookieSyncEnd);

      expect(method).toContain('new CustomEvent("ida:sync-data-changed"');
      expect(method).toContain('"account_tasks"');
      expect(method).toContain('"account_notes"');
      expect(method).toContain('"account_comments"');
      expect(method).toContain('"talk_tracks"');
    });
  });

  describe("task status/assignee/title propagation via entity registry", () => {
    it("account_task adapter has queryDomains for invalidation", () => {
      const adapterStart = entityRegistrySrc.indexOf('entityType: "account_task"');
      const adapterEnd = entityRegistrySrc.indexOf("registerEntity", adapterStart + 50);
      const section = entityRegistrySrc.slice(adapterStart, adapterEnd);

      expect(section).toContain("queryDomains:");
      expect(section).toContain("account_tasks");
    });

    it("account_task fromWireData handles status field", () => {
      const adapterStart = entityRegistrySrc.indexOf('entityType: "account_task"');
      const adapterEnd = entityRegistrySrc.indexOf("registerEntity", adapterStart + 50);
      const section = entityRegistrySrc.slice(adapterStart, adapterEnd);

      expect(section).toContain("status:");
      expect(section).toContain("title:");
      expect(section).toContain("assignees:");
    });
  });

  describe("note edit propagation", () => {
    it("account_note adapter is registered with queryDomains", () => {
      const adapterStart = entityRegistrySrc.indexOf('entityType: "account_note"');
      const adapterEnd = entityRegistrySrc.indexOf("registerEntity", adapterStart + 50);
      const section = entityRegistrySrc.slice(adapterStart, adapterEnd);

      expect(section).toContain("queryDomains:");
      expect(section).toContain("account_notes");
    });

    it("TauriQuerySync invalidates account_notes domain", () => {
      expect(tauriQuerySyncSrc).toContain("account_notes");
    });

    it("session note realtime refresh does not wedge the in-flight guard when deferred", () => {
      const refreshStart = notesEditorSrc.indexOf(
        "const refreshSessionNoteFromSync = useCallback",
      );
      const refreshEnd = notesEditorSrc.indexOf(
        "  useEffect(() => {\n    if (!sessionId)",
        refreshStart,
      );
      const refresh = notesEditorSrc.slice(refreshStart, refreshEnd);

      const deferIdx = refresh.indexOf("if (shouldDeferSyncRefresh())");
      const inFlightSetIdx = refresh.indexOf("syncRefreshInFlightRef.current = true");

      expect(deferIdx).toBeGreaterThan(-1);
      expect(inFlightSetIdx).toBeGreaterThan(-1);
      expect(deferIdx).toBeLessThan(inFlightSetIdx);
      expect(refresh).toContain("syncRefreshQueuedRef.current = true");
      expect(refresh).toContain("syncRefreshRetryTimeoutRef.current = setTimeout");
      const retryRearms =
        refresh.match(
          /if \(shouldDeferSyncRefresh\(\)\) \{\s+void refreshSessionNoteFromSync\(\);\s+return;\s+\}/g,
        ) ?? [];
      expect(retryRearms.length).toBeGreaterThanOrEqual(2);
    });

    it("TauriQuerySync invalidates account pinned resource queries", () => {
      const invalidationStart = tauriQuerySyncSrc.indexOf(
        'hasAnyDomain(\n        "account_notes"',
      );
      const invalidationEnd = tauriQuerySyncSrc.indexOf(
        'if (hasAnyDomain("people"))',
        invalidationStart,
      );
      const invalidationBlock = tauriQuerySyncSrc.slice(
        invalidationStart,
        invalidationEnd,
      );

      expect(invalidationBlock).toContain("pinned_resources");
      expect(invalidationBlock).toContain(
        'query.queryKey[1] === "pinnedResources"',
      );
    });

    it("browser get_account_notes returns newest note first", () => {
      const caseStart = platformSrc.indexOf('case "get_account_notes"');
      const caseEnd = platformSrc.indexOf('// ---- Notes ----', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("notes.sort((a, b) => {");
      expect(handler).toContain("(b.updated_at ?? 0) - (a.updated_at ?? 0)");
      expect(handler).toContain("(b.created_at ?? 0) - (a.created_at ?? 0)");
    });

    it("account note editor persists empty existing notes without creating blank new notes", () => {
      const onChangeStart = accountNoteEditorSrc.indexOf(
        "const onChange = useCallback",
      );
      const onChangeEnd = accountNoteEditorSrc.indexOf(
        "// Flush pending save on unmount",
        onChangeStart,
      );
      const onChange = accountNoteEditorSrc.slice(onChangeStart, onChangeEnd);

      expect(onChange).toContain("normalizedContent === lastLoadedContentRef.current");
      expect(onChange).toContain("hasMeaningfulEditorContent");
      expect(onChange).toContain("const currentNoteId = noteIdRef.current");
      expect(onChange).toContain("if (isEmpty && !currentNoteId)");
      expect(onChange).toContain("skipping empty account note autosave without existing note");
      expect(onChange).toContain("noteIdAtSave: currentNoteId");
    });

    it("account note query hooks use string UUID note ids", () => {
      expect(useAccountsQuerySrc).toContain(
        'invoke<{ id: string; content: string; title?: string | null }[]>("get_account_notes"',
      );
      expect(useAccountsQuerySrc).toContain("noteId?: string | null");
      expect(useAccountsQuerySrc).toContain('invoke<string>("save_account_note"');
    });

    it("account note create paths use UUID v7 entity ids", () => {
      const browserStart = platformSrc.indexOf('case "save_account_note"');
      const browserEnd = platformSrc.indexOf('case "add_pinned_resource"', browserStart);
      const browserHandler = platformSrc.slice(browserStart, browserEnd);

      const desktopStart = tauriSessionsSrc.indexOf("pub fn save_account_note(");
      const desktopEnd = tauriSessionsSrc.indexOf(
        "// ==================== Cloud Sync Methods ====================",
        desktopStart,
      );
      const desktopHandler = tauriSessionsSrc.slice(desktopStart, desktopEnd);

      expect(platformSrc).toContain("function createUuidV7()");
      expect(browserHandler).toContain("noteId = createUuidV7()");
      expect(browserHandler).not.toContain("noteId = crypto.randomUUID()");
      expect(desktopHandler).toContain("Uuid::now_v7().to_string()");
      expect(desktopHandler).not.toContain("Uuid::new_v4().to_string()");
    });

    it("server calendar attendee ingestion preserves existing person display names", () => {
      const methodStart = serverOauthSrc.indexOf(
        "async fn ingest_calendar_attendees_for_session",
      );
      const methodEnd = serverOauthSrc.indexOf(
        "async fn get_or_create_account_for_domain",
        methodStart,
      );
      const method = serverOauthSrc.slice(methodStart, methodEnd);

      const existingLookupIdx = method.indexOf(
        ".get_person_by_email(vault_id, &canonical_email)",
      );
      const upsertIdx = method.indexOf(".upsert_person_if_changed(");

      expect(existingLookupIdx).toBeGreaterThan(-1);
      expect(upsertIdx).toBeGreaterThan(-1);
      expect(existingLookupIdx).toBeLessThan(upsertIdx);
      expect(method).toContain("existing_display_name");
      expect(method).toContain("let name_for_upsert = existing_display_name");
      expect(method).toContain(".unwrap_or(display_name.as_str())");
      expect(method).toContain("Some(name_for_upsert)");
    });
  });

  describe("browser OPFS bootstrap recovery", () => {
    it("does not use the cookie sync cooldown when local bootstrap state is missing", () => {
      const methodStart = syncEngineSrc.indexOf("async startWithCookies(");
      const methodEnd = syncEngineSrc.indexOf(
        "/** Stop the sync engine",
        methodStart,
      );
      const method = syncEngineSrc.slice(methodStart, methodEnd);

      expect(method).toContain("recentlySyncedSameVaults");
      expect(method).toContain(
        "await this.hasLocalBootstrapState(activeVaultIds)",
      );
      expect(method).toContain("forcing bootstrap sync");
    });

    it("local bootstrap state checks both active-vault data and persisted sync markers", () => {
      const methodStart = syncEngineSrc.indexOf(
        "private async hasLocalBootstrapState",
      );
      const methodEnd = syncEngineSrc.indexOf(
        "// -----------------------------------------------------------------------",
        methodStart,
      );
      const method = syncEngineSrc.slice(methodStart, methodEnd);

      expect(method).toContain("await this.hasVaultScopedLocalData(vaultIds)");
      expect(method).toContain('__full_sync');
      expect(method).toContain('__user_data_version');
    });
  });

  describe("comment edit propagation", () => {
    it("account_comment adapter is registered with queryDomains", () => {
      const adapterStart = entityRegistrySrc.indexOf('entityType: "account_comment"');
      const adapterEnd = entityRegistrySrc.indexOf("registerEntity", adapterStart + 50);
      const section = entityRegistrySrc.slice(adapterStart, adapterEnd);

      expect(section).toContain("queryDomains:");
      expect(section).toContain("account_comments");
    });

    it("TauriQuerySync invalidates account_comments domain", () => {
      expect(tauriQuerySyncSrc).toContain("account_comments");
    });
  });

  describe("echo suppression prevents duplicate local application", () => {
    it("applyDelta skips messages with own origin_connection_id", () => {
      const deltaStart = syncEngineSrc.indexOf("private async applyDelta(");
      const deltaEnd = syncEngineSrc.indexOf("private async rehydrateTalkTracksFromServer");
      const method = syncEngineSrc.slice(deltaStart, deltaEnd);

      expect(method).toContain("origin_connection_id");
      expect(method).toContain("this.connectionId");
      expect(method).toContain("return");
    });

    it("applyDelta does not suppress by shared device_id (cross-tab safe)", () => {
      const deltaStart = syncEngineSrc.indexOf("private async applyDelta(");
      const deltaEnd = syncEngineSrc.indexOf("private async rehydrateTalkTracksFromServer");
      const method = syncEngineSrc.slice(deltaStart, deltaEnd);

      expect(method).not.toContain("device_id === this.deviceId");
    });
  });

  describe("domain-driven invalidation infrastructure", () => {
    it("queryKeyMatchesAnySegment helper exists for batch matching", () => {
      expect(tauriQuerySyncSrc).toContain("queryKeyMatchesAnySegment");
    });

    it("TauriQuerySync handles account_tasks domain", () => {
      expect(tauriQuerySyncSrc).toContain("account_tasks");
    });

    it("TauriQuerySync handles talk_tracks domain", () => {
      expect(tauriQuerySyncSrc).toContain("talk_tracks");
    });
  });
});

// =========================================================================
// 2b. Profile-scoped workspace restoration
// =========================================================================

describe("Profile-scoped workspace restoration", () => {
  it("persists the last active vault in profile-scoped storage", () => {
    expect(tauriProfilesSrc).toContain("const LAST_ACTIVE_VAULT_FILE: &str = \"last_active_vault.json\"");
    expect(tauriProfilesSrc).toContain("pub fn save_last_active_vault(profile_dir: &Path, vault_id: Option<&str>) -> Result<()> {");
    expect(tauriLibSrc).toContain("profiles::save_last_active_vault(&profile_dir, active_vault_id.as_deref())");
  });

  it("switch_active_profile restores the switched user's saved vault or clears stale selection", () => {
    const fnStart = tauriLibSrc.indexOf("fn switch_active_profile(");
    const fnEnd = tauriLibSrc.indexOf("// =============================================================================\n// Acronym Management Commands");
    const fnBody = tauriLibSrc.slice(fnStart, fnEnd);

    expect(fnBody).toContain("let restored_active_vault_id = profiles::load_last_active_vault(&scoped_dir);");
    expect(fnBody).toContain("manager.get_vault(&vault_id).is_ok()");
    expect(fnBody).toContain("manager\n            .set_active_vaults(next_active_vaults.clone())");
    expect(fnBody).toContain("\"workspace-vault-changed\"");
  });
});

describe("Account people deletion", () => {
  it("desktop delete_account_person_link is scoped to the requested vault and syncs a tombstone", () => {
    const commandStart = tauriLibSrc.indexOf("async fn delete_account_person_link");
    const commandEnd = tauriLibSrc.indexOf("#[tauri::command]", commandStart + 1);
    const command = tauriLibSrc.slice(commandStart, commandEnd);

    expect(command).toContain("vault_id: String");
    expect(command).toContain("delete_account_person_for_vault(&id, &vault_id)");
    expect(command).toContain('db.add_tombstone("account_person", &id)');
  });

  it("desktop account-session backfills do not resurrect soft-deleted account_people links", () => {
    const accountBackfillStart = tauriSessionsSrc.indexOf("pub fn backfill_account_people_from_account_sessions");
    const accountBackfill = tauriSessionsSrc.slice(
      accountBackfillStart,
      tauriSessionsSrc.indexOf("// ── SessionPerson", accountBackfillStart),
    );

    expect(accountBackfill).toContain("SELECT 1 FROM account_people");
    expect(accountBackfill).not.toContain("AND deleted = 0");
    expect(accountBackfill).toContain("if link_exists.is_some() {");
  });

  it("browser calendar people backfill delegates to the server attendee ingestion path", () => {
    const syncStart = platformSrc.indexOf('case "sync_calendar_event_times"');
    const syncEnd = platformSrc.indexOf('case "get_session_by_calendar_event_id"', syncStart);
    const syncHandler = platformSrc.slice(syncStart, syncEnd);
    const autoLinkStart = platformSrc.indexOf('case "auto_link_calendar_events"');
    const autoLinkEnd = platformSrc.indexOf(
      'case "auto_link_calendar_events_for_session"',
      autoLinkStart,
    );
    const autoLinkHandler = platformSrc.slice(autoLinkStart, autoLinkEnd);
    const ingestStart = serverOauthSrc.indexOf(
      "async fn ingest_calendar_attendees_for_session",
    );
    const ingestEnd = serverOauthSrc.indexOf(
      "async fn get_or_create_account_for_domain",
      ingestStart,
    );
    const ingest = serverOauthSrc.slice(ingestStart, ingestEnd);

    expect(platformSrc).not.toContain(
      "async function ingestBrowserCalendarAttendeesForSession",
    );
    expect(syncHandler).toContain('await runBrowserServerCalendarSync("sync"');
    expect(autoLinkHandler).toContain(
      'await runBrowserServerCalendarSync(\n            "auto-link"',
    );
    expect(ingest).toContain(".upsert_person_if_changed(");
    expect(ingest).toContain(".upsert_session_person_if_changed(");
    expect(ingest).toContain(".upsert_account_person_if_changed(");
  });
});

// =========================================================================
// 3. Same-second update conflict handling
// =========================================================================

describe("Same-second update conflict handling", () => {
  describe("nextMonotonicUpdatedAt behavioral tests", () => {
    it("prevents same-second collision: returns previous+1 when now === previous", () => {
      const now = Math.floor(Date.now() / 1000);
      const result = nextMonotonicUpdatedAt(now);
      expect(result).toBe(now + 1);
    });

    it("handles rapid sequential edits (10 within one second)", () => {
      const results: number[] = [];
      let prev: number | undefined;
      for (let i = 0; i < 10; i++) {
        const next = nextMonotonicUpdatedAt(prev);
        results.push(next);
        prev = next;
      }
      // Every subsequent value must be strictly greater
      for (let i = 1; i < results.length; i++) {
        expect(results[i]).toBeGreaterThan(results[i - 1]);
      }
    });

    it("timestamps remain in unix seconds range (not milliseconds)", () => {
      const result = nextMonotonicUpdatedAt();
      expect(result).toBeLessThan(10_000_000_000);
      expect(result).toBeGreaterThan(1_000_000_000);
    });

    it("handles edge case: previous is far in the future", () => {
      const future = Math.floor(Date.now() / 1000) + 999999;
      const result = nextMonotonicUpdatedAt(future);
      expect(result).toBe(future + 1);
    });
  });

  describe("monotonic helper used in all mutable entity update paths", () => {
    it("update_account_task uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "update_account_task"');
      const caseEnd = platformSrc.indexOf('case "update_task_assignees"');
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("update_task_assignees uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "update_task_assignees"');
      const caseEnd = platformSrc.indexOf('case "delete_account_task"');
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("update_talk_track_title uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "update_talk_track_title"');
      const caseEnd = platformSrc.indexOf('case "update_talk_track_content"');
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("update_talk_track_content uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "update_talk_track_content"');
      const caseEnd = platformSrc.indexOf('case "update_talk_track_icon"');
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("save_session_note (update path) uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "save_session_note"');
      const caseEnd = platformSrc.indexOf("case ", platformSrc.indexOf('case "save_session_note"') + 30);
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("save_account_note (update path) uses nextMonotonicUpdatedAt", () => {
      const caseStart = platformSrc.indexOf('case "save_account_note"');
      const caseEnd = platformSrc.indexOf("case ", platformSrc.indexOf('case "save_account_note"') + 30);
      expect(platformSrc.slice(caseStart, caseEnd)).toContain("nextMonotonicUpdatedAt");
    });

    it("no direct Math.floor(Date.now()/1000) in update paths", () => {
      // Check update_account_task doesn't use raw timestamp
      const taskStart = platformSrc.indexOf('case "update_account_task"');
      const taskEnd = platformSrc.indexOf('case "update_task_assignees"');
      const taskHandler = platformSrc.slice(taskStart, taskEnd);
      expect(taskHandler).not.toContain("Math.floor(Date.now()");

      // Check update_talk_track_title doesn't use raw timestamp
      const ttStart = platformSrc.indexOf('case "update_talk_track_title"');
      const ttEnd = platformSrc.indexOf('case "update_talk_track_content"');
      const ttHandler = platformSrc.slice(ttStart, ttEnd);
      expect(ttHandler).not.toContain("Math.floor(Date.now()");
    });
  });

  describe("server updated_at conflict resolution", () => {
    it("full sync non-destructive merge compares updated_at", () => {
      const mergeSection = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async syncVaultTalkTracks"),
        syncEngineSrc.indexOf("private async applyUserData"),
      );
      expect(mergeSection).toContain("local.updated_at >= track.updated_at");
    });
  });
});

// =========================================================================
// 4. Hard-delete fanout + catchup
// =========================================================================

describe("Hard-delete fanout + catchup", () => {
  describe("session create mutation path", () => {
    it("browser create_session enqueues a session create mutation", () => {
      const caseStart = platformSrc.indexOf('case "create_session"');
      const caseEnd = platformSrc.indexOf('case "create_vault"', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("await syncEngine.sendMutation({");
      expect(handler).toContain('type: "session"');
      expect(handler).toContain('action: "create"');
      expect(handler).toContain("vault_id: vaultId");
    });

    it("browser create_session uses second-based timestamps and resolved active vault", () => {
      const caseStart = platformSrc.indexOf('case "create_session"');
      const caseEnd = platformSrc.indexOf('case "create_vault"', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("const now = Math.floor(Date.now() / 1000)");
      expect(handler).toContain("const vaultId = await resolvePrimaryActiveVaultId()");
    });
  });

  describe("session title update mutation path", () => {
    it("browser update_session_title emits session update mutation with monotonic updated_at", () => {
      const caseStart = platformSrc.indexOf('case "update_session_title"');
      const caseEnd = platformSrc.indexOf('case "delete_session"', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("const now = nextMonotonicUpdatedAt(existing.updated_at)");
      expect(handler).toContain("await syncEngine.sendMutation({");
      expect(handler).toContain('type: "session"');
      expect(handler).toContain('action: "update"');
    });
  });

  describe("session delete mutation path", () => {
    it("browser delete_session sends sync delete mutation and emits invalidation", () => {
      const caseStart = platformSrc.indexOf('case "delete_session"');
      const caseEnd = platformSrc.indexOf('case "save_pinned_resource"', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("await syncEngine.sendMutation({");
      expect(handler).toContain('type: "session"');
      expect(handler).toContain('action: "delete"');
      expect(handler).toContain('new CustomEvent("ida:sync-data-changed"');
      expect(handler).toContain('"sessions"');
    });
  });

  describe("pinned resource mutation paths", () => {
    it("browser pinned resource create/update paths emit second-based updated_at", () => {
      const saveSessionStart = platformSrc.indexOf('case "save_pinned_resource"');
      const saveAccountStart = platformSrc.indexOf('case "save_account_pinned_resource"');
      const deleteStart = platformSrc.indexOf('case "delete_pinned_resource"');
      const updateStart = platformSrc.indexOf('case "update_pinned_resource_title"');
      const createHandler = platformSrc.slice(saveSessionStart, saveAccountStart);
      const accountHandler = platformSrc.slice(saveAccountStart, deleteStart);
      const updateHandler = platformSrc.slice(updateStart, platformSrc.indexOf('case "create_account"', updateStart));

      expect(createHandler).toContain("const now = nextMonotonicUpdatedAt(existing?.updated_at)");
      expect(createHandler).toContain("updated_at: now");
      expect(accountHandler).toContain("const now = nextMonotonicUpdatedAt(existing?.updated_at)");
      expect(accountHandler).toContain("updated_at: now");
      expect(updateHandler).toContain("const now = nextMonotonicUpdatedAt(existing.updated_at)");
      expect(updateHandler).toContain("existing.updated_at = now");
      expect(updateHandler).toContain("existing.timestamp = now");
    });

    it("browser account pinned resources use canonical account ids for route slugs", () => {
      const getStart = platformSrc.indexOf('case "get_account_pinned_resources"');
      const getEnd = platformSrc.indexOf(
        'case "get_recent_account_pinned_resources"',
        getStart,
      );
      const saveAccountStart = platformSrc.indexOf(
        'case "save_account_pinned_resource"',
      );
      const deleteStart = platformSrc.indexOf('case "delete_pinned_resource"');
      const getHandler = platformSrc.slice(getStart, getEnd);
      const saveHandler = platformSrc.slice(saveAccountStart, deleteStart);

      expect(getHandler).toContain(
        "const candidateAccountKeys = new Set<string>([accountIdOrSlug])",
      );
      expect(getHandler).toContain("candidateAccountKeys.add(acct.id)");
      expect(getHandler).toContain("candidateAccountKeys.add(acct.slug)");
      expect(saveHandler).toContain(
        "const account = await getLocalAccountByIdOrSlug(accountIdOrSlug)",
      );
      expect(saveHandler).toContain("account_id: account.id");
    });
  });

  describe("account create dedupe path", () => {
    it("manual and calendar account creation derive the same workspace-domain id", () => {
      const caseStart = platformSrc.indexOf(
        'case "create_account"',
        platformSrc.indexOf('case "update_pinned_resource_title"'),
      );
      const caseEnd = platformSrc.indexOf('case "update_account"', caseStart);
      const browserHandler = platformSrc.slice(caseStart, caseEnd);
      const tauriCreateStart = tauriSessionsSrc.indexOf("pub fn create_account(");
      const tauriCreateEnd = tauriSessionsSrc.indexOf(
        "/// Get an account by ID",
        tauriCreateStart,
      );
      const tauriCreate = tauriSessionsSrc.slice(tauriCreateStart, tauriCreateEnd);
      const calendarCreateStart = serverOauthSrc.indexOf(
        "async fn get_or_create_account_for_domain",
      );
      const calendarCreateEnd = serverOauthSrc.indexOf(
        "async fn run_server_calendar_sync",
        calendarCreateStart,
      );
      const calendarCreate = serverOauthSrc.slice(
        calendarCreateStart,
        calendarCreateEnd,
      );

      expect(syncCrateSrc).toContain("pub fn stable_domain_account_id(");
      expect(browserHandler).toContain("await stableDomainAccountId(");
      expect(tauriCreate).toContain("ida_sync::stable_domain_account_id(vault_id, value)");
      expect(calendarCreate).toContain("ida_sync::stable_domain_account_id(vault_id, domain)");
    });

    it("reparents local and offline history before retiring an account, including on replay", async () => {
      const { Database } = await import("bun:sqlite");
      const db = new Database(":memory:");
      try {
        db.exec(await Bun.file("shared/sql/sqlite_schema_v2.sql").text());
        db.exec("PRAGMA foreign_keys=ON");
        db.exec(`
          INSERT INTO accounts(id,vault_id,name,created_at,updated_at) VALUES
            ('osp','vault','OSP',1,1), ('onsite','vault','Example Partners',2,2), ('child','vault','Child',1,1);
          INSERT INTO account_agencies(id,agency_account_id,member_account_id,created_at)
            VALUES ('relationship','onsite','child',1);
          INSERT INTO account_notes(id,account_id,content,created_at,updated_at)
            VALUES ('offline-note','onsite','unsynced note',1,1);
          INSERT INTO account_stage_transitions(id,account_id,transitioned_at) VALUES ('transition','onsite',1);
        `);
        const apply = db.prepare(await Bun.file("shared/sql/apply_account_merge.sql").text());
        apply.run("vault", "onsite", "osp", "example-partners");
        apply.run("vault", "onsite", "osp", "example-partners");
        db.exec("INSERT INTO accounts(id,vault_id,name,created_at,updated_at) VALUES ('onsite','vault','stale',2,3)");
        expect(db.query("SELECT account_id,content FROM account_notes").get()).toEqual({ account_id: "osp", content: "unsynced note" });
        expect(db.query("SELECT account_id FROM account_stage_transitions").get()).toEqual({ account_id: "osp" });
        expect(db.query("SELECT agency_account_id FROM account_agencies").get()).toEqual({ agency_account_id: "osp" });
        expect(db.query("SELECT id FROM accounts WHERE id='onsite'").get()).toBeNull();
      } finally {
        db.close();
      }
    });

    it("browser create_account reuses an existing same-domain account in the active vault", () => {
      const caseStart = platformSrc.indexOf(
        'case "create_account"',
        platformSrc.indexOf('case "update_pinned_resource_title"'),
      );
      const caseEnd = platformSrc.indexOf('case "update_account"', caseStart);
      const handler = platformSrc.slice(caseStart, caseEnd);

      expect(handler).toContain("const requestedDomains = splitAccountDomains");
      expect(handler).toContain("const existingByDomain = existingAccounts.find(");
      expect(handler).toContain("account.vault_id === vaultId");
      expect(handler).toContain("accountDomainMatchesInput(account.domain, requestedDomain)");
      expect(handler).toContain("return (existingByDomain.slug ?? existingByDomain.id) as T;");
    });

    it("tauri create_account reuses an existing same-domain account in the active vault", () => {
      const fnStart = tauriLibSrc.indexOf("async fn create_account(");
      const fnEnd = tauriLibSrc.indexOf("#[tauri::command]\nasync fn get_account", fnStart);
      const fnBody = tauriLibSrc.slice(fnStart, fnEnd);

      expect(fnBody).toContain("find_account_by_domain_in_vault");
      expect(fnBody).toContain("return Ok(existing_account.id);");
    });

    it("browser calendar auto-link delegates existing-account matching to the server", () => {
      const caseStart = platformSrc.indexOf('case "auto_link_calendar_events"');
      const caseEnd = platformSrc.indexOf(
        'case "auto_link_calendar_events_for_session"',
        caseStart,
      );
      const handler = platformSrc.slice(caseStart, caseEnd);
      const fnStart = serverOauthSrc.indexOf(
        "async fn get_or_create_account_for_domain",
      );
      const fnEnd = serverOauthSrc.indexOf(
        "async fn run_server_calendar_sync",
        fnStart,
      );
      const fnBody = serverOauthSrc.slice(fnStart, fnEnd);

      expect(platformSrc).not.toContain("async function runBrowserCalendarAutoLink(");
      expect(handler).toContain(
        'await runBrowserServerCalendarSync(\n            "auto-link"',
      );
      const lookupIdx = fnBody.indexOf("find_vault_account_by_normalized_domain");
      const createIdx = fnBody.indexOf("account_research::create_calendar_account(");
      expect(lookupIdx).toBeGreaterThan(-1);
      expect(createIdx).toBeGreaterThan(lookupIdx);
      expect(fnBody).toContain("return Ok((account.id, None));");
    });

    it("tauri calendar auto-link does not create new accounts", () => {
      const fnStart = tauriLibSrc.indexOf("async fn auto_link_calendar_events(");
      const fnEnd = tauriLibSrc.indexOf("// Collect session data for realtime mutations", fnStart);
      const fnBody = tauriLibSrc.slice(fnStart, fnEnd);

      expect(fnBody).not.toContain("db.create_account(");
      expect(fnBody).not.toContain("upsert_account_from_cloud(");
      expect(fnBody).not.toContain("auto-linked-new-account");
    });
  });

  describe("session route wiring", () => {
    it("App keeps explicit session detail URLs while session route lookup resolves", () => {
      const routeNavStart = appSrc.indexOf("const routeNavSection: NavSection =");
      const routeNavEnd = appSrc.indexOf("const routeViewingAccountParam", routeNavStart);
      const routeNav = appSrc.slice(routeNavStart, routeNavEnd);
      const routeStateStart = appSrc.indexOf("if (!routeViewingSessionSlug) {");
      const routeStateEnd = appSrc.indexOf("  }, [", routeStateStart);
      const routeState = appSrc.slice(routeStateStart, routeStateEnd);
      const sessionRenderStart = appSrc.indexOf(
        "if (\n      isSessionDetailRoute",
      );
      const sessionRenderEnd = appSrc.indexOf(
        "if (\n      hasResolvedInitialAuth",
        sessionRenderStart,
      );
      const sessionRender = appSrc.slice(sessionRenderStart, sessionRenderEnd);

      expect(routeNav).toContain("routeSession");
      expect(routeNav).toContain('? "sessions"');
      expect(routeNav).toContain("const directSessionRouteParam =");
      expect(routeNav).toContain("directWorkspaceResourceParam?.section === \"sessions\"");
      expect(routeNav).toContain("directSessionRouteParam");
      expect(routeState).toContain("setIsResolvingRouteSession(isFetchingRouteSessions)");
      expect(routeState).toContain("viewingSessionId === null");
      expect(sessionRender).toContain("isSessionDetailRoute");
      expect(sessionRender).toContain("viewingSessionId === null");
      expect(sessionRender).toContain("isRouteSessionMissing");
      expect(sessionRender).toContain("Loading meeting...");
    });

    it("App keeps explicit account resource URLs from falling back to the account list", () => {
      const routeNavStart = appSrc.indexOf("const directAccountResourceParam =");
      const routeNavEnd = appSrc.indexOf("const directTaskResourceId =", routeNavStart);
      const routeNav = appSrc.slice(routeNavStart, routeNavEnd);
      const accountVerifyStart = appSrc.indexOf(
        'if (routeNavSection === "accounts") {',
        appSrc.indexOf("const verifyRouteEntity"),
      );
      const accountVerifyEnd = appSrc.indexOf(
        'if (routeNavSection === "tasks"',
        accountVerifyStart,
      );
      const accountVerify = appSrc.slice(accountVerifyStart, accountVerifyEnd);
      const accountRenderStart = appSrc.indexOf(
        "// Accounts view - show account notes full page",
      );
      const accountRenderEnd = appSrc.indexOf(
        "// Accounts view - show account cards grid",
        accountRenderStart,
      );
      const accountRender = appSrc.slice(accountRenderStart, accountRenderEnd);

      expect(routeNav).toContain("directWorkspaceResourceParam?.section === \"accounts\"");
      expect(routeNav).toContain("directWorkspaceResourceParam.childResource !== \"notes\"");
      expect(routeNav).toContain("directAccountResourceParam");
      expect(routeNav).toContain("directAccountNotesResourceParam");
      expect(accountVerify).toContain(
        "const target = routeViewingAccountNotesId ?? routeViewingAccountId;",
      );
      expect(accountVerify).toContain("if (target === null)");
      expect(accountRender).toContain(
        'renderedNavSection === "accounts" && renderedAccountNotesId !== null',
      );
      expect(accountRender).toContain(
        'renderedNavSection === "accounts" && viewingAccountId !== null',
      );
    });
  });

  describe("task route wiring", () => {
    it("App routes task list/detail through explicit /tasks and /tasks/:taskId navigation", () => {
      const helperStart = appSrc.indexOf("const handleTaskRouteChange = useCallback(");
      const helperEnd = appSrc.indexOf("useEffect(() => {", helperStart);
      const helper = appSrc.slice(helperStart, helperEnd);
      const tasksPanelStart = appSrc.indexOf("<AllAccountsTasks");
      const tasksPanelEnd = appSrc.indexOf("/>", tasksPanelStart);
      const tasksPanel = appSrc.slice(tasksPanelStart, tasksPanelEnd);

      expect(routerSrc).toContain("taskDetail:");
      expect(helper).toContain('to: "/$vaultSlug/tasks"');
      expect(helper).toContain('to: "/$vaultSlug/tasks/$taskId"');
      expect(tasksPanel).toContain("selectedTaskId={routeViewingTaskId}");
      expect(tasksPanel).toContain("void handleTaskRouteChange(taskId);");
    });

    it("AllAccountsTasks keeps selected task detail stable during transient misses", () => {
      const selectedTaskStart = allAccountsTasksSrc.indexOf(
        "const selectedTask = useMemo(() => {",
      );
      const selectedTaskEnd = allAccountsTasksSrc.indexOf(
        "const isInDetailMode",
        selectedTaskStart,
      );
      const selectedTask = allAccountsTasksSrc.slice(
        selectedTaskStart,
        selectedTaskEnd,
      );

      expect(selectedTask).toContain("const targetId = normalizeId(selectedTaskId)");
      expect(selectedTask).toContain("lastSelectedTaskRef.current = found;");
      expect(selectedTask).toContain("lastSelectedTaskRef.current = cachedTask;");
      expect(selectedTask).toContain(
        "normalizeId(lastSelectedTaskRef.current.id) === targetId",
      );
      expect(selectedTask).toContain("return lastSelectedTaskRef.current;");
    });

    it("AllAccountsTasks does not own task route selection state", () => {
      expect(allAccountsTasksSrc).toContain(
        "selectedTaskId?: number | string | null;",
      );
      expect(allAccountsTasksSrc).toContain(
        "onSelectedTaskIdChange?: (taskId: number | string | null) => void;",
      );
      expect(allAccountsTasksSrc).not.toMatch(/const \[selectedTaskId\s*,/);
      expect(allAccountsTasksSrc).not.toContain("setSelectedTaskId(");
    });

    it("AllAccountsTasks clears draft state before requesting a route selection change", () => {
      const fnStart = allAccountsTasksSrc.indexOf(
        "const selectTaskWithPendingSave = useCallback(",
      );
      const fnEnd = allAccountsTasksSrc.indexOf(
        "const navigateDetailTaskByOffset = useCallback(",
        fnStart,
      );
      const fnBody = allAccountsTasksSrc.slice(fnStart, fnEnd);

      const flushIdx = fnBody.indexOf("flushLatestTaskAutosave();");
      const draftIdx = fnBody.indexOf("setDetailDraft(null);");
      const callbackIdx = fnBody.indexOf("onSelectedTaskIdChange?.(nextTaskId);");
      expect(flushIdx).toBeGreaterThan(-1);
      expect(draftIdx).toBeGreaterThan(flushIdx);
      expect(callbackIdx).toBeGreaterThan(draftIdx);
    });

    it("AllAccountsTasks sends internal clicks through the App route callback", () => {
      const fnStart = allAccountsTasksSrc.indexOf("const selectTaskWithPendingSave = useCallback(");
      const fnEnd = allAccountsTasksSrc.indexOf("const navigateDetailTaskByOffset = useCallback(", fnStart);
      const fnBody = allAccountsTasksSrc.slice(fnStart, fnEnd);

      expect(fnBody).toContain("onSelectedTaskIdChange?.(nextTaskId);");
      expect(allAccountsTasksSrc).toContain(
        "onOpen={() => selectTaskWithPendingSave(task.id)}",
      );
      expect(allAccountsTasksSrc).toContain(
        "onClick={() => selectTaskWithPendingSave(null)}",
      );
    });

    it("AllAccountsTasks row checkboxes do not stay visible from child focus alone", () => {
      const selectorStart = allAccountsTasksCss.indexOf(
        ".todo-task-row:hover .todo-row__select",
      );
      const selectorEnd = allAccountsTasksCss.indexOf(
        ".todo-row__title-cell",
        selectorStart,
      );
      const selectorBlock = allAccountsTasksCss.slice(
        selectorStart,
        selectorEnd,
      );

      expect(selectorBlock).toContain(".todo-task-row:hover .todo-row__select");
      expect(selectorBlock).toContain(
        ".todo-task-row:focus-visible .todo-row__select",
      );
      expect(selectorBlock).toContain(
        ".todo-task-row.is-selected .todo-row__select",
      );
      expect(selectorBlock).toContain(
        ".todo-task-row.is-bulk-selected .todo-row__select",
      );
      expect(selectorBlock).toContain(".todo-row__select:focus-visible");
      expect(selectorBlock).not.toContain(
        ".todo-task-row:focus-within .todo-row__select",
      );
    });

    it("AllAccountsTasks finalizes bulk selection after completed bulk actions", () => {
      const helperStart = allAccountsTasksSrc.indexOf(
        "const finishBulkSelection = useCallback(",
      );
      const helperEnd = allAccountsTasksSrc.indexOf(
        "const setTaskSelected = useCallback(",
        helperStart,
      );
      const helperBody = allAccountsTasksSrc.slice(helperStart, helperEnd);

      expect(helperBody).toContain("setSelectedTaskIds(new Set(failedTaskIds));");
      expect(helperBody).toContain("clearSelection();");

      const bulkActionRanges = [
        [
          "const applyBulkAssignees = useCallback(",
          "const applyBulkDueDate = useCallback(",
        ],
        [
          "const applyBulkDueDate = useCallback(",
          "const applyBulkStatus = useCallback(",
        ],
        [
          "const applyBulkStatus = useCallback(",
          "const handleBulkDelete = useCallback(",
        ],
        [
          "const handleBulkDelete = useCallback(",
          "const isDetailDirty = useMemo(",
        ],
      ];

      for (const [startMarker, endMarker] of bulkActionRanges) {
        const fnStart = allAccountsTasksSrc.indexOf(startMarker);
        const fnEnd = allAccountsTasksSrc.indexOf(endMarker, fnStart);
        const fnBody = allAccountsTasksSrc.slice(fnStart, fnEnd);

        expect(fnBody).toContain("const failedTaskIds: EntityId[] = [];");
        expect(fnBody).toContain("failedTaskIds.push(task.id);");
        expect(fnBody).toContain("finishBulkSelection(successCount, failedTaskIds);");
      }
    });
  });

  describe("global navigation wiring", () => {
    it("App tracks navigation history via useRouterState pathname changes", () => {
      expect(appSrc).toContain("navStackRef");
      expect(appSrc).toContain("useRouterState");
      expect(appSrc).toContain("currentPathname");
      expect(appSrc).toContain("setCanGoBack");
      expect(appSrc).toContain("setCanGoForward");
    });

    it("App routes primary desktop entry points through shared route helpers", () => {
      const handleNavigateStart = appSrc.indexOf("const handleNavigate = useCallback(");
      const handleNavigateEnd = appSrc.indexOf("// Animate indexing status count", handleNavigateStart);
      const handleNavigate = appSrc.slice(handleNavigateStart, handleNavigateEnd);
      const taskRouteStart = appSrc.indexOf("const handleTaskRouteChange = useCallback(");
      const taskRouteEnd = appSrc.indexOf("const navigateToChatRoute = useCallback(", taskRouteStart);
      const taskRoute = appSrc.slice(taskRouteStart, taskRouteEnd);

      expect(appSrc).toContain("const navigateToSessionRoute = useCallback(");
      expect(appSrc).toContain("const navigateToAccountRoute = useCallback(");
      expect(appSrc).toContain("const resolveVaultSlugForRouting = useCallback(async (): Promise<");
      expect(appSrc).toContain("string | null");
      expect(appSrc).toContain("const navigateToSectionRoute = useCallback(");
      expect(handleNavigate).toContain("navigateToSectionRoute(section);");
      expect(handleNavigate).not.toContain("setNavSection(section);");
      expect(taskRoute).toContain("const vaultSlug = await resolveVaultSlugForRouting();");
      expect(taskRoute).toContain("blocked task navigation without vault slug");
      expect(taskRoute).not.toContain("setViewingTaskId(taskId);");
      expect(taskRoute).not.toContain('setNavSection("tasks")');
      expect(appSrc).toContain("navigateToSessionRoute(sessionId);");
      expect(appSrc).toContain("navigateToAccountRoute(accountId);");
      expect(appSrc).toContain("handleTaskRouteChange(taskId);");
      expect(appSrc).toContain("navigateToTalkTrackRoute(talkTrackId);");
      expect(appSrc).toContain("navigateToChatRoute(threadId);");
      expect(appSrc).toContain("navigateToSettingsRoute(section);");
    });

    it("returns to the last saved Accounts view after visiting another section", () => {
      const sectionRouteStart = appSrc.indexOf(
        "const navigateToSectionRoute = useCallback(",
      );
      const sectionRouteEnd = appSrc.indexOf(
        "useEffect(() => {",
        sectionRouteStart,
      );
      const sectionRoute = appSrc.slice(sectionRouteStart, sectionRouteEnd);
      const accountViewRouteStart = appSrc.indexOf(
        "const navigateToAccountViewRoute = useCallback(",
      );
      const accountViewRouteEnd = appSrc.indexOf(
        "useEffect(() => {",
        accountViewRouteStart,
      );
      const accountViewRoute = appSrc.slice(
        accountViewRouteStart,
        accountViewRouteEnd,
      );

      expect(appSrc).toContain("lastAccountViewSlugByVaultRef");
      expect(sectionRoute).toContain(
        "lastAccountViewSlugByVaultRef.current.get(vaultSlug) ?? null",
      );
      expect(accountViewRoute).toContain(
        "lastAccountViewSlugByVaultRef.current.set(vaultSlug, normalizedViewSlug)",
      );
      expect(accountViewRoute).toContain(
        "lastAccountViewSlugByVaultRef.current.delete(vaultSlug)",
      );
      expect(appSrc).toContain(
        "if (routeAccounts) {\n      lastAccountViewSlugByVaultRef.current.delete(effectiveRouteVaultSlug);",
      );
    });
  });

  describe("server DB-originated delete triggers exist", () => {
    it("db-trigger function builds delete mutation payloads", () => {
      const functionStart = serverDbMigrationsSrc.indexOf(
        "CREATE OR REPLACE FUNCTION ida_notify_vault_delete_realtime()",
      );
      const functionEnd = serverDbMigrationsSrc.indexOf(
        "IF to_regclass('public.vault_accounts') IS NOT NULL THEN",
        functionStart,
      );
      const fnBody = serverDbMigrationsSrc.slice(functionStart, functionEnd);

      expect(fnBody).toContain("IF TG_OP = 'DELETE' THEN");
      expect(fnBody).toContain("row_json := to_jsonb(OLD);");
      expect(fnBody).toContain("action_text := 'delete';");
      expect(fnBody).toContain("'type', mutation_type");
      expect(fnBody).toContain("'action', 'delete'");
      expect(fnBody).toContain("'id', entity_id");
    });

    it("delete triggers are installed for account and talk-track entities", () => {
      const triggers = [
        ["trg_realtime_delete_vault_account_tasks", "account_task"],
        ["trg_realtime_delete_vault_account_notes", "account_note"],
        ["trg_realtime_delete_vault_account_comments", "account_comment"],
        ["trg_realtime_delete_vault_talk_tracks", "talk_track"],
      ];

      for (const [triggerName, entityType] of triggers) {
        const triggerStart = serverDbMigrationsSrc.indexOf(
          `CREATE TRIGGER ${triggerName}`,
        );
        const triggerEnd = serverDbMigrationsSrc.indexOf(";", triggerStart);
        const trigger = serverDbMigrationsSrc.slice(triggerStart, triggerEnd);

        expect(triggerStart).toBeGreaterThan(-1);
        expect(trigger).toContain("AFTER DELETE");
        expect(trigger).toContain(
          `ida_notify_vault_delete_realtime('${entityType}', 'id')`,
        );
      }
    });
  });

  describe("db-trigger fanout captures vault_id before deletion", () => {
    it("delete trigger reads the OLD row and derives the vault scope from it", () => {
      const functionStart = serverDbMigrationsSrc.indexOf(
        "CREATE OR REPLACE FUNCTION ida_notify_vault_delete_realtime()",
      );
      const functionEnd = serverDbMigrationsSrc.indexOf(
        "IF to_regclass('public.vault_accounts') IS NOT NULL THEN",
        functionStart,
      );
      const fnBody = serverDbMigrationsSrc.slice(functionStart, functionEnd);

      const oldRowIdx = fnBody.indexOf("row_json := to_jsonb(OLD);");
      const vaultIdx = fnBody.indexOf(
        "vault_id := COALESCE(row_json ->> 'vault_id', row_json ->> 'id');",
      );
      const payloadIdx = fnBody.indexOf("'scope_id', vault_id");
      expect(oldRowIdx).toBeGreaterThan(-1);
      expect(vaultIdx).toBeGreaterThan(oldRowIdx);
      expect(payloadIdx).toBeGreaterThan(vaultIdx);
    });
  });

  describe("delete fanout messages use db-originated marker", () => {
    it("db-trigger payloads carry a source_instance_id marker", () => {
      expect(serverDbMigrationsSrc).toContain(
        "'source_instance_id', 'db-trigger'",
      );
      expect(serverRealtimeSrc).toContain("source_instance_id: Option<String>");
    });
  });

  describe("delete fanout allocates server_seq for ordering", () => {
    it("db-trigger payloads allocate and attach realtime sequence numbers", () => {
      expect(serverDbMigrationsSrc).toContain(
        "queued_server_seq := nextval('realtime_mutation_seq');",
      );
      expect(serverDbMigrationsSrc).toContain(
        "payload_json := jsonb_set(\n                     payload_json,\n                     '{server_seq}',\n                     to_jsonb(queued_server_seq)",
      );
    });
  });

  describe("delete fanout logged for catchup replay", () => {
    it("db-trigger payloads are written to realtime_mutations_log", () => {
      expect(serverDbMigrationsSrc).toContain("INSERT INTO realtime_mutations_log");
      expect(serverDbMigrationsSrc).toContain("queued_server_seq");
      expect(serverDbMigrationsSrc).toContain("message_json::text");
      expect(serverRealtimeSrc).toContain("load_realtime_message_with_retry");
    });
  });

  describe("talk_track delete carries vault scope for ACL fallback", () => {
    it("db-trigger notify payloads include vault scope", () => {
      expect(serverDbMigrationsSrc).toContain("'scope_type', 'vault'");
      expect(serverDbMigrationsSrc).toContain("'scope_id', vault_id");
      expect(serverDbMigrationsSrc).toContain(
        "CREATE TRIGGER trg_realtime_delete_vault_talk_tracks",
      );
    });

    it("realtime ACL falls back to scoped vault_id when delete data is absent", () => {
      const fnStart = serverRealtimeSrc.indexOf(
        "async fn can_deliver_vault_message_to_user_with_scope",
      );
      const fnEnd = serverRealtimeSrc.indexOf(
        "async fn resolve_vault_scope_for_user_mutation",
        fnStart,
      );
      const fnBody = serverRealtimeSrc.slice(fnStart, fnEnd);
      const talkTrackStart = fnBody.indexOf("SyncMessage::TalkTrack(m) =>");
      const talkTrackEnd = fnBody.indexOf("_ => true", talkTrackStart);
      const talkTrackBlock = fnBody.slice(talkTrackStart, talkTrackEnd);

      expect(fnBody).toContain("fallback_vault_id: Option<&str>");
      expect(talkTrackBlock).toContain(
        "vault_id = fallback_vault_id.map(|v| v.to_string());",
      );
      expect(serverRealtimeSrc).toContain(
        "can_deliver_vault_message_to_user_with_scope(\n                                &state.db",
      );
      expect(serverRealtimeSrc).toContain("Some(&vault.vault_id)");
    });
  });

  describe("client-side delete handling via entity registry", () => {
    it("applyDelete uses entity adapter to find correct store", () => {
      const deleteStart = syncEngineSrc.indexOf("private async applyDelete(");
      const deleteEnd = syncEngineSrc.indexOf("// ---", syncEngineSrc.indexOf("private async applyDelete(") + 50);
      const method = syncEngineSrc.slice(deleteStart, deleteEnd);

      expect(method).toContain("getEntityAdapter(entityType)");
      expect(method).toContain("db.del(adapter.storeName, id)");
    });

    it("applyDelta handles delete action before upsert", () => {
      const deltaStart = syncEngineSrc.indexOf("private async applyDelta(");
      const deltaEnd = syncEngineSrc.indexOf("private async rehydrateTalkTracksFromServer");
      const method = syncEngineSrc.slice(deltaStart, deltaEnd);

      const deleteIdx = method.indexOf('m.action === "delete"');
      const upsertIdx = method.indexOf("this.applyUpsert(");
      expect(deleteIdx).toBeGreaterThan(-1);
      expect(upsertIdx).toBeGreaterThan(deleteIdx);
    });
  });

  describe("catchup delivers delete events in sequence", () => {
    it("server sends catchup with server_seq for ordering", () => {
      // The requestCatchUp method sends user_since_seq
      const catchupStart = syncEngineSrc.indexOf("private requestCatchUp(");
      const catchupEnd = syncEngineSrc.indexOf("// ---", syncEngineSrc.indexOf("private requestCatchUp(") + 50);
      const method = syncEngineSrc.slice(catchupStart, catchupEnd);

      expect(method).toContain("user_since_seq: this.lastServerSeq");
      expect(method).toContain("since_seq: this.lastServerSeq");
    });

    it("updateServerSeq advances monotonically (catchup replays in order)", () => {
      const seqStart = syncEngineSrc.indexOf("private updateServerSeq(");
      const seqEnd = syncEngineSrc.indexOf("private async fetchHeadSeq");
      const method = syncEngineSrc.slice(seqStart, seqEnd);

      expect(method).toContain("seq > this.lastServerSeq");
      expect(method).toContain("this.lastServerSeq = seq");
    });
  });

  describe("server realtime tests verify delete fanout messages", () => {
    it("server has tests for account_task delete fanout message structure", () => {
      expect(serverRealtimeSrc).toContain("test_delete_fanout_message_structure_account_task");
    });

    it("server has tests for account_note delete fanout message structure", () => {
      expect(serverRealtimeSrc).toContain("test_delete_fanout_message_structure_account_note");
    });

    it("server has tests for account_comment delete fanout message structure", () => {
      expect(serverRealtimeSrc).toContain("test_delete_fanout_message_structure_account_comment");
    });

    it("server has tests for talk_track delete with vault_id", () => {
      expect(serverRealtimeSrc).toContain("test_delete_fanout_message_structure_talk_track_includes_vault_id");
    });

    it("server has catchup round-trip deserialization test", () => {
      expect(serverRealtimeSrc).toContain("test_delete_fanout_messages_deserialize_correctly_for_catchup");
    });

    it("server has hard delete ACL vault fallback test", () => {
      expect(serverRealtimeSrc).toContain("test_hard_delete_talk_track_acl_uses_vault_fallback");
    });

    it("server has user channel broadcast delivery test", () => {
      expect(serverRealtimeSrc).toContain("test_user_delete_fanout_broadcasts_to_user_channel");
    });
  });

  describe("account db-trigger fanout regression", () => {
    it("db-trigger account update payload includes assignees", () => {
      const functionStart = serverDbMigrationsSrc.indexOf(
        "CREATE OR REPLACE FUNCTION ida_notify_vault_delete_realtime()",
      );
      const functionEnd = serverDbMigrationsSrc.indexOf(
        "IF to_regclass('public.vault_accounts') IS NOT NULL THEN",
        functionStart,
      );
      const fnBody = serverDbMigrationsSrc.slice(functionStart, functionEnd);

      const accountCaseStart = fnBody.indexOf("WHEN 'account' THEN");
      const accountCaseEnd = fnBody.indexOf("WHEN 'account_note' THEN", accountCaseStart);
      const accountCase = fnBody.slice(accountCaseStart, accountCaseEnd);

      expect(accountCase).toContain("'assignees'");
      expect(accountCase).toContain("COALESCE(NULLIF(row_json ->> 'assignees', ''), '[]')::jsonb");
    });

    it("vault_accounts no longer recreates a realtime update trigger", () => {
      const accountsTriggerStart = serverDbMigrationsSrc.indexOf(
        "IF to_regclass('public.vault_accounts') IS NOT NULL THEN",
      );
      const accountsTriggerEnd = serverDbMigrationsSrc.indexOf(
        "IF to_regclass('public.vault_account_notes') IS NOT NULL THEN",
        accountsTriggerStart,
      );
      const triggerSection = serverDbMigrationsSrc.slice(accountsTriggerStart, accountsTriggerEnd);

      expect(triggerSection).toContain("DROP TRIGGER IF EXISTS trg_realtime_update_vault_accounts");
      expect(triggerSection).not.toContain("CREATE TRIGGER trg_realtime_update_vault_accounts");
    });
  });
});

// =========================================================================
// 5. ID normalization across sync boundaries (regression for SH-003)
// =========================================================================

describe("ID normalization stability across sync", () => {
  it("normalizeId handles string '42' and number 42 identically", () => {
    expect(normalizeId("42")).toBe(normalizeId(42));
  });

  it("normalizeId handles null and undefined to empty string", () => {
    expect(normalizeId(null)).toBe("");
    expect(normalizeId(undefined)).toBe("");
  });

  it("entity adapter fromWireData receives string id", () => {
    // applyUpsert passes id as string
    const upsertStart = syncEngineSrc.indexOf("private async applyUpsert(");
    const upsertEnd = syncEngineSrc.indexOf("private async applyDelete(");
    const method = syncEngineSrc.slice(upsertStart, upsertEnd);

    // The id parameter is typed as string and passed to fromWireData
    expect(method).toContain("adapter.fromWireData(id, data)");
  });

  it("applyUserData passes id as string from wire data", () => {
    const applyStart = syncEngineSrc.indexOf("private async applyUserData(");
    const applyEnd = syncEngineSrc.indexOf("// ----", syncEngineSrc.indexOf("private async applyUserData(") + 50);
    const method = syncEngineSrc.slice(applyStart, applyEnd);

    expect(method).toContain("String(record.id ?? \"\").trim()");
    expect(method).toContain("await this.applyUpsert(entityType, id, record)");
  });
});

// =========================================================================
// 6. Mutation action contract enforcement (regression for SH-001)
// =========================================================================

describe("Mutation action contract enforcement", () => {
  it("sync crate only accepts create|update|delete actions", () => {
    // The MutationAction enum in the sync crate only has three variants
    expect(syncCrateSrc).toContain("Create");
    expect(syncCrateSrc).toContain("Update");
    expect(syncCrateSrc).toContain("Delete");
    // Verify no upsert variant
    expect(syncCrateSrc).not.toContain("Upsert");
  });

  it("server logs rejection reason for invalid mutations", () => {
    expect(serverRealtimeSrc).toContain("Failed to parse");
  });

  it("no platform mutation builder uses action upsert", () => {
    // Search for all action: "upsert" in platform.ts — should find none
    const upsertMatches = platformSrc.match(/action:\s*["']upsert["']/g);
    expect(upsertMatches).toBeNull();
  });
});

// =========================================================================
// 7. Canonical session-note identity across devices
// =========================================================================

describe("Canonical session-note identity convergence", () => {
  it("web saves reuse a note found by session before minting an id", () => {
    const start = platformSrc.indexOf('case "save_session_note"');
    const end = platformSrc.indexOf('case "save_account_note"', start);
    const handler = platformSrc.slice(start, end);

    const sessionLookup = handler.indexOf('"by_session_id"');
    const randomId = handler.indexOf("crypto.randomUUID()");
    expect(sessionLookup).toBeGreaterThan(-1);
    expect(randomId).toBeGreaterThan(sessionLookup);
    expect(handler).toContain("noteId = existingNote.id");
  });

  it("server merges session notes by workspace and session identity", () => {
    const start = serverDbSrc.indexOf("pub async fn upsert_session_note(");
    const end = serverDbSrc.indexOf("pub async fn delete_session_note", start);
    const method = serverDbSrc.slice(start, end);

    expect(method).toContain("id = $1 OR ($3 IS NOT NULL AND session_id = $3)");
    expect(method).toContain("canonical_id");
    expect(method).toContain("pg_advisory_xact_lock(hashtextextended($1, 0))");
    expect(method).not.toContain("id = EXCLUDED.id");
    expect(method).toContain("Prevented empty session note from replacing canonical content");
  });

  it("HTTP catch-up uses the same canonical identity and empty-write guard", () => {
    const start = serverDbSrc.indexOf("// Upsert session notes");
    const end = serverDbSrc.indexOf("// Upsert transcriptions", start);
    const section = serverDbSrc.slice(start, end);

    expect(section).toContain("canonical_note_id");
    expect(section).toContain("pg_advisory_xact_lock(hashtextextended($1, 0))");
    expect(section).toContain("id = $1 OR ($3 IS NOT NULL AND session_id = $3)");
    expect(section).toContain("Prevented empty HTTP-synced session note");
    expect(section).not.toContain("id = EXCLUDED.id");
  });

  it("realtime fanout returns canonical id and canonical persisted content", () => {
    expect(serverRealtimeSrc).toContain("resolved_session_note");
    expect(serverRealtimeSrc).toContain("mutation.id = note.id.clone()");
    expect(serverRealtimeSrc).toContain("mutation.data = Some(SessionNoteData");
    expect(serverRealtimeSrc).toContain("mutation.origin_connection_id = None");
  });

  it("HTTP canonical lookup remains scoped to writable workspaces", () => {
    const start = serverDbSrc.indexOf("pub async fn get_session_note_by_identity(");
    const end = serverDbSrc.indexOf("pub async fn upsert_transcription", start);
    const method = serverDbSrc.slice(start, end);

    expect(method).toContain("writable_vault_ids");
    expect(method).toContain("vault_id = ANY($3)");
  });

  it("web inbound sync removes aliases after applying the canonical row", () => {
    const start = syncEngineSrc.indexOf("private async applyUpsert(");
    const end = syncEngineSrc.indexOf("private async applyDelete(", start);
    const method = syncEngineSrc.slice(start, end);

    expect(method).toContain("canonicalizesSessionNoteAlias");
    expect(method).toContain("sessionNoteAliases");
    expect(method).toContain("await db.del(db.STORE_SESSION_NOTES, aliasId)");
  });

  it("desktop rekeys a local alias to the server canonical id", () => {
    const start = tauriSessionsSrc.indexOf("pub fn upsert_session_note_from_cloud(");
    const end = tauriSessionsSrc.indexOf("pub fn delete_session_note_by_cloud_id", start);
    const method = tauriSessionsSrc.slice(start, end);

    expect(method).toContain("id = ?1 OR (?2 IS NOT NULL AND session_id = ?2)");
    expect(method).toContain("UPDATE session_notes SET id = ?1");
    expect(method).toContain("DELETE FROM session_notes WHERE session_id = ?1 AND id <> ?2");
    expect(method).toContain("Ok(cloud_id.to_string())");
  });
});

// =========================================================================
// 8. Multi-profile outbox ownership
// =========================================================================

describe("Mutation queues are bound to one authenticated profile", () => {
  it("web queue rows persist and filter by immutable owner context", async () => {
    const sqliteSrc = await Bun.file("src/lib/sqlitedb.ts").text();
    expect(sqliteSrc).toContain("owner_context: string | null");
    expect(sqliteSrc).toContain(
      "INSERT INTO mutation_queue (payload, created_at, owner_context)",
    );
    expect(sqliteSrc).toContain("WHERE owner_context = ?");
  });

  it("web verifies the cookie identity before enqueue and before replay", () => {
    expect(syncEngineSrc).toContain("await this.requireCurrentMutationContext()");
    expect(syncEngineSrc).toContain("await this.fetchCookieActorContext()");
    expect(syncEngineSrc).toContain("authenticatedActor !== this.actorContext");
    expect(syncEngineSrc).toContain("db.getQueuedMutationsOrdered(ownerContext)");
  });

  it("desktop profile switch invalidates the old socket before cache refresh", () => {
    const switchStart = tauriLibSrc.indexOf("fn switch_active_profile(");
    const switchEnd = tauriLibSrc.indexOf("// Acronym Management Commands", switchStart);
    const handler = tauriLibSrc.slice(switchStart, switchEnd);

    expect(handler).toContain("realtime::mark_identity_context_changed(&app_handle)");
    expect(tauriRealtimeSrc).toContain("identity_generation.fetch_add(1");
    expect(tauriRealtimeSrc).toContain("identity_changed.notify_waiters()");
    expect(tauriRealtimeSrc).toContain("set_realtime_last_server_seq(0)");
  });

  it("desktop WebSocket and HTTP replay select only the active profile owner", () => {
    expect(tauriRealtimeSrc).toContain("item.owner_context == authenticated_context");
    expect(tauriRealtimeSrc).toContain("list_realtime_mutations(&owner_context)");
    expect(tauriSyncSrc).toContain("list_realtime_mutations(&owner_context)");
  });

  it("server serializes duplicate mutation ids and replays the canonical result", () => {
    expect(syncCrateSrc).toContain("pub fn mutation_id(&self) -> Option<&str>");
    expect(serverRealtimeSrc).toContain("claim_realtime_mutation(email, mutation_id)");
    expect(serverRealtimeSrc).toContain(
      "Replayed canonical result for duplicate realtime mutation",
    );
    expect(serverRealtimeSrc).toContain(
      "Failed to establish realtime idempotency guard; mutation rejected",
    );
    expect(foundationSchemaSrc).toContain("CREATE TABLE IF NOT EXISTS realtime_mutation_claims");
    expect(serverDbRealtimeSrc).toContain("ON CONFLICT (mutation_id) DO UPDATE");
    expect(serverDbRealtimeSrc).toContain(
      "JOIN realtime_mutations_log AS log ON log.server_seq = claim.server_seq",
    );
    expect(serverDbRealtimeSrc).toContain("WHERE claim.mutation_id = $1");
  });
});
