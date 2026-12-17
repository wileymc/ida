import { describe, expect, it } from "bun:test";

const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const calendarSyncCoordinatorSrc = await Bun.file("src/lib/calendarSyncCoordinator.ts").text();
const syncEngineSrc = await Bun.file("src/lib/syncEngine.ts").text();
const serverCalendarSrc = await Bun.file("server/src/calendar.rs").text();
const serverDbSrc = await Bun.file("server/src/db.rs").text();
const serverOauthSrc = await Bun.file("server/src/oauth.rs").text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();
const tauriQuerySyncSrc = await Bun.file("src/components/TauriQuerySync.tsx").text();

describe("calendar server sync live update path", () => {
  it("forces webhook-driven reconciliation past client and server freshness caches", () => {
    expect(calendarSyncCoordinatorSrc).toContain("return syncCalendarEventTimes({ force: true });");
    expect(browserPlatformSrc).toContain("const forceRefresh = Boolean(");
    expect(browserPlatformSrc).toContain("{ force: forceRefresh }");
    expect(browserPlatformSrc).toContain("force_refresh: options.forceRefresh === true");
    expect(serverOauthSrc).toContain('alias = "forceRefresh", alias = "force"');
    expect(serverOauthSrc).toContain("if !force_refresh");
    expect(tauriLibSrc).toContain("force_refresh: Option<bool>");
  });

  it("hydrates local session/account state when the server updates existing linked events", () => {
    expect(browserPlatformSrc).toContain("const shouldHydrateLocalCalendarChanges =");
    expect(browserPlatformSrc).toContain("(Number.isFinite(processedCount) && processedCount > 0)");
    expect(browserPlatformSrc).toContain("(Number.isFinite(materializedSessionCount) && materializedSessionCount > 0)");
    expect(browserPlatformSrc).toContain('await browserInvoke("trigger_sync", { force: true });');
    expect(browserPlatformSrc).toContain("|| processedCount > 0");
    expect(tauriLibSrc).toContain("payload.changed_session_count > 0 || payload.materialized_session_count > 0");
    expect(tauriLibSrc).toContain("sync::trigger_sync_internal(");
    expect(tauriLibSrc).toContain("Calendar server sync finished but local hydration failed");
  });

  it("does not let an in-flight browser bootstrap swallow forced calendar hydration", () => {
    const cookieSyncStart = syncEngineSrc.indexOf("async startWithCookies(");
    const cookieSyncEnd = syncEngineSrc.indexOf("/** Stop the sync engine", cookieSyncStart);
    const method = syncEngineSrc.slice(cookieSyncStart, cookieSyncEnd);

    expect(method).toContain("if (!options?.force)");
    expect(method).toContain("const inFlightStart = this.startPromise");
    expect(method).toContain("return this.startWithCookies(effectiveVaultIds, options);");
  });

  it("invalidates home alongside sessions/accounts/calendar after calendar reconciliation", () => {
    expect(tauriQuerySyncSrc).toContain('queryClient.invalidateQueries({ queryKey: ["home"], refetchType: "none" })');
    expect(tauriQuerySyncSrc).toContain('queryClient.refetchQueries({ queryKey: ["home"], type: "active" })');
    expect(tauriQuerySyncSrc).toContain('queryKey: ["home"]');
  });

  it("queues follow-up calendar reconciliation when websocket changes arrive mid-run", () => {
    expect(syncEngineSrc).toContain("private calendarReconcilePending = false");
    expect(syncEngineSrc).toContain("this.calendarReconcilePending = true");
    expect(syncEngineSrc).toContain("} while (this.calendarReconcilePending);");
    expect(tauriQuerySyncSrc).toContain("const calendarReconcilePendingRef = useRef(false)");
    expect(tauriQuerySyncSrc).toContain("calendarReconcilePendingRef.current = true");
    expect(tauriQuerySyncSrc).toContain("} while (calendarReconcilePendingRef.current);");
  });

  it("keeps the primary session date aligned when Google moves a linked event", () => {
    expect(serverDbSrc).toContain("created_at = CASE");
    expect(serverDbSrc).toContain("CAST(EXTRACT(EPOCH FROM TRIM($4)::timestamptz) AS BIGINT)");
    expect(tauriSessionsSrc).toContain("created_at = ?13, updated_at = ?14");
    expect(tauriSessionsSrc).toContain("created_at = ?5, ended_at = ?6");
  });

  it("moves Google push handling to a durable provider-neutral server queue", () => {
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS calendar_sync_state");
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS calendar_webhook_receipts");
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS calendar_sync_jobs");
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS calendar_events");
    expect(serverDbSrc).toContain("provider TEXT NOT NULL");
    expect(serverDbSrc).toContain("calendar_id TEXT NOT NULL");
    expect(serverCalendarSrc).toContain("record_calendar_webhook_receipt");
    expect(serverCalendarSrc).toContain("enqueue_calendar_sync_job");
    expect(serverCalendarSrc).toContain("spawn_calendar_sync_job_processor");
    expect(serverOauthSrc).toContain("process_calendar_sync_job");
    expect(serverOauthSrc).toContain("get_latest_calendar_web_session_token_for_email");
    expect(serverDbSrc).toContain("rerun_requested BOOLEAN NOT NULL DEFAULT false");
    expect(serverDbSrc).toContain("WHEN calendar_sync_jobs.state = 'running' THEN true");
    expect(serverOauthSrc).toContain("if should_rerun");
  });

  it("reconciles existing linked sessions before filtering declined/unaccepted events out of materialization", () => {
    const loopStart = serverOauthSrc.indexOf("for event in &events");
    const repairStart = serverOauthSrc.indexOf("let linked_sessions", loopStart);
    const eventLoop = serverOauthSrc.slice(loopStart, repairStart);

    const existingSessionIdx = eventLoop.indexOf("let existing_session = state");
    const materializeIdx = eventLoop.indexOf("let should_materialize_event =");
    const skipIdx = eventLoop.indexOf("if !should_materialize_event");
    const matchedAccountIdx = eventLoop.indexOf("let mut matched_account_id");

    expect(existingSessionIdx).toBeGreaterThan(-1);
    expect(materializeIdx).toBeGreaterThan(existingSessionIdx);
    expect(skipIdx).toBeGreaterThan(materializeIdx);
    expect(skipIdx).toBeLessThan(matchedAccountIdx);
    expect(eventLoop).toContain("if let Some(session) = existing_session.as_ref()");
    expect(eventLoop).toContain("sync_session_calendar_event_for_owner");
    expect(eventLoop).toContain("Some(session_status.as_str())");
  });

  it("uses a participant-only fetch for large omitted-attendee events before deciding owner RSVP status", () => {
    expect(serverOauthSrc).toContain("const PARTICIPANT_ONLY_CALENDAR_ATTENDEES: usize = 1");
    expect(serverOauthSrc).toContain("fetch_calendar_event_with_attendee_limit");
    expect(serverOauthSrc).toContain("fetch_calendar_participant_event_for_owner_status");
    expect(serverOauthSrc).toContain("if !event.attendees_omitted");
    expect(serverOauthSrc).toContain("PARTICIPANT_ONLY_CALENDAR_ATTENDEES");

    const loopStart = serverOauthSrc.indexOf("for event in &events");
    const repairStart = serverOauthSrc.indexOf("let linked_sessions", loopStart);
    const eventLoop = serverOauthSrc.slice(loopStart, repairStart);
    const participantFetchIdx = eventLoop.indexOf("fetch_calendar_participant_event_for_owner_status");
    const statusEventIdx = eventLoop.indexOf("let status_event = participant_event.as_ref().unwrap_or(event)");
    const statusIdx = eventLoop.indexOf("calendar_session_status_for_event(status_event");
    const includeIdx = eventLoop.indexOf("should_include_event_for_calendar_sync(");

    expect(participantFetchIdx).toBeGreaterThan(-1);
    expect(statusEventIdx).toBeGreaterThan(participantFetchIdx);
    expect(statusIdx).toBeGreaterThan(statusEventIdx);
    expect(includeIdx).toBeGreaterThan(statusIdx);
    expect(eventLoop).toContain("participant_event.as_ref()");
  });

  it("does not cap linked calendar repair to an arbitrary small batch", () => {
    const repairMethodStart = serverDbSrc.indexOf("pub async fn list_future_linked_calendar_sessions_for_owner");
    const repairMethodEnd = serverDbSrc.indexOf("/// Update calendar metadata", repairMethodStart);
    const repairMethod = serverDbSrc.slice(repairMethodStart, repairMethodEnd);

    expect(repairMethod).not.toContain("limit:");
    expect(repairMethod).not.toContain("LIMIT $");
    expect(serverOauthSrc).not.toContain("list_future_linked_calendar_sessions_for_owner(&user.email, &vault_id, now_ts, 15)");
  });
});
