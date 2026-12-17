import { describe, expect, it } from "bun:test";

const serverGongSrc = await Bun.file("server/src/gong.rs").text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriSrc = await Bun.file("src-tauri/src/lib.rs").text();
const transcriptionPanelSrc = await Bun.file(
  "src/components/panels/TranscriptionPanel.tsx",
).text();
const appSrc = await Bun.file("src/App.tsx").text();
const dbSrc = await Bun.file("server/src/db.rs").text();
const dbMigrationsSrc = await Bun.file("server/src/db/migrations.rs").text();
const integrationsSettingsSrc = await Bun.file(
  "src/components/settings/sections/IntegrationsSection.tsx",
).text();
const sessionCardsViewSrc = await Bun.file(
  "src/components/SessionCardsView.tsx",
).text();
const accountOverviewSrc = await Bun.file(
  "src/components/AccountOverview.tsx",
).text();

describe("Gong transcript imports are explicitly user-triggered", () => {
  it("exposes session and account-scoped import mutations", () => {
    expect(serverGongSrc).toContain(
      'path = "/import-session"',
    );
    expect(serverGongSrc).toContain(
      'path = "/import-account"',
    );
    expect(serverGongSrc).not.toContain('"/api/integrations/gong/sync"');
    expect(serverGongSrc).toContain('nest("/api/integrations/gong", product_router())');
    expect(serverGongSrc).toContain(".routes(routes!(import_gong_session))");
    expect(serverGongSrc).toContain(".routes(routes!(import_gong_account))");
    expect(serverGongSrc).toContain("session_id: String");
    expect(serverGongSrc).toContain("load_selected_session");
  });

  it("keeps single-session imports on exact calendar event ids", () => {
    expect(serverGongSrc).toContain("calendar_event_ids_match");
    expect(serverGongSrc).toContain('ends_with("@google.com")');
    expect(serverGongSrc).toContain(
      "No Gong call matched this meeting's calendar event ID",
    );
    expect(serverGongSrc).not.toContain("LOWER(TRIM(COALESCE(title");
  });

  it("discovers account calls by participant domain and creates deterministic sessions", () => {
    expect(serverGongSrc).toContain("call_matches_account_domains");
    expect(serverGongSrc).toContain("parse_account_domains");
    expect(serverGongSrc).toContain("ACCOUNT_IMPORT_DEFAULT_LOOKBACK_DAYS");
    expect(serverGongSrc).toContain("deterministic_gong_session_id");
    expect(serverGongSrc).toContain("INSERT INTO vault_sessions");
    expect(serverGongSrc).toContain("account_conflicts");
  });

  it("uses canonical Google Calendar ids as the account meeting identity", () => {
    expect(serverGongSrc).toContain("let calendar_match =");
    expect(serverGongSrc).toContain("let existing = calendar_match.or(linked)");
    expect(serverGongSrc).toContain('format!("gcal:{event_id}")');
    expect(serverGongSrc).toContain(
      "split_gong_calls_share_one_google_calendar_session_identity",
    );
  });

  it("fetches transcripts only for matched Gong call ids", () => {
    expect(serverGongSrc).toContain('"callIds".to_string()');
    expect(serverGongSrc).toContain(
      "client.fetch_transcripts(&call_ids, from, to)",
    );
    expect(serverGongSrc).toContain("matching_calls");
  });

  it("fills a blank Ida session duration from cached Gong call seconds", () => {
    expect(serverGongSrc).toContain(
      "populate_blank_session_duration_from_gong",
    );
    expect(serverGongSrc).toContain(
      "calendar_event_ids_match(&session.calendar_event_id, event_id)",
    );
    expect(serverGongSrc).toContain(
      "AND COALESCE(total_duration, 0) <= 0",
    );
    expect(serverGongSrc).toContain('"durationSource".to_string()');
    expect(serverGongSrc).toContain("GONG_DURATION_SOURCE");
  });

  it("hydrates account people names and titles from Gong call parties", () => {
    expect(serverGongSrc).toContain("title: Option<String>");
    expect(serverGongSrc).toContain("upsert_gong_party_people");
    expect(serverGongSrc).toContain("party.name.as_deref()");
    expect(serverGongSrc).toContain("party.title.as_deref()");
    expect(serverGongSrc).toContain("infer_display_name_from_email");
    expect(serverGongSrc).toContain("WHEN lower(trim(vault_people.name)) = lower(EXCLUDED.canonical_email)");
    expect(serverGongSrc).toContain("INSERT INTO vault_people");
    expect(serverGongSrc).toContain("INSERT INTO vault_account_people");
    expect(serverGongSrc).toContain("INSERT INTO vault_session_people");
  });

  it("shows Gong provenance beside durations populated by Gong", () => {
    expect(sessionCardsViewSrc).toContain(
      "hasGongDurationSource(session.metadata)",
    );
    expect(sessionCardsViewSrc).toContain('title="Duration from Gong"');
  });

  it("backfills provenance for existing imports with matching Gong durations", () => {
    expect(dbMigrationsSrc).toContain("backfill_gong_duration_sources");
    expect(dbMigrationsSrc).toContain(
      "HAVING s.total_duration = SUM(c.duration)",
    );
    expect(dbMigrationsSrc).toContain("metadata IS DISTINCT FROM $4");
    expect(dbMigrationsSrc).toContain('"durationSource".to_string()');
    expect(dbMigrationsSrc).toContain(
      "Backfilled Gong duration provenance on imported sessions",
    );
  });

  it("wires the user action through browser and desktop hydration", () => {
    expect(transcriptionPanelSrc).toContain("Import transcript from Gong");
    expect(appSrc).toContain('"import_gong_transcript"');
    expect(appSrc).toContain("await refreshSession(currentSessionId)");
    expect(appSrc).toContain(
      "queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() })",
    );
    expect(browserPlatformSrc).toContain(
      'case "import_gong_transcript":',
    );
    expect(browserPlatformSrc).toContain(
      "syncEngine.refreshUserDataAfterServerMutation()",
    );
    expect(tauriSrc).toContain("async fn import_gong_transcript(");
    expect(tauriSrc).toContain("sync::pull_user_data_after_server_mutation(");
  });

  it("offers a manual account-timeline import without weakening session matching", () => {
    expect(accountOverviewSrc).toContain("Pull meetings from Gong");
    expect(accountOverviewSrc).toContain(
      'invoke<GongIntegrationStatus>("get_gong_integration"',
    );
    expect(accountOverviewSrc).toContain("gongIntegration?.configured");
    expect(accountOverviewSrc).toContain("gongIntegration.enabled");
    expect(accountOverviewSrc).toContain("{canImportGongMeetings && (");
    expect(accountOverviewSrc).toContain("handleImportAccountGongMeetings");
    expect(accountOverviewSrc).toContain('"import_gong_account_context"');
    expect(accountOverviewSrc).toContain("lookbackDays: 90");
    expect(accountOverviewSrc).not.toContain("No completed calendar-linked meetings");
    expect(browserPlatformSrc).toContain("runBrowserGongAccountImport");
    expect(browserPlatformSrc).toContain("Gong account import timed out after 10 minutes");
    const accountImportCommand = tauriSrc.slice(
      tauriSrc.indexOf("async fn import_gong_account_context("),
      tauriSrc.indexOf("fn require_active_gong_vault"),
    );
    expect(accountImportCommand).toContain("Duration::from_secs(600)");
    expect(accountImportCommand).toContain("reqwest::Client::builder()");
    expect(accountOverviewSrc).toContain("toast.loading(");
    expect(serverGongSrc).toContain("ACCOUNT_DISCOVERY_TIMEOUT_SECONDS");
    expect(serverGongSrc).toContain("ACCOUNT_DISCOVERY_WINDOW_DAYS");
    expect(serverGongSrc).toContain("buffer_unordered(ACCOUNT_DISCOVERY_MAX_IN_FLIGHT)");
    expect(serverGongSrc).toContain("ACCOUNT_DISCOVERY_CACHE_TTL_SECONDS");
    expect(serverGongSrc).toContain("ACCOUNT_DISCOVERY_CACHE");
    expect(serverGongSrc).toContain("Coalesce simultaneous account checks");
    expect(serverGongSrc).toContain(
      "const ACCOUNT_IMPORT_MAX_LOOKBACK_DAYS: i64 = 90",
    );
    expect(serverGongSrc).toContain("Retrying transient Gong response");
    expect(serverGongSrc).toContain(
      "FROM UNNEST($5::text[], $6::text[], $7::text[], $8::bigint[])",
    );
  });

  it("stores workspace-scoped credentials encrypted on the server", () => {
    expect(dbSrc).toContain("CREATE TABLE IF NOT EXISTS gong_integrations");
    expect(serverGongSrc).toContain("INTEGRATION_CREDENTIALS_KEY");
    expect(serverGongSrc).toContain("Aes256Gcm");
    expect(serverGongSrc).toContain("require_vault_admin");
    expect(serverGongSrc).toContain("load_gong_config(&state, vault_id, true)");
    expect(serverGongSrc).not.toContain('env_var("GONG_ACCESS_KEY")');
  });

  it("supports workspace-bound OAuth without removing manual API keys", () => {
    expect(dbSrc).toContain("CREATE TABLE IF NOT EXISTS gong_oauth_states");
    expect(dbSrc).toContain("oauth_refresh_token_ciphertext");
    expect(serverGongSrc).toContain(
      'path = "/oauth/start"',
    );
    expect(serverGongSrc).toContain(
      'route("/oauth/callback", get(gong_oauth_callback))',
    );
    expect(serverGongSrc).toContain("GONG_OAUTH_REFRESH_LOCK");
    expect(serverGongSrc).toContain("auth_type = 'manual'");
    expect(serverGongSrc).toContain("auth_type = 'oauth'");
    expect(integrationsSettingsSrc).toContain("Connect with Gong");
    expect(integrationsSettingsSrc).toContain("Use API access key instead");
    expect(browserPlatformSrc).toContain('case "start_gong_oauth":');
    expect(tauriSrc).toContain("async fn start_gong_oauth(");
  });

  it("uses a compact setup modal and validates before replacing credentials", () => {
    expect(integrationsSettingsSrc).toContain("Connect Gong");
    expect(integrationsSettingsSrc).toContain("gong-integration-modal");
    expect(integrationsSettingsSrc).toContain("Connect and test");
    expect(integrationsSettingsSrc).toContain("Advanced settings");
    expect(integrationsSettingsSrc).toContain("testConnection: enabled");
    expect(serverGongSrc.indexOf("test_connection().await?")).toBeLessThan(
      serverGongSrc.indexOf('INSERT INTO gong_integrations'),
    );
  });

  it("returns stored transcripts without calling Gong again by default", () => {
    const cacheCheck = serverGongSrc.indexOf("cached_import_response");
    const configLoad = serverGongSrc.indexOf(
      "load_gong_config(&state, vault_id, true)",
    );
    expect(cacheCheck).toBeGreaterThan(-1);
    expect(configLoad).toBeGreaterThan(cacheCheck);
    expect(serverGongSrc).toContain("if !request.force_refresh");
    expect(serverGongSrc).toContain("cached: true");
  });
});
